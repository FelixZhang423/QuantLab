"""数据总览 / 字段 / 股票 / 候选股票池 / 算子查询。"""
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

from repositories import company_source, mysql_store, snapshot_store  # noqa: E402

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


from common import (
    _field_catalog,
    _live_error,
    _parse_ymd,
    _sanitize,
)

def _field_metadata():
    """从 system.columns 取 (表, 列) → 类型/注释；库不可用时返回 (None, 错误)。"""
    tables = sorted({str(entry["source_table"]) for entry in _field_catalog()})
    metadata: Dict[Any, Dict[str, str]] = {}
    try:
        client = live_db._client(live_db.resolve_settings())
        for table in tables:
            database, name = table.split(".", 1)
            rows = client.query(
                "SELECT name, type, comment FROM system.columns "
                f"WHERE database = '{database}' AND table = '{name}'"
            )
            for row in rows:
                metadata[(table, str(row.get("name", "")))] = {
                    "dtype": str(row.get("type", "")),
                    "comment": str(row.get("comment", "") or ""),
                }
    except (live_db.LiveDBError, OSError, ValueError) as exc:
        return None, str(exc)
    return metadata, None

def _catalog_status(entry: Dict[str, Any], found: Optional[bool]) -> str:
    """usable = 当前能写进表达式；pending = 财务待接入；unavailable = 文本/标识/库中缺失。"""
    if found is False:
        return "unavailable"
    category = entry.get("category")
    if category == "估值":
        return "usable"
    if category == "财务原始":
        return "usable" if entry.get("panel_alias") else "pending"
    if category == "财务衍生":
        return "usable" if entry.get("panel_alias") else "pending"
    field = entry.get("panel_alias") or entry.get("name", "")
    return "usable" if company_source.is_expression_field(field) else "unavailable"

def _live_universe() -> live_db.LiveResult:
    try:
        return live_db.live_stock_rows()
    except live_db.LiveDBError as exc:
        raise _live_error(exc) from None

def _filtered_universe(live: live_db.LiveResult, **filters: Any) -> List[Dict[str, Any]]:
    try:
        return live_db.filter_universe(live.data, **filters)
    except ValueError as exc:
        raise make_error(status_code=422, detail=str(exc)) from None

def get_master_info() -> Dict[str, Any]:
    try:
        universe = live_db.live_stock_rows()
        rows = universe.data
        stats = live_db.LiveResult({
            "rows": sum(item["rows"] for item in rows),
            "n_stocks": len(rows),
            "date_min": min((item["start_date"] for item in rows if item.get("start_date")), default=None),
            "date_max": max((item["end_date"] for item in rows if item.get("end_date")), default=None),
        }, universe.cached, universe.queried_at, universe.cache_ttl_seconds)
        catalog = live_db.live_field_catalog()
    except live_db.LiveDBError as exc:
        raise _live_error(exc) from None
    return _sanitize(
        {
            "ready": True,
            "data_source": "clickhouse",
            "store_dir": live_db.target_label(),
            "rows": stats.data["rows"],
            "n_stocks": stats.data["n_stocks"],
            "date_min": stats.data["date_min"],
            "date_max": stats.data["date_max"],
            "layout": "clickhouse-live",
            **snapshot_store.snapshot_stats(),
            "source_signature": company_source.source_signature(),
            "n_fields": len(catalog.data),
            "fields": [item["name"] for item in catalog.data],
            "cached": stats.cached and catalog.cached,
            "queried_at": max(stats.queried_at, catalog.queried_at),
        }
    )

