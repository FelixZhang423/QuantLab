"""回测结果列表、详情与文件下载。"""
from __future__ import annotations

from errors import DomainError, make_error

import common


import json

import logging

import math

import os

import re

import shutil

import sys

from collections import Counter

from contextlib import asynccontextmanager

from datetime import date, datetime, timedelta

from pathlib import Path

from typing import Any, AsyncIterator, Dict, List, Optional

import pandas as pd

import yaml




from schemas import (  # noqa: E402
    FactorBacktestRequest,
    FactorGenerationRequest,
    FactorGenerationSplit,
    ManualBacktestRequest,
    PoolCreateRequest,
)

from repositories import clickhouse as live_db  # noqa: E402

from workers.job_runner import spawn_platform_job  # noqa: E402

from repositories import company_source, mysql_store  # noqa: E402

from custom_bt.canonical_expression import normalize_expression  # noqa: E402

from repositories.local_store import normalize_code  # noqa: E402

from custom_bt.docs import enrich_operators  # noqa: E402

from adapters.expressions import (  # noqa: E402
    ExpressionError,
    _validate_ast,
    list_operators,
)

from custom_bt.factor_backtest import factor_id as factor_id_for  # noqa: E402

from custom_bt.factor_generation import (  # noqa: E402
    fundamental_period_mode,
    resolve_generation_device,
)

from repositories.job_store import update_job_status  # noqa: E402

from custom_bt.manual_backtest import (  # noqa: E402
    normalize_manual_expression,
    validate_run_name,
)

from adapters.operator_registry import get_operator  # noqa: E402

from workers.job_dispatcher import create_platform_job  # noqa: E402

from repositories.result_store import list_runs, read_result_detail, read_saved_trades  # noqa: E402

from common import (
    _read_json,
    _safe_child,
    _safe_relative,
    _sanitize,
)

def _result_summary(run: Dict[str, Any]) -> Dict[str, Any]:
    config = run.get("config") or {}
    # 手动回测参数在 config.backtest；因子/旧版结果是扁平 config
    nested = config.get("backtest") if isinstance(config, dict) else None
    backtest = nested if isinstance(nested, dict) else config
    if not isinstance(backtest, dict):
        backtest = {}
    return {
        "run_name": run.get("run_name"),
        "run_key": run.get("run_key"),
        "created_at": run.get("created_at"),
        "result_type": run.get("result_type"),
        "canonical_expression": run.get("canonical_expression"),
        "components": run.get("components"),
        "pool_id": run.get("pool_id"),
        "factor_run_id": run.get("factor_run_id"),
        "backtest_id": run.get("backtest_id"),
        "data_source": run.get("data_source") or config.get("data_source"),
        "snapshot_id": run.get("snapshot_id") or config.get("snapshot_id"),
        "source_snapshot_ids": run.get("source_snapshot_ids"),
        "summary": run.get("summary"),
        "start_date": backtest.get("start_date"),
        "end_date": backtest.get("end_date"),
        "top_k": backtest.get("top_k"),
        "initial_cash": backtest.get("initial_cash"),
    }

def _result_file(run_dir: Path, run_key: str, file_name: str) -> Path:
    manifest_path = run_dir / "manifest.json"
    if not manifest_path.is_file():
        raise make_error(status_code=404, detail=f"result not found: {run_key}")
    try:
        manifest = _read_json(manifest_path)
    except (OSError, json.JSONDecodeError) as exc:
        raise make_error(status_code=500, detail=f"读取结果 manifest 失败：{exc}") from None
    if file_name not in (manifest.get("files") or []):
        raise make_error(status_code=404, detail=f"file not allowed: {file_name}")
    file_path = _safe_child(run_dir, file_name)
    if not file_path.is_file():
        raise make_error(status_code=404, detail=f"file not found: {file_name}")
    return file_path

def get_results() -> Dict[str, Any]:
    runs = list_runs(common.RESULTS_ROOT)
    return _sanitize({"total": len(runs), "results": [_result_summary(run) for run in runs]})

def get_result_by_key(run_key: str ) -> Dict[str, Any]:
    run_dir = _safe_relative(common.RESULTS_ROOT, run_key)
    return _sanitize(read_result_detail(run_dir, run_key))


def get_rebalance_stocks(run_key: str, execution_date: date) -> Dict[str, Any]:
    run_dir = _safe_relative(common.RESULTS_ROOT, run_key)
    manifest = run_dir / "manifest.json"
    if not manifest.is_file():
        raise make_error(status_code=404, detail="回测结果不存在")
    day = execution_date.isoformat()
    index = run_dir / "selection_diagnostics.json"
    path = run_dir / "rebalance_stocks.jsonl"
    if index.name in (_read_json(manifest).get("files") or []) and index.is_file() and path.is_file():
        period = _read_json(index).get(day)
        if period is not None:
            with path.open("rb") as details:
                details.seek(period["offset"])
                return _sanitize({"stocks": json.loads(details.readline()), "has_diagnostics": True})
    trades = read_saved_trades(run_dir)
    stocks = []
    if {"date", "code", "side"} <= set(trades.columns):
        columns = [key for key in ("side", "price", "shares", "amount", "cost") if key in trades]
        for code, rows in trades[trades["date"].astype(str).str[:10].eq(day)].groupby("code"):
            stocks.append({"code": code, "fills": rows[columns].to_dict("records")})
    return _sanitize({"stocks": stocks, "has_diagnostics": False})

def download_result_file_by_key(
    run_key: str ,
    file_name: str ,
) -> Path:
    run_dir = _safe_relative(common.RESULTS_ROOT, run_key)
    return _result_file(run_dir, run_key, file_name)

def get_result(run_name: str) -> Dict[str, Any]:
    """兼容旧的扁平结果名（如 web_run）；嵌套因子结果请用 /api/results/detail?run_key=。"""
    run_dir = _safe_child(common.RESULTS_ROOT, run_name)
    return _sanitize(read_result_detail(run_dir, run_name))

def download_result_file(run_name: str, file_name: str) -> Path:
    run_dir = _safe_child(common.RESULTS_ROOT, run_name)
    return _result_file(run_dir, run_name, file_name)
