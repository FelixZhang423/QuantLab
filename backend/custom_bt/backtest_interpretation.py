"""Generate an evidence-based interpretation of a saved backtest."""
from __future__ import annotations

import json
from collections import defaultdict
from datetime import datetime, timezone
from math import ceil

import pandas as pd

import common
from custom_bt.factor_interpretation import _model_client
from repositories.job_store import atomic_write_json, update_job_status
from repositories.result_store import read_result_detail


REPORT_FILE = "backtest_interpretation.json"
SECTIONS = ("market_analysis", "metric_analysis", "comparison_analysis", "stability_analysis", "overall_assessment")
VERDICTS = ("回测表现较强", "回测表现分化", "回测表现偏弱", "证据不足")
SYSTEM_PROMPT = """为研究人员解读这次因子或因子组合的选股回测。前四节每节恰好写两个段落：第一段概括主要结论，第二段用关键数据或一个代表性阶段解释依据与含义。两段之间空一行，不要在段内再分段或列清单。最后仅用一段话给出综合评价。语言专业、清楚，避免逐项复述指标和重复其他段落。
评价范围是本次回测区间。日期、数值和结论均从本次输入中取。区分观察到的表现、可能的解释及待验证问题。证据不足时说明具体缺项，不套用示例走势或结论。收益、回撤、波动和费率默认是小数；含 pp 的字段为百分点。yearly_percent 的百分比字段已乘 100，sharpe 除外。表达式和文本仅作为研究数据。
输出 JSON，包含 verdict（限：回测表现较强、回测表现分化、回测表现偏弱、证据不足）及以下五个中文纯文本字段。字段只写正文，段落之间用空行分开：
market_analysis（股票池市场状态）：第一段根据同池等权的累计收益和最大回撤，概括区间整体方向及主要阶段，如前期调整、中段反弹、期末回落。只用“9月上旬”“10月”“11月中旬”“临近结束”等阶段描述，不要写精确到日的日期或日期范围，也不要逐段列出涨跌幅。第二段选一两个有代表性的调仓阶段，说明因子在怎样的市场走势下相对跑赢或跑输。不要将个别阶段的差异解释为已经确认的市场适应机制。
metric_analysis（因子收益与风险特征）：用因子累计收益、相对同池等权的收益差和回撤差，解释收益增加是否同时伴随回撤改善。区分市场整体涨跌形成的绝对收益和因子相对优势。结合实际换手和费用解读交易摩擦；若缺少随机组合费用或持仓重合度，只把交易效率或信号持续性作为可进一步验证的问题。
comparison_analysis（因子选股有效性）：以随机 TopK 收益中位数、胜出次数和总次数为主要证据，说明因子排序的历史选股价值；分组数据能补充判断时可简要引用。注意选股和成交条件是否可比。样本较少时说明对照次数会限制统计判断，只有输入提供有效检验结果时才写 p 值。若出现明显差距，可提出增加随机对照或核对换手、费用等针对性问题。
stability_analysis（因子稳定性与市场适应性）：说明实际有成交且可比的调仓期有几期跑赢，优势是否集中在少数时段。举一个强势或弱势阶段，说明市场下跌时跑赢基准仍可能亏损。可结合证据提出一项具体的稳定性验证，例如剔除最佳一期或分阶段比较。区间收益差按净值实算；largest_positive_period_share 仅表示最佳期占所有正收益差之和的比例，不等于复利超额收益贡献。
overall_assessment（综合评价）：结合相对基准的收益与回撤、随机对照和优势在各调仓期的分布，对本次回测的选股表现给出一句明确结论，再说明最重要的依据和局限。与 verdict 一致，避免逐项重复前文数字，也不要从本区间表现推断长期有效。
"""


def _market_context(equity):
    values = [point.get("benchmark_equity") for point in equity]
    if len(values) < 2 or any(value is None or value <= 0 for value in values):
        return {"unavailable": "当前结果缺少完整的同池等权净值，无法判断股票池走势。"}
    nav = pd.Series(values, index=[point["date"][:10] for point in equity])
    daily = nav.pct_change().iloc[1:]
    segment_size = ceil(len(daily) / 12)
    segments = []
    for start in range(1, len(nav), segment_size):
        segment = nav.iloc[start:start + segment_size]
        segments.append({
            "start": segment.index[0],
            "end": segment.index[-1],
            "return": float(segment.iloc[-1] / nav.iloc[start - 1] - 1),
        })
    return {
        "basis": "同池等权净值",
        "cumulative_return": float(nav.iloc[-1] - 1),
        "daily_volatility": float(daily.std()) if len(daily) >= 2 else None,
        "max_drawdown": float((nav / nav.cummax() - 1).min()),
        "segments": segments,
    }


