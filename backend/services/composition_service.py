"""因子组合任务提交与结果查询。"""
from __future__ import annotations

import csv
import logging
import math
import time
from datetime import date, datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

import pandas as pd

import common
from common import _cache_ymd, _live_error, _parse_ymd, _read_json, _safe_child, _sanitize
from custom_bt.engine import BacktestConfig
from custom_bt.factor_composition import ensure_industry_column, rebuild_latest_screen
from custom_bt.composition_trade_rules import CompositionTradeSignals
from custom_bt.composition_risk import load_profile_candidates
from custom_bt.portfolio_selection import SUPPORTED_SELECTION_MODES
from errors import DomainError, make_error
from repositories import clickhouse as live_db
from repositories import company_source
from repositories.composition_store import write_composition_manifest, write_latest_screen
from repositories.factor_run_store import confirmed_records
from repositories.job_store import update_job_status
from repositories.panel_store import expression_fields, expression_lookback, load_panel_for_pool
from repositories.snapshot_store import snapshot_manifest
from schemas import FactorCompositionRequest, FactorCompositionScreenRefreshRequest
from services.generation_service import _generation_pool_source
from workers.job_dispatcher import create_platform_job
from workers.job_runner import spawn_platform_job


_REBALANCE_FREQS = {"1D", "1W", "2W", "1M"}

logger = logging.getLogger(__name__)

# 选股清单的股票名称只用于展示，按 TTL 缓存；查询失败时短暂负缓存，
# 避免公司库不可用时每个 /screen 请求都等一次连接超时。
_NAME_CACHE_TTL = 600.0
_NAME_FAILURE_TTL = 60.0
_name_cache: Optional[tuple[float, Dict[str, str]]] = None
_name_failed_at = 0.0


def _saved_results_root() -> Path:
    root = Path(common.RESULTS_ROOT).expanduser().resolve()
    return root if root.name == "saved_backtests" else root / "saved_backtests"


def _composite_root() -> Path:
    return _saved_results_root() / "composite"


def _validate_composition_parameters(request: FactorCompositionRequest) -> Dict[str, Any]:
    if request.top_k < 1 or request.top_k > 1000:
        raise make_error(status_code=422, detail="top_k 必须在 1 到 1000 之间")
    if request.selection_mode not in SUPPORTED_SELECTION_MODES:
        raise make_error(
            status_code=422,
            detail=f"selection_mode 必须是 {'、'.join(SUPPORTED_SELECTION_MODES)} 之一",
        )
    if not math.isfinite(request.selection_quantile) or not 0.0 < request.selection_quantile <= 1.0:
        raise make_error(status_code=422, detail="selection_quantile 必须在 (0, 1] 之间")
    if not math.isfinite(request.alpha_threshold):
        raise make_error(status_code=422, detail="alpha_threshold 必须是有限数值")
    if not math.isfinite(request.buffer_ratio) or request.buffer_ratio < 0.0:
        raise make_error(status_code=422, detail="buffer_ratio 不能为负数")
    if not math.isfinite(request.initial_cash) or request.initial_cash <= 0:
        raise make_error(status_code=422, detail="initial_cash 必须大于 0")
    for name, value in (
        ("buy_cost", request.buy_cost),
        ("sell_cost", request.sell_cost),
        ("slippage", request.slippage),
        ("commission", request.commission),
        ("transfer_fee", request.transfer_fee),
        ("stamp_duty", request.stamp_duty),
    ):
        if value is not None and (not math.isfinite(value) or not 0.0 <= value <= 0.1):
            raise make_error(status_code=422, detail=f"{name} 必须在 0 到 0.1 之间")
    if not math.isfinite(request.min_cost) or request.min_cost < 0:
        raise make_error(status_code=422, detail="min_cost 不能为负数")
    if request.rebalance_freq not in _REBALANCE_FREQS:
        raise make_error(status_code=422, detail="rebalance_freq 必须是 1D、1W、2W 或 1M")
    if not 0.0 < request.max_weight_per_stock <= 1.0:
        raise make_error(status_code=422, detail="max_weight_per_stock 必须在 0 到 1 之间")
    if request.max_factors < 1 or request.max_factors > 500:
        raise make_error(status_code=422, detail="max_factors 必须在 1 到 500 之间")
    if not math.isfinite(request.mutual_ic_threshold) or not 0.0 <= request.mutual_ic_threshold <= 1.0:
        raise make_error(status_code=422, detail="mutual_ic_threshold 必须在 0 到 1 之间")
    if request.z_clip is not None and (
        not math.isfinite(request.z_clip) or not 0.0 < request.z_clip <= 10.0
    ):
        raise make_error(status_code=422, detail="z_clip 必须在 0 到 10 之间")
    if request.target_horizon < 1 or request.target_horizon > 250:
        raise make_error(status_code=422, detail="target_horizon 必须在 1 到 250 之间")

    sizes = sorted({int(size) for size in request.sweep_sizes})
    if not sizes:
        raise make_error(status_code=422, detail="sweep_sizes 至少需要一个组合规模")
    if any(size < 1 for size in sizes):
        raise make_error(status_code=422, detail="sweep_sizes 必须全部为正整数")
    if any(size > request.max_factors for size in sizes):
        raise make_error(status_code=422, detail="sweep_sizes 不能大于 max_factors")
    return {
        "sweep_sizes": sizes,
        "max_factors": int(request.max_factors),
    }


