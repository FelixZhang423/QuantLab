import type { FieldInfo } from "./api";

const definitions: Record<string, { label?: string; explanation?: string; meaning?: string; formula?: string }> = {
  open: { explanation: "交易日的开盘价格。", meaning: "可与昨收价比较，观察开盘时的价格变化。" },
  close: { explanation: "交易日的收盘价格。", meaning: "用于衡量日末价格水平，也是构造价格变化和收益信号的基础。" },
  high: { explanation: "交易日内的最高价。", meaning: "反映日内价格上沿，可与最低价一起观察波动。" },
  low: { explanation: "交易日内的最低价。", meaning: "反映日内价格下沿，可与最高价一起观察波动。" },
  ycp: { explanation: "行情源记录的昨收价。", meaning: "用于观察价格相对上一交易日收盘的变化。" },
  vol: { explanation: "交易日内累计成交的股票数量。", meaning: "反映成交活跃度，可与该股的历史成交量比较。", formula: "当日各笔成交股数之和" },
  amount: { explanation: "交易日内累计成交的金额。", meaning: "反映当日交易的资金规模。", formula: "∑（每笔成交价 × 当笔成交股数）" },
  ChangePCT: { meaning: "反映股价相对昨收的涨跌方向和幅度。", formula: "（收盘价 ÷ 昨收价 − 1）× 100%" },
  RangePCT: { meaning: "反映日内高低价之间的波动幅度。", formula: "（最高价 − 最低价）÷ 昨收价 × 100%" },
  TurnoverRate: { meaning: "衡量成交量相对于可交易股本的规模。", formula: "成交股数 ÷ 对应口径的流通股数 × 100%" },
  ema12: { label: "12 日指数移动平均线", meaning: "对较新的价格赋予较高权重，用于观察短期趋势。", formula: "EMAₜ = 2 ÷ (12 + 1) × 当期价格 + [1 − 2 ÷ (12 + 1)] × EMAₜ₋₁" },
  ema26: { label: "26 日指数移动平均线", meaning: "对较新的价格赋予较高权重，用于观察较长周期的趋势。", formula: "EMAₜ = 2 ÷ (26 + 1) × 当期价格 + [1 − 2 ÷ (26 + 1)] × EMAₜ₋₁" },
  max_high_9: { meaning: "反映近期高点，便于观察当前价格离近期上沿有多远。", formula: "最近 9 个交易日最高价的最大值" },
  min_low_9: { meaning: "反映近期低点，便于观察当前价格离近期下沿有多远。", formula: "最近 9 个交易日最低价的最小值" },
  RSV: { explanation: "随机指标的原始值，描述收盘价在近期高低区间中的位置。", meaning: "越接近区间上沿，数值通常越高。", formula: "（收盘价 − 窗口最低价）÷（窗口最高价 − 窗口最低价）× 100" },
  kdj_k: { explanation: "KDJ 的 K 值，由 RSV 平滑得到。", meaning: "用于观察近期价格在高低区间中的位置变化。", formula: "Kₜ = 2/3 × Kₜ₋₁ + 1/3 × RSVₜ" },
  kdj_d: { explanation: "KDJ 的 D 值，对 K 值进一步平滑。", meaning: "对短期变化的反应比 K 值慢。", formula: "Dₜ = 2/3 × Dₜ₋₁ + 1/3 × Kₜ" },
  kdj_j: { explanation: "KDJ 的 J 值，由 K 值和 D 值组合得到。", meaning: "放大 K 值相对 D 值的偏离，对短期变化更敏感。", formula: "J = 3 × K − 2 × D" },
  PE: { meaning: "反映市场价格相对于企业盈利的估值水平。", formula: "股价 ÷ 每股收益" },
  PELYR: { meaning: "以最近完整会计年度盈利衡量估值。", formula: "股价 ÷ 最近完整会计年度每股收益" },
  PB: { meaning: "反映市场价格相对于每股账面净资产的水平。", formula: "股价 ÷ 每股净资产" },
  PS: { meaning: "反映市场估值相对于营业收入的水平。", formula: "市值 ÷ 营业收入" },
  PSTTM: { meaning: "用最近十二个月营业收入作为估值参照。", formula: "市值 ÷ 最近十二个月营业收入" },
  PCFTTM: { meaning: "用最近十二个月经营现金流衡量市场估值。", formula: "市值 ÷ 最近十二个月经营活动现金流量净额" },
  EVToEBITDA: { meaning: "衡量企业价值相对于息税折旧摊销前利润的水平。", formula: "剔除货币资金口径的企业价值 ÷ EBITDA" },
  TotalMV: { meaning: "反映按市场价格计量的股本价值。", formula: "股价 × 对应口径的总股本" },
  NegotiableMV: { meaning: "反映流通股份按市场价格计量的规模。", formula: "股价 × 对应口径的流通股数" },
  DividendRatio: { meaning: "反映股息相对于市场价格的水平。", formula: "每股股息 ÷ 股价 × 100%" },
  ROE: { meaning: "反映归属母公司股东的净资产所对应的盈利水平。", formula: "归母净利润 ÷ 期末归母净资产 × 100%" },
  ROECut: { meaning: "观察扣除非经常性损益后的净资产收益水平。", formula: "扣非归母净利润 ÷ 期末归母净资产 × 100%" },
  NAPS: { meaning: "反映每股对应的账面净资产。", formula: "归母净资产 ÷ 对应口径的股数" },
  NetProfit: { label: "净利润", meaning: "反映企业扣除所得税后的盈利水平。", formula: "利润总额 − 所得税费用" },
  Inventories: { label: "存货", meaning: "反映企业在存货上占用的资产规模。" },
  idx_DebtAssetsRatio: { meaning: "反映企业总资产中由负债支持的比例。", formula: "负债合计 ÷ 资产总计 × 100%" },
  idx_CurrentRatio: { meaning: "用流动资产与流动负债比较，观察短期偿债能力。", formula: "流动资产 ÷ 流动负债" },
  idx_WorkingCapital: { meaning: "反映流动资产扣除流动负债后的资金余量。", formula: "流动资产 − 流动负债" },
  idx_OperatingProfitRatio: { meaning: "反映营业收入转换为营业利润的水平。", formula: "营业利润 ÷ 营业收入 × 100%" },
  idx_GrossIncomeRatio: { meaning: "反映收入扣除营业成本后剩余的比例。", formula: "（营业收入 − 营业成本）÷ 营业收入 × 100%" },
};

