import type { CompositionFactorWeight, CompositionScreen } from "./api";

export function marketHypothesis(
  market: CompositionScreen["market_state"] | undefined,
  weights: CompositionFactorWeight[],
): string {
  if (!market?.available || !market.state) return "当前信号日缺少可用的市场状态，无法形成状态假设。";
  const interpreted = weights.filter(row => row.weight > 0 && row.category && row.category !== "待分类"
    && row.preference && row.preference !== "待复核");
  if (!interpreted.length) return "该组合尚无可用的分类与选股偏好。";
  const byCategory = new Map<string, number>();
  for (const row of interpreted) byCategory.set(row.category!, (byCategory.get(row.category!) ?? 0) + row.weight);
  const main = [...byCategory].sort((a, b) => b[1] - a[1])[0];
  const leading = interpreted.filter(row => row.category === main[0]).sort((a, b) => b.weight - a.weight);
  const preference = [...new Set(leading.slice(0, 2).map(row => row.preference!.replace(/[。；]+$/, "")))].join("、");
  const share = (main[1] * 100).toFixed(1);
  const lead = `当前股票池为「${market.state}」，组合中「${main[0]}」占 ${share}% 权重，主要偏好为「${preference}」。`;
  const [trend, volatility] = market.state.split(" · ");
  const category = main[0];
  const hasPreference = (pattern: RegExp) => leading.every(row => pattern.test(row.preference!));
  if (trend === "下行" && volatility !== "波动放大" && category === "成交活跃度"
    && hasPreference(/低成交|成交[额量].{0,8}(较低|偏低|更低)|低换手|换手率.{0,8}(较低|偏低|更低)/))
    return lead + "若卖压更多集中在成交活跃的股票上，低成交活跃度偏好可能选出相对抗跌的股票。";
  if (trend === "上行" && category === "趋势与动量"
    && hasPreference(/强势|正向动量|涨幅.{0,8}(较高|较大|领先)|差值较大|趋势延续/))
    return lead + "若上涨趋势延续，近期相对强势的股票可能继续领先。";
  if (trend === "震荡" && category === "价格反转"
    && hasPreference(/超跌|涨幅.{0,8}(较低|较小)|差值较小|跌幅.{0,8}(较大|较高)/))
    return lead + "若部分跌幅来自短期价格偏离，均值回归可能使这些股票在轮动中相对占优。";
  if (trend === "下行" && volatility === "波动放大" && category === "波动与下行风险"
    && hasPreference(/低波动|波动.{0,8}(较低|较小)|浅回撤|回撤.{0,8}(较低|较小)/))
    return lead + "若下行压力和高波动持续，价格较稳定的股票可能跌得更少。";
  if (trend === "下行" && category === "基本面质量"
    && hasPreference(/稳健|低杠杆|盈利.{0,8}(较高|较强)|现金流.{0,8}(较高|较好)/))
    return lead + "若下行期资金更看重盈利韧性和财务稳健性，符合这一偏好的股票可能相对抗跌。";
  return lead + "现有市场状态和偏好记录不足以推导明确的相对收益假设。";
}
