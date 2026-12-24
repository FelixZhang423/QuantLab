import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Collapse, DatePicker, Empty, Flex, Segmented, Space, Table, Tag, Tooltip, Typography } from "antd";
import { ExperimentOutlined, LineChartOutlined } from "@ant-design/icons";
import type { Dayjs } from "dayjs";
import * as echarts from "echarts";
import { useJobPolling } from "../../shared/api/base";
import type { RiskGroup } from "../stock-risk/api";
import {
  startFactorRecommendations, startPoolMarketAnalysis, type FactorRecommendation, type FactorRecommendationReport,
  type PoolMarketEvidence, type PoolMarketMetric, type PoolMarketReport,
} from "./api";

const { Text } = Typography;
type MarketWindow = 60 | 120 | "custom";

const overviewIds = [
  "interval_return", "return_20d", "return_60d", "vol_20d", "vol_percentile",
  "above_ma20", "max_drawdown", "amount_change",
];
const metricValue = (item: PoolMarketMetric) => item.value == null ? "缺少数据"
  : item.unit === "count" ? item.value.toLocaleString("zh-CN") + " 只"
    : (item.value * 100).toFixed(2) + "%";

function MarketChart({ points }: { points: PoolMarketReport["chart"] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    const chart = echarts.init(ref.current);
    chart.setOption({
      color: ["#2868dc", "#8499b1"],
      grid: { top: 32, bottom: 25, left: 56, right: 20 },
      legend: { top: 0 },
      tooltip: { trigger: "axis", valueFormatter: (value) => typeof value === "number" ? value.toFixed(4) : "—" },
      xAxis: { type: "category", data: points.map(row => row.date), boundaryGap: false },
      yAxis: { type: "value", scale: true, splitLine: { lineStyle: { color: "#e9eff6" } } },
      series: [
        { name: "同池等权净值", type: "line", symbol: "none", data: points.map(row => row.equity),
          areaStyle: { color: "#dbeaff", opacity: 0.48 } },
        { name: "净值 MA20", type: "line", symbol: "none", data: points.map(row => row.ma20),
          lineStyle: { type: "dashed" } },
      ],
    } satisfies echarts.EChartsOption);
    const resize = new ResizeObserver(() => chart.resize());
    resize.observe(ref.current);
    return () => { resize.disconnect(); chart.dispose(); };
  }, [points]);
  return <div ref={ref} className="composition-market-chart" role="img" aria-label="同池等权净值与二十日均线走势图" />;
}

function MarketResult({ report }: { report: PoolMarketReport }) {
  const metrics = new Map(report.metrics.map(item => [item.id, item]));
  return <>
    <Text type="secondary">{report.start_date} 至 {report.end_date} · {report.observations} 个交易日</Text>
    <div className="composition-market-grid">
      <div className="composition-research-surface">
        <MarketChart points={report.chart} />
        <div className="composition-market-metrics">
          {overviewIds.map(id => metrics.get(id)).map(item => item && (
            <div key={item.id}><Text type="secondary">{item.label}</Text><strong>{metricValue(item)}</strong></div>
          ))}
        </div>
      </div>
      <div className="composition-research-surface composition-market-analysis">
        <Flex gap={8} align="center" wrap><Text strong>AI 市场分析</Text>{report.model && <Text type="secondary">{report.model}</Text>}</Flex>
        {report.analysis ? <>
          <Flex gap={4} wrap>{report.analysis.state_labels.map((label, index) => <Tag color="blue" key={index}>{label}</Tag>)}</Flex>
          <p>{report.analysis.market_summary}</p>
          {report.analysis.findings.map(({ dimension, conclusion, evidence_ids }, index) => (
            <div className="composition-market-finding" key={index}>
              <Text strong>{dimension}</Text><p>{conclusion}</p>
              <Text type="secondary">{evidence_ids.map(id => metrics.get(id)).filter(item => item != null)
                .map(item => item.label + " " + metricValue(item)).join(" · ")}</Text>
            </div>
          ))}
          {report.analysis.data_gaps.length > 0 && <Text type="secondary">数据限制 · {report.analysis.data_gaps.join("；")}</Text>}
        </> : <Alert type="warning" message={report.analysis_error ?? "AI 市场解读暂不可用"} showIcon />}
      </div>
    </div>
    <Collapse size="small" items={[{ key: "metrics", label: "完整指标与计算口径", children: <>
      <div className="composition-market-metrics all-metrics">{report.metrics.map(item => (
        <div key={item.id}><Text type="secondary">{item.label}</Text><strong>{metricValue(item)}</strong></div>
      ))}</div>
      <Text type="secondary">{report.method}</Text>
    </> }]} />
  </>;
}

