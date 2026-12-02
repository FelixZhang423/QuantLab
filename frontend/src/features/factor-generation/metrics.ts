import type { AcceptedFactor } from "../factor-backtest/api"

export const asNumber = (value: unknown, fallback = 0): number => {
  const parsed = Number(value)

  return Number.isFinite(parsed) ? parsed : fallback
}

export const fmtInteger = (value: number | null | undefined): string =>
  value === null || value === undefined || !Number.isFinite(Number(value))
    ? "—"
    : Number(value).toLocaleString()

export const fmtNumber = (value: number | null | undefined, digits = 3) =>
  value === null || value === undefined || !Number.isFinite(Number(value))
    ? "—"
    : Number(value).toFixed(digits)

export const fmtPercent = (value: number | null | undefined, digits = 1) =>
  value === null || value === undefined || !Number.isFinite(Number(value))
    ? "—"
    : `${(Number(value) * 100).toFixed(digits)}%`

export const segmentOf = (row: AcceptedFactor, name: string) =>
  row.segments?.[name]
