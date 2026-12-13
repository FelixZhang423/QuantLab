import json
from types import SimpleNamespace

import pytest

import common
from api.routers import results
from custom_bt import backtest_interpretation as interpretation
from services import backtest_interpretation_service as service
from workers.job_dispatcher import run_platform_job


def test_report_uses_saved_evidence_and_survives_failed_retry(tmp_path, monkeypatch):
    run_key = "factor/pool_a/batch_a/factor_a"
    folder = tmp_path / "results" / run_key
    folder.mkdir(parents=True)
    jobs_root = tmp_path / "jobs"
    monkeypatch.setattr(common, "RESULTS_ROOT", tmp_path / "results")
    monkeypatch.setattr(common, "JOBS_ROOT", jobs_root)
    started = []
    monkeypatch.setattr(service, "spawn_platform_job", started.append)
    manifest = {
        "run_key": run_key, "pool_id": "pool_a",
        "result_type": "factor", "effective_expression": "reverse(rank(close))",
        "config": {"initial_cash": 100, "internal_config": "private"},
    }
    (folder / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (folder / "daily_report.csv").write_text(
        "date,account,benchmark_account,drawdown,trade_count,rebalance_scheduled\n"
        "2026-01-05,100,100,0,0,False\n2026-01-06,103,101,0,2,True\n",
        encoding="utf-8",
    )

    model = SimpleNamespace()
    monkeypatch.setattr(interpretation, "_model_client", lambda: model)

    def complete(prompt, system_prompt):
        evidence = json.loads(prompt)
        assert evidence["market"]["cumulative_return"] == pytest.approx(0.01)
        assert evidence["market"]["segments"][0]["return"] == pytest.approx(0.01)
        assert evidence["same_pool_equal_weight"]["excess_return_pp"] == pytest.approx(2.0)
        assert evidence["selection"]["winning_periods"] == 1
        assert evidence["selection"]["largest_positive_period_share"] == 1
        assert evidence["selection"]["rank_group_mean_holding_return"] is None
        assert evidence["factor"]["effective_expression"] == manifest["effective_expression"]
        assert "internal_config" not in prompt
        assert '"000001"' not in prompt
        assert "评价范围是本次回测区间" in system_prompt
        return SimpleNamespace(parsed={"verdict": "回测表现分化", **dict.fromkeys(interpretation.SECTIONS, "测试解读")}, model="test-model")

    model.complete_json = complete
    queued = results.start_interpretation(run_key)
    assert queued["status"] == "queued"
    assert results.start_interpretation(run_key)["job_id"] == queued["job_id"]
    assert started == [jobs_root / queued["job_id"]]
    assert results.get_interpretation(run_key)["report"] is None
    assert run_platform_job(started[0])["run_key"] == run_key
    saved = results.get_interpretation(run_key)
    assert saved["job"]["status"] == "finished"
    assert saved["report"]["model"] == "test-model"
    assert saved["report"]["stability_analysis"] == "测试解读"
    assert saved["report"]["overall_assessment"] == "测试解读"

    model.complete_json = lambda *_: SimpleNamespace(parsed={"verdict": "回测表现分化"})
    retry = results.start_interpretation(run_key)
    assert retry["job_id"] != queued["job_id"]
    with pytest.raises(ValueError, match="解读不完整"):
        run_platform_job(started[1])
    failed = results.get_interpretation(run_key)
    assert failed["job"]["status"] == "failed"
    assert failed["report"] == saved["report"]


def test_market_context_preserves_direction_changes_and_requires_benchmark():
    equity = [
        {"date": "2026-01-05", "benchmark_equity": 1.0},
        {"date": "2026-01-06", "benchmark_equity": 0.9},
        {"date": "2026-01-07", "benchmark_equity": 1.1},
        {"date": "2026-01-08", "benchmark_equity": 1.02},
    ]
    market = interpretation._market_context(equity)
    assert market["cumulative_return"] == pytest.approx(0.02)
    assert market["max_drawdown"] == pytest.approx(-0.1)
    assert [segment["return"] for segment in market["segments"]] == pytest.approx([
        -0.1, 1.1 / 0.9 - 1, 1.02 / 1.1 - 1,
    ])
    del equity[1]["benchmark_equity"]
    assert "unavailable" in interpretation._market_context(equity)
