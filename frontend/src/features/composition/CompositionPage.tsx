import { marketHypothesis } from "./marketHypothesis";
import { ExecutionLimitNotice } from "../results/ExecutionLimitNotice";
import type { LibrarySelection } from "../factor-library/selection";
import { fetchOfficialFactors, type Factor } from "../factor-library/api";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert, Button, Card, Checkbox, Col, Collapse, DatePicker, Descriptions, Divider, Empty, Flex,
  InputNumber, message, Progress, Row, Segmented, Select, Space, Spin, Statistic, Switch, Table,
  Tag, Typography,
} from "antd";
import type { TableColumnsType, TableProps } from "antd";
import {
  CloudDownloadOutlined, ExperimentOutlined, HistoryOutlined, LoadingOutlined, PlayCircleOutlined,
  ReloadOutlined, ToolOutlined,
} from "@ant-design/icons";
import dayjs, { type Dayjs } from "dayjs";
import type { CompositionMetrics, CompositionScreenRefreshResponse } from "./api";
import { ApiError } from "../../shared/api/base";
import type { PageNav } from "../../app/navigation";
import {
  api, useApiData, useJobPolling,
  type CompositionFactorWeight, type CompositionScreenRow,
  type CompositionSizeEntry, type CompositionSummary,
  type FactorCompositionRequest, type FactorCompositionResponse,
} from "../../api/client";

const { Text } = Typography;

type CandidateRow = Factor & { library_factor_id: number };
type SelectionMode = "auto" | "manual";
type StockSelectionRule = "top_n" | "industry_neutral" | "buffer" | "quantile" | "threshold";
type RebalanceFreq = "1D" | "1W" | "2W" | "1M";

const STOCK_SELECTION_LABELS: Record<StockSelectionRule, string> = {
  top_n: "TopN 绝对排名",
  industry_neutral: "行业中性 TopN",
  buffer: "缓冲带 TopN",
  quantile: "分位数选股",
  threshold: "阈值选股",
};

const asNumber = (value: unknown, fallback = 0): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const fmtNumber = (value: unknown, digits = 3): string => {
  if (value === null || value === undefined || value === "") return "—";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed.toFixed(digits) : "—";
};

const fmtPercent = (value: unknown, digits = 1): string => {
  if (value === null || value === undefined || value === "") return "—";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? `${(parsed * 100).toFixed(digits)}%` : "—";
};

const fmtDateTime = (value: string | null | undefined): string =>
  value ? String(value).replace("T", " ").slice(0, 16) : "—";

const methodLabel = (method: string | null | undefined): string =>
  method === "equal" ? "等权 1/N" : method === "mse" ? "MSE 优化" : method ?? "—";

const stockSelectionLabel = (mode: string | null | undefined): string =>
  STOCK_SELECTION_LABELS[(mode ?? "top_n") as StockSelectionRule] ?? mode ?? "TopN";

const STAGE_LABELS: Record<string, string> = {
  queued: "任务排队中",
  loaded: "面板已加载",
  evaluating: "逐个评估候选因子",
  correlating: "计算 mutual IC",
  evaluating_marginal: "评估边际增益",
  selecting: "筛选因子与容量控制",
  optimizing_weights: "计算组合权重",
  backtesting: "回测组合",
};

const SCREEN_STATUS: Record<string, { label: string; color: string }> = {
  buyable: { label: "次日可买", color: "green" },
  pending_next_open: { label: "待开盘确认", color: "blue" },
  blocked: { label: "次日不可买", color: "orange" },
  not_selected: { label: "未选中", color: "default" },
};

const BLOCKED_LABELS: Record<string, string> = {
  next_open_missing_row: "下一交易日无行情",
  next_open_suspended: "下一交易日停牌",
  next_open_missing: "下一交易日无有效开盘价",
  next_open_limit_up: "下一交易日涨停",
};

