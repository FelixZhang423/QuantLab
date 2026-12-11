"""Pool regime using observations available by the signal date."""
from typing import Any

import numpy as np
import pandas as pd


def analyze_market_state(panel, signal_date) -> dict[str, Any]:
    if "close" not in panel.columns:
        return {"available": False, "reason": "研究面板缺少收盘价，无法识别市场状态。"}
    cutoff = pd.Timestamp(signal_date)
    frame = panel[["date", "code", "close"]].copy()
    frame["date"] = pd.to_datetime(frame["date"])
    frame["code"] = frame["code"].astype(str).str.zfill(6)
    frame["close"] = pd.to_numeric(frame["close"], errors="coerce")
    frame = frame[frame["date"] <= cutoff].drop_duplicates(["date", "code"])
    close = frame.pivot(index="date", columns="code", values="close").sort_index()
    close = close.apply(pd.to_numeric, errors="coerce").where(lambda x: x > 0)
    returns = close.pct_change(fill_method=None).replace([np.inf, -np.inf], np.nan)
    pool_returns = returns.mean(axis=1)
    trend = (1 + pool_returns).rolling(20, min_periods=20).apply(np.prod, raw=True) - 1
    vol20 = pool_returns.rolling(20, min_periods=20).std()
    vol60 = pool_returns.rolling(60, min_periods=60).std()
    ratio = vol20 / vol60.replace(0, np.nan)
    breadth = close.pct_change(20, fill_method=None)
    if close.empty or close.index[-1] != cutoff or pd.isna(trend.iloc[-1]) or pd.isna(ratio.iloc[-1]):
        return {"available": False, "reason": "信号日前有效行情不足，识别市场状态至少需要 61 个交易日。"}
    directions = pd.Series(np.where(trend > .05, "上行", np.where(trend < -.05, "下行", "震荡")), index=trend.index)
    risks = pd.Series(np.where(ratio > 1.3, "波动放大", np.where(ratio < .7, "波动收敛", "常态波动")), index=ratio.index)
    latest_breadth = breadth.iloc[-1].dropna()
    return {"available": True, "signal_date": cutoff.strftime("%Y-%m-%d"),
            "state": directions.iloc[-1] + " · " + risks.iloc[-1],
            "return_20d": float(trend.iloc[-1]), "volatility_ratio": float(ratio.iloc[-1]),
            "rising_ratio": float((latest_breadth > 0).mean()) if len(latest_breadth) else None}