def _resolve_composition_window(
    request: FactorCompositionRequest,
    pool_manifest: Dict[str, Any],
    source_meta: Dict[str, Any],
) -> tuple[date, date, List[str]]:
    source_start = _cache_ymd(source_meta.get("date_min"))
    source_end = _cache_ymd(source_meta.get("date_max"))
    default_start = _cache_ymd(pool_manifest.get("selection_start")) or source_start
    default_end = _cache_ymd(pool_manifest.get("selection_end")) or source_end
    start = _parse_ymd(request.start_date, "start_date") if request.start_date else default_start
    end = _parse_ymd(request.end_date, "end_date") if request.end_date else default_end
    if start is None or end is None:
        raise make_error(
            status_code=422,
            detail="无法确定组合回测区间：股票池或数据源缺少日期范围，请显式传入 start_date/end_date",
        )
    if start > end:
        raise make_error(status_code=422, detail="start_date 不能晚于 end_date")
    if source_start and source_end and (end < source_start or start > source_end):
        raise make_error(
            status_code=422,
            detail=(
                f"回测区间与数据源（{source_start.isoformat()} ~ {source_end.isoformat()}）"
                "没有交集"
            ),
        )
    warnings: List[str] = []
    if source_start and start < source_start:
        warnings.append(f"回测起点早于数据源 {source_start.isoformat()}，将按数据源可用区间计算")
    if source_end and end > source_end:
        warnings.append(f"回测终点晚于数据源 {source_end.isoformat()}，将按数据源可用区间计算")
    return start, end, warnings


