import pandas as pd
import pytest
from custom_bt.engine import BacktestConfig, run_backtest
from custom_bt.selection_report import period_performance


def run(rows, **options):
    panel = pd.DataFrame(rows, columns=["date", "code", "open", "close", "alpha", "Ifsuspend"])
    cfg = dict(start_date="2024-01-01", end_date="2024-01-04", top_k=2,
               initial_cash=1000, buy_cost=0, sell_cost=0, min_cost=0,
               slippage=0, max_weight_per_stock=0.5)
    cfg.update(options)
    return run_backtest(panel, panel[["date", "code", "alpha"]], BacktestConfig(**cfg))


def test_trade_then_same_day_close_valuation():
    r = run([("2024-01-01", "1", 10, 10, 1, 0),
             ("2024-01-02", "1", 20, 30, 1, 0)])
    assert r.daily_report.account.tolist() == [1000, 1250]
    assert r.positions.date.min() == pd.Timestamp("2024-01-02")
    assert r.trades.date.min() == pd.Timestamp("2024-01-02")


def test_suspended_sale_and_missing_quote_preserve_value():
    r = run([("2024-01-01", "1", 10, 10, 1, 0),
             ("2024-01-02", "1", 10, 10, float("nan"), 0),
             ("2024-01-03", "1", float("nan"), float("nan"), 0, 1),
             ("2024-01-04", "2", 10, 10, 1, 0)])
    assert r.daily_report.account.tolist() == [1000]*4
    assert r.trades.side.tolist() == ["buy"]
    assert len(r.positions) == 3


def test_retained_overweight_name_is_trimmed():
    r = run([("2024-01-01", "1", 10, 10, 1, 0),
             ("2024-01-02", "1", 10, 20, 1, 0),
             ("2024-01-03", "1", 20, 20, 1, 0)])
    assert r.trades.side.tolist() == ["buy", "sell"]
    assert r.positions.iloc[-1].weight == pytest.approx(0.5)


@pytest.mark.parametrize("missing_day", [False, True])
def test_signal_gap_keeps_positions_and_extends_previous_period(missing_day):
    rows = [
        (date, code, 10, 10, alpha, 0)
        for date, scores in [
            ("2024-01-01", (3, 2, 1)),
            ("2024-01-02", (None, float("inf"), 1)),
            ("2024-01-03", (1, 3, 2)),
            ("2024-01-04", (1, 3, 2)),
        ]
        for code, alpha in zip(("1", "2", "3"), scores)
    ]
    panel = pd.DataFrame(rows, columns=["date", "code", "open", "close", "alpha", "Ifsuspend"])
    scores = panel[["date", "code", "alpha"]]
    if missing_day:
        scores = scores[scores.date != "2024-01-02"]
    config = BacktestConfig("2024-01-01", "2024-01-04", top_k=2, max_weight_per_stock=0.5)
    result = run_backtest(panel, scores, config)
    positions = result.positions.pivot(index="date", columns="code", values="shares")
    pd.testing.assert_series_equal(positions.iloc[0], positions.iloc[1], check_names=False)
    assert not result.trades.date.eq(pd.Timestamp("2024-01-03")).any()
    assert result.trades.date.eq(pd.Timestamp("2024-01-04")).any()
    skipped = result.rebalances["2024-01-03"]
    assert skipped["skip_reason"] == "insufficient_signals"
    assert skipped["valid_signal_count"] == (0 if missing_day else 1)
    assert skipped["required_signal_count"] == 2
    periods = period_performance(result.daily_report, result.rebalances)
    assert periods[0]["end_date"] == "2024-01-03"
    assert periods[1]["factor_return"] is None
    assert periods[1]["skip_reason"] == "insufficient_signals"


@pytest.mark.parametrize("options", [{"price": "close"}, {"rebalance_freq": "3W"}])
def test_unsupported_execution_config_is_rejected(options):
    with pytest.raises(ValueError):
        run([("2024-01-01", "1", 10, 10, 1, 0)], **options)


def test_execution_uses_trading_day_open_and_limits():
    panel = pd.DataFrame([
        ("2024-01-01", "600001", 10, 10, 11, 9, 1, 0, 3),
        ("2024-01-01", "300001", 10, 10, 12, 8, 1, 0, 2),
        ("2024-01-01", "600002", 10, 10, 11, 9, 1, 0, 1),
        ("2024-01-02", "600001", 11, 11, 11, 9, 1, 0, 0),
        ("2024-01-02", "300001", 11, 12, 12, 8, 1, 0, 0),
        ("2024-01-02", "600002", 10.99, 11, 11, 9, 1, 0, 0),
        ("2024-01-03", "300001", 8, 8, 12, 8, 0, 0, float("nan")),
        ("2024-01-03", "600002", 9.01, 9, 11, 9, 0, 1, float("nan")),
    ], columns=["date", "code", "open", "close", "limit_up_price", "limit_down_price", "if_up", "if_down", "alpha"])
    config = BacktestConfig("2024-01-01", "2024-01-03", top_k=3,
                            slippage=0.01, max_weight_per_stock=0.3, selection_mode="threshold")
    result = run_backtest(panel, panel[["date", "code", "alpha"]], config)
    trades = result.trades.set_index(["side", "code"])
    assert set(trades.index) == {("buy", "300001"), ("buy", "600002"), ("sell", "600002")}
    assert trades.loc[("buy", "600002"), "price"] == pytest.approx(11)
    assert trades.loc[("sell", "600002"), "price"] == pytest.approx(9)
    assert result.positions.loc[result.positions.date == pd.Timestamp("2024-01-03"), "code"].tolist() == ["300001"]


def test_missing_and_unlimited_are_distinct_and_limit_switch_only_controls_blocking():
    panel = pd.DataFrame([
        ("2024-01-01", code, 10, 10, upper, lower, status, 1)
        for code, upper, lower, status in [
            ("600001", None, None, "missing"),
            ("600002", None, None, "unlimited"),
            ("600003", 10, 8, "limited"),
        ]
    ], columns=["date", "code", "open", "close", "limit_up_price", "limit_down_price", "price_limit_status", "alpha"])
    panel = pd.concat([panel, panel.assign(date="2024-01-02")], ignore_index=True)
    config = BacktestConfig("2024-01-01", "2024-01-02", top_k=3, slippage=0.01)
    scores = panel[["date", "code", "alpha"]]
    result = run_backtest(panel, scores, config)
    assert set(result.trades.code) == {"600001", "600002"}
    assert result.summary["missing_limit_buy_checks"] == 1
    config.exclude_limit_up_buy = False
    result = run_backtest(panel, scores, config)
    assert result.trades.set_index("code").loc["600003", "price"] == 10
    assert result.summary["missing_limit_buy_checks"] == 0