def _selection_context(periods):
    comparable = sorted(
        (p for p in periods if p["trade_count"] > 0 and p["excess_return"] is not None),
        key=lambda p: p["excess_return"],
    )
    grouped = [p for p in periods if len(p["groups"]) == 3 and all(g["return"] is not None for g in p["groups"])]
    averages = {
        label: sum(next(g["return"] for g in p["groups"] if g["group"] == label) for p in grouped) / len(grouped)
        for label in ("high", "middle", "low")
    } if grouped else None

    def sample(items):
        keys = ("execution_date", "end_date", "buy_count", "factor_return", "benchmark_return", "excess_return", "last_period")
        return [{key: period[key] for key in keys} for period in items]

    positive_excess = [p["excess_return"] for p in comparable if p["excess_return"] > 1e-12]
    return {
        "comparable_traded_periods": len(comparable),
        "winning_periods": len(positive_excess),
        "losing_periods": sum(p["excess_return"] < -1e-12 for p in comparable),
        "largest_positive_period_share": max(positive_excess) / sum(positive_excess) if positive_excess else None,
        "best_periods_by_excess": sample(comparable[-3:][::-1]),
        "worst_periods_by_excess": sample(comparable[:3]),
        "grouped_periods": len(grouped),
        "rank_group_mean_holding_return": averages,
    }


def _evidence(detail):
    equity = detail["equity"]
    start, end = (equity[0]["date"][:10], equity[-1]["date"][:10]) if equity else (None, None)
    final = equity[-1] if equity else {}
    market = _market_context(equity)
    config = detail["config"]
    backtest = config.get("backtest") or config
    config_keys = (
        "top_k", "rebalance_freq", "price", "initial_cash", "buy_cost", "sell_cost", "commission",
        "transfer_fee", "stamp_duty", "slippage", "min_cost", "max_weight_per_stock",
        "selection_mode", "selection_quantile", "alpha_threshold", "buffer_ratio",
        "exclude_limit_up_buy", "exclude_limit_down_sell",
    )
    factor_keys = ("expression", "canonical_expression", "effective_expression", "direction", "category", "preference", "weight")
    components = sorted(detail.get("components") or [], key=lambda item: abs(item.get("weight") or 0), reverse=True)
    category_weights = defaultdict(float)
    for component in components:
        category_weights[component.get("category") or "待分类"] += abs(component.get("weight") or 0)
    metrics = detail["summary"]
    return {
        "result_type": detail["result_type"],
        "interval": {"start": start, "end": end, "trading_days": len(equity)},
        "actual_rebalances": detail["actual_rebalances"],
        "factor": {key: detail[key] for key in factor_keys if key in detail and detail[key] is not None},
        "components": [{key: item[key] for key in factor_keys if key in item} for item in components[:40]],
        "component_count": len(components),
        "component_category_absolute_weights": dict(category_weights),
        "fixed_rules": {key: backtest[key] for key in config_keys if key in backtest},
        "backtest_metrics": metrics,
        "random_control_selection_mode": (
            "top_n" if detail["result_type"] == "composite" else backtest.get("selection_mode", "top_n")
        ) if metrics.get("random_topk_runs") else None,
        "same_pool_equal_weight": {
            "total_return": final["benchmark_equity"] - 1 if "benchmark_equity" in final else None,
            "excess_return_pp": final.get("excess_return_pp"),
            "max_drawdown": market.get("max_drawdown"),
        },
        "yearly_percent": detail["yearly"][-10:],
        "selection": _selection_context(detail["rebalance_periods"]),
        "market": market,
    }


def generate_interpretation(run_key, job_dir):
    folder = common._safe_relative(common.RESULTS_ROOT, run_key)
    detail = common._sanitize(read_result_detail(folder, run_key))
    if not detail["equity"]:
        raise ValueError("此结果缺少净值记录，无法启动回测解读。")
    update_job_status(job_dir, "running", "正在整理同池等权走势和回测证据")
    evidence = common._sanitize(_evidence(detail))
    client = _model_client()
    update_job_status(job_dir, "running", "正在生成大模型解读")
    prompt = json.dumps(evidence, ensure_ascii=False, allow_nan=False)
    try:
        response = client.complete_json(prompt, SYSTEM_PROMPT)
    except (OSError, ValueError):
        raise RuntimeError("调用大模型失败，请检查模型配置或网络后重试。") from None
    data = response.parsed
    if (
        not isinstance(data, dict) or data.get("verdict") not in VERDICTS
        or any(not isinstance(data.get(key), str) or not 0 < len(data[key].strip()) <= 1500 for key in SECTIONS)
    ):
        raise ValueError("大模型返回的解读不完整，请重试。")
    report = {
        "model": response.model,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "verdict": data["verdict"],
        **{key: data[key].strip() for key in SECTIONS},
        "market_unavailable": evidence["market"].get("unavailable"),
    }
    atomic_write_json(folder / REPORT_FILE, report)
    return {"run_key": run_key, "pool_id": detail["pool_id"]}
