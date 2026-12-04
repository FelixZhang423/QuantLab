"""Read the library from published run artifacts and their MySQL replicas."""
import logging
from collections import defaultdict

import common
from custom_bt.factor_classification import CATEGORIES, canonical, classify
from custom_bt.factor_backtest import factor_id
from custom_bt.factor_interpretation import interpretation_complete
from repositories import factor_library_store as store
from workers.job_dispatcher import start_factor_interpretation


def start_backfill(pool_id=""):
    job_dir = start_factor_interpretation(common.JOBS_ROOT, {"pool_id": pool_id})
    return {"job_id": job_dir.name, "status": "queued", "operation": "interpret_factors"}


def save_review(expression, direction, category, preference, name="", calculation="", economic_meaning=""):
    fields = {"category": category, "preference": preference, "name": name,
              "calculation": calculation, "economic_meaning": economic_meaning}
    store.save_annotations(common.VAR_ROOT, "human", {
        (canonical(expression), direction): {key: value for key, value in fields.items() if value},
    })


def _with_interpretation(info, annotations, key):
    model = annotations.get((*key, "model"))
    human = annotations.get((*key, "human"))
    for item, source in ((model, "模型建议"), (human, "人工复核")):
        if item:
            info.update({field: item[field] for field in ("name", "category", "preference", "calculation", "economic_meaning")
                         if item.get(field)})
            info["source"] = source
    ready = interpretation_complete(info)
    direction_text = {
        -1: "训练集 IC 为负，因此反向使用。",
        0: "训练集 IC 缺少明确方向依据。",
        1: "训练集 IC 为正，因此正向使用。",
    }[key[1]]
    calculation = info.get("calculation", "")
    meaning = info.get("economic_meaning", "")
    if calculation and calculation[-1] not in "。！？.!?":
        calculation += "。"
    return {**info, "name": info.get("name", ""), "calculation": info.get("calculation", ""),
            "economic_meaning": meaning, "direction_text": direction_text,
            "explanation": calculation + direction_text + meaning if ready else "",
            "interpretation_status": "ready" if ready else "pending",
            "model_interpretation": {
                field: model[field] for field in ("model", "interpreted_at", "trigger", "job_id")
                if model.get(field)
            } if interpretation_complete(model) else None}


def library(pool_id=None, run_id=None, category=None, q="", scope="confirmed", offset=0, limit=20):
    manifests, warnings = store.load_runs(common.FACTOR_RUNS_ROOT, pool_id, scope)
    try:
        annotations = store.load_annotations(common.VAR_ROOT)
    except Exception:
        logging.getLogger(__name__).warning("因子解读读取失败", exc_info=True)
        warnings.append("因子解读与人工复核暂时无法读取。")
        annotations = {}
    rows, runs = [], []
    counts = defaultdict(set)
    for rid, m in sorted(manifests.items(), key=lambda item: str(item[1].get("created_at") or ""), reverse=True):
        confirmed = (m.get("confirmed_factors") or []) if m.get("confirmation_status") == "finished" else []
        candidates = m.get("candidate_factors") or []
        decisions = {record.get("factor_id"): record for record in (m.get("test_evaluations") or [])}
        runs.append({"run_id": rid, "pool_id": m.get("pool_id"), "created_at": m.get("created_at"),
                     "candidate_count": len(candidates), "confirmed_count": len(confirmed),
                     "confirmation_status": m.get("confirmation_status") or "pending", "target_horizon": m.get("target_horizon")})
        groups = [(confirmed, True)]
        if scope == "all":
            groups.extend([(candidates, False), (m.get("historical_factors") or [], False)])
        seen = set()
        for records, is_confirmed in groups:
            for index, record in enumerate(records, 1):
                expr = record.get("expression") or ""
                fid = record.get("factor_id") or factor_id(index, expr)
                if fid in seen:
                    continue
                seen.add(fid)
                info = classify(record)
                legacy = (m.get("factor_classifications") or {}).get(fid)
                if legacy:
                    info.update({key: legacy[key] for key in ("category", "preference", "source") if legacy.get(key)})
                direction = info["direction"] if info["training_ic"] not in (None, 0) else 0
                info = _with_interpretation(info, annotations, (info["interpretation_expression"], direction))
                if is_confirmed:
                    counts[info["category"]].add(info["canonical_expression"])
                if (category and category != info["category"]) or (run_id and run_id != rid):
                    continue
                if q.casefold() not in " ".join((expr, fid, info["canonical_expression"], info["name"],
                                                info["preference"], info["explanation"])).casefold():
                    continue
                segments = record.get("segments") or {}
                decision = decisions.get(fid) or {}
                test = segments.get("test") or decision.get("test") or {}
                rows.append({"run_id":rid, "pool_id":m.get("pool_id"), "factor_id":fid, "expression":expr,
                             "created_at":m.get("created_at"), "local_available":m["local_available"], **info,
                             "direction":direction, "confirmed":is_confirmed,
                             "confirmation_status":"confirmed" if is_confirmed else "rejected" if decision.get("confirmed") is False else "pending",
                             "segments": segments, "score": record.get("score"),
                             "ic": record.get("ic"), "rank_ic": record.get("rank_ic"),
                             "icir": record.get("icir"), "coverage": record.get("coverage"),
                             "validation_ic":(segments.get("valid") or {}).get("ic"),
                             "test_ic":test.get("ic")})
    return common._sanitize({"rows":rows[offset:offset+limit], "total":len(rows), "runs":runs, "warnings":warnings,
                             "categories":[{"name":c,"description":d,"count":len(counts[c])} for c,d in CATEGORIES.items()]})


