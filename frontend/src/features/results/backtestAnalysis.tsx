import { useEffect, useState } from "react";
import { ExecutionLimitNotice } from "./ExecutionLimitNotice";
import {
  Alert, Button, Card, Descriptions, Skeleton, Space, Table, Tag, Tooltip, Typography,
} from "antd";
import type { TableColumnsType } from "antd";
import { CloudDownloadOutlined, ReloadOutlined } from "@ant-design/icons";
import {
  factorBacktestFileUrl,
  type FactorBacktestBatch,
  type FactorBacktestFailure,
  type FactorBacktestRow,
  type ResultDetail,
} from "../../api/client";

const { Text } = Typography;

/* ---------- 数值 ---------- */

const metricNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
};

const formatFraction = (value: unknown, digits = 2): string => {
  const number = metricNumber(value);
  return number == null ? "—" : `${(number * 100).toFixed(digits)}%`;
};

/* ---------- 判定 ---------- */

export type BacktestVerdict = "usable" | "watch" | "unusable";

type FactorVerdict = {
  factor_id: string;
  expression: string;
  category: string;
  annual: number | null;
  sharpe: number | null;
  drawdown: number | null;
  calmar: number | null;
  holding: number | null;
  trades: number | null;
  verdict: BacktestVerdict;
  reasons: string[];
};

type BacktestAnalysis = {
  pool: string;
  algorithm: string;
  period: string;
  topK: number | null;
  counts: { total: number; completed: number; failed: number };
  categoryCounts: { label: string; count: number }[];
  factors: FactorVerdict[];
  usable: number;
  watch: number;
  unusable: number;
  avgTurnover: number | null;
  avgCost: number | null;
  avgWinRate: number | null;
  sharpeMin: number | null;
  sharpeMax: number | null;
  summary: string[];
  verdictText: string;
  suggestion: string;
  limitations: string[];
};

const VERDICT_META: Record<BacktestVerdict, { label: string; color: string }> = {
  usable: { label: "可用", color: "green" },
  watch: { label: "观察", color: "orange" },
  unusable: { label: "不可用", color: "red" },
};

const VERDICT_ORDER: Record<BacktestVerdict, number> = { usable: 0, watch: 1, unusable: 2 };

export function judgeBacktestRow(row: FactorBacktestRow): FactorVerdict {
  const annual = metricNumber(row.backtest_annual_return);
  const sharpe = metricNumber(row.backtest_sharpe);
  const drawdown = metricNumber(row.backtest_max_drawdown);
  const turnover = metricNumber(row.backtest_average_turnover);
  const expression = String(row.expression ?? row.canonical_expression ?? "");
  const reasons: string[] = [];
  if (annual == null) reasons.push("缺少年化收益");
  else if (annual < 0.05) reasons.push(`年化 ${(annual * 100).toFixed(1)}% < 5%`);
  if (sharpe == null) reasons.push("缺少 夏普比率");
  else if (sharpe < 0.6) reasons.push(`夏普比率 ${sharpe.toFixed(2)} < 0.6`);
  if (drawdown == null) reasons.push("缺少最大回撤");
  else if (drawdown < -0.35) reasons.push(`最大回撤 ${(drawdown * 100).toFixed(1)}% 超过 -35%`);
  if (turnover == null) reasons.push("缺少换手率");
  else if (turnover > 0.05) reasons.push(`日均换手 ${(turnover * 100).toFixed(1)}% > 5%`);
  const usable = reasons.length === 0;
  const watch = annual != null && sharpe != null && annual > 0 && sharpe >= 0.3;
  const verdict: BacktestVerdict = usable ? "usable" : watch ? "watch" : "unusable";
  return {
    factor_id: String(row.factor_id ?? "—"),
    expression,
    category: typeof row.category === "string" && row.category ? row.category : "未记录",
    annual,
    sharpe,
    drawdown,
    calmar: metricNumber(row.backtest_calmar),
    holding: metricNumber(row.backtest_average_holding_count),
    trades: metricNumber(row.backtest_number_of_trades),
    verdict,
    reasons,
  };
}

const meanOf = (values: (number | null)[]): number | null => {
  const numbers = values.filter((value): value is number => value != null);
  return numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : null;
};

const pct = (value: number | null, digits = 1) => (value == null ? "—" : `${(value * 100).toFixed(digits)}%`);
const num = (value: number | null, digits = 2) => (value == null ? "—" : value.toFixed(digits));

