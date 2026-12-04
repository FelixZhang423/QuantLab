import { FactorAdmissionPage } from "./FactorAdmissionPage"
import { FactorStatistics } from "./FactorStatistics"

import { useEffect, useState } from "react"

import {
  Alert,
  App,
  Button,
  Card,
  Descriptions,
  Drawer,
  Flex,
  Input,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
} from "antd"

import { api } from "../../api/client"

import { FactorRunHistory } from "../factor-generation/FactorRunHistory"

import { categoryExamples } from "./categoryExamples"

import type { PageNav } from "../../app/navigation"

import { useApiData, useJobPolling } from "../../shared/api/base"

import {
  fetchLibrary,
  saveFactorReview,
  startInterpretationBackfill,
} from "./api"

import type { Category, Factor, FactorReview } from "./api"

const directionLabel = (value: number) =>
  value === 1 ? "正向" : value === -1 ? "反向" : "依据不足"

const timeLabel = (value?: string) =>
  value?.replace("T", " ").slice(0, 19) || "—"

const icLabel = (value: number | null) =>
  value == null ? "—" : value.toFixed(4)

const emptyReview: FactorReview = {
  name: "",

  category: "",

  preference: "",

  calculation: "",

  economic_meaning: "",
}

export function FactorLibraryPage({
  navigate,

  initialTab,
}: {
  navigate: PageNav

  initialTab?: string
}) {
  const { message } = App.useApp()

  const admissionJob = initialTab?.startsWith("admission:") ? initialTab.slice("admission:".length) : undefined
  const [tab, setTab] = useState(admissionJob ? "admission" : initialTab === "runs" ? "runs" : "factors")

  const [pool, setPool] = useState<string>()

  const [batch, setBatch] = useState<string>()

  const [historyRun, setHistoryRun] = useState<{
    runId: string
    poolId?: string
  }>()

  const [category, setCategory] = useState<string>()

  const [query, setQuery] = useState("")

  const [search, setSearch] = useState("")

  const [page, setPage] = useState(1)

  const [pageSize, setPageSize] = useState(20)

  const [selected, setSelected] = useState<Factor[]>([])

  const [detail, setDetail] = useState<Factor>()

  const [review, setReview] = useState(emptyReview)

  const [saving, setSaving] = useState(false)

  const [submitting, setSubmitting] = useState(false)

  const [jobId, setJobId] = useState<string | null>(null)

  const { job, error: jobError } = useJobPolling(jobId)

  const pools = useApiData(api.pools)

  const library = useApiData(
    () =>
      fetchLibrary({
        pool_id: pool,

        run_id: batch,

        category,

        scope: "official",

        q: query,

        offset: (page - 1) * pageSize,

        limit: pageSize,
      }),

    [pool, batch, category, query, page, pageSize],
  )

  const reload = library.reload

  useEffect(() => {
    if (!jobId) return

    if (jobError) {
      message.error(jobError)
    } else if (
      job?.job_id !== jobId ||
      job.status === "queued" ||
      job.status === "running"
    ) {
      return
    } else if (job.status === "finished") {
      const completed = Number(job.result?.completed ?? 0)

      const pending = Number(job.result?.pending ?? 0)

      const warnings = job.result?.warnings

      if (pending || (Array.isArray(warnings) && warnings.length)) {
        message.warning(`已补齐 ${completed} 个解读，部分因子仍待解读或读取。`)
      } else {
        message.success(
          completed
            ? `已补齐 ${completed} 个因子解读`
            : "当前范围内没有可补齐的解读",
        )
      }
    } else {
      message.error(job.message || "因子解读任务未完成")
    }

    setJobId(null)

    reload()
  }, [job, jobError, jobId, message, reload])

  const data = library.data
  const statistics = library.error ? undefined : data?.statistics
  const resetFilters = () => {
    setPool(undefined)
    setCategory(undefined)
    setBatch(undefined)
    setSearch("")
    setQuery("")
    setSelected([])
    setPage(1)
  }

  const runs = data?.runs ?? []

  const categories =
    data?.categories.map((c) => ({ value: c.name, label: c.name })) ?? []

  const names = new Map(
    pools.data?.pools.map((p) => [p.pool_id, p.name || p.pool_id]),
  )

  for (const run of runs)
    if (run.pool_id && !names.has(run.pool_id))
      names.set(run.pool_id, run.pool_id)

  const openFactor = (row: Factor) => {
    setDetail(row)

    const { name, category, preference, calculation, economic_meaning } = row

    setReview({ name, category, preference, calculation, economic_meaning })
  }

  const save = async () => {
    if (!detail) return

    setSaving(true)

    try {
      await saveFactorReview(detail, review)

      message.success("已保存因子复核")

      setDetail(undefined)

      reload()
    } catch (error) {
      message.error(error instanceof Error ? error.message : "保存失败")
    } finally {
      setSaving(false)
    }
  }

  const backfill = async () => {
    setSubmitting(true)

    try {
      const result = await startInterpretationBackfill(pool)

      setJobId(result.job_id)
    } catch (error) {
      message.error(error instanceof Error ? error.message : "提交解读任务失败")
    } finally {
      setSubmitting(false)
    }
  }

  const useSelected = (target: "composition" | "factor_backtest") => {
    const poolIds = new Set(selected.map((row) => row.pool_id))

    const runIds = [...new Set(selected.map((row) => row.run_id))]

    const factorIds = selected.map((row) => row.factor_id)

    if (!selected.length || poolIds.size !== 1)
      return message.warning("请勾选同一股票池的合格因子")

    if (selected.some((row) => !row.local_available))
      return message.warning(
        "所选因子的运行产物仅在数据库存档，请在保存运行目录的实例执行",
      )

    if (target === "factor_backtest" && runIds.length !== 1)
      return message.warning("批量回测需要同一来源批次")

    if (new Set(factorIds).size !== factorIds.length)
      return message.warning("所选批次含同编号因子，请保留一个来源")

    navigate(
      target,

      undefined,

      JSON.stringify({ poolId: selected[0].pool_id, runIds, factorIds }),
    )
  }

  const showBatch = (id: string) => navigate("factor_generation", undefined, id)

  const batchLink = (id: string) => (
    <Button type="link" size="small" onClick={() => showBatch(id)}>
      {id}
    </Button>
  )

  const poolFilter = (
    <Select
      allowClear
      showSearch
      optionFilterProp="label"
      placeholder="全部股票池"
      style={{ minWidth: 220 }}
      value={pool}
      options={[...names].map(([value, label]) => ({ value, label }))}
      onChange={(value) => {
        setSelected([])
        setPool(value)
        setBatch(undefined)
        setPage(1)
      }}
    />
  )

  return (
    <Card>
      {tab !== "runs" && (
        <>
          {library.error && (
            <Alert type="error" showIcon message={library.error} />
          )}
          {data?.warnings.map((w) => (
            <Alert type="warning" key={w} message={w} />
          ))}
        </>
      )}
      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          {
            key: "factors",

            label: "正式因子库",

            children: (
              <Space direction="vertical" size={12} className="full-width">
                <FactorStatistics loading={library.loading} items={[
                  { title: "已入库因子", value: statistics?.total },
                  { title: "覆盖股票池", value: statistics?.stock_pools },
                  { title: "已覆盖类别", value: statistics?.classified_categories },
                  { title: "已解读因子", value: statistics?.interpreted },
                ]} />
                {!library.loading && data && !library.error && !statistics && (
                  <Alert showIcon type="warning" message="当前接口未返回统计数据，请确认后端已更新。" />
                )}
                <Flex gap={8} wrap>
                  {poolFilter}
                  <Select
                    allowClear
                    value={category}
                    placeholder="全部主类别"
                    style={{ width: 160 }}
                    options={categories}
                    onChange={(v) => {
                      setCategory(v)

                      setPage(1)
                    }}
                  />
                  {batch && (
                    <Button
                      onClick={() => {
                        setBatch(undefined)

                        setSelected([])

                        setPage(1)
                      }}
                    >
                      清除批次筛选
                    </Button>
                  )}
                  <Input.Search
                    allowClear
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="名称、表达式或选股偏好"
                    style={{ width: 260 }}
                    onSearch={(v) => {
                      setQuery(v.trim())

                      setPage(1)
                    }}
                  />
                  <Button onClick={resetFilters}>重置筛选</Button>
                </Flex>
                <Flex gap={8} wrap justify="space-between">
                  {
                    <Space>
                      <Button
                        disabled={!selected.length}
                        onClick={() => useSelected("composition")}
                      >
                        用于因子组合
                      </Button>
                      <Button
                        disabled={!selected.length}
                        onClick={() => useSelected("factor_backtest")}
                      >
                        用于批量回测
                      </Button>
                      {selected.length > 0 && (
                        <Button type="link" onClick={() => setSelected([])}>
                          清空已选（{selected.length}）
                        </Button>
                      )}
                    </Space>
                  }
                  <Space>
                    <Button title="补齐当前股票池缺失或未完成的模型解读" loading={submitting || !!jobId} onClick={backfill}>
                      批量补齐解读
                    </Button>
                    <Button onClick={reload} loading={library.loading}>
                      刷新
                    </Button>
                  </Space>
                </Flex>
                <Table<Factor>
                  rowSelection={{
                    preserveSelectedRowKeys: true,

                    selectedRowKeys: selected.map((r) =>
                      JSON.stringify([r.run_id, r.factor_id]),
                    ),

                    onChange: (_, rows) => setSelected(rows),
                  }}
                  size="middle"
                  loading={library.loading}
                  rowKey={(r) => JSON.stringify([r.run_id, r.factor_id])}
                  dataSource={data?.rows}
                  locale={{
                    emptyText: !library.loading && !library.error && !pool && !category && !batch && !query
                      ? <Space direction="vertical">
                          <Typography.Text type="secondary">正式因子库暂无已入库因子</Typography.Text>
                          <Button type="link" onClick={() => setTab("admission")}>查看合格因子池</Button>
                        </Space>
                      : "暂无匹配的已入库因子",
                  }}
                  tableLayout="fixed"
                  scroll={{ x: 1437 }}
                  pagination={{
                    current: page,

                    pageSize,

                    total: data?.total ?? 0,

                    showSizeChanger: true,

                    pageSizeOptions: [20, 50, 100],

                    showTotal: (n) => `共 ${n} 条记录`,

                    onChange: (p, s) => {
                      setPage(s === pageSize ? p : 1)

                      setPageSize(s)
                    },
                  }}
                  columns={[
                    {
                      title: "因子名称",

                      width: 160,

                      render: (_, r) => (
                        <Button
                          type="link"
                          size="small"
                          onClick={() => openFactor(r)}
                        >
                          {r.name || "待命名"}
                        </Button>
                      ),
                    },

                    {
                      title: "表达式",

                      width: 250,

                      ellipsis: { showTitle: false },

                      dataIndex: "expression",

                      render: (v) => (
                        <Typography.Paragraph
                          ellipsis={{ rows: 1, tooltip: v }}
                          style={{ marginBottom: 0 }}
                        >
                          {v}
                        </Typography.Paragraph>
                      ),
                    },

                    {
                      title: "股票池",

                      width: 120,

                      dataIndex: "pool_id",

                      render: (v) => names.get(v) ?? v,
                    },

                    {
                      title: "主类别",

                      width: 125,

                      dataIndex: "category",

                      render: (v) => <Tag>{v}</Tag>,
                    },

                    { title: "选股偏好", dataIndex: "preference", width: 230 },

                    {
                      title: "使用方向",

                      width: 100,

                      dataIndex: "direction",

                      render: directionLabel,
                    },

                    {
                      title: "因子解读",

                      render: (_, r) =>
                        r.interpretation_status === "ready" ? (
                          <>
                            <Typography.Paragraph
                              ellipsis={{ rows: 2, tooltip: r.explanation }}
                              style={{ marginBottom: 0 }}
                            >
                              {r.explanation}
                            </Typography.Paragraph>
                            {r.category === "待分类" && (
                              <Tag color="gold">待复核</Tag>
                            )}
                          </>
                        ) : (
                          <Typography.Text type="secondary">
                            待解读
                          </Typography.Text>
                        ),
                    },
                  ]}
                />
              </Space>
            ),
          },

          {
            key: "categories",

            label: "因子分类表",

            children: (
              <Space direction="vertical" className="full-width">
                <Flex justify="space-between" gap={8} wrap>
                  {poolFilter}
                  <Button onClick={reload} loading={library.loading}>
                    刷新
                  </Button>
                </Flex>
                <Table<Category>
                  rowKey="name"
                  dataSource={data?.categories}
                  loading={library.loading}
                  scroll={{ x: 1130 }}
                  pagination={false}
                  columns={[
                    { title: "主类别", dataIndex: "name", width: 126 },

                    { title: "分类依据", dataIndex: "description", width: 164 },

                    {
                      title: "偏好标签示例",

                      width: 190,

                      render: (_, row) =>
                        categoryExamples[row.name] ? (
                          <Space size={[0, 4]} wrap>
                            {categoryExamples[row.name].tags.map((tag) => (
                              <Tag key={tag}>{tag}</Tag>
                            ))}
                          </Space>
                        ) : (
                          "—"
                        ),
                    },

                    {
                      title: "因子示例",

                      width: 235,

                      render: (_, row) =>
                        categoryExamples[row.name]?.example ?? "—",
                    },

                    {
                      title: "在什么股票池状态下值得考虑（理论假设）",

                      width: 295,

                      render: (_, row) => {
                        const example = categoryExamples[row.name]

                        return example ? (
                          <>
                            <strong>{example.state}</strong>时，
                            {example.hypothesis}
                          </>
                        ) : (
                          "—"
                        )
                      },
                    },

                    {
                      title: "已确认表达式（去重）",

                      dataIndex: "count",

                      width: 120,

                      render: (v, r) => (
                        <Button
                          type="link"
                          onClick={() => {
                            setSelected([])

                            setCategory(r.name)

                            setPage(1)

                            setBatch(undefined)

                            setQuery("")

                            setSearch("")

                            setTab("factors")
                          }}
                        >
                          {v}
                        </Button>
                      ),
                    },
                  ]}
                />
              </Space>
            ),
          },

          {
            key: "admission",

            label: "合格因子池",

            children: (
              <FactorAdmissionPage
                key={historyRun?.runId ?? "admission"}
                pools={pools.data?.pools ?? []}
                initialJob={admissionJob}
                initialPool={historyRun?.poolId}
                initialRun={historyRun?.runId}
                onChanged={reload}
              />
            ),
          },

          {
            key: "runs",

            label: "运行历史",

            children: (
              <FactorRunHistory
                pools={pools.data?.pools ?? []}
                onOpenRun={showBatch}
                onConfirmed={reload}
                onOpenFactors={(run) => {
                  setHistoryRun({
                    runId: run.run_id,
                    poolId: run.pool_id ?? undefined,
                  })

                  setTab("admission")
                }}
              />
            ),
          },
        ]}
      />
      <Drawer
        open={!!detail}
        onClose={() => setDetail(undefined)}
        title={detail?.name || detail?.factor_id}
        width={580}
      >
        {detail && (
          <Space direction="vertical" size={16} className="full-width">
            <Descriptions
              column={1}
              items={[
                {
                  key: "original",

                  label: "原始表达式",

                  children: (
                    <Typography.Text copyable>
                      {detail.expression}
                    </Typography.Text>
                  ),
                },

                {
                  key: "effective",

                  label: "实际使用表达式",

                  children: (
                    <Typography.Text copyable>
                      {detail.effective_expression}
                    </Typography.Text>
                  ),
                },

                {
                  key: "direction",

                  label: "使用方向",

                  children: directionLabel(detail.direction),
                },

                {
                  key: "ic",

                  label: "训练 / 验证 / 测试 IC",

                  children: [
                    detail.training_ic,

                    detail.validation_ic,

                    detail.test_ic,
                  ]

                    .map(icLabel)

                    .join(" / "),
                },

                {
                  key: "confirmation",

                  label: "检验状态",

                  children: {
                    confirmed: "已确认",

                    rejected: "检验未通过",

                    pending: "待检验",
                  }[detail.confirmation_status],
                },

                { key: "source", label: "解读来源", children: detail.source },
                ...(detail.model_interpretation ? [{
                  key: "model", label: "大模型调用记录",
                  children: <Space direction="vertical" size={2}>
                    <Typography.Text>{detail.model_interpretation.model || "模型名称未记录"}</Typography.Text>
                    {detail.model_interpretation.trigger && (
                      <Typography.Text>{detail.model_interpretation.trigger === "automatic" ? "测试通过后自动解读" : "批量补齐解读"}</Typography.Text>
                    )}
                    {detail.model_interpretation.interpreted_at && (
                      <Typography.Text>{new Date(detail.model_interpretation.interpreted_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</Typography.Text>
                    )}
                    {detail.model_interpretation.job_id && (
                      <Typography.Text copyable>任务 {detail.model_interpretation.job_id}</Typography.Text>
                    )}
                  </Space>,
                }] : []),

                {
                  key: "batch",

                  label: "来源批次",

                  children: batchLink(detail.run_id),
                },

                {
                  key: "created",

                  label: "生成时间",

                  children: timeLabel(detail.created_at),
                },

                {
                  key: "explanation",

                  label: "因子解读",

                  children: detail.explanation || "待解读",
                },
              ]}
            />
            <label>
              因子名称
              <Input
                value={review.name}
                maxLength={60}
                onChange={(e) => setReview({ ...review, name: e.target.value })}
              />
            </label>
            <label>
              主类别
              <Select
                className="full-width"
                value={review.category}
                options={categories}
                onChange={(category) => setReview({ ...review, category })}
              />
            </label>
            <label>
              选股偏好
              <Input.TextArea
                value={review.preference}
                rows={2}
                maxLength={300}
                onChange={(e) =>
                  setReview({ ...review, preference: e.target.value })
                }
              />
            </label>
            <label>
              计算过程
              <Input.TextArea
                value={review.calculation}
                rows={2}
                maxLength={600}
                onChange={(e) =>
                  setReview({ ...review, calculation: e.target.value })
                }
              />
            </label>
            <Typography.Text type="secondary">
              {detail.direction_text}
            </Typography.Text>
            <label>
              经济含义
              <Input.TextArea
                value={review.economic_meaning}
                rows={2}
                maxLength={600}
                onChange={(e) =>
                  setReview({ ...review, economic_meaning: e.target.value })
                }
              />
            </label>
            <Typography.Text type="secondary">
              复核结果用于相同规范表达式、相同使用方向的记录。
            </Typography.Text>
            <Button
              type="primary"
              loading={saving}
              disabled={!review.category || !review.preference.trim()}
              onClick={save}
            >
              保存复核结果
            </Button>
          </Space>
        )}
      </Drawer>
    </Card>
  )
}
