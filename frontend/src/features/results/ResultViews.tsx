import { RandomTopKComparison } from "./RandomTopKComparison";
import { ExecutionLimitNotice } from "./ExecutionLimitNotice";
import { useEffect, useState } from "react";
import {
  Alert, Button, Card, Col, Descriptions, Divider, Empty, Flex, Input, Result, Row, Segmented, Select,
  Skeleton, Space, Statistic, Table, Tag, Typography, message,
} from "antd";
import type { TableColumnsType } from "antd";
import { CloudDownloadOutlined, ExperimentOutlined, ReloadOutlined } from "@ant-design/icons";
import {
  api, resultFileUrl, useApiData,
  type FactorBacktestBatch, type ResultDetail, type ResultSummary,
} from "../../api/client";
import { EquityChart, YearlyChart } from "../../components/Charts";
import { BacktestBatchPanel } from "./backtestAnalysis";
import { FactorSelectionAnalysis, RebalanceDetails } from "./SelectionReport";
import type { Page } from "../../app/navigation";
import type { EquityPoint, YearlyDatum } from "./api";

const { Text, Title } = Typography;

const yearlyValue = (value: number | null | undefined, suffix = "") =>
  value == null ? "—" : `${value.toFixed(2)}${suffix}`;

const yearlyColumns: TableColumnsType<YearlyDatum & { partial: boolean }> = [
  { title: "年份", dataIndex: "year", render: (year, row) => <Space>{year}{row.partial && <Tag>部分年度</Tag>}</Space> },
  {
    title: "区间累计收益率（%）", dataIndex: "returns", align: "right", sorter: (a, b) => a.returns - b.returns,
    render: (v) => v == null ? "—" : <Text type={v >= 0 ? "danger" : "success"}>{v.toFixed(2)}%</Text>,
  },
  { title: "年化夏普比率", dataIndex: "sharpe", align: "right", render: (v) => yearlyValue(v) },
  { title: "年内最大回撤（%）", dataIndex: "drawdown", align: "right", render: (v) => yearlyValue(v, "%") },
  { title: "日均换手率（%）", dataIndex: "turnover", align: "right", render: (v) => yearlyValue(v, "%") },
  { title: "累计交易成本率（%）", dataIndex: "cost", align: "right", render: (v) => yearlyValue(v, "%") },
  { title: "盈利交易日占比（%）", dataIndex: "winRate", align: "right", render: (v) => yearlyValue(v, "%") },
];

function RealMetric({ title, value, suffix = "%", tone }: { title: string; value: number | null; suffix?: string; tone: string }) {
  return (
    <Card className={`metric-card metric-${tone}`}>
      <Statistic title={title} value={value ?? "—"} suffix={value == null ? undefined : suffix} precision={2} />
    </Card>
  );
}