def create_factor_composition(request: FactorCompositionRequest) -> Dict[str, Any]:
    """提交等权因子组合 + TopK 选股回测任务。"""
    validated = _validate_composition_parameters(request)
    trade_rule = request.trade_rule.model_dump(exclude_none=True) if request.trade_rule is not None else None
    if trade_rule is not None:
        if request.selection_mode != "top_n":
            raise make_error(status_code=422, detail="买卖规则只支持 TopK 选股")
        try:
            CompositionTradeSignals(**trade_rule)
        except (ValueError, csv.Error) as exc:
            raise make_error(status_code=422, detail=str(exc)) from None
    from services.factor_library import official_task_factors

    if request.factor_run_ids or request.factor_ids is not None:
        raise make_error(status_code=422, detail="新建组合请按正式因子库记录选择因子")
    factors = official_task_factors(request.pool_id, request.library_factor_ids, factor_refs=request.factor_refs)
    run_ids = list(dict.fromkeys(row["source_run_id"] for row in factors))
    available_factor_ids = [row["library_factor_id"] for row in factors]
    manual_selection = request.library_factor_ids is not None or request.factor_refs is not None
    if manual_selection and len(factors) > validated["max_factors"]:
        raise make_error(status_code=422, detail="max_factors 不能小于手动选择的因子数量")

    pool_manifest, _pool_codes, _pool_storage = _generation_pool_source(request.pool_id)
    risk_profile = None
    if request.risk_group is not None:
        from services.stock_risk_service import latest

        classification = latest(request.pool_id)["result"]
        if classification is None:
            raise make_error(status_code=422, detail="请先为该股票池执行风险分层，再按画像组合选股")
        risk_profile = {"group": request.risk_group, "settings": classification["settings"]}
    try:
        source = company_source.resolve_data_source(None, pool_manifest)
    except ValueError as exc:
        raise make_error(status_code=422, detail=str(exc)) from None

    effective_snapshot_id = request.snapshot_id
    try:
        source_meta = (
            snapshot_manifest(effective_snapshot_id, snapshot_root=common.SNAPSHOT_ROOT)
            if source == "clickhouse" and effective_snapshot_id
            else company_source.meta()
        )
    except live_db.LiveDBError as exc:
        raise _live_error(exc) from None
    except (ValueError, OSError) as exc:
        raise make_error(status_code=422, detail=f"快照不可用：{exc}") from None

    source_signature = source_meta.get("source_signature")
    if pool_manifest.get("source_signature") != source_signature:
        raise make_error(
            status_code=422,
            detail="股票池与数据源签名不一致，请重新建池后再组合",
        )
    start, end, warnings = _resolve_composition_window(request, pool_manifest, source_meta)
    if (
        request.selection_mode in {"top_n", "industry_neutral", "buffer"}
        and request.max_weight_per_stock * request.top_k < 1.0
    ):
        warnings.append(
            "max_weight_per_stock 小于 1/top_k：TopK 组合无法满仓，"
            f"单票上限 {request.max_weight_per_stock:.2%}，目标仓位约 "
            f"{min(1.0 / request.top_k, request.max_weight_per_stock) * request.top_k:.0%}"
        )
    if request.mutual_ic_threshold > 0.9:
        warnings.append(
            "等权组合建议把 mutual_ic_threshold 设为 0.8 左右；"
            "当前阈值较高，相关性很强的因子可能同时入池"
        )
    effective_max = min(len(available_factor_ids), validated["max_factors"])
    effective_sizes = sorted({min(size, effective_max) for size in validated["sweep_sizes"]})
    if effective_max < validated["max_factors"]:
        warnings.append(f"正式库有 {effective_max} 个可用因子，已按实际数量限制组合上限。")

    backtest_config = {
        "start_date": start.isoformat(),
        "end_date": end.isoformat(),
        "top_k": request.top_k,
        "initial_cash": request.initial_cash,
        "rebalance_freq": request.rebalance_freq,
        "commission": request.commission,
        "transfer_fee": request.transfer_fee,
        "stamp_duty": request.stamp_duty,
        **({"buy_cost": request.buy_cost} if request.buy_cost is not None else {}),
        **({"sell_cost": request.sell_cost} if request.sell_cost is not None else {}),
        "slippage": request.slippage,
        "min_cost": request.min_cost,
        "max_weight_per_stock": request.max_weight_per_stock,
        "selection_mode": request.selection_mode,
        "selection_quantile": request.selection_quantile,
        "alpha_threshold": request.alpha_threshold,
        "buffer_ratio": request.buffer_ratio,
    }
    payload: Dict[str, Any] = {
        "snapshot_root": str(common.SNAPSHOT_ROOT),
        "snapshot_id": effective_snapshot_id,
        "as_of": request.as_of,
        "data_source": source,
        "pools_root": str(common.POOLS_ROOT),
        "pool_id": request.pool_id,
        "factor_run_dirs": [],
        "library_factors": factors,
        "pool_manifest": pool_manifest,
        "pool_codes": _pool_codes,
        "outputs_root": str(common.RESULTS_ROOT),
        "backtest_config": backtest_config,
        "selection_metric": request.selection_metric,
        "min_score": request.min_score,
        "min_ic": request.min_ic,
        "min_rank_ic": request.min_rank_ic,
        "min_coverage": request.min_coverage,
        "min_backtest_sharpe": request.min_backtest_sharpe,
        "mutual_ic_threshold": request.mutual_ic_threshold,
        "sweep_sizes": effective_sizes,
        "max_factors": effective_max,
        "z_clip": request.z_clip,
        "target_horizon": request.target_horizon,
        **({"trade_rule": trade_rule} if trade_rule is not None else {}),
        **({"risk_profile": risk_profile} if risk_profile is not None else {}),
    }

    try:
        job_dir = create_platform_job(common.JOBS_ROOT, "compose_factors", payload)
    except Exception as exc:  # noqa: BLE001 - 原样带出失败原因
        raise make_error(status_code=500, detail=f"创建因子组合任务失败：{exc}") from None
    try:
        spawn_platform_job(job_dir)
    except Exception as exc:  # noqa: BLE001 - 任务目录已建好，先落失败状态
        update_job_status(job_dir, "failed", f"任务启动失败：{exc}")
        raise make_error(
            status_code=500, detail=f"因子组合任务已创建但启动失败：{exc}"
        ) from None

    return _sanitize(
        {
            "job_id": job_dir.name,
            "status": "queued",
            "operation": "compose_factors",
            "pool_id": request.pool_id,
            "data_source": source,
            "factor_run_ids": run_ids,
            "factor_ids": None,
            "library_factor_ids": available_factor_ids,
            "candidate_total": len(available_factor_ids),
            "selected_total": len(factors) if manual_selection else None,
            "warnings": warnings,
            "request_summary": {
                "pool_id": request.pool_id,
                "factor_run_ids": run_ids,
                "library_factor_ids": available_factor_ids,
                "mutual_ic_threshold": request.mutual_ic_threshold,
                "z_clip": request.z_clip,
                "sweep_sizes": effective_sizes,
                "max_factors": effective_max,
                **({"risk_profile": risk_profile} if risk_profile is not None else {}),
                "target_horizon": request.target_horizon,
                **backtest_config,
            },
        }
    )