const themeMeanings: Record<string, string> = {
  "利润表/盈利能力": "用于观察企业经营成果与盈利表现。",
  盈利能力: "用于观察企业创造利润的能力。",
  成长能力: "用于观察相同口径的指标随报告期如何变化。",
  偿债能力: "用于观察企业的债务压力及偿付能力。",
  现金流: "用于观察企业现金的流入、流出或留存。",
  营运能力: "用于观察企业使用资产和周转资金的效率。",
  市值规模: "用于比较股票或上市公司的市场定价规模。",
  每股指标: "用于按每股口径比较企业的财务或经营表现。",
  资产: "用于观察企业的资产规模或资产构成。",
  负债: "用于观察负债规模或负债构成。",
  "权益/股本": "用于观察股本、股东权益或资本结构。",
  "杜邦分析": "用于拆分净资产收益率的来源，观察利润、周转或杠杆的作用。",
  "企业价值/EV倍数": "用于比较企业价值与盈利、收入或现金流等经营指标。",
  "PB/PS/PCF/股息": "用于从账面净资产、收入、现金流或股息的角度观察估值。",
  "估值/EV": "用于从经营规模或盈利能力的角度比较企业定价。",
  "杠杆/价值比": "用于观察债务规模相对于市场价值的水平。",
};

export function fieldDisplayName(field: FieldInfo) {
  if (field.derived_from && definitions[field.derived_from]?.label) return `单季${definitions[field.derived_from].label}`;
  return definitions[field.name]?.label || (field.description !== "暂无说明" && field.description) || "未记录";
}

export function describeField(field: FieldInfo) {
  const direct = definitions[field.name];
  const title = fieldDisplayName(field);
  const window = /^ma(\d+)$/.exec(field.name)?.[1];
  const basis = field.period_type === "stock" ? "按报告期末记录时点值。"
    : field.period_type === "flow" ? "按报告期记录累计值。"
      : field.period_type === "flow_q" ? "按单个季度记录发生额。"
        : field.period_type === "daily" ? "在交易日面板中使用。" : "";
  const ratio = field.name.startsWith("idx_") || field.name.startsWith("EVTo") || field.name.startsWith("MarketValueToDebt")
    ? /^([^/]+)\/([^/]+)$/.exec(title.replace(/\(%\)|（%）|_TTM|_杜邦分析/g, ""))?.slice(1)
    : undefined;
  const growth = /^(.*?)(?:同比增长(?:率)?|3年复合增长率)(?:\(%\))?$/.exec(title)?.[1];
  const growthFormula = growth && (title.includes("3年")
    ? `在期初、期末均为正时：（本期${growth} ÷ 三年前同期${growth}）^(1/3) − 1，按百分比表示`
    : `在上年同期值为正时：（本期${growth} ÷ 上年同期${growth} − 1）× 100%`);
  const formula = direct?.formula
    ?? (window ? `最近 ${window} 个交易日收盘价的算术平均值` : undefined)
    ?? (ratio ? `${ratio.join(" ÷ ")}${field.unit === "%" ? " × 100%" : ""}${title.includes("TTM") ? "（滚动十二个月口径）" : ""}` : undefined)
    ?? growthFormula;
  const meaning = direct?.meaning
    ?? (window ? "平滑单日价格变化，便于观察该周期的趋势。" : undefined)
    ?? (field.derived_from ? definitions[field.derived_from]?.meaning : undefined)
    ?? (ratio ? `衡量${ratio[0]}相对于${ratio[1]}的水平。` : undefined)
    ?? themeMeanings[field.theme ?? ""];
  return {
    explanation: direct?.explanation ?? (title === "未记录" ? "目录未记录字段解释。" : `${title}。${basis}`),
    meaning: meaning ?? "目录未单独记录经济含义。",
    formula: field.formula || formula || (field.source_column ? `读取源表列 ${field.source_column} 的值` : "未记录"),
    formulaLabel: field.formula ? "系统计算公式" : formula ? "口径参考 · 以源表实现为准" : "系统取值方式 · 源表公式未记录",
  };
}
