"""Submit market analysis and formal factor recommendation jobs."""
from datetime import datetime
import logging
from math import isfinite
from pathlib import Path

import common
from custom_bt.pool_source import load_pool_source
from errors import make_error
from repositories import factor_admission_store, factor_run_store, result_store, snapshot_store
from repositories.job_store import load_job_status, update_job_status
from services import stock_risk_service
from workers.job_dispatcher import create_platform_job
from workers.job_runner import spawn_platform_job


logger = logging.getLogger(__name__)
BACKTEST_METRICS = ("total_return", "max_drawdown", "sharpe", "average_turnover", "win_rate")
TEST_METRICS = ("ic", "rank_ic", "icir", "coverage")


def _metric_values(values, metrics):
    return {key: value for key in metrics if type(value := values.get(key)) in (int, float) and isfinite(value)}


def _known_date(value):
    try:
        instant = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    return (instant.astimezone(stock_risk_service.SHANGHAI) if instant.tzinfo else instant).date()


def _launch(operation, payload):
    job_dir = create_platform_job(common.JOBS_ROOT, operation, payload)
    try:
        spawn_platform_job(job_dir)
    except OSError:
        logger.exception("组合研究任务启动失败")
        update_job_status(job_dir, "failed", "组合研究任务启动失败")
        raise make_error(status_code=503, detail="组合研究任务暂时无法启动") from None
    return {"job_id": job_dir.name, "status": "queued", "operation": operation}


def start_market(request):
    start, end = request.start_date, request.end_date
    if bool(start) != bool(end) or (start and start >= end):
        raise make_error(status_code=422, detail="自定义区间需要有效的开始日和截止日，开始日须早于截止日")
    if end and end > datetime.now(stock_risk_service.SHANGHAI).date():
        raise make_error(status_code=422, detail="分析截止日不能晚于今天")
    _, codes, _ = load_pool_source(request.pool_id)
    return _launch("analyze_pool_market", {**request.model_dump(mode="json"), "codes": codes})


def _latest_evaluations(results, pool_id, cutoff, candidates):
    evidence = {}
    for item in results:
        identity = item.get("library_factor_id")
        factor = candidates.get(identity)
        if (not factor or item.get("pool_id") != pool_id or item.get("result_type") != "factor"
                or item.get("effective_expression") != factor["effective_expression"]
                or item.get("direction") != factor["direction"] or not item.get("run_key")):
            continue
        config = item.get("config") or {}
        start = common._cache_ymd(config.get("start_date"))
        end = common._cache_ymd(config.get("end_date"))
        generated = _known_date(item.get("created_at"))
        if not (start and end and generated and start <= end <= generated <= cutoff):
            continue
        previous = evidence.get(identity)
        rank = (end.isoformat(), item["created_at"], item["run_key"])
        if previous and rank <= (previous["end_date"], previous["created_at"], previous["run_key"]):
            continue
        metrics = _metric_values(item.get("summary") or {}, BACKTEST_METRICS)
        if metrics:
            evidence[identity] = {"run_key": item["run_key"], "start_date": start.isoformat(),
                                  "end_date": end.isoformat(), "created_at": item["created_at"], "metrics": metrics}
    return evidence


def _as_of_candidates(records, decisions, cutoff, annotations=None):
    admissions = {}
    for decision in decisions:
        source = decision.get("factor") or {}
        published = _known_date(decision.get("computed_at"))
        if decision.get("status") == "admitted" and published and published <= cutoff:
            admissions[(source.get("run_id"), source.get("factor_id"))] = published.isoformat()
    result = {}
    for row in records:
        published = admissions.get((row.get("run_id"), row.get("factor_id")))
        if not published or not row.get("effective_expression") or row.get("direction") not in (-1, 1):
            continue
        identity = row["library_factor_id"]
        key = (row.get("interpretation_expression"), row["direction"], "model")
        annotation = (annotations or {}).get(key, {})
        interpreted = _known_date(annotation.get("interpreted_at"))
        labels = {**row, **annotation} if interpreted and interpreted <= cutoff else row
        result[identity] = {
            "library_factor_id": identity, "name": labels.get("name") or f"library_{identity}",
            "category": labels.get("category") or "待分类", "preference": labels.get("preference") or "",
            "effective_expression": row["effective_expression"], "direction": row["direction"],
            "admitted_at": published, "evidence": {},
        }
    return result


