import { useEffect, useState } from "react"

import {
  DatabaseOutlined,
  FilterOutlined,
  PieChartOutlined,
  ReloadOutlined,
} from "@ant-design/icons"

import { Alert, App, Button, Flex, Select, Table, Tag, Tooltip } from "antd"

import type { PoolInfo } from "../../api/client"

import { useApiData, useJobPolling } from "../../shared/api/base"

import { fetchLibrary, startAdmission } from "./api"

import {
  AdmissionDistribution,
  admissionStatuses,
  admissionStatusOrder,
  FactorStatistics,
  factorRate,
} from "./FactorStatistics"

import {
  FactorCategory,
  FactorExpression,
  FactorTableSkeleton,
  FactorText,
  factorTableY,
} from "./FactorDisplay"

import type { AdmissionDecision, Factor } from "./api"

const identity = (row: Factor) => JSON.stringify([row.run_id, row.factor_id])

function Decision({ value }: { value?: AdmissionDecision }) {
  const { label, tone, icon } = admissionStatuses[value?.status ?? "pending"]

  const details = value && (
    <dl className="factor-decision-details">
      <dt>判定原因</dt>
      <dd>{value.reason}</dd>
      {value.representative && (
        <>
          <dt>代表因子</dt>
          <dd>{value.representative.join(" / ")}</dd>
        </>
      )}
      {value.usable_days != null && (
        <>
          <dt>共同有效交易日</dt>
          <dd>{value.usable_days} 日</dd>
        </>
      )}
      {value.start && (
        <>
          <dt>检查区间</dt>
          <dd>
            {value.start} 至 {value.end ?? "—"}
          </dd>
        </>
      )}
      {value.threshold != null && (
        <>
          <dt>相关性阈值</dt>
          <dd>{value.threshold}</dd>
        </>
      )}
      {value.computed_at && (
        <>
          <dt>处理时间</dt>
          <dd>{value.computed_at.replace("T", " ")}</dd>
        </>
      )}
    </dl>
  )

  return (
    <Tooltip title={details} trigger={["hover", "focus"]}>
      <div className="factor-inline-detail" tabIndex={value ? 0 : undefined}>
        <Tag icon={icon} className={`factor-tag factor-tone-${tone}`}>
          {label}
        </Tag>
        {value?.reason && (
          <span className="factor-ellipsis factor-muted">{value.reason}</span>
        )}
      </div>
    </Tooltip>
  )
}

function Correlation({ value }: { value?: AdmissionDecision }) {
  const correlation = value?.correlation

  if (correlation == null || !Number.isFinite(correlation))
    return <span className="factor-muted">—</span>

  const threshold = value?.threshold

  const width = Math.min(100, Math.max(0, correlation * 100))

  const marker =
    threshold != null ? Math.min(100, Math.max(0, threshold * 100)) : null

  const label = `相关性 ${correlation.toFixed(4)}${
    threshold != null ? `，阈值 ${threshold}` : ""
  }`

  return (
    <Tooltip title={label} trigger={["hover", "focus"]}>
      <div
        className={`factor-correlation factor-tone-${
          threshold != null && correlation >= threshold ? "rose" : "blue"
        }`}
        tabIndex={0}
        aria-label={label}
      >
        <span className="factor-correlation-track" aria-hidden="true">
          <span
            className="factor-correlation-fill"
            style={{ width: `${width}%` }}
          />
          {marker != null && (
            <span
              className="factor-correlation-threshold"
              style={{ left: `${marker}%` }}
            />
          )}
        </span>
        <span>{correlation.toFixed(4)}</span>
      </div>
    </Tooltip>
  )
}

