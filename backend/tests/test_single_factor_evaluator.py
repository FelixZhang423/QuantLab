"""退化表达式必须在进入 IC 计算前被判负。"""
import sys
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from single_factor.data import PanelData
from single_factor.evaluator import SingleFactorEvaluator
from single_factor.expression import NamedFeature, simplify_expression
from single_factor._vendor.alphagen.data.expression import (
    Abs,
    Constant,
    Div,
    Mul,
    Normalize,
    Quantile,
    Reverse,
    Scale,
    ZScore,
)
from custom_bt.canonical_expression import serialize_alphagen_expression


def make_evaluator() -> SingleFactorEvaluator:
    rng = np.random.default_rng(0)
    panel = PanelData(
        {"close": rng.normal(10, 1, (30, 5))},
        dates=pd.bdate_range("2024-01-01", periods=30),
        stock_ids=[f"{index:06d}" for index in range(5)],
        max_backtrack_days=0,
        max_future_days=2,
    )
    return SingleFactorEvaluator(panel, target_horizon=1)


class DegenerateExpressionTests(unittest.TestCase):
    def test_raw_field_has_zero_score_and_is_rejected(self):
        metrics = make_evaluator().evaluate(NamedFeature("close"))
        self.assertEqual(metrics.score, 0.0)
        self.assertFalse(metrics.accepted)
        self.assertIn("no operator", metrics.reason)
        self.assertTrue(np.isnan(metrics.ic))

    def test_constant_without_operator_has_zero_score_and_is_rejected(self):
        metrics = make_evaluator().evaluate(Constant(1.0))
        self.assertEqual(metrics.score, 0.0)
        self.assertFalse(metrics.accepted)
        self.assertIn("no operator", metrics.reason)
        self.assertTrue(np.isnan(metrics.ic))

    def test_constant_cross_section_with_operator_is_rejected(self):
        metrics = make_evaluator().evaluate(Mul(NamedFeature("close"), 0.0))
        self.assertEqual(metrics.score, 0.0)
        self.assertFalse(metrics.accepted)
        self.assertIn("degenerate cross-section", metrics.reason)
        self.assertTrue(np.isnan(metrics.ic))

    def test_infinite_factor_has_zero_score_and_is_rejected(self):
        metrics = make_evaluator().evaluate(Div(Constant(1.0), Constant(0.0)))
        self.assertEqual(metrics.score, 0.0)
        self.assertFalse(metrics.accepted)
        self.assertIn("inf_ratio=1.00", metrics.reason)
        self.assertTrue(np.isnan(metrics.ic))

    def test_redundant_abs_chain_is_collapsed(self):
        expr = Abs(Abs(Abs(NamedFeature("close"))))
        self.assertEqual(make_evaluator().evaluate(expr).expression, "abs(close)")

    def test_candidate_preserves_repeated_cross_sectional_operators(self):
        evaluator = make_evaluator()
        for operator, name in (
            (Normalize, "normalize"),
            (Quantile, "quantile"),
            (Scale, "scale"),
            (ZScore, "zscore"),
        ):
            with self.subTest(operator=name):
                expr = operator(operator(NamedFeature("close")))
                self.assertEqual(evaluator.evaluate(expr).expression, f"{name}({name}(close))")

    def test_abs_reverse_chain_is_collapsed(self):
        expr = Abs(Reverse(Abs(Reverse(NamedFeature("close")))))
        self.assertEqual(
            serialize_alphagen_expression(simplify_expression(expr)),
            "abs(close)",
        )

    def test_double_reverse_collapses_to_raw_field_and_is_rejected(self):
        metrics = make_evaluator().evaluate(Reverse(Reverse(NamedFeature("close"))))
        self.assertFalse(metrics.accepted)
        self.assertIn("no operator", metrics.reason)


if __name__ == "__main__":
    unittest.main()


def test_candidate_evaluation_never_reads_holdout():
    from unittest.mock import patch
    from single_factor.evaluator import SegmentMetrics
    evaluator = make_evaluator()
    evaluator.valid_panel = object()
    evaluator.test_panel = object()
    good = SegmentMetrics(ic=0.5, rank_ic=0.5, icir=1.0, coverage=1.0, valid_days=10)
    def segment(expr, panel):
        assert panel is not evaluator.test_panel
        return good
    with patch.object(evaluator, "_segment_metrics", side_effect=segment):
        result = evaluator.evaluate(Mul(NamedFeature("close"), 0.0))
    assert result.accepted
    assert "test" not in result.segments
    with patch.object(evaluator, "_segment_metrics", return_value=good) as evaluate:
        frozen = Abs(Abs(NamedFeature("close")))
        assert evaluator.evaluate_holdout(frozen) == good
        evaluate.assert_called_once_with(frozen, evaluator.test_panel)
