import { useMemo, useState } from "react"

import {
  Alert,
  Button,
  Card,
  Descriptions,
  Divider,
  Empty,
  Input,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Typography,
} from "antd"

import type { TableColumnsType } from "antd"

import { HistoryOutlined, ReloadOutlined } from "@ant-design/icons"

import {
  api,
  useApiData,
  type AcceptedFactor,
  type FactorRunSummary,
  type PoolInfo,
} from "../../api/client"

import {
  asNumber,
  fmtInteger,
  fmtNumber,
  fmtPercent,
  segmentOf,
} from "./metrics"

import { confirmationRow } from "./confirmation"

import { RunConfirmation } from "./RunConfirmation"
import {
  FactorExpression,
  FactorTableSkeleton,
  FactorText,
  factorTableY,
} from "../factor-library/FactorDisplay"

const { Text } = Typography

const fmtDuration = (seconds: number | null | undefined): string => {
  if (
    seconds === null ||
    seconds === undefined ||
    !Number.isFinite(Number(seconds))
  )
    return "—"

  const total = Math.max(0, Math.round(Number(seconds)))

  if (total < 60) return `${total} 秒`

  const minutes = Math.floor(total / 60)

  if (minutes < 60) return `${minutes} 分 ${total % 60} 秒`

  return `${Math.floor(minutes / 60)} 时 ${minutes % 60} 分`
}

const fmtDateTime = (value: string | null | undefined): string =>
  value ? String(value).replace("T", " ").slice(0, 19) : "—"

const splitDaysLabel = (run: FactorRunSummary): string =>
  run.split_days
    ? Object.entries(run.split_days)
        .map(([name, days]) => `${name} ${days}`)
        .join(" · ")
    : "—"

const storageLabel = (storage?: string | null): string => {
  if (storage === "mysql+local") return "MySQL+本地"

  if (storage === "mysql") return "MySQL"

  return "本地"
}

/** 候选因子与确认结果分别展示；测试集只由独立确认任务评估。 */

function RunFactorPreview({
  runId,
  onConfirmed,
  libraryView,
}: {
  runId: string
  onConfirmed: () => void
  libraryView?: boolean
}) {
  const detailApi = useApiData(() => api.factorRun(runId), [runId])

  const confirmed = detailApi.data?.confirmed_factors ?? []

  const historical = detailApi.data?.historical_factors ?? []

  const factors = [
    ...(detailApi.data?.candidate_factors ?? []).map((factor) =>
      confirmationRow(factor, detailApi.data),
    ),

    ...historical.map((factor) => ({
      ...factor,
      phase: "historical",
      confirmationText: "旧规则接受，未按当前门槛确认",
    })),
  ]

  const columns: TableColumnsType<AcceptedFactor & {
    phase: string
    confirmationText: string
  }> = [
    {
      title: "状态",
      width: 110,
      render: (_, record) => (
        <Tag
          color={
            record.phase === "confirmed"
              ? "green"
              : record.phase === "historical"
                ? "default"
                : "blue"
          }
        >
          {record.phase === "confirmed"
            ? "合格因子"
            : record.phase === "historical"
              ? "旧规则接受"
              : "候选因子"}
        </Tag>
      ),
    },

    {
      title: "表达式",
      dataIndex: "expression",
      width: 300,

      render: (value: string) => libraryView ? (
        <Text className="factor-history-expression" copyable={{ text: value }}>
          <FactorExpression value={value} as="code" />
        </Text>
      ) : (
        <Text code copyable>
          {value}
        </Text>
      ),
    },

    {
      title: "Score",
      dataIndex: "score",
      width: 80,
      align: "right",

      sorter: (a, b) => asNumber(a.score) - asNumber(b.score),

      render: (value: number | null) => fmtNumber(value),
    },

    {
      title: "训练 IC",
      width: 85,
      align: "right",
      render: (_, record) => fmtNumber(segmentOf(record, "train")?.ic),
    },

    {
      title: "验证 IC",
      width: 85,
      align: "right",
      render: (_, record) => fmtNumber(segmentOf(record, "valid")?.ic),
    },

    {
      title: "测试 IC",
      width: 85,
      align: "right",
      render: (_, record) => fmtNumber(segmentOf(record, "test")?.ic),
    },

    {
      title: "测试 RankIC",
      width: 100,
      align: "right",
      render: (_, record) => fmtNumber(segmentOf(record, "test")?.rank_ic),
    },

    {
      title: "测试 ICIR",
      width: 100,
      align: "right",
      render: (_, record) => fmtNumber(segmentOf(record, "test")?.icir),
    },

    {
      title: "测试覆盖率",
      width: 100,
      align: "right",
      render: (_, record) => fmtPercent(segmentOf(record, "test")?.coverage),
    },

    {
      title: "测试有效天数",
      width: 110,
      align: "right",
      render: (_, record) => fmtInteger(segmentOf(record, "test")?.valid_days),
    },

    { title: "检验结果", dataIndex: "confirmationText", width: 260 },

    {
      title: "训练 ICIR",
      width: 100,
      align: "right",
      render: (_, record) => fmtNumber(segmentOf(record, "train")?.icir, 2),
    },

    {
      title: "覆盖率",
      width: 90,
      align: "right",
      render: (_, record) => fmtPercent(segmentOf(record, "train")?.coverage),
    },
  ]

  const runDetail = detailApi.data?.run_id === runId ? detailApi.data : null

  if (detailApi.loading && !runDetail) {
    if (libraryView) return <FactorTableSkeleton />
    return (
      <Spin size="small" tip="读取已存储的因子…">
        <div style={{ height: 48 }} />
      </Spin>
    )
  }

  if (detailApi.error) {
    return (
      <Alert
        type="warning"
        showIcon
        message="读取运行因子失败"
        description={detailApi.error}
      />
    )
  }

  if (!runDetail || factors.length === 0) {
    return (
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description="本次运行没有候选因子"
      />
    )
  }

  return (
    <Space direction="vertical" size={8} className="full-width">
      <Text type="secondary">
        候选因子 {factors.length - historical.length} 个 · 合格{" "}
        {confirmed.length} 个 · 旧规则接受 {historical.length} 个
        {detailApi.data?.local_available === false
          ? "（来自 MySQL factors 表）"
          : "（candidate / confirmed 两阶段记录）"}
      </Text>
      {historical.length > 0 && (
        <Alert
          type="info"
          showIcon
          message="历史因子仅按旧规则接受，未按当前质量门槛及测试集确认，不计入当前候选或合格因子。"
        />
      )}
      <RunConfirmation
        key={runId}
        run={runDetail}
        onComplete={() => {
          detailApi.reload()
          onConfirmed()
        }}
      />
      <Table
        rowKey="factor_id"
        size="small"
        columns={columns}
        dataSource={factors}
        pagination={{ pageSize: 5, showSizeChanger: false }}
        scroll={{ x: 1750, y: libraryView ? factorTableY : undefined }}
      />
    </Space>
  )
}

