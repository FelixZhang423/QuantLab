"""Cross-sectional risk scoring on daily closing prices."""
from __future__ import annotations

import numpy as np
import pandas as pd
from pydantic import BaseModel, Field, model_validator


METRICS = ("long_max", "short_max", "average", "ulcer", "duration")
GROUPS = ("low", "medium", "high")
PROFILES = {"low": "稳健型", "medium": "平衡型", "high": "进取型"}


class MetricSetting(BaseModel):
    days: int = Field(ge=2, le=756)
    weight: float = Field(ge=0, le=100)


class RiskSettings(BaseModel):
    metrics: dict[str, MetricSetting] = Field(default_factory=lambda: {
        key: MetricSetting(days=days, weight=weight)
        for key, days, weight in zip(METRICS, (252, 60, 120, 120, 252), (30, 20, 15, 25, 10))
    })
    group_ratios: tuple[float, float, float] = (1, 1, 1)
    update_sessions: int = Field(default=20, ge=1, le=252)

    @model_validator(mode="after")
    def valid_weights_and_ratios(self):
        if set(self.metrics) != set(METRICS) or abs(sum(m.weight for m in self.metrics.values()) - 100) > 1e-6:
            raise ValueError("五项指标的权重合计须为 100%")
        if any(not np.isfinite(x) or not 0 < x <= 100 for x in self.group_ratios):
            raise ValueError("三个分组的相对比例须大于 0 且不超过 100")
        return self

    @property
    def window(self):
        return max(m.days for m in self.metrics.values())


def group_counts(size: int, ratios: tuple[float, float, float]) -> list[int]:
    quotas = [size * x / sum(ratios) for x in ratios]
    counts = [int(q) for q in quotas]
    for i in sorted(range(3), key=lambda i: (-(quotas[i] - counts[i]), i))[:size - sum(counts)]:
        counts[i] += 1
    return counts


def drawdowns(prices):
    return 1 - prices / np.maximum.accumulate(prices)


def score_pool(prices: pd.DataFrame, settings: RiskSettings) -> list[dict]:
    rows = []
    for code, series in prices.items():
        values = series.tail(settings.window).to_numpy(dtype=float)
        if len(values) != settings.window or not (np.isfinite(values) & (values > 0)).all():
            rows.append({"code": code, "group": "insufficient", "valid_days": int(np.sum(np.isfinite(values) & (values > 0)))})
            continue
        depths = {key: drawdowns(values[-settings.metrics[key].days:]) for key in METRICS}
        longest = current = 0
        for depth in depths["duration"]:
            current = current + 1 if depth > 0 else 0
            longest = max(longest, current)
        rows.append({"code": code, "valid_days": len(values), "metrics": {
            "long_max": float(depths["long_max"].max()),
            "short_max": float(depths["short_max"].max()),
            "average": float(depths["average"].mean()),
            "ulcer": float(np.sqrt(np.mean(depths["ulcer"] ** 2))),
            "duration": longest,
        }})
    eligible = [row for row in rows if "metrics" in row]
    if not eligible:
        return rows

    raw = pd.DataFrame([row["metrics"] for row in eligible], columns=METRICS)
    percentiles = (raw.rank(method="average") - 1) * (100 / (len(eligible) - 1)) if len(eligible) > 1 else raw * 0 + 50
    for row, ranks in zip(eligible, percentiles.to_dict("records")):
        row["percentiles"] = ranks
        row["score"] = sum(ranks[k] * settings.metrics[k].weight / 100 for k in METRICS)
    eligible.sort(key=lambda row: (row["score"], row["code"]))
    labels = (group for group, n in zip(GROUPS, group_counts(len(eligible), settings.group_ratios)) for _ in range(n))
    for rank, (row, group) in enumerate(zip(eligible, labels), 1):
        row.update(rank=rank, group=group, profile=PROFILES[group])
    return eligible + [row for row in rows if row["group"] == "insufficient"]
