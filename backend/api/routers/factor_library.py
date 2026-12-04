from typing import Literal
from fastapi import APIRouter, Query, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from services import factor_library
from custom_bt.factor_classification import CATEGORIES

router = APIRouter(prefix="/api/factor-library")


@router.get("")
def list_factors(pool_id: str = "", run_id: str = "", category: str = "", q: str = "",
                 scope: Literal["confirmed", "all", "official", "admission"] = "confirmed", offset: int = Query(0, ge=0),
                 limit: int = Query(20, ge=1, le=100),
                 status: Literal["", "pending", "admitted", "rejected"] = ""):
    if scope in {"official", "admission"}:
        return factor_library.admission_library(pool_id, run_id, category, q.strip(), scope, offset, limit, status)
    return factor_library.library(pool_id, run_id, category, q.strip(), scope, offset, limit)


class Review(BaseModel):
    expression: str = Field(min_length=1, max_length=8192)
    direction: Literal[-1, 0, 1]
    category: str
    preference: str = Field(min_length=1, max_length=300)
    name: str = Field(default="", max_length=60)
    calculation: str = Field(default="", max_length=600)
    economic_meaning: str = Field(default="", max_length=600)


@router.post("/review")
def review(body: Review):
    if not body.expression.strip():
        raise HTTPException(422, "请填写因子表达式")
    if body.category not in CATEGORIES or not body.preference.strip():
        raise HTTPException(422, "请选择有效类别并填写选股偏好")
    details = (body.name.strip(), body.calculation.strip(), body.economic_meaning.strip())
    factor_library.save_review(body.expression.strip(), body.direction, body.category, body.preference.strip(), *details)
    return {"saved": True}


class Backfill(BaseModel):
    pool_id: str = Field(default="", max_length=191)


@router.post("/interpretations/backfill", status_code=202)
def backfill(body: Backfill):
    return factor_library.start_backfill(body.pool_id.strip())

class Admission(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pool_id: str = Field(min_length=1, max_length=191)
    selection: list[tuple[str, str]] = Field(min_length=1, max_length=500)


@router.post("/admission", status_code=202)
def admit(body: Admission):
    pool_id = body.pool_id.strip()
    if not pool_id:
        raise HTTPException(422, "请选择股票池和待处理因子")
    return factor_library.start_admission({"pool_id": pool_id, "selection": body.selection})