const METRIC_THRESHOLDS = "本平台将年化收益不低于 5%、夏普比率 不低于 0.6、最大回撤幅度不超过 35%、日均换手不超过 5% 作为同时满足的可用门槛。未达可用门槛但年化收益为正且 夏普比率 不低于 0.3 时，列为观察；其余列为不可用。关键指标缺失会影响判定。胜率、成本、卡玛比率、持仓及交易数据用于辅助解读，未设置独立的准入门槛。这些门槛是本平台的预设筛选规则。";

function PerformanceText({ text }: { text: string }) {
  const sentences = text.match(/[^。]+。?/g) ?? [text];
  const metric = /((?:平均年化|平均 夏普比率|平均最大回撤|平均日均换手|平均成本|平均胜率|年化成本约|累计成本|最大回撤|日均换手|平均持仓|夏普比率|卡玛比率|年化|胜率)\s*(?:仅\s*|只有\s*)?-?\d+(?:\.\d+)?%?(?:\s*只)?|\d+(?:\.\d+)?\s*次交易)/g;
  return <span style={{ display: "block" }}>
    {sentences.map((sentence, index) => <span key={index} style={{ display: "block", marginTop: index === 0 ? 0 : 6 }}>
      {sentence.split(metric).map((part, position) => position % 2 === 1
        ? <Text strong key={position} style={{ color: "#193b68" }}>{part}</Text>
        : part)}
    </span>)}
  </span>;
}

function ExpertNarrative({ paragraphs, suggestion, verdict }: {
  paragraphs: string[];
  suggestion?: string;
  verdict: BacktestVerdict;
}) {
  const labels = ["指标门槛", "本次表现", "最终评价"];
  const tone = {
    usable: { background: "#f6ffed", border: "#b7eb8f", color: "#237804" },
    watch: { background: "#fffbe6", border: "#ffe58f", color: "#874d00" },
    unusable: { background: "#fff2f0", border: "#ffccc7", color: "#a8071a" },
  }[verdict];
  return <Card title={<Text strong style={{ fontSize: 19 }}>专家解读</Text>}
    style={{ borderColor: "#dce5ef", boxShadow: "0 2px 8px rgba(24, 48, 80, 0.04)" }}>
    <div className="expert-narrative-grid">
    {paragraphs.map((paragraph, index) => (
      <section key={labels[index]} className={index === 2 ? "expert-narrative-verdict" : undefined} style={index === 2 ? {
        marginTop: 20, padding: "16px 18px", borderRadius: 6,
        border: `1px solid ${tone.border}`, background: tone.background,
      } : {
        minWidth: 0,
      }}>
        <Typography.Paragraph strong style={{ marginBottom: 8, fontSize: 15,
          color: index === 2 ? tone.color : "#262626" }}>
          {labels[index]}{index === 2 && <Tag style={{ marginLeft: 10 }} color={VERDICT_META[verdict].color}>
            {VERDICT_META[verdict].label}
          </Tag>}
        </Typography.Paragraph>
        <Typography.Paragraph style={{
          marginBottom: 0, lineHeight: 1.95,
          color: index === 2 ? tone.color : index === 0 ? "#595959" : "#262626",
        }}>{index === 0 ? <>
          本平台要求以下指标同时满足可用门槛：
          <span style={{ display: "block", margin: "6px 0 12px", overflowX: "auto", whiteSpace: "nowrap" }}>
            <Text strong>年化收益 ≥ 5%</Text>
            <Text type="secondary">　·　</Text>
            <Text strong>夏普比率 ≥ 0.6</Text>
            <Text type="secondary">　·　</Text>
            <Text strong>最大回撤幅度 ≤ 35%</Text>
            <Text type="secondary">　·　</Text>
            <Text strong>日均换手 ≤ 5%</Text>
          </span>
          <span style={{ display: "block", marginBottom: 12 }}>
            <span style={{ display: "block" }}><Text strong>年化收益</Text>：将回测区间收益折算到一年，反映收益水平；短区间的折算值对样本更敏感。</span>
            <span style={{ display: "block" }}><Text strong>夏普比率</Text>：衡量每单位收益波动对应的平均收益，反映风险调整后的表现；当前系统使用日收益均值与标准差计算并年化，未扣除无风险利率。</span>
            <span style={{ display: "block" }}><Text strong>最大回撤幅度</Text>：衡量净值从此前高点下跌到后续低点的最大幅度，反映回测期间经历的最深亏损。</span>
            <span style={{ display: "block" }}><Text strong>日均换手</Text>：反映持仓更换和交易活跃程度，数值越高，通常越需要关注交易成本、流动性和策略容量。</span>
          </span>
          <span style={{ display: "block", marginBottom: 6 }}>
            <Text strong style={{ color: "#237804" }}>可用</Text>：上述四项全部达标。
            <Text strong style={{ color: "#874d00" }}>观察</Text>：未达可用门槛，但年化收益为正且 <Text strong>夏普比率 ≥ 0.3</Text>。
            <Text strong style={{ color: "#a8071a" }}>不可用</Text>：其余情况。
          </span>
          <span style={{ display: "block", marginTop: 10 }}>
            <Text strong>辅助指标</Text>用于补充解读，未设置独立准入门槛：
          </span>
          <span style={{ display: "block" }}><Text strong>胜率</Text>是回测中日收益为正的交易日占比，反映盈利日的频率，需结合单日盈亏幅度判断。</span>
          <span style={{ display: "block" }}><Text strong>成本</Text>反映交易费用对收益的影响；累计成本为各日成本率之和，年化成本按回测天数折算。</span>
          <span style={{ display: "block" }}><Text strong>卡玛比率</Text>为年化收益除以最大回撤幅度，反映单位回撤对应的收益。</span>
          <span style={{ display: "block" }}><Text strong>平均持仓数</Text>反映持仓分散程度；<Text strong>交易次数</Text>反映累计买卖笔数，需结合回测时长和换手率解读。</span>
          <span style={{ display: "block", marginTop: 10 }}>以上为本平台预设筛选规则，关键指标缺失会影响判定。</span>
        </> : index === 1 ? <PerformanceText text={paragraph} /> : paragraph}{index === 2 && suggestion ? ` ${suggestion}` : ""}</Typography.Paragraph>
      </section>
    ))}
    </div>
  </Card>;
}

