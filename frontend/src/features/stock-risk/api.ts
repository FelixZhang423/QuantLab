import { apiGet, apiPost } from "../../shared/api/base";

export const metrics = [
  ["long_max", "长期最大回撤", 252, 30],
  ["short_max", "短期最大回撤", 60, 20],
  ["average", "平均回撤", 120, 15],
  ["ulcer", "回撤痛苦指数", 120, 25],
  ["duration", "最长回撤持续时间", 252, 10],
] as const;

export type RiskMetric = typeof metrics[number][0];
export type RiskGroup = "low" | "medium" | "high";
export type RiskStatus = RiskGroup | "insufficient";
export type RiskSettings = {
  metrics: Record<RiskMetric, { days: number; weight: number }>;
  group_ratios: [number, number, number];
  update_sessions: number;
};
export type MetricValues = Record<RiskMetric, number>;
export type RiskRow = {
  code: string;
  name: string;
  valid_days: number;
  group: RiskStatus;
  profile?: string;
  rank?: number;
  score?: number;
  metrics?: MetricValues;
  percentiles?: MetricValues;
};
export type RiskResult = {
  pool_id: string;
  run_id: string;
  classified_at: string;
  evaluation_date: string;
  requested_date: string;
  settings: RiskSettings;
  rows: RiskRow[];
  groups: {
    group: RiskGroup;
    profile: string;
    count: number;
    share: number;
    metrics: MetricValues | null;
    mean_score: number | null;
    max_score: number | null;
  }[];
};
export type RiskDetail = {
  curve: { date: string; price: number; drawdown: number }[];
  history: { date: string; group: RiskStatus; score?: number | null }[];
};

export const riskApi = {
  latest: (pool: string) => apiGet<{ result: RiskResult | null }>(`/api/stock-risk/${encodeURIComponent(pool)}`),
  evaluate: (pool: string, evaluation_date: string, settings: RiskSettings) =>
    apiPost<{ result: RiskResult }>(`/api/stock-risk/${encodeURIComponent(pool)}`, { ...settings, evaluation_date }),
  detail: (pool: string, run: string, code: string) =>
    apiGet<RiskDetail>(`/api/stock-risk/${[pool, run, code].map(encodeURIComponent).join("/")}`),
};

export const riskGroups = {
  low: { label: "低回撤组", color: "#087d69", tag: "green" },
  medium: { label: "中回撤组", color: "#245fc5", tag: "blue" },
  high: { label: "高回撤组", color: "#a44d25", tag: "volcano" },
  insufficient: { label: "历史数据不足", color: "#68768a", tag: "default" },
};
