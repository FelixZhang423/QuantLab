import { useMemo, useState } from "react";
import { Button, Card, Checkbox, Descriptions, Empty, Flex, Input, Popover, Select, Space, Statistic, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { ReloadOutlined, SettingOutlined } from "@ant-design/icons";
import { LoadGate } from "../../components/LoadGate";
import { useApiData } from "../../shared/api/base";
import { fieldCategory } from "../../shared/domain/fieldCategories";
import { dataApi, type FieldInfo, type FieldStatus } from "./api";
import { describeField, fieldDisplayName } from "./fieldDefinitions";
import "./operator-library.css";
import "./field-library.css";

const { Text } = Typography;
const categories = [
  { key: "all", label: "全部字段" },
  { key: "行情与技术", label: "行情与技术", color: "arithmetic" },
  { key: "估值", label: "估值", color: "time_series" },
  { key: "财务原始", label: "财务原始", color: "logic" },
  { key: "财务衍生", label: "财务衍生", color: "cross_section" },
];
const periodLabels: Record<string, string> = {
  flow: "累计流量", flow_q: "单季流量", stock: "时点值", ratio: "比率", daily: "日频", derived: "派生指标",
};
const statusLabels: Record<FieldStatus, { label: string; color: string }> = {
  usable: { label: "目录支持表达式", color: "green" },
  pending: { label: "待接入", color: "orange" },
  unavailable: { label: "不可用于表达式", color: "default" },
};
const defaultColumns = ["description", "category", "theme", "unit"];
const preferenceKey = "quantlab.field-library.columns";
const missing = "未记录";
const missingFilter = "__missing__";
const emptyFilters = { category: "all", theme: undefined, period: undefined, unit: undefined, search: "" } as {
  category: string; theme?: string; period?: string; unit?: string; search: string;
};

const fieldKey = (field: FieldInfo) => `${field.source}/${field.name}`;
const periodName = (value?: string | null) => value ? periodLabels[value] ?? value : missing;
const codeText = (value?: string | null) => value ? <code className="operator-code">{value}</code> : missing;

function savedColumns(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(preferenceKey) ?? "null");
    if (Array.isArray(value) && value.every(key => typeof key === "string")) return value;
  } catch {
    // Column preferences are optional when storage is unavailable.
  }
  return defaultColumns;
}

function filterOptions(fields: FieldInfo[], key: "theme" | "period_type" | "unit") {
  const values = [...new Set(fields.map(field => field[key] || missingFilter))];
  return values.sort((a, b) => a.localeCompare(b, "zh-CN")).map(value => ({
    value,
    label: value === missingFilter ? missing : key === "period_type" ? periodName(value) : value,
  }));
}

function FieldDetail({ field }: { field: FieldInfo }) {
  const category = fieldCategory(field);
  const status = field.status ? statusLabels[field.status] : undefined;
  const operand = field.panel_alias || field.name;
  const timing = field.financial_timing;
  const definition = describeField(field);
  const financial = category.label === "财务原始" || category.label === "财务衍生";
  return <Card size="small" title="字段详情" className="field-library-card field-library-detail"
    extra={<Text copyable={{ text: operand, tooltips: ["复制字段", "已复制"] }}>复制字段</Text>}>
    <Flex vertical gap={12}>
      <div>
        <code className="operator-code text-base font-semibold text-blue-700">{field.name}</code>
        <p className="mt-1 mb-0 text-sm leading-relaxed text-slate-700">{definition.explanation}</p>
      </div>
      <Flex align="center" wrap gap={6}>
        <Tag color={category.color} style={{ margin: 0 }}>{category.label}</Tag>
        {status && <Tag color={status.color} style={{ margin: 0 }}>{status.label}</Tag>}
      </Flex>
      <Descriptions size="small" column={1} colon={false} items={[
        ...(field.name !== operand ? [{ key: "alias", label: "面板列", children: codeText(operand) }] : []),
        { key: "source", label: "来源表", children: codeText(field.source) },
        { key: "column", label: "来源列", children: codeText(field.source_column) },
        { key: "unit", label: "单位", children: field.unit || missing },
        { key: "theme", label: "主题", children: field.theme || missing },
        { key: "frequency", label: "更新频率", children: field.update_frequency || missing },
      ]} />
      {financial && <section>
        <Text strong>财务时间对齐与计算口径</Text>
        <dl className="operator-parameters">
          <div><dt>报告期</dt><dd>{timing?.report_period || missing}</dd></div>
          <div><dt>公告日期</dt><dd>{timing?.announcement_date || missing}</dd></div>
          <div><dt>数据生效时间</dt><dd>{timing?.effective_date || missing}</dd></div>
          <div><dt>财务计算口径</dt><dd>{periodName(field.period_type)}{timing && <><br />{timing.calculation_basis}</>}</dd></div>
        </dl>
        <Text type="secondary">当前目录展示字段口径，个股的实际报告期与公告日期未提供。</Text>
        {timing && <div className="mt-1"><Text type="secondary">{timing.timing_note}</Text></div>}
      </section>}
      {!financial && <div><Text strong>计算口径</Text><div>{periodName(field.period_type)}</div></div>}
      <section>
        <Text strong>经济含义</Text>
        <p className="mt-1 mb-0 leading-relaxed text-slate-700">
          {definition.meaning}
        </p>
      </section>
      <section>
        <Text strong>计算公式</Text>
        <div className="operator-code-block">
          <code className="operator-code">{definition.formula}</code>
        </div>
        <Text type="secondary">{definition.formulaLabel}</Text>
      </section>
    </Flex>
  </Card>;
}

