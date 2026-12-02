import { apiGet, apiPost, withQuery } from "../../shared/api/base"

export type FactorReview = {
  name: string
  category: string
  preference: string
  calculation: string
  economic_meaning: string
}

export type Factor = FactorReview & {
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
type Library = {
  rows: Factor[]
  total: number
  runs: Batch[]
  warnings: string[]
  categories: Category[]
}

export const fetchLibrary = (filters: {
  pool_id?: string
  run_id?: string
  category?: string
  scope: string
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