function EquityNotes({ equity, totalReturn, benchmarkReturn, excess }: {
  equity: EquityPoint[]; totalReturn: number | null; benchmarkReturn: number | null; excess: number | null;
}) {
  const amount = (netValue: number) => `${(netValue * 100).toFixed(2)} 元`;
  const deepest = equity.reduce<EquityPoint | undefined>((worst, point) =>
    Number.isFinite(point.drawdown) && (!worst || point.drawdown < worst.drawdown) ? point : worst, undefined);
  const peak = deepest ? equity.slice(0, equity.indexOf(deepest) + 1)
    .reduce<EquityPoint | undefined>((highest, point) =>
      Number.isFinite(point.equity) && (!highest || point.equity > highest.equity) ? point : highest, undefined) : undefined;
  const gaps = equity.flatMap(point => {
    const gap = point.excess_return_pp ?? (point.benchmark_equity == null ? null : (point.equity - point.benchmark_equity) * 100);
    return gap != null && Number.isFinite(gap) ? [gap] : [];
  });
  const ahead = gaps.filter(gap => gap > 1e-10).length;
  const endpoint = excess == null ? "本次缺少期末基准数据。"
    : Math.abs(excess * 100) < 0.005 ? "两者的累计收益按两位小数显示相同。"
      : `因子选股累计收益${excess > 0 ? "高出" : "低于"}基准 ${Math.abs(excess * 100).toFixed(2)} 个百分点。`;

  return <Card title="净值走势分析" className="data-card">
    {equity.length ? <Space direction="vertical" size={14} className="full-width">
      <div><Text strong>先看懂图</Text><div><Text>
        左轴的净值从 1 起算，相当于投入 100 元。净值到 1.08，就是 100 元变成了 108 元。
        蓝线是用因子挑股票的结果。有基准数据时，绿线表示把资金均衡分配给同池股票的结果。
        蓝线在绿线上方，表示从回测开始到那天，因子选股累计赚得更多。紫色虚线高于 1 也表示领先基准。
        红色回撤线读右轴，表示比之前的最高点跌了多少。
      </Text></div></div>
      <div><Text strong>这次 100 元变成了多少</Text><div><Text>
        {totalReturn != null && `到回测结束，因子选股的 100 元变成了 ${amount(1 + totalReturn)}。`}
        {benchmarkReturn != null && `同池基准的 100 元变成了 ${amount(1 + benchmarkReturn)}。`}
        {endpoint}
      </Text></div></div>
      <div><Text strong>多少天领先基准</Text><div><Text>
        {gaps.length ? `在 ${gaps.length} 个可比交易日中，有 ${ahead} 天收盘时，从回测开始累计赚得比同池基准多。` : "缺少可用于逐日对照的基准净值。"}
      </Text></div></div>
      <div><Text strong>过程中最多跌了多少</Text><div><Text>
        {deepest && deepest.drawdown < 0
          ? `${peak ? `以最初的 100 元为例，曾升到 ${amount(peak.equity)}，后来回落到 ${amount(deepest.equity)}。` : ""}这次最大回撤是从此前高点跌了 ${yearlyValue(Math.abs(deepest.drawdown), "%")}，低点出现在 ${deepest.date.slice(0, 10)}。`
          : deepest ? "区间内未出现从净值高点回落的收盘记录。" : "暂无可用回撤数据。"}
      </Text></div></div>
    </Space> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无净值数据" />}
  </Card>;
}

function coversCalendarYear(year: string, first: string, last: string, requestedStart: string, requestedEnd: string) {
  // Net value has trading dates only. Allow the usual holidays at the calendar boundaries.
  return requestedStart <= `${year}-01-01` && requestedEnd >= `${year}-12-31`
    && first <= `${year}-01-07` && last >= `${year}-12-25`;
}

function resultTypeLabel(type: string | null | undefined): string {
  if (type === "manual") return "手动回测";
  if (type === "factor") return "因子回测";
  if (type === "composite") return "因子组合";
  return type ?? "回测";
}

/** 结果 manifest 的数据源：manual 写 clickhouse / clickhouse:...，其余是本地缓存内容哈希 */
function isCompanySource(source: string | null | undefined): boolean {
  return Boolean(source && (source === "clickhouse" || source.startsWith("clickhouse:")));
}

function dataSourceLabel(source: string | null | undefined): string | null {
  if (!source) return null;
  return isCompanySource(source) ? "公司库" : "本地缓存";
}

/** 手动结果把 BacktestConfig 嵌在 config.backtest；因子/组合结果直接平铺在 config */
function splitResultConfig(detail: ResultDetail): { config: Record<string, unknown>; backtest: Record<string, unknown> } {
  const config = detail.config ?? {};
  const nested = config.backtest;
  const backtest = nested && typeof nested === "object" && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : config;
  return { config, backtest };
}

function formatPercentValue(value: unknown, digits = 2): string {
  if (value === null || value === undefined || value === "") return "—";
  const numeric = Number(value);
  return Number.isFinite(numeric) ? `${(numeric * 100).toFixed(digits)}%` : "—";
}

function formatMoney(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  const numeric = Number(value);
  return Number.isFinite(numeric) ? `¥${numeric.toLocaleString("zh-CN")}` : "—";
}

function readLocalNote(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

/** 结果详情页顶部的结果切换（只列后端真实结果） */
function ResultSourceSelect({ value, onChange, results }: { value: string; onChange: (value: string) => void; results: ResultSummary[] }) {
  const options = results.map((run) => ({
    value: run.run_key,
    label: `${resultTypeLabel(run.result_type)} · ${run.run_name}${run.created_at ? ` · ${run.created_at.slice(0, 16).replace("T", " ")}` : ""}`,
  }));
  return <Select size="middle" value={value} onChange={onChange} options={options} style={{ minWidth: 360 }} showSearch optionFilterProp="label" placeholder="选择真实结果" />;
}

/** 研究备注：没有后端备注接口，按 run_key 存在本机浏览器，页面明确标注作用域 */
function ResearchNote({ runKey }: { runKey: string }) {
  const storageKey = `quantlab:result-note:${runKey}`;
  const [note, setNote] = useState(() => readLocalNote(storageKey));
  useEffect(() => { setNote(readLocalNote(storageKey)); }, [storageKey]);
  const save = () => {
    try {
      window.localStorage.setItem(storageKey, note);
      message.success("备注已保存到本机浏览器");
    } catch {
      message.error("浏览器存储不可用，备注未保存");
    }
  };
  return (
    <Card title="研究备注" extra={<Text type="secondary">仅保存在本机浏览器</Text>}>
      <Input.TextArea value={note} onChange={(e) => setNote(e.target.value)} autoSize={{ minRows: 3 }} placeholder="记录对这次回测的观察（可选）" />
      <Flex justify="flex-end" className="note-action"><Button type="primary" onClick={save}>保存备注</Button></Flex>
    </Card>
  );
}

/** 真实回测结果视图（数据来自 /api/results/detail） */
function RealResultView({
  detail, results, onSelect, onRefresh,
}: {
  detail: ResultDetail;
  results: ResultSummary[];
  onSelect: (runKey: string) => void;
  onRefresh: () => void;
}) {
  const { config, backtest } = splitResultConfig(detail);
  const factor = config.factor;
  const factorExpression = factor && typeof factor === "object" ? (factor as Record<string, unknown>).expression : null;
  const expression = detail.canonical_expression ?? (typeof factorExpression === "string" ? factorExpression : null);
  const poolText = detail.pool_id ?? "—";
  const last = detail.equity.at(-1);
  const requestedStart = typeof backtest.start_date === "string" ? backtest.start_date.slice(0, 10) : "";
  const requestedEnd = typeof backtest.end_date === "string" ? backtest.end_date.slice(0, 10) : "";
  const firstDate = detail.equity[0]?.date.slice(0, 10) ?? requestedStart;
  const lastDate = last?.date.slice(0, 10) ?? requestedEnd;
  const yearly = detail.yearly.map(row => ({
    ...row, partial: Boolean(firstDate && lastDate && !coversCalendarYear(row.year, firstDate, lastDate, requestedStart || firstDate, requestedEnd || lastDate)),
  }));
  const crossesYears = firstDate.slice(0, 4) !== lastDate.slice(0, 4);
  const showYearly = yearly.length > 0 && (crossesYears || yearly.length > 1 || !yearly[0].partial);
  const rangeText = last ? `${detail.equity[0].date.slice(0, 10)} 至 ${last.date.slice(0, 10)}`
    : backtest.start_date && backtest.end_date ? `${String(backtest.start_date)} 至 ${String(backtest.end_date)}` : "—";
  const topkText = backtest.top_k != null ? `TopK ${String(backtest.top_k)}` : "—";
  const capitalText = formatMoney(backtest.initial_cash);
  const sourceText = dataSourceLabel(detail.data_source);
  const isFactor = detail.result_type === "factor";
  const { metrics } = detail;
  const sourceRunId = detail.source_run_id ?? detail.factor_run_id;
  const totalReturn = detail.summary.total_return ?? (last ? last.equity - 1 : null);
  const benchmarkReturn = last?.benchmark_equity != null ? last.benchmark_equity - 1 : null;
  const cumulativeExcess = last?.excess_return_pp != null ? last.excess_return_pp / 100
    : totalReturn != null && benchmarkReturn != null ? totalReturn - benchmarkReturn : null;
  return (
    <Space direction="vertical" size={16} className="page-stack">
      <Card className="result-hero">
        <Flex justify="space-between" align="start" gap={16}>
          <div>
            <Space wrap>
              <Tag color="green">真实结果</Tag>
              <Tag color="blue">{resultTypeLabel(detail.result_type)}</Tag>
              <Tag>{poolText}</Tag>
              {detail.backtest_id && <Tag color="purple">{isFactor ? "批次" : "任务"} {detail.backtest_id}</Tag>}
              {sourceRunId && <Tag>来源 {sourceRunId}</Tag>}
              {sourceText && <Tag color={isCompanySource(detail.data_source) ? "cyan" : "default"}>{sourceText}</Tag>}
              <Text type="secondary">{detail.created_at?.replace("T", " ") ?? ""}</Text>
            </Space>
            <Title level={3}>{detail.run_name}</Title>
            <Text code>{expression ?? "—"}</Text>
          </div>
          <Space wrap>
            <ResultSourceSelect value={detail.run_key} onChange={onSelect} results={results} />
            <Button icon={<ReloadOutlined />} onClick={onRefresh}>刷新</Button>
          </Space>
        </Flex>
        <Divider />
        <Row gutter={[12, 12]} style={{ marginBottom: 16 }}>
          <Col span={8}><RealMetric title="因子选股累计收益" value={totalReturn == null ? null : totalReturn * 100} tone="blue" /></Col>
          <Col span={8}><RealMetric title="同池等权基准累计收益" value={benchmarkReturn == null ? null : benchmarkReturn * 100} tone="cyan" /></Col>
          <Col span={8}><RealMetric title="累计收益差" value={cumulativeExcess == null ? null : cumulativeExcess * 100} suffix=" 个百分点" tone={cumulativeExcess != null && cumulativeExcess < 0 ? "red" : "green"} /></Col>
        </Row>
        <Descriptions size="small" column={4} items={[
          { key: "pool", label: "股票池", children: poolText },
          { key: "range", label: "回测区间", children: rangeText },
          { key: "rebalances", label: "实际调仓次数", children: detail.actual_rebalances == null ? "—" : `${detail.actual_rebalances} 次（有成交）` },
          { key: "topk", label: "持仓", children: topkText },
          { key: "capital", label: "初始资金", children: capitalText },
          { key: "commission", label: "佣金（双向）", children: formatPercentValue(backtest.commission) },
          { key: "transfer", label: "过户费（双向）", children: formatPercentValue(backtest.transfer_fee, 3) },
          { key: "stamp", label: "印花税（卖出）", children: formatPercentValue(backtest.stamp_duty) },
          { key: "slippage", label: "滑点", children: formatPercentValue(backtest.slippage) },
          { key: "weight", label: "单票权重上限", children: formatPercentValue(backtest.max_weight_per_stock) },
        ]} />
      </Card>
      <ExecutionLimitNotice summary={detail.summary} />
      <Card title="补充指标" extra={<Text type="secondary">年化收益（折算） {yearlyValue(metrics.annual, "%")}</Text>}>
        <div className="result-metrics-row">
          <RealMetric title="夏普比率" value={metrics.sharpe} suffix="" tone="blue" />
          <RealMetric title="最大回撤" value={metrics.drawdown} tone="red" />
          <RealMetric title="换手率（双边）" value={metrics.turnover} tone="violet" />
          <RealMetric title="胜率" value={metrics.winRate} tone="cyan" />
          <RealMetric title="卡玛比率" value={detail.summary.calmar ?? null} suffix="" tone="blue" />
          <RealMetric title="交易次数" value={detail.summary.number_of_trades ?? null} suffix="笔" tone="cyan" />
        </div>
      </Card>
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={16}><Card title="因子选股净值与回撤" className="data-card">{detail.equity.length > 0 ? <EquityChart data={detail.equity} equityLabel="因子选股净值" /> : <Empty description="无每日净值数据" />}
          <RandomTopKComparison summary={detail.summary} />
        </Card></Col>
        <Col xs={24} lg={8}><EquityNotes equity={detail.equity} totalReturn={totalReturn} benchmarkReturn={benchmarkReturn} excess={cumulativeExcess} /></Col>
      </Row>
      <RebalanceDetails detail={detail} />
      <FactorSelectionAnalysis detail={detail} cumulativeExcess={cumulativeExcess} />
      {showYearly && <>
        <Card title="分年收益" extra={<Text type="secondary">红涨绿跌</Text>}><YearlyChart data={yearly} /></Card>
        <Card title="年度指标"><Table rowKey="year" size="middle" pagination={false} scroll={{ x: 1050 }} columns={yearlyColumns} dataSource={yearly} /></Card>
      </>}
      <Row gutter={16}>
        <Col span={14}><ResearchNote runKey={detail.run_key} /></Col>
        <Col span={10}>
          <Card title="结果文件" extra={<Text type="secondary">{detail.files.length} 个文件 · 后端真实产物</Text>}>
            <Space wrap>
              {detail.files.map((file) => (
                <Button key={file.name} icon={<CloudDownloadOutlined />} onClick={() => { window.location.href = resultFileUrl(detail.run_key, file.name); }}>
                  {file.name}<Text type="secondary" style={{ marginLeft: 6 }}>{(file.size / 1024).toFixed(1)} KB</Text>
                </Button>
              ))}
            </Space>
          </Card>
        </Col>
      </Row>
    </Space>
  );
}

function SingleResultView({ navigate, initialRunKey }: { navigate: (p: Page, id?: number, runKey?: string) => void; initialRunKey?: string }) {
  const resultsApi = useApiData(api.results);
  const [selectedKey, setSelectedKey] = useState<string | null>(initialRunKey ?? null);
  // 从手动回测/因子批次带 run_key 进入时直接打开；普通导航回到最新真实结果
  useEffect(() => { setSelectedKey(initialRunKey ?? null); }, [initialRunKey]);

  const results = [...(resultsApi.data?.results ?? [])].sort(
    (a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
  );
  const detailKey = selectedKey ?? results[0]?.run_key ?? null;
  const detailApi = useApiData(
    () => (detailKey ? api.result(detailKey) : Promise.resolve(null)),
    [detailKey],
  );

  if (!detailKey) {
    if (resultsApi.loading) return <Card><Skeleton active paragraph={{ rows: 12 }} /></Card>;
    if (resultsApi.error) {
      return (
        <Card>
          <Result
            status="warning" title="结果列表加载失败" subTitle={resultsApi.error}
            extra={<Button type="primary" onClick={resultsApi.reload}>重试</Button>}
          />
        </Card>
      );
    }
    return (
      <Card>
        <Empty description="还没有真实回测结果">
          <Space>
            <Button type="primary" onClick={() => navigate("backtest")}>去手动回测</Button>
            <Button onClick={() => navigate("factor_backtest")}>因子回测</Button>
          </Space>
        </Empty>
      </Card>
    );
  }
  if (detailApi.error) {
    return (
      <Card>
        <Result
          status="warning" title="真实结果加载失败" subTitle={detailApi.error}
          extra={<Space><Button onClick={() => navigate("backtest")}>去手动回测</Button><Button type="primary" onClick={detailApi.reload}>重试</Button></Space>}
        />
      </Card>
    );
  }
  if (detailApi.data && detailApi.data.run_key === detailKey) {
    return (
      <RealResultView
        detail={detailApi.data}
        results={results}
        onSelect={setSelectedKey}
        onRefresh={() => { detailApi.reload(); resultsApi.reload(); }}
      />
    );
  }
  return <Card><Skeleton active paragraph={{ rows: 12 }} /></Card>;
}

function BatchResultView({ navigate, initialBatchId }: { navigate: (p: Page, id?: number, runKey?: string) => void; initialBatchId?: string }) {
  const runsApi = useApiData(api.factorRuns);
  const [entries, setEntries] = useState<{ runId: string; batch: FactorBacktestBatch }[]>([]);
  const [loadingBatches, setLoadingBatches] = useState(true);
  const [selectedBatchId, setSelectedBatchId] = useState<string | undefined>(initialBatchId);

  useEffect(() => {
    let alive = true;
    const runs = runsApi.data?.runs ?? [];
    if (runsApi.loading && !runs.length) {
      setEntries([]);
      setLoadingBatches(Boolean(runsApi.loading));
      return () => { alive = false; };
    }
    setLoadingBatches(true);
    Promise.all(["_library", ...runs.map(run => run.run_id)].map(async (runId) => {
      try {
        const data = await api.factorBacktests(runId);
        return (data.batches ?? []).map((batch) => ({ runId, batch }));
      } catch {
        return [];
      }
    })).then((groups) => {
      if (!alive) return;
      const flat = groups.flat().sort((a, b) => String(b.batch.created_at ?? "").localeCompare(String(a.batch.created_at ?? "")));
      setEntries(flat);
      setLoadingBatches(false);
      setSelectedBatchId((current) => (current && flat.some((entry) => entry.batch.backtest_id === current) ? current : flat[0]?.batch.backtest_id));
    });
    return () => { alive = false; };
  }, [runsApi.data, runsApi.loading]);

  useEffect(() => {
    if (initialBatchId) setSelectedBatchId(initialBatchId);
  }, [initialBatchId]);

  const selected = entries.find((entry) => entry.batch.backtest_id === selectedBatchId) ?? entries[0] ?? null;
  const batchApi = useApiData(
    () => (selected ? api.factorBacktest(selected.runId, selected.batch.backtest_id, selected.batch.pool_id ?? undefined) : Promise.resolve(null)),
    [selected?.runId, selected?.batch.backtest_id, selected?.batch.pool_id],
  );
  const runDetailApi = useApiData(
    () => (selected && selected.runId !== "_library" ? api.factorRun(selected.runId) : Promise.resolve(null)),
    [selected?.runId],
  );
  const algorithm = selected?.runId === "_library" ? "正式因子库" : typeof runDetailApi.data?.manifest?.algorithm === "string"
    ? String(runDetailApi.data.manifest.algorithm)
    : "未记录";
  const detail = selected && batchApi.data?.batch.backtest_id === selected.batch.backtest_id ? batchApi.data : null;
  const batch = detail?.batch ?? selected?.batch ?? null;

  if (runsApi.loading || loadingBatches) {
    return <Card><Skeleton active paragraph={{ rows: 10 }} /></Card>;
  }
  if (runsApi.error && !entries.length) {
    return (
      <Card>
        <Result status="warning" title="因子运行加载失败" subTitle={runsApi.error}
          extra={<Button onClick={runsApi.reload}>重试</Button>} />
      </Card>
    );
  }
  if (!entries.length) {
    return (
      <Card>
        <Empty description="还没有批次回测记录">
          <Button type="primary" onClick={() => navigate("factor_backtest")}>去因子回测</Button>
        </Empty>
      </Card>
    );
  }
  return (
    <Card
      title={<Space><ExperimentOutlined />批次回测结果</Space>}
      className="data-card"
      extra={<Space wrap>
        <Select
          size="small"
          value={selected?.batch.backtest_id}
          onChange={(value) => setSelectedBatchId(value)}
          options={entries.map((entry) => ({
            value: entry.batch.backtest_id,
            label: `${entry.batch.backtest_id} · ${entry.runId === "_library" ? entry.batch.pool_id : entry.runId} · 成功 ${entry.batch.completed ?? "—"}/${entry.batch.selected_count ?? "—"}`,
          }))}
          style={{ minWidth: 380 }}
        />
        <Button size="small" icon={<ReloadOutlined />} onClick={runsApi.reload}>刷新</Button>
      </Space>}
    >
      {batchApi.error && <Alert style={{ marginBottom: 12 }} type="error" showIcon message="批次详情加载失败" description={batchApi.error} />}
      {selected && batch && (
        <BacktestBatchPanel
          runId={selected.runId}
          batch={batch}
          rows={detail?.rows ?? []}
          failures={detail?.failures ?? []}
          algorithm={algorithm}
          onOpenResult={(runKey) => navigate("result", undefined, runKey)}
        />
      )}
    </Card>
  );
}

export function ResultPage({ navigate, initialRunKey }: { navigate: (p: Page, id?: number, runKey?: string) => void; initialRunKey?: string }) {
  const batchRequested = initialRunKey?.startsWith("batch:") ?? false;
  const [view, setView] = useState<"single" | "batch">(batchRequested ? "batch" : "single");
  useEffect(() => {
    if (initialRunKey?.startsWith("batch:")) setView("batch");
    else if (initialRunKey) setView("single");
  }, [initialRunKey]);
  const initialBatchId = initialRunKey?.startsWith("batch:") ? initialRunKey.slice("batch:".length) : undefined;
  return (
    <Space direction="vertical" size={16} className="page-stack">
      <Card className="filter-card" size="small">
        <Segmented
          value={view}
          onChange={(value) => setView(value as "single" | "batch")}
          options={[{ label: "单次结果", value: "single" }, { label: "批次回测", value: "batch" }]}
        />
      </Card>
      {view === "single"
        ? <SingleResultView navigate={navigate} initialRunKey={initialRunKey} />
        : <BatchResultView navigate={navigate} initialBatchId={initialBatchId} />}
    </Space>
  );
}
