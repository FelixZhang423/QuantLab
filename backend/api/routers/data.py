"""HTTP 路由：数据总览 / 字段 / 股票 / 候选股票池 / 算子查询。"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Query

from pydantic import BaseModel, Field

from errors import make_error
from repositories import clickhouse
from schemas import OperatorsResponse
from services import data_service, operator_lab_service

router = APIRouter()

@router.get('/api/data/master')
def get_master_info() -> Dict[str, Any]:
    return data_service.get_master_info()

@router.get('/api/data/fields')
def get_fields(include_metadata: bool = True) -> Dict[str, Any]:
    return data_service.get_fields(include_metadata=include_metadata)

@router.get('/api/data/stocks')
def get_stocks(q: str = '', limit: int = Query(50, ge=0, le=500), offset: int = Query(0, ge=0),
               industries: List[str] = Query(default=[]), exchanges: List[str] = Query(default=[]),
               boards: List[str] = Query(default=[]), listed_states: List[str] = Query(default=[]),
               suspended: str = 'all', sort_by: str = 'code', sort_order: str = 'asc', refresh: bool = False) -> Dict[str, Any]:
    return data_service.get_stocks(q, limit, offset, industries, exchanges, boards, listed_states,
                                   suspended, sort_by, sort_order, refresh)

@router.get('/api/universe/options')
def get_universe_options() -> Dict[str, Any]:
    return data_service.get_universe_options()

@router.get('/api/universe/stocks')
def get_universe_stocks(industries: List[str]=Query(default=[], description='行业（可重复）'), exchanges: List[str]=Query(default=[], description='SH/SZ/BJ/OTHER（可重复）'), boards: List[str]=Query(default=[], description='上市板块（可重复）'), sectors: List[str]=Query(default=[], description='库内 ListedSector 原值（可重复）'), listed_states: List[str]=Query(default=[], description='库内 ListedState 原值（可重复）'), q: str=Query('', description='按代码或名称匹配'), min_listed_days: int=Query(0, ge=0), as_of: str=Query('', description='上市天数截止日 YYYY-MM-DD，缺省今天'), limit: int=Query(50, ge=1, le=500), offset: int=Query(0, ge=0)) -> Dict[str, Any]:
    return data_service.get_universe_stocks(industries, exchanges, boards, sectors, listed_states, q, min_listed_days, as_of, limit, offset)

@router.get('/api/universe/codes')
def get_universe_codes(industries: List[str]=Query(default=[], description='行业（可重复）'), exchanges: List[str]=Query(default=[], description='SH/SZ/BJ/OTHER（可重复）'), boards: List[str]=Query(default=[], description='上市板块（可重复）'), sectors: List[str]=Query(default=[], description='库内 ListedSector 原值（可重复）'), listed_states: List[str]=Query(default=[], description='库内 ListedState 原值（可重复）'), q: str=Query('', description='按代码或名称匹配'), min_listed_days: int=Query(0, ge=0), as_of: str=Query('', description='上市天数截止日 YYYY-MM-DD，缺省今天')) -> Dict[str, Any]:
    return data_service.get_universe_codes(industries, exchanges, boards, sectors, listed_states, q, min_listed_days, as_of)

@router.get('/api/operators', response_model=OperatorsResponse)
def get_operators() -> Dict[str, Any]:
    return data_service.get_operators()


class OperatorExpressionRequest(BaseModel):
    expression: str = Field(min_length=1, max_length=2000)


class OperatorCalculationRequest(OperatorExpressionRequest):
    pool_id: str
    start_date: str
    end_date: str


@router.get('/api/operators/library')
def get_operator_library() -> Dict[str, Any]:
    return operator_lab_service.catalog()


@router.post('/api/operators/inspect')
def inspect_operator_expression(request: OperatorExpressionRequest) -> Dict[str, Any]:
    try:
        return operator_lab_service.inspect_expression(request.expression)[0]
    except ValueError as exc:
        raise make_error(status_code=422, detail=str(exc)) from exc


@router.post('/api/operators/calculate')
def calculate_operator_expression(request: OperatorCalculationRequest) -> Dict[str, Any]:
    try:
        return operator_lab_service.calculate(request.expression, request.pool_id, request.start_date, request.end_date)
    except clickhouse.LiveDBError as exc:
        raise data_service._live_error(exc) from exc
    except ValueError as exc:
        raise make_error(status_code=422, detail=str(exc)) from exc

@router.get("/api/data/stocks/{code}/history")
def get_stock_history(code: str, days: int = Query(60, ge=1, le=250), end: Optional[str] = None) -> Dict[str, Any]:
    return data_service.get_stock_history(code, days, end)