def admission_library(pool_id, run_id, category, q, scope, offset, limit, status):
    from custom_bt.factor_admission import key
    from repositories import factor_admission_store

    try:
        with factor_admission_store.connection() as cur:
            official, decisions = factor_admission_store.read(cur, pool_id)
    except Exception:
        logging.getLogger(__name__).exception("正式因子库暂不可用")
        from errors import make_error
        raise make_error(status_code=503, detail="正式因子库暂不可用，请检查 MySQL 配置") from None

    source = library(pool_id=pool_id, limit=10**9)
    saved = {key(d["factor"]): {k: v for k, v in d.items() if k != "factor"} for d in decisions}
    current = {key(r): r for r in source["rows"]}
    try:
        annotations = store.load_annotations(common.VAR_ROOT)
    except Exception:
        logging.getLogger(__name__).warning("正式因子分类读取失败", exc_info=True)
        annotations = {}
    official_rows = []
    for row in official:
        original = current.get(key(row), {})
        entry = {**original, **row, "local_available": original.get("local_available", False)}
        expression = row.get("interpretation_expression")
        direction = row.get("direction")
        if expression and direction in (-1, 1):
            entry = _with_interpretation(entry, annotations, (expression, direction))
        official_rows.append(entry)
    official = official_rows
    counts = defaultdict(set)
    for row in official:
        counts[row["category"]].add(row["canonical_expression"])
    if scope == "official":
        rows = official
        statistics = {
            "total": len(rows),
            "stock_pools": len({row["pool_id"] for row in rows if row.get("pool_id")}),
            "classified_categories": sum(bool(items) for name, items in counts.items() if name != "待分类"),
            "interpreted": sum(row.get("interpretation_status") == "ready" for row in rows),
        }
    else:
        official_keys = {key(row) for row in official}
        origins = {key(row): row for row in official}
        origins.update({key(item["factor"]): item["factor"] for item in decisions})
        origins.update(current)
        rows = []
        for identity, row in origins.items():
            if run_id and row["run_id"] != run_id:
                continue
            fallback = ({"status": "admitted", "reason": "已收录至正式因子库"} if identity in official_keys
                        else {"status": "pending", "reason": "尚未处理"})
            rows.append({**row, "admission": saved.get(identity, fallback)})
        statistics = {"total": len(rows), "pending": 0, "admitted": 0, "rejected": 0}
        for row in rows:
            statistics[row["admission"]["status"]] += 1

    rows = [r for r in rows if (not run_id or r["run_id"] == run_id)
            and (not category or r["category"] == category)
            and (not status or r.get("admission", {}).get("status") == status)
            and q.casefold() in " ".join(str(r.get(k) or "") for k in
                ("name", "expression", "factor_id", "preference", "explanation")).casefold()]
    source.update(rows=rows[offset:offset+limit], total=len(rows), statistics=statistics,
                  categories=[{**item, "count":len(counts[item["name"]])} for item in source["categories"]])
    return common._sanitize(source)


