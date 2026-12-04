import { useEffect, useState } from "react"

import {
  Alert,
  App,
  Button,
  Flex,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from "antd"

import type { PoolInfo } from "../../api/client"

import { useApiData, useJobPolling } from "../../shared/api/base"

import { fetchLibrary, startAdmission } from "./api"

import { FactorStatistics } from "./FactorStatistics"

import type { AdmissionDecision, Factor } from "./api"

const labels = { pending: "待处理", admitted: "已入库", rejected: "已拒绝" }

const identity = (row: Factor) => JSON.stringify([row.run_id, row.factor_id])

function Decision({ value }: { value?: AdmissionDecision }) {
  if (!value) return <Tag>待处理</Tag>

  return (
    <Space direction="vertical" size={2}>
      <span>
        <Tag
          color={
            value.status === "admitted"
              ? "green"
              : value.status === "rejected"
                ? "red"
                : "default"
          }
        >
          {labels[value.status]}
        </Tag>
        {value.reason}
      </span>
      {value.representative && (
        <Typography.Text type="secondary">
          代表因子 {value.representative.join(" / ")}
        </Typography.Text>
      )}
      {value.correlation != null && (
        <Typography.Text type="secondary">
          相关性 {value.correlation.toFixed(4)} · {value.usable_days}{" "}
          个共同有效交易日
        </Typography.Text>
      )}
      {value.start && (
        <Typography.Text type="secondary">
          {value.start} 至 {value.end} · 阈值 {value.threshold} ·{" "}
          {value.computed_at?.replace("T", " ")}
        </Typography.Text>
      )}
    </Space>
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
    <Space direction="vertical" size={12} className="full-width">
      <FactorStatistics
        loading={list.loading}
        items={[
          { title: "合格因子总数", value: statistics?.total },

          { title: "待处理", value: statistics?.pending },

          { title: "已入库", value: statistics?.admitted },

          { title: "已拒绝", value: statistics?.rejected },
        ]}
      />
      {!list.loading && pendingCount > 0 && (
        <Alert
          type="warning"
          showIcon
          message={`处理提醒：当前范围内有 ${pendingCount.toLocaleString("zh-CN")} 个合格因子待处理`}
          description="可选择同一股票池的待处理因子，发起相关性分析并入库。"
          action={status !== "pending" && (
            <Button size="small" disabled={busy} onClick={() => {
              setStatus("pending")
              setSelected([])
              setPage(1)
            }}>查看待处理</Button>
          )}
        />
      )}
      <Flex gap={8} wrap>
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

            ...Object.entries(labels).map(([value, label]) => ({
              value,

              label,
            })),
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
          type="primary"
          disabled={!pool || !selected.length || busy}
          onClick={submit}
        >
          相关性分析并入库{selected.length ? `（${selected.length}）` : ""}
        </Button>
        <Button disabled={busy} onClick={() => {
          setPool(undefined)
          setBatch(undefined)
          setStatus("")
          setSelected([])
          setPage(1)
        }}>重置筛选</Button>
        <Button onClick={reload}>刷新</Button>
      </Flex>
      {list.error && <Alert type="error" showIcon message={list.error} />}
      {!list.loading && list.data && !list.error && !statistics && (
        <Alert showIcon type="warning" message="当前接口未返回统计数据，请确认后端已更新。" />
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
      <Table<Factor>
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
        scroll={{ x: 1180 }}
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

            render: (_, r) => r.name || r.factor_id,

            width: 155,
          },

          {
            title: "表达式",

            dataIndex: "expression",

            ellipsis: true,

            width: 250,
          },

          {
            title: "股票池",

            dataIndex: "pool_id",

            render: (v) => names.get(v) || v,
          },

          { title: "主类别", dataIndex: "category" },

          { title: "选股偏好", dataIndex: "preference" },

          {
            title: "来源批次",

            dataIndex: "run_id",

            ellipsis: true,

            width: 160,
          },

          {
            title: "生成时间",

            dataIndex: "created_at",

            render: (v) => v?.replace("T", " ") || "—",
          },

          {
            title: "入库状态",

            render: (_, r) => <Decision value={r.admission} />,

            width: 300,
          },
        ]}
      />
    </Space>
  )
}