def _composition_dir(pool_id: str, composition_id: str) -> tuple[Path, Dict[str, Any]]:
    pool_dir = _safe_child(_composite_root(), pool_id)
    composition_dir = _safe_child(pool_dir, composition_id)
    manifest_path = composition_dir / "composition_manifest.json"
    if not manifest_path.is_file():
        raise make_error(
            status_code=404, detail=f"因子组合结果不存在：{composition_id}"
        )
    try:
        manifest = _read_json(manifest_path)
    except (OSError, ValueError) as exc:
        raise make_error(status_code=500, detail=f"读取组合清单失败：{exc}") from None
    if not isinstance(manifest, dict):
        raise make_error(status_code=500, detail="组合清单格式无效")
    return composition_dir, manifest


def _size_entry(
    composition_dir: Path,
    manifest: Dict[str, Any],
    size: Optional[int],
) -> tuple[int, Dict[str, Any], Path]:
    entries = manifest.get("sizes")
    if not isinstance(entries, list) or not entries:
        raise make_error(status_code=404, detail="该组合没有可用规模结果")
    if size is None:
        size = manifest.get("default_size")
        if size is None:
            size = max(int(entry.get("size") or 0) for entry in entries)
    try:
        size = int(size)
    except (TypeError, ValueError):
        raise make_error(status_code=422, detail="size 必须是整数") from None
    entry = next(
        (item for item in entries if int(item.get("size") or 0) == size),
        None,
    )
    if entry is None:
        available = sorted(int(item.get("size") or 0) for item in entries)
        raise make_error(
            status_code=404,
            detail=f"组合规模 {size} 不存在；可用规模：{available}",
        )
    output_dir = Path(str(entry.get("output_dir") or "")).expanduser().resolve()
    try:
        output_dir.relative_to(composition_dir.resolve())
    except ValueError:
        raise make_error(status_code=500, detail="组合结果路径不在预期目录内") from None
    if not output_dir.is_dir():
        raise make_error(status_code=404, detail=f"组合规模 {size} 的结果目录不存在")
    return size, entry, output_dir


def _available_sizes(manifest: Dict[str, Any]) -> List[int]:
    entries = manifest.get("sizes")
    if not isinstance(entries, list):
        return []
    return sorted(int(item.get("size") or 0) for item in entries if item.get("size"))


