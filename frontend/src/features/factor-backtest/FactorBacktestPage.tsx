import type { LibrarySelection } from "../factor-library/selection";
import { fetchOfficialFactors, type Factor } from "../factor-library/api";
import { useEffect, useRef, useState } from "react";
import {
  Alert, Button, Card, Checkbox, Col, Collapse, DatePicker, Descriptions, Divider, Drawer, Empty, Flex, Form, Input, InputNumber, message, Modal, Popconfirm, Progress, Row, Select, Skeleton, Space, Spin, Statistic, Steps, Switch, Table, Tag, Tooltip, Typography,
} from "antd";
import type { TableColumnsType } from "antd";
import { ExperimentOutlined, PlayCircleOutlined, ReloadOutlined } from "@ant-design/icons";
const { Text } = Typography;
import dayjs from "dayjs";
import { FilterChips } from "../../components/FilterChips";
import type { PageNav } from "../../app/navigation";
import { api, useApiData, useJobPolling, type FactorBacktestRequest } from "../../api/client";

type DateRangeValue = { format: (template: string) => string }[];

type FactorBacktestFormValues = {
  dates: DateRangeValue;
  topK: number;
  initialCash: number;
  commission: number;
  stampDuty: number;
  transferFee: number;
  rebalanceFreq: NonNullable<FactorBacktestRequest["rebalance_freq"]>;
  slippage: number;
  minCost: number;
  maxWeight: number;
};

import { metricNumber } from "./validity";

