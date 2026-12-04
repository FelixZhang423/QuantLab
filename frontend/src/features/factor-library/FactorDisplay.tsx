import { memo } from "react"
import { ArrowDownOutlined, ArrowUpOutlined } from "@ant-design/icons"
import { Skeleton, Tag, Tooltip } from "antd"

const categoryTones: Record<string, string> = {
  成交活跃度: "cyan",
  趋势与动量: "blue",
  价格反转: "violet",
  波动与下行风险: "amber",
  量价关系: "indigo",
  估值: "teal",
  基本面质量: "green",
  基本面成长: "plum",
}

export const factorTableY = "clamp(240px, 52vh, 620px)"

export function FactorTableSkeleton() {
  return (
    <div
      className="factor-table-skeleton"
      aria-label="正在加载表格"
      aria-busy="true"
    >
      <Skeleton active paragraph={{ rows: 5 }} />
    </div>
  )
}

export function FactorCategory({ value }: { value?: string }) {
  return (
    <Tag
      className={`factor-tag factor-tone-${categoryTones[value ?? ""] ?? "neutral"}`}
    >
      {value || "—"}
    </Tag>
  )
}

export function FactorDirection({ value }: { value: number }) {
  if (value === 1)
    return (
      <Tag icon={<ArrowUpOutlined />} className="factor-tag factor-tone-teal">
        正向
      </Tag>
    )
  if (value === -1)
    return (
      <Tag
        icon={<ArrowDownOutlined />}
        className="factor-tag factor-tone-indigo"
      >
        反向
      </Tag>
    )
  return <span className="factor-muted">依据不足</span>
}

export function FactorText({ value }: { value?: string }) {
  if (!value) return <span className="factor-muted">—</span>
  return (
    <Tooltip
      title={<span className="factor-tooltip-text">{value}</span>}
      trigger={["hover", "focus"]}
    >
      <span className="factor-ellipsis" tabIndex={0}>
        {value}
      </span>
    </Tooltip>
  )
}

export const FactorExpression = memo(function FactorExpression({
  value,
  full = false,
  as: Element = "span",
}: {
  value?: string
  full?: boolean
  as?: "span" | "code"
}) {
  if (!value) return <span className="factor-muted">—</span>
  const parts = value.split(/([a-z_][a-z_\d]*(?=\s*\()|[(),])/gi)
  const code = (
    <Element
      className={`factor-expression ${
        full ? "factor-expression-full" : "factor-ellipsis"
      }`}
      tabIndex={full ? undefined : 0}
    >
      {parts.map((part, index) =>
        index % 2 === 0 ? (
          part
        ) : (
          <span
            key={index}
            className={
              /^[a-z_]/i.test(part) ? "factor-operator" : "factor-punctuation"
            }
          >
            {part}
          </span>
        ),
      )}
    </Element>
  )
  return full ? (
    code
  ) : (
    <Tooltip
      title={<Element className="factor-tooltip-text">{value}</Element>}
      trigger={["hover", "focus"]}
    >
      {code}
    </Tooltip>
  )
})
