"""Historical candidate eligibility using the stock risk module's scoring policy."""
from __future__ import annotations

import pandas as pd

from custom_bt.stock_risk import GROUPS, RiskSettings, score_pool
from repositories.local_store import normalize_code
from repositories.snapshot_store import create_or_reuse_snapshot, load_snapshot


def profile_candidates(prices, start_date, end_date, group, settings):
    """Score at the first session and every configured interval, using data through that session."""
    start, end = pd.Timestamp(start_date), pd.Timestamp(end_date)
    candidates = {}
    eligible = frozenset()
    first = prices.index.searchsorted(start)
    stop = prices.index.searchsorted(end, side="right")
    for index in range(first, stop):
        day = prices.index[index]
        if (index - first) % settings.update_sessions == 0:
            window = prices.iloc[max(0, index + 1 - settings.window):index + 1]
            eligible = frozenset(row["code"] for row in score_pool(window, settings) if row["group"] == group)
        candidates[day] = eligible
    return candidates


def load_profile_candidates(codes, *, pool_id, profile, start_date, end_date, snapshot_root=None, as_of=None, snapshot_id=None):
    settings = RiskSettings.model_validate(profile["settings"])
    group = profile["group"]
    if group not in GROUPS:
        raise ValueError("无效的风险画像")
    if pd.Timestamp(end_date) < pd.Timestamp(start_date):
        raise ValueError("信号日早于该组合的风险分类起点")
    universe = sorted({normalize_code(str(code)) for code in codes})
    if snapshot_id is None:
        warmup = pd.Timestamp(start_date) - pd.Timedelta(days=settings.window * 2 + 40)
        snapshot_id = create_or_reuse_snapshot(
            universe, ["close"], warmup, end_date, pool_id=pool_id, snapshot_root=snapshot_root, as_of=as_of,
        )["snapshot_id"]
    panel = load_snapshot(snapshot_id, columns=["date", "code", "close"], snapshot_root=snapshot_root)
    panel["date"] = pd.to_datetime(panel["date"])
    panel["code"] = panel["code"].astype(str).map(normalize_code)
    prices = panel.pivot(index="date", columns="code", values="close").sort_index().reindex(columns=universe)
    return profile_candidates(prices, start_date, end_date, group, settings), snapshot_id
