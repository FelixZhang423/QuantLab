"""组合选股规则单元测试。"""
from __future__ import annotations

import pandas as pd
import pytest

from custom_bt.portfolio_selection import (
    select_ranked_codes,
    selection_capacity,
    validate_selection_config,
)


def _ranking(values):
    return pd.Series(values, dtype=float)


def test_top_n_returns_all_ranked_codes():
    ordered = select_ranked_codes(_ranking({"a": 1.0, "b": 3.0, "c": 2.0}), mode="top_n", top_k=2)
    assert ordered == ["b", "c", "a"]
    assert selection_capacity("top_n", 2, len(ordered)) == 2


def test_quantile_selects_fraction_of_ranked_universe():
    ordered = select_ranked_codes(
        _ranking({"a": 5.0, "b": 4.0, "c": 3.0, "d": 2.0}),
        mode="quantile",
        top_k=1,
        quantile=0.5,
    )
    assert ordered == ["a", "b"]
    assert selection_capacity("quantile", 1, len(ordered)) == 2


def test_threshold_selects_codes_at_or_above_cutoff():
    ordered = select_ranked_codes(
        _ranking({"a": 3.0, "b": 1.5, "c": 1.0, "d": 0.5}),
        mode="threshold",
        top_k=1,
        threshold=1.5,
    )
    assert ordered == ["a", "b"]
    assert selection_capacity("threshold", 1, len(ordered)) == 2


def test_buffer_keeps_existing_names_within_buffer_rank():
    ranking = _ranking({"a": 1.0, "b": 5.0, "c": 4.0, "d": 3.0})
    ordered = select_ranked_codes(
        ranking,
        mode="buffer",
        top_k=2,
        buffer_ratio=0.5,
        existing=["a", "b"],
    )
    # buffer_limit = ceil(2 * 1.5) = 3；a 排名第 4，超出缓冲带，不再优先保留。
    assert ordered == ["b", "c", "d", "a"]
    assert ordered[:2] == ["b", "c"]
    assert selection_capacity("buffer", 2, len(ordered)) == 2


def test_industry_neutral_allocates_one_seat_per_industry_first():
    ranking = _ranking({"a1": 5.0, "a2": 4.0, "a3": 3.0, "b1": 2.0})
    industries = {"a1": "A", "a2": "A", "a3": "A", "b1": "B"}
    ordered = select_ranked_codes(
        ranking,
        mode="industry_neutral",
        top_k=2,
        industries=industries,
    )
    assert ordered == ["a1", "b1"]
    assert selection_capacity("industry_neutral", 2, len(ordered)) == 2


def test_industry_neutral_uses_proportional_quotas_after_first_seat():
    ranking = _ranking({"a1": 5.0, "a2": 4.0, "a3": 3.0, "b1": 2.0})
    industries = {"a1": "A", "a2": "A", "a3": "A", "b1": "B"}
    ordered = select_ranked_codes(
        ranking,
        mode="industry_neutral",
        top_k=4,
        industries=industries,
    )
    assert ordered == ["a1", "a2", "a3", "b1"]


def test_industry_neutral_requires_industry_mapping():
    with pytest.raises(ValueError, match="industry mapping"):
        select_ranked_codes(_ranking({"a": 1.0}), mode="industry_neutral", top_k=1)


@pytest.mark.parametrize(
    "mode, quantile, threshold, buffer_ratio, message",
    [
        ("unknown", 0.1, 0.5, 0.2, "selection_mode"),
        ("top_n", 0.0, 0.5, 0.2, "selection_quantile"),
        ("top_n", 0.1, float("nan"), 0.2, "alpha_threshold"),
        ("top_n", 0.1, 0.5, -0.1, "buffer_ratio"),
    ],
)
def test_selection_config_validation(mode, quantile, threshold, buffer_ratio, message):
    with pytest.raises(ValueError, match=message):
        validate_selection_config(mode, 10, quantile, threshold, buffer_ratio)
