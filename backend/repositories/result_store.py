"""回测结果文件落盘：CSV / summary.json / manifest.json 与结果列表。"""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

import pandas as pd

from custom_bt.engine import BacktestResult
from custom_bt.selection_report import period_performance
from errors import make_error

SUPPORTED_RESULT_TYPES = {"manual", "factor", "composite"}

_RESULT_FILES = [
    "daily_report.csv",
    "positions.csv",
    "trades.csv",
    "annual_metrics.csv",
    "summary.json",
    "summary.png",
]


def write_result_files(
    result: BacktestResult,
    output_root: str | Path,
    run_name: str,
    config: Optional[Dict[str, Any]] = None,
    metadata: Optional[Dict[str, Any]] = None,
) -> Path:
    """写回测产物的数据文件与 manifest；PNG 由调用方（report service）生成。"""
    output_root = Path(output_root)
    run_dir = output_root / run_name
    run_dir.mkdir(parents=True, exist_ok=True)
    result.daily_report.to_csv(run_dir / "daily_report.csv", index=False)
    result.positions.to_csv(run_dir / "positions.csv", index=False)
    result.trades.to_csv(run_dir / "trades.csv", index=False)
    result.annual.to_csv(run_dir / "annual_metrics.csv", index=False)
    files = list(_RESULT_FILES)
    if result.rebalances:
        overview = {}
        with (run_dir / "rebalance_stocks.jsonl").open("wb") as details:
            for day, observation in result.rebalances.items():
                overview[day] = {key: value for key, value in observation.items() if key != "stocks"}
                overview[day]["offset"] = details.tell()
                details.write(json.dumps(observation["stocks"], ensure_ascii=False).encode("utf-8") + b"\n")
        (run_dir / "selection_diagnostics.json").write_text(json.dumps(overview, ensure_ascii=False), encoding="utf-8")
        files.extend(["selection_diagnostics.json", "rebalance_stocks.jsonl"])
    (run_dir / "summary.json").write_text(json.dumps(result.summary, indent=2), encoding="utf-8")
    manifest = {
        "run_name": run_name,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "files": files,
        "config": config or {},
    }
    if metadata:
        manifest.update(metadata)
    # MySQL 主键：调用方可传 metadata["run_key"] 带上股票池/因子运行前缀；
    # 否则退回结果目录相对输出根目录的路径，避免不同来源的同名结果互相覆盖。
    if not manifest.get("run_key"):
        try:
            manifest["run_key"] = run_dir.resolve().relative_to(output_root.resolve()).as_posix()
        except ValueError:  # pragma: no cover - run_dir 总是位于 output_root 下
            manifest["run_key"] = run_name
    (run_dir / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False, default=str),
        encoding="utf-8",
    )
    return run_dir


