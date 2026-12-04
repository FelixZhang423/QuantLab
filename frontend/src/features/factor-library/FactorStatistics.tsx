import type { ReactNode } from "react"

import { Card, Skeleton, Statistic } from "antd"

import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
} from "@ant-design/icons"

export const admissionStatuses = {
  pending: { label: "待处理", tone: "amber", icon: <ClockCircleOutlined /> },

  admitted: { label: "已入库", tone: "green", icon: <CheckCircleOutlined /> },

  rejected: { label: "已拒绝", tone: "rose", icon: <CloseCircleOutlined /> },
}

export const admissionStatusOrder = ["pending", "admitted", "rejected"] as const

export function factorRate(count?: number, total?: number) {
  if (count == null || !total) return undefined

  return (count / total) * 100
}

export function AdmissionDistribution({
  counts,

  total,
}: {
  counts: Partial<Record<keyof typeof admissionStatuses, number>>

  total?: number
}) {
  const segments = admissionStatusOrder.map((status) => ({
    ...admissionStatuses[status],

    rate: factorRate(counts[status], total),
  }))

  return (
    <section
      className="factor-surface factor-distribution"
      aria-label="入库状态占比"
    >
      <div className="factor-distribution-heading">
        <strong>入库状态占比</strong>
        <span className="factor-muted">按合格因子总数计算</span>
      </div>
      <div className="factor-distribution-track" aria-hidden="true">
        {segments.map(({ label, rate, tone }) => (
          <span
            key={label}
            className={`factor-tone-${tone}`}
            style={{ width: `${rate ?? 0}%` }}
          />
        ))}
      </div>
      <ul className="factor-distribution-legend">
        {segments.map(({ label, rate, tone }) => (
          <li key={label} className={`factor-tone-${tone}`}>
            <span className="factor-legend-dot" />
            {label}
            <strong>{rate == null ? "—" : `${rate.toFixed(1)}%`}</strong>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function FactorStatistics({
  items,

  loading,
}: {
  items: {
    title: string

    value?: number

    icon: ReactNode

    tone?: string

    percent?: boolean

    hint?: string
  }[]

  loading: boolean
}) {
  return (
    <div className="factor-stat-grid" aria-busy={loading}>
      {items.map(({ title, value, icon, tone = "blue", percent, hint }) => (
        <Card
          size="small"
          key={title}
          className={`factor-stat-card factor-tone-${tone}`}
        >
          <div className="factor-stat-heading">
            <span className="factor-stat-icon" aria-hidden="true">
              {icon}
            </span>
            <span>{title}</span>
          </div>
          {loading && value == null ? (
            <Skeleton.Input size="small" active />
          ) : (
            <Statistic
              value={value ?? "—"}
              precision={percent ? 1 : undefined}
              suffix={percent && value != null ? "%" : undefined}
            />
          )}
          {hint && <span className="factor-stat-hint">{hint}</span>}
        </Card>
      ))}
    </div>
  )
}
