from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Mapping
import math

import numpy as np
import pandas as pd

from custom_bt.metrics import annual_metrics, performance_summary
from custom_bt.composition_trade_rules import CompositionTradeSignals, apply_trade_rule, fixed_slot_weight
from custom_bt.selection_report import rank_group_returns
from custom_bt.portfolio_selection import (
    select_ranked_codes,
    minimum_signal_count,
    selection_capacity,
    validate_selection_config,
)


@dataclass
class BacktestConfig:
    start_date: str
    end_date: str
    top_k: int = 50
    rebalance_freq: str = "1D"
    price: str = "next_open"
    initial_cash: float = 100_000_000.0
    buy_cost: float | None = None
    sell_cost: float | None = None
    commission: float = 0.0003
    transfer_fee: float = 0.00001
    stamp_duty: float = 0.0005
    slippage: float = 0.001
    min_cost: float = 5.0
    max_weight_per_stock: float = 0.03
    selection_mode: str = "top_n"
    selection_quantile: float = 0.1
    alpha_threshold: float = 0.5
    buffer_ratio: float = 0.2
    exclude_limit_up_buy: bool = True
    exclude_limit_down_sell: bool = True


@dataclass
class BacktestResult:
    daily_report: pd.DataFrame
    positions: pd.DataFrame
    trades: pd.DataFrame
    summary: Dict[str, float]
    annual: pd.DataFrame
    rebalances: dict = field(default_factory=dict)


def _cost(amount: float, rate: float, min_cost: float) -> float:
    if amount <= 0:
        return 0.0
    return max(abs(amount) * rate, min_cost)


def _trade_fees(amount: float, side: str, config: BacktestConfig) -> dict:
    legacy = config.buy_cost if side == "buy" else config.sell_cost
    if legacy is not None:
        fee = _cost(amount, legacy, config.min_cost)
        return {"commission": fee, "transfer_fee": 0.0, "stamp_duty": 0.0,
                "cost": fee, "fee_model": "legacy_all_in"}
    commission = _cost(amount, config.commission, config.min_cost)
    transfer = amount * config.transfer_fee
    stamp = amount * config.stamp_duty if side == "sell" else 0.0
    return {"commission": commission, "transfer_fee": transfer, "stamp_duty": stamp,
            "cost": commission + transfer + stamp, "fee_model": "components"}


def _buy_budget(cash: float, config: BacktestConfig) -> float:
    rate = config.buy_cost if config.buy_cost is not None else config.commission
    transfer = 0.0 if config.buy_cost is not None else config.transfer_fee
    return max(0.0, min(cash / (1 + rate + transfer), (cash - config.min_cost) / (1 + transfer)))


def _rebalance_dates(dates, frequency: str) -> set:
    """Initial execution on day two; subsequent periods use the first observed trading day.

    Fortnights are anchored to Monday 1970-01-05, independent of the run start.
    """
    executable = [pd.Timestamp(date) for date in dates[1:]]
    if frequency == "1D":
        return set(executable)
    result = set()
    previous = None
    for date in executable:
        if frequency == "1M":
            key = date.year * 12 + date.month
        else:
            days = (date.normalize() - pd.Timestamp("1970-01-05")).days
            key = days // (14 if frequency == "2W" else 7)
        if key != previous:
            result.add(date)
        previous = key
    return result


def _tradable(row: pd.Series) -> bool:
    return bool(row.get("Ifsuspend", 0) == 0 and pd.notna(row.get("open")) and row.get("open", 0) > 0)


def execution_price_limits(row: pd.Series) -> tuple[float, float]:
    """Return known open-price bounds; unavailable sides have infinite bounds."""
    status = row.get("price_limit_status")
    if isinstance(status, str) and status == "unlimited":
        return -math.inf, math.inf
    lower = row.get("limit_down_price")
    upper = row.get("limit_up_price")
    lower = float(lower) if pd.notna(lower) and 0 < float(lower) < math.inf else -math.inf
    upper = float(upper) if pd.notna(upper) and 0 < float(upper) < math.inf else math.inf
    return (lower, upper) if lower <= upper else (-math.inf, math.inf)


