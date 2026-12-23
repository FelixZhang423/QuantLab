"""组合选股规则：TopN、行业中性、缓冲带、分位数与阈值。

回测和最新选股清单共用这里的排序/配额逻辑，保证两处口径一致。
本模块只处理「按综合分应该选哪些代码」，不处理停牌、涨跌停与成交。
"""
from __future__ import annotations

import math
from typing import Iterable, Mapping

import numpy as np
import pandas as pd

SUPPORTED_SELECTION_MODES = ("top_n", "industry_neutral", "buffer", "quantile", "threshold")


def validate_selection_config(
    mode: str,
    top_k: int,
    quantile: float,
    threshold: float,
    buffer_ratio: float,
) -> None:
    if mode not in SUPPORTED_SELECTION_MODES:
        raise ValueError(
            f"unsupported selection_mode: {mode}; "
            f"expected one of {SUPPORTED_SELECTION_MODES}"
        )
    if int(top_k) < 1:
        raise ValueError("top_k must be positive")
    if not np.isfinite(quantile) or not 0.0 < float(quantile) <= 1.0:
        raise ValueError("selection_quantile must be in (0, 1]")
    if not np.isfinite(threshold):
        raise ValueError("alpha_threshold must be finite")
    if not np.isfinite(buffer_ratio) or float(buffer_ratio) < 0.0:
        raise ValueError("buffer_ratio must be a nonnegative finite value")


def _industry_name(value: object) -> str:
    if value is None or pd.isna(value):
        return "未分类"
    text = str(value).strip()
    return text or "未分类"


def _industry_quotas(
    codes: list[str],
    industry_by_code: Mapping[str, str],
    top_k: int,
) -> dict[str, int]:
    """按行业股票数量分配 TopK 名额（每行业至少 1 个，剩余按 D'Hondt 比例）。"""
    counts: dict[str, int] = {}
    best_rank: dict[str, int] = {}
    for index, code in enumerate(codes):
        industry = industry_by_code[code]
        counts[industry] = counts.get(industry, 0) + 1
        best_rank.setdefault(industry, index)
    quotas = {industry: 0 for industry in counts}
    remaining = min(int(top_k), len(codes))
    for industry in sorted(counts, key=lambda item: best_rank[item]):
        if remaining <= 0:
            break
        quotas[industry] = 1
        remaining -= 1
    while remaining > 0:
        eligible = [industry for industry in counts if quotas[industry] < counts[industry]]
        if not eligible:
            break
        industry = max(
            eligible,
            key=lambda item: (counts[item] / (quotas[item] + 1), -best_rank[item]),
        )
        quotas[industry] += 1
        remaining -= 1
    return quotas


def select_ranked_codes(
    ranked: pd.Series,
    *,
    mode: str = "top_n",
    top_k: int = 50,
    quantile: float = 0.1,
    threshold: float = 0.5,
    buffer_ratio: float = 0.2,
    existing: Iterable[str] = (),
    industries: Mapping[str, str] | None = None,
) -> list[str]:
    """按综合分返回有序候选代码；调用方再处理可交易性并截断。

    - ``top_n``：返回全部排名，调用方取前 ``top_k`` 个可交易股票（支持向下补位）；
    - ``industry_neutral``：按行业配额返回，配额总和不超过 ``top_k``；
    - ``buffer``：先保留排名在 ``top_k * (1 + buffer_ratio)`` 内的已持有股票，
      再按排名补充新股票；
    - ``quantile``：返回排名前 ``ceil(N * quantile)`` 只；
    - ``threshold``：返回综合分不低于 ``threshold`` 的全部股票。
    """
    validate_selection_config(mode, top_k, quantile, threshold, buffer_ratio)
    if not isinstance(ranked, pd.Series):
        ranked = pd.Series(ranked)
    values = pd.to_numeric(ranked, errors="coerce").replace([np.inf, -np.inf], np.nan).dropna()
    values = values.sort_values(ascending=False, kind="mergesort")
    codes = [str(code) for code in values.index]
    if not codes:
        return []
    if mode == "top_n":
        return codes
    if mode == "quantile":
        count = max(1, int(math.ceil(len(codes) * float(quantile))))
        return codes[:count]
    if mode == "threshold":
        return [code for code in codes if float(values.loc[code]) >= float(threshold)]
    if mode == "buffer":
        position = {code: index for index, code in enumerate(codes)}
        buffer_limit = max(
            int(top_k),
            int(math.ceil(int(top_k) * (1.0 + float(buffer_ratio)))),
        )
        kept = [
            str(code)
            for code in existing
            if str(code) in position and position[str(code)] < buffer_limit
        ]
        kept = sorted(dict.fromkeys(kept), key=position.get)
        kept_set = set(kept)
        return kept + [code for code in codes if code not in kept_set]
    # industry_neutral
    if not industries:
        raise ValueError("industry_neutral selection requires industry mapping")
    industry_by_code = {
        code: _industry_name(industries.get(code)) for code in codes
    }
    quotas = _industry_quotas(codes, industry_by_code, int(top_k))
    groups: dict[str, list[str]] = {}
    for code in codes:
        groups.setdefault(industry_by_code[code], []).append(code)
    selected: set[str] = set()
    for industry, quota in quotas.items():
        selected.update(groups[industry][:quota])
    return [code for code in codes if code in selected]


def minimum_signal_count(mode: str, top_k: int, quantile: float, universe_size: int) -> int:
    if mode == "threshold":
        return 1
    if mode == "quantile":
        return math.ceil(universe_size * quantile)
    return min(top_k, universe_size)


def selection_capacity(mode: str, top_k: int, ordered_count: int) -> int:
    """本次调仓最多能持有的股票数。"""
    if mode in {"quantile", "threshold"}:
        return int(ordered_count)
    return min(int(top_k), int(ordered_count))
