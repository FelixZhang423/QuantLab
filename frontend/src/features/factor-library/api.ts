import type { SegmentMetrics } from "../factor-backtest/api"
import { apiGet, apiPost, withQuery } from "../../shared/api/base"

export type FactorReview = {
  name: string

  category: string

  preference: string

  calculation: string

  economic_meaning: string
}

export type AdmissionDecision = {
  status: "pending" | "admitted" | "rejected"

  reason: string

  representative?: [string, string]

  correlation?: number

  usable_days?: number

  threshold?: number

  start?: string

  end?: string

  computed_at?: string
}

export type Factor = FactorReview & {
  admission?: AdmissionDecision
  library_factor_id?: number
  segments?: Record<string, SegmentMetrics>
  ic?: number | null
  score?: number | null
  rank_ic?: number | null
  icir?: number | null
  coverage?: number | null

  run_id: string

  pool_id: string

  factor_id: string

  expression: string

  interpretation_expression: string

  effective_expression: string

  local_available: boolean

  direction: number

  direction_text: string

  source: string

  created_at: string

  explanation: string

  interpretation_status: "ready" | "pending"
  model_interpretation?: {
    model?: string
    interpreted_at?: string
    trigger?: "automatic" | "backfill"
    job_id?: string
  } | null

  confirmation_status: "confirmed" | "rejected" | "pending"

  training_ic: number | null

  validation_ic: number | null

  test_ic: number | null
}

type Batch = Pick<Factor, "run_id" | "pool_id" | "created_at"> & {
  confirmed_count: number

  candidate_count: number

  target_horizon?: number

  confirmation_status: string
}

export type Category = {
  name: string

  description: string

  count: number
}

type FactorLibraryStatistics = {
  total: number
  stock_pools?: number
  classified_categories?: number
  interpreted?: number
  pending?: number
  admitted?: number
  rejected?: number
}

type Library = {
  rows: Factor[]

  total: number

  runs: Batch[]

  statistics?: FactorLibraryStatistics

  warnings: string[]

  categories: Category[]
}

export const fetchLibrary = (filters: {
  pool_id?: string

  run_id?: string

  category?: string

  scope: string

  status?: string

  q: string

  offset: number

  limit: number
}) => apiGet<Library>(withQuery("/api/factor-library", filters))

export const saveFactorReview = (row: Factor, review: FactorReview) =>
  apiPost("/api/factor-library/review", {
    ...review,

    expression: row.interpretation_expression,

    direction: row.direction,
  })

export const startInterpretationBackfill = (pool_id?: string) =>
  apiPost<{ job_id: string }>("/api/factor-library/interpretations/backfill", {
    pool_id,
  })

export const startAdmission = (pool_id: string, selection: [string, string][]) =>
  apiPost<{ job_id: string }>("/api/factor-library/admission", {
    pool_id,
    selection,
  })


export async function fetchOfficialFactors(poolId: string) {
  const rows: Factor[] = []
  for (let offset = 0; ; offset += 100) {
    const page = await fetchLibrary({ pool_id: poolId, scope: "official", q: "", offset, limit: 100 })
    rows.push(...page.rows)
    if (rows.length >= page.total || page.rows.length === 0) {
      const official = rows.filter((row): row is Factor & { library_factor_id: number } => typeof row.library_factor_id === "number")
      if (official.length !== rows.length) throw new Error("正式因子库接口缺少记录 ID，请确认后端已更新。")
      return official
    }
  }
}
