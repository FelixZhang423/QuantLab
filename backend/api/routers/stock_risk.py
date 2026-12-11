"""Stock pool drawdown risk classification."""
from datetime import date

from fastapi import APIRouter

from custom_bt.stock_risk import RiskSettings
from services import stock_risk_service


router = APIRouter(prefix="/api/stock-risk")


class EvaluateRisk(RiskSettings):
    evaluation_date: date


@router.get("/{pool_id}")
def latest(pool_id: str):
    return stock_risk_service.latest(pool_id)


@router.post("/{pool_id}")
def evaluate(pool_id: str, request: EvaluateRisk):
    settings = RiskSettings.model_validate(request.model_dump(exclude={"evaluation_date"}))
    return {"result": stock_risk_service.classify_pool(pool_id, request.evaluation_date, settings)}


@router.get("/{pool_id}/{run_id}/{code}")
def detail(pool_id: str, run_id: str, code: str):
    return stock_risk_service.stock_detail(pool_id, run_id, code)
