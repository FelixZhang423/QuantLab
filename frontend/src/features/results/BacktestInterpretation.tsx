import { Alert, Button, Divider, Flex, Space, Tag, Typography } from "antd";
import { useEffect, useState } from "react";
import { useApiData, useJobPolling, type JobStatus } from "../../shared/api/base";
import { resultApi, type BacktestInterpretation } from "./api";

const { Paragraph, Text } = Typography;
const sections = [
  ["market_analysis", "股票池市场状态"],
  ["metric_analysis", "因子收益与风险特征"],
  ["comparison_analysis", "因子选股有效性"],
  ["stability_analysis", "因子稳定性与市场适应性"],
  ["overall_assessment", "综合评价"],
] as const;

function isActive(job?: JobStatus | null) {
  return job?.status === "queued" || job?.status === "running";
}

function InterpretationReport({ report }: { report: BacktestInterpretation }) {
  const reportSections = report.stability_analysis ? sections : [
    ["market_analysis", "股票池市场状态"],
    ["metric_analysis", "收益、风险与交易指标"],
    ["comparison_analysis", "基准与选股对照"],
    ["live_assessment", "整体评价"],
  ] as const;
  const time = new Date(report.generated_at).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai", hour12: false,
  });
  return <div className="rounded-md border border-slate-200 bg-white p-4">
    <Flex gap={8} align="center" wrap>
      <Tag color="blue">{report.verdict}</Tag>
      <Text type="secondary">{report.model} · {time}</Text>
    </Flex>
    {reportSections.filter(([key]) => report[key]).map(([key, label]) => <div key={key} className="mt-4">
      <Text strong>{label}</Text>
      {key === "market_analysis" && report.market_unavailable && (
        <Alert className="mt-2" type="warning" message={report.market_unavailable} />
      )}
      <Paragraph className="mt-1 mb-0 whitespace-pre-line">{report[key]}</Paragraph>
    </div>)}
  </div>;
}

export function BacktestInterpretationPanel({ runKey, hasEquity }: { runKey: string; hasEquity: boolean }) {
  const lookup = useApiData(() => resultApi.interpretation(runKey), [runKey]);
  const [submission, setSubmission] = useState<JobStatus | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const linkedJob = lookup.data?.job;
  const jobToTrack = submission ?? (!lookup.loading ? linkedJob : null);
  const polling = useJobPolling(jobToTrack && isActive(jobToTrack) ? jobToTrack.job_id : null);
  const { job, error: pollError } = polling;
  const reload = lookup.reload;

  useEffect(() => {
    if (job?.status === "finished" || job?.status === "failed") reload();
  }, [job, reload]);

  async function submit() {
    setSubmitting(true);
    setSubmitError(null);
    try {
      setSubmission(await resultApi.startInterpretation(runKey));
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  }

  const current = job?.job_id === jobToTrack?.job_id && job ? job : jobToTrack;
  const busy = submitting || (isActive(current) && !pollError);
  const report = lookup.data?.report;
  const error = submitError || pollError || lookup.error;
  const failed = current?.status === "failed" || current?.status === "missing";
  return <>
    <Divider className="my-2" />
    <Space direction="vertical" size={10} className="full-width">
      <Flex justify="space-between" align="center" gap={12} wrap>
        <Space direction="vertical" size={2}>
          <Text strong>大模型回测解读</Text>
          <Text type="secondary">结合本次同池等权走势、回测指标和选股对照，解读因子选股表现。</Text>
        </Space>
        <Button type="primary" loading={busy} disabled={!hasEquity || lookup.loading || Boolean(pollError)} onClick={submit}>
          {report ? "重新生成解读" : "启动大模型解读"}
        </Button>
      </Flex>
      {!hasEquity && <Text type="secondary">当前结果缺少净值记录。</Text>}
      {busy && <Text type="secondary" role="status">
        {current?.status === "running" && current.message?.startsWith("正在") ? current.message : "正在提交任务或等待模型分析"}
      </Text>}
      {error && <Alert type="error" showIcon message={error} action={
        <Button size="small" onClick={() => { setSubmission(null); setSubmitError(null); reload(); }}>刷新状态</Button>
      } />}
      {failed && !error && <Alert type="error" showIcon message={current.message || "大模型解读任务失败，请重试。"} />}
      {report && <InterpretationReport report={report} />}
    </Space>
  </>;
}
