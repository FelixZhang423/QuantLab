import { useEffect, useMemo, useState } from "react";
import { Alert, App, Button, Card, Col, DatePicker, Drawer, Empty, Flex, Input, InputNumber, Row, Select, Space, Spin, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { DownloadOutlined, PlayCircleOutlined, ReloadOutlined, RightOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import { api } from "../../api/client";
import { useApiData } from "../../shared/api/base";
import { metrics, riskApi, riskGroups, type RiskMetric, type RiskResult, type RiskRow, type RiskSettings, type RiskStatus } from "./api";
import { GroupComparison, RiskHistogram, StockRiskCurves } from "./RiskCharts";

const { Text } = Typography;
const defaultSettings: RiskSettings = {
  metrics: Object.fromEntries(metrics.map(([key, , days, weight]) => [key, { days, weight }])) as RiskSettings["metrics"],
  group_ratios: [1, 1, 1],
  update_sessions: 20,
};
const metricLabels: Record<RiskMetric, string> = {
  long_max: "MDD", short_max: "MDD", average: "Mean DD", ulcer: "Ulcer Index", duration: "Duration",
};
const groupStyles = {
  low: "border-teal-200 bg-teal-50 text-teal-800",
  medium: "border-blue-200 bg-blue-50 text-blue-800",
  high: "border-orange-200 bg-orange-50 text-orange-800",
};
const scoreText = (value?: number | null) => value == null ? "—" : value.toFixed(2);
const pct = (value?: number | null) => value == null ? "—" : `${(value * 100).toFixed(2)}%`;
const metricText = (key: RiskMetric, value?: number | null) => key === "duration" ? (value == null ? "—" : `${value.toFixed(0)} 日`) : pct(value);
const timestamp = (value: string) => value.slice(0, 19).replace("T", " ");
const statusTag = (group: RiskStatus) => <Tag color={riskGroups[group].tag}>{riskGroups[group].label}</Tag>;

function exportRows(result: RiskResult, rows: RiskRow[]) {
  const headers = ["股票代码", "股票名称", "风险类别", "对应画像", ...metrics.map(([, name]) => name), "综合风险评分", "风险排名", "评价日", "分类时间"];
  const lines = rows.map(row => [row.code, row.name, riskGroups[row.group].label, row.profile ?? "",
    ...metrics.map(([key]) => row.metrics?.[key] == null ? "" : metricText(key, row.metrics[key])),
    row.score?.toFixed(2) ?? "", row.rank ?? "", result.evaluation_date, timestamp(result.classified_at)]);
  const csv = [headers, ...lines].map(line => line.map(value => {
    const text = String(value);
    return `"${(/^[=+\-@\t\r]/.test(text) ? "'" + text : text).replace(/"/g, '""')}"`;
  }).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `股票风险分层_${result.evaluation_date}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function StockDetail({ result, row, onClose }: { result: RiskResult; row: RiskRow; onClose: () => void }) {
  const apiData = useApiData(() => riskApi.detail(result.pool_id, result.run_id, row.code), [result.pool_id, result.run_id, row.code]);
  return <Drawer open onClose={onClose} width={760} title={`${row.code} ${row.name}`} extra={statusTag(row.group)}>
    {apiData.error && <Alert showIcon type="error" message={apiData.error} />}
    {apiData.loading && <Spin />}
    {apiData.data && <Space direction="vertical" size={16} className="full-width">
      <Card size="small" title="历史价格与回撤">
        {apiData.data.curve.length ? <StockRiskCurves curve={apiData.data.curve} /> : <Empty description="缺少有效价格" />}
      </Card>
      <Card size="small" title="风险评分构成" extra={<Text strong>{scoreText(row.score)} 分</Text>}>
        {row.percentiles ? <Table size="small" pagination={false} rowKey="key"
          dataSource={metrics.map(([key, name]) => ({ key, name, ...result.settings.metrics[key], percentile: row.percentiles![key] }))}
          columns={[
            { title: "指标", dataIndex: "name" }, { title: "周期", dataIndex: "days", render: value => `${value} 日` },
            { title: "实测值", render: (_, item) => metricText(item.key, row.metrics?.[item.key]) },
            { title: "百分位分", render: (_, item) => scoreText(item.percentile) },
            { title: "权重", dataIndex: "weight", render: value => `${value}%` },
            { title: "加权得分", render: (_, item) => scoreText(item.percentile * item.weight / 100) },
          ]} /> : <Text type="secondary">有效收盘价 {row.valid_days} 日，历史数据不足。</Text>}
      </Card>
      <Card size="small" title="历史分类变化">
        <Table size="small" rowKey="date" pagination={{ pageSize: 6, hideOnSinglePage: true }} dataSource={apiData.data.history}
          columns={[
            { title: "评价交易日", dataIndex: "date" },
            { title: "风险类别", dataIndex: "group", render: statusTag },
            { title: "综合风险评分", dataIndex: "score", render: scoreText },
          ]} />
      </Card>
    </Space>}
  </Drawer>;
}

export function StockRiskPage({ initialPoolId }: { initialPoolId?: string }) {
  const { message } = App.useApp();
  const pools = useApiData(api.pools);
  const [poolId, setPoolId] = useState(initialPoolId);
  const pool = poolId ?? pools.data?.pools[0]?.pool_id;
  const latest = useApiData(() => pool ? riskApi.latest(pool) : Promise.resolve({ result: null }), [pool]);
  const [settings, setSettings] = useState(defaultSettings);
  const [date, setDate] = useState(() => dayjs());
  const [manualResult, setManualResult] = useState<RiskResult>();
  const [busy, setBusy] = useState(false);
  const [group, setGroup] = useState<RiskStatus>();
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<RiskRow>();
  const [page, setPage] = useState(1);
  const saved = latest.data?.result?.pool_id === pool ? latest.data?.result : null;
  const result = manualResult?.pool_id === pool ? manualResult : saved;
  useEffect(() => {
    if (!latest.loading) setSettings(saved?.settings ?? defaultSettings);
  }, [pool, saved?.run_id, latest.loading]); // Reload saved configuration when the active pool changes.

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return (result?.rows ?? []).filter(row => (!group || group === row.group) &&
      (!keyword || `${row.name} ${row.code}`.toLowerCase().includes(keyword)));
  }, [result, group, search]);
  const weights = metrics.reduce((sum, [key]) => sum + settings.metrics[key].weight, 0);
  const badWeights = Math.abs(weights - 100) > 0.000001;
  const totalGroupShares = settings.group_ratios.reduce((sum, share) => sum + share, 0);

  const submit = async () => {
    if (!pool || badWeights) return;
    setBusy(true);
    try {
      const { result: next } = await riskApi.evaluate(pool, date.format("YYYY-MM-DD"), settings);
      setManualResult(next);
      setPage(1);
      setSelected(undefined);
      message.success(`已完成 ${next.evaluation_date} 风险分层`);
    } catch (error) {
      message.error(error instanceof Error ? error.message : "股票风险分层失败");
    } finally {
      setBusy(false);
    }
  };

  const filterGroup = (value?: RiskStatus) => { setGroup(value); setPage(1); };
  const columns: TableColumnsType<RiskRow> = [
    { title: "股票代码", dataIndex: "code", width: 108, sorter: (a, b) => a.code.localeCompare(b.code),
      render: (code, row) => <Button type="link" size="small" onClick={() => setSelected(row)}>{code}</Button> },
    { title: "股票名称", dataIndex: "name", width: 130, ellipsis: true },
    { title: "风险类别", dataIndex: "group", width: 130, render: statusTag },
    ...metrics.map(([key, name]) => ({
      title: `${result?.settings.metrics[key].days ?? settings.metrics[key].days}日${name.replace(/^(长期|短期)/, "")}`,
      key, width: key === "duration" ? 146 : 124, align: "right" as const,
      sorter: (a: RiskRow, b: RiskRow) => (a.metrics?.[key] ?? -1) - (b.metrics?.[key] ?? -1),
      render: (_: unknown, row: RiskRow) => metricText(key, row.metrics?.[key]),
    })),
    { title: "综合风险评分", dataIndex: "score", align: "right", width: 118,
      sorter: (a, b) => (a.score ?? -1) - (b.score ?? -1), render: scoreText },
    { title: "风险排名", dataIndex: "rank", align: "right", width: 90,
      sorter: (a, b) => (a.rank ?? Infinity) === (b.rank ?? Infinity) ? 0 : (a.rank ?? Infinity) - (b.rank ?? Infinity),
      render: rank => rank ?? "—" },
    { title: "分类时间", width: 170, render: () => result ? timestamp(result.classified_at) : "—" },
  ];

  return <Space direction="vertical" size={16} className="full-width">
    <Card size="small" styles={{ header: { minHeight: 48 }, body: { paddingBlock: 20 } }}
      className="max-sm:[&_.ant-card-head-wrapper]:flex-wrap max-sm:[&_.ant-card-head-wrapper]:gap-2 max-sm:[&_.ant-card-head-wrapper]:py-2"
      title={<Flex align="baseline" wrap gap="4px 18px">
      <span>风险分层配置</span>
      <Text type="secondary" className="text-xs font-normal">综合回撤评分 · 横截面百分位分组</Text>
    </Flex>} extra={<Button size="small" type="primary" icon={<PlayCircleOutlined />} onClick={submit} loading={busy}
      disabled={!pool || badWeights || latest.loading}>执行分类</Button>}>
      <Flex vertical gap={16}>
        <div className="grid w-full max-w-[1300px] items-end gap-x-3 gap-y-2 sm:grid-cols-2 lg:grid-cols-[1.4fr_1fr_1fr_1.2fr_auto] xl:w-[98%] 2xl:w-[96%]">
          <label className="grid min-w-0 gap-1"><Text type="secondary" className="text-xs">股票池</Text>
            <Select aria-label="股票池" value={pool} showSearch optionFilterProp="label" className="w-full"
              loading={pools.loading} disabled={busy}
              options={(pools.data?.pools ?? []).map(item => ({ value: item.pool_id, label: item.name }))}
              onChange={value => { setPoolId(value); setManualResult(undefined); setSelected(undefined); setSearch(""); filterGroup(); }} />
          </label>
          <label className="grid min-w-0 gap-1"><Text type="secondary" className="text-xs">评价日期</Text>
            <DatePicker className="w-full" aria-label="评价日期" disabled={busy} value={date} allowClear={false} onChange={setDate}
              disabledDate={value => value.isAfter(dayjs(), "day")} />
          </label>
          <label className="grid min-w-0 gap-1"><Text type="secondary" className="text-xs">更新周期</Text>
            <InputNumber className="w-full" aria-label="更新周期" min={1} max={252} precision={0} value={settings.update_sessions} addonAfter="交易日"
              disabled={busy} onChange={value => setSettings(s => ({ ...s, update_sessions: value ?? s.update_sessions }))} />
          </label>
          <div className="grid min-w-0 gap-1">
            <Text type="secondary" className="text-xs">分类方式</Text>
            <div className="flex min-h-8 items-center rounded border border-slate-200 px-2 text-xs text-slate-700">综合风险评分</div>
          </div>
          <Text type={badWeights ? "danger" : "secondary"} className="self-end pb-1 text-xs whitespace-nowrap">
            权重合计 {Number(weights.toFixed(4))}%{badWeights ? "（需为 100%）" : " ✓"}
          </Text>
        </div>
        <div className="grid w-full max-w-[1300px] grid-cols-[repeat(auto-fit,minmax(min(100%,160px),1fr))] gap-2 xl:w-[98%] 2xl:w-[96%]">
          {metrics.map(([key, name]) => (
            <div key={key} className="grid min-w-0 gap-3 rounded-md border border-slate-200 bg-slate-50 px-2 py-3">
              <Flex justify="space-between" align="baseline" wrap gap={4}>
                <Text strong className="text-xs">{name}</Text>
                <span className="text-[10px] whitespace-nowrap text-slate-500">{metricLabels[key]}</span>
              </Flex>
              <div className="grid gap-2">
                {(["days", "weight"] as const).map(field => (
                  <label key={field} className="grid grid-cols-[2.5rem_minmax(0,1fr)] items-center gap-2">
                    <span className="text-xs text-slate-600">{field === "days" ? "周期" : "权重"}</span>
                    <InputNumber controls={false}
                      className={`w-full min-w-0 ${field === "weight" ? "[&_input]:text-blue-700" : ""}`}
                      aria-label={`${name}${field === "days" ? "周期" : "权重"}`}
                      min={field === "days" ? 2 : 0} max={field === "days" ? 756 : 100}
                      precision={field === "days" ? 0 : 2} addonAfter={field === "days" ? "日" : "%"}
                      disabled={busy} value={settings.metrics[key][field]}
                      onChange={value => value != null && setSettings(s => ({ ...s, metrics: { ...s.metrics, [key]: { ...s.metrics[key], [field]: value } } }))} />
                  </label>
                ))}
              </div>
              <div className="h-1 overflow-hidden rounded-full bg-slate-200" aria-hidden="true">
                <div className="h-full rounded-full bg-blue-500" style={{ width: `${settings.metrics[key].weight}%` }} />
              </div>
            </div>
          ))}
        </div>
        <Flex wrap align="center" gap={6}>
            <Text className="mr-2 text-xs">目标分组比例</Text>
            {(["low", "medium", "high"] as const).map((name, i) => (
              <Flex align="center" gap={8} key={name} className={`rounded border px-2 py-1 ${groupStyles[name]}`}>
                <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
                <span className="text-xs whitespace-nowrap">{riskGroups[name].label} {pct(settings.group_ratios[i] / totalGroupShares)}</span>
                <InputNumber size="small" controls={false} min={0.1} max={100} aria-label={`${riskGroups[name].label}份数`}
                  style={{ width: 66 }} addonAfter="份" disabled={busy} value={settings.group_ratios[i]}
                  onChange={value => {
                    if (value == null) return;
                    setSettings(s => {
                      const ratios: RiskSettings["group_ratios"] = [...s.group_ratios];
                      ratios[i] = value;
                      return { ...s, group_ratios: ratios };
                    });
                  }} />
              </Flex>
            ))}
        </Flex>
        <div className="border-t border-slate-200 pt-3 text-xs leading-relaxed text-slate-600">
          <div>系统按综合风险评分从低到高分组，各组份数决定其占可评分股票的比例。</div>
          <div>使用未复权收盘价，除权除息可能影响回撤。历史价格须覆盖最长指标窗口。后台按最近一次评价交易日起算更新周期。</div>
        </div>
      </Flex>
    </Card>
    {(pools.error || latest.error) && <Alert showIcon type="error" message={pools.error || latest.error} />}
    {!result && !latest.loading && <Card><Empty description="选择股票池后执行分类" /></Card>}
    {result && <>
      <Flex align="center" justify="space-between" wrap gap={12}>
        <Flex align="baseline" wrap gap="4px 18px">
          <h2 className="m-0 text-base font-semibold">风险分层结果</h2>
          <Text type="secondary" className="text-xs">数据截至 {result.evaluation_date} · 分类时间 {timestamp(result.classified_at)}</Text>
        </Flex>
        <Button size="small" icon={<ReloadOutlined />} loading={latest.loading} onClick={() => {
          setManualResult(undefined); setSelected(undefined); latest.reload();
        }}>查看最新分类</Button>
      </Flex>
      <Row gutter={[14, 14]}>
        {result.groups.map(item => {
          const { label, color, tag } = riskGroups[item.group];
          const active = group === item.group;
          return <Col key={item.group} xs={24} md={8}>
            <button type="button" aria-pressed={active} aria-controls="stock-risk-stocks"
              className={`grid h-full w-full cursor-pointer gap-2 rounded-lg border border-slate-200 border-t-[3px] px-4 py-3 text-left transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-blue-500 ${active ? "bg-blue-50 ring-1 ring-blue-300" : "bg-white"}`}
              style={{ borderTopColor: color }}
              onClick={() => {
                filterGroup(active ? undefined : item.group);
                if (!active) document.getElementById("stock-risk-stocks")?.scrollIntoView({ block: "start" });
              }}>
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-800">{label}</span>
                <Tag color={tag} style={{ marginInlineEnd: 0 }}>{item.profile}画像</Tag>
              </span>
              <span className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs text-slate-600">
                <span><strong className="mr-1.5 text-2xl leading-none tabular-nums text-slate-800">{item.count}</strong>只股票</span>
                <span>占比 {pct(item.share)}</span>
              </span>
              <span className="grid grid-cols-2 gap-3 border-t border-slate-100 pt-2">
                <span className="grid content-start gap-0.5">
                  <span className="text-xs text-slate-600">平均个股最大回撤</span>
                  <strong className="text-xl leading-tight tabular-nums" style={{ color }}>{pct(item.metrics?.long_max)}</strong>
                </span>
                <span className="grid content-start gap-0.5">
                  <span className="text-xs text-slate-600">平均风险评分</span>
                  <strong className="text-xl leading-tight tabular-nums text-slate-800">{scoreText(item.mean_score)}</strong>
                  {item.mean_score != null && <span className="mt-0.5 h-1 overflow-hidden rounded-full bg-slate-200" aria-hidden="true">
                    <span className="block h-full rounded-full" style={{ width: `${Math.max(0, Math.min(100, item.mean_score))}%`, backgroundColor: color }} />
                  </span>}
                </span>
              </span>
              <span className="flex items-center justify-end gap-1.5 text-xs font-medium text-blue-700">
                {active ? "取消分组筛选" : "查看分组股票"}<RightOutlined aria-hidden="true" />
              </span>
            </button>
          </Col>;
        })}
      </Row>
      {result.groups.some(item => item.count > 0) ? <Row gutter={[14, 14]}>
        <Col xs={24} lg={12}><Card title="综合风险评分分布"><RiskHistogram result={result} /></Card></Col>
        <Col xs={24} lg={12}><Card title="三组回撤指标对比"><GroupComparison result={result} /></Card></Col>
      </Row> : <Alert type="warning" showIcon message="本次股票池没有历史数据完整的股票，无法分组。" />}
      <Card id="stock-risk-stocks" title="股票明细" extra={<Button icon={<DownloadOutlined />} disabled={!filtered.length}
        onClick={() => exportRows(result, filtered)}>导出当前名单</Button>}>
        <Flex wrap gap={10} align="center" style={{ marginBottom: 12 }}>
          <Input.Search allowClear value={search} style={{ width: 240 }} placeholder="搜索股票代码或名称"
            onChange={event => { setSearch(event.target.value); setPage(1); }} />
          <Select aria-label="筛选风险类别" value={group} placeholder="全部风险类别" allowClear style={{ width: 160 }}
            options={(Object.keys(riskGroups) as RiskStatus[]).map(key => ({ value: key, label: riskGroups[key].label }))}
            onChange={filterGroup} />
          <Text type="secondary">共 {filtered.length} 只 · 历史数据不足 {result.rows.filter(row => row.group === "insufficient").length} 只</Text>
        </Flex>
        <Table columns={columns} rowKey="code" dataSource={filtered} size="middle"
          scroll={{ x: 1400 }} pagination={{ current: page, pageSize: 20, showSizeChanger: false, onChange: setPage }} />
      </Card>
      {selected && <StockDetail key={`${result.run_id}/${selected.code}`} result={result} row={selected} onClose={() => setSelected(undefined)} />}
    </>}
  </Space>;
}
