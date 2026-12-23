import { Alert, Card, Descriptions, Empty, Space, Table, Tag, Typography } from "antd";
import { useApiData } from "../../shared/api/base";
import { resultApi, type RebalancePeriod, type RebalanceStock, type ResultDetail } from "./api";
import { BacktestInterpretationPanel } from "./BacktestInterpretation";

const { Text } = Typography;
const points = (value?: number | null) => value == null ? "—" : `${(value * 100).toFixed(2)}`;
const pct = (value?: number | null) => value == null ? "—" : `${points(value)}%`;
const groupLabels = { high: "高分组", middle: "中分组", low: "低分组" };
const reasons: Record<string, string> = {
  missing_quote: "成交日无行情", suspended: "停牌", invalid_open: "开盘价无效",
  limit_up: "开盘达到涨停价", limit_down: "开盘达到跌停价，保留持仓",
  sell_missing_quote: "卖出时无行情", sell_suspended: "卖出时停牌", sell_invalid_open: "卖出开盘价无效",
  insufficient_cash: "可用资金不足", no_adjustment: "无需调整持仓",
  rule_sell: "规则卖出", rule_missing: "无可用买入信号",
  rule_neutral: "规则无买卖指令",
};
const ruleSignalLabels = { buy: "买入", sell: "卖出", neutral: "无指令", missing: "缺失" };

function StockFills({ runKey, day }: { runKey: string; day: string }) {
  const data = useApiData(() => resultApi.rebalance(runKey, day), [runKey, day]);
  if (data.error) return <Alert type="error" showIcon message={data.error} />;
  return <Space direction="vertical" className="full-width">
    {data.data && !data.data.has_diagnostics && <Text type="secondary">历史结果仅保留实际成交记录。完整排名与未成交原因需重新回测。</Text>}
    <Table<RebalanceStock> size="small" rowKey="code" loading={data.loading} dataSource={data.data?.stocks}
      pagination={{ pageSize: 10, hideOnSinglePage: true }} columns={[
        { title: "股票代码", dataIndex: "code" },
        { title: "因子排名", dataIndex: "rank", render: value => value ?? "—" },
        { title: "因子分数", dataIndex: "score", render: value => value?.toFixed(4) ?? "—" },
        { title: "入选", dataIndex: "selected", render: value => value == null ? "—" : value ? <Tag color="blue">入选</Tag> : "否" },
        ...((data.data?.stocks ?? []).some(row => row.rule_signal != null) ? [{
          title: "规则信号", dataIndex: "rule_signal", render: (_: unknown, row: RebalanceStock) =>
            row.rule_exit ? "计划退出" : ruleSignalLabels[row.rule_signal ?? "missing"],
        }] : []),
        { title: "实际成交", dataIndex: "fills", render: (_, row) => row.fills.length
          ? row.fills.map(fill => `${fill.side === "buy" ? "买入" : "卖出"} ${fill.shares?.toFixed(2) ?? "—"} 股 @ ${fill.price?.toFixed(2) ?? "—"}`).join("；") : "—" },
        { title: "未成交原因", dataIndex: "reason", render: value => reasons[value] ?? "—" },
      ]} />
  </Space>;
}

