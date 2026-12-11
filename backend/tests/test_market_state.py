import pandas as pd
from custom_bt.market_state import analyze_market_state


def test_state_respects_signal_date():
    dates = pd.bdate_range("2025-01-01", periods=130)
    panel = pd.DataFrame([{"date": d, "code": str(j), "close": 10 * (1.001 + j * .0001) ** i} for i, d in enumerate(dates) for j in range(25)])
    cutoff = dates[100]
    result = analyze_market_state(panel, cutoff)
    assert result["available"]
    assert result["signal_date"] == cutoff.strftime("%Y-%m-%d")
    assert result["rising_ratio"] == 1
    assert "factors" not in result
    panel.loc[panel.date > cutoff, "close"] = 1e9
    assert analyze_market_state(panel, cutoff) == result


def test_short_history_is_unavailable():
    panel = pd.DataFrame({"date": pd.bdate_range("2025-01-01", periods=10), "code": "000001", "close": 10})
    assert not analyze_market_state(panel, panel.date.max())["available"]