def get_factor_composition(
    composition_id: str,
    pool_id: str,
    size: Optional[int] = None,
) -> Dict[str, Any]:
    """读取一次组合的清单、指定规模的指标与因子权重。"""
    composition_dir, manifest = _composition_dir(pool_id, composition_id)
    resolved_size, entry, output_dir = _size_entry(composition_dir, manifest, size)
    weights_path = output_dir / "factor_weights.json"
    weights: List[Dict[str, Any]] = []
    if weights_path.is_file():
        try:
            raw_weights = _read_json(weights_path)
            if isinstance(raw_weights, list):
                weights = [row for row in raw_weights if isinstance(row, dict)]
        except (OSError, ValueError):
            weights = []
    missing = {row.get("factor_id") for row in weights if not row.get("segments")}
    if missing:
        source_segments: Dict[str, Any] = {}
        ambiguous = set()
        for run_id in manifest.get("source_factor_run_ids") or []:
            try:
                rows = confirmed_records(_safe_child(common.FACTOR_RUNS_ROOT, run_id))
            except (DomainError, OSError, ValueError):
                continue
            for row in rows:
                factor_id, segments = row.get("factor_id"), row.get("segments")
                if factor_id not in missing or not segments:
                    continue
                if factor_id in source_segments and source_segments[factor_id] != segments:
                    ambiguous.add(factor_id)
                source_segments[factor_id] = segments
        for row in weights:
            factor_id = row.get("factor_id")
            if not row.get("segments") and factor_id in source_segments and factor_id not in ambiguous:
                row["segments"] = source_segments[factor_id]
    return _sanitize(
        {
            "composition_id": composition_id,
            "pool_id": pool_id,
            "size": resolved_size,
            "available_sizes": _available_sizes(manifest),
            "manifest": manifest,
            "result": entry,
            "weights": weights,
        }
    )


def _screen_name_map() -> Dict[str, str]:
    """code → 股票简称；仅用于展示，失败时返回空表而不是让选股接口报错。"""
    global _name_cache, _name_failed_at
    now = time.monotonic()
    if _name_cache is not None and now - _name_cache[0] < _NAME_CACHE_TTL:
        return _name_cache[1]
    if _name_failed_at and now - _name_failed_at < _NAME_FAILURE_TTL:
        return {}
    try:
        profiles = live_db.live_dim_profiles().data
    except Exception as exc:  # noqa: BLE001 - 名称是展示信息，不阻塞选股结果
        _name_failed_at = now
        logger.warning("读取股票名称失败，选股清单将不显示名称：%s", exc)
        return {}
    names: Dict[str, str] = {}
    for code, profile in profiles.items():
        name = str((profile or {}).get("name") or "").strip()
        if name:
            names[str(code).zfill(6)] = name
    _name_cache = (now, names)
    _name_failed_at = 0.0
    return names


def get_factor_composition_screen(
    composition_id: str,
    pool_id: str,
    size: Optional[int] = None,
    limit: int = 200,
) -> Dict[str, Any]:
    """读取最新信号日的选股清单（按综合分排序）。"""
    composition_dir, manifest = _composition_dir(pool_id, composition_id)
    resolved_size, _entry, output_dir = _size_entry(composition_dir, manifest, size)
    screen_path = output_dir / "latest_screen.json"
    if not screen_path.is_file():
        raise make_error(
            status_code=404,
            detail=f"组合规模 {resolved_size} 还没有选股清单，请重跑组合任务",
        )
    try:
        screen = _read_json(screen_path)
    except (OSError, ValueError) as exc:
        raise make_error(status_code=500, detail=f"读取选股清单失败：{exc}") from None
    if not isinstance(screen, dict):
        raise make_error(status_code=500, detail="选股清单格式无效")
    rows = screen.get("rows") if isinstance(screen.get("rows"), list) else []
    limit_value = max(1, min(int(limit), 1000))
    payload = dict(screen)
    payload["rows"] = rows[:limit_value]
    if len(payload["rows"]) < len(rows):
        # 补位后的选中行可能排在前 limit 名之外，展示时可以截断，但选中行必须返回。
        payload["rows"] = payload["rows"] + [
            row for row in rows[limit_value:]
            if isinstance(row, dict) and row.get("selected")
        ]
    payload["returned_rows"] = len(payload["rows"])
    payload["total_returned_rows"] = len(rows)
    # 组合产物只落股票代码；名称在 API 读取时补齐，旧结果也能立即显示。
    if any(isinstance(row, dict) and not row.get("name") for row in payload["rows"]):
        names = _screen_name_map()
        for row in payload["rows"]:
            if isinstance(row, dict) and not row.get("name"):
                row["name"] = names.get(str(row.get("code") or "").zfill(6))
    return _sanitize(
        {
            "composition_id": composition_id,
            "pool_id": pool_id,
            "size": resolved_size,
            "screen": payload,
        }
    )


