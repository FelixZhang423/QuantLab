from __future__ import annotations

import hashlib
import json
import logging
import re
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List

import pandas as pd

from repositories import company_source
from custom_bt.canonical_expression import canonicalize_alphagen
from custom_bt.factor_direction import orient_expression
from repositories.panel_store import load_panel_for_pool, expression_fields, expression_lookback
from custom_bt.engine import BacktestConfig, attach_benchmark, attach_random_topk, equal_weight_benchmark, random_topk_returns, run_backtest
from custom_bt.factor_adapter import validate_backtest_expression, ExpressionAdapterError
from custom_bt.pools import load_pool_codes, load_pool_manifest
from services.report_service import save_result

logger = logging.getLogger(__name__)

ProgressCallback = Callable[[Dict[str, Any]], None]

from repositories.factor_run_store import (  # noqa: E402
    read_jsonl as _read_jsonl,
    confirmed_records,
    saved_results_root as _saved_results_root,
    validate_backtest_id as _validate_backtest_id,
)


def factor_id(index: int, expression: str) -> str:
    """因子在批次内的稳定 ID；预览与回测都使用同一算法。"""
    digest = hashlib.sha256(expression.encode("utf-8")).hexdigest()[:10]
    return f"factor_{index:04d}_{digest}"


def _factor_id(index: int, expression: str) -> str:
    return factor_id(index, expression)


def _emit(callback: ProgressCallback | None, payload: Dict[str, Any]) -> None:
    if callback is None:
        return
    try:
        callback(payload)
    except Exception:  # noqa: BLE001 - 进度上报失败不能中断回测
        logger.warning("factor backtest progress callback failed", exc_info=True)