function singleNarrative(detail: ResultDetail, verdict: FactorVerdict): string[] {
  const annual = metricNumber(detail.summary.annual_return);
  const sharpe = metricNumber(detail.summary.sharpe);
  const drawdown = metricNumber(detail.summary.max_drawdown);
  const calmar = metricNumber(detail.summary.calmar);
  const winRate = metricNumber(detail.summary.win_rate);
  const turnover = metricNumber(detail.summary.average_turnover);
  const annualCost = metricNumber(detail.summary.annual_cost);
  const totalCost = metricNumber(detail.summary.total_cost);
  const trades = metricNumber(detail.summary.number_of_trades);
  const holding = metricNumber(detail.summary.average_holding_count);
  const category = detail.category;
  const paragraphs: string[] = [];

  let first = "";
  if (annual == null) first += "缺少年化收益数据，无法判断收益能力。";
  else if (annual < 0) first += `年化 ${pct(annual)}，因子整体在亏钱，收益端不成立。`;
  else if (annual < 0.05) first += `年化 ${pct(annual)}，低于 5% 的可接受线，收益偏弱。`;
  else if (annual < 0.15) first += `年化 ${pct(annual)}，收益中等。`;
  else first += `年化 ${pct(annual)}，收益水平较高。`;
  if (sharpe != null) {
    if (sharpe < 0.5) first += `夏普比率 仅 ${num(sharpe)}，说明这份收益主要是靠承担波动换来的。`;
    else if (sharpe < 1) first += `夏普比率 ${num(sharpe)} 一般，收益的稳定性还不够。`;
    else first += `夏普比率 ${num(sharpe)} 较好，风险调整后的收益有竞争力。`;
  }
  if (drawdown != null) {
    const severity = drawdown <= -0.35 ? "回撤很深，持有体验会很差" : drawdown <= -0.2 ? "回撤偏大，需要较强的风险承受能力" : drawdown <= -0.1 ? "回撤在可控范围" : "回撤很小";
    first += `最大回撤 ${pct(drawdown)}，${severity}`;
    if (calmar != null && annual != null) first += `；卡玛比率 ${num(calmar)} ${calmar >= 0.5 ? "说明单位回撤换来的收益尚可" : "说明单位回撤换来的收益偏低"}`;
    first += "。";
  }
  paragraphs.push(first);

  let second = "";
  if (turnover != null) {
    second += turnover > 0.05 ? `日均换手 ${pct(turnover)}，交易非常频繁` : turnover > 0.03 ? `日均换手 ${pct(turnover)}，偏高` : turnover > 0.01 ? `日均换手 ${pct(turnover)}，处于中等水平` : `日均换手 ${pct(turnover)}，较低`;
    second += "。";
  }
  if (annualCost != null && annual != null && annual > 0) {
    const ratio = annualCost / annual;
    second += `年化成本约 ${pct(annualCost)}，相当于年化收益的 ${(ratio * 100).toFixed(0)}%，${ratio > 0.3 ? "成本侵蚀明显，实盘净收益会进一步打折" : "成本影响可控"}。`;
  } else if (totalCost != null) {
    second += `累计成本 ${pct(totalCost)}。`;
  }
  if (winRate != null) {
    second += winRate < 0.45 ? `胜率只有 ${pct(winRate)}，收益依赖少数几次大赢家，稳定性偏弱。` : winRate > 0.55 ? `胜率 ${pct(winRate)}，盈利的持续性较好。` : `胜率 ${pct(winRate)}，处于正常区间。`;
  }
  if (trades != null && holding != null) {
    second += `${trades.toFixed(0)} 次交易、平均持仓 ${holding.toFixed(0)} 只，属于${turnover != null && turnover > 0.03 ? "较高" : "中等"}频率的 TopK 组合。`;
  }
  if (category === "量价关系" || category === "成交活跃度") second += "作为量价类因子，换手和成本是主要约束，需要确认策略容量。";
  else if (category === "趋势与动量") second += "趋势类因子在震荡市容易失效，需要关注市场状态切换。";
  else if (category === "横截面") second += "横截面类因子依赖股票间的相对排序，需要关注风格暴露。";
  paragraphs.push(second);

  if (verdict.verdict === "usable") {
    paragraphs.push("综合收益、风险与成本，该因子达到可用门槛，具备进入组合候选的基础；入组前仍需做相关性和样本外复核。");
  } else if (verdict.verdict === "watch") {
    paragraphs.push(`综合看，该因子尚未达到可用门槛（${verdict.reasons.join("；")}），更适合继续观察而不是直接入组。`);
  } else {
    paragraphs.push(`综合看，该因子不建议用于组合（${verdict.reasons.join("；")}）。`);
  }
  return [METRIC_THRESHOLDS, paragraphs.slice(0, -1).filter(Boolean).join(""), paragraphs[paragraphs.length - 1]];
}

