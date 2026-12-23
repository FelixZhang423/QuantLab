import { apiGet, apiPost, withQuery, type JobStatus } from "../../shared/api/base";

export type ResultMetrics = {
  annual: number | null;
  sharpe: number | null;
  drawdown: number | null;
  turnover: number | null;
  cost: number | null;
  winRate: number | null;
};

export type EquityPoint = { date: string; equity: number; drawdown: number; benchmark_equity?: number; relative_equity?: number; excess_return_pp?: number };
export type YearlyDatum = { year: string; returns: number; sharpe: number; drawdown: number; turnover: number; cost: number; winRate: number };

export type ResultSummary = {
  run_name: string;
  /** 结果相对路径，MySQL 主键；嵌套因子结果必须用它打开 */
  run_key: string;
  created_at: string | null;
  result_type: string | null;
  canonical_expression: string | null;
  pool_id: string | null;
  factor_run_id?: string | null;
  backtest_id?: string | null;
  /** 手动回测记录的数据源签名，如 clickhouse:dws.ll_stock_daily_sharing */
  data_source?: string | null;
  summary: Record<string, number | null>;
  start_date: string | null;
  end_date: string | null;
  top_k: number | null;
  initial_cash: number | null;
};

export type ResultFile = { name: string; size: number; updated_at: string };

export type BacktestInterpretation = {
  model: string;
  generated_at: string;
  verdict: string;
  market_unavailable: string | null;
  market_analysis: string;
  metric_analysis: string;
  comparison_analysis: string;
  stability_analysis?: string;
  overall_assessment?: string;
  live_assessment?: string;
};

export type RebalancePeriod = {
  signal_date: string; execution_date: string; end_date: string | null; trade_count: number; buy_count: number | null;
  skip_reason?: string;
  valid_signal_count?: number;
  required_signal_count?: number;
  rank_rebalance_skipped?: boolean;
  rule_exit_count?: number;
  rule_filtered_count?: number;
  factor_return: number | null; benchmark_return: number | null; excess_return: number | null;
  last_period: boolean;
  groups: { group: "high" | "middle" | "low"; ranked: number; count: number; return: number | null }[];
};

export type RebalanceStock = {
  code: string; rank?: number | null; score?: number | null; selected?: boolean; reason?: string | null;
  rule_signal?: "buy" | "sell" | "neutral" | "missing";
  rule_exit?: boolean;
  fills: { side: "buy" | "sell"; price?: number; shares?: number; amount?: number; cost?: number }[];
};

export type ResultDetail = {
  library_factor_id?: number;
  source_run_id?: string;
  source_factor_id?: string;
  category?: string;
  preference?: string;
  effective_expression?: string;
  direction?: number;
  run_name: string;
  run_key: string;
  created_at: string | null;
  result_type: string | null;
  canonical_expression: string | null;
  pool_id: string | null;
  factor_run_id?: string | null;
  backtest_id?: string | null;
  /** 数据源签名；手动回测写入，旧结果可能为空 */
  data_source?: string | null;
  config: Record<string, unknown>;
  summary: Record<string, number | null>;
  metrics: ResultMetrics;
  equity: EquityPoint[];
  actual_rebalances?: number | null;
  rebalance_periods?: RebalancePeriod[];
  yearly: YearlyDatum[];
  files: ResultFile[];
};

export const resultApi = {
  results: () => apiGet<{ total: number; results: ResultSummary[] }>("/api/results"),
  result: (runKey: string) => apiGet<ResultDetail>(withQuery("/api/results/detail", { run_key: runKey })),
  rebalance: (runKey: string, executionDate: string) =>
    apiGet<{ stocks: RebalanceStock[]; has_diagnostics: boolean }>(withQuery("/api/results/rebalance", { run_key: runKey, execution_date: executionDate })),
  interpretation: (runKey: string) =>
    apiGet<{ report: BacktestInterpretation | null; job: JobStatus | null }>(withQuery("/api/results/interpretation", { run_key: runKey })),
  startInterpretation: (runKey: string) =>
    apiPost<JobStatus>(withQuery("/api/results/interpretation", { run_key: runKey }), {}),
};

export function resultFileUrl(runKey: string, fileName: string): string {
  return withQuery("/api/results/file", { run_key: runKey, file_name: fileName });
}