def backtest_accepted_factors(
    pools_root: str | Path,
    factor_run_dir: str | Path | None,
    outputs_root: str | Path,
    backtest_config: Dict[str, Any],
    expected_pool_id: str | None = None,
    backtest_id: str | None = None,
    factor_ids: Iterable[str] | None = None,
    progress_callback: ProgressCallback | None = None,
    data_source: str | None = None,
    snapshot_root: str | Path | None = None,
    snapshot_id: str | None = None,
    as_of: str | None = None,
    library_factors: list[dict] | None = None,
    pool_manifest: dict | None = None,
    pool_codes: list[str] | None = None,
) -> dict:
    """Backtest accepted factors against the exact generation pool.

    ``backtest_id`` 用作输出目录的版本后缀（平台任务传入 job_id），避免同一
    因子运行用不同参数重复回测时互相覆盖；不传时保持旧的 ``factor/<pool>/<run>``
    目录结构。``factor_ids`` 为空表示回测全部合格因子。
    """
    backtest_id = _validate_backtest_id(backtest_id)
    if library_factors is not None:
        if not expected_pool_id or not pool_manifest or not pool_codes or not library_factors:
            raise ValueError("正式因子回测缺少股票池或入库因子")
        pool_id = expected_pool_id
        if any(row.get("pool_id") != pool_id for row in library_factors):
            raise ValueError("正式因子与股票池不匹配")
        accepted = library_factors
        run_manifest = {}
        factor_path = None
        batch_group = "_library"
        codes = pool_codes
        canonical = [row["effective_expression"] for row in accepted]
    else:
        factor_path = Path(factor_run_dir).expanduser().resolve()
        batch_group = factor_path.name
        run_manifest = json.loads((factor_path / "factor_run.json").read_text(encoding="utf-8"))
        pool_id = run_manifest.get("pool_id")
        if not pool_id or (expected_pool_id is not None and pool_id != expected_pool_id):
            raise ValueError(f"factor run pool_id {pool_id!r} does not match requested pool_id {expected_pool_id!r}")
        pool_manifest = load_pool_manifest(pools_root, pool_id)
        codes = load_pool_codes(pools_root, pool_id)
        accepted = confirmed_records(factor_path)
        canonical = []
        for record in accepted:
            if not record.get("expression"):
                continue
            try:
                canonical.append(canonicalize_alphagen(str(record["expression"])))
            except ExpressionAdapterError:
                continue
    source = company_source.resolve_data_source(data_source, pool_manifest)
    if run_manifest:
        company_source.resolve_data_source(None, run_manifest)
    source_signature = company_source.source_signature()
    if source_signature != pool_manifest.get("source_signature"):
        raise ValueError("pool source signature does not match data source")
    if run_manifest.get("source_signature") not in (None, source_signature):
        raise ValueError("factor run source signature does not match data source")
    fields = sorted(set(run_manifest.get("fields") or []) | set(expression_fields(canonical)))
    config = BacktestConfig(**backtest_config)
    snapshot_id = snapshot_id or run_manifest.get("snapshot_id")
    panel = load_panel_for_pool(source, codes, config, pool_id=pool_id, fields=fields,
                                snapshot_root=snapshot_root, snapshot_id=snapshot_id, as_of=as_of,
                                lookback_days=expression_lookback(canonical))
    snapshot_id = panel.attrs["snapshot_id"]
    if panel.empty:
        raise ValueError("no panel rows remain for factor backtest")
    config = BacktestConfig(**backtest_config)
    output_dir = _saved_results_root(outputs_root) / "factor" / pool_id / batch_group
    if backtest_id:
        output_dir = output_dir / backtest_id
    output_dir.mkdir(parents=True, exist_ok=True)
    run_key_prefix = f"factor/{pool_id}/{batch_group}"
    if backtest_id:
        run_key_prefix = f"{run_key_prefix}/{backtest_id}"

    indexed: List[Dict[str, Any]] = []
    benchmark = equal_weight_benchmark(panel, config)
    random_returns = random_topk_returns(panel, config)
    for index, record in enumerate(accepted, start=1):
        expression = str(record.get("expression", "")).strip()
        current_id = str(record.get("factor_id") or (_factor_id(index, expression) if expression else f"factor_{index:04d}"))
        indexed.append(
            {"index": index, "record": record, "expression": expression, "factor_id": current_id}
        )

    requested_ids: set[str] | None = None
    if factor_ids is not None:
        requested_ids = {str(value).strip() for value in factor_ids if str(value).strip()}
        if not requested_ids:
            raise ValueError("factor_ids is empty; nothing to backtest")
        available_ids = {item["factor_id"] for item in indexed}
        missing = sorted(requested_ids - available_ids)
        if missing:
            raise ValueError(f"unknown factor_ids: {', '.join(missing[:5])}")
        selected = [item for item in indexed if item["factor_id"] in requested_ids]
    else:
        selected = indexed

    _emit(
        progress_callback,
        {
            "stage": "running",
            "pool_id": pool_id,
            "factor_run_id": batch_group,
            "backtest_id": backtest_id,
            "accepted_count": len(accepted),
            "selected_count": len(selected),
            "processed": 0,
            "completed": 0,
            "failed": 0,
            "current_factor_id": None,
        },
    )

    summary_rows: List[Dict[str, Any]] = []
    completed = 0
    failed = 0
    failure_rows: List[Dict[str, Any]] = []
    for position, item in enumerate(selected, start=1):
        index = item["index"]
        record = item["record"]
        expression = item["expression"]
        factor_id_value = item["factor_id"]
        if not expression:
            failed += 1
            failure_rows.append({"factor_id": factor_id_value, "error": "empty expression"})
        else:
            try:
                canonical_expression = str(
                    record.get("canonical_expression") or canonicalize_alphagen(expression)
                )
                trace = {key: record[key] for key in (
                    "library_factor_id", "source_run_id", "source_factor_id", "category", "preference", "name",
                ) if key in record}
                if library_factors is not None:
                    translated = record["effective_expression"]
                    orientation = {key: record.get(key) for key in ("effective_expression", "direction", "direction_source", "training_ic")}
                else:
                    translated = str(record.get("backtest_expression") or canonical_expression)
                    translated, orientation = orient_expression(translated, record)
                validate_backtest_expression(translated if library_factors is not None else canonical_expression, panel)
                alpha = __import__("adapters.expressions", fromlist=["evaluate_expression"]).evaluate_expression(
                    translated,
                    panel,
                    output_name="alpha",
                )
                result = run_backtest(panel, alpha, config)
                attach_benchmark(result, benchmark)
                attach_random_topk(result, random_returns)
                run_key = f"{run_key_prefix}/{factor_id_value}"
                save_result(
                    result,
                    output_dir,
                    factor_id_value,
                    config={**backtest_config, "factor": record},
                    metadata={
                        "result_type": "factor",
                        "run_key": run_key,
                        "canonical_expression": canonical_expression,
                        **orientation,
                        **trace,
                        "pool_id": pool_id,
                        "data_source": source,
                        "snapshot_id": snapshot_id,
                        "factor_run_id": batch_group,
                        "backtest_id": backtest_id,
                        "generation_metrics": {
                            key: record.get(key)
                            for key in ("ic", "rank_ic", "icir", "coverage", "score")
                        },
                    },
                )
                row: Dict[str, Any] = {
                    "factor_id": factor_id_value,
                    "expression": expression,
                    "canonical_expression": canonical_expression,
                    "backtest_expression": translated,
                    **orientation,
                    **trace,
                    "pool_id": pool_id,
                    "accepted": True,
                    "run_key": run_key,
                }
                row.update({f"generation_{key}": value for key, value in record.items() if key in {"ic", "rank_ic", "icir", "coverage", "score"}})
                row.update({f"backtest_{key}": value for key, value in result.summary.items()})
                summary_rows.append(row)
                completed += 1
            except Exception as exc:
                failed += 1
                failure_rows.append({"factor_id": factor_id_value, "expression": expression, "error": f"{type(exc).__name__}: {exc}"})

        _emit(
            progress_callback,
            {
                "stage": "running" if position < len(selected) else "finished",
                "pool_id": pool_id,
                "factor_run_id": batch_group,
                "backtest_id": backtest_id,
                "accepted_count": len(accepted),
                "selected_count": len(selected),
                "processed": position,
                "completed": completed,
                "failed": failed,
                "current_factor_id": factor_id_value,
            },
        )

    pd.DataFrame(summary_rows).to_csv(output_dir / "factor_backtest_summary.csv", index=False, encoding="utf-8-sig")
    pd.DataFrame(failure_rows).to_csv(output_dir / "factor_backtest_failures.csv", index=False, encoding="utf-8-sig")
    result = {
        "backtest_id": backtest_id,
        "job_id": backtest_id,
        "pool_id": pool_id,
        "data_source": source,
        "snapshot_id": snapshot_id,
        "factor_run_id": batch_group,
        "factor_run_dir": str(factor_path) if factor_path else None,
        "source_run_ids": sorted({row["source_run_id"] for row in accepted}) if library_factors is not None else [],
        "output_dir": str(output_dir),
        "run_key_prefix": run_key_prefix,
        "accepted_count": len(accepted),
        "selected_count": len(selected),
        "completed": completed,
        "failed": failed,
        "skipped": failed,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "start_date": config.start_date,
        "end_date": config.end_date,
        "top_k": config.top_k,
        "initial_cash": config.initial_cash,
        "backtest_config": dict(backtest_config),
        "summary_file": "factor_backtest_summary.csv",
        "failures_file": "factor_backtest_failures.csv",
    }
    (output_dir / "factor_backtest_manifest.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    try:
        from repositories.mysql_store import persist_factor_backtest_run

        persist_factor_backtest_run(output_dir, job_id=backtest_id)
    except Exception:
        logger.warning("MySQL persist failed for factor backtest %s", backtest_id or output_dir, exc_info=True)
    return result