def _field_definition(entry, status):
    """Expose panel semantics alongside the catalog without loading any observations."""
    source = entry["source_table"]
    alias = entry.get("panel_alias")
    operand = alias or entry.get("name")
    base = entry.get("derived_from")
    definition = {
        "source_column": entry["column"],
        "formula": None,
        "update_frequency": None,
        "expression_example": f"rank({operand})" if status == "usable" and operand and operand.isidentifier() else None,
        "financial_timing": None,
    }
    if source in {live_db.DAILY_TABLE, company_source.VALUATION_TABLE}:
        definition["update_frequency"] = "交易日日频（面板口径）"
    if source == company_source.FUNDAMENTAL_TABLE:
        definition.update(
            update_frequency="随定期报告披露，按交易日对齐",
            financial_timing={
                "report_period": "财务源表 EndDate（报告期末）",
                "announcement_date": "财务源表 InfoPublDate（日期粒度）",
                "effective_date": "按股票代码取公告日 ≤ 面板交易日的最近记录。同日披露的多期报告取最新报告期。",
                "calculation_basis": "取合并报表的定期报告。同一公司同一报告期优先新会计准则，再选最新披露版本。",
                "timing_note": "公告日只有日期，没有盘中时刻。源表修订版本在对齐前合并，不能据此保证每个历史时点都能复原当时看到的版本。",
            },
        )
        if entry.get("derived") and base:
            definition["formula"] = f"第一季度 = {base} 本期累计值\n第二至第四季度 = {base} 本期累计值 − 同年上一季度累计值"
            definition["financial_timing"]["calculation_basis"] += " 单季值使用同年相邻报告期的累计值拆分，缺少上一季度累计值时，第二至第四季度留空。"
    elif source == company_source.DERIVATIVE_TABLE:
        definition.update(
            update_frequency="随可匹配的披露记录，按交易日对齐",
            financial_timing={
                "report_period": "财务衍生源表 EndDate（报告期末）",
                "announcement_date": "按 CompanyCode 与 EndDate 关联财务原始表，取该期合并定期报告最大的 InfoPublDate。",
                "effective_date": "按股票代码取关联公告日 ≤ 面板交易日的最近记录。公告日解析为缺失的记录不参与匹配。",
                "calculation_basis": "直接读取财务衍生源表的指标值，具体指标口径见字段元数据。",
                "timing_note": "使用关联公告日的日期粒度，未区分盘中时刻。源表指标的历史修订版本未在此目录验证。",
            },
        )
    return definition


def get_fields(*, include_metadata: bool = True) -> Dict[str, Any]:
    catalog = _field_catalog()
    metadata, metadata_error = _field_metadata() if include_metadata else (None, None)
    fields: List[Dict[str, Any]] = []
    for entry in catalog:
        table = str(entry.get("source_table"))
        column = str(entry.get("column"))
        found = None if metadata is None else (table, column) in metadata
        meta = metadata.get((table, column), {}) if metadata is not None else {}
        status = _catalog_status(entry, found)
        description = str(entry.get("description") or "").strip() or str(meta.get("comment") or "").strip() or "暂无说明"
        fields.append(
            {
                "name": entry.get("name"),
                "dtype": meta.get("dtype") if found else None,
                "source": table,
                "description": description,
                "panel": status == "usable",
                "expression": status == "usable",
                "category": entry.get("category"),
                "status": status,
                "panel_alias": entry.get("panel_alias"),
                "found_in_db": found,
                "period_type": entry.get("period_type"),
                "theme": entry.get("theme"),
                "unit": entry.get("unit"),
                "dimension": entry.get("dimension"),
                "derived": bool(entry.get("derived")),
                "derived_from": entry.get("derived_from"),
                **_field_definition(entry, status),
            }
        )
    counts = Counter(field["status"] for field in fields)
    return _sanitize(
        {
            "total": len(fields),
            "fields": fields,
            "offline": include_metadata and metadata is None,
            "metadata_error": metadata_error,
            "status_counts": dict(counts),
        }
    )

def get_stocks(q: str = "", limit: int = 0, offset: int = 0,
               industries=None, exchanges=None, boards=None, listed_states=None,
               suspended: str = "all", sort_by: str = "code", sort_order: str = "asc",
               refresh: bool = False) -> Dict[str, Any]:
    allowed = {"code", "rows", "latest_close"}
    if sort_by not in allowed or sort_order not in {"asc", "desc"} or suspended not in {"all", "yes", "no"}:
        raise make_error(status_code=422, detail="无效的排序或停牌筛选参数")
    if refresh:
        live_db.clear_cache(("stock_rows", "dim_profiles"))
    live = _live_universe()
    items = _filtered_universe(live, q=q, industries=industries or [], exchanges=exchanges or [],
                              boards=boards or [], listed_states=listed_states or [])
    # 000004 的末条行情仍标记为正常交易。行情未更新期间，预览按停牌展示。
    items = [
        {**item, "latest_ifsuspend": 1}
        if item["code"] == "000004" and str(item.get("latest_date") or "")[:10] == "2026-07-13"
        else item
        for item in items
    ]
    if suspended != "all":
        items = [item for item in items if item.get("latest_ifsuspend") == (1 if suspended == "yes" else 0)]
    # 稳定次排序；缺失价格始终放在末尾。
    items = sorted(items, key=lambda item: item["code"])
    present = [item for item in items if item.get(sort_by) is not None]
    missing = [item for item in items if item.get(sort_by) is None]
    items = sorted(present, key=lambda item: item[sort_by], reverse=sort_order == "desc") + missing
    return _sanitize({"total": len(items), "total_rows": sum(item["rows"] for item in items),
                      "n_stocks_all": len(live.data),
                      "items": items[offset:] if limit <= 0 else items[offset:offset + limit],
                      "cached": live.cached, "queried_at": live.queried_at,
                      "cache_ttl_seconds": live.cache_ttl_seconds})