export function FactorRunHistory({
  pools,
  onOpenFactors,
  onOpenRun,
  onConfirmed,
  libraryView,
}: {
  pools: PoolInfo[]

  onOpenFactors: (run: FactorRunSummary) => void

  onOpenRun: (runId: string) => void

  onConfirmed: () => void
  libraryView?: boolean
}) {
  const historyApi = useApiData(api.factorRuns)
  const showSkeleton = libraryView && historyApi.loading && !historyApi.data

  const [historyPool, setHistoryPool] = useState("all")

  const [historyDevice, setHistoryDevice] = useState("all")

  const [historySearch, setHistorySearch] = useState("")

  // 运行历史：MySQL 元数据 + 本地目录合并后的记录，可按股票池 / 设备 / 关键词过滤。

  const historyRuns = useMemo(
    () => historyApi.data?.runs ?? [],
    [historyApi.data],
  )

  const poolNameById = useMemo(
    () => new Map(pools.map((pool) => [pool.pool_id, pool.name])),

    [pools],
  )

  const historyPoolOptions = useMemo(() => {
    const ids = new Set<string>()

    historyRuns.forEach((run) => {
      if (run.pool_id) ids.add(String(run.pool_id))
    })

    return [...ids].sort().map((id) => ({
      value: id,

      label: poolNameById.has(id) ? `${poolNameById.get(id)} · ${id}` : id,
    }))
  }, [historyRuns, poolNameById])

  const filteredHistoryRuns = useMemo(() => {
    const keyword = historySearch.trim().toLowerCase()

    return historyRuns.filter((run) => {
      if (historyPool !== "all" && String(run.pool_id ?? "") !== historyPool)
        return false

      if (historyDevice === "unknown" && run.device) return false

      if (
        historyDevice !== "all" &&
        historyDevice !== "unknown" &&
        String(run.device ?? "") !== historyDevice
      )
        return false

      if (!keyword) return true

      const poolName = poolNameById.get(String(run.pool_id ?? "")) ?? ""

      return `${run.run_id} ${run.run_name ?? ""} ${run.pool_id ?? ""} ${poolName}`
        .toLowerCase()
        .includes(keyword)
    })
  }, [historyRuns, historyPool, historyDevice, historySearch, poolNameById])

  const historyColumns: TableColumnsType<FactorRunSummary> = [
    {
      title: "完成时间",
      dataIndex: "created_at",
      width: 160,

      render: (value: string | null) => fmtDateTime(value),
    },

    {
      title: "运行名称",
      dataIndex: "run_name",
      width: 170,
      ellipsis: true,

      render: (value: string | null, record) =>
        libraryView
          ? <FactorText value={value || record.run_id} />
          : value || <Text type="secondary">{record.run_id}</Text>,
    },

    {
      title: "股票池",
      dataIndex: "pool_id",
      width: 200,
      ellipsis: true,

      render: (value: string | null) => {
        const id = String(value ?? "")

        const name = poolNameById.get(id)

        return name ? <span title={id}>{name}</span> : id || "—"
      },
    },

    {
      title: "设备",
      dataIndex: "device",
      width: 80,

      render: (value: string | null) => {
        const device = String(value ?? "").toLowerCase()

        if (!device) return <Tag>未知</Tag>

        return (
          <Tag color={device === "cuda" ? "green" : "blue"}>
            {device.toUpperCase()}
          </Tag>
        )
      },
    },

    {
      title: "训练时长",
      dataIndex: "training_seconds",
      width: 120,
      align: "right",

      sorter: (a, b) =>
        asNumber(a.training_seconds ?? a.duration_seconds) -
        asNumber(b.training_seconds ?? b.duration_seconds),

      render: (value: number | null, record) =>
        value === null || value === undefined ? (
          <span title="历史运行未单独记录纯训练耗时，显示任务总耗时">
            {fmtDuration(record.duration_seconds)}（总）
          </span>
        ) : (
          fmtDuration(value)
        ),
    },

    {
      title: "状态",
      dataIndex: "target_reached",
      width: 100,

      render: (value: boolean | null, record) =>
        value ? (
          <Tag color="green">已达标</Tag>
        ) : record.attempts_exhausted ? (
          <Tag color="orange">次数耗尽</Tag>
        ) : (
          <Tag>未达标</Tag>
        ),
    },

    {
      title: "尝试",
      dataIndex: "attempts",
      width: 80,
      align: "right",

      sorter: (a, b) => asNumber(a.attempts) - asNumber(b.attempts),

      render: (value: number | null) => fmtInteger(value),
    },

    {
      title: "合格因子",
      dataIndex: "confirmed_count",
      width: 80,
      align: "right",
      render: (value) => value ?? 0,
    },

    {
      title: "候选因子",
      dataIndex: "candidate_count",
      width: 80,
      align: "right",

      sorter: (a, b) =>
        asNumber(a.candidate_count) - asNumber(b.candidate_count),

      render: (value: number | null) => fmtInteger(value),
    },

    {
      title: "目标",
      dataIndex: "target_factor_count",
      width: 70,
      align: "right",

      render: (value: number | null) =>
        value === null || value === undefined ? "—" : value,
    },

    {
      title: "Rollout",
      dataIndex: "rollout_timesteps",
      width: 90,
      align: "right",

      render: (value: number | null) =>
        value === null || value === undefined ? "—" : value,
    },

    {
      title: "Seed",
      dataIndex: "seed",
      width: 70,
      align: "right",

      render: (value: number | null) =>
        value === null || value === undefined ? "—" : value,
    },

    {
      title: "来源",
      dataIndex: "storage",
      width: 100,

      render: (value: string | null) => (
        <Tag
          color={String(value ?? "").includes("mysql") ? "geekblue" : "default"}
        >
          {storageLabel(value)}
        </Tag>
      ),
    },
  ]

  return (
    <Card
      title={
        <Space>
          <HistoryOutlined />
          运行历史（MySQL）
        </Space>
      }
      className={libraryView ? "data-card factor-history-card" : "data-card"}
      extra={
        <Space wrap>
          <Select
            size="small"
            value={historyPool}
            onChange={setHistoryPool}
            options={[
              { value: "all", label: "全部股票池" },
              ...historyPoolOptions,
            ]}
            style={{ minWidth: 180 }}
          />
          <Select
            size="small"
            value={historyDevice}
            onChange={setHistoryDevice}
            options={[
              { value: "all", label: "全部设备" },

              { value: "cuda", label: "CUDA" },

              { value: "cpu", label: "CPU" },

              { value: "unknown", label: "未知" },
            ]}
            style={{ minWidth: 100 }}
          />
          <Input.Search
            size="small"
            allowClear
            value={historySearch}
            onChange={(event) => setHistorySearch(event.target.value)}
            placeholder="搜索 run / 股票池"
            style={{ width: 200 }}
          />
          <Button
            size="small"
            icon={<ReloadOutlined />}
            onClick={historyApi.reload}
            loading={historyApi.loading}
          >
            刷新
          </Button>
        </Space>
      }
    >
      {historyApi.error ? (
        <Alert
          type="warning"
          showIcon
          message="运行历史加载失败"
          description={historyApi.error}
          action={
            <Button size="small" onClick={historyApi.reload}>
              重试
            </Button>
          }
        />
      ) : (
        <>
          {historyApi.data?.source === "local" && (
            <Alert
              type="warning"
              showIcon
              className="note-action"
              message="MySQL 暂不可用，当前仅显示本地运行记录"
              description={historyApi.data.mysql_error ?? undefined}
            />
          )}
          <Text type="secondary">
            共 {historyRuns.length} 次运行
            {filteredHistoryRuns.length !== historyRuns.length
              ? `，筛选后 ${filteredHistoryRuns.length} 次`
              : ""}
            ；训练时长、运行设备与超参数写入 MySQL，展开行可查看明细。
          </Text>
          {showSkeleton && <FactorTableSkeleton />}
          <div className="factor-history-viewport" hidden={showSkeleton}>
            <Table
              rowKey="run_id"
              size="small"
              className="note-action"
              loading={historyApi.loading}
              columns={historyColumns}
              dataSource={filteredHistoryRuns}
              pagination={{ pageSize: 8, showSizeChanger: false }}
              scroll={{ x: 1250, y: libraryView ? factorTableY : undefined }}
              locale={{ emptyText: <Empty description="还没有因子生成记录" /> }}
              expandable={{
                expandedRowRender: (run) => (
                  <Space
                    direction="vertical"
                    size={12}
                    className="full-width factor-history-details"
                  >
                    <Descriptions
                      size="small"
                      column={3}
                      items={[
                        {
                          key: "run",
                          label: "run_id",
                          children: (
                            <Text code copyable>
                              {run.run_id}
                            </Text>
                          ),
                        },

                        {
                          key: "job",
                          label: "任务 ID",
                          children: run.job_id || "—",
                        },

                        {
                          key: "time",
                          label: "开始 / 结束",

                          children: `${fmtDateTime(run.started_at)} ~ ${fmtDateTime(run.finished_at ?? run.created_at)}`,
                        },

                        {
                          key: "duration",
                          label: "总耗时（含准备）",
                          children: fmtDuration(run.duration_seconds),
                        },

                        {
                          key: "training",
                          label: "训练耗时",
                          children: fmtDuration(run.training_seconds),
                        },

                        {
                          key: "timesteps",
                          label: "训练步数",
                          children: fmtInteger(run.timesteps),
                        },

                        {
                          key: "horizon",
                          label: "持有期 horizon",
                          children: run.target_horizon ?? "—",
                        },

                        {
                          key: "backtrack",
                          label: "回溯 / 未来天数",

                          children: `${run.max_backtrack_days ?? "—"} / ${run.max_future_days ?? "—"}`,
                        },

                        {
                          key: "split",
                          label: "切分交易日",
                          children: splitDaysLabel(run),
                        },

                        {
                          key: "fields",
                          label: "字段数",
                          children: run.fields?.length ?? "—",
                        },

                        {
                          key: "operators",
                          label: "算子数",

                          children:
                            run.operators?.length ??
                            (run.operator_mode === "all" ? "全部" : "—"),
                        },

                        {
                          key: "stocks",
                          label: "股票数",
                          children: run.n_stocks ?? "—",
                        },

                        {
                          key: "quality",
                          label: "质量阈值",
                          span: 3,

                          children: run.hyperparameters?.quality ? (
                            <Text code>
                              {JSON.stringify(run.hyperparameters.quality)}
                            </Text>
                          ) : (
                            "—"
                          ),
                        },
                      ]}
                    />
                    <Divider style={{ margin: "4px 0" }} />
                    <Space wrap>
                      <Button size="small" onClick={() => onOpenFactors(run)}>
                        查看批次因子
                      </Button>
                      <Button
                        size="small"
                        onClick={() => onOpenRun(run.run_id)}
                      >
                        查看运行结果
                      </Button>
                    </Space>
                    <RunFactorPreview
                      runId={run.run_id}
                      libraryView={libraryView}
                      onConfirmed={() => {
                        historyApi.reload()

                        onConfirmed()
                      }}
                    />
                  </Space>
                ),
              }}
            />
          </div>
        </>
      )}
    </Card>
  )
}