export function FieldsPage() {
  const state = useApiData(() => dataApi.fields(false));
  const fields = useMemo(() => state.data?.fields ?? [], [state.data]);
  const [filters, setFilters] = useState(emptyFilters);
  const [visibleColumns, setVisibleColumns] = useState(savedColumns);
  const [selectedKey, setSelectedKey] = useState<string>();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  const counts = useMemo(() => {
    const totals = new Map<string, number>();
    for (const field of fields) {
      const label = fieldCategory(field).label;
      totals.set(label, (totals.get(label) ?? 0) + 1);
    }
    return totals;
  }, [fields]);
  const scoped = filters.category === "all" ? fields : fields.filter(field => fieldCategory(field).label === filters.category);
  const query = filters.search.toLowerCase().trim();
  const filtered = scoped.filter(field =>
    (!filters.theme || (field.theme || missingFilter) === filters.theme) &&
    (!filters.period || (field.period_type || missingFilter) === filters.period) &&
    (!filters.unit || (field.unit || missingFilter) === filters.unit) &&
    (!query || [field.name, fieldDisplayName(field), field.panel_alias, field.source, field.source_column, field.theme]
      .some(value => value?.toLowerCase().includes(query))),
  );
  const selected = filtered.find(field => fieldKey(field) === selectedKey) ?? filtered[0];

  function changeFilters(update: Partial<typeof filters>) {
    setFilters(previous => ({ ...previous, ...update }));
    setPage(1);
  }

  function chooseCategory(category: string) {
    changeFilters({ category, theme: undefined, period: undefined, unit: undefined });
  }

  function chooseColumns(keys: string[]) {
    setVisibleColumns(keys);
    try {
      localStorage.setItem(preferenceKey, JSON.stringify(keys));
    } catch {
      // The current view can still be customized.
    }
  }

  const optionalColumns = [
    { key: "description", title: "中文名称", width: 150, ellipsis: true, render: (_, field) => fieldDisplayName(field) },
    { key: "category", title: "分类", width: 98, render: (_, field) => {
      const { label, color } = fieldCategory(field);
      return <Tag color={color}>{label}</Tag>;
    } },
    { key: "theme", title: "主题", width: 116, ellipsis: true, render: (_, field) => field.theme || missing },
    { key: "period", title: "口径", width: 96, render: (_, field) => periodName(field.period_type) },
    { key: "unit", title: "单位", width: 76, render: (_, field) => field.unit || missing },
    { key: "alias", title: "面板列", width: 190, ellipsis: true, render: (_, field) => codeText(field.panel_alias) },
    { key: "type", title: "来源列类型", width: 150, ellipsis: true, render: (_, field) => codeText(field.dtype) },
    { key: "source", title: "来源表", width: 215, ellipsis: true, render: (_, field) => codeText(field.source) },
  ] satisfies TableColumnsType<FieldInfo>;
  const columns: TableColumnsType<FieldInfo> = [
    {
      key: "field", title: "字段名", width: 155,
      render: (_, field) => <button type="button" className="field-library-name cursor-pointer rounded-sm text-left text-blue-700 hover:underline"
        aria-pressed={selected && fieldKey(field) === fieldKey(selected)} onClick={() => setSelectedKey(fieldKey(field))}>
        <code className="operator-code">{field.name}</code>
      </button>,
    },
    ...optionalColumns.filter(column => visibleColumns.includes(column.key) &&
      (column.key !== "category" || filters.category === "all")),
  ];
  const columnPicker = <Flex vertical gap={8}>
    <Checkbox.Group value={visibleColumns} onChange={chooseColumns}>
      <Flex vertical gap={4}>
        {optionalColumns.map(column => <Checkbox key={column.key} value={column.key}
          disabled={column.key === "category" && filters.category !== "all"}>{column.title}</Checkbox>)}
      </Flex>
    </Checkbox.Group>
    <Button size="small" onClick={() => chooseColumns(defaultColumns)}>恢复默认列</Button>
  </Flex>;

  return <Space direction="vertical" size={12} className="page-stack">
    <LoadGate state={state}>
      <div className="operator-stat-grid field-library-stats">
        {categories.map(({ key, label, color }) => {
          const total = key === "all" ? fields.length : counts.get(key) ?? 0;
          const share = fields.length ? total / fields.length * 100 : 0;
          return <Card key={key} size="small" data-category={color}>
            <button type="button" aria-pressed={filters.category === key} onClick={() => chooseCategory(key)}>
              <Statistic title={label} value={total} />
              <span className="field-library-share"><span>占全部字段</span>
                <strong>{share.toLocaleString("zh-CN", { maximumFractionDigits: 1 })}%</strong>
              </span>
              <span className="field-library-track" aria-hidden="true"><span style={{ width: `${share}%` }} /></span>
            </button>
          </Card>;
        })}
      </div>
      <div className="field-library-grid">
        <Card size="small" className="field-library-card" title="字段列表"
          extra={<Popover trigger="click" placement="bottomRight" title="显示列" content={columnPicker}>
            <Button size="small" icon={<SettingOutlined />}>自定义列</Button>
          </Popover>}>
          <Flex vertical gap={10}>
            <Input.Search allowClear aria-label="搜索字段" placeholder="搜索字段名、中文名称、面板列或来源"
              value={filters.search} onChange={event => changeFilters({ search: event.target.value })} />
            <Flex align="center" wrap gap={6}>
              <Select size="small" aria-label="字段分类" value={filters.category} onChange={chooseCategory} style={{ minWidth: 100 }}
                options={[{ value: "all", label: "全部分类" }, ...[...counts].map(([value]) => ({ value, label: value }))]} />
              <Select size="small" aria-label="字段主题" placeholder="全部主题" value={filters.theme} allowClear showSearch optionFilterProp="label" style={{ width: 135 }}
                options={filterOptions(scoped, "theme")} onChange={theme => changeFilters({ theme })} />
              <Select size="small" aria-label="字段口径" placeholder="全部口径" value={filters.period} allowClear style={{ width: 102 }}
                options={filterOptions(scoped, "period_type")} onChange={period => changeFilters({ period })} />
              <Select size="small" aria-label="字段单位" placeholder="全部单位" value={filters.unit} allowClear showSearch optionFilterProp="label" style={{ width: 102 }}
                options={filterOptions(scoped, "unit")} onChange={unit => changeFilters({ unit })} />
              <Button size="small" icon={<ReloadOutlined />} onClick={() => changeFilters(emptyFilters)}>重置筛选</Button>
            </Flex>
            <Text type="secondary">匹配 {filtered.length} / {fields.length} 个字段</Text>
            <Table size="small" rowKey={fieldKey} columns={columns} dataSource={filtered}
              scroll={{ x: columns.reduce((width, column) => width + Number(column.width), 0) }}
              locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的字段" /> }}
              rowClassName={field => selected && fieldKey(selected) === fieldKey(field) ? "field-library-selected" : ""}
              onRow={field => ({ onClick: () => setSelectedKey(fieldKey(field)) })}
              pagination={{ current: page, pageSize, showSizeChanger: true, pageSizeOptions: [20, 50, 100],
                onChange: (nextPage, nextSize) => { setPage(nextSize === pageSize ? nextPage : 1); setPageSize(nextSize); } }} />
          </Flex>
        </Card>
        {selected ? <FieldDetail field={selected} />
          : <Card size="small" className="field-library-card field-library-detail" title="字段详情"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无字段可查看" /></Card>}
      </div>
    </LoadGate>
  </Space>;
}
