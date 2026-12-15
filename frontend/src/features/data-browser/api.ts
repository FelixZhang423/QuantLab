import { apiGet, apiPost, withQuery } from "../../shared/api/base";

export type MasterInfo = {
  snapshot_count?: number;
  latest_snapshot_at?: string | null;
  ready: boolean;
  /** clickhouse = 唯一事实源；研究任务通过 Parquet 快照读取 */
  data_source?: string;
  store_dir: string;
  rows: number | null;
  n_stocks: number | null;
  date_min: string | null;
  date_max: string | null;
  layout: string | null;
  source_signature: string | null;
  n_fields: number;
  fields: string[];
  /** 实时端点：是否命中服务端缓存 / 数据对应的查询时刻 */
  cached?: boolean;
  queried_at?: string | null;
};

export type FieldStatus = "usable" | "pending" | "unavailable";

export type FieldInfo = {
  name: string;
  dtype: string | null;
  source: string;
  description: string;
  /** 该字段能否在因子 / 回测面板（公司库）中使用 */
  panel?: boolean;
  /** 能否直接作为因子表达式的操作数（= status 为 usable） */
  expression?: boolean;
  category?: string;
  status?: FieldStatus;
  /** 面板里的列名（如 fund_ROE / val_PB）；没有则为 null */
  panel_alias?: string | null;
  /** 库里是否能找到该列；离线时为 null */
  found_in_db?: boolean | null;
  /** flow=累计流量，flow_q=单季流量，stock=时点值，ratio=比率，daily=日频，derived=派生指标 */
  period_type?: "flow" | "flow_q" | "stock" | "ratio" | "daily" | "derived" | null;
  /** 二级业务主题，例如 利润表/盈利能力、成长能力、偿债能力 */
  theme?: string | null;
  /** 单位，例如 元、元/股、%、倍、天 */
  unit?: string | null;
  /** 量纲，例如 money、price、percent、ratio、shares、count */
  dimension?: string | null;
  /** 是否为 _q 派生字段 */
  derived?: boolean;
  /** 单季字段的来源累计字段 */
  derived_from?: string | null;
  source_column?: string;
  formula?: string | null;
  update_frequency?: string | null;
  expression_example?: string | null;
  financial_timing?: {
    report_period: string;
    announcement_date: string;
    effective_date: string;
    calculation_basis: string;
    timing_note: string;
  } | null;
};

export type StockInfo = {
  code: string;
  /** 股票简称（来自 dim.stock_main_info_fd；库里没有则为 null） */
  name?: string | null;
  rows: number;
  start_date: string;
  end_date: string;
  latest_date: string;
  latest_open: number | null;
  latest_close: number | null;
  latest_volume: number | null;
  latest_amount: number | null;
  /** 以下字段来自 dim.stock_main_info_fd（/api/data/stocks 与候选池共用） */
  exchange?: string;
  board?: string;
  industry?: string | null;
  /** 申万一级行业代码（industry 是名称） */
  industry_code?: string | null;
  sector?: string | null;
  listed_state?: string | null;
  listed_date?: string | null;
  latest_ifsuspend?: number | null;
};

export type UniverseOption = { value: string; label: string; count: number };

export type UniverseOptions = {
  total: number;
  industries: UniverseOption[];
  exchanges: UniverseOption[];
  boards: UniverseOption[];
  sectors: UniverseOption[];
  listed_states: UniverseOption[];
  missing: Record<string, number>;
  /** clickhouse = 候选直接来自公司库 */
  data_source?: string;
  ready?: boolean;
  cached: boolean;
  queried_at: string | null;
};

export type UniverseStock = {
  code: string;
  name: string | null;
  industry: string | null;
  /** 申万一级行业代码（industry 是名称） */
  industry_code: string | null;
  exchange: string;
  exchange_label: string;
  board: string;
  board_label: string;
  sector: string | null;
  listed_state: string | null;
  listed_date: string | null;
  rows: number;
  start_date: string;
  end_date: string;
  latest_date: string;
  latest_close: number | null;
  latest_volume: number | null;
  latest_amount: number | null;
  latest_ifsuspend: number | null;
};