def _load_refresh_panel(
    pool_id: str,
    expressions: List[str],
    signal_date: date,
    as_of: Optional[str],
    *,
    original_range: tuple[str, str] | None = None,
    snapshot_id: str | None = None,
) -> tuple[pd.DataFrame, str]:
    """按最新数据加载信号日及其后续交易日的面板（含表达式回看窗口）。"""
    pool_manifest, codes, _pool_storage = _generation_pool_source(pool_id)
    try:
        source = company_source.resolve_data_source(None, pool_manifest)
    except ValueError as exc:
        raise make_error(status_code=422, detail=str(exc)) from None
    config = BacktestConfig(
        start_date=original_range[0] if original_range else signal_date.isoformat(),
        end_date=original_range[1] if original_range else date.today().isoformat(),
    )
    try:
        panel = load_panel_for_pool(
            source,
            codes,
            config,
            pool_id=pool_id,
            fields=expression_fields(expressions),
            snapshot_root=common.SNAPSHOT_ROOT,
            as_of=as_of,
            snapshot_id=snapshot_id,
            lookback_days=expression_lookback(expressions) if original_range else max(160, expression_lookback(expressions)),
        )
    except live_db.LiveDBError as exc:
        raise _live_error(exc) from None
    except (ValueError, OSError) as exc:
        raise make_error(status_code=422, detail=f"重新加载面板失败：{exc}") from None
    return panel, source


def _saved_rule_context(composition_dir: Path, output_dir: Path, metadata: dict, signal_date: date):
    stored = _read_json(composition_dir / "trade_rule_signals.json")
    signals = CompositionTradeSignals(**stored)
    if signals.metadata != metadata:
        raise ValueError("买卖规则信号文件与原回测记录不一致")
    daily = pd.read_csv(output_dir / "daily_report.csv", usecols=["date"], parse_dates=["date"])
    trade_dates = daily["date"]
    holding_day = trade_dates[trade_dates <= pd.Timestamp(signal_date)].max()
    holdings = []
    try:
        positions = pd.read_csv(output_dir / "positions.csv", usecols=["date", "code"],
                                parse_dates=["date"], dtype={"code": str})
        holdings = positions.loc[positions["date"] == holding_day, "code"].tolist()
    except pd.errors.EmptyDataError:
        pass
    return signals, holdings, trade_dates.max()


