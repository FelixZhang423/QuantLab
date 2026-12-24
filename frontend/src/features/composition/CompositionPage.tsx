import { marketHypothesis } from "./marketHypothesis";
import { ExecutionLimitNotice } from "../results/ExecutionLimitNotice";
import type { LibrarySelection } from "../factor-library/selection";
import { fetchOfficialFactors, type Factor } from "../factor-library/api";
import { riskApi, riskGroups, type RiskGroup } from "../stock-risk/api";
import { FactorRecommendations, PoolMarketResearch } from "./CompositionResearch";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Alert, Button, Card, Col, Collapse, DatePicker, Descriptions, Divider, Empty, Flex,
  InputNumber, message, Progress, Row, Select, Space, Spin, Statistic, Switch, Table,
  Tag, Typography,
} from "antd";
import type { TableColumnsType, TableProps } from "antd";
import {
  ApartmentOutlined, AppstoreOutlined, CalendarOutlined, CheckCircleFilled, CloudDownloadOutlined,
  ExperimentOutlined, FilterOutlined, HistoryOutlined, LineChartOutlined, LoadingOutlined,
  LockOutlined, PlayCircleOutlined, ReloadOutlined, SafetyOutlined, TeamOutlined, ThunderboltOutlined, ToolOutlined,
} from "@ant-design/icons";
import dayjs, { type Dayjs } from "dayjs";
import type { CompositionScreenRefreshResponse, CompositionTradeIndicator, CompositionTradeRule, PoolMarketEvidence } from "./api";
import { ApiError } from "../../shared/api/base";
import type { PageNav } from "../../app/navigation";
import {
  api, useApiData, useJobPolling,
  type CompositionFactorWeight, type CompositionScreenRow,
  type CompositionSummary,
  type FactorCompositionRequest, type FactorCompositionResponse,
} from "../../api/client";
import "./composition-config.css";

const { Text } = Typography;

type CandidateRow = Factor & { library_factor_id: number };
type SelectionMode = "auto" | "manual" | "ai";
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
  rule_exit: { label: "规则退出", color: "red" },
  rule_filtered: { label: "规则过滤", color: "default" },
  hold_candidate: { label: "保留持仓", color: "blue" },
  buyable: { label: "次日可买", color: "green" },
  pending_next_open: { label: "待开盘确认", color: "blue" },
  blocked: { label: "次日不可买", color: "orange" },
  not_selected: { label: "未选中", color: "default" },
};

const BLOCKED_LABELS: Record<string, string> = {
  rule_sell: "规则给出卖出信号",
  rule_missing: "无可用买入信号",
  rule_neutral: "规则无买卖指令",
  next_open_missing_row: "下一交易日无行情",
  next_open_suspended: "下一交易日停牌",
  next_open_missing: "下一交易日无有效开盘价",
  next_open_limit_up: "成交日开盘达到涨停价",
};

const TRADE_INDICATORS = ["LC", "XK", "YOUYOU1", "D4"] as const;
const TRADE_RULE_LABELS: Record<CompositionTradeRule, string> = {
  LC: "量潮 LC", XK: "四色谱 XK", YOUYOU1: "悠悠曲线 YOUYOU1", D4: "随量逐流 D4", VOTE: "四套规则投票",
};
const TRADE_FIELDS: Record<CompositionTradeIndicator, string> = {
  LC: "COLOR", XK: "XC_COLOR", YOUYOU1: "YY", D4: "DHT,DIRECT",
};
const RULE_SIGNAL_LABELS = { buy: "买入", sell: "卖出", neutral: "无指令", missing: "缺失" };
const RISK_PROFILES = [
  { key: "all", label: "全部股票", Icon: AppstoreOutlined },
  { key: "low", label: "稳健型", Icon: SafetyOutlined },
  { key: "medium", label: "平衡型", Icon: LineChartOutlined },
  { key: "high", label: "进取型", Icon: ThunderboltOutlined },
] as const;

function ConfigHeading({ number, icon, children }: { number: string; icon: ReactNode; children: ReactNode }) {
  return <h3 className="composition-config-heading">
    <span className="composition-config-number" aria-hidden="true">{number}</span>
    <span className="composition-config-icon" aria-hidden="true">{icon}</span>
    {children}
  </h3>;
}

function ConfigReadout({ children }: { children: ReactNode }) {
  return <div className="composition-config-readout"><span>{children}</span><LockOutlined aria-hidden="true" /></div>;
}