function batchNarrative(analysis: BacktestAnalysis): string[] {
  const { factors, usable, watch, avgTurnover, avgCost, avgWinRate, sharpeMin, sharpeMax, categoryCounts } = analysis;
  if (!factors.length) return [METRIC_THRESHOLDS, "本批次没有可分析的成功回测结果。", "当前数据不足，无法给出本批次的综合评价。"];
  const avgAnnual = meanOf(factors.map((factor) => factor.annual));
  const avgSharpe = meanOf(factors.map((factor) => factor.sharpe));
  const avgDrawdown = meanOf(factors.map((factor) => factor.drawdown));
  const usableRatio = usable / factors.length;
  const paragraphs: string[] = [];
  paragraphs.push(
    `本批次 ${factors.length} 个因子中，${usable} 个达到可用门槛（${pct(usableRatio, 0)}），整体${usableRatio >= 0.5 ? "质量尚可" : usableRatio > 0 ? "只有少数可用" : "质量不理想"}。` +
    `平均年化 ${pct(avgAnnual)}、平均 夏普比率 ${num(avgSharpe)}、平均最大回撤 ${pct(avgDrawdown)}，${(avgSharpe ?? 0) >= 0.6 ? "风险调整后的收益整体不错" : "整体收益质量一般"}。`
  );
  const best = [...factors].sort((a, b) => (b.sharpe ?? -Infinity) - (a.sharpe ?? -Infinity))[0];
  if (best) {
    paragraphs.push(
      `表现最好的是 ${best.factor_id}：年化 ${pct(best.annual)}、夏普比率 ${num(best.sharpe)}、最大回撤 ${pct(best.drawdown)}；` +
      `${(best.sharpe ?? 0) >= 1 ? "收益与风险比较均衡" : "虽然可能是收益最高的一只，但风险调整后表现仍有短板"}。`
    );
  }
  if (sharpeMin != null && sharpeMax != null) {
    paragraphs.push(
      `因子之间 夏普比率 从 ${num(sharpeMin)} 到 ${num(sharpeMax)}，${sharpeMax - sharpeMin > 0.5 ? "差异较大，说明表现对表达式细节很敏感" : "差异不大，整体水平接近"}；` +
      `平均日均换手 ${pct(avgTurnover)}、平均成本 ${pct(avgCost)}、平均胜率 ${pct(avgWinRate)}，${(avgTurnover ?? 0) > 0.03 ? "换手偏高，成本会明显侵蚀收益" : "换手和成本在可接受范围"}。`
    );
  }
  if (categoryCounts.length) {
    const top = [...categoryCounts].sort((a, b) => b.count - a.count)[0];
    paragraphs.push(
      `类别上以${top.label}为主（${top.count}/${factors.length}），${top.count / factors.length > 0.6 ? "多样性不足，组合时相关性风险较高" : "类别有一定分散"}。`
    );
  }
  paragraphs.push(
    usable > 0
      ? `综合看，本批次有 ${usable} 个因子具备进入组合候选的基础；建议优先挑 夏普比率 和回撤都过线的因子，而不是只看年化最高。`
      : watch > 0 ? `综合看，本批次暂无可用因子，${watch} 个可继续观察；直接入组的意义不大。`
        : "综合看，本批次没有值得进入组合的因子。"
  );
  return [METRIC_THRESHOLDS, paragraphs.slice(0, -1).join(""), paragraphs[paragraphs.length - 1]];
}