def run_backtest(panel: pd.DataFrame, alpha: pd.DataFrame | None, config: BacktestConfig, *,
                 capture_selection: bool = True,
                 trade_signals: CompositionTradeSignals | None = None,
                 risk_candidates: Mapping[pd.Timestamp, frozenset[str]] | None = None) -> BacktestResult:
    if trade_signals is not None and (alpha is None or config.selection_mode != "top_n"):
        raise ValueError("买卖规则只支持因子 TopK 选股")
    if config.rebalance_freq not in {"1D", "1W", "2W", "1M"} or config.price != "next_open":
        raise ValueError("Supported rebalance_freq: 1D/1W/2W/1M; price must be next_open")
    for name in ("commission", "transfer_fee", "stamp_duty", "buy_cost", "sell_cost", "slippage", "min_cost"):
        value = getattr(config, name)
        if value is not None and (not math.isfinite(value) or value < 0):
            raise ValueError(f"{name} must be finite and nonnegative")
    if not math.isfinite(config.initial_cash) or config.initial_cash <= 0 or config.slippage >= 1:
        raise ValueError("initial_cash must be positive and slippage must be below 1")
    if config.top_k < 1 or not 0 < config.max_weight_per_stock <= 1:
        raise ValueError("top_k must be positive and max_weight_per_stock must be in (0, 1]")
    validate_selection_config(
        config.selection_mode,
        config.top_k,
        config.selection_quantile,
        config.alpha_threshold,
        config.buffer_ratio,
    )
    data = panel.copy()
    equal_weight = alpha is None
    scores = panel[["date", "code"]].assign(alpha=0.0) if equal_weight else alpha.copy()
    data["date"] = pd.to_datetime(data["date"])
    scores["date"] = pd.to_datetime(scores["date"])
    data["code"] = data["code"].astype(str).str.zfill(6)
    scores["code"] = scores["code"].astype(str).str.zfill(6)
    for col in ["open", "close", "high", "low"]:
        if col in data.columns:
            data[col] = pd.to_numeric(data[col], errors="coerce")
            data.loc[data[col] <= 0, col] = pd.NA
    scores["alpha"] = pd.to_numeric(scores["alpha"], errors="coerce")
    data = data[(data["date"] >= pd.Timestamp(config.start_date)) & (data["date"] <= pd.Timestamp(config.end_date))]
    data = data.sort_values(["date", "code"]).reset_index(drop=True)
    scores = scores.sort_values(["date", "code"]).reset_index(drop=True)
    dates = sorted(data["date"].unique())
    rebalance_dates = _rebalance_dates(dates, config.rebalance_freq)
    by_date = {pd.Timestamp(k): v.set_index("code") for k, v in data.groupby("date")}
    alpha_by_date = {pd.Timestamp(k): v.set_index("code")["alpha"] for k, v in scores.groupby("date")}
    cash = float(config.initial_cash)
    holdings: Dict[str, float] = {}
    daily_rows: List[Dict[str, float]] = []
    trade_rows: List[Dict[str, object]] = []
    position_rows: List[Dict[str, object]] = []
    prev_account = cash
    last_prices: Dict[str, float] = {}
    missing_limit_buys = 0
    missing_limit_sells = 0
    estimated_limits = 0
    observations = {}
    rule_filtered_total = 0

    for i, date in enumerate(dates):
        date = pd.Timestamp(date)
        today = by_date[date]
        signal_date = pd.Timestamp(dates[i - 1]) if i > 0 else None
        trade_cost = 0.0
        trade_amount = 0.0
        trade_count = 0

        scheduled = date in rebalance_dates and signal_date is not None
        ranked = alpha_by_date.get(signal_date, pd.Series(dtype=float))
        valid_signal_count = None
        required_signal_count = None
        skipped = False
        skip_reason = "insufficient_signals"
        rule_filtered_count = 0
        if scheduled and not equal_weight:
            universe = by_date[signal_date].index
            if risk_candidates is not None:
                universe = universe[universe.isin(risk_candidates.get(signal_date, ()))]
                if universe.empty:
                    skip_reason = "no_risk_candidates"
            ranked = ranked.reindex(universe).replace([np.inf, -np.inf], np.nan).dropna()
            valid_signal_count = len(ranked)
            required_signal_count = minimum_signal_count(
                config.selection_mode, config.top_k, config.selection_quantile, len(universe)
            )
            skipped = skip_reason == "no_risk_candidates" or valid_signal_count < required_signal_count
            if skipped and capture_selection:
                observations[date] = {
                    "stocks": [], "buy_count": 0, "groups": [],
                    "skip_reason": skip_reason,
                    "valid_signal_count": valid_signal_count,
                    "required_signal_count": required_signal_count,
                }

        if scheduled and (not skipped or trade_signals is not None):
            capture = capture_selection and not equal_weight
            trade_start = len(trade_rows)
            issues = {}
            next_panel = today
            candidates = []
            if skipped:
                ordered, capacity = [], 0
            elif equal_weight:
                ordered = [str(code) for code in ranked.index]
                capacity = len(ordered)
            else:
                industries = None
                if config.selection_mode == "industry_neutral":
                    if "industry" not in next_panel.columns:
                        raise ValueError(
                            "industry_neutral selection requires an industry column in the panel"
                        )
                    industries = {
                        str(code): value for code, value in next_panel["industry"].items()
                    }
                ordered = select_ranked_codes(
                    ranked,
                    mode=config.selection_mode,
                    top_k=config.top_k,
                    quantile=config.selection_quantile,
                    threshold=config.alpha_threshold,
                    buffer_ratio=config.buffer_ratio,
                    existing=holdings.keys(),
                    industries=industries,
                )
                capacity = selection_capacity(
                    config.selection_mode, config.top_k, len(ordered)
                )
            rule_exits = set()
            if trade_signals is not None:
                ordered, excluded, rule_exits = apply_trade_rule(ordered, holdings, trade_signals.on(signal_date))
                rule_filtered_count = len(excluded)
                rule_filtered_total += rule_filtered_count
                if capture:
                    issues.update(excluded)
                    issues.update(dict.fromkeys(rule_exits, "rule_sell"))
            for code in ordered:
                if code not in next_panel.index:
                    if capture:
                        issues[code] = "missing_quote"
                    continue
                row = next_panel.loc[code]
                if not _tradable(row):
                    if capture:
                        issues[code] = "suspended" if row.get("Ifsuspend") == 1 else "invalid_open"
                    continue
                _, upper = execution_price_limits(row)
                status = str(row.get("price_limit_status", ""))
                if config.exclude_limit_up_buy and status != "unlimited":
                    missing_limit_buys += int(not math.isfinite(upper))
                    estimated_limits += int(status == "estimated")
                if config.exclude_limit_up_buy and float(row["open"]) >= upper and code not in holdings:
                    if capture:
                        issues[code] = "limit_up"
                    continue
                candidates.append(code)
                if len(candidates) >= capacity:
                    break

            account_before = cash + sum(
                shares * (float(today.loc[code, "open"])
                          if code in today.index and pd.notna(today.loc[code, "open"])
                          else last_prices[code])
                for code, shares in holdings.items()
            )
            weight = fixed_slot_weight(config.top_k, config.max_weight_per_stock) if trade_signals is not None else (
                min(1.0 / len(candidates), config.max_weight_per_stock) if candidates else 0.0
            )
            target_value = {code: account_before * weight for code in candidates}

            for code, shares in list(holdings.items()):
                if skipped and code not in rule_exits:
                    continue
                if code not in next_panel.index:
                    if capture and code not in target_value:
                        issues[code] = "sell_missing_quote"
                    continue
                row = next_panel.loc[code]
                if not _tradable(row):
                    if capture and code not in target_value:
                        issues[code] = "sell_suspended" if row.get("Ifsuspend") == 1 else "sell_invalid_open"
                    continue
                open_price = float(row["open"])
                target_shares = target_value.get(code, 0.0) / open_price
                shares = max(shares - target_shares, 0.0)
                if shares <= 0:
                    continue
                lower, upper = execution_price_limits(row)
                status = str(row.get("price_limit_status", ""))
                if config.exclude_limit_down_sell and status != "unlimited":
                    missing_limit_sells += int(not math.isfinite(lower))
                    estimated_limits += int(status == "estimated")
                if config.exclude_limit_down_sell and open_price <= lower:
                    if capture:
                        issues[code] = "limit_down"
                    continue
                price = min(upper, max(lower, open_price * (1.0 - config.slippage)))
                amount = shares * price
                fees = _trade_fees(amount, "sell", config)
                fee = fees["cost"]
                cash += amount - fee
                trade_cost += fee
                trade_amount += amount
                trade_count += 1
                holdings[code] -= shares
                if holdings[code] <= 1e-10:
                    holdings.pop(code)
                reason = "rule_sell" if code in rule_exits else "rebalance"
                trade_rows.append({"date": date, "code": code, "side": "sell", "price": price, "shares": shares, "amount": amount, "cost": fee, "reason": reason, **fees})

            for code, target in target_value.items():
                row = next_panel.loc[code]
                open_price = float(row["open"])
                lower, upper = execution_price_limits(row)
                if config.exclude_limit_up_buy and open_price >= upper:
                    if capture:
                        issues.setdefault(code, "limit_up")
                    continue
                price = min(upper, max(lower, open_price * (1.0 + config.slippage)))
                current_shares = holdings.get(code, 0.0)
                current_value = current_shares * price
                diff_value = target - current_value
                if diff_value <= 0:
                    continue
                amount = min(diff_value, _buy_budget(cash, config))
                if amount <= 0:
                    if capture:
                        issues.setdefault(code, "insufficient_cash")
                    continue
                fees = _trade_fees(amount, "buy", config)
                if amount + fees["cost"] > cash:
                    amount = math.nextafter(amount, 0.0)
                    fees = _trade_fees(amount, "buy", config)
                shares = amount / price
                fee = fees["cost"]
                if shares <= 0 or amount + fee > cash:
                    if capture:
                        issues.setdefault(code, "insufficient_cash")
                    continue
                last_prices.setdefault(code, float(row["open"]))
                holdings[code] = current_shares + shares
                cash -= amount + fee
                trade_cost += fee
                trade_amount += amount
                trade_count += 1
                trade_rows.append({"date": date, "code": code, "side": "buy", "price": price, "shares": shares, "amount": amount, "cost": fee, "reason": "rebalance", **fees})
            if capture:
                scores_on_signal = ranked.replace([np.inf, -np.inf], np.nan).dropna().sort_values(ascending=False, kind="stable")
                ranks = {code: rank for rank, code in enumerate(scores_on_signal.index, 1)}
                fills = {}
                for trade in trade_rows[trade_start:]:
                    fills.setdefault(trade["code"], []).append({key: trade[key] for key in ("side", "price", "shares", "amount", "cost")})
                selected = set(candidates)
                stocks = [
                    {"code": code, "rank": ranks.get(code), "score": float(scores_on_signal[code]) if code in ranks else None,
                     "selected": code in selected, "fills": fills.get(code, []),
                     "reason": issues.get(code) or ("no_adjustment" if code in selected and code not in fills else None)}
                    for code in sorted(selected | issues.keys() | fills.keys(), key=lambda code: (ranks.get(code, math.inf), code))
                ]
                if trade_signals is not None:
                    states = trade_signals.on(signal_date)
                    for stock in stocks:
                        stock["rule_signal"] = states.get(stock["code"], "missing")
                        stock["rule_exit"] = stock["code"] in rule_exits
                observations[date] = {"signal": signal_date, "stocks": stocks,
                                      "valid_signal_count": valid_signal_count,
                                      "required_signal_count": required_signal_count,
                                      "buy_count": sum(any(fill["side"] == "buy" for fill in items) for items in fills.values())}
                if trade_signals is not None:
                    observations[date].update(rule_filtered_count=rule_filtered_count, rule_exit_count=len(rule_exits))
                if skipped:
                    if fills:
                        observations[date]["rank_rebalance_skipped"] = True
                    else:
                        observations[date].pop("signal")
                        observations[date].update(skip_reason=skip_reason, groups=[])

        for code, row in today.iterrows():
            if pd.notna(row["close"]):
                last_prices[code] = float(row["close"])
        stock_value = 0.0
        day_positions = []
        for code, shares in holdings.items():
            price = last_prices[code]
            value = shares * price
            stock_value += value
            alpha_value = float(alpha_by_date.get(date, pd.Series(dtype=float)).get(code, float("nan")))
            day_positions.append({"date": date, "code": code, "weight": 0.0, "shares": shares, "price": price, "value": value, "alpha": alpha_value})
        account = cash + stock_value
        for row in day_positions:
            row["weight"] = row["value"] / account if account > 0 else 0.0
        position_rows.extend(day_positions)
        daily_ret = account / prev_account - 1.0 if prev_account else 0.0
        turnover = trade_amount / prev_account if prev_account else 0.0
        daily_rows.append({"date": date, "account": account, "return": daily_ret, "cost": trade_cost / prev_account if prev_account else 0.0, "turnover": turnover, "cash": cash, "stock_value": stock_value, "pnl": account - config.initial_cash, "drawdown": 0.0, "trade_count": trade_count, "holding_count": len(holdings), "rebalance_scheduled": date in rebalance_dates})
        prev_account = account

    daily_report = pd.DataFrame(daily_rows)
    if not daily_report.empty:
        nav = daily_report["account"] / float(config.initial_cash)
        daily_report["drawdown"] = nav / nav.cummax() - 1.0
    positions = pd.DataFrame(position_rows)
    trades = pd.DataFrame(trade_rows)
    summary = performance_summary(daily_report, config.initial_cash)
    if trade_signals is not None and not daily_report.empty:
        summary.update(
            rule_filtered_total=rule_filtered_total,
            average_stock_exposure=float((daily_report["stock_value"] / daily_report["account"]).mean()),
        )
    summary.update(missing_limit_buy_checks=missing_limit_buys,
                   missing_limit_sell_checks=missing_limit_sells,
                   estimated_limit_checks=estimated_limits)
    annual = annual_metrics(daily_report)
    executions = [day for day, observation in observations.items() if not observation.get("skip_reason")]
    date_index = {pd.Timestamp(day): i for i, day in enumerate(dates)}
    for execution, following in zip(executions, executions[1:] + [None]):
        observation = observations[execution]
        end = dates[-1] if following is None else dates[date_index[following] - 1]
        signal_day = observation.pop("signal")
        if observation.get("rank_rebalance_skipped"):
            observation["groups"] = []
            continue
        group_scores = alpha_by_date[signal_day]
        if risk_candidates is not None:
            group_scores = group_scores[group_scores.index.isin(risk_candidates.get(signal_day, ()))]
        observation["groups"] = rank_group_returns(group_scores, by_date[execution], by_date[pd.Timestamp(end)])
    rebalances = {day.date().isoformat(): observation for day, observation in observations.items()}
    return BacktestResult(daily_report=daily_report, positions=positions, trades=trades, summary=summary,
                          annual=annual, rebalances=rebalances)


