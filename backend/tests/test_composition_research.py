"""Regression coverage for cutoff dates and the model's evidence boundaries."""
from contextlib import nullcontext
from datetime import date
from types import SimpleNamespace

import pandas as pd
import pytest

import common
from custom_bt import composition_research, pool_research
from errors import DomainError
from repositories.job_store import load_job_status
from schemas import CompositionFactorRecommendationRequest, CompositionMarketResearchRequest
from services import composition_research_service as service
from workers.job_dispatcher import run_platform_job


def test_market_statistics_exclude_future_quotes():
    dates = pd.bdate_range("2025-01-01", periods=340)
    cutoff = dates[-2]
    panel = pd.DataFrame([
        {"date": day, "code": str(code), "close": code * 1.01 ** index,
         "amount": index + 1, "TurnoverRate": code, "val_TotalMV": code, "val_PB": code}
        for index, day in enumerate(dates) for code in range(1, 7)
    ])
    panel.loc[panel["date"] > cutoff, "close"] = 0.01
    report = pool_research.market_statistics(panel, start_date=None, end_date=cutoff.date(), sessions=60)
    values = {item["id"]: item["value"] for item in report["metrics"]}
    assert report["end_date"] == cutoff.date().isoformat()
    assert report["observations"] == 60
    assert report["chart"][0]["equity"] == 1
    assert values["return_20d"] == pytest.approx(1.01 ** 20 - 1)
    assert values["interval_return"] == pytest.approx(1.01 ** 59 - 1)
    assert values["max_drawdown"] == 0
    assert values["rising_share"] == 1
    assert values["size_low"] == pytest.approx(values["size_high"])


def test_backtest_evidence_must_exist_at_the_cutoff():
    factor = {"effective_expression": "close", "direction": 1}
    run = {"pool_id": "pool_a", "result_type": "factor", "run_key": "valid", "created_at": "2025-01-10",
           "library_factor_id": 7, "config": {"start_date": "2025-01-02", "end_date": "2025-01-09"},
           "summary": {"total_return": 0.03, "sharpe": float("nan")}, **factor}
    results = [run, {**run, "run_key": "future", "created_at": "2025-01-11"},
               {**run, "run_key": "reverse", "direction": -1}, {**run, "run_key": "wrong_pool", "pool_id": "pool_b"}]
    evidence = service._latest_evaluations(results, "pool_a", date(2025, 1, 10), {7: factor})
    assert evidence[7]["run_key"] == "valid"
    assert evidence[7]["metrics"] == {"total_return": 0.03}


def test_recommendation_jobs_reuse_the_same_pool_and_real_admitted_ids(monkeypatch, tmp_path):
    monkeypatch.setattr(common, "JOBS_ROOT", tmp_path / "jobs")
    monkeypatch.setattr(common, "RESULTS_ROOT", tmp_path / "results")
    monkeypatch.setattr(common, "FACTOR_RUNS_ROOT", tmp_path / "factors")
    monkeypatch.setattr(service, "spawn_platform_job", lambda _: None)
    monkeypatch.setattr(service, "load_pool_source", lambda _: ({}, ["000001"], "local"))
    monkeypatch.setattr(composition_research, "load_market_statistics", lambda pool, *_args, **_options: {
        "pool_id": pool, "end_date": "2025-01-10", "chart": [],
        "metrics": [{"id": "interval_return", "value": 0.01}, {"id": "dispersion", "value": None}],
    })
    report = {"market_summary": "区间温和上行", "state_labels": ["上行"], "data_gaps": [],
              "findings": [{"dimension": "趋势", "conclusion": "区间整体走高", "evidence_ids": ["interval_return"]}]}
    client = SimpleNamespace(complete_json=lambda *_: SimpleNamespace(parsed=report, model="test-model"))
    monkeypatch.setattr(composition_research, "_model_client", lambda: client)
    market = service.start_market(CompositionMarketResearchRequest(pool_id="pool_a"))
    run_platform_job(common.JOBS_ROOT / market["job_id"])
    with pytest.raises(DomainError, match="当前股票池"):
        service.start_recommendations(CompositionFactorRecommendationRequest(pool_id="pool_b", market_job_id=market["job_id"]))

    factor = {"run_id": "run_a", "factor_id": "f1", "library_factor_id": 7, "effective_expression": "close",
              "direction": 1, "name": "正式因子名称", "category": "价格反转"}
    future = {**factor, "factor_id": "f2", "library_factor_id": 8}
    decisions = [{"factor": factor, "status": "admitted", "computed_at": "2025-01-10T15:00:00"},
                 {"factor": future, "status": "admitted", "computed_at": "2025-01-11T00:00:01"}]
    monkeypatch.setattr(service.factor_admission_store, "connection", lambda: nullcontext(None))
    monkeypatch.setattr(service.factor_admission_store, "read", lambda *_: ([factor, future], decisions))
    monkeypatch.setattr("repositories.factor_library_store.load_annotations", lambda _: {})
    request = CompositionFactorRecommendationRequest(pool_id="pool_a", market_job_id=market["job_id"])
    recommendation = {"library_factor_id": 7, "priority": "high", "reason": "结合池内走势考察排序能力。",
                      "market_evidence_ids": ["interval_return"], "factor_evidence_ids": []}
    report = {"recommendations": [recommendation]}
    job = service.start_recommendations(request)
    result = run_platform_job(common.JOBS_ROOT / job["job_id"])
    assert result["excluded_count"] == 1
    assert result["recommendations"][0]["name"] == "正式因子名称"
    assert result["recommendations"][0]["category"] == "价格反转"

    for invalid in ({**recommendation, "library_factor_id": 8},
                    {**recommendation, "market_evidence_ids": ["dispersion"]},
                    {**recommendation, "reason": "历史回测收益为 12%"}):
        report = {"recommendations": [invalid]}
        job_dir = common.JOBS_ROOT / service.start_recommendations(request)["job_id"]
        with pytest.raises(ValueError):
            run_platform_job(job_dir)
        assert load_job_status(job_dir)["status"] == "failed"