def refresh_factor_composition_screen(
    composition_id: str,
    request: FactorCompositionScreenRefreshRequest,
) -> Dict[str, Any]:
    """用最新数据复算指定信号日的选股清单，不重跑组合回测。"""
    composition_dir, manifest = _composition_dir(request.pool_id, composition_id)
    resolved_size, entry, output_dir = _size_entry(composition_dir, manifest, request.size)
    weights_path = output_dir / "factor_weights.json"
    if not weights_path.is_file():
        raise make_error(
            status_code=404,
            detail=f"组合规模 {resolved_size} 缺少因子权重，无法刷新选股清单",
        )
    try:
        raw_weights = _read_json(weights_path)
    except (OSError, ValueError) as exc:
        raise make_error(status_code=500, detail=f"读取因子权重失败：{exc}") from None
    weight_rows = [row for row in raw_weights if isinstance(row, dict)] if isinstance(raw_weights, list) else []
    if not weight_rows:
        raise make_error(status_code=422, detail="因子权重为空，无法刷新选股清单")

    signal_date = _parse_ymd(request.signal_date, "signal_date")
    if signal_date > date.today():
        raise make_error(status_code=422, detail="signal_date 不能晚于今天")

    backtest_config = manifest.get("backtest_config") or {}
    try:
        top_k = int(backtest_config.get("top_k") or 50)
        max_weight_per_stock = float(backtest_config.get("max_weight_per_stock") or 0.03)
        selection_quantile = float(backtest_config.get("selection_quantile", 0.1))
        alpha_threshold = float(backtest_config.get("alpha_threshold", 0.5))
        buffer_ratio = float(backtest_config.get("buffer_ratio", 0.2))
    except (TypeError, ValueError):
        raise make_error(status_code=500, detail="组合回测参数无效，无法刷新选股清单") from None
    selection_mode = str(backtest_config.get("selection_mode") or "top_n")
    if selection_mode not in SUPPORTED_SELECTION_MODES:
        raise make_error(status_code=500, detail="组合选股方式无效，无法刷新选股清单")

    expressions = [
        str(row.get("effective_expression") or row.get("expression") or "").strip()
        for row in weight_rows
    ]
    if not all(expressions):
        raise make_error(status_code=422, detail="因子权重缺少有效表达式，无法刷新选股清单")

    existing_holdings = None
    rule_options = {}
    profile_options = {}
    original_panel_options = {}
    last_simulated_date = None
    if manifest.get("trade_rule") is not None:
        try:
            signals, existing_holdings, last_simulated_date = _saved_rule_context(
                composition_dir, output_dir, manifest["trade_rule"], signal_date,
            )
            rule_options["trade_signals"] = signals
            if pd.Timestamp(signal_date) <= last_simulated_date:
                original_panel_options = {
                    "original_range": (backtest_config["start_date"], backtest_config["end_date"]),
                    "snapshot_id": manifest["snapshot_id"],
                }
        except (OSError, ValueError, TypeError, KeyError, csv.Error) as exc:
            raise make_error(status_code=422, detail=f"无法恢复原回测的买卖规则或持仓：{exc}") from None
    if selection_mode == "buffer":
        previous_path = output_dir / "latest_screen.json"
        if previous_path.is_file():
            try:
                previous = _read_json(previous_path)
                existing_holdings = [
                    str(row.get("code"))
                    for row in (previous.get("rows") or [])
                    if isinstance(row, dict) and row.get("selected") and row.get("code")
                ]
            except (OSError, ValueError):
                existing_holdings = None

    panel, source = _load_refresh_panel(
        request.pool_id,
        expressions,
        signal_date,
        request.as_of,
        **original_panel_options,
    )
    if original_panel_options and pd.Timestamp(signal_date) == last_simulated_date:
        fresh_panel, _ = _load_refresh_panel(request.pool_id, expressions, signal_date, request.as_of)
        next_quotes = fresh_panel[fresh_panel["date"] > pd.Timestamp(signal_date)]
        if not next_quotes.empty:
            next_quotes = next_quotes[next_quotes["date"] == next_quotes["date"].min()]
            original_snapshot = panel.attrs.get("snapshot_id")
            panel = pd.concat([panel, next_quotes], ignore_index=True)
            panel.attrs["signal_snapshot_id"] = original_snapshot
            panel.attrs["snapshot_id"] = fresh_panel.attrs.get("snapshot_id")
    if selection_mode == "industry_neutral":
        try:
            ensure_industry_column(panel)
        except live_db.LiveDBError as exc:
            raise _live_error(exc) from None
        except Exception as exc:  # noqa: BLE001 - 行业分类是外部数据，错误转为可读响应
            raise make_error(
                status_code=503, detail=f"加载行业分类失败：{exc}"
            ) from None
    try:
        profile = manifest.get("risk_profile")
        if profile is not None:
            risk_snapshot_id = profile["snapshot_id"]
            risk_manifest = snapshot_manifest(risk_snapshot_id, snapshot_root=common.SNAPSHOT_ROOT)
            candidates, _ = load_profile_candidates(
                risk_manifest["codes"], pool_id=request.pool_id, profile=profile,
                start_date=backtest_config["start_date"], end_date=signal_date,
                snapshot_root=common.SNAPSHOT_ROOT, as_of=request.as_of,
                snapshot_id=risk_snapshot_id if signal_date.isoformat() <= risk_manifest["end_date"] else None,
            )
            profile_options["risk_candidates"] = candidates
        screen = rebuild_latest_screen(
            panel,
            weight_rows,
            top_k=top_k,
            max_weight_per_stock=max_weight_per_stock,
            signal_date=signal_date.isoformat(),
            selection_mode=selection_mode,
            selection_quantile=selection_quantile,
            alpha_threshold=alpha_threshold,
            buffer_ratio=buffer_ratio,
            existing_holdings=existing_holdings,
            **rule_options,
            **profile_options,
        )
    except live_db.LiveDBError as exc:
        raise _live_error(exc) from None
    except (ValueError, OSError, KeyError) as exc:
        raise make_error(status_code=422, detail=str(exc)) from None
    if rule_options:
        screen["holdings_as_of"] = min(pd.Timestamp(signal_date), last_simulated_date).date().isoformat()
        screen["signal_snapshot_id"] = panel.attrs.get("signal_snapshot_id", panel.attrs.get("snapshot_id"))
    if screen.get("execution_pending"):
        # Return a preview without overwriting the previously saved screen.
        screen.pop("flat_rows", None)
        screen["returned_rows"] = len(screen["rows"])
        screen["total_returned_rows"] = len(screen["rows"])
        return _sanitize({
            "composition_id": composition_id,
            "pool_id": request.pool_id,
            "size": resolved_size,
            "screen": screen,
            "refreshed_at": None,
            "snapshot_id": panel.attrs.get("snapshot_id"),
            "data_source": source,
        })

    refreshed_at = datetime.now().isoformat(timespec="seconds")
    snapshot_id = panel.attrs.get("snapshot_id")
    screen["refreshed_at"] = refreshed_at
    screen["refresh_snapshot_id"] = snapshot_id
    screen["refresh_data_source"] = source
    write_latest_screen(output_dir, screen)

    entry["screen"] = {
        key: screen.get(key)
        for key in (
            "signal_date",
            "execution_date",
            "execution_pending",
            "total_ranked",
            "selected_count",
            "buyable_count",
            "planned_weight_per_stock",
            "selection_mode",
            "selection_quantile",
            "alpha_threshold",
            "buffer_ratio",
            "trade_rule",
            "rule_filtered_count",
            "rule_exit_codes",
            "planned_stock_exposure",
            "skip_reason",
        )
    }
    if manifest.get("risk_profile") is not None:
        entry["screen"]["risk_candidate_count"] = screen.get("risk_candidate_count")
    entry["screen_refreshed_at"] = refreshed_at
    entry["screen_refresh_snapshot_id"] = snapshot_id
    write_composition_manifest(composition_dir.parent, composition_id, manifest)

    return _sanitize(
        {
            "composition_id": composition_id,
            "pool_id": request.pool_id,
            "size": resolved_size,
            "screen": screen,
            "refreshed_at": refreshed_at,
            "snapshot_id": snapshot_id,
            "data_source": source,
        }
    )


