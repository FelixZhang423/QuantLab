"""Published factor runs and per-expression library annotations."""
import json
import logging
import sqlite3
from contextlib import closing
from datetime import datetime

from repositories import mysql_store
from repositories.factor_run_store import confirmed_records, read_jsonl

logger = logging.getLogger(__name__)


def load_runs(root, pool_id=None, scope="confirmed"):
    manifests = {}
    warnings = []
    try:
        offset = 0
        while True:
            batch = mysql_store.fetch_factor_runs(pool_id=pool_id, offset=offset, limit=500, include_raw=True)
            for row in batch:
                raw = row.get("raw") or {}
                if scope == "all" and not any(key in raw for key in ("confirmed_factors", "candidate_factors", "policy_version")):
                    raw = {**raw, "historical_factors": mysql_store.fetch_factor_run_factors(row["run_id"], accepted_only=True)}
                manifest = {**row, **raw, "local_available": False}
                if not pool_id or manifest.get("pool_id") == pool_id:
                    manifests[row["run_id"]] = manifest
            if len(batch) < 500:
                break
            offset += len(batch)
    except Exception:
        logger.warning("因子库读取 MySQL 失败", exc_info=True)
        warnings.append("MySQL 暂不可用，当前展示已读取的批次和本地记录。")

    for path in root.glob("*/factor_run.json"):
        folder = path.parent
        try:
            manifest = json.loads(path.read_text("utf-8"))
            if pool_id and manifest.get("pool_id") != pool_id:
                continue
            confirmation = folder / "confirmation_manifest.json"
            status = json.loads(confirmation.read_text("utf-8")).get("status") if confirmation.exists() else "pending"
            candidates = read_jsonl(folder / "candidate_factors.jsonl")
            confirmed = confirmed_records(folder) if status == "finished" else []
            historical = read_jsonl(folder / "accepted_factors.jsonl") if scope == "all" and not candidates and not confirmation.exists() else []
            manifests[folder.name] = {
                **manifests.get(folder.name, {}), **manifest, "local_available": True,
                "candidate_factors": candidates, "confirmed_factors": confirmed,
                "test_evaluations": read_jsonl(folder / "test_evaluations.jsonl") if scope == "all" and status == "finished" else [],
                "confirmation_status": status, "historical_factors": historical,
                "created_at": manifest.get("created_at") or datetime.fromtimestamp(path.stat().st_mtime).isoformat(timespec="seconds"),
            }
        except (OSError, ValueError):
            warnings.append(f"本地批次 {folder.name} 的记录读取或校验失败。")
    return manifests, warnings


def _annotation_db(var_root):
    var_root.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(var_root / "factor_reviews.sqlite3")
    try:
        conn.execute("CREATE TABLE IF NOT EXISTS reviews (expression TEXT, direction INTEGER, category TEXT, preference TEXT, PRIMARY KEY(expression,direction))")
        conn.execute(
            "CREATE TABLE IF NOT EXISTS interpretations ("
            "expression TEXT, direction INTEGER, source TEXT, payload TEXT NOT NULL, "
            "PRIMARY KEY(expression,direction,source))"
        )
    except Exception:
        conn.close()
        raise
    return conn


def load_annotations(var_root):
    settings = mysql_store.load_settings()
    if settings:
        return mysql_store.fetch_factor_interpretations(settings)
    with closing(_annotation_db(var_root)) as conn:
        result = {(expr, direction, "human"): {"category": category, "preference": preference}
                  for expr, direction, category, preference in conn.execute("SELECT * FROM reviews")}
        result.update({(expr, direction, source): json.loads(payload)
                       for expr, direction, source, payload in conn.execute("SELECT * FROM interpretations")})
    return result


def save_annotations(var_root, source, annotations):
    """Save one batch. A completed model interpretation is stable across retries."""
    if not annotations:
        return
    settings = mysql_store.load_settings()
    if settings:
        mysql_store.save_factor_interpretations(settings, source, annotations)
        return
    rows = [(expr, direction, source, json.dumps(payload, ensure_ascii=False))
            for (expr, direction), payload in annotations.items()]
    conflict = "DO NOTHING" if source == "model" else "DO UPDATE SET payload=json_patch(payload,excluded.payload)"
    with closing(_annotation_db(var_root)) as conn, conn:
        conn.executemany(
            f"INSERT INTO interpretations VALUES (?,?,?,?) ON CONFLICT(expression,direction,source) {conflict}",
            rows,
        )