export function CompositionPage({ navigate, initialResult, initialSelection, resultsOnly = false }: { navigate: PageNav; initialSelection?: LibrarySelection; initialResult?: [string, string | null, string[]?]; resultsOnly?: boolean }) {

  const [poolId, setPoolId] = useState<string | undefined>(initialSelection?.poolId ?? initialResult?.[0]);
  const [resultRunIds, setResultRunIds] = useState(initialResult?.[2] ?? []);
  const [selectionMode, setSelectionMode] = useState<SelectionMode>(initialSelection ? "manual" : "auto");
  const [maxFactors, setMaxFactors] = useState(20);
  const [mutualIc, setMutualIc] = useState(0.8);
  const [zClip, setZClip] = useState<number | null>(3);
  const [selectedFactorIds, setSelectedFactorIds] = useState<number[]>(initialSelection?.libraryFactorIds ?? []);
  const [riskGroup, setRiskGroup] = useState<RiskGroup | "all">("all");
  const [marketEvidence, setMarketEvidence] = useState<PoolMarketEvidence | null>(null);
  const [adopted, setAdopted] = useState<{ key: string; ids: number[] } | null>(null);
  const [topK, setTopK] = useState(50);
  const [maxWeight, setMaxWeight] = useState(0.03);
  const [rebalance, setRebalance] = useState<RebalanceFreq>("1D");
  const [targetHorizon, setTargetHorizon] = useState(20);
  const [range, setRange] = useState<[Dayjs, Dayjs] | null>(null);
  const [selectionRule, setSelectionRule] = useState<StockSelectionRule>("top_n");
  const [selectionQuantile, setSelectionQuantile] = useState(0.1);
  const [alphaThreshold, setAlphaThreshold] = useState(0.5);
  const [bufferRatio, setBufferRatio] = useState(0.2);
  const [tradeRule, setTradeRule] = useState<CompositionTradeRule | "off">("off");
  const [tradeRuleFiles, setTradeRuleFiles] = useState<Partial<Record<CompositionTradeIndicator, File>>>({});
  const requiredTradeFiles = tradeRule === "off" ? [] : tradeRule === "VOTE" ? TRADE_INDICATORS : [tradeRule];

  const [jobId, setJobId] = useState<string | null>(null);
  const [submission, setSubmission] = useState<FactorCompositionResponse | null>(null);
  const [jobWarnings, setJobWarnings] = useState<string[]>([]);
  const [compositionId, setCompositionId] = useState<string | null>(initialResult?.[1] ?? null);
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
    setRiskGroup("all");
    setRange(null);
    setSelectedFactorIds([]);
    setMarketEvidence(null);
    setAdopted(null);
    setCompositionId(null);
    setJobId(null);
    setSubmission(null);
    setJobWarnings([]);
    finishedRef.current = null;
  }, [poolId]);

  const detailsApi = useApiData(
    () => poolId && !resultsOnly ? fetchOfficialFactors(poolId) : Promise.resolve([]),
    [poolId, resultsOnly],
  );
  const riskState = useApiData(
    () => poolId && !resultsOnly ? riskApi.latest(poolId) : Promise.resolve({ result: null }),
    [poolId, resultsOnly],
  );
  const classification = !riskState.loading && !riskState.error && riskState.data?.result?.pool_id === poolId
    ? riskState.data?.result : null;
  const candidateRows = (detailsApi.data ?? []).filter(row => row.pool_id === poolId)
    .sort((a, b) => asNumber(b.score ?? Math.abs(b.training_ic ?? 0)) - asNumber(a.score ?? Math.abs(a.training_ic ?? 0)));
  const availableIds = new Set(candidateRows.map(row => row.library_factor_id));
  const selectedLibraryIds = selectedFactorIds.filter(id => availableIds.has(id));
  const poolMarket = marketEvidence?.report.pool_id === poolId ? marketEvidence : null;
  const recommendationKey = JSON.stringify([poolId, poolMarket?.jobId, riskGroup]);
  const recommendedIds = adopted?.key === recommendationKey ? adopted.ids.filter(id => availableIds.has(id)) : [];
  const explicitFactorIds = selectionMode === "ai" ? recommendedIds : selectedLibraryIds;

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
      ? api.factorComposition(poolId, compositionId)
      : Promise.resolve(null)),
    [poolId, compositionId],
  );
  const detail = detailApi.data?.composition_id === compositionId
    ? detailApi.data
    : null;
  const displaySize = detail?.size ?? null;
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
  const defaultRangeEnd = dayjs(screeningPool?.selection_end);
  const rangeEnd = defaultRangeEnd.isValid() ? defaultRangeEnd : dayjs();
  const backtestRange: [Dayjs, Dayjs] = range ?? [rangeEnd.subtract(3, "month"), rangeEnd];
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
    if (!nextId) {
      message.warning("组合任务已完成，但未返回 composition_id，无法读取结果");
      return;
    }
    setCompositionId(nextId);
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
  const percent = finished
    ? 100
    : stage === "backtesting"
      ? 90
      : stage === "optimizing_weights"
        ? 80
        : candidateCount > 0
          ? Math.min(79, Math.round(5 + (candidateIndex / candidateCount) * 70))
          : active
            ? 5
            : 0;

  const effectiveMax = selectionMode === "auto" ? Math.min(maxFactors, candidateRows.length) : explicitFactorIds.length;
  const fixedCountMode = selectionRule === "top_n" || selectionRule === "industry_neutral" || selectionRule === "buffer";
  const selectedPool = pools.find((pool) => pool.pool_id === poolId);
  const profileSummary = classification?.groups.find(item => item.group === riskGroup);
  const candidateCountForProfile = riskGroup === "all" ? selectedPool?.n_stocks : profileSummary?.count;
  const scoredRows = classification?.rows.filter(row => row.score != null && row.metrics != null) ?? [];
  const averageDrawdown = riskGroup === "all"
    ? scoredRows.length ? scoredRows.reduce((sum, row) => sum + (row.metrics?.long_max ?? 0), 0) / scoredRows.length : null
    : profileSummary?.metrics?.long_max;
  const averageRisk = riskGroup === "all"
    ? scoredRows.length ? scoredRows.reduce((sum, row) => sum + (row.score ?? 0), 0) / scoredRows.length : null
    : profileSummary?.mean_score;
  const candidateCoverage = fixedCountMode && candidateCountForProfile ? topK / candidateCountForProfile : null;
  const targetCount = fixedCountMode ? topK : selectionRule === "quantile" && candidateCountForProfile != null
    ? Math.ceil(candidateCountForProfile * selectionQuantile) : null;
  const plannedExposure = targetCount == null ? null : targetCount * maxWeight;
  const cashDrag = plannedExposure != null && plannedExposure < 1 - 1e-10;

  const loadComposition = (nextId: string) => {
    setCompositionId(nextId);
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
    if (riskGroup !== "all" && !classification) {
      message.error("请先为所选股票池执行风险分层");
      return;
    }
    if (detailsApi.loading || detailsApi.error || candidateRows.length === 0) {
      message.error("请选择有正式因子的股票池");
      return;
    }
    if (selectionMode !== "auto" && explicitFactorIds.length === 0) {
      message.error(selectionMode === "ai" ? "请先勾选并采纳推荐因子" : "手动模式下请至少勾选一个因子");
      return;
    }
    if (effectiveMax < 1) {
      message.error("组合因子数必须大于 0");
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
    if (tradeRule !== "off" && selectionRule !== "top_n") {
      message.error("叠加买卖规则需要使用 TopK 选股");
      return;
    }
    const payload: FactorCompositionRequest = {
      pool_id: poolId,
      risk_group: riskGroup === "all" ? undefined : riskGroup,
      library_factor_ids: selectionMode === "auto" ? undefined : explicitFactorIds,
      selection_metric: "score",
      mutual_ic_threshold: mutualIc,
      z_clip: zClip,
      sweep_sizes: [effectiveMax],
      max_factors: effectiveMax,
      target_horizon: targetHorizon,
      start_date: backtestRange[0].format("YYYY-MM-DD"),
      end_date: backtestRange[1].format("YYYY-MM-DD"),
      top_k: topK,
      max_weight_per_stock: maxWeight,
      rebalance_freq: rebalance,
      selection_mode: selectionRule,
      selection_quantile: selectionQuantile,
      alpha_threshold: alphaThreshold,
      buffer_ratio: bufferRatio,
    };
    try {
      async function readSignalFile(indicator: CompositionTradeIndicator) {
        const file = tradeRuleFiles[indicator];
        if (!file || file.size === 0 || file.size > 8 * 1024 * 1024) {
          throw new Error(`请选择 ${TRADE_RULE_LABELS[indicator]} 的信号 CSV，文件大小须在 8 MB 以内`);
        }
        return file.text();
      }
      setSubmitting(true);
      if (tradeRule === "VOTE") {
        const [LC, XK, YOUYOU1, D4] = await Promise.all(TRADE_INDICATORS.map(readSignalFile));
        payload.trade_rule = { rule: tradeRule, signal_files: { LC, XK, YOUYOU1, D4 } };
      } else if (tradeRule !== "off") {
        payload.trade_rule = { rule: tradeRule, signals_csv: await readSignalFile(tradeRule) };
      }
      setJobWarnings([]);
      setCompositionId(null);
      finishedRef.current = null;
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
      title: "因子名称", dataIndex: "name", width: 190, ellipsis: true,
      render: (value?: string) => value?.trim() || "待命名",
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
    ...(screenSummary?.trade_rule ? [{
      title: "规则信号", dataIndex: "rule_signal", width: 96,
      render: (value: CompositionScreenRow["rule_signal"]) => RULE_SIGNAL_LABELS[value ?? "missing"],
    }] : []),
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
    () => (screen?.rows ?? []).filter((row) => !onlySelected || row.selected || row.status === "rule_exit"),
    [screen, onlySelected],
  );

  const rowSelection: TableProps<CandidateRow>["rowSelection"] = selectionMode === "manual"
    ? {
        selectedRowKeys: selectedLibraryIds,
        onChange: (keys) => setSelectedFactorIds(keys.map(Number)),
        preserveSelectedRowKeys: true,
      }
    : undefined;

  const showResultPanel = active || failed || finished || Boolean(compositionId) || Boolean(submission);
  const detailLoading = detailApi.loading && !detail;
  const weightMethodTag = methodLabel(detail?.manifest.weight_method ?? "equal");

  const poolSelect = <Select
    aria-label="股票池" value={poolId} onChange={setPoolId} loading={poolsApi.loading}
    showSearch optionFilterProp="label" className="w-full"
    placeholder={poolsApi.error ? "股票池加载失败" : "选择股票池"}
    options={pools.map(pool => ({ value: pool.pool_id, label: `${pool.name} · ${pool.n_stocks} 只` }))}
  />;
  const libraryCatalog = (<Card
    title={<Space><ToolOutlined />正式库因子<Tag>{candidateRows.length}</Tag>
      {selectionMode === "manual" && <Tag color="blue">已选 {selectedLibraryIds.length}</Tag>}
    </Space>}
    className="data-card"
    extra={<Space wrap>
      <Text type="secondary">
        {selectionMode === "auto"
          ? `按 Score 排序，缺少 Score 的因子排在后面并按训练 IC 绝对值排序，再按因子相关性筛选，最多保留 ${effectiveMax} 个`
          : selectionMode === "manual" ? "手动勾选的因子仍会按相关性筛选" : "采纳的因子仍会按相关性筛选"}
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
  </Card>);

  return (
    <Space direction="vertical" size={16} className="page-stack">
      {resultsOnly ? <Card className="filter-card">
        <Space wrap>
          <Text strong>股票池</Text>
          <div style={{ minWidth: 230 }}>{poolSelect}</div>
          {resultRunIds.length > 0 && <Space wrap>
            <Text strong>因子生成批次</Text>
            {resultRunIds.map((id) => <Tag key={id}>{id}</Tag>)}
            <Button type="link" onClick={() => setResultRunIds([])}>查看全部批次</Button>
          </Space>}
          <Select aria-label="历史组合" value={compositionId ?? undefined} onChange={loadComposition}
            loading={historyApi.loading} disabled={!poolId} options={historyOptions}
            placeholder="选择历史组合" style={{ minWidth: 260 }} />
        </Space>
      </Card> : <Card size="small" className="filter-card composition-config" title={<Space><ExperimentOutlined />因子组合选股</Space>}
        extra={<Button size="small" icon={<HistoryOutlined />} onClick={() => navigate("composition_results", undefined,
          poolId ? JSON.stringify([poolId, null]) : undefined)}>查看组合结果</Button>}>
        <Flex vertical gap={16}>
          <section className="composition-config-section grid gap-2.5">
            <Flex justify="space-between" align="center" wrap gap={4}>
              <ConfigHeading number="01" icon={<TeamOutlined />}>股票池与用户画像</ConfigHeading>
              <Button type="link" size="small" onClick={() => navigate("stock_risk", undefined, poolId)}>查看股票风险分层</Button>
            </Flex>
            <div className="grid gap-3 xl:grid-cols-[minmax(200px,1fr)_3fr]">
              <div className="min-w-0"><Text type="secondary">股票池</Text>{poolSelect}</div>
              <div className="min-w-0">
                <Text type="secondary">用户画像</Text>
                <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                  {RISK_PROFILES.map(({ key, label, Icon }) => {
                    const group = key === "all" ? null : classification?.groups.find(item => item.group === key);
                    const count = key === "all" ? selectedPool?.n_stocks : group?.count;
                    return <button type="button" key={key} aria-pressed={riskGroup === key}
                      disabled={key !== "all" && !classification}
                      className="composition-risk-card" data-profile={key}
                      onClick={() => setRiskGroup(key)}>
                      <span className="composition-risk-title">
                        <Icon aria-hidden="true" />{label}
                        {riskGroup === key && <CheckCircleFilled className="composition-risk-check" aria-hidden="true" />}
                      </span>
                      <span className="composition-risk-meta">
                        {key !== "all" && riskGroups[key].label + " · "}{count == null ? "—" : count + " 只"}
                      </span>
                    </button>;
                  })}
                </div>
              </div>
            </div>
            {poolId && !riskState.loading && !classification && <Text type="secondary">
              {riskState.error ? "风险分层读取失败。" : "该股票池暂无风险分层记录。"}
            </Text>}
            {riskGroup !== "all" && candidateCountForProfile === 0 && <Text type="secondary">最近一次分层中，该画像没有候选股票。</Text>}
            <Descriptions size="small" colon={false} column={{ xs: 1, sm: 2, xl: 4 }} className="composition-config-stats"
              items={[
                { key: "count", label: "候选股票数", children: candidateCountForProfile == null ? "—" : candidateCountForProfile + " 只" },
                { key: "drawdown", label: "平均个股最大回撤", children: fmtPercent(averageDrawdown, 2) },
                { key: "score", label: "平均风险评分", children: fmtNumber(averageRisk, 2) },
                { key: "date", label: "最近分层日期", children: classification?.evaluation_date ?? "—" },
              ]} />
            {riskGroup === "all" && classification && selectedPool && scoredRows.length < selectedPool.n_stocks &&
              <Text type="secondary">回撤和风险评分汇总基于 {scoredRows.length} 只已评分股票。</Text>}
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
          </section>

          <PoolMarketResearch key={poolId} poolId={poolId} onMarket={setMarketEvidence}
            heading={<ConfigHeading number="02" icon={<LineChartOutlined />}>市场状态分析</ConfigHeading>} />

          <section className="composition-config-section grid gap-2.5">
            <ConfigHeading number="03" icon={<ApartmentOutlined />}>因子选择与组合</ConfigHeading>
            <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3 xl:grid-cols-5">
              <div><Text type="secondary">因子选择方式</Text>
                <Select aria-label="因子选择方式" className="full-width" value={selectionMode}
                  onChange={(value) => {
                    setSelectionMode(value);
                    setAdopted(null);
                    if (value === "auto") setSelectedFactorIds([]);
                  }}
                  options={[{ value: "auto", label: "自动筛选" }, { value: "manual", label: "手动勾选" },
                    { value: "ai", label: "大模型智能推荐" }]} />
              </div>
              <div><Text type="secondary">最多因子数量</Text>
                <InputNumber aria-label="最多因子数量" className="full-width" min={1} max={Math.max(1, Math.min(200, candidateRows.length))}
                  precision={0} value={effectiveMax || null} disabled={selectionMode !== "auto" || !candidateRows.length}
                  onChange={value => { if (value != null) setMaxFactors(Math.min(value, candidateRows.length)); }} />
              </div>
              <div><Text type="secondary">因子相关性阈值</Text>
                <InputNumber aria-label="因子相关性阈值" className="full-width" min={0} max={1} step={0.05}
                  value={mutualIc} onChange={value => setMutualIc(value ?? 0.8)} />
              </div>
              <div><Text type="secondary">截面 Z-score 截断</Text>
                <InputNumber aria-label="截面标准分截断" className="full-width" min={0.5} max={10} step={0.5}
                  value={zClip} placeholder="不截断" onChange={value => setZClip(value ?? null)} />
              </div>
              <div><Text type="secondary">因子组合方式</Text><ConfigReadout>等权组合</ConfigReadout></div>
            </div>
            <Text type="secondary">在完整股票池上计算各因子的截面标准分并等权合成综合分，再在画像对应的候选范围内选股。</Text>
            {selectionMode === "ai" && <>
              <FactorRecommendations key={recommendationKey} poolId={poolId} market={poolMarket} riskGroup={riskGroup}
                availableIds={availableIds} limit={Math.min(200, candidateRows.length)} adoptedIds={recommendedIds}
                onAdopt={ids => setAdopted(ids.length ? { key: recommendationKey, ids } : null)} />
              {recommendedIds.length > 0 && poolMarket && backtestRange[0].isBefore(poolMarket.report.end_date, "day") && (
                <Text type="secondary">本次回测用截至 {poolMarket.report.end_date} 采纳的因子回看所选区间。历史调仓仍使用各交易时点的风险分类。</Text>
              )}
            </>}
            <Collapse size="small" items={[{ key: "library", label: "正式因子库 · " + candidateRows.length + " 个" +
              (selectionMode === "manual" ? " · 已选 " + selectedLibraryIds.length + " 个" : ""),
              children: libraryCatalog }]} />
          </section>

          <section className="composition-config-section grid gap-2.5">
            <ConfigHeading number="04" icon={<FilterOutlined />}>选股规则</ConfigHeading>
            <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3 xl:grid-cols-5">
              <div><Text type="secondary">选股方式</Text>
                <Select aria-label="选股方式" className="full-width" value={selectionRule} disabled={tradeRule !== "off"}
                  onChange={setSelectionRule}
                  options={(Object.keys(STOCK_SELECTION_LABELS) as StockSelectionRule[]).map(value => ({ value, label: STOCK_SELECTION_LABELS[value] }))} />
              </div>
              <div><Text type="secondary">目标选股数量 TopK</Text>
                <InputNumber aria-label="目标选股数量" className="full-width" min={1} max={1000} value={topK}
                  disabled={!fixedCountMode} onChange={value => setTopK(value ?? 50)} />
              </div>
              <div><Text type="secondary">TopK 候选覆盖率</Text>
                <ConfigReadout>{fmtPercent(candidateCoverage, 2)}</ConfigReadout>
              </div>
              <div><Text type="secondary">单股权重上限</Text>
                <InputNumber aria-label="单股权重上限（百分比）" className="full-width" min={0.1} max={100} step={0.1}
                  addonAfter="%" value={Number((maxWeight * 100).toFixed(8))}
                  onChange={value => setMaxWeight(value == null ? 0.03 : value / 100)} />
              </div>
              <div><Text type="secondary">股票权重方式</Text><ConfigReadout>等权</ConfigReadout></div>
              {selectionRule === "quantile" && (
                <div>
                  <Text type="secondary">分位比例（0–1）</Text>
                  <InputNumber
                    className="full-width" min={0.01} max={1} step={0.01}
                    value={selectionQuantile}
                    onChange={(value) => setSelectionQuantile(value ?? 0.1)}
                  />
                </div>
              )}
              {selectionRule === "threshold" && (
                <div>
                  <Text type="secondary">综合分阈值</Text>
                  <InputNumber
                    className="full-width" step={0.1}
                    value={alphaThreshold}
                    onChange={(value) => setAlphaThreshold(value ?? 0.5)}
                  />
                </div>
              )}
              {selectionRule === "buffer" && (
                <div>
                  <Text type="secondary">缓冲带比例</Text>
                  <InputNumber
                    className="full-width" min={0} max={5} step={0.1}
                    value={bufferRatio}
                    onChange={(value) => setBufferRatio(value ?? 0.2)}
                  />
                </div>
              )}
            </div>
            {candidateCoverage != null && candidateCoverage > 0.8 && <Alert type="warning" showIcon
              message={"TopK 候选覆盖率为 " + fmtPercent(candidateCoverage, 2) + "，因子选股空间不足。"} />}
            {cashDrag && <Alert type="warning" showIcon message={"单股上限 × 目标股票数量为 " + fmtPercent(plannedExposure, 2) + "，目标组合无法满仓等权配置。"} />}
            <Text type="secondary">TopK 是目标名单上限。行业中性按行业分配名额，缓冲带按排名保留部分已有持仓。分位数与阈值按各自规则动态选股。</Text>
          </section>

          <section className="composition-config-section grid gap-2.5">
            <ConfigHeading number="05" icon={<CalendarOutlined />}>回测与交易配置</ConfigHeading>
            <div className="grid grid-cols-2 gap-2.5 xl:grid-cols-[1.6fr_1fr_1fr_1.2fr]">
              <div><Text type="secondary">回测区间</Text>
                <DatePicker.RangePicker className="full-width" value={backtestRange} allowClear={false}
                  onChange={values => setRange(values?.[0] && values[1] ? [values[0], values[1]] : null)} />
              </div>
              <div><Text type="secondary">再平衡频率</Text>
                <Select aria-label="再平衡频率" className="full-width" value={rebalance} onChange={setRebalance}
                  options={[{ value: "1D", label: "每日" }, { value: "1W", label: "每周" },
                    { value: "2W", label: "双周" }, { value: "1M", label: "每月" }]} />
              </div>
              <div><Text type="secondary">目标持有期</Text>
                <InputNumber aria-label="目标持有期" className="full-width" min={1} max={250} addonAfter="交易日"
                  value={targetHorizon} onChange={value => setTargetHorizon(value ?? 20)} />
              </div>
            </div>
            <Flex gap={12} wrap align="center">
              <label htmlFor="composition-trade-rule">买卖规则</label>
              <Select id="composition-trade-rule" value={tradeRule} style={{ minWidth: 180 }}
                onChange={(value: CompositionTradeRule | "off") => {
                  setTradeRule(value);
                  setTradeRuleFiles({});
                  if (value !== "off") setSelectionRule("top_n");
                }}
                options={[{ value: "off", label: "关闭" }, ...Object.entries(TRADE_RULE_LABELS).map(([value, label]) => ({ value, label }))]}
              />
              {tradeRule !== "off" && <>
                {requiredTradeFiles.map(indicator => <Space key={`${tradeRule}-${indicator}`}>
                  <label htmlFor={`composition-rule-file-${indicator}`}>{TRADE_RULE_LABELS[indicator]} CSV</label>
                  <input id={`composition-rule-file-${indicator}`} type="file" accept=".csv,text/csv" onChange={(event) => {
                    const file = event.target.files?.[0];
                    setTradeRuleFiles(current => ({ ...current, [indicator]: file }));
                  }} />
                  <Text code>date,code,available_date,{TRADE_FIELDS[indicator]}</Text>
                </Space>)}
                <Text type="secondary">
                  使用 UTF-8，股票代码用纯数字，日期用 YYYY-MM-DD。available_date 填信号首次在收盘时可知的日期。
                  单股目标权重 {fmtPercent(Math.min(1 / topK, maxWeight), 2)}，未占用的席位留现金。
                </Text>
                {requiredTradeFiles.includes("D4") && <Text type="secondary">
                  D4 的拐点记录填写实际确认日期。晚确认的拐点从确认日开始参与比较。
                </Text>}
                {tradeRule === "VOTE" && <Text type="secondary">至少 3 票买入且无卖出票才建仓，至少 2 票卖出才退出。无指令和缺失不计票。</Text>}
              </>}
            </Flex>
            {riskGroup !== "all" && <Text type="secondary">回测按风险分层模块设置，在各历史分类日使用当时及以前的收盘价分组。</Text>}
          </section>
          {jobWarnings.length > 0 && (
            <Alert
              type="warning" showIcon className="note-action"
              message="提交提示"
              description={<ul style={{ margin: 0, paddingLeft: 18 }}>
                {jobWarnings.map((warning) => <li key={warning}>{warning}</li>)}
              </ul>}
            />
          )}
          <Flex justify="end" className="composition-config-footer">
            <Button type="primary" className="composition-config-submit" icon={<PlayCircleOutlined />} loading={submitting || active}
              disabled={active || detailsApi.loading || effectiveMax < 1 || (riskGroup !== "all" && !classification)}
              onClick={submit}>执行组合选股</Button>
          </Flex>
        </Flex>
      </Card>}

      {resultsOnly && !showResultPanel && <Card><Empty description="请选择股票池和历史组合" /></Card>}
      {showResultPanel && (
        <Card
          title={<Space>
            <Text>组合结果</Text>
            {compositionId && <Text code>{compositionId}</Text>}
            {detail && <Tag color="blue">{detail.weights.length} 个因子</Tag>}
            {detail && <Tag>{weightMethodTag}</Tag>}
            {detail?.manifest.risk_profile && <Tag color="cyan">{riskGroups[detail.manifest.risk_profile.group].label}</Tag>}
            {detail && (
              <Tag color="purple">
                选股 {screenSelectionLabel}{selectionParamLabel ? ` · ${selectionParamLabel}` : ""}
              </Tag>
            )}
          </Space>}
          className="data-card"
          extra={<Space wrap>
            {detail?.result.run_key && <Button size="small" type="primary" onClick={() => navigate("result", undefined, detail.result.run_key)}>查看组合回测</Button>}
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
              {detail.result.factor_only_summary && <Table size="small" rowKey="name" pagination={false}
                dataSource={[
                  { name: "纯因子", ...detail.result.factor_only_summary },
                  { name: "叠加买卖规则", ...detail.result.backtest_summary },
                ]}
                columns={[
                  { title: "同组因子回测", dataIndex: "name" },
                  { title: "累计收益", dataIndex: "total_return", render: (value) => fmtPercent(value) },
                  { title: "最大回撤", dataIndex: "max_drawdown", render: (value) => fmtPercent(value) },
                  { title: "平均持仓数", dataIndex: "average_holding_count", render: (value) => fmtNumber(value, 1) },
                  { title: "平均股票仓位", dataIndex: "average_stock_exposure", render: (value) => fmtPercent(value) },
                  { title: "平均换手", dataIndex: "average_turnover", render: (value) => fmtPercent(value) },
                ]} />}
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
                  { key: "mutual", label: "因子相关性阈值", children: fmtNumber(detail.manifest.mutual_ic_threshold, 2) },
                  { key: "clip", label: "z-clip", children: detail.manifest.z_clip ?? "不截断" },
                  { key: "runs", label: "来源批次", children: detail.manifest.source_factor_run_ids.join("、") || "—" },
                ]}
              />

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
                  </div>
                  <div>
                    <Typography.Paragraph strong style={{ marginBottom: 6 }}>TopK 股票的产生过程</Typography.Paragraph>
                    <Typography.Paragraph style={{ margin: 0, lineHeight: 1.9 }}>
                      在信号日收盘后，对池内具有有效信号的股票计算组合分，按分数从高到低排序，同分时按股票代码排序。
                      目标选取<Text strong> Top {screen?.top_k ?? topK}</Text>，
                      当前{screenSummary?.execution_pending ? "候选" : "选中"} <Text strong>{screenSummary?.selected_count ?? "—"} 只</Text>。
                      {screenSummary?.execution_pending
                        ? "下一交易日行情尚未入库，当前按排名展示候选，待开盘行情入库后校验停牌、开盘价及涨停状态，再按排名递补。"
                        : "系统按下一交易日行情检查停牌、开盘价是否有效，以及开盘价是否达到涨停价，跳过不可买股票，沿排名递补至 TopK 或可买股票耗尽。"}
                      单股计划权重为 <Text strong>{fmtPercent(screenSummary?.planned_weight_per_stock, 2)}</Text>。
                      {screenSummary?.trade_rule
                        ? "固定按 TopK 分配席位权重，规则过滤后空出的席位留现金。"
                        : "取实际入选数量等权值与单股权重上限的较小值。"}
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
                  {screenSummary?.trade_rule && <>
                    <Tag>规则 {TRADE_RULE_LABELS[screenSummary.trade_rule]}</Tag>
                    <Tag>规则过滤 {screenSummary.rule_filtered_count ?? 0} 只</Tag>
                    <Tag>计划股票仓位 {screenSummary.skip_reason ? "沿用原仓及规则退出" : fmtPercent(screenSummary.planned_stock_exposure)}</Tag>
                    {screen?.holdings_as_of && <Tag>模拟持仓截至 {screen.holdings_as_of}</Tag>}
                  </>}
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
                  {screenSummary?.risk_candidate_count != null && <Tag>画像候选 {screenSummary.risk_candidate_count} 只</Tag>}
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
              {screenSummary?.skip_reason && <Alert type="warning" showIcon message={screenSummary.skip_reason === "no_risk_candidates" ? "信号日没有该画像的可评分股票，跳过排名换仓。" : "有效因子分数不足，跳过排名换仓。"} />}
              {!!screenSummary?.rule_exit_codes?.length && <Text type="secondary">
                规则退出指令 {screenSummary.rule_exit_codes.join("、")}，实际成交以开盘撮合为准。
              </Text>}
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