def get_factor_compositions(pool_id: Optional[str] = None, limit: int = 50) -> Dict[str, Any]:
    """列出组合历史，按创建时间倒序。"""
    root = _composite_root()
    compositions: List[Dict[str, Any]] = []
    if not root.is_dir():
        return {"total": 0, "compositions": []}
    if pool_id:
        pool_dirs = [_safe_child(root, pool_id)]
    else:
        pool_dirs = [path for path in root.iterdir() if path.is_dir()]
    for pool_dir in pool_dirs:
        if not pool_dir.is_dir():
            continue
        for composition_dir in pool_dir.iterdir():
            manifest_path = composition_dir / "composition_manifest.json"
            if not composition_dir.is_dir() or not manifest_path.is_file():
                continue
            try:
                manifest = _read_json(manifest_path)
            except (OSError, ValueError):
                continue
            if not isinstance(manifest, dict):
                continue
            backtest_config = manifest.get("backtest_config")
            if not isinstance(backtest_config, dict):
                backtest_config = {}
            compositions.append(
                {
                    "composition_id": manifest.get("composition_id") or composition_dir.name,
                    "pool_id": manifest.get("pool_id") or pool_dir.name,
                    "created_at": manifest.get("created_at"),
                    "weight_method": manifest.get("weight_method"),
                    "selection_mode": backtest_config.get("selection_mode") or "top_n",
                    "candidate_count": manifest.get("candidate_count"),
                    "selected_count": manifest.get("selected_count"),
                    "completed_sizes": manifest.get("completed_sizes") or [],
                    "default_size": manifest.get("default_size"),
                    "z_clip": manifest.get("z_clip"),
                    "source_factor_run_ids": manifest.get("source_factor_run_ids") or [],
                    "mutual_ic_threshold": manifest.get("mutual_ic_threshold"),
                }
            )
    compositions.sort(
        key=lambda item: (str(item.get("created_at") or ""), str(item.get("composition_id") or "")),
        reverse=True,
    )
    total = len(compositions)
    return _sanitize({"total": total, "compositions": compositions[: max(1, min(int(limit), 500))]})