def list_runs(output_root: str | Path) -> List[Dict[str, Any]]:
    output_root = Path(output_root)
    if not output_root.exists():
        return []
    runs = []
    manifest_paths = sorted(
        output_root.rglob("manifest.json"),
        key=lambda item: item.stat().st_mtime,
        reverse=True,
    )
    for manifest_path in manifest_paths:
        child = manifest_path.parent
        summary_path = child / "summary.json"
        if not summary_path.exists() or not (child / "daily_report.csv").exists():
            continue
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            summary = json.loads(summary_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if manifest.get("result_type") not in SUPPORTED_RESULT_TYPES:
            continue
        item: Dict[str, Any] = {"run_name": child.name, "path": str(child.resolve())}
        item.update(manifest)
        if not item.get("run_key"):
            try:
                item["run_key"] = child.resolve().relative_to(output_root.resolve()).as_posix()
            except ValueError:  # pragma: no cover - rglob 结果应总在根目录下
                item["run_key"] = child.name
        item["summary"] = summary
        runs.append(item)
    return runs


def read_saved_trades(run_dir: Path) -> pd.DataFrame:
    try:
        return pd.read_csv(run_dir / "trades.csv", dtype={"code": str})
    except (FileNotFoundError, pd.errors.EmptyDataError):
        return pd.DataFrame()


def read_result_detail(run_dir: Path, run_key: str) -> Dict[str, Any]:
    manifest_path = run_dir / "manifest.json"
    if not manifest_path.is_file():
        raise make_error(status_code=404, detail=f"result not found: {run_key}")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise make_error(status_code=500, detail=f"读取结果 manifest 失败：{exc}") from None
    config = manifest.get("config") or {}
    # 手动回测把参数放在 config.backtest 下；因子/旧版结果直接是扁平 config
    nested = config.get("backtest") if isinstance(config, dict) else None
    backtest = nested if isinstance(nested, dict) else config
    if not isinstance(backtest, dict):
        backtest = {}

    summary: Dict[str, Any] = {}
    summary_path = run_dir / "summary.json"
    if summary_path.is_file():
        try:
            summary = json.loads(summary_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            summary = {}

    def _pct(key: str) -> Optional[float]:
        value = summary.get(key)
        return None if value is None else float(value) * 100.0

    daily_path = run_dir / "daily_report.csv"
    equity: List[Dict[str, Any]] = []
    periods = []
    actual_rebalances = None
    if daily_path.is_file():
        daily = pd.read_csv(daily_path)
        index = run_dir / "selection_diagnostics.json"
        diagnostics = json.loads(index.read_text(encoding="utf-8")) if index.name in (manifest.get("files") or []) and index.is_file() else None
        periods = period_performance(daily, diagnostics)
        if "trade_count" in daily:
            actual_rebalances = int(daily["trade_count"].gt(0).sum())
        if diagnostics is None and periods:
            trades = read_saved_trades(run_dir)
            if {"date", "side", "code"} <= set(trades.columns):
                buys = trades[trades["side"] == "buy"].copy()
                counts = buys.groupby(buys["date"].astype(str).str[:10])["code"].nunique()
                for period in periods:
                    period["buy_count"] = int(counts.get(period["execution_date"], 0))
        initial_cash = float(backtest.get("initial_cash") or 1.0)
        for row in daily.to_dict("records"):
            equity.append(
                {
                    "date": str(row.get("date", "")),
                    "equity": round(float(row.get("account") or 0.0) / initial_cash, 4),
                    "drawdown": round(float(row.get("drawdown") or 0.0) * 100.0, 2),
                    **({
                        "benchmark_equity": float(row["benchmark_account"]) / initial_cash,
                        "relative_equity": float(row["account"]) / float(row["benchmark_account"]),
                        "excess_return_pp": (float(row["account"]) - float(row["benchmark_account"])) / initial_cash * 100,
                    } if pd.notna(row.get("benchmark_account")) and float(row["benchmark_account"]) > 0 else {}),
                }
            )

    annual_path = run_dir / "annual_metrics.csv"
    yearly: List[Dict[str, Any]] = []
    if annual_path.is_file():
        annual = pd.read_csv(annual_path)
        for row in annual.to_dict("records"):
            # 注意列名 "return" 是 Python 关键字，只能按字典键取值
            yearly.append(
                {
                    "year": str(row.get("year", "")),
                    "returns": round(float(row.get("return") or 0.0) * 100.0, 2),
                    "sharpe": round(float(row.get("sharpe") or 0.0), 2),
                    "drawdown": round(float(row.get("max_drawdown") or 0.0) * 100.0, 2),
                    "turnover": round(float(row.get("turnover") or 0.0) * 100.0, 2),
                    "cost": round(float(row.get("cost") or 0.0) * 100.0, 2),
                    "winRate": round(float(row.get("win_rate") or 0.0) * 100.0, 2),
                }
            )

    files = []
    for item in manifest.get("files") or []:
        file_path = run_dir / item
        if file_path.is_file():
            files.append(
                {
                    "name": item,
                    "size": file_path.stat().st_size,
                    "updated_at": datetime.fromtimestamp(file_path.stat().st_mtime).strftime(
                        "%Y-%m-%d %H:%M"
                    ),
                }
            )

    return {
        "run_name": manifest.get("run_name", run_dir.name),
        "run_key": manifest.get("run_key") or run_key,
        "created_at": manifest.get("created_at"),
        "result_type": manifest.get("result_type"),
        "canonical_expression": manifest.get("canonical_expression"),
        "components": manifest.get("components"),
        **{key: manifest[key] for key in ("library_factor_id", "source_run_id", "source_factor_id",
            "category", "preference", "effective_expression", "direction") if key in manifest},
        "pool_id": manifest.get("pool_id"),
        "factor_run_id": manifest.get("factor_run_id"),
        "backtest_id": manifest.get("backtest_id"),
        "data_source": manifest.get("data_source") or config.get("data_source"),
        "snapshot_id": manifest.get("snapshot_id") or config.get("snapshot_id"),
        "source_snapshot_ids": manifest.get("source_snapshot_ids"),
        "config": config,
        "summary": summary,
        "metrics": {
            "annual": _pct("annual_return"),
            "sharpe": summary.get("sharpe"),
            "drawdown": _pct("max_drawdown"),
            "turnover": _pct("average_turnover"),
            "cost": _pct("total_cost"),
            "winRate": _pct("win_rate"),
        },
        "equity": equity,
        "rebalance_periods": periods,
        "actual_rebalances": actual_rebalances,
        "yearly": yearly,
        "files": files,
    }
