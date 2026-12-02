"""Economic interpretation of a factor in its frozen long-only orientation."""
import ast
import json
import re
from functools import lru_cache

from config.settings import FIELD_CATALOG_PATH
from custom_bt.canonical_expression import normalize_expression
from custom_bt.factor_direction import orient_expression

CATEGORIES = {
    "成交活跃度": "成交额、成交量或换手率的高低",
    "趋势与动量": "价格趋势或相对强弱的延续",
    "价格反转": "价格偏离后的反向修复",
    "波动与下行风险": "波动、下行风险与回撤",
    "量价关系": "价格与成交共同构成的信号",
    "估值": "价格相对盈利或资产的高低",
    "基本面质量": "盈利能力、财务稳健性与现金流",
    "基本面成长": "收入、利润等基本面指标的增长",
    "待分类": "经济含义尚待复核",
}
VOLUME = {"amount": "成交额", "vol": "成交量", "volume": "成交量", "turnoverrate": "换手率"}
VERSION = 1


THEMES = {"盈利能力": "基本面质量", "现金流": "基本面质量", "偿债能力": "基本面质量",
          "成长能力": "基本面成长", "PE/PEG": "估值", "估值/EV": "估值", "PB/PS/PCF/股息": "估值",
          "企业价值/EV倍数": "估值"}


@lru_cache(maxsize=1)
def field_terms():
    rows = json.loads(FIELD_CATALOG_PATH.read_text("utf-8"))
    return {key: row for row in rows for key in (row.get("name"), row.get("panel_alias")) if key}


@lru_cache(maxsize=8192)
def canonical(expression):
    return normalize_expression(expression)


def classify(record):
    frozen = canonical(str(record.get("canonical_expression") or record.get("expression") or ""))
    effective, direction = orient_expression(str(record.get("backtest_expression") or frozen), record)
    expr = canonical(direction["original_backtest_expression"])
    known = direction["training_ic"] not in (None, 0)
    polarity = direction["direction"]
    category, preference = "待分类", "待复核"
    try:
        node = ast.parse(expr, mode="eval").body
    except (SyntaxError, ValueError, RecursionError):
        node = None
    while isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and len(node.args) == 1:
        op = node.func.id
        if op == "reverse":
            polarity *= -1
        elif op not in {"rank", "quantile", "winsorize", "normalize", "zscore", "sign"}:
            break
        node = node.args[0]
    if isinstance(node, ast.Name) and node.id.lower() in VOLUME:
        category = "成交活跃度"
        preference = f"偏向池内{VOLUME[node.id.lower()]}相对较{'高' if polarity > 0 else '低'}的股票"
    elif isinstance(node, ast.Name):
        field = field_terms().get(node.id, {})
        category = THEMES.get(field.get("theme"), "待分类")
        if category != "待分类":
            name = field.get("description") or node.id
            preference = f"偏向池内{name}相对较{'高' if polarity > 0 else '低'}的股票"
    elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and len(node.args) == 2 and isinstance(node.args[0], ast.Name) and isinstance(node.args[1], ast.Constant):
        op, field, window = node.func.id, node.args[0].id, node.args[1].value
        if field in {"returns", "return", "pct_change", "changepct"} and op in {"ts_std_dev", "ts_std", "ts_var"}:
            category = "波动与下行风险"
            preference = f"偏向近{window}期收益波动较{'高' if polarity > 0 else '低'}的股票"
        elif field == "close" and op in {"delta", "ts_delta"}:
            category = "趋势与动量" if polarity > 0 else "价格反转"
            preference = f"偏向收盘价减去{window}期前收盘价所得差值较{'大' if polarity > 0 else '小'}的股票"
    if re.fullmatch(r"sign\(normalize\(mul\(ma\d+,volume\)\)\)", expr):
        category = "量价关系"
        days = re.search(r"ma(\d+)", expr)[1]
        preference = f"偏向{days}日均线与成交量的乘积{'高于' if polarity > 0 else '低于'}当日池内均值的股票"
    elif expr == "zscore(inverse(mul(mul(30.0,amount),add(sqrt(inverse(open)),scale(ma16)))))":
        category = "量价关系"
        preference = "结合开盘价与16日均线；当价格项为正且固定时，偏向成交额较" + ("低" if polarity > 0 else "高") + "的股票"
    return {**direction, "effective_expression": effective, "canonical_expression": frozen,
            "interpretation_expression": expr,
            "category": category, "preference": preference if known else "训练方向依据不足",
            "source": "规则" if category != "待分类" else "待复核", "version": VERSION}


