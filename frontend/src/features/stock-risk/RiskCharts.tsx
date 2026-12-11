import { useEffect, useRef } from "react";
import * as echarts from "echarts";
import { metrics, riskGroups, type RiskDetail, type RiskResult } from "./api";

function Chart({ option, label }: { option: echarts.EChartsOption; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const chart = echarts.init(node);
    chart.setOption(option);
    const resize = new ResizeObserver(() => chart.resize());
    resize.observe(node);
    return () => { resize.disconnect(); chart.dispose(); };
  }, [option]);

  return <div className="chart" ref={ref} role="img" aria-label={label} />;
}

const grid = { top: 30, bottom: 42, left: 54, right: 58 };

export function RiskHistogram({ result }: { result: RiskResult }) {
  const counts = Array.from({ length: 10 }, () => 0);
  for (const row of result.rows) {
    if (row.score != null) counts[Math.min(9, Math.floor(row.score / 10))] += 1;
  }
  const limits = result.groups.slice(0, 2).flatMap((group, index) =>
    group.max_score == null || !result.groups.slice(index + 1).some(other => other.count > 0)
      ? [] : [{ name: riskGroups[group.group].label, xAxis: group.max_score, value: group.max_score.toFixed(2) }],
  );
  return <Chart label="综合风险评分分布和分组分界" option={{
    color: ["#3269c8"], grid,
    tooltip: { trigger: "item", formatter: (raw) => {
      const item = Array.isArray(raw) ? raw[0] : raw;
      if (!item || !Array.isArray(item.value)) return "";
      const [center, count] = item.value.map(Number);
      return `${center - 5}–${center + 5} 分 · ${count} 只`;
    } },
    xAxis: { type: "value", min: 0, max: 100, name: "风险分" },
    yAxis: { type: "value", minInterval: 1, name: "股票数" },
    series: [{ type: "bar", barWidth: "75%", data: counts.map((count, i) => [i * 10 + 5, count]),
      markLine: { symbol: "none", label: { formatter: "{b} {c}" }, tooltip: { show: false }, data: limits } }],
  }} />;
}

export function GroupComparison({ result }: { result: RiskResult }) {
  return <Chart label="三组平均回撤指标对比" option={{
    color: result.groups.map(group => riskGroups[group.group].color),
    legend: { top: 0 }, grid: { ...grid, top: 60, bottom: 49 },
    tooltip: { trigger: "axis" },
    xAxis: { type: "category", data: ["长期最大", "短期最大", "平均回撤", "痛苦指数", "持续时间"], axisLabel: { interval: 0 } },
    yAxis: [{ type: "value", name: "回撤 %", min: 0 }, { type: "value", name: "交易日", min: 0, splitLine: { show: false } }],
    series: result.groups.flatMap(group => {
      const data = metrics.map(([key]) => group.metrics?.[key] ?? null);
      const name = riskGroups[group.group].label;
      return [
        { name, type: "bar", data: data.map((value, i) => i === 4 || value == null ? null : Number((value * 100).toFixed(2))) },
        { name, type: "bar", yAxisIndex: 1, data: [null, null, null, null, data[4] == null ? null : Number(data[4].toFixed(1))] },
      ];
    }),
  }} />;
}

export function StockRiskCurves({ curve }: { curve: RiskDetail["curve"] }) {
  return <Chart label="未复权收盘价和历史回撤" option={{
    grid: { ...grid, top: 52 },
    color: ["#3269c8", "#a44d25"],
    legend: { top: 0 }, tooltip: { trigger: "axis" },
    xAxis: { type: "category", boundaryGap: false, data: curve.map(point => point.date) },
    yAxis: [{ type: "value", scale: true, name: "收盘价" }, { type: "value", name: "回撤 %", max: 0 }],
    series: [
      { name: "收盘价", type: "line", showSymbol: false, data: curve.map(point => point.price) },
      { name: "回撤", type: "line", yAxisIndex: 1, showSymbol: false, data: curve.map(point => Number((-point.drawdown * 100).toFixed(2))) },
    ],
  }} />;
}