export function FactorBacktestPage({ navigate, initialSelection }: { navigate: PageNav; initialSelection?: LibrarySelection }) {
  const [form] = Form.useForm<FactorBacktestFormValues>();
  const poolsApi = useApiData(api.pools);
  const [poolId, setPoolId] = useState(initialSelection?.poolId);
  const [selected, setSelected] = useState<React.Key[]>(initialSelection?.libraryFactorIds ?? []);
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [factorPage, setFactorPage] = useState(1);
  const [factorPageSize, setFactorPageSize] = useState(10);
  const [submitting, setSubmitting] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const { job, error: jobError, polling } = useJobPolling(jobId);

  useEffect(() => {
    if (!poolId && poolsApi.data?.pools[0]) setPoolId(poolsApi.data.pools[0].pool_id);
  }, [poolId, poolsApi.data]);

  const libraryApi = useApiData(
    () => poolId ? fetchOfficialFactors(poolId) : Promise.resolve([]), [poolId],
  );
  const pool = poolsApi.data?.pools.find((item) => item.pool_id === poolId);
  const selectionStart = pool?.selection_start;
  const selectionEnd = pool?.selection_end;
  useEffect(() => {
    form.setFieldValue("dates", selectionStart && selectionEnd
      ? [dayjs(selectionStart), dayjs(selectionEnd)] : undefined);
  }, [form, poolId, selectionStart, selectionEnd]);
  const factors = (libraryApi.data ?? []).filter(row => row.pool_id === poolId);
  const available = new Set(factors.map(row => row.library_factor_id));
  const selectedIds = selected.map(Number).filter(id => available.has(id));
  const changePool = (id: string) => {
    setPoolId(id);
    setSelected([]);
    setCategoryFilter("all");
    setFactorPage(1);
  };

  const finishedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!jobId || job?.status !== "finished" || finishedRef.current === jobId) return;
    finishedRef.current = jobId;
    const resultBatch = job.result && typeof job.result.backtest_id === "string" ? job.result.backtest_id : null;
    navigate("result", undefined, resultBatch ? `batch:${resultBatch}` : undefined);
  }, [jobId, job?.status, job?.result, navigate]);

  const submit = async (values: FactorBacktestFormValues) => {
    if (!poolId) {
      message.error("请选择股票池");
      return;
    }
    if (selectedIds.length === 0) {
      message.error("请至少选择一个库内因子");
      return;
    }
    const range = values.dates;
    if (!range?.[0] || !range?.[1]) {
      message.error("请选择回测区间");
      return;
    }
    // 清空输入框时回退到默认值，避免把 undefined 传给后端
    const commission = values.commission ?? 0.0003;
    const stampDuty = values.stampDuty ?? 0.0005;
    const transferFee = values.transferFee ?? 0.00001;
    const topK = values.topK ?? 50;
    const initialCash = values.initialCash ?? 100000000;
    const slippage = values.slippage ?? 0.001;
    const minCost = values.minCost ?? 5;
    const maxWeight = values.maxWeight ?? 0.03;
    const payload: FactorBacktestRequest = {
      pool_id: poolId,
      library_factor_ids: selectedIds,
      start_date: range[0].format("YYYY-MM-DD"),
      end_date: range[1].format("YYYY-MM-DD"),
      top_k: topK,
      initial_cash: initialCash,
      slippage,
      min_cost: minCost,
      max_weight_per_stock: maxWeight,
      rebalance_freq: values.rebalanceFreq ?? "1D",
      commission,
      stamp_duty: stampDuty,
      transfer_fee: transferFee,
    };
    setSubmitting(true);
    setWarnings([]);
    try {
      const response = await api.createFactorBacktest(payload);
      setJobId(response.job_id);
      setWarnings(response.warnings);
      message.info(`因子回测任务已提交：${response.job_id}（${response.selected_total} 个因子）`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const progress = (job?.progress ?? {}) as Record<string, unknown>;
  const processed = metricNumber(progress.processed) ?? 0;
  const progressTotal = metricNumber(progress.selected_count) ?? 0;
  const progressPercent = job?.status === "finished"
    ? 100
    : progressTotal > 0
      ? Math.min(100, Math.round((processed / progressTotal) * 100))
      : 0;
  const jobType = jobError || job?.status === "failed" ? "error" : job?.status === "finished" ? "success" : "info";
  const jobMessage = !job
    ? (jobError ? "因子回测任务状态查询失败" : "因子回测任务已提交，等待状态…")
    : job.status === "queued" ? `因子回测排队中（${jobId}）`
      : job.status === "running" ? "因子回测运行中"
        : job.status === "finished" ? "因子回测完成"
          : job.status === "failed" ? "因子回测失败"
            : `任务状态：${job.status}`;

  const factorColumns: TableColumnsType<Factor> = [
    { title: "因子", width: 155, render: (_, row) => row.name || row.factor_id },
    { title: "实际使用表达式", dataIndex: "effective_expression", width: 255, ellipsis: true,
      render: (v) => <Tooltip title={v}><Text code ellipsis>{v}</Text></Tooltip> },
    { title: "主类别", dataIndex: "category", width: 130, render: (v) => <Tag>{v || "待分类"}</Tag> },
    { title: "选股偏好", dataIndex: "preference", width: 220, ellipsis: true },
    { title: "使用方向", dataIndex: "direction", width: 100, render: (v) => v === -1 ? "反向" : "正向" },
    { title: "来源批次", dataIndex: "run_id", width: 200, ellipsis: true },
  ];
  const counts = new Map<string, number>();
  for (const factor of factors) {
    const key = factor.category || "待分类";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const factorCategoryCounts = [...counts].map(([key, count]) => ({ key, label: key, count }));
  const filteredFactors = categoryFilter === "all" ? factors
    : factors.filter(factor => (factor.category || "待分类") === categoryFilter);

  return (
    <Space direction="vertical" size={16} className="page-stack">
      <Card className="filter-card">
        <Flex justify="space-between" gap={16} wrap align="center">
          <Space wrap>
            <Text strong><ExperimentOutlined /> 股票池</Text>
            <Select value={poolId} onChange={changePool} className="factor-run-select"
              loading={poolsApi.loading} showSearch optionFilterProp="label" placeholder="选择股票池"
              options={(poolsApi.data?.pools ?? []).map(pool => ({ value: pool.pool_id, label: pool.name }))}/>
            <Button size="small" icon={<ReloadOutlined />} onClick={libraryApi.reload} loading={libraryApi.loading}>刷新因子</Button>
            <Tag color="blue">{factors.length} 个库内因子</Tag>
          </Space>
        </Flex>
      </Card>
      {poolsApi.error && <Alert type="error" showIcon message="股票池读取失败" description={poolsApi.error} />}
      {poolId && (
        <Row gutter={16} className="backtest-layout">
          <Col span={10}>
            <Card title={<Space><PlayCircleOutlined />批量回测参数</Space>} className="form-card">
              {libraryApi.error && (
                <Alert
                  type="error" showIcon style={{ marginBottom: 16 }} message="正式因子库加载失败"
                  description={libraryApi.error}
                  action={<Button size="small" onClick={libraryApi.reload}>重试</Button>}
                />
              )}
              {libraryApi.loading && <Skeleton active paragraph={{ rows: 6 }} />}
              <Form
                form={form} layout="vertical" onFinish={submit}
                initialValues={{
                  topK: 50, initialCash: 100000000, commission: 0.0003, stampDuty: 0.0005, transferFee: 0.00001,
                  rebalanceFreq: "1D", slippage: 0.001, minCost: 5, maxWeight: 0.03,
                }}
              >
                <Form.Item label="回测区间" name="dates" extra={selectionStart && selectionEnd
                  ? `默认使用股票池筛选范围：${selectionStart} ~ ${selectionEnd}，可手动调整。`
                  : poolsApi.loading ? "正在读取股票池筛选范围…" : "未取得股票池筛选范围，请手动选择回测区间。"}
                  rules={[{ required: true, message: "请选择回测区间" }]}>
                  <DatePicker.RangePicker className="full-width" />
                </Form.Item>
                <Row gutter={12}>
                  <Col span={12}>
                    <Form.Item label="调仓频率" name="rebalanceFreq">
                      <Select options={[
                        { value: "1D", label: "每日" },
                        { value: "1W", label: "每周（周期首个交易日）" },
                        { value: "2W", label: "每两周（固定双周周期）" },
                        { value: "1M", label: "每月（周期首个交易日）" },
                      ]} />
                    </Form.Item>
                  </Col>
                  <Col span={12}><Form.Item label="持仓数量 TopK" name="topK" rules={[{ type: "number", min: 1, max: 1000, message: "范围 1–1000" }]}><InputNumber className="full-width" min={1} max={1000} /></Form.Item></Col>
                  <Col span={12}><Form.Item label="初始资金" name="initialCash"><InputNumber className="full-width" min={1} addonAfter="元" /></Form.Item></Col>
                  <Col span={12}><Form.Item label="佣金（双向）" name="commission"><InputNumber className="full-width" step={0.0001} min={0} max={0.1} /></Form.Item></Col>
                  <Col span={12}><Form.Item label="印花税（卖出）" name="stampDuty"><InputNumber className="full-width" step={0.0001} min={0} max={0.1} /></Form.Item></Col>
                  <Col span={12}><Form.Item label="过户费（双向）" name="transferFee"><InputNumber className="full-width" step={0.00001} min={0} max={0.1} /></Form.Item></Col>
                  <Col span={12}><Form.Item label="滑点（基准 0.001 / 压力 0.002）" name="slippage"><InputNumber className="full-width" step={0.0001} min={0} max={0.1} /></Form.Item></Col>
                  <Col span={12}><Form.Item label="最低佣金" name="minCost"><InputNumber className="full-width" min={0} addonAfter="元" /></Form.Item></Col>
                  <Col span={12}><Form.Item label="单票权重上限" name="maxWeight"><InputNumber className="full-width" min={0.001} max={1} step={0.005} /></Form.Item></Col>
                </Row>
                <Text type="secondary">最低佣金按每笔买卖分别收取；过户费与卖出印花税另计。周／双周／月按日历周期调仓，遇休市顺延至该周期首个交易日。</Text>
                <Button
                  size="large" block type="primary" htmlType="submit" icon={<PlayCircleOutlined />}
                  loading={submitting} disabled={libraryApi.loading || !!libraryApi.error || selectedIds.length === 0 || polling}
                >
                  回测 {selectedIds.length} 个库内因子
                </Button>
              </Form>
              {warnings.length > 0 && (
                <Alert
                  style={{ marginTop: 16 }} type="warning" showIcon message="回测提示"
                  description={<Space direction="vertical" size={2}>{warnings.map((item) => <Text key={item}>{item}</Text>)}</Space>}
                />
              )}
              {jobId && (
                <Alert
                  style={{ marginTop: 16 }} showIcon type={jobType}
                  icon={polling ? <Spin size="small" /> : undefined}
                  message={jobMessage}
                  description={<Space direction="vertical" size={4} className="full-width">
                    {jobError && <Text>{jobError}</Text>}
                    {job?.message && job.status === "running" && <Text type="secondary">{job.message}</Text>}
                    {job?.status === "failed" && job.message && <Text>{job.message}</Text>}
                    {(job?.status === "running" || job?.status === "finished") && (
                      <Progress percent={progressPercent} size="small" status={job.status === "finished" ? "success" : "active"} />
                    )}
                    {job?.status === "finished" && (
                      <Text>{`成功 ${String(progress.completed ?? "—")} 个，失败 ${String(progress.failed ?? "—")} 个；批次 ${String(progress.backtest_id ?? job.result?.backtest_id ?? "—")}`}</Text>
                    )}
                    {polling && <Text type="secondary">任务在后台运行，完成后自动刷新批次结果。</Text>}
                  </Space>}
                />
              )}
            </Card>
          </Col>
          <Col span={14}>
            <Card
              title="库内因子清单"
              extra={<Text type="secondary">已选 {selectedIds.length} / {factors.length}</Text>}
              className="data-card"
            >
              <Space direction="vertical" size={12} className="full-width">
                <FilterChips
                  items={[{ key: "all", label: "全部", count: factors.length }, ...factorCategoryCounts]}
                  value={categoryFilter}
                  onChange={(key) => { setCategoryFilter(key); setFactorPage(1); }}
                />
                <Table
                  rowKey="library_factor_id" size="middle" tableLayout="fixed" columns={factorColumns} dataSource={filteredFactors}
                  loading={libraryApi.loading} scroll={{ x: 1400 }}
                  pagination={{ current: factorPage, pageSize: factorPageSize, showSizeChanger: true,
                    pageSizeOptions: [10, 20, 50], showTotal: (total) => `共 ${total} 个因子`,
                    onChange: (page, size) => { setFactorPage(size !== factorPageSize ? 1 : page); setFactorPageSize(size); } }}
                  rowSelection={{ preserveSelectedRowKeys: true, selectedRowKeys: selected, onChange: (keys) => setSelected(keys) }}
                  locale={{ emptyText: "该股票池暂无已入库因子" }}
                />
              </Space>
            </Card>
          </Col>
        </Row>
      )}

    </Space>
  );
}
