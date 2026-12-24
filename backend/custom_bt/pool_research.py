"""Point-in-time market statistics for the composition workbench."""
from __future__ import annotations

from math import sqrt

import numpy as np
import pandas as pd

from repositories import clickhouse, company_source, snapshot_store


DAILY_FIELDS = ["close", "amount", "TurnoverRate"]
STYLE_FIELDS = ["val_TotalMV", "val_PB"]


def _number(value):
    return float(value) if pd.notna(value) and np.isfinite(value) else None


def _breadth(values, condition):
    valid = values.dropna()
    return (float(condition(valid).mean()), len(valid)) if len(valid) else (None, 0)


def _style_returns(characteristic, stock_returns):
    # Form groups from the previous close. Average ranks keep ties together.
    prior = characteristic.shift(1)
    ranks = prior.rank(axis=1, pct=True)
    enough_names = prior.count(axis=1) >= 3
    low = stock_returns.where(ranks <= 1 / 3).mean(axis=1).where(enough_names)
    high = stock_returns.where(ranks > 2 / 3).mean(axis=1).where(enough_names)
    return low, high


def market_statistics(panel: pd.DataFrame, *, start_date, end_date, sessions: int) -> dict:
    data = panel.copy()
    data["date"] = pd.to_datetime(data["date"])
    data = data.loc[data["date"] <= pd.Timestamp(end_date)]
    if data.empty:
        raise ValueError("所选股票池在截止日前没有行情")

    def matrix(field):
        if field not in data:
            return pd.DataFrame(np.nan, index=close.index, columns=close.columns)
        values = data.pivot(index="date", columns="code", values=field).sort_index().apply(pd.to_numeric, errors="coerce")
        return values.replace([np.inf, -np.inf], np.nan)

    close = matrix("close").where(lambda values: values > 0)
    returns = close.pct_change(fill_method=None).replace([np.inf, -np.inf], np.nan)
    pool_returns = returns.mean(axis=1)
    net = (1 + pool_returns.fillna(0)).cumprod()
    moving_average = net.where(pool_returns.notna()).rolling(20).mean()
    shown = net.loc[pd.Timestamp(start_date):] if start_date else net.tail(sessions)
    if len(shown) < 2 or not pool_returns.loc[shown.index[1:]].notna().any():
        raise ValueError("分析区间有效行情不足")
    last = shown.index[-1]
    base = shown.iloc[0]
    chart = [
        {"date": date.date().isoformat(), "equity": _number(value / base),
         "ma20": _number(moving_average.loc[date] / base)}
        for date, value in shown.items()
    ]
    metrics = []

    def add(key, label, value, unit="percent", samples=None):
        metrics.append({"id": key, "label": label, "value": _number(value), "unit": unit, "samples": samples})

    add("interval_return", "区间等权收益", shown.iloc[-1] / base - 1)
    add("signal_coverage", "当日有效涨跌样本", returns.iloc[-1].count(), "count")
    vol20 = pool_returns.rolling(20).std() * sqrt(252)
    vol60 = pool_returns.rolling(60).std() * sqrt(252)
    for window, vol in ((20, vol20), (60, vol60)):
        recent = pool_returns.tail(window)
        value = (1 + recent).prod() - 1 if recent.count() == window else None
        add(f"return_{window}d", f"{window} 日收益", value, samples=int(recent.count()))
        add(f"vol_{window}d", f"{window} 日年化波动率", vol.iloc[-1], samples=int(recent.count()))
    reference = vol20.iloc[:-1].dropna().tail(252)
    add("vol_percentile", "20 日波动历史分位", (reference <= vol20.iloc[-1]).mean()
        if len(reference) == 252 and pd.notna(vol20.iloc[-1]) else None, samples=len(reference))
    prior_ma = moving_average.shift(5).iloc[-1]
    add("ma20_slope", "净值 MA20 五日变化", moving_average.iloc[-1] / prior_ma - 1 if prior_ma > 0 else None)
    rising, count = _breadth(returns.iloc[-1], lambda values: values > 0)
    add("rising_share", "当日上涨股票占比", rising, samples=count)
    distance = (close / close.rolling(20).mean() - 1).iloc[-1]
    above_ma, count = _breadth(distance, lambda values: values > 0)
    add("above_ma20", "站上个股 MA20 占比", above_ma, samples=count)

    drawdown = shown / shown.cummax() - 1
    add("drawdown", "区间当前回撤", drawdown.iloc[-1])
    add("max_drawdown", "区间最大回撤", drawdown.min())
    if drawdown.iloc[-1] == 0:
        repair = 1 if drawdown.min() < 0 else None
    else:
        latest_peak = np.flatnonzero(drawdown.to_numpy() == 0)[-1]
        trough = drawdown.iloc[latest_peak:].min()
        repair = 1 - drawdown.iloc[-1] / trough if trough < 0 else None
    add("recovery", "最近一轮回撤修复率", repair)
    dispersion = returns.std(axis=1).tail(20)
    add("dispersion", "近 20 日平均横截面离散度", dispersion.mean() if dispersion.count() == 20 else None,
        samples=int(dispersion.count()))

    for field, key, name, aggregate in (
        ("amount", "amount_change", "成交额", "sum"), ("TurnoverRate", "turnover_change", "平均换手率", "mean"),
    ):
        values = matrix(field).where(lambda value: value >= 0).tail(40)
        # Use a common set of stocks across the two windows.
        values = values.loc[:, values.notna().all(axis=0)]
        change = None
        if len(values) == 40 and len(values.columns):
            daily = values.sum(axis=1) if aggregate == "sum" else values.mean(axis=1)
            prior = daily.iloc[:20].mean()
            if prior > 0:
                change = daily.iloc[20:].mean() / prior - 1
        add(key, f"{name}近 20 日较前 20 日变化", change, samples=len(values.columns) if len(values) == 40 else 0)

    for key, label, characteristic in (
        ("size", "市值", matrix("val_TotalMV").where(lambda value: value > 0)),
        ("valuation", "市净率", matrix("val_PB").where(lambda value: value > 0)),
        ("momentum", "20 日动量", close.pct_change(20, fill_method=None)),
    ):
        low, high = _style_returns(characteristic, returns)
        shared = pd.DataFrame({"low": low, "high": high}).loc[shown.index[1:]].dropna()
        for group, title in (("low", "低组"), ("high", "高组")):
            add(f"{key}_{group}", f"{label}{title}收益", (1 + shared[group]).prod() - 1 if len(shared) else None, samples=len(shared))
    return {"start_date": shown.index[0].date().isoformat(), "end_date": last.date().isoformat(),
            "chart": chart, "metrics": metrics, "observations": len(shown),
            "method": "按所选固定股票池的收盘价计算，有效股票日收益等权串联，图从区间首日归一。20 日和 60 日指标从截止日向前取样，可涵盖图区以外的交易日。波动率按 252 日年化，历史分位以此前 252 个有效读数为参照。风格组用前一交易日分组并按共同有效日累计。"}


def load_market_statistics(pool_id, codes, start_date, end_date, sessions, *, snapshot_root):
    latest = end_date or company_source.meta()["date_max"]
    if not latest:
        raise ValueError("无法确定行情截止日")
    # Include the pre-window 252 volatility observations and the 20-day warmup.
    warmup = pd.Timestamp(start_date or latest) - pd.Timedelta(days=620 if start_date else 620 + sessions * 2)
    fields = DAILY_FIELDS + STYLE_FIELDS
    try:
        manifest = snapshot_store.create_or_reuse_snapshot(codes, fields, warmup, latest, pool_id=pool_id, snapshot_root=snapshot_root)
    except clickhouse.LiveDBError:
        manifest = snapshot_store.create_or_reuse_snapshot(codes, DAILY_FIELDS, warmup, latest, pool_id=pool_id, snapshot_root=snapshot_root)
    snapshot_id = manifest["snapshot_id"]
    panel = snapshot_store.load_snapshot(snapshot_id, snapshot_root=snapshot_root)
    return {"pool_id": pool_id, "snapshot_id": snapshot_id,
            **market_statistics(panel, start_date=start_date, end_date=latest, sessions=sessions)}
