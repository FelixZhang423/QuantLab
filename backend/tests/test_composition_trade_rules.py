from dataclasses import replace

import pandas as pd
import pytest

from custom_bt.composition_screen import build_latest_screen
from custom_bt.composition_trade_rules import CompositionTradeSignals
from custom_bt.engine import BacktestConfig, run_backtest
from custom_bt.factor_composition import _components_from_saved_weights


def test_xk_uses_same_day_knowledge_and_white_is_sell():
    signals = CompositionTradeSignals("XK", "date,code,available_date,XC_COLOR\n"
        "2024-01-02,1,2024-01-02,0\n2024-01-02,2,2024-01-03,1\n2024-01-02,3,2024-01-02,1\n")
    assert signals.on(pd.Timestamp("2024-01-02")) == {"000001": "sell", "000003": "buy"}
    assert signals.on(pd.Timestamp("2024-01-03")) == {}
    with pytest.raises(ValueError, match="重复"):
        CompositionTradeSignals("XK", "date,code,available_date,XC_COLOR\n"
            "2024-01-02,1,2024-01-02,0\n2024-01-02,000001,2024-01-02,1\n")


def test_youyou_decodes_ranges_and_distinguishes_neutral_from_missing():
    signals = CompositionTradeSignals("YOUYOU1", "date,code,available_date,YY\n"
        "2024-01-02,1,2024-01-02,36\n2024-01-02,2,2024-01-02,48\n"
        "2024-01-02,3,2024-01-02,2\n2024-01-02,4,2024-01-03,39\n")
    assert signals.on(pd.Timestamp("2024-01-02")) == {"000001": "buy", "000002": "sell", "000003": "neutral"}
    assert signals.on(pd.Timestamp("2024-01-03")) == {}


def test_d4_only_uses_confirmed_pivots_known_on_the_signal_date():
    signals = CompositionTradeSignals("D4", "date,code,available_date,DHT,DIRECT\n"
        "2024-01-05,1,2024-01-05,0,7\n"
        "2024-01-01,1,2024-01-05,1,2\n"
        "2024-01-02,1,2024-01-04,1,10\n"
        "2024-01-03,1,2024-01-03,0,11\n"
        "2024-01-04,1,2024-01-04,0,11\n"
        "2024-01-06,1,2024-01-06,1,20\n"
        "2024-01-07,1,2024-01-07,0,20\n"
        "2024-01-08,2,2024-01-08,0,21\n")
    assert [signals.on(pd.Timestamp(day)).get("000001") for day in pd.date_range("2024-01-01", periods=8)] == [
        None, None, "neutral", "buy", "sell", "neutral", "neutral", None,
    ]
    assert signals.on(pd.Timestamp("2024-01-08"))["000002"] == "neutral"


def test_combined_rule_requires_three_buy_votes_without_veto_or_two_sell_votes():
    def csv_for(field, records):
        return f"date,code,available_date,{field}\n" + "".join(
            f"2024-01-02,{code},2024-01-02,{value}\n" for code, value in records
        )

    files = {
        "LC": csv_for("COLOR", [(1, 1), (2, 1), (3, 2), (4, 1)]),
        "XK": csv_for("XC_COLOR", [(1, 1), (2, 4), (3, 0)]),
        "YOUYOU1": csv_for("YY", [(1, 32), (2, 31), (3, 2)]),
        "D4": csv_for("DHT,DIRECT", [(1, "1,5"), (2, "0,11")]) + "2024-01-01,2,2024-01-02,1,10\n",
    }
    signals = CompositionTradeSignals("VOTE", signal_files=files)
    assert signals.on(pd.Timestamp("2024-01-02")) == {
        "000001": "buy", "000002": "neutral", "000003": "sell", "000004": "neutral",
    }
    assert set(signals.metadata["signal_sha256_by_rule"]) == set(files)
    with pytest.raises(ValueError, match="分别上传"):
        CompositionTradeSignals("VOTE", signal_files={"LC": files["LC"]})


def test_rule_uses_fixed_slots_can_exit_on_factor_gap_and_respects_open_limit():
    days = pd.date_range("2024-01-01", periods=4)
    panel = pd.DataFrame([
        (date, code, 10, 10, 0, 10 if i == 2 and code == "000002" else 9)
        for i, date in enumerate(days) for code in ["000001", "000002", "000003"]
    ], columns=["date", "code", "open", "close", "Ifsuspend", "limit_down_price"])
    scores = panel[["date", "code"]].assign(alpha=[3.0, 2.0, 1.0] * 4)
    scores.loc[scores["date"] == days[1], "alpha"] = float("nan")
    signals = CompositionTradeSignals("LC", "date,code,available_date,COLOR\n"
        "2024-01-01,2,2024-01-01,1\n2024-01-02,2,2024-01-02,2\n2024-01-03,2,2024-01-03,2\n")
    config = BacktestConfig("2024-01-01", "2024-01-04", top_k=2, initial_cash=1000,
                            commission=0, min_cost=0, transfer_fee=0, stamp_duty=0, slippage=0,
                            max_weight_per_stock=1)
    result = run_backtest(panel, scores, config, trade_signals=signals)
    assert result.daily_report["stock_value"].tolist() == [0, 500, 500, 0]
    assert result.trades[["code", "side", "reason"]].values.tolist() == [
        ["000002", "buy", "rebalance"], ["000002", "sell", "rule_sell"],
    ]
    blocked = result.rebalances["2024-01-03"]["stocks"][0]
    assert blocked["rule_exit"] and blocked["reason"] == "limit_down"

    sellable = panel.assign(limit_down_price=9)
    result = run_backtest(sellable, scores, replace(config, end_date="2024-01-03"), trade_signals=signals)
    assert result.rebalances["2024-01-03"]["rank_rebalance_skipped"]
    assert result.daily_report["stock_value"].iloc[-1] == 0

    components = _components_from_saved_weights(panel, [{"factor_id": "f", "expression": "close", "weight": 1}])
    screen = build_latest_screen(scores, components, panel, 2, signal_date=days[0],
                                 max_weight_per_stock=1, trade_signals=signals)
    assert [row["code"] for row in screen["rows"] if row["selected"]] == ["000002"]
    assert screen["planned_stock_exposure"] == 0.5
    skipped_screen = build_latest_screen(scores, components, panel, 2, signal_date=days[1],
                                         existing_holdings=["000002"], trade_signals=signals)
    assert skipped_screen["skip_reason"] == "insufficient_signals"
    assert skipped_screen["rule_exit_codes"] == ["000002"]
