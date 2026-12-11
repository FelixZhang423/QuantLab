import { Alert } from "antd";

export function ExecutionLimitNotice({ summary }: {
  summary: Record<string, number | null | undefined>;
}) {
  const buys = summary.missing_limit_buy_checks ?? 0;
  const sells = summary.missing_limit_sell_checks ?? 0;
  if (!buys && !sells) return null;

  return (
    <Alert showIcon type="warning"
      message="部分开盘撮合缺少涨跌停价"
      description={`买入检查缺少涨停价 ${buys} 次，卖出检查缺少跌停价 ${sells} 次。缺失的一侧按其余撮合规则模拟，无法核实该侧是否可成交。`}
    />
  );
}