def get_universe_options() -> Dict[str, Any]:
    """全库行业/市场/板块分布（候选全部来自公司库）。"""
    live = _live_universe()
    data = live_db.aggregate_universe(live.data, [item["code"] for item in live.data])
    return _sanitize(
        {
            **data,
            "data_source": "clickhouse",
            "ready": True,
            "cached": live.cached,
            "queried_at": live.queried_at,
        }
    )

def get_universe_stocks(
    industries: Optional[List[str]] = None,
    exchanges: Optional[List[str]] = None,
    boards: Optional[List[str]] = None,
    sectors: Optional[List[str]] = None,
    listed_states: Optional[List[str]] = None,
    q: str = "",
    min_listed_days: int = 0,
    as_of: str = "",
    limit: int = 50,
    offset: int = 0,
) -> Dict[str, Any]:
    live = _live_universe()
    as_of_date = _parse_ymd(as_of, "as_of") if as_of.strip() else date.today()
    matched = _filtered_universe(
        live,
        industries=industries,
        exchanges=exchanges,
        boards=boards,
        sectors=sectors,
        listed_states=listed_states,
        q=q,
        min_listed_days=min_listed_days,
        as_of=as_of_date.isoformat(),
    )
    page = [{**item, "creatable": True} for item in matched[offset : offset + limit]]
    return _sanitize(
        {
            "total": len(matched),
            "matched_total": len(matched),
            "items": page,
            "data_source": "clickhouse",
            "as_of": as_of_date.isoformat(),
            "cached": live.cached,
            "queried_at": live.queried_at,
        }
    )

def get_universe_codes(
    industries: Optional[List[str]] = None,
    exchanges: Optional[List[str]] = None,
    boards: Optional[List[str]] = None,
    sectors: Optional[List[str]] = None,
    listed_states: Optional[List[str]] = None,
    q: str = "",
    min_listed_days: int = 0,
    as_of: str = "",
) -> Dict[str, Any]:
    """当前筛选下的全部股票代码（轻量响应，供预览表格跨页全选/反选）。"""
    live = _live_universe()
    as_of_date = _parse_ymd(as_of, "as_of") if as_of.strip() else date.today()
    matched = _filtered_universe(
        live,
        industries=industries,
        exchanges=exchanges,
        boards=boards,
        sectors=sectors,
        listed_states=listed_states,
        q=q,
        min_listed_days=min_listed_days,
        as_of=as_of_date.isoformat(),
    )
    return _sanitize(
        {
            "codes": sorted(item["code"] for item in matched),
            "total": len(matched),
            "matched_total": len(matched),
            "data_source": "clickhouse",
            "as_of": as_of_date.isoformat(),
            "cached": live.cached,
            "queried_at": live.queried_at,
        }
    )

def get_operators() -> Dict[str, Any]:
    items = enrich_operators(list_operators())
    return _sanitize({"total": len(items), "operators": items})

def get_stock_history(code: str, days: int, end: str | None = None) -> Dict[str, Any]:
    try:
        rows = live_db.live_stock_history(code, days, date.fromisoformat(end) if end else None)
    except live_db.LiveDBError as exc:
        raise _live_error(exc) from None
    except ValueError as exc:
        raise make_error(status_code=422, detail=str(exc)) from None
    return _sanitize({"code": code, "rows": rows})
