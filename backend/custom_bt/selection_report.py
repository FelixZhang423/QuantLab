import math

import numpy as np
import pandas as pd


def rank_group_returns(ranked: pd.Series, opening: pd.DataFrame, ending: pd.DataFrame) -> list[dict]:
    scores = ranked.replace([np.inf, -np.inf], np.nan).dropna().sort_values(ascending=False, kind="stable")
    opened = opening["open"].reindex(scores.index)
    codes = opened[opened.gt(0) & np.isfinite(opened)].index
    if len(codes) < 3:
        return []
    returns = (ending["close"].reindex(codes) / opened.loc[codes] - 1).replace([np.inf, -np.inf], np.nan)
    groups = []
    for name, codes_in_group in zip(("high", "middle", "low"), np.array_split(codes.to_numpy(), 3)):
        values = returns.loc[codes_in_group].dropna()
        groups.append({"group": name, "ranked": len(codes_in_group), "count": len(values),
                       "return": float(values.mean()) if len(values) else None})
    return groups


def period_performance(daily: pd.DataFrame, diagnostics: dict | None) -> list[dict]:
    if daily.empty or not {"date", "account", "trade_count"} <= set(daily):
        return []
    report = daily.sort_values("date").reset_index(drop=True)
    dates = pd.to_datetime(report["date"]).dt.strftime("%Y-%m-%d")
    if diagnostics is None:
        scheduled = report.get("rebalance_scheduled", report["trade_count"].gt(0))
        starts = [i for i in range(1, len(report)) if str(scheduled.iloc[i]).lower() in {"true", "1"}]
    else:
        starts = [i for i in range(1, len(report)) if dates.iloc[i] in diagnostics]

    def account_change(before, after, column):
        start, end = before.get(column), after.get(column)
        if pd.isna(start) or pd.isna(end) or start <= 0:
            return None
        value = float(end / start - 1)
        return value if math.isfinite(value) else None

    periods = []
    next_execution = len(report)
    for start in reversed(starts):
        day = dates.iloc[start]
        saved = (diagnostics or {}).get(day, {})
        skipped = bool(saved.get("skip_reason"))
        following = next_execution
        before, end = report.iloc[start - 1], report.iloc[following - 1]
        factor = None if skipped else account_change(before, end, "account")
        benchmark = None if skipped else account_change(before, end, "benchmark_account")
        periods.append({"signal_date": dates.iloc[start - 1], "execution_date": day,
                        "end_date": None if skipped else dates.iloc[following - 1],
                        "trade_count": int(report.iloc[start]["trade_count"]),
                        "buy_count": saved.get("buy_count"), "factor_return": factor, "benchmark_return": benchmark,
                        "excess_return": factor - benchmark if factor is not None and benchmark is not None else None,
                        "groups": saved.get("groups", []), "last_period": not skipped and following == len(report),
                        **{key: saved[key] for key in ("skip_reason", "valid_signal_count", "required_signal_count",
                            "rank_rebalance_skipped", "rule_filtered_count", "rule_exit_count") if key in saved}})
        if not skipped:
            next_execution = start
    periods.reverse()
    return periods
