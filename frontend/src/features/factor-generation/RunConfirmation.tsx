import { useEffect, useRef, useState } from "react"

import { Button, message, Space, Typography } from "antd"

import { api, useApiData, useJobPolling } from "../../api/client"

const { Text } = Typography

export function RunConfirmation({
  runId,
  onComplete,
}: {
  runId: string
  onComplete: () => void
}) {
  const detail = useApiData(() => api.factorRun(runId), [runId])

  const [jobId, setJobId] = useState<string | null>(null)

  const [submitting, setSubmitting] = useState(false)

  const { job, error, polling } = useJobPolling(jobId)

  const finished = useRef<string | null>(null)

  useEffect(() => {
    if (!jobId || job?.status !== "finished" || finished.current === jobId)
      return

    finished.current = jobId

    detail.reload()

    onComplete()
  }, [jobId, job?.status, detail.reload, onComplete])

  const submit = async () => {
    setSubmitting(true)

    try {
      const result = await api.confirmFactorRun(runId)
      setJobId(result.job_id)
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const run = detail.data

  return (
    <Space direction="vertical" size={4}>
      <Text>
        可接受因子 {run?.candidate_count ?? 0} · 合格{" "}
        {run?.confirmed_count ?? 0} · {run?.confirmation_status ?? "pending"}
      </Text>
      {run?.confirmation_status === "finished" && (
        <Text type="secondary">
          未通过测试确认{" "}
          {Math.max(0, (run.candidate_count ?? 0) - (run.confirmed_count ?? 0))}{" "}
          个；测试结果已保存，不会在回测时重新评估。
        </Text>
      )}
      <Button
        onClick={submit}
        loading={submitting || polling}
        disabled={
          !run ||
          run.local_available === false ||
          (run.candidate_count ?? 0) === 0 ||
          run.confirmation_status === "finished" ||
            run.confirmation_status === "running" ||
          run.manifest.generation_status !== "finished"
        }
      >
        {run?.confirmation_status === "finished"
          ? "测试集确认已完成"
          : "因子确认（一次性测试集评估）"}
      </Button>
      {(error || job?.status === "failed") && (
        <Text type="danger">{error ?? job?.message}</Text>
      )}
      {job && <Text type="secondary">{job.message}</Text>}
    </Space>
  )
}