export function RebalanceDetails({ detail }: { detail: ResultDetail }) {
  const periods = detail.rebalance_periods ?? [];
  return <Card title="调仓明细">
    {periods.length === 0 ? <Empty description="暂无可用的调仓记录" /> : <>
      <Text type="secondary">账户收益按计划成交日前一交易日收盘至本期最后一个交易日收盘计算，计入成交费用。跳过的调仓日沿用原持仓，收益归入原持有期。末期截至回测结束日。</Text>
      <Table<RebalancePeriod> size="small" rowKey="execution_date" dataSource={periods}
        pagination={{ pageSize: 10, hideOnSinglePage: true }}
        expandable={{ rowExpandable: row => !row.skip_reason || Boolean(row.rule_exit_count), expandedRowRender: row => <StockFills runKey={detail.run_key} day={row.execution_date} /> }}
        columns={[
          { title: "信号日", dataIndex: "signal_date" },
          { title: "计划成交日", dataIndex: "execution_date" },
          { title: "有效信号数", dataIndex: "valid_signal_count", align: "right", render: (value, row) =>
            value == null ? "—" : row.required_signal_count == null ? value : `${value} / 至少 ${row.required_signal_count}` },
          { title: "调仓说明", dataIndex: "skip_reason", render: (value, row) => <Space wrap>
            {row.rank_rebalance_skipped ? <Tag color="gold">因子分数不足，仅执行规则退出</Tag> :
              value === "insufficient_signals" && <Tag color="gold">有效信号不足，保留原持仓</Tag>}
            {value === "no_risk_candidates" && <Tag color="gold">该画像无候选股票，保留原持仓</Tag>}
            {row.rule_filtered_count != null && <Tag>规则过滤 {row.rule_filtered_count} 只</Tag>}
            {Boolean(row.rule_exit_count) && <Tag>计划退出 {row.rule_exit_count} 只</Tag>}
          </Space> },
          { title: "持有期截至", dataIndex: "end_date", render: (value, row) => <>{value ?? "—"}{row.last_period && <Tag style={{ marginLeft: 6 }}>末期</Tag>}</> },
          { title: "实际买入股票数", dataIndex: "buy_count", align: "right", render: value => value ?? "—" },
          { title: "持有期收益", dataIndex: "factor_return", align: "right", render: pct },
          { title: "同期基准收益", dataIndex: "benchmark_return", align: "right", render: pct },
          { title: "收益差（百分点）", dataIndex: "excess_return", align: "right", render: points },
        ]} />
    </>}
  </Card>;
}

export function FactorSelectionAnalysis({ detail, cumulativeExcess }: { detail: ResultDetail; cumulativeExcess: number | null }) {
  const periods = detail.rebalance_periods ?? [];
  const traded = periods.filter(period => period.trade_count > 0 && period.excess_return != null);
  const wins = traded.filter(period => (period.excess_return ?? 0) > 1e-12).length;
  const grouped = periods.filter(period => period.groups.length === 3 && period.groups.every(group => group.return != null));
  const means = (Object.keys(groupLabels) as (keyof typeof groupLabels)[]).map(group => ({
    key: group, label: groupLabels[group],
    mean: grouped.length ? grouped.reduce((sum, period) => sum + (period.groups.find(item => item.group === group)?.return ?? 0), 0) / grouped.length : null,
  }));
  const spread = means[0].mean != null && means[2].mean != null ? means[0].mean - means[2].mean : null;
  const conclusion = spread == null ? "当前结果缺少可比较的三组持有期收益。"
    : Math.abs(spread) <= 1e-12 ? "高分组和低分组的平均持有期收益持平。"
      : `高分组平均每期${spread > 0 ? "高于" : "低于"}低分组 ${points(Math.abs(spread))} 个百分点。`;
  return <Card title="因子选股分析">
    <Space direction="vertical" size={12} className="full-width">
      <Descriptions size="small" column={3} items={[
        { key: "total", label: "累计收益差", children: cumulativeExcess == null ? "暂无同池基准" : `${points(cumulativeExcess)} 个百分点` },
        { key: "wins", label: "有成交调仓期跑赢", children: traded.length ? `${wins} / ${traded.length} 期` : "暂无可比记录" },
        { key: "rank", label: "高分组与低分组", children: conclusion },
      ]} />
      {grouped.length > 0 && <Table size="small" rowKey="key" pagination={false} dataSource={means}
        columns={[{ title: "按因子分数分组", dataIndex: "label" }, { title: "平均每期收益", dataIndex: "mean", render: pct }]} />}
      <Text type="secondary">按信号日分数三等分。个股收益从成交日开盘算到本期末收盘，组内等权，按各组均有有效收益的 {grouped.length} 期取平均。分组行情收益未计交易成本。</Text>
      <BacktestInterpretationPanel key={detail.run_key} runKey={detail.run_key} hasEquity={detail.equity.length > 0} />
    </Space>
  </Card>;
}