def equal_weight_benchmark(panel: pd.DataFrame, config: BacktestConfig) -> pd.Series:
    """同池全量等权，沿用策略的成交、成本、调仓和权重约束。"""
    report = run_backtest(panel, None, config).daily_report
    return report.set_index("date")["account"] if not report.empty else pd.Series(dtype=float)


def attach_benchmark(result: BacktestResult, benchmark: pd.Series) -> None:
    if not result.daily_report.empty:
        result.daily_report["benchmark_account"] = result.daily_report["date"].map(benchmark)


def random_topk_returns(panel: pd.DataFrame, config: BacktestConfig, *, risk_candidates=None) -> pd.Series:
    """Ten reproducible random rankings with the strategy's TopK and execution rules."""
    scores = panel[["date", "code"]].drop_duplicates().sort_values(["date", "code"])
    returns = []
    for seed in range(10):
        scores["alpha"] = np.random.default_rng(seed).random(len(scores))
        options = {"risk_candidates": risk_candidates} if risk_candidates is not None else {}
        result = run_backtest(panel, scores, config, capture_selection=False, **options)
        returns.append(result.summary["total_return"])
    return pd.Series(returns, dtype=float)


def attach_random_topk(result: BacktestResult, returns: pd.Series) -> None:
    strategy_return = result.summary["total_return"]
    result.summary.update(
        random_topk_runs=int(len(returns)),
        random_topk_p10=float(returns.quantile(0.1)),
        random_topk_median=float(returns.median()),
        random_topk_p90=float(returns.quantile(0.9)),
        random_topk_win_fraction=float((returns < strategy_return).mean()),
    )