def _confirmed_evidence(run_id, pool_id, cutoff):
    directory = common._safe_child(common.FACTOR_RUNS_ROOT, run_id)
    try:
        confirmation = common._read_json(directory / "confirmation_manifest.json")
        published = _known_date(confirmation.get("finished_at"))
        if not published or published > cutoff:
            return {}
        run = common._read_json(directory / "factor_run.json")
        if run.get("pool_id") != pool_id:
            return {}
        runtime = Path(run["runtime_manifest"])
        request = common._read_json(directory / "confirmation_request.json")
        if request["runtime_sha256"] != snapshot_store._file_hash(runtime):
            return {}
        split = common._read_json(runtime)["splits"]["test"]
        start = common._cache_ymd(split.get("cache_start"))
        end = common._cache_ymd(split.get("cache_end"))
        if not (start and end and start <= end <= published):
            return {}
        records = factor_run_store.confirmed_records(directory)
    except (OSError, ValueError, KeyError, TypeError):
        return {}
    return {row["factor_id"]: {"run_key": run_id, "start_date": start.isoformat(), "end_date": end.isoformat(),
                               "metrics": _metric_values(row.get("segments", {}).get("test") or {}, TEST_METRICS)}
            for row in records if row.get("factor_id")}


def _profile_as_of(pool_id, group, cutoff):
    if group is None:
        return {"group": "all"}
    return {"group": group, "classification": stock_risk_service.profile_at(pool_id, group, cutoff)}


def start_recommendations(request):
    status = load_job_status(common._safe_child(common.JOBS_ROOT, request.market_job_id))
    market = status.get("result") or {}
    if (status.get("operation") != "analyze_pool_market" or status.get("status") != "finished"
            or market.get("pool_id") != request.pool_id):
        raise make_error(status_code=422, detail="请先完成当前股票池的市场状态分析")
    cutoff = common._cache_ymd(market.get("end_date"))
    if cutoff is None or not any(item["value"] is not None for item in market.get("metrics", [])):
        raise make_error(status_code=422, detail="市场分析缺少可用指标，请重新分析")
    try:
        with factor_admission_store.connection() as cur:
            records, decisions = factor_admission_store.read(cur, request.pool_id)
    except Exception:
        logger.exception("读取正式因子与入库时间失败")
        raise make_error(status_code=503, detail="正式因子库暂不可用") from None
    from repositories.factor_library_store import load_annotations

    try:
        annotations = load_annotations(common.VAR_ROOT)
    except Exception:
        logger.warning("组合推荐暂无法读取因子解读", exc_info=True)
        annotations = {}
    candidates = _as_of_candidates(records, decisions, cutoff, annotations)
    if not candidates:
        raise make_error(status_code=422, detail="分析截止日暂无可确认已入库的有效因子，请调整分析区间或更换股票池")
    # Undated human review metadata can only be used at the current cutoff.
    if cutoff == datetime.now(stock_risk_service.SHANGHAI).date():
        from services.factor_library import _with_interpretation

        for row in records:
            factor = candidates.get(row["library_factor_id"])
            if factor and row.get("interpretation_expression"):
                labeled = _with_interpretation(dict(row), annotations, (row["interpretation_expression"], row["direction"]))
                factor.update({key: labeled[key] for key in ("name", "category", "preference") if labeled.get(key)})
    confirmations = {}
    for row in records:
        factor = candidates.get(row["library_factor_id"])
        run_id = row.get("run_id")
        if not factor or not run_id:
            continue
        if run_id not in confirmations:
            confirmations[run_id] = _confirmed_evidence(run_id, request.pool_id, cutoff)
        test = confirmations[run_id].get(row.get("factor_id"))
        if test and test["metrics"]:
            factor["evidence"]["test_confirmation"] = test
    root = common._safe_child(common.RESULTS_ROOT / "factor", request.pool_id)
    for identity, backtest in _latest_evaluations(result_store.list_runs(root), request.pool_id, cutoff, candidates).items():
        candidates[identity]["evidence"]["backtest"] = backtest
    return _launch("recommend_pool_factors", {
        "pool_id": request.pool_id, "market": {key: value for key, value in market.items() if key != "chart"},
        "candidates": list(candidates.values()), "profile": _profile_as_of(request.pool_id, request.risk_group, cutoff),
        "excluded_count": len(records) - len(candidates),
    })
