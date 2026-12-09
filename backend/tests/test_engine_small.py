import unittest

import pandas as pd

from custom_bt.engine import BacktestConfig, run_backtest


def _scored_panel(alpha_by_date, industries=None):
    dates = sorted(alpha_by_date)
    codes = sorted({code for values in alpha_by_date.values() for code in values})
    rows = []
    for date in dates:
        for code in codes:
            rows.append(
                {
                    "date": date,
                    "code": code,
                    "open": 10.0,
                    "close": 10.0,
                    "high": 10.0,
                    "low": 10.0,
                    "Ifsuspend": 0,
                    "if_up": 0,
                    "if_down": 0,
                    "alpha": alpha_by_date[date].get(code, float("nan")),
                }
            )
    panel = pd.DataFrame(rows)
    panel["date"] = pd.to_datetime(panel["date"])
    if industries:
        panel["industry"] = panel["code"].map(industries)
    return panel, panel[["date", "code", "alpha"]]


class EngineSmallTests(unittest.TestCase):
    def _config(self, **overrides):
        values = {
            "start_date": "2024-01-01",
            "end_date": "2024-01-03",
            "top_k": 2,
            "initial_cash": 10000.0,
            "buy_cost": 0.0,
            "sell_cost": 0.0,
            "slippage": 0.0,
            "max_weight_per_stock": 1.0,
        }
        values.update(overrides)
        return BacktestConfig(**values)

    def _last_codes(self, result):
        positions = result.positions
        last_date = positions["date"].max()
        return sorted(positions.loc[positions["date"] == last_date, "code"].tolist())

    def test_industry_neutral_spreads_topk_across_industries(self):
        panel, scores = _scored_panel(
            {
                "2024-01-01": {"000001": 3.0, "000002": 2.0, "000003": 1.0},
                "2024-01-02": {"000001": 3.0, "000002": 2.0, "000003": 1.0},
            },
            industries={"000001": "银行", "000002": "银行", "000003": "半导体"},
        )

        result = run_backtest(
            panel,
            scores,
            self._config(top_k=2, selection_mode="industry_neutral"),
        )

        # TopN 会选 000001/000002（同一行业）；行业中性各行业先占 1 席。
        self.assertEqual(self._last_codes(result), ["000001", "000003"])

    def test_quantile_selection_uses_fraction_not_top_k(self):
        panel, scores = _scored_panel(
            {
                "2024-01-01": {"000001": 4.0, "000002": 3.0, "000003": 2.0, "000004": 1.0},
                "2024-01-02": {"000001": 4.0, "000002": 3.0, "000003": 2.0, "000004": 1.0},
            }
        )

        result = run_backtest(
            panel,
            scores,
            self._config(top_k=1, selection_mode="quantile", selection_quantile=0.5),
        )

        self.assertEqual(self._last_codes(result), ["000001", "000002"])

    def test_threshold_selection_filters_by_composite_score(self):
        panel, scores = _scored_panel(
            {
                "2024-01-01": {"000001": 4.0, "000002": 3.0, "000003": 2.0, "000004": 1.0},
                "2024-01-02": {"000001": 4.0, "000002": 3.0, "000003": 2.0, "000004": 1.0},
            }
        )

        result = run_backtest(
            panel,
            scores,
            self._config(top_k=1, selection_mode="threshold", alpha_threshold=2.5),
        )

        self.assertEqual(self._last_codes(result), ["000001", "000002"])

    def test_buffer_keeps_holding_when_rank_slips_within_buffer(self):
        alpha = {
            "2024-01-01": {"000001": 3.0, "000002": 2.0, "000003": 1.0},
            "2024-01-02": {"000001": 2.0, "000002": 3.0, "000003": 1.0},
            "2024-01-03": {"000001": 2.0, "000002": 3.0, "000003": 1.0},
        }
        panel, scores = _scored_panel(alpha)

        buffered = run_backtest(
            panel,
            scores,
            self._config(top_k=1, selection_mode="buffer", buffer_ratio=1.0),
        )
        plain = run_backtest(panel, scores, self._config(top_k=1))

        self.assertEqual(self._last_codes(buffered), ["000001"])
        self.assertEqual(self._last_codes(plain), ["000002"])

    def test_topk_backtest_generates_reports(self):
        panel = pd.DataFrame(
            {
                "date": pd.to_datetime(
                    [
                        "2024-01-01",
                        "2024-01-01",
                        "2024-01-01",
                        "2024-01-02",
                        "2024-01-02",
                        "2024-01-02",
                        "2024-01-03",
                        "2024-01-03",
                        "2024-01-03",
                    ]
                ),
                "code": ["000001", "000002", "000003"] * 3,
                "open": [10, 20, 30, 11, 19, 31, 12, 18, 32],
                "close": [10, 20, 30, 11, 19, 31, 12, 18, 32],
                "high": [10, 20, 30, 11, 19, 31, 12, 18, 32],
                "low": [10, 20, 30, 11, 19, 31, 12, 18, 32],
                "Ifsuspend": [0] * 9,
                "if_up": [0] * 9,
                "if_down": [0] * 9,
                "alpha": [3, 2, 1, 1, 3, 2, 1, 2, 3],
            }
        )
        cfg = BacktestConfig(
            start_date="2024-01-01",
            end_date="2024-01-03",
            top_k=2,
            initial_cash=10000.0,
            buy_cost=0.0,
            sell_cost=0.0,
            slippage=0.0,
        )

        result = run_backtest(panel, panel[["date", "code", "alpha"]], cfg)

        benchmark = run_backtest(panel, None, cfg)
        self.assertEqual(benchmark.daily_report.iloc[1]["holding_count"], 3)
        self.assertEqual(result.daily_report.iloc[1]["holding_count"], 2)
        self.assertFalse(result.daily_report.empty)
        self.assertFalse(result.positions.empty)
        self.assertFalse(result.trades.empty)
        self.assertIn("account", result.daily_report.columns)
        self.assertIn("total_return", result.summary)


if __name__ == "__main__":
    unittest.main()