export function buildBacktestAnalysis(
  batch: FactorBacktestBatch,
  rows: FactorBacktestRow[],
  failures: number,
  algorithm: string,
): BacktestAnalysis {
  const factors = rows
    .map(judgeBacktestRow)
    .sort((a, b) => VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] || (b.sharpe ?? -Infinity) - (a.sharpe ?? -Infinity));
  const categoryMap = new Map<string, number>();
  for (const factor of factors) categoryMap.set(factor.category, (categoryMap.get(factor.category) ?? 0) + 1);
  const categoryCounts = [...categoryMap].map(([label, count]) => ({ label, count }));
  const usable = factors.filter((factor) => factor.verdict === "usable").length;
  const watch = factors.filter((factor) => factor.verdict === "watch").length;
  const unusable = factors.filter((factor) => factor.verdict === "unusable").length;
  const avgTurnover = meanOf(rows.map((row) => metricNumber(row.backtest_average_turnover)));
  const avgCost = meanOf(rows.map((row) => metricNumber(row.backtest_total_cost)));
  const avgWinRate = meanOf(rows.map((row) => metricNumber(row.backtest_win_rate)));
  const sharpeValues = factors.map((factor) => factor.sharpe).filter((value): value is number => value != null);
  const sharpeMin = sharpeValues.length ? Math.min(...sharpeValues) : null;
  const sharpeMax = sharpeValues.length ? Math.max(...sharpeValues) : null;
  const verdictText = usable > 0
    ? `本批次有 ${usable} 个可用因子，可作为组合候选。`
    : watch > 0 ? `本批次暂无可用因子，${watch} 个因子建议继续观察。` : "本批次没有可用因子。";
  const suggestion = usable > 0
    ? "建议将可用因子纳入组合候选；入组前先做相关性去重、换股票池和样本外复核。"
    : watch > 0 ? "暂不建议直接进入组合，可延长样本区间或换股票池复核后再决定。"
      : "不建议用于组合，建议调整表达式或更换股票池重新生成。";
  const limitations = [
    algorithm === "未记录" ? "当前结果未提供生成算法信息；生成参数请结合对应的因子运行记录核对。" : `生成算法：${algorithm}。`,
    "总结依据当前回测指标和预设规则生成，用于辅助比较与筛选。",
    "本总结仅评价当前回测区间与参数下的表现，不代表滚动样本外或参数敏感性检验结论。",
  ];
  if (failures > 0) limitations.push(`${failures} 个因子回测异常，未纳入分析。`);
  const analysis: BacktestAnalysis = {
    pool: batch.pool_id ?? "—",
    algorithm,
    period: `${batch.start_date ?? "—"} ~ ${batch.end_date ?? "—"}`,
    topK: batch.top_k,
    counts: { total: rows.length, completed: factors.length, failed: failures },
    categoryCounts,
    factors,
    usable,
    watch,
    unusable,
    avgTurnover,
    avgCost,
    avgWinRate,
    sharpeMin,
    sharpeMax,
    summary: [],
    verdictText,
    suggestion,
    limitations,
  };
  analysis.summary = batchNarrative(analysis);
  return analysis;
}

/* ---------- 组件 ---------- */

