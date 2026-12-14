import { useState } from "react";
import { Alert, Button, Card, DatePicker, Empty, Flex, Input, Select, Space, Statistic, Table, Tabs, Tag, Tree, Typography } from "antd";
import { CopyOutlined, ExperimentOutlined } from "@ant-design/icons";
import dayjs, { type Dayjs } from "dayjs";
import { LoadGate } from "../../components/LoadGate";
import { useApiData } from "../../shared/api/base";
import { poolApi } from "../pools/api";
import { dataApi, type ExpressionCalculation, type ExpressionInspection, type ExpressionNode, type OperatorLibrary, type OperatorReference } from "./api";
import "./operator-library.css";

const { Text } = Typography;
const sections = [
  { key: "all", label: "全部算子", description: "PPO 可用算子" },
  { key: "arithmetic", label: "数学运算", description: "数值变换与组合" },
  { key: "cross_section", label: "横截面", description: "股票横截面比较" },
  { key: "logic", label: "逻辑判断", description: "条件判断与信号控制" },
  { key: "time_series", label: "时间序列", description: "历史窗口与统计计算" },
];

function ExpressionCode({ value }: { value: string }) {
  const tokens = value.split(/([A-Za-z_][\w]*(?=\s*\()|\b\d+(?:\.\d+)?\b|[()+*/−×÷,^=])/g);
  return <code className="operator-code">{tokens.map((token, index) => {
    const kind = index % 2 === 0 ? "" : /^\d/.test(token) ? "number" : /^\w/.test(token) ? "function" : "symbol";
    return <span key={index} className={kind ? `operator-token-${kind}` : undefined}>{token}</span>;
  })}</code>;
}

function CopyButton({ value }: { value: string }) {
  return <Text copyable={{ text: value, icon: [<CopyOutlined key="copy" />, <CopyOutlined key="copied" />], tooltips: ["复制表达式", "已复制"] }} />;
}

function OperatorDetails({ item, library, onTest }: { item: OperatorReference; library: OperatorLibrary; onTest: (expression: string) => void }) {
  return <Card size="small" className="operator-detail" title={<ExpressionCode value={item.signature} />}>
    <Space direction="vertical" size={12} className="full-width">
      <Flex gap={8} wrap align="center">
        <Tag color="blue">{item.category_cn}</Tag><Tag color="green">PPO 可用</Tag>
        {!!item.aliases?.length && <Text type="secondary">别名 {item.aliases.join(" / ")}</Text>}
      </Flex>
      <Text>{item.description_cn}</Text>
      <section><Text strong>参数与返回值</Text>
        <dl className="operator-parameters">
          {item.parameters.map(parameter => <div key={parameter.name}><dt><code>{parameter.name}</code> · {parameter.type}</dt><dd>{parameter.description}</dd></div>)}
          {item.manual_parameters.map(parameter => <div key={parameter.name}><dt><code>{parameter.name}</code> · 行情引擎可选</dt><dd>{parameter.description}</dd></div>)}
          <div><dt>输出</dt><dd>{item.output}，按交易日与股票代码返回。</dd></div>
        </dl>
        <Text type="secondary">行情引擎调用签名 <ExpressionCode value={item.manual_signature} /></Text>
      </section>
      <section>
        <Text strong>数学公式</Text>
        <div className="operator-code-block"><ExpressionCode value={item.formula} /></div>
        {/\bW\b/.test(item.formula) && (
          <Text type="secondary">W 表示单只股票当前的滚动窗口，即截至当天（含当天）的最近 n 条交易记录，按时间从旧到新排列。</Text>
        )}
      </section>
      <section><Flex justify="space-between" align="center"><Text strong>计算示例</Text><CopyButton value={item.example} /></Flex>
        <div className="operator-code-block"><ExpressionCode value={item.example} /></div>
        {item.sample && <Text type="secondary">示例面板末日 · {item.sample.code} · {Object.entries(item.sample.inputs).map(([field, value]) => `${field} ${value}`).join(" · ")} · 输出 {item.sample.value == null ? "缺失" : String(item.sample.value)}</Text>}
        <div><Button size="small" type="link" icon={<ExperimentOutlined />} onClick={() => onTest(item.example)}>载入表达式测试</Button></div>
      </section>
      <section><Text strong>缺失值处理</Text><div><Text>{item.missing}</Text></div></section>
      {item.ppo_difference && <Alert type="info" showIcon message="PPO 与行情引擎的口径差异" description={item.ppo_difference} />}
      <section><Text strong>PPO 生成约束</Text>
        <ul className="operator-notes">
          {item.constraints.map(rule => <li key={rule}>{rule}</li>)}
          {item.parameters.some(parameter => parameter.name === "n") && <li>可采样窗口 {library.windows.join(" / ")}，嵌套后仍受任务回看长度限制。</li>}
          <li>可采样常数 {library.constants.join(" / ")}，最多 {library.max_tokens} 个 token（含起始 token）。</li>
          <li>最终表达式须依赖行情字段且至少含一个算子。PPO 会检查信号覆盖和退化截面。</li>
          <li>有收益标签的截面中，零方差占比超过 80% 或因子无穷值占比超过 5% 时判为退化。</li>
        </ul>
      </section>
    </Space>
  </Card>;
}

function OperatorCatalog({ library, category, onCategory, onTest }: {
  library: OperatorLibrary; category: string; onCategory: (value: string) => void; onTest: (expression: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string>();
  const filtered = library.operators.filter(item => (category === "all" || item.category === category) &&
    [item.name, ...item.aliases ?? [], item.description_cn, item.category_cn, item.example].some(value => value.toLowerCase().includes(search.trim().toLowerCase())));
  const detail = filtered.find(item => item.name === selected) ?? filtered[0];
  return <div className="operator-library-grid">
    <Card size="small" title="分类" className="operator-nav">
      <nav aria-label="算子分类">
        {sections.map(section => <button type="button" key={section.key} aria-pressed={category === section.key} onClick={() => onCategory(section.key)}>
          <span>{section.label}</span><span>{section.key === "all" ? library.operators.length : library.operators.filter(item => item.category === section.key).length}</span>
        </button>)}
      </nav>
    </Card>
    <Card size="small" className="operator-list" title="算子列表" extra={<Text type="secondary">{filtered.length} 项</Text>}>
      <Input.Search allowClear aria-label="搜索算子" placeholder="名称、别名或功能" value={search} onChange={event => setSearch(event.target.value)} />
      {filtered.length ? <div className="operator-list-rows">
        {filtered.map(item => <button type="button" key={item.name} aria-pressed={detail?.name === item.name} onClick={() => setSelected(item.name)}>
          <Flex align="center" justify="space-between" gap={4}><code>{item.name}</code><span className="operator-ppo">PPO 可用</span></Flex>
          <span className="operator-row-types">{item.parameters.map(parameter => parameter.type).join(" · ")}</span>
          <span className="operator-row-description">{item.description_cn}</span>
        </button>)}
      </div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的算子" />}
    </Card>
    {detail ? <OperatorDetails item={detail} library={library} onTest={onTest} /> : <Card size="small"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无算子详情" /></Card>}
  </div>;
}

function treeData(node: ExpressionNode, key = "root"): { key: string; title: string; children: ReturnType<typeof treeData>[] } {
  return { key, title: node.label, children: node.children.map((child, index) => treeData(child, `${key}-${index}`)) };
}

function ExpressionTester({ expression, onChange }: { expression: string; onChange: (value: string) => void }) {
  const pools = useApiData(poolApi.pools);
  const [pool, setPool] = useState<string>();
  const [range, setRange] = useState<[Dayjs | null, Dayjs | null] | null>(null);
  const [inspection, setInspection] = useState<ExpressionInspection>();
  const [calculation, setCalculation] = useState<ExpressionCalculation>();
  const [busy, setBusy] = useState<"inspect" | "calculate">();
  const [error, setError] = useState<string>();

  function edit(value: string) {
    onChange(value);
    setInspection(undefined);
    setCalculation(undefined);
    setError(undefined);
  }

  async function run(mode: "inspect" | "calculate") {
    setBusy(mode);
    setError(undefined);
    if (mode === "inspect") setInspection(undefined);
    if (mode === "calculate") setCalculation(undefined);
    try {
      if (mode === "inspect") {
        setInspection(await dataApi.inspectExpression(expression));
      } else if (pool && range?.[0] && range[1]) {
        setCalculation(await dataApi.calculateExpression({ expression, pool_id: pool,
          start_date: range[0].format("YYYY-MM-DD"), end_date: range[1].format("YYYY-MM-DD") }));
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(undefined);
    }
  }

  return <Space direction="vertical" size={12} className="full-width">
    <Card size="small" title="表达式测试">
      <Space direction="vertical" className="full-width">
        <Input.TextArea aria-label="因子表达式" value={expression} maxLength={2000} disabled={!!busy} autoSize={{ minRows: 2, maxRows: 8 }}
          className="operator-expression-input" onChange={event => edit(event.target.value)} placeholder="例如 ts_mean(close,20)" />
        {expression.trim() && <div className="operator-code-block"><ExpressionCode value={expression} /></div>}
        <Flex gap={8} wrap align="center">
          <Button type="primary" disabled={!expression.trim() || !!busy} loading={busy === "inspect"} onClick={() => void run("inspect")}>校验与简化</Button>
          <Select aria-label="测试股票池" style={{ minWidth: 190 }} placeholder="选择股票池" value={pool} loading={pools.loading} disabled={!!busy}
            options={(pools.data?.pools ?? []).map(item => ({ value: item.pool_id, label: item.name }))}
            onChange={value => { setPool(value); setCalculation(undefined); }} showSearch optionFilterProp="label" />
          <DatePicker.RangePicker aria-label="行情区间" value={range} disabled={!!busy} onChange={value => { setRange(value); setCalculation(undefined); }} disabledDate={day => day.isAfter(dayjs(), "day")} />
          <Button disabled={!expression.trim() || !pool || !range?.[0] || !range[1] || !!busy} loading={busy === "calculate"} onClick={() => void run("calculate")}>计算真实行情</Button>
        </Flex>
        <Text type="secondary">按所选股票池的逐日面板计算，时序算子自动加载所需的前置行情。结果预览最多显示最近 200 行。</Text>
        {pools.error && <Alert showIcon type="warning" message={`股票池读取失败 · ${pools.error}`} />}
        {error && <Alert showIcon type="error" message={error} />}
      </Space>
    </Card>
    {inspection && <div className="operator-test-grid">
      <Card size="small" title="语法结构 AST"><Tree key={inspection.normalized} defaultExpandAll selectable={false} treeData={[treeData(inspection.ast)]} /></Card>
      <Card size="small" title="校验结果">
        <Space direction="vertical" className="full-width">
          <Tag color="green">语法与参数检查通过</Tag>
          <Text>字段 {inspection.fields.join("、") || "无"} · 预热 {inspection.lookback} 日</Text>
          <Flex justify="space-between" align="center"><Text strong>简化表达式</Text><CopyButton value={inspection.simplified} /></Flex>
          <div className="operator-code-block"><ExpressionCode value={inspection.simplified} /></div>
          <Text>已知冗余嵌套 {inspection.redundancy.length} 处</Text>
          {inspection.redundancy.map((item, index) => <ExpressionCode key={index} value={item.expression} />)}
          {!!inspection.ppo_warnings.length && <Alert type="warning" showIcon message="PPO 采样约束" description={<ul className="operator-notes">{inspection.ppo_warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>} />}
        </Space>
      </Card>
    </div>}
    {calculation && <Card size="small" title="真实行情计算结果">
      <Space direction="vertical" className="full-width">
        <Text>有效值 {calculation.valid_count} / {calculation.row_count} · 无穷值 {calculation.infinite_count} · 行情加载起点 {calculation.warmup_start}</Text>
        <Table size="small" rowKey={row => `${row.date}/${row.code}`} dataSource={calculation.rows} pagination={{ pageSize: 10, showSizeChanger: false }} columns={[
          { title: "交易日", dataIndex: "date" }, { title: "股票代码", dataIndex: "code" },
          { title: "计算结果", dataIndex: "value", render: value => value == null ? "缺失" : typeof value === "number" ? Number(value.toPrecision(8)).toString() : String(value) },
        ]} />
      </Space>
    </Card>}
  </Space>;
}

export function OperatorsPage() {
  const state = useApiData(dataApi.operatorLibrary);
  const [tab, setTab] = useState("catalog");
  const [category, setCategory] = useState("all");
  const [expression, setExpression] = useState("ts_mean(close,20)");
  const library = state.data;
  return <Space direction="vertical" size={12} className="page-stack operator-library">
    <LoadGate state={state}>
      {library && <>
        <div className="operator-stat-grid">
          {sections.map(section => <Card key={section.key} size="small" data-category={section.key}>
            <button type="button" aria-pressed={tab === "catalog" && category === section.key} onClick={() => { setCategory(section.key); setTab("catalog"); }}>
              <Statistic title={section.label} value={section.key === "all" ? library.operators.length : library.operators.filter(item => item.category === section.key).length} />
              <span className="operator-stat-description">{section.description}</span>
            </button>
          </Card>)}
        </div>
        <Tabs activeKey={tab} onChange={setTab} items={[
          { key: "catalog", label: "算子目录", children: <OperatorCatalog library={library} category={category} onCategory={setCategory}
            onTest={value => { setExpression(value); setTab("test"); }} /> },
          { key: "test", label: "表达式测试", destroyOnHidden: true, children: <ExpressionTester expression={expression} onChange={setExpression} /> },
        ]} />
      </>}
    </LoadGate>
  </Space>;
}