export function PoolMarketResearch({ poolId, heading, onMarket }: {
  poolId?: string;
  heading: ReactNode;
  onMarket: (value: PoolMarketEvidence | null) => void;
}) {
  const [window, setWindow] = useState<MarketWindow>(60);
  const [dates, setDates] = useState<[Dayjs, Dayjs] | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const { job, error } = useJobPolling(jobId);
  const current = job && job.job_id === jobId ? job : null;
  const report = current?.status === "finished" && current.result?.pool_id === poolId
    ? current.result as unknown as PoolMarketReport : null;
  const busy = pending || Boolean(jobId && !error && (!current || ["queued", "running"].includes(current.status)));
  const failure = submitError ?? error ?? (current && ["failed", "missing"].includes(current.status) ? current.message ?? "市场分析失败" : null);

  useEffect(() => {
    if (jobId && report) onMarket({ jobId, report });
  }, [jobId, report, onMarket]);

  const reset = () => {
    setJobId(null);
    setSubmitError(null);
    onMarket(null);
  };
  const start = async () => {
    if (!poolId || (window === "custom" && !dates)) return;
    reset();
    setPending(true);
    try {
      const payload = window === "custom" && dates
        ? { start_date: dates[0].format("YYYY-MM-DD"), end_date: dates[1].format("YYYY-MM-DD") }
        : { sessions: window === 120 ? 120 as const : 60 as const };
      const response = await startPoolMarketAnalysis({ pool_id: poolId, ...payload });
      setJobId(response.job_id);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  return <section className="composition-config-section composition-research-section">
    <Flex align="center" justify="space-between" gap={10} wrap>
      {heading}
      <Button icon={<LineChartOutlined />} type="primary" loading={busy} onClick={start}
        disabled={!poolId || (window === "custom" && !dates)}>市场状态分析</Button>
    </Flex>
    <Space wrap>
      <Text type="secondary">分析区间</Text>
      <Segmented<MarketWindow> disabled={!poolId || busy} value={window} options={[
        { value: 60, label: "近 60 个交易日" }, { value: 120, label: "近 120 个交易日" }, { value: "custom", label: "自定义" },
      ]} onChange={value => { setWindow(value); reset(); }} />
      {window === "custom"
        ? <DatePicker.RangePicker value={dates} disabled={busy} onChange={value => {
          setDates(value?.[0] && value[1] ? [value[0], value[1]] : null);
          reset();
        }} />
        : <Text type="secondary">截至最新有行情的交易日</Text>}
    </Space>
    {busy && <Text type="secondary">{current?.status === "running" ? current.message : "正在启动市场分析…"}</Text>}
    {failure && <Alert type="error" message={failure} showIcon />}
    {report && <MarketResult report={report} />}
  </section>;
}

const priorityLabels = {
  high: { text: "高优先 · 建议必选", color: "blue" },
  medium: { text: "中优先 · 推荐", color: "cyan" },
  low: { text: "低优先 · 备选", color: "gold" },
  not_prioritized: { text: "暂不优先", color: "default" },
};
const evaluationLabels: Record<string, string> = {
  total_return: "累计收益", max_drawdown: "最大回撤", sharpe: "夏普比率",
  average_turnover: "日均换手", win_rate: "胜率", ic: "原表达式 IC",
  rank_ic: "原表达式 RankIC", icir: "原表达式 ICIR", coverage: "覆盖率",
};
const fractionalMetrics = new Set(["total_return", "max_drawdown", "average_turnover", "win_rate", "coverage"]);

export function FactorRecommendations({ poolId, market, riskGroup, availableIds, limit, adoptedIds, onAdopt }: {
  poolId?: string;
  market: PoolMarketEvidence | null;
  riskGroup: RiskGroup | "all";
  availableIds: ReadonlySet<number>;
  limit: number;
  adoptedIds: readonly number[];
  onAdopt: (ids: number[]) => void;
}) {
  const [jobId, setJobId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [selection, setSelection] = useState<number[] | null>(null);
  const { job, error } = useJobPolling(jobId);
  const current = job && job.job_id === jobId ? job : null;
  const report = current?.status === "finished" && current.result?.pool_id === poolId &&
    current.result?.end_date === market?.report.end_date ? current.result as unknown as FactorRecommendationReport : null;
  const busy = pending || Boolean(jobId && !error && (!current || ["queued", "running"].includes(current.status)));
  const failure = submitError ?? error ?? (current && ["failed", "missing"].includes(current.status) ? current.message ?? "因子推荐失败" : null);
  const rows = report?.recommendations ?? [];
  const selected = (selection ?? rows.filter(row => row.priority === "high").map(row => row.library_factor_id))
    .filter(id => availableIds.has(id)).slice(0, limit);
  const isAdopted = adoptedIds.length > 0 && selected.length === adoptedIds.length && selected.every(id => adoptedIds.includes(id));
  const marketMetrics = new Map(market?.report.metrics.map(item => [item.id, item]));

  const start = async () => {
    if (!poolId || !market) return;
    setPending(true);
    setSelection(null);
    setSubmitError(null);
    setJobId(null);
    onAdopt([]);
    try {
      const response = await startFactorRecommendations({ pool_id: poolId, market_job_id: market.jobId,
        risk_group: riskGroup === "all" ? undefined : riskGroup });
      setJobId(response.job_id);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  return <div className="composition-research-surface composition-recommendations">
    <Flex justify="space-between" align="center" gap={10} wrap>
      <Text strong>正式库因子推荐</Text>
      <Button icon={<ExperimentOutlined />} loading={busy} disabled={!market || !limit} onClick={start}>生成智能推荐</Button>
    </Flex>
    {!market && <Text type="secondary">先完成当前股票池的市场状态分析，再生成推荐。</Text>}
    {busy && <Text type="secondary">{current?.status === "running" ? current.message : "正在启动因子推荐…"}</Text>}
    {failure && <Alert type="error" message={failure} showIcon />}
    {report && <>
      <Text type="secondary">
        截至 {report.end_date} · {report.model} · 已分析 {rows.length} 个正式因子
        {report.excluded_count ? " · " + report.excluded_count + " 个因子在该时点尚无可用入库记录或有效表达式" : ""}
      </Text>
      <Table<FactorRecommendation> rowKey="library_factor_id" size="small" dataSource={rows}
        pagination={{ defaultPageSize: 10, showSizeChanger: true }} scroll={{ x: 745 }}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无推荐" /> }}
        rowSelection={{
          selectedRowKeys: selected,
          onChange: (keys) => { setSelection(keys.map(Number)); onAdopt([]); },
          getCheckboxProps: row => ({
            disabled: !availableIds.has(row.library_factor_id) || (selected.length >= limit && !selected.includes(row.library_factor_id)),
          }),
          hideSelectAll: true,
        }}
        columns={[
          { title: "因子名称", dataIndex: "name", width: 160, ellipsis: true },
          { title: "主类别", dataIndex: "category", width: 110, ellipsis: true },
          { title: "推荐优先级", width: 150, render: (_, row) => <Tag color={priorityLabels[row.priority].color}>{priorityLabels[row.priority].text}</Tag> },
          { title: "推荐依据", render: (_, row) => <>
            <div>{row.reason}</div>
            <Space size={6} wrap>
              {row.market_evidence_ids.map((id, index) => {
                const item = marketMetrics.get(id);
                return item && <Tooltip key={index} title={metricValue(item)}><Tag>{item.label}</Tag></Tooltip>;
              })}
              {Object.entries(row.evidence).map(([kind, evaluation]) => (
                <Tooltip key={kind} title={<>{evaluation.start_date} 至 {evaluation.end_date}<br />{
                  Object.entries(evaluation.metrics).map(([key, value]) =>
                    (evaluationLabels[key] ?? key) + " " + (fractionalMetrics.has(key) ? (value * 100).toFixed(2) + "%" : value.toFixed(3))).join(" · ")
                }</>}><Tag color="geekblue">{kind === "test_confirmation" ? "合格因子测试集记录" : "同池历史回测"}</Tag></Tooltip>
              ))}
            </Space>
          </> },
        ]} />
      <Flex justify="space-between" align="center" gap={10} wrap>
        <Text type="secondary">已勾选 {selected.length} / {limit} · {isAdopted ? "已采纳" : "确认后将勾选项用于本次组合"}</Text>
        <Button type="primary" disabled={!selected.length || isAdopted} onClick={() => onAdopt(selected)}>采纳推荐</Button>
      </Flex>
    </>}
  </div>;
}