export type UniverseStocks = {
  total: number;
  matched_total: number;
  items: UniverseStock[];
  data_source?: string;
  as_of: string;
  cached: boolean;
  queried_at: string | null;
};

export type UniverseQuery = {
  industries?: string[];
  exchanges?: string[];
  boards?: string[];
  sectors?: string[];
  listed_states?: string[];
  q?: string;
  min_listed_days?: number;
  as_of?: string;
  limit?: number;
  offset?: number;
};

export type UniverseCodes = {
  codes: string[];
  total: number;
  matched_total: number;
  data_source?: string;
  as_of: string;
  cached: boolean;
  queried_at: string | null;
};

export type OperatorInfo = {
  name: string;
  category: string;
  category_cn: string;
  canonical_name: string;
  description_cn: string;
  example: string;
  generation_enabled: boolean;
  manual_enabled: boolean;
  /** 该 canonical 算子兼容的别名，例如 sub 的 subtract/Sub */
  aliases?: string[];
};

export type OperatorReference = OperatorInfo & {
  signature: string;
  manual_signature: string;
  manual_parameters: { name: string; description: string }[];
  parameters: { name: string; type: string; description: string }[];
  output: string;
  formula: string;
  missing: string;
  constraints: string[];
  ppo_difference: string | null;
  sample?: { code: string; inputs: Record<string, number>; value: number | boolean | null };
};

export type OperatorLibrary = { operators: OperatorReference[]; windows: number[]; constants: number[]; max_tokens: number };
export type ExpressionNode = { label: string; children: ExpressionNode[] };
export type ExpressionInspection = {
  normalized: string; simplified: string; fields: string[]; ast: ExpressionNode; lookback: number;
  redundancy: { operator: string; expression: string }[]; ppo_warnings: string[];
};
export type ExpressionCalculation = {
  rows: { date: string; code: string; value: number | boolean | null }[];
  row_count: number; valid_count: number; infinite_count: number; warmup_start: string;
};

export const dataApi = {
  master: () => apiGet<MasterInfo>("/api/data/master"),
  fields: (includeMetadata = true) => apiGet<{
    total: number;
    fields: FieldInfo[];
    offline?: boolean;
    metadata_error?: string | null;
    status_counts?: Record<FieldStatus, number>;
  }>(includeMetadata ? "/api/data/fields" : withQuery("/api/data/fields", { include_metadata: false })),
  stocks: (params: { q?: string; limit?: number; offset?: number; industries?: string[]; exchanges?: string[]; boards?: string[]; listed_states?: string[]; suspended?: string; sort_by?: string; sort_order?: string; refresh?: boolean } = {}) =>
    apiGet<{ total: number; total_rows: number; n_stocks_all: number; items: StockInfo[]; cached: boolean; queried_at: string; cache_ttl_seconds: number }>(
      withQuery("/api/data/stocks", params),
    ),
  operators: () => apiGet<{ total: number; operators: OperatorInfo[] }>("/api/operators"),
  operatorLibrary: () => apiGet<OperatorLibrary>("/api/operators/library"),
  inspectExpression: (expression: string) => apiPost<ExpressionInspection>("/api/operators/inspect", { expression }),
  calculateExpression: (params: { expression: string; pool_id: string; start_date: string; end_date: string }) =>
    apiPost<ExpressionCalculation>("/api/operators/calculate", params),
  universeOptions: () => apiGet<UniverseOptions>("/api/universe/options"),
  universeStocks: (params: UniverseQuery = {}) =>
    apiGet<UniverseStocks>(withQuery("/api/universe/stocks", params)),
  universeCodes: (params: UniverseQuery = {}) =>
    apiGet<UniverseCodes>(withQuery("/api/universe/codes", params)),
};
