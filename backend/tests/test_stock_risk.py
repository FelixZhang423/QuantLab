from datetime import date

import pandas as pd
import pytest

from custom_bt.stock_risk import METRICS, MetricSetting, RiskSettings, score_pool
from custom_bt.composition_risk import profile_candidates
from custom_bt.engine import BacktestConfig, run_backtest
from services import stock_risk_service as service


def settings():
    return RiskSettings(metrics={key: MetricSetting(days=4, weight=20) for key in METRICS})


def test_drawdown_scores_rank_positive_depths_and_exclude_gaps():
    frame = pd.DataFrame({
        "000001": [10, 11, 12, 13],
        "000002": [10, 8, 10, 10],
        "000003": [10, 9, 8, 7],
        "000004": [10, None, 9, 10],
    })
    rows = score_pool(frame, settings())
    assert [row["group"] for row in rows] == ["low", "medium", "high", "insufficient"]
    assert [row["score"] for row in rows[:3]] == pytest.approx([0, 50, 100])
    high = rows[2]["metrics"]
    assert high["long_max"] == pytest.approx(.3)
    assert high["average"] == pytest.approx(.15)
    assert high["ulcer"] == pytest.approx((.14 / 4) ** .5)
    assert high["duration"] == 3
    assert rows[3]["valid_days"] == 3


def test_composition_risk_uses_only_signal_date_history_and_keeps_topk_as_upper_bound():
    dates = pd.bdate_range("2024-01-01", periods=7)
    prices = pd.DataFrame({
        "000001": [10, 11, 12, 13, 12, 9, 8],
        "000002": [10, 9, 10, 10, 10, 11, 12],
        "000003": [10, 9, 8, 7, 7, 7, 7],
    }, index=dates)
    policy = settings()
    policy.update_sessions = 2
    early = profile_candidates(prices.iloc[:4], dates[3], dates[3], "low", policy)
    profiles = profile_candidates(prices, dates[3], dates[6], "low", policy)
    assert profiles[dates[3]] == early[dates[3]] == {"000001"}
    assert profiles[dates[4]] == profiles[dates[3]]
    assert profiles[dates[5]] == {"000002"}

    panel = prices.rename_axis("date").reset_index().melt(id_vars=["date"], var_name="code", value_name="close")
    panel["open"] = panel["close"]
    scores = panel[["date", "code"]].assign(alpha=panel["code"].astype(int))
    config = BacktestConfig(str(dates[3].date()), str(dates[6].date()), top_k=2)
    result = run_backtest(panel, scores, config, risk_candidates=profiles)
    first = result.rebalances[str(dates[4].date())]
    assert first["valid_signal_count"] == first["required_signal_count"] == 1
    buys = result.trades[result.trades["side"] == "buy"]
    assert set(buys["code"]) == {"000001", "000002"}
    assert set(buys.loc[buys["date"] == dates[6], "code"]) == {"000002"}
    original = run_backtest(panel, scores, config)
    assert original.trades.iloc[0]["code"] == "000003"


def test_saved_risk_details_and_trading_session_refresh(tmp_path, monkeypatch):
    from types import SimpleNamespace
    monkeypatch.setattr(service.common, "VAR_ROOT", tmp_path)
    dates = pd.bdate_range("2026-01-05", periods=12)
    monkeypatch.setattr(service, "get_pool", lambda _: {"codes": ["000001"]})
    monkeypatch.setattr(service.clickhouse, "live_dim_profiles", lambda: SimpleNamespace(data={"000001": {"name": "样本"}}))
    monkeypatch.setattr(service.company_source, "trading_dates", lambda start, end: [
        str(d.date()) for d in dates if start <= str(d.date()) <= end
    ])
    monkeypatch.setattr(service.company_source, "load_panel", lambda codes, start, end, **kwargs: pd.DataFrame(
        [{"date": d, "code": codes[0], "close": 10 - i / 10}
         for i, d in enumerate(dates) if start <= str(d.date()) <= end]
    ))
    policy = settings()
    policy.update_sessions = 4
    first = service.classify_pool("pool", date(2026, 1, 8), policy)
    assert first["rows"][0]["name"] == "样本"
    assert service.classify_pool("pool", date(2026, 1, 13), policy, automatic=True) is None
    second = service.classify_pool("pool", date(2026, 1, 14), policy, automatic=True)
    assert second["evaluation_date"] == "2026-01-14"
    detail = service.stock_detail("pool", second["run_id"], "000001")
    assert len(detail["curve"]) == 4
    assert detail["curve"][-1]["drawdown"] > 0
    assert [entry["date"] for entry in detail["history"]] == ["2026-01-14", "2026-01-08"]
