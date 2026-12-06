import { useEffect, useRef, useState } from "react"

import { Button, message, Space, Typography } from "antd"

import { api, useJobPolling, type FactorRunDetail } from "../../api/client"
import type { PageNav } from "../../app/navigation"

const { Text } = Typography

export function RunConfirmation({
  run,
  onComplete,
  scheduleError,
  navigate,
}: {
  run: FactorRunDetail
  onComplete: () => void
  scheduleError?: string
  navigate?: PageNav
}) {
  const passed = run.confirmation_status === "finished"
  const [retryJobId, setRetryJobId] = useState<string | null>(null)
  const jobId = retryJobId ?? run.validity_job_id ?? null

  const [submitting, setSubmitting] = useState(false)

  const { job, error } = useJobPolling(passed ? null : jobId)

  const finished = useRef<string | null>(null)

  useEffect(() => {
    if (passed || !jobId || job?.job_id !== jobId || job.status !== "finished" || finished.current === jobId)
      return

    finished.current = jobId

    onComplete()
  }, [passed, jobId, job?.job_id, job?.status, onComplete])

  const submit = async () => {
    setSubmitting(true)

    try {
      const result = await api.confirmFactorRun(run.run_id)
      setRetryJobId(result.job_id)
      navigate?.("factor_generation", undefined, `job:${result.job_id}`)
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const jobStatus = job?.job_id === jobId ? job?.status : undefined
  const status = passed ? "已完成" : jobStatus === "queued" ? "排队中"
    : jobStatus === "running" ? "检验中"
    : jobStatus === "failed" || run?.confirmation_status === "failed" || scheduleError ? "失败"
    : run?.confirmation_status === "running" ? "检验中"
    : "待检验"
  const failure = error ?? (jobStatus === "failed" ? job?.message : undefined)
    ?? (!jobId ? scheduleError : undefined)
  const canRetry = run?.local_available !== false && run?.manifest.generation_status === "finished"
    && !passed && (jobStatus === "failed" || (!jobId && (scheduleError || run.confirmation_status === "failed")))

  return (
    <Space direction="vertical" size={4}>
      <Text>
        候选因子 {run?.candidate_count ?? 0} · 合格因子{" "}
        {run?.confirmed_count ?? 0} · 有效性检验{status}
      </Text>
      {run?.confirmation_status === "finished" && (
        <Text type="secondary">
          未通过检验{" "}
          {Math.max(0, (run.candidate_count ?? 0) - (run.confirmed_count ?? 0))}{" "}
          个，测试结果已保存。
        </Text>
      )}
      {jobId && navigate && (
        <Button type="link" onClick={() => navigate("factor_generation", undefined, `job:${jobId}`)}>查看检验任务</Button>
      )}
      {canRetry && <Button onClick={submit} loading={submitting}>恢复检验任务</Button>}
      {failure && <Text type="danger">{failure}</Text>}
      {job && <Text type="secondary">{job.message}</Text>}
    </Space>
  )
}