const analysisColumns: TableColumnsType<FactorVerdict> = [
  { title: "因子 ID", dataIndex: "factor_id", width: 200, render: (v) => <Text code style={{ whiteSpace: "nowrap" }}>{v}</Text> },
  { title: "表达式", dataIndex: "expression", ellipsis: true, render: (v) => <Text code>{v}</Text> },
  {
    title: "类别",
    dataIndex: "category",
    width: 100,
    render: (value: string) => <Tag>{value}</Tag>,
  },
  { title: "年化", dataIndex: "annual", width: 90, align: "right", render: (v: number | null) => (v == null ? "—" : `${(v * 100).toFixed(1)}%`) },
  { title: "夏普比率", dataIndex: "sharpe", width: 90, align: "right", render: (v: number | null) => (v == null ? "—" : v.toFixed(2)) },
  { title: "最大回撤", dataIndex: "drawdown", width: 100, align: "right", render: (v: number | null) => (v == null ? "—" : <Text type="danger">{(v * 100).toFixed(1)}%</Text>) },
  ...([
    ["calmar", "卡玛比率", 2], ["holding", "平均持仓数", 2], ["trades", "交易次数", 0],
  ] as const).map(([key, title, digits]) => ({
    title, dataIndex: key, width: 112, align: "right" as const,
    sorter: (a: FactorVerdict, b: FactorVerdict) => (a[key] ?? -Infinity) - (b[key] ?? -Infinity),
    render: (value: number | null) => num(value, digits),
  })),
  {
    title: "判定",
    dataIndex: "verdict",
    width: 100,
    render: (value: BacktestVerdict, record) => (
      <Tooltip title={record.reasons.join("；")}>
        <Tag color={VERDICT_META[value].color}>{VERDICT_META[value].label}</Tag>
      </Tooltip>
    ),
  },
];

const batchColumns: TableColumnsType<FactorBacktestRow> = [
  { title: "因子 ID", dataIndex: "factor_id", width: 200, render: (v) => <Text code style={{ whiteSpace: "nowrap" }}>{String(v ?? "—")}</Text> },
  { title: "表达式", dataIndex: "expression", ellipsis: true, render: (v) => <Text code>{String(v ?? "—")}</Text> },
  {
    title: "年化收益", key: "annual", align: "right", width: 100,
    sorter: (a, b) => (metricNumber(a.backtest_annual_return) ?? -Infinity) - (metricNumber(b.backtest_annual_return) ?? -Infinity),
    render: (_, row) => {
      const value = metricNumber(row.backtest_annual_return);
      return <Text type={value != null && value < 0 ? "danger" : "success"}>{formatFraction(value)}</Text>;
    },
  },
  { title: "夏普", key: "sharpe", align: "right", width: 78, sorter: (a, b) => (metricNumber(a.backtest_sharpe) ?? -Infinity) - (metricNumber(b.backtest_sharpe) ?? -Infinity), render: (_, row) => metricNumber(row.backtest_sharpe)?.toFixed(2) ?? "—" },
  { title: "最大回撤", key: "drawdown", align: "right", width: 92, render: (_, row) => <Text type="danger">{formatFraction(row.backtest_max_drawdown)}</Text> },
  { title: "换手率", key: "turnover", align: "right", width: 88, render: (_, row) => formatFraction(row.backtest_average_turnover) },
  { title: "成本", key: "cost", align: "right", width: 78, render: (_, row) => formatFraction(row.backtest_total_cost) },
  { title: "胜率", key: "win_rate", align: "right", width: 78, render: (_, row) => formatFraction(row.backtest_win_rate) },
  ...([
    ["backtest_calmar", "卡玛比率", 2],
    ["backtest_average_holding_count", "平均持仓数", 2],
    ["backtest_number_of_trades", "交易次数", 0],
  ] as const).map(([key, title, digits]) => ({
    title, key, width: 112, align: "right" as const,
    sorter: (a: FactorBacktestRow, b: FactorBacktestRow) => (metricNumber(a[key]) ?? -Infinity) - (metricNumber(b[key]) ?? -Infinity),
    render: (_: unknown, row: FactorBacktestRow) => num(metricNumber(row[key]), digits),
  })),
];

