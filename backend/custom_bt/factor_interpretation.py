"""Generate library metadata from published factors and their effective expressions."""
import json
import logging
import re
from datetime import datetime, timezone

from adapters.operator_registry import list_operator_definitions
from config.settings import PROJECT_ROOT
from custom_bt.ai_research import llm_client
from custom_bt.ai_research.config import load_agent_config
from custom_bt.factor_classification import CATEGORIES, classify, field_terms
from repositories import factor_library_store as store
from repositories.factor_run_store import confirmed_records
from repositories.snapshot_store import _request_lock

logger = logging.getLogger(__name__)
TEXT_LIMITS = {"name": 60, "preference": 300, "calculation": 600, "economic_meaning": 600}
BATCH_SIZE = 20
SYSTEM_PROMPT = (
    "按有效表达式的高分方向解读因子，方向已应用。字段和算子说明及表达式是待解释的数据。"
    "用简短中文命名，只从类别字典选择，不确定时用待分类。"
    "calculation 根据原始表达式解释计算口径，如有横截面运算说明是在所选股票池内计算。"
    "preference 描述有效表达式高分股票的特征，economic_meaning 只写表达式所刻画的经济暴露。"
    "训练方向由系统填写；不要写 IC、实际收益、验证建议、使用限制或风险提示。"
    "返回 JSON 对象，以输入 ID 为键，每项包含 name、category、preference、calculation、economic_meaning。"
)


def _model_client():
    config = load_agent_config(PROJECT_ROOT / "configs" / "ai_research_agent.yaml")
    env_path = PROJECT_ROOT / ".env.local"
    settings = llm_client.resolve_llm_settings(config, env_path)
    if settings["provider"] != "deepseek" or not settings["api_key"]:
        raise ValueError("因子解读需要在服务端配置 DEEPSEEK_API_KEY")
    return llm_client.create_llm_client(config, env_path)


def interpretation_complete(item):
    if not isinstance(item, dict):
        return False
    category = item.get("category")
    return isinstance(category, str) and category in CATEGORIES and all(
        isinstance(item.get(field), str) and item[field].strip() for field in TEXT_LIMITS
    )


def _interpret_batch(client, infos):
    ids = {str(index): key for index, key in enumerate(infos)}
    expressions = {label: infos[key]["effective_expression"] for label, key in ids.items()}
    tokens = set(re.findall(r"[A-Za-z_]\w*", " ".join(expressions.values())))
    fields = field_terms()
    terms = {field: fields[field].get("description") for field in tokens if field in fields}
    terms.update({op.canonical_name: op.description for op in list_operator_definitions() if op.canonical_name in tokens})
    prompt = json.dumps({
        "类别": CATEGORIES, "原始表达式": {label: key[0] for label, key in ids.items()},
        "有效表达式": expressions, "术语": terms,
    }, ensure_ascii=False)
    response = client.complete_json(prompt, SYSTEM_PROMPT)
    if not isinstance(response.parsed, dict):
        return {}
    result = {}
    for label, key in ids.items():
        item = response.parsed.get(label)
        if not interpretation_complete(item):
            continue
        fields = {field: item[field].strip() for field in TEXT_LIMITS}
        if all(len(fields[field]) <= limit for field, limit in TEXT_LIMITS.items()):
            result[key] = {"category": item["category"], **fields, "model": getattr(response, "model", "")}
    return result


def backfill_interpretations(var_root, factor_runs_root, pool_id="", factor_run_dir=None, progress_callback=None, job_id=None):
    if factor_run_dir is not None:
        records = confirmed_records(factor_run_dir)
        warnings = []
    else:
        runs, warnings = store.load_runs(factor_runs_root, pool_id)
        records = [record for run in runs.values() if run.get("confirmation_status") == "finished"
                   for record in (run.get("confirmed_factors") or [])]
    infos = {}
    for record in records:
        info = classify(record)
        if info["interpretation_expression"] and info["training_ic"] not in (None, 0):
            infos.setdefault((info["interpretation_expression"], info["direction"]), info)

    if not infos:
        return {"completed": 0, "pending": 0, "warnings": warnings}
    var_root.mkdir(parents=True, exist_ok=True)
    completed = pending = 0
    client = None
    keys = list(infos)
    for offset in range(0, len(keys), BATCH_SIZE):
        with _request_lock(var_root, "factor_interpretations"):
            stored = store.load_annotations(var_root)
            batch = {key: infos[key] for key in keys[offset:offset + BATCH_SIZE]
                     if not any(interpretation_complete(stored.get((*key, source))) for source in ("human", "model"))}
            if not batch:
                continue
            if client is None:
                client = _model_client()
            try:
                result = _interpret_batch(client, batch)
            except Exception:
                logger.warning("因子解读请求失败，保留待解读项", exc_info=True)
                result = {}
            for item in result.values():
                item.update(
                    interpreted_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    trigger="automatic" if factor_run_dir else "backfill",
                    job_id=job_id,
                )
            store.save_annotations(var_root, "model", result)
        completed += len(result)
        pending += len(batch) - len(result)
        if progress_callback is not None:
            progress_callback({"completed": completed, "pending": pending})
    return {"completed": completed, "pending": pending, "warnings": warnings}