export function CompositionPage({ navigate, initialResult, initialSelection, resultsOnly = false }: { navigate: PageNav; initialSelection?: LibrarySelection; initialResult?: [string, string | null, string[]?]; resultsOnly?: boolean }) {

  const [poolId, setPoolId] = useState<string | undefined>(initialSelection?.poolId ?? initialResult?.[0]);
  const [resultRunIds, setResultRunIds] = useState(initialResult?.[2] ?? []);
  const [selectionMode, setSelectionMode] = useState<SelectionMode>(initialSelection ? "manual" : "auto");
  const [maxFactors, setMaxFactors] = useState(20);
  const [sizes, setSizes] = useState<number[]>([5, 10, 20]);
  const [mutualIc, setMutualIc] = useState(0.8);
  const [zClip, setZClip] = useState<number | null>(3);
  const [selectedFactorIds, setSelectedFactorIds] = useState<number[]>(initialSelection?.libraryFactorIds ?? []);
  const [topK, setTopK] = useState(50);
  const [maxWeight, setMaxWeight] = useState(0.03);
  const [rebalance, setRebalance] = useState<RebalanceFreq>("1D");
  const [targetHorizon, setTargetHorizon] = useState(20);
  const [range, setRange] = useState<[Dayjs, Dayjs] | null>(null);
  const [selectionRule, setSelectionRule] = useState<StockSelectionRule>("top_n");
  const [selectionQuantile, setSelectionQuantile] = useState(0.1);
  const [alphaThreshold, setAlphaThreshold] = useState(0.5);
  const [bufferRatio, setBufferRatio] = useState(0.2);

  const [jobId, setJobId] = useState<string | null>(null);
  const [submission, setSubmission] = useState<FactorCompositionResponse | null>(null);
  const [jobWarnings, setJobWarnings] = useState<string[]>([]);
  const [compositionId, setCompositionId] = useState<string | null>(initialResult?.[1] ?? null);
  const [activeSize, setActiveSize] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [onlySelected, setOnlySelected] = useState(true);
  const [screenPreview, setScreenPreview] = useState<CompositionScreenRefreshResponse | null>(null);
  const [refreshSignalDate, setRefreshSignalDate] = useState<Dayjs | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const finishedRef = useRef<string | null>(null);
  const lastPoolRef = useRef<string | null>(initialSelection?.poolId ?? initialResult?.[0] ?? null);

  const poolsApi = useApiData(api.pools);
  const pools = useMemo(() => poolsApi.data?.pools ?? [], [poolsApi.data]);

  useEffect(() => {
    if (poolId || pools.length === 0) return;
    setPoolId(pools[0].pool_id);
  }, [pools, poolId]);

  useEffect(() => {
    if (lastPoolRef.current === (poolId ?? null)) return;
    lastPoolRef.current = poolId ?? null;
    setResultRunIds([]);
    setSelectedFactorIds([]);
    setCompositionId(null);
    setActiveSize(null);
    setJobId(null);
    setSubmission(null);
    setJobWarnings([]);
    finishedRef.current = null;
  }, [poolId]);

  const detailsApi = useApiData(
    () => poolId && !resultsOnly ? fetchOfficialFactors(poolId) : Promise.resolve([]),
    [poolId, resultsOnly],
  );
  const candidateRows = (detailsApi.data ?? []).filter(row => row.pool_id === poolId)
    .sort((a, b) => asNumber(b.score ?? Math.abs(b.training_ic ?? 0)) - asNumber(a.score ?? Math.abs(a.training_ic ?? 0)));
  const availableIds = new Set(candidateRows.map(row => row.library_factor_id));
  const selectedLibraryIds = selectedFactorIds.filter(id => availableIds.has(id));

  const historyApi = useApiData(
    () => (poolId
      ? api.factorCompositions(poolId, 20)
      : Promise.resolve({ total: 0, compositions: [] as CompositionSummary[] })),
    [poolId],
  );
  const historyOptions = useMemo(
    () => (historyApi.data?.compositions ?? []).filter((item) =>
      resultRunIds.length === 0 || (item.source_factor_run_ids?.length === resultRunIds.length &&
        resultRunIds.every((id) => item.source_factor_run_ids.includes(id))),
    ).map((item) => ({
      value: item.composition_id,
      label: `${fmtDateTime(item.created_at)} · ${item.composition_id} · ${methodLabel(item.weight_method)} · ${stockSelectionLabel(item.selection_mode)} · ${item.selected_count ?? 0} 因子`,
    })),
    [historyApi.data, resultRunIds],
  );

  const { job, error: jobError } = useJobPolling(jobId);
  const detailApi = useApiData(
    () => (poolId && compositionId
      ? api.factorComposition(poolId, compositionId, activeSize ?? undefined)
      : Promise.resolve(null)),
    [poolId, compositionId, activeSize],
  );
  const detail = detailApi.data?.composition_id === compositionId
    && (activeSize === null || detailApi.data.size === activeSize)
    ? detailApi.data
    : null;
  const displaySize = activeSize ?? detail?.size ?? null;
  const screenApi = useApiData(
    () => (poolId && compositionId && displaySize
      ? api.factorCompositionScreen(poolId, compositionId, displaySize, 1000)
      : Promise.resolve(null)),
    [poolId, compositionId, displaySize],
  );
  const storedScreen = screenApi.data?.composition_id === compositionId
    && screenApi.data.size === displaySize
    ? screenApi.data.screen
    : null;
  const preview = screenPreview && screenPreview.pool_id === poolId
    && screenPreview.composition_id === compositionId && screenPreview.size === displaySize
    ? screenPreview.screen : null;
  const screen = preview ?? storedScreen;
  const screenSummary = screen ?? detail?.result.screen ?? null;
  const screeningPool = pools.find((pool) => pool.pool_id === poolId);
  const screenSelectionMode = screenSummary?.selection_mode ?? "top_n";
  const screenSelectionLabel = STOCK_SELECTION_LABELS[screenSelectionMode as StockSelectionRule] ?? screenSelectionMode;
  const screenFixedCount = ["top_n", "industry_neutral", "buffer"].includes(screenSelectionMode);
  const selectionParamLabel = screenSelectionMode === "quantile" && screenSummary?.selection_quantile != null
    ? `分位 ${fmtPercent(screenSummary.selection_quantile, 1)}`
    : screenSelectionMode === "threshold" && screenSummary?.alpha_threshold != null
      ? `阈值 ${fmtNumber(screenSummary.alpha_threshold, 2)}`
      : screenSelectionMode === "buffer" && screenSummary?.buffer_ratio != null
        ? `缓冲带 ${fmtPercent(screenSummary.buffer_ratio, 0)}`
        : null;

  useEffect(() => {
    const signalDate = screen?.signal_date ?? detail?.result.screen?.signal_date;
    if (signalDate) setRefreshSignalDate(dayjs(signalDate));
  }, [screen?.signal_date, detail?.result.screen?.signal_date]);

  useEffect(() => {
    if (!jobId || job?.status !== "finished" || finishedRef.current === jobId) return;
    finishedRef.current = jobId;
    const result = job.result ?? {};
    const nextId = typeof result.composition_id === "string" ? result.composition_id : null;
    const nextSize = typeof result.default_size === "number" ? result.default_size : null;
    if (!nextId) {
      message.warning("组合任务已完成，但未返回 composition_id，无法读取结果");
      return;
    }
    setCompositionId(nextId);
    setActiveSize(nextSize);
    historyApi.reload();
    message.success(`因子组合完成：${nextId}`);
    if (poolId) navigate("composition_results", undefined, JSON.stringify([poolId, nextId]));
  }, [jobId, job?.status, job?.result, historyApi.reload, poolId, navigate]);

  const active = Boolean(jobId) && !jobError && (!job || job.status === "queued" || job.status === "running");
  const failed = Boolean(jobId) && (Boolean(jobError) || job?.status === "failed" || job?.status === "missing");
  const finished = Boolean(jobId) && job?.status === "finished";

  const progressData = job?.progress ?? {};
  const stage = String(progressData.stage ?? (job?.status === "queued" ? "queued" : ""));
  const stageLabel = STAGE_LABELS[stage] ?? (active ? "组合任务运行中" : "");
  const candidateCount = asNumber(progressData.candidate_count);
  const candidateIndex = asNumber(progressData.candidate_index);
  const acceptedCount = asNumber(progressData.accepted_count);
  const currentSize = asNumber(progressData.current_size);
  const requestedSizes = Array.isArray(submission?.request_summary?.sweep_sizes)
    ? (submission.request_summary.sweep_sizes as unknown[]).length
    : 0;
  const completedSizes = Array.isArray(progressData.completed_sizes)
    ? (progressData.completed_sizes as unknown[]).length
    : 0;
  const percent = finished
    ? 100
    : stage === "backtesting"
      ? Math.min(99, 80 + Math.round((completedSizes / Math.max(requestedSizes, 1)) * 19))
      : stage === "optimizing_weights"
        ? 80
        : candidateCount > 0
          ? Math.min(79, Math.round(5 + (candidateIndex / candidateCount) * 70))
          : active
            ? 5
            : 0;

  const effectiveMax = selectionMode === "manual" ? selectedLibraryIds.length : maxFactors;
  const desiredSizes = useMemo(() => [...sizes].sort((left, right) => left - right), [sizes]);
  const effectiveSizes = useMemo(() => {
    const allowed = desiredSizes.filter((size) => size <= effectiveMax);
    return allowed.length ? allowed : (effectiveMax > 0 ? [effectiveMax] : []);
  }, [desiredSizes, effectiveMax]);
  const fixedCountMode = selectionRule === "top_n" || selectionRule === "industry_neutral" || selectionRule === "buffer";
  const cashDrag = fixedCountMode && topK > 0 && maxWeight > 0 && topK * maxWeight < 1;
  const plannedExposure = Math.min(1, Math.max(0, topK * maxWeight));

  const loadComposition = (nextId: string) => {
    setCompositionId(nextId);
    setActiveSize(null);
    setJobId(null);
    setSubmission(null);
    setJobWarnings([]);
    finishedRef.current = null;
  };

  const submit = async () => {
    if (!poolId) {
      message.error("请选择股票池");
      return;
    }
    if (detailsApi.loading || detailsApi.error || candidateRows.length === 0) {
      message.error("请选择有正式因子的股票池");
      return;
    }
    if (selectionMode === "manual" && selectedLibraryIds.length === 0) {
      message.error("手动模式下请至少勾选一个因子");
      return;
    }
    if (effectiveMax < 1) {
      message.error("组合因子数必须大于 0");
      return;
    }
    if (sizes.length === 0) {
      message.error("请至少选择一个组合规模");
      return;
    }
    if (effectiveSizes.length === 0) {
      message.error("请选择至少一个组合规模");
      return;
    }
    if (topK < 1) {
      message.error("TopK 必须大于 0");
      return;
    }
    if (!(maxWeight > 0 && maxWeight <= 1)) {
      message.error("单股上限必须在 (0, 1] 之间");
      return;
    }
    const payload: FactorCompositionRequest = {
      pool_id: poolId,
      library_factor_ids: selectionMode === "manual" ? selectedLibraryIds : undefined,
      selection_metric: "score",
      mutual_ic_threshold: mutualIc,
      z_clip: zClip,
      sweep_sizes: effectiveSizes,
      max_factors: effectiveMax,
      target_horizon: targetHorizon,
      start_date: range?.[0]?.format("YYYY-MM-DD"),
      end_date: range?.[1]?.format("YYYY-MM-DD"),
      top_k: topK,
      max_weight_per_stock: maxWeight,
      rebalance_freq: rebalance,
      selection_mode: selectionRule,
      selection_quantile: selectionQuantile,
      alpha_threshold: alphaThreshold,
      buffer_ratio: bufferRatio,
    };
    setSubmitting(true);
    setJobWarnings([]);
    setCompositionId(null);
    setActiveSize(null);
    finishedRef.current = null;
    try {
      const response = await api.createFactorComposition(payload);
      setSubmission(response);
      setJobId(response.job_id);
      setJobWarnings(response.warnings ?? []);
      message.success(`因子组合任务已提交：${response.job_id}`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const refreshScreen = async () => {
    if (!poolId || !compositionId) {
      message.error("请先选择已完成的因子组合");
      return;
    }
    if (!refreshSignalDate) {
      message.error("请选择信号日");
      return;
    }
    setRefreshing(true);
    try {
      const response = await api.refreshFactorCompositionScreen(compositionId, {
        pool_id: poolId,
        signal_date: refreshSignalDate.format("YYYY-MM-DD"),
        size: displaySize ?? undefined,
      });
      if (response.screen.execution_pending) {
        setScreenPreview(response);
        message.info(`信号日 ${refreshSignalDate.format("YYYY-MM-DD")} 仍待开盘确认。下一交易日行情入库后可再次校验。`);
        return;
      }
      setScreenPreview(null);
      message.success(
        `选股清单已刷新：信号日 ${response.screen.signal_date ?? "—"}，执行日 ${response.screen.execution_date ?? "—"}`,
      );
      detailApi.reload();
      screenApi.reload();
      historyApi.reload();
    } catch (err) {
      if (err instanceof ApiError && err.status === 422 && err.message.includes("之后还没有可用的交易日行情")) {
        message.info(`信号日 ${refreshSignalDate.format("YYYY-MM-DD")} 仍待开盘确认。下一交易日行情入库后可再次校验。`);
      } else {
        message.error(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setRefreshing(false);
    }
  };

  const downloadWeights = () => {
    if (!detail) return;
    const payload = {
      composition_id: detail.composition_id,
      pool_id: detail.pool_id,
      size: detail.size,
      weight_method: "equal",
      selection_mode: screenSelectionMode,
      selection_quantile: screenSummary?.selection_quantile ?? null,
      alpha_threshold: screenSummary?.alpha_threshold ?? null,
      buffer_ratio: screenSummary?.buffer_ratio ?? null,
      z_clip: detail.manifest.z_clip,
      mutual_ic_threshold: detail.manifest.mutual_ic_threshold,
      composition_metrics: detail.result.composition_metrics,
      backtest_summary: detail.result.backtest_summary,
      screen_summary: detail.result.screen,
      weights: detail.weights,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${detail.composition_id}_size_${detail.size}_weights.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    message.success("因子权重 JSON 已开始下载");
  };

  const candidateColumns: TableColumnsType<CandidateRow> = [
    {
      title: "因子 ID", dataIndex: "factor_id", width: 190,
      render: (value: string) => <Text code style={{ whiteSpace: "nowrap" }}>{value}</Text>,
    },
    {
      title: "表达式", dataIndex: "expression", ellipsis: true,
      render: (value: string) => <Text code>{value}</Text>,
    },
    { title: "主类别", dataIndex: "category", width: 120, render: v => <Tag>{v || "待分类"}</Tag> },
    { title: "选股偏好", dataIndex: "preference", width: 220, ellipsis: true },
    {
      title: "Score", dataIndex: "score", width: 86, align: "right", defaultSortOrder: "descend",
      sorter: (left, right) => asNumber(left.score) - asNumber(right.score),
      render: (value: number | null) => fmtNumber(value, 3),
    },
    {
      title: "训练 IC", width: 92, align: "right",
      render: (_, record) => fmtNumber(record.segments?.train?.ic ?? record.ic, 4),
    },
    {
      title: "验证 IC", width: 92, align: "right",
      render: (_, record) => fmtNumber(record.segments?.valid?.ic, 4),
    },
    {
      title: "测试 IC", width: 92, align: "right",
      render: (_, record) => fmtNumber(record.segments?.test?.ic, 4),
    },
    {
      title: "测试覆盖率", width: 104, align: "right",
      render: (_, record) => fmtPercent(record.segments?.test?.coverage ?? record.coverage, 1),
    },
    {
      title: "来源批次", dataIndex: "run_id", width: 160, ellipsis: true,
      render: (value: string, record) => <span title={record.run_id}>{value}</span>,
    },
  ];

  const weightColumns: TableColumnsType<CompositionFactorWeight> = [
    {
      title: "因子", dataIndex: "factor_id", width: 205,
      render: (value: string) => <Text code>{value}</Text>,
    },
    {
      title: "表达式", dataIndex: "expression",
      render: (value: string | null) => <Typography.Paragraph style={{ margin: 0, overflowWrap: "anywhere", fontFamily: "monospace" }}
        ellipsis={{ rows: 2, expandable: true, symbol: "展开" }} copyable={value ? { text: value } : false}>{value ?? "—"}</Typography.Paragraph>,
    },
    {
      title: "权重", dataIndex: "weight", width: 142, align: "right",
      sorter: (left, right) => left.weight - right.weight,
      render: (value: number) => <Flex vertical align="end" gap={3}><Text strong>{fmtPercent(value, 2)}</Text>
        <progress max={1} value={value} aria-label="因子权重" style={{ width: 90, height: 7, accentColor: "#1677ff" }} />
      </Flex>,
    },
    {
      title: "应用方向", dataIndex: "direction", width: 94,
      render: (value: number | null) => value === -1 ? "反向" : value === 1 ? "正向" : "—",
    },
    ...([
      ["train", "训练集"], ["valid", "验证集"], ["test", "测试集"],
    ] as const).map(([segment, title]) => ({
      title,
      children: ([
        ["ic", "IC", 4], ["rank_ic", "RankIC", 4], ["icir", "ICIR", 2],
        ["coverage", "覆盖率", 1], ["valid_days", "有效天数", 0],
      ] as const).map(([metric, label, digits]) => {
        const value = (row: CompositionFactorWeight) =>
          row.segments?.[segment]?.[metric] ?? (segment === "train" && metric === "ic" ? row.training_ic : null);
        return {
          title: label, width: 96, align: "right" as const,
          sorter: (left: CompositionFactorWeight, right: CompositionFactorWeight) =>
            (value(left) ?? -Infinity) - (value(right) ?? -Infinity),
          render: (_: unknown, row: CompositionFactorWeight) => metric === "coverage"
            ? fmtPercent(value(row), digits) : fmtNumber(value(row), digits),
        };
      }),
    })),
  ];

  const sizeColumns: TableColumnsType<CompositionSizeEntry> = [
    {
      title: "因子数", dataIndex: "size", width: 105, fixed: "left",
      render: (value: number) => <Tag color={value === displaySize ? "blue" : "default"}>{value} 个</Tag>,
    },
    {
      title: "组合 IC", width: 92, align: "right",
      sorter: (left, right) => asNumber(left.composition_metrics.ic) - asNumber(right.composition_metrics.ic),
      render: (_, record) => fmtNumber(record.composition_metrics.ic, 4),
    },
    {
      title: "RankIC", width: 92, align: "right",
      render: (_, record) => fmtNumber(record.composition_metrics.rank_ic, 4),
    },
    {
      title: "ICIR", width: 80, align: "right",
      render: (_, record) => fmtNumber(record.composition_metrics.icir, 2),
    },
    {
      title: "年化收益", width: 100, align: "right",
      sorter: (left, right) => asNumber(left.backtest_summary.annual_return) - asNumber(right.backtest_summary.annual_return),
      render: (_, record) => <Text type={asNumber(record.backtest_summary.annual_return) >= 0 ? "success" : "danger"}>
        {fmtPercent(record.backtest_summary.annual_return)}
      </Text>,
    },
    {
      title: "夏普", width: 82, align: "right",
      sorter: (left, right) => asNumber(left.backtest_summary.sharpe) - asNumber(right.backtest_summary.sharpe),
      render: (_, record) => fmtNumber(record.backtest_summary.sharpe, 2),
    },
    {
      title: "最大回撤", width: 100, align: "right",
      sorter: (left, right) => asNumber(left.backtest_summary.max_drawdown) - asNumber(right.backtest_summary.max_drawdown),
      render: (_, record) => <Text type="danger">{fmtPercent(record.backtest_summary.max_drawdown)}</Text>,
    },
    {
      title: "平均换手", width: 92, align: "right",
      render: (_, record) => fmtPercent(record.backtest_summary.average_turnover),
    },
    {
      title: "选中股票", width: 96, align: "right",
      render: (_, record) => record.screen.selected_count ?? "—",
    },
    ...([
      ["coverage", "覆盖率", 1], ["valid_days", "有效天数", 0],
    ] as const satisfies readonly (readonly [keyof CompositionMetrics, string, number])[]).map(([key, title, digits]) => ({
      title, width: 96, align: "right" as const,
      render: (_: unknown, row: CompositionSizeEntry) => key === "coverage"
        ? fmtPercent(row.composition_metrics[key], digits) : fmtNumber(row.composition_metrics[key], digits),
    })),
    ...([
      ["total_return", "累计收益", true], ["win_rate", "胜率", true],
      ["total_cost", "总成本", true], ["annual_cost", "年化成本", true],
      ["average_holding_count", "平均持仓数", false],
    ] as const).map(([key, title, percentage]) => ({
      title, width: 100, align: "right" as const,
      render: (_: unknown, row: CompositionSizeEntry) => percentage
        ? fmtPercent(row.backtest_summary[key]) : fmtNumber(row.backtest_summary[key], 2),
    })),
    {
      title: "操作", width: 96,
      render: (_, record) => record.size === displaySize ? <Text type="secondary">当前查看</Text>
        : <Button type="link" size="small" onClick={(event) => {
          event.stopPropagation();
          setActiveSize(record.size);
        }}>查看明细</Button>,
    },
  ];

  const screenColumns: TableColumnsType<CompositionScreenRow> = [
    {
      title: "排名", dataIndex: "rank", width: 68, align: "right",
      sorter: (left, right) => left.rank - right.rank,
    },
    {
      title: "代码", dataIndex: "code", width: 96,
      render: (value: string) => <Text code>{value}</Text>,
    },
    {
      title: "名称", dataIndex: "name", width: 120, ellipsis: true,
      render: (value: string | null | undefined) => value || "—",
    },
    {
      title: "综合分", dataIndex: "composite_score", width: 96, align: "right",
      sorter: (left, right) => left.composite_score - right.composite_score,
      render: (value: number) => <Text strong>{fmtNumber(value, 4)}</Text>,
    },
    {
      title: "状态", dataIndex: "status", width: 116,
      render: (value: string) => {
        const meta = SCREEN_STATUS[value] ?? { label: value, color: "default" };
        return <Tag color={meta.color}>{meta.label}</Tag>;
      },
    },
    {
      title: "目标权重", dataIndex: "target_weight", width: 92, align: "right",
      render: (value: number) => fmtPercent(value, 2),
    },
    {
      title: "次日开盘", dataIndex: "next_open", width: 96, align: "right",
      render: (value: number | null) => fmtNumber(value, 2),
    },
    {
      title: "阻塞原因", dataIndex: "blocked_reason", width: 170,
      render: (value: string | null) => value ? BLOCKED_LABELS[value] ?? value : "—",
    },
    {
      title: "最大贡献", width: 180, ellipsis: true,
      render: (_, record) => {
        const top = [...record.contributions].sort(
          (left, right) => Math.abs(right.contribution) - Math.abs(left.contribution),
        )[0];
        return top
          ? <span title={`${top.factor_id} · z=${top.zscore.toFixed(3)} · 贡献=${top.contribution.toFixed(4)}`}>
              <Text code>{top.factor_id}</Text> · {fmtNumber(top.contribution, 4)}
            </span>
          : "—";
      },
    },
  ];

  const visibleScreenRows = useMemo(
    () => (screen?.rows ?? []).filter((row) => (onlySelected ? row.selected : true)),
    [screen, onlySelected],
  );

  const rowSelection: TableProps<CandidateRow>["rowSelection"] = selectionMode === "manual"
    ? {
        selectedRowKeys: selectedLibraryIds,
        onChange: (keys) => setSelectedFactorIds(keys.map(Number)),
        preserveSelectedRowKeys: true,
      }
    : undefined;

  const selectedPool = pools.find((pool) => pool.pool_id === poolId);
  const showResultPanel = active || failed || finished || Boolean(compositionId) || Boolean(submission);
  const detailLoading = detailApi.loading && !detail;
  const weightMethodTag = methodLabel(detail?.manifest.weight_method ?? "equal");

  return (
    <Space direction="vertical" size={16} className="page-stack">
      <Card className="filter-card">
        <Flex justify="space-between" gap={16} wrap align="center">
          <Space wrap>
            <Text strong><ExperimentOutlined /> 股票池</Text>
            <Select
              value={poolId}
              onChange={setPoolId}
              loading={poolsApi.loading}
              showSearch optionFilterProp="label"
              placeholder={poolsApi.error ? "股票池加载失败" : "选择股票池"}
              style={{ minWidth: 230 }}
              options={pools.map((pool) => ({
                value: pool.pool_id,
                label: `${pool.name} · ${pool.n_stocks} 只`,
              }))}
            />
            {resultsOnly && resultRunIds.length > 0 && <Space wrap>
              <Text strong>因子生成批次</Text>
              {resultRunIds.map((id) => <Tag key={id}>{id}</Tag>)}
              <Button type="link" onClick={() => setResultRunIds([])}>查看全部批次</Button>
            </Space>}
            {resultsOnly ? <Select value={compositionId ?? undefined} onChange={loadComposition}
              loading={historyApi.loading} disabled={!poolId} options={historyOptions}
              placeholder="选择历史组合" style={{ minWidth: 330 }} /> : <>
              <Tag color="blue">正式因子库 · {candidateRows.length} 个因子</Tag>
            </>}
          </Space>
          {!resultsOnly && <Space wrap>
            <Text strong>权重方法</Text>
            <Tag color="blue">等权 1/N</Tag>
            <Button
              type="primary" icon={<PlayCircleOutlined />}
              loading={submitting} disabled={active || pools.length === 0 || sizes.length === 0}
              onClick={submit}
            >
              提交组合
            </Button>
          </Space>}
        </Flex>

        {!resultsOnly && <>
        {poolsApi.error && (
          <Alert
            type="error" showIcon className="note-action"
            message="股票池加载失败" description={poolsApi.error}
            action={<Button size="small" onClick={poolsApi.reload}>重试</Button>}
          />
        )}
        {!poolsApi.loading && pools.length === 0 && (
          <Alert
            type="warning" showIcon className="note-action"
            message="还没有股票池"
            description="因子组合需要绑定真实股票池；请先创建股票池并完成因子生成与测试确认。"
            action={<Button size="small" type="primary" onClick={() => navigate("pools")}>去创建股票池</Button>}
          />
        )}
        {poolId && !detailsApi.loading && !detailsApi.error && !candidateRows.length && (
          <Alert type="info" showIcon className="note-action" message="该股票池暂无已入库因子"
            action={<Button size="small" onClick={() => navigate("factor_library")}>打开因子库</Button>} />
        )}

        <Divider style={{ margin: "12px 0" }} />

        <Flex gap={16} wrap align="center">
          <Space wrap>
            <Text strong>选因子</Text>
            <Segmented
              size="small" value={selectionMode}
              onChange={(value) => {
                const mode = value as SelectionMode;
                setSelectionMode(mode);
                if (mode === "auto") setSelectedFactorIds([]);
              }}
              options={[
                { value: "auto", label: "自动 TopN" },
                { value: "manual", label: "手动勾选" },
              ]}
            />
            <Text strong>最多因子</Text>
            <InputNumber
              min={1} max={200} value={effectiveMax}
              disabled={selectionMode === "manual"}
              onChange={(value) => setMaxFactors(value ?? 20)}
              style={{ width: 84 }}
            />
            <Text strong>mutual IC</Text>
            <InputNumber
              min={0} max={1} step={0.05} value={mutualIc}
              onChange={(value) => setMutualIc(value ?? 0.8)}
              style={{ width: 84 }}
            />
            <Text strong>z-clip</Text>
            <InputNumber
              min={0.5} max={10} step={0.5} value={zClip} placeholder="不截断"
              onChange={(value) => setZClip(value ?? null)}
              style={{ width: 84 }}
            />
          </Space>
          <Space wrap>
            <Text strong><ToolOutlined /> 组合规模</Text>
            <Checkbox.Group
              options={[5, 10, 20, 30, 50].map((size) => ({ label: `Top ${size}`, value: size }))}
              value={sizes}
              onChange={(values) => setSizes(values as number[])}
            />
            <Text type="secondary">实际提交 {effectiveSizes.length ? effectiveSizes.join(" / ") : "—"}</Text>
          </Space>
          <Space wrap>
            <Button icon={<HistoryOutlined />} onClick={() => navigate("composition_results", undefined, poolId ? JSON.stringify([poolId, null]) : undefined)}>查看组合结果</Button>

          </Space>
        </Flex>

        <Collapse
          ghost size="small" className="note-action"
          items={[{
            key: "advanced",
            label: <Text type="secondary">高级：回测区间、选股方式、TopK、单股上限与再平衡</Text>,
            children: (
              <Space direction="vertical" size={10} className="full-width">
                <Row gutter={12} align="bottom">
                  <Col span={7}>
                    <Text type="secondary">回测区间（留空跟随股票池窗口）</Text>
                    <DatePicker.RangePicker
                      className="full-width" value={range}
                      onChange={(values) => {
                        if (values?.[0] && values[1]) setRange([values[0], values[1]]);
                        else setRange(null);
                      }}
                    />
                  </Col>
                  <Col span={3}>
                    <Text type="secondary">TopK 选股</Text>
                    <InputNumber
                      className="full-width" min={1} max={1000} value={topK}
                      disabled={selectionRule === "quantile" || selectionRule === "threshold"}
                      onChange={(value) => setTopK(value ?? 50)}
                    />
                  </Col>
                  <Col span={3}>
                    <Text type="secondary">单股上限</Text>
                    <InputNumber
                      className="full-width" min={0.001} max={1} step={0.01} value={maxWeight}
                      onChange={(value) => setMaxWeight(value ?? 0.03)}
                    />
                  </Col>
                  <Col span={3}>
                    <Text type="secondary">再平衡</Text>
                    <Select
                      className="full-width" value={rebalance}
                      onChange={(value) => setRebalance(value as RebalanceFreq)}
                      options={[
                        { value: "1D", label: "每日" },
                        { value: "1W", label: "每周" },
                        { value: "2W", label: "双周" },
                        { value: "1M", label: "每月" },
                      ]}
                    />
                  </Col>
                  <Col span={3}>
                    <Text type="secondary">目标持有期</Text>
                    <InputNumber
                      className="full-width" min={1} max={250} value={targetHorizon}
                      onChange={(value) => setTargetHorizon(value ?? 20)}
                    />
                  </Col>
                  <Col span={5}>
                    {cashDrag && (
                      <Alert
                        type="warning" showIcon
                        message={`TopK × 单股上限 = ${fmtPercent(plannedExposure, 0)}，组合会保留现金`}
                      />
                    )}
                  </Col>
                </Row>
                <Row gutter={12} align="bottom">
                  <Col span={5}>
                    <Text type="secondary">选股方式</Text>
                    <Select
                      className="full-width" value={selectionRule}
                      onChange={(value) => setSelectionRule(value as StockSelectionRule)}
                      options={(Object.keys(STOCK_SELECTION_LABELS) as StockSelectionRule[]).map((value) => ({
                        value,
                        label: STOCK_SELECTION_LABELS[value],
                      }))}
                    />
                  </Col>
                  {selectionRule === "quantile" && (
                    <Col span={4}>
                      <Text type="secondary">分位比例（0–1）</Text>
                      <InputNumber
                        className="full-width" min={0.01} max={1} step={0.01}
                        value={selectionQuantile}
                        onChange={(value) => setSelectionQuantile(value ?? 0.1)}
                      />
                    </Col>
                  )}
                  {selectionRule === "threshold" && (
                    <Col span={4}>
                      <Text type="secondary">综合分阈值</Text>
                      <InputNumber
                        className="full-width" step={0.1}
                        value={alphaThreshold}
                        onChange={(value) => setAlphaThreshold(value ?? 0.5)}
                      />
                    </Col>
                  )}
                  {selectionRule === "buffer" && (
                    <Col span={4}>
                      <Text type="secondary">缓冲带比例</Text>
                      <InputNumber
                        className="full-width" min={0} max={5} step={0.1}
                        value={bufferRatio}
                        onChange={(value) => setBufferRatio(value ?? 0.2)}
                      />
                    </Col>
                  )}
                  <Col flex="auto">
                    <Text type="secondary">
                      行业中性按行业分配 TopK 名额；缓冲带保留排名在 TopK×(1+比例) 内的已持有股票；
                      分位数/阈值按比例或综合分阈值动态选股，TopK 不作为持仓数上限。
                    </Text>
                  </Col>
                </Row>
                <Text type="secondary">
                  z-clip 将每日截面 z-score 截断到 ±{zClip ?? "∞"}；留空表示不截断。等权组合不做权重优化，
                  综合分 = 各因子方向调整后每日截面 z-score 的等权平均。
                </Text>
              </Space>
            ),
          }]}
        />

        {jobWarnings.length > 0 && (
          <Alert
            type="warning" showIcon className="note-action"
            message="提交提示"
            description={<ul style={{ margin: 0, paddingLeft: 18 }}>
              {jobWarnings.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>}
          />
        )}
        </>}
      </Card>

      {!resultsOnly && <Card
        title={<Space><ToolOutlined />正式库因子<Tag>{candidateRows.length}</Tag>
          {selectionMode === "manual" && <Tag color="blue">已选 {selectedLibraryIds.length}</Tag>}
        </Space>}
        className="data-card"
        extra={<Space wrap>
          <Text type="secondary">
            {selectionMode === "auto"
              ? `按 Score 排序，缺少 Score 的因子排在后面并按训练 IC 绝对值排序，再做 mutual IC 去重与容量控制，最多保留 ${maxFactors} 个`
              : "手动勾选会作为组合上限；仍会做 mutual IC 去重"}
          </Text>
          {selectionMode === "manual" && <>
            <Button
              size="small" disabled={candidateRows.length === 0}
              onClick={() => setSelectedFactorIds(candidateRows.slice(0, maxFactors).map((row) => row.library_factor_id))}
            >
              选择前 {Math.min(maxFactors, candidateRows.length)} 个
            </Button>
            <Button size="small" disabled={selectedLibraryIds.length === 0} onClick={() => setSelectedFactorIds([])}>
              清空
            </Button>
          </>}
          <Button
            size="small" icon={<ReloadOutlined />} loading={detailsApi.loading}
            disabled={!poolId} onClick={detailsApi.reload}
          >
            刷新
          </Button>
        </Space>}
      >
        {detailsApi.error ? (
          <Alert
            type="error" showIcon message="正式因子库加载失败" description={detailsApi.error}
            action={<Button size="small" onClick={detailsApi.reload}>重试</Button>}
          />
        ) : !poolId ? (
          <Empty description="请选择股票池" />
        ) : (
          <Table
            rowKey="library_factor_id"
            size="small"
            loading={detailsApi.loading}
            columns={candidateColumns}
            dataSource={candidateRows}
            rowSelection={rowSelection}
            pagination={{ pageSize: 10, showSizeChanger: false }}
            scroll={{ x: 1050 }}
            locale={{ emptyText: <Empty description="该股票池暂无已入库因子" /> }}
          />
        )}
      </Card>}

      {resultsOnly && !showResultPanel && <Card><Empty description="请选择股票池和历史组合" /></Card>}
      {showResultPanel && (
        <Card
          title={<Space>
            <Text>组合结果</Text>
            {compositionId && <Text code>{compositionId}</Text>}
            {displaySize && <Tag color="blue">Top {displaySize}</Tag>}
            {detail && <Tag>{weightMethodTag}</Tag>}
            {detail && (
              <Tag color="purple">
                选股 {screenSelectionLabel}{selectionParamLabel ? ` · ${selectionParamLabel}` : ""}
              </Tag>
            )}
          </Space>}
          className="data-card"
          extra={<Space wrap>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => { detailApi.reload(); screenApi.reload(); historyApi.reload(); }}>
              刷新结果
            </Button>
            <Button size="small" icon={<CloudDownloadOutlined />} onClick={downloadWeights} disabled={!detail}>
              下载权重 JSON
            </Button>
          </Space>}
        >
          {active && (
            <>
              <Flex justify="space-between" gap={12} wrap className="note-action">
                <Text strong><LoadingOutlined spin /> {stageLabel}</Text>
                <Text type="secondary">{job?.message ?? "任务已提交，等待后台子进程启动…"}</Text>
              </Flex>
              <Progress percent={percent} status="active" />
              <Row gutter={16}>
                <Col span={6}><Statistic title="候选因子" value={candidateCount || submission?.candidate_total || 0} /></Col>
                <Col span={6}><Statistic title="已选中" value={acceptedCount} /></Col>
                <Col span={6}><Statistic title="当前规模" value={currentSize || "—"} /></Col>
                <Col span={6}><Statistic title="已完成规模" value={`${completedSizes}${requestedSizes ? ` / ${requestedSizes}` : ""}`} /></Col>
              </Row>
              <Text type="secondary">
                任务在后台子进程运行，离开本页不会中断；本页每 1.5 秒轮询任务状态。
              </Text>
            </>
          )}

          {failed && (
            <Alert
              type="error" showIcon className="note-action"
              message="因子组合任务失败"
              description={<Space direction="vertical" size={4}>
                <Text>{jobError ?? job?.message ?? "后台任务失败"}</Text>
                {jobId && <Text type="secondary">任务 ID：<Text code copyable>{jobId}</Text></Text>}
                <Text type="secondary">完整堆栈见后台任务目录下的 runner.log 与 status.json。</Text>
              </Space>}
            />
          )}

          {finished && !detail && !failed && !detailApi.error && (
            <Flex justify="center" className="note-action">
              <Spin tip="读取组合结果…"><div style={{ width: 240 }} /></Spin>
            </Flex>
          )}

          {!active && !failed && detailApi.error && (
            <Alert
              type="error" showIcon className="note-action"
              message="组合结果读取失败" description={detailApi.error}
              action={<Button size="small" onClick={detailApi.reload}>重试</Button>}
            />
          )}

          {!active && !failed && !detailApi.error && !detail && !finished && (
            <Empty description="还没有可展示的组合结果；提交任务或载入历史组合" />
          )}

          {detail && (
            <Spin spinning={detailApi.loading || screenApi.loading}>
              <Divider />
              <Row gutter={12}>
                <Col span={6}><Card className="metric-card metric-green"><Statistic title="组合 IC" value={fmtNumber(detail.result.composition_metrics.ic, 4)} /></Card></Col>
                <Col span={6}><Card className="metric-card metric-blue"><Statistic title="组合 RankIC" value={fmtNumber(detail.result.composition_metrics.rank_ic, 4)} /></Card></Col>
                <Col span={6}><Card className="metric-card metric-violet"><Statistic title="组合 ICIR" value={fmtNumber(detail.result.composition_metrics.icir, 2)} /></Card></Col>
                <Col span={6}><Card className="metric-card metric-cyan"><Statistic title="参与因子数" value={detail.weights.length} suffix="个" /></Card></Col>
              </Row>
              <ExecutionLimitNotice summary={detail.result.backtest_summary} />
              <Row gutter={12} className="note-action">
                <Col span={6}><Card className="metric-card metric-green"><Statistic title="年化收益" value={fmtPercent(detail.result.backtest_summary.annual_return)} /></Card></Col>
                <Col span={6}><Card className="metric-card metric-blue"><Statistic title="夏普" value={fmtNumber(detail.result.backtest_summary.sharpe, 2)} /></Card></Col>
                <Col span={6}><Card className="metric-card metric-red"><Statistic title="最大回撤" value={fmtPercent(detail.result.backtest_summary.max_drawdown)} /></Card></Col>
                <Col span={6}><Card className="metric-card metric-orange"><Statistic title="平均换手" value={fmtPercent(detail.result.backtest_summary.average_turnover)} /></Card></Col>
              </Row>

              <Descriptions
                size="small" column={3} className="note-action"
                items={[
                  { key: "pool", label: "股票池", children: selectedPool ? `${selectedPool.name} · ${selectedPool.n_stocks} 只` : detail.pool_id },
                  { key: "method", label: "权重方法", children: methodLabel(detail.manifest.weight_method) },
                  { key: "created", label: "创建时间", children: fmtDateTime(detail.manifest.created_at) },
                  { key: "candidate", label: "候选因子", children: `${detail.manifest.candidate_count} 个` },
                  { key: "selected", label: "入选因子", children: `${detail.manifest.selected_count} 个` },
                  { key: "rejected", label: "去重/容量剔除", children: `${detail.manifest.rejected_count} 个` },
                  { key: "mutual", label: "mutual IC 阈值", children: fmtNumber(detail.manifest.mutual_ic_threshold, 2) },
                  { key: "clip", label: "z-clip", children: detail.manifest.z_clip ?? "不截断" },
                  { key: "runs", label: "来源批次", children: detail.manifest.source_factor_run_ids.join("、") || "—" },
                ]}
              />

              <Divider orientation="left" plain>因子权重</Divider>
              <Table
                rowKey="factor_id" size="small"
                columns={weightColumns} dataSource={detail.weights}
                pagination={{ pageSize: 10, hideOnSinglePage: true }} scroll={{ x: 2450 }}
                locale={{ emptyText: <Empty description="没有因子权重记录" /> }}
              />
              <Divider orientation="left" plain>多规模对比</Divider>
              <Table
                rowKey="size" size="small" className="clickable-rows"
                columns={sizeColumns} dataSource={detail.manifest.sizes}
                pagination={false} scroll={{ x: 1950 }}
                rowClassName={(record) => record.size === displaySize ? "highlight-row" : ""}
                onRow={(record) => ({ onClick: () => setActiveSize(record.size) })}
                locale={{ emptyText: <Empty description="没有规模结果" /> }}
              />
              <Text type="secondary">切换因子数后，权重、回测指标和选股清单会同步更新。</Text>

              <Card size="small" title="选股依据" style={{ marginTop: 20 }}>
                <Space direction="vertical" size={16} className="full-width">
                  <div>
                    <Typography.Paragraph strong style={{ marginBottom: 6 }}>股票池呈现的市场状态</Typography.Paragraph>
                    {screen?.market_state?.available ? <>
                      <Tag color="blue">{screen.market_state.state}</Tag>
                      <Typography.Paragraph style={{ margin: "8px 0", lineHeight: 1.9 }}>
                        截至信号日 {screen.market_state.signal_date}，{screeningPool?.name ?? poolId} 的等权日收益累计近 20 日为
                        <Text strong> {fmtPercent(screen.market_state.return_20d)}</Text>，
                        近 20 日上涨股票占有效样本 <Text strong>{fmtPercent(screen.market_state.rising_ratio)}</Text>，
                        20 日收益波动与 60 日波动的比值为 <Text strong>{fmtNumber(screen.market_state.volatility_ratio, 2)}</Text>。
                        以上用于描述当前股票池的方向、上涨广度和波动环境。
                      </Typography.Paragraph>
                      <Text type="secondary">规则口径：20 日收益超过 5% 为上行，低于 -5% 为下行，其余为震荡；波动比高于 1.3 为放大，低于 0.7 为收敛。统计只使用信号日及之前的数据。</Text>
                    </> : <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
                      {screen?.market_state?.reason ?? "该历史清单尚无市场状态分析。点击刷新选股清单，按所选信号日重新分析。"}
                    </Typography.Paragraph>}
                  </div>
                  <div>
                    <Typography.Paragraph strong style={{ marginBottom: 6 }}>当前市场状态下的因子适用性</Typography.Paragraph>
                    <Table<CompositionFactorWeight> size="small" pagination={false}
                      rowKey={row => row.library_factor_id ?? row.factor_id}
                      dataSource={detail.weights} scroll={{ x: 650 }} columns={[
                        { title: "因子", render: (_, row) => row.name || row.source_factor_id || row.factor_id },
                        { title: "类别", dataIndex: "category", render: value => value || "未记录" },
                        { title: "选股偏好", dataIndex: "preference", render: value => value || "未记录" },
                        { title: "组合权重", dataIndex: "weight", render: value => fmtPercent(value) },
                        { title: "来源批次", dataIndex: "source_run_id", ellipsis: true },
                      ]}/>
                    <Typography.Paragraph style={{ marginTop: 12 }}>
                      <Text strong>理论假设　</Text>{marketHypothesis(screen?.market_state, detail.weights)}
                    </Typography.Paragraph>
                    <Typography.Paragraph style={{ margin: "0 0 8px", lineHeight: 1.9 }}>
                      对当前 {detail.weights.length} 个因子，使用已保存的方向和标准化信号，检查历史相同方向、相同波动状态下的次日收益排序关联。
                      每日有效股票至少 20 只，最近最多取 120 个同类状态日；满 20 个有效样本日后才给出方向支持判断。
                      此处为次日 RankIC 诊断，与上方生成批次的目标周期指标分别解读。
                    </Typography.Paragraph>
                    {screen?.market_state?.available && <Table size="small" rowKey="factor_id" pagination={false}
                      dataSource={screen.market_state.factors ?? []} scroll={{ x: 630 }} columns={[
                        { title: "因子", dataIndex: "factor_id" },
                        { title: "同类状态样本日", dataIndex: "days", align: "right" },
                        { title: "次日 RankIC", dataIndex: "rank_ic", align: "right", render: (value) => fmtNumber(value, 4) },
                        { title: "正 RankIC 占比", dataIndex: "positive_ratio", align: "right", render: (value) => fmtPercent(value) },
                        { title: "状态适用性", dataIndex: "assessment", render: (value: string) => <Tag color={value === "方向得到支持" ? "green" : value === "样本不足" ? "default" : "orange"}>{value}</Tag> },
                      ]} />}
                    <Typography.Paragraph type="secondary" style={{ margin: "8px 0 0" }}>
                      诊断样本来自本次研究面板，起点 {screen?.market_state?.sample_start ?? "—"}。
                      方向得到支持表示样本内平均 RankIC 为正，仍需结合样本量、成本和独立样本外检验评估可交易性。
                    </Typography.Paragraph>
                  </div>
                  <div>
                    <Typography.Paragraph strong style={{ marginBottom: 6 }}>TopK 股票的产生过程</Typography.Paragraph>
                    <Typography.Paragraph style={{ margin: 0, lineHeight: 1.9 }}>
                      在信号日收盘后，对池内具有有效信号的股票计算组合分，按分数从高到低排序，同分时按股票代码排序。
                      目标选取<Text strong> Top {screen?.top_k ?? topK}</Text>，
                      当前{screenSummary?.execution_pending ? "候选" : "选中"} <Text strong>{screenSummary?.selected_count ?? "—"} 只</Text>。
                      {screenSummary?.execution_pending
                        ? "下一交易日行情尚未入库，当前按排名展示候选，待开盘行情入库后校验停牌、开盘价及涨停状态，再按排名递补。"
                        : "系统按下一交易日行情校验停牌、开盘价和涨停状态，跳过不可买股票，沿排名递补至 TopK 或可买股票耗尽。"}
                      单股计划权重为 <Text strong>{fmtPercent(screenSummary?.planned_weight_per_stock, 2)}</Text>，取实际入选数量等权值与单股权重上限的较小值。
                      展开下方股票行可查看各因子的分数和加权贡献。
                    </Typography.Paragraph>
                  </div>
                </Space>
              </Card>

              <Divider orientation="left" plain>最新一期选股清单</Divider>
              <Flex justify="space-between" gap={12} wrap align="center">
                <Space wrap>
                  <Tag color="blue">信号日 {screenSummary?.signal_date ?? "—"}</Tag>
                  <Tag color={screenSummary?.execution_pending ? "orange" : "green"}>
                    {screenSummary?.execution_pending ? "待下一交易日开盘" : `执行日 ${screenSummary?.execution_date ?? "—"}`}
                  </Tag>
                  <Tag color="purple">选股 {screenSelectionLabel}</Tag>
                  {screenSelectionMode === "quantile" && screenSummary?.selection_quantile != null && (
                    <Tag>分位 {fmtPercent(screenSummary.selection_quantile, 1)}</Tag>
                  )}
                  {screenSelectionMode === "threshold" && screenSummary?.alpha_threshold != null && (
                    <Tag>阈值 {fmtNumber(screenSummary.alpha_threshold, 2)}</Tag>
                  )}
                  {screenSelectionMode === "buffer" && screenSummary?.buffer_ratio != null && (
                    <Tag>缓冲带 {fmtPercent(screenSummary.buffer_ratio, 0)}</Tag>
                  )}
                  <Tag>
                    {screenSummary?.execution_pending ? "候选" : "选中"} {screenSummary?.selected_count ?? "—"}
                    {screenFixedCount ? ` / TopK ${screen?.top_k ?? topK}` : ""}
                  </Tag>
                  <Tag color={screenSummary?.execution_pending ? "orange" : "green"}>
                    {screenSummary?.execution_pending ? "可买数量待确认" : `次日可买 ${screenSummary?.buyable_count ?? "—"}`}
                  </Tag>
                  <Tag>池内有效排名 {screenSummary?.total_ranked ?? "—"}</Tag>
                  <Tag color="cyan">单股计划权重 {fmtPercent(screenSummary?.planned_weight_per_stock, 2)}</Tag>
                  {screen?.refreshed_at && <Tag color="purple">已刷新 {fmtDateTime(screen.refreshed_at)}</Tag>}
                </Space>
                <Space wrap>
                  <Text type="secondary">信号日</Text>
                  <DatePicker
                    size="small"
                    value={refreshSignalDate}
                    allowClear={false}
                    disabledDate={(current) => Boolean(current && current > dayjs().endOf("day"))}
                    onChange={setRefreshSignalDate}
                  />
                  <Button
                    size="small"
                    icon={<ReloadOutlined />}
                    loading={refreshing}
                    disabled={!refreshSignalDate}
                    onClick={refreshScreen}
                    title="用最新数据重新加载面板，按所选信号日 T 的收盘信号与 T+1 行情复算可买状态（不重跑组合回测）"
                  >
                    {refreshSignalDate?.format("YYYY-MM-DD") !== screenSummary?.signal_date ? "查看所选信号日" : screenSummary?.execution_pending ? "刷新开盘校验" : "刷新选股清单"}
                  </Button>
                  <Switch size="small" checked={onlySelected} onChange={setOnlySelected} />
                  <Text type="secondary">{screenSummary?.execution_pending ? "只看候选" : "只看选中"}</Text>
                  <Text type="secondary">返回 {screen?.returned_rows ?? 0} / {screen?.total_returned_rows ?? 0} 行</Text>
                </Space>
              </Flex>
              {screenSummary?.execution_pending && (
                <Alert type="info" showIcon className="note-action"
                  message="当前展示收盘信号生成的候选名单"
                  description="下一交易日开盘行情入库后，保持当前信号日并点击「刷新开盘校验」。系统会校验可买状态，并按排名递补。"
                />
              )}
              {screenApi.error && !preview ? (
                <Alert
                  type="warning" showIcon className="note-action"
                  message="最新选股清单读取失败" description={screenApi.error}
                  action={<Button size="small" onClick={screenApi.reload}>重试</Button>}
                />
              ) : screen ? (
                <Table
                  rowKey="rank" size="small" className="note-action"
                  columns={screenColumns} dataSource={visibleScreenRows}
                  pagination={{ pageSize: 20, showSizeChanger: false }}
                  scroll={{ x: 1100 }}
                  expandable={{
                    expandedRowRender: (record) => (
                      <Table
                        rowKey="factor_id" size="small" pagination={false}
                        dataSource={record.contributions}
                        columns={[
                          { title: "因子", dataIndex: "factor_id", render: (value: string) => <Text code>{value}</Text> },
                          { title: "z-score", dataIndex: "zscore", align: "right", render: (value: number) => fmtNumber(value, 3) },
                          { title: "权重", dataIndex: "weight", align: "right", render: (value: number) => fmtPercent(value, 2) },
                          { title: "贡献", dataIndex: "contribution", align: "right", render: (value: number) => fmtNumber(value, 4) },
                        ]}
                      />
                    ),
                  }}
                  locale={{ emptyText: <Empty description={onlySelected ? (screenSummary?.execution_pending ? "没有候选股票" : "没有选中的股票") : "没有选股记录"} /> }}
                />
              ) : (
                <Flex justify="center" className="note-action">
                  <Spin tip="读取最新选股清单…"><div style={{ width: 240 }} /></Spin>
                </Flex>
              )}
              <Text type="secondary">
                选股口径：信号日收盘计算组合分，下一交易日开盘买入；停牌、开盘价缺失或涨停的股票会被跳过，
                并继续按排名补足 TopK。
              </Text>
            </Spin>
          )}
        </Card>
      )}
    </Space>
  );
}
