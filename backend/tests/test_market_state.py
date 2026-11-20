from types import SimpleNamespace
import pandas as pd
from custom_bt.market_state import analyze_market_state


def test_state_respects_signal_date_and_factor_direction():
    dates = pd.bdate_range("2025-01-01", periods=130)
    panel = pd.DataFrame([{"date": d, "code": str(j), "close": 10 * (1.001 + j * .0001) ** i} for i, d in enumerate(dates) for j in range(25)])
    alpha = pd.DataFrame([{"date": d, "code": str(j), "alpha": j} for d in dates for j in range(25)])
    components = [SimpleNamespace(factor_id="f1", zalpha=alpha)]
    cutoff = dates[100]
    result = analyze_market_state(panel, components, cutoff)
    assert result["available"]
    assert result["factors"][0]["days"] >= 20
    assert result["factors"][0]["rank_ic"] > .9
    panel.loc[panel.date > cutoff, "close"] = 1e9
    assert analyze_market_state(panel, components, cutoff) == result
    alpha["alpha"] *= -1
    assert analyze_market_state(panel, components, cutoff)["factors"][0]["assessment"] == "方向未获支持"


def test_short_history_is_unavailable():
    panel = pd.DataFrame({"date": pd.bdate_range("2025-01-01", periods=10), "code": "000001", "close": 10})
    assert not analyze_market_state(panel, [], panel.date.max())["available"]