def start_admission(payload):
    from workers.job_dispatcher import create_platform_job, spawn_platform_job, update_job_status

    job = create_platform_job(common.JOBS_ROOT, "admit_factors", payload)
    try:
        spawn_platform_job(job)
    except Exception:
        update_job_status(job, "failed", "因子入库任务启动失败")
        raise
    return {"job_id": job.name, "status": "queued"}


def official_task_factors(pool_id, library_factor_ids=None, *, factor_refs=None):
    """Freeze records read from the official pool for a new task."""
    from errors import make_error
    from repositories import factor_admission_store

    if library_factor_ids is not None and factor_refs is not None:
        raise make_error(status_code=422, detail="library_factor_ids 和 factor_refs 只能选择一种")
    try:
        with factor_admission_store.connection() as cur:
            records = [row for row in factor_admission_store.read_official(cur, pool_id) if row["pool_id"] == pool_id]
    except Exception:
        logging.getLogger(__name__).exception("正式因子库读取失败")
        raise make_error(status_code=503, detail="正式因子库暂不可用") from None
    requested = set(library_factor_ids) if library_factor_ids is not None else None
    if factor_refs is not None:
        by_source = {(row["run_id"], row["factor_id"]): row["library_factor_id"] for row in records}
        sources = {(ref.run_id, ref.factor_id) for ref in factor_refs}
        if not sources or sources - by_source.keys():
            raise make_error(status_code=422, detail="所选来源因子必须全部已入库并属于当前股票池")
        requested = {by_source[source] for source in sources}
    available = {row["library_factor_id"] for row in records}
    if requested is not None and (not requested or requested - available):
        raise make_error(status_code=422, detail="所选因子必须全部已入库并属于当前股票池")
    if not available:
        raise make_error(status_code=422, detail="当前股票池暂无已入库因子")
    annotations = store.load_annotations(common.VAR_ROOT)
    result = []
    for row in records:
        identity = row["library_factor_id"]
        if requested is not None and identity not in requested:
            continue
        if not row.get("effective_expression") or row.get("direction") not in (-1, 1):
            raise make_error(status_code=422, detail=f"正式因子 {identity} 缺少有效表达式或方向")
        row = _with_interpretation(dict(row), annotations,
                                   (row["interpretation_expression"], row["direction"]))
        result.append({**row, "source_run_id": row["run_id"], "source_factor_id": row["factor_id"],
                       "factor_id": f"library_{identity}", "ic": row.get("ic", row.get("training_ic"))})
    return result


def annotate_factor_run(run):
    try:
        annotations = store.load_annotations(common.VAR_ROOT)
    except Exception:
        logging.getLogger(__name__).warning("运行因子分类读取失败", exc_info=True)
        annotations = {}
    for field in ("candidate_factors", "confirmed_factors", "accepted_factors", "historical_factors"):
        enriched = []
        for row in run.get(field) or []:
            parsed = classify(row)
            previous = (run.get("factor_classifications") or {}).get(row.get("factor_id")) or {}
            parsed.update({name: previous[name] for name in ("category", "preference", "source") if previous.get(name)})
            direction = parsed["direction"] if parsed["training_ic"] not in (None, 0) else 0
            resolved = _with_interpretation(parsed, annotations, (parsed["interpretation_expression"], direction))
            enriched.append({**row, **{name: resolved[name] for name in ("category", "preference", "source")}})
        if field in run:
            run[field] = enriched
    return run