export function BacktestAnalysisCard({ batch, rows, failures, algorithm }: {
  batch: FactorBacktestBatch;
  rows: FactorBacktestRow[];
  failures: number;
  algorithm: string;
}) {
  const [analysis, setAnalysis] = useState<BacktestAnalysis | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const batchId = batch.backtest_id;

  useEffect(() => {
    if (!batch.completed) {
      setAnalysis(null);
      setLoading(false);
      return;
    }
    setAnalysis(null);
    setLoading(true);
    const timer = window.setTimeout(() => {
      setAnalysis(buildBacktestAnalysis(batch, rows, failures, algorithm));
      setLoading(false);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [batchId, batch.completed, rows, failures, algorithm, tick]);

  if (!batch.completed) {
    return (
      <Card size="small" title="分析总结">
        <Text type="secondary">本批次没有成功的回测结果，暂不分析。</Text>
      </Card>
    );
  }
  if (loading || !analysis) {
    return (
      <Card size="small" title="分析总结">
        <Skeleton active paragraph={{ rows: 5 }} />
      </Card>
    );
  }
  return (
    <Card
      size="small"
      title="分析总结"
      extra={<Button size="small" icon={<ReloadOutlined />} onClick={() => setTick((value) => value + 1)}>重新分析</Button>}
    >
      <Space direction="vertical" size={12} className="full-width">
        <Descriptions size="small" column={3} bordered items={[
          { key: "pool", label: "股票池", children: analysis.pool },
          { key: "algorithm", label: "生成算法", children: analysis.algorithm },
          { key: "period", label: "回测区间", children: analysis.period },
          { key: "topk", label: "TopK", children: analysis.topK ?? "—" },
          { key: "counts", label: "因子数", children: `${analysis.counts.total}（成功 ${analysis.counts.completed} / 异常 ${analysis.counts.failed}）` },
          { key: "categories", label: "分类分布", children: analysis.categoryCounts.length ? analysis.categoryCounts.map((item) => `${item.label} ${item.count}`).join(" · ") : "—" },
        ]} />
        <ExpertNarrative paragraphs={analysis.summary} suggestion={analysis.suggestion}
          verdict={analysis.usable > 0 ? "usable" : analysis.watch > 0 ? "watch" : "unusable"} />
        <Table rowKey="factor_id" size="small" pagination={false} columns={analysisColumns} dataSource={analysis.factors} scroll={{ x: 1230 }} />
        <div>
          <Text strong>分析说明</Text>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            {analysis.limitations.map((line) => <li key={line}><Text type="secondary">{line}</Text></li>)}
          </ul>
        </div>
      </Space>
    </Card>
  );
}

export function BacktestBatchPanel({
  runId, batch, rows, failures, algorithm, onOpenResult,
}: {
  runId: string;
  batch: FactorBacktestBatch;
  rows: FactorBacktestRow[];
  failures: FactorBacktestFailure[];
  algorithm: string;
  onOpenResult?: (runKey: string) => void;
}) {
  const limitChecks = rows.reduce<Record<string, number>>((totals, row) => ({
    missing_limit_buy_checks: totals.missing_limit_buy_checks + (metricNumber(row.backtest_missing_limit_buy_checks) ?? 0),
    missing_limit_sell_checks: totals.missing_limit_sell_checks + (metricNumber(row.backtest_missing_limit_sell_checks) ?? 0),
  }), { missing_limit_buy_checks: 0, missing_limit_sell_checks: 0 });
  return (
    <Space direction="vertical" size={12} className="full-width">
      <ExecutionLimitNotice summary={limitChecks} />
      <Space wrap size={6}>
        <Tag color="blue">批次 {batch.backtest_id}</Tag>
        <Tag>区间 {batch.start_date ?? "—"} ~ {batch.end_date ?? "—"}</Tag>
        <Tag>TopK {batch.top_k ?? "—"}</Tag>
        <Tag>合格 {batch.accepted_count ?? "—"}</Tag>
        <Tag>本次 {batch.selected_count ?? "—"}</Tag>
        <Tag color="success">成功 {batch.completed ?? "—"}</Tag>
        {!!batch.failed && <Tag color="error">异常 {batch.failed}</Tag>}
      </Space>
      <Space wrap size={8}>
        <Button size="small" icon={<CloudDownloadOutlined />} disabled={!batch.completed} onClick={() => { window.location.href = factorBacktestFileUrl(runId, batch.backtest_id, "factor_backtest_summary.csv", batch.pool_id ?? undefined); }}>下载汇总</Button>
        <Button size="small" icon={<CloudDownloadOutlined />} disabled={!batch.failed} onClick={() => { window.location.href = factorBacktestFileUrl(runId, batch.backtest_id, "factor_backtest_failures.csv", batch.pool_id ?? undefined); }}>下载异常明细</Button>
      </Space>
      <Table
        rowKey={(row) => String(row.factor_id ?? row.run_key ?? row.expression)}
        size="small" columns={[
          ...batchColumns,
          ...(onOpenResult ? [{
            title: "操作", key: "action", width: 76, align: "right" as const,
            render: (_: unknown, row: FactorBacktestRow) => (
              <Button type="link" size="small" disabled={!row.run_key} onClick={() => onOpenResult(String(row.run_key))}>结果</Button>
            ),
          }] : []),
        ]}
        dataSource={rows} pagination={false} scroll={{ x: 1020 }}
      />
      <BacktestAnalysisCard batch={batch} rows={rows} failures={batch.failed ?? failures.length} algorithm={algorithm} />
      {failures.length > 0 && (
        <Alert
          type="warning" showIcon message={`${failures.length} 个因子回测异常`}
          description={<Space direction="vertical" size={2}>
            {failures.slice(0, 6).map((item) => (
              <Text key={`${item.factor_id}-${item.expression ?? ""}`}>
                {item.factor_id} · {item.expression ?? "—"}：{item.error ?? "未知错误"}
              </Text>
            ))}
            {failures.length > 6 && <Text type="secondary">仅显示前 6 条，完整明细请下载异常 CSV。</Text>}
          </Space>}
        />
      )}
    </Space>
  );
}

export function SingleResultAnalysisCard({ detail, algorithm }: { detail: ResultDetail; algorithm: string }) {
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    setLoading(true);
    const timer = window.setTimeout(() => setLoading(false), 2500);
    return () => window.clearTimeout(timer);
  }, [detail.run_key, tick]);

  const expression = detail.canonical_expression ?? "";
  const category = detail.category ?? "未记录";
  const verdict = judgeBacktestRow({
    factor_id: detail.source_factor_id ?? detail.run_name,
    expression,
    category,
    backtest_annual_return: detail.summary.annual_return,
    backtest_sharpe: detail.summary.sharpe,
    backtest_max_drawdown: detail.summary.max_drawdown,
    backtest_average_turnover: detail.summary.average_turnover,
  });
  const config = (detail.config.backtest as Record<string, unknown> | undefined) ?? detail.config;
  const start = String(config.start_date ?? "—");
  const end = String(config.end_date ?? "—");
  const topK = config.top_k;
  const suggestion = verdict.verdict === "usable"
    ? "入组前先做相关性去重、换股票池和样本外复核。"
    : verdict.verdict === "watch" ? "可延长样本或换股票池复核。"
      : "建议调整表达式或重新生成。";

  const header = (
    <Space><Text strong>分析总结</Text></Space>
  );
  const rerun = <Button size="small" icon={<ReloadOutlined />} onClick={() => setTick((value) => value + 1)}>重新分析</Button>;

  return (
    <Card size="small" title={header} extra={rerun}>
      {loading ? <Skeleton active paragraph={{ rows: 4 }} /> : (
        <Space direction="vertical" size={12} className="full-width">
          <Descriptions size="small" column={3} bordered items={[
            { key: "pool", label: "股票池", children: detail.pool_id ?? "—" },
            { key: "algorithm", label: "生成算法", children: algorithm },
            { key: "period", label: "回测区间", children: `${start} ~ ${end}` },
            { key: "topk", label: "TopK", children: topK != null ? String(topK) : "—" },
            { key: "category", label: "因子类别", children: <Tag>{category}</Tag> },
            { key: "preference", label: "选股偏好", children: detail.preference ?? "未记录" },
            ...(detail.source_run_id ? [{ key: "source", label: "来源批次", children: detail.source_run_id }] : []),
            { key: "expression", label: "表达式", children: <Text code>{expression || "—"}</Text> },
          ]} />
          <ExpertNarrative paragraphs={singleNarrative(detail, verdict)} suggestion={suggestion}
            verdict={verdict.verdict} />
          <div>
            <Text strong>分析说明</Text>
            <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              <li><Text type="secondary">{algorithm === "未记录" ? "当前结果未提供生成算法信息；生成参数请结合对应的因子运行记录核对。" : `生成算法：${algorithm}。`}</Text></li>
              <li><Text type="secondary">总结依据当前回测指标和预设规则生成，用于辅助比较与筛选。</Text></li>
              <li><Text type="secondary">本总结仅评价当前回测区间与参数下的表现，不代表滚动样本外或参数敏感性检验结论。</Text></li>
            </ul>
          </div>
        </Space>
      )}
    </Card>
  );
}