export function FactorAdmissionPage({
  pools,

  initialPool,

  initialJob,

  initialRun,

  onChanged,
}: {
  pools: PoolInfo[]

  initialPool?: string

  initialJob?: string

  initialRun?: string

  onChanged: () => void
}) {
  const { message } = App.useApp()

  const [pool, setPool] = useState(initialPool)

  const [batch, setBatch] = useState(initialRun)

  const [status, setStatus] = useState("")

  const [page, setPage] = useState(1)

  const [selected, setSelected] = useState<string[]>([])

  const [jobId, setJobId] = useState<string | null>(initialJob ?? null)

  const [posting, setPosting] = useState(false)

  const { job, error } = useJobPolling(jobId)

  const list = useApiData(
    () =>
      fetchLibrary({
        pool_id: pool,

        run_id: batch,

        scope: "admission",

        status,

        q: "",

        offset: (page - 1) * 20,

        limit: 20,
      }),

    [pool, batch, status, page],
  )

  const statistics = list.error ? undefined : list.data?.statistics

  const pendingCount = statistics?.pending ?? 0

  const reload = list.reload

  useEffect(() => {
    if (!jobId) return

    if (
      error ||
      (job?.job_id === jobId && ["failed", "missing"].includes(job.status))
    ) {
      message.error(error || job?.message || "因子入库任务失败")
    } else if (job?.job_id === jobId && job.status === "finished") {
      const result = job.result

      if (result?.mode !== "preview") {
        message.success(
          `已入库 ${result?.admitted ?? 0}，已拒绝 ${result?.rejected ?? 0}，待处理 ${result?.pending ?? 0}`,
        )
      }

      if (typeof result?.pool_id === "string") setPool(result.pool_id)

      setSelected([])

      setPage(1)

      onChanged()
    } else return

    setJobId(null)

    reload()
  }, [jobId, job, error, message, reload, onChanged])

  const submit = async () => {
    if (!pool) return

    setPosting(true)

    try {
      const result = await startAdmission(
        pool,

        selected.map((v) => JSON.parse(v)),
      )

      setJobId(result.job_id)
    } catch (error) {
      message.error(error instanceof Error ? error.message : "提交任务失败")
    } finally {
      setPosting(false)
    }
  }

  const busy = posting || !!jobId

  const names = new Map(pools.map((p) => [p.pool_id, p.name]))

  if (initialPool && !names.has(initialPool))
    names.set(initialPool, initialPool)

  for (const r of list.data?.runs ?? [])
    if (r.pool_id && !names.has(r.pool_id)) names.set(r.pool_id, r.pool_id)

  return (
    <div className="factor-tab-content">
      <FactorStatistics
        loading={list.loading}
        items={[
          {
            title: "合格因子总数",
            value: statistics?.total,
            icon: <DatabaseOutlined />,
          },

          ...admissionStatusOrder.map((status) => ({
            title: admissionStatuses[status].label,

            value: statistics?.[status],

            icon: admissionStatuses[status].icon,

            tone: admissionStatuses[status].tone,
          })),

          {
            title: "入库率",
            value: factorRate(statistics?.admitted, statistics?.total),
            icon: <PieChartOutlined />,
            percent: true,
            hint: "已入库 / 合格因子总数",
          },
        ]}
      />
      <AdmissionDistribution
        counts={statistics ?? {}}
        total={statistics?.total}
      />
      {!list.loading && pendingCount > 0 && (
        <Alert
          type="warning"
          showIcon
          message={`处理提醒：当前范围内有 ${pendingCount.toLocaleString("zh-CN")} 个合格因子待处理`}
          description="可选择同一股票池的待处理因子，发起相关性筛选入库。"
          action={
            status !== "pending" && (
              <Button
                size="small"
                disabled={busy}
                onClick={() => {
                  setStatus("pending")

                  setSelected([])

                  setPage(1)
                }}
              >
                查看待处理
              </Button>
            )
          }
        />
      )}
      {list.error && <Alert type="error" showIcon message={list.error} />}
      {!list.loading && list.data && !list.error && !statistics && (
        <Alert
          showIcon
          type="warning"
          message="当前接口未返回统计数据，请确认后端已更新。"
        />
      )}
      {list.data?.warnings.map((w) => (
        <Alert key={w} type="warning" message={w} />
      ))}
      {jobId && (
        <Alert
          type="info"
          showIcon
          message={`入库任务 ${jobId}`}
          description={
            job?.progress
              ? `已分析 ${job.progress.completed ?? 0} / ${job.progress.total ?? 0}`
              : "等待后台任务处理"
          }
        />
      )}
      <div className="factor-surface">
        <Flex
          gap={10}
          align="center"
          wrap
          className="factor-toolbar"
          aria-label="筛选条件"
        >
          <span className="factor-toolbar-label">
            <FilterOutlined /> 筛选条件
          </span>
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder="全部股票池"
            value={pool}
            style={{ width: 200 }}
            disabled={busy}
            options={[...names].map(([value, label]) => ({ value, label }))}
            onChange={(value) => {
              setPool(value)

              setBatch(undefined)

              setSelected([])

              setPage(1)
            }}
          />
          <Select
            value={status}
            style={{ width: 130 }}
            options={[
              { value: "", label: "全部状态" },

              ...Object.entries(admissionStatuses).map(
                ([value, { label }]) => ({
                  value,

                  label,
                }),
              ),
            ]}
            onChange={(value) => {
              setStatus(value)

              setSelected([])

              setPage(1)
            }}
          />
          <Select
            allowClear
            showSearch
            placeholder="全部来源批次"
            value={batch}
            style={{ width: 240 }}
            options={(list.data?.runs ?? []).map((r) => ({
              value: r.run_id,

              label: r.run_id,
            }))}
            onChange={(value) => {
              setBatch(value)

              setSelected([])

              setPage(1)
            }}
          />
          <Button
            disabled={busy}
            onClick={() => {
              setPool(undefined)

              setBatch(undefined)

              setStatus("")

              setSelected([])

              setPage(1)
            }}
          >
            重置筛选
          </Button>
        </Flex>
        <Flex
          gap={10}
          align="center"
          wrap
          justify="space-between"
          className="factor-toolbar factor-actions"
          aria-label="入库操作"
        >
          <Button
            type="primary"
            disabled={!pool || !selected.length || busy}
            loading={busy}
            onClick={submit}
          >
            相关性筛选入库{selected.length ? `（${selected.length}）` : ""}
          </Button>
          <Button
            icon={<ReloadOutlined />}
            onClick={reload}
            loading={list.loading}
          >
            刷新
          </Button>
        </Flex>
        {list.loading && !list.data ? (
          <FactorTableSkeleton />
        ) : (
          <Table<Factor>
            className="factor-table"
            size="middle"
            tableLayout="fixed"
            rowKey={identity}
            loading={list.loading}
            dataSource={list.data?.rows}
            rowSelection={
              pool
                ? {
                    preserveSelectedRowKeys: true,

                    selectedRowKeys: selected,

                    onChange: (keys) => setSelected(keys.map(String)),

                    getCheckboxProps: (row) => ({
                      disabled:
                        busy ||
                        row.pool_id !== pool ||
                        row.admission?.status !== "pending",
                    }),
                  }
                : undefined
            }
            scroll={{ x: 1430, y: factorTableY }}
            pagination={{
              current: page,

              pageSize: 20,

              total: list.data?.total ?? 0,

              showSizeChanger: false,

              onChange: setPage,
            }}
            columns={[
              {
                title: "因子名称",

                render: (_, r) => <FactorText value={r.name || r.factor_id} />,

                width: 155,
              },

              {
                title: "表达式",

                dataIndex: "expression",

                width: 250,

                render: (value) => <FactorExpression value={value} />,
              },

              {
                title: "股票池",

                dataIndex: "pool_id",

                render: (v) => <FactorText value={names.get(v) || v} />,

                width: 120,
              },

              {
                title: "主类别",
                dataIndex: "category",
                width: 125,
                render: (value) => <FactorCategory value={value} />,
              },

              {
                title: "选股偏好",
                dataIndex: "preference",
                width: 170,
                render: (value) => <FactorText value={value} />,
              },

              {
                title: "来源批次",

                dataIndex: "run_id",

                width: 160,

                render: (value) => <FactorText value={value} />,
              },

              {
                title: "生成时间",

                dataIndex: "created_at",

                width: 164,

                render: (v) => <FactorText value={v?.replace("T", " ")} />,
              },

              {
                title: "入库状态",

                render: (_, r) => <Decision value={r.admission} />,

                width: 210,
              },

              {
                title: "相关性",

                width: 146,

                align: "right",

                render: (_, row) => <Correlation value={row.admission} />,
              },
            ]}
          />
        )}
      </div>
    </div>
  )
}
