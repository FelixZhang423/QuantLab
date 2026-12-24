"""Persist reproducible pool classifications and refresh them on trading dates."""
from __future__ import annotations

import hashlib
import json
import logging
import math
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import numpy as np
import pandas as pd

import common
from custom_bt.stock_risk import GROUPS, METRICS, PROFILES, RiskSettings, drawdowns, score_pool
from errors import make_error
from repositories import clickhouse, company_source
from repositories.snapshot_store import _request_lock
from services.pool_service import get_pool


logger = logging.getLogger(__name__)
SHANGHAI = timezone(timedelta(hours=8))


def _pool_path(pool_id: str) -> Path:
    return common._safe_child(common.VAR_ROOT / "stock_risk", pool_id)


def _runs(directory: Path) -> list[Path]:
    return sorted(directory.glob("????-??-??_*/result.json"), reverse=True)


def latest(pool_id: str) -> dict:
    files = _runs(_pool_path(pool_id))
    return {"result": common._read_json(files[0]) if files else None}


def profile_at(pool_id: str, group: str, cutoff: date) -> dict | None:
    for path in _runs(_pool_path(pool_id)):
        if path.parent.name[:10] > cutoff.isoformat():
            continue
        result = common._read_json(path)
        evaluation = common._cache_ymd(result.get("evaluation_date"))
        classified = common._cache_ymd(result.get("classified_at"))
        if not (evaluation and classified and evaluation <= cutoff and classified <= cutoff):
            continue
        for item in result["groups"]:
            if item["group"] == group:
                return {**item, "evaluation_date": evaluation.isoformat(), "classified_at": result["classified_at"]}
    return None


def _evaluate(pool_id: str, evaluation_date: date, settings: RiskSettings, directory: Path) -> dict:
    pool = get_pool(pool_id)
    codes = sorted(set(pool["codes"]))
    if not codes:
        raise make_error(status_code=422, detail="股票池为空")
    start = evaluation_date - timedelta(days=settings.window * 2 + 40)
    sessions = company_source.trading_dates(start.isoformat(), evaluation_date.isoformat())[-settings.window:]
    if not sessions:
        raise make_error(status_code=422, detail="评价日之前没有可用交易日")
    effective_date = sessions[-1]
    panel = company_source.load_panel(codes, sessions[0], effective_date, columns=["close"])
    prices = panel.pivot(index="date", columns="code", values="close").reindex(index=pd.to_datetime(sessions), columns=codes)
    rows = score_pool(prices, settings)
    try:
        profiles = clickhouse.live_dim_profiles().data
    except (clickhouse.LiveDBError, ValueError, OSError):
        logger.warning("股票风险分层暂无法载入股票名称", exc_info=True)
        profiles = {}
    for row in rows:
        row["name"] = (profiles.get(row["code"]) or {}).get("name") or ""
    eligible = [row for row in rows if "score" in row]
    groups = []
    for group in GROUPS:
        members = [row for row in eligible if row["group"] == group]
        groups.append({"group": group, "profile": PROFILES[group], "count": len(members),
                       "share": len(members) / len(eligible) if eligible else 0,
                       "mean_score": float(np.mean([r["score"] for r in members])) if members else None,
                       "metrics": {k: float(np.mean([r["metrics"][k] for r in members])) for k in METRICS} if members else None,
                       "max_score": members[-1]["score"] if members else None})
    now = datetime.now(SHANGHAI)
    run_id = f"{effective_date}_{now.strftime('%Y%m%d%H%M%S%f')}_{uuid4().hex[:8]}"
    result = {"run_id": run_id, "pool_id": pool_id, "evaluation_date": effective_date,
              "requested_date": evaluation_date.isoformat(), "classified_at": now.isoformat(),
              "settings": settings.model_dump(mode="json"), "groups": groups, "rows": rows}
    directory.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=directory) as scratch:
        staging = Path(scratch) / "run"
        staging.mkdir()
        prices.to_parquet(staging / "prices.parquet")
        (staging / "result.json").write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), encoding="utf-8")
        staging.rename(directory / run_id)
    return result


def classify_pool(pool_id: str, evaluation_date: date, settings: RiskSettings, *, automatic: bool = False) -> dict | None:
    if evaluation_date > datetime.now(SHANGHAI).date():
        raise make_error(status_code=422, detail="评价日期不能晚于今天")
    root = common.VAR_ROOT / "stock_risk"
    root.mkdir(parents=True, exist_ok=True)
    directory = _pool_path(pool_id)
    key = hashlib.sha256(pool_id.encode()).hexdigest()
    try:
        with _request_lock(root, key):
            if automatic:
                current = latest(pool_id)["result"]
                if current is None:
                    return None
                last = date.fromisoformat(current["evaluation_date"])
                settings = RiskSettings.model_validate(current["settings"])
                first = last + timedelta(days=1)
                if first > evaluation_date:
                    return None
                sessions = company_source.trading_dates(first.isoformat(), evaluation_date.isoformat())
                if len(sessions) < settings.update_sessions:
                    return None
                evaluation_date = date.fromisoformat(sessions[-1])
            return _evaluate(pool_id, evaluation_date, settings, directory)
    except clickhouse.LiveDBError as exc:
        raise common._live_error(exc) from None


def refresh_due_pools() -> None:
    today = datetime.now(SHANGHAI).date()
    for directory in (common.VAR_ROOT / "stock_risk").glob("*"):
        if not directory.is_dir() or not _runs(directory):
            continue
        try:
            classify_pool(directory.name, today, RiskSettings(), automatic=True)
        except Exception:
            logger.warning("股票池 %s 的定期风险分层更新失败", directory.name, exc_info=True)


def stock_detail(pool_id: str, run_id: str, code: str) -> dict:
    directory = _pool_path(pool_id)
    run = common._safe_child(directory, run_id)
    if not (run / "result.json").is_file():
        raise make_error(status_code=404, detail="风险分层结果不存在")
    result = common._read_json(run / "result.json")
    row = next((row for row in result["rows"] if row["code"] == code), None)
    if row is None:
        raise make_error(status_code=404, detail="该股票不在本次分类中")
    prices = pd.read_parquet(run / "prices.parquet", columns=[code])[code]
    valid = prices[prices.map(lambda price: math.isfinite(price) and price > 0)]
    curves = [{"date": timestamp.date().isoformat(), "price": float(price), "drawdown": float(depth)}
              for (timestamp, price), depth in zip(valid.items(), drawdowns(valid.to_numpy()))]
    history = {}
    for file in _runs(directory):
        past = common._read_json(file)
        day = past["evaluation_date"]
        if day in history or day > result["evaluation_date"]:
            continue
        stock = next((item for item in past["rows"] if item["code"] == code), None)
        if stock:
            history[day] = {"date": day, "group": stock["group"], "score": stock.get("score")}
    return {"curve": curves, "history": list(history.values())}
