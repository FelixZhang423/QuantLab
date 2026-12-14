"""Reference notes for the registered pandas operations and their PPO counterparts."""
from functools import lru_cache
from inspect import signature
import ast

import pandas as pd

from adapters.expressions import OPERATORS, evaluate_expression, list_operators
from adapters.operator_registry import get_operator, load_alphagen_operator_map
from custom_bt.docs import enrich_operators
from custom_bt.factor_generation import _single_factor_root


# The rolling window W is ordered from oldest to newest. s² is sample variance.
FORMULAS = {
    'abs': '|x|', 'sign': 'sign(x)', 'inverse': '1 / x', 'reverse': '−x',
    'sqrt': '√x', 'log': 'ln(x)', 'add': 'x + y', 'sub': 'x − y',
    'mul': 'x × y', 'div': 'x / y', 'max': 'max(x, y)', 'min': 'min(x, y)',
    'power': 'x ^ clip(y, −3, 3)', 'signed_power': 'sign(x) × |x| ^ clip(y, −3, 3)',
    'rank': '平均名次(x) / 当日有效股票数', 'quantile': 'σ × Φ⁻¹(clip(rank(x), 10⁻⁶, 1 − 10⁻⁶))（默认）',
    'zscore': '(x − 当日均值) / 当日总体标准差', 'scale': 'x / Σ|x|（默认）',
    'winsorize': 'clip(x, μ − 4σ, μ + 4σ)（默认）', 'normalize': 'x − 当日均值（默认）',
    'and_': 'bool(x) ∧ bool(y)', 'or_': 'bool(x) ∨ bool(y)', 'not_': '¬bool(x)',
    'equal': 'x = y', 'not_equal': 'x ≠ y', 'greater': 'x > y', 'greater_equal': 'x ≥ y',
    'less': 'x < y', 'less_equal': 'x ≤ y', 'is_nan': 'isna(x)',
    'if_else': '条件为真取 a，否则取 b',
    'delay': 'x[t − n]', 'delta': 'x[t] − x[t − n]',
    'days_from_last_change': '本期值变化则归零，否则在上一期计数上加 1',
    'hump': 'y[t−1] + clip(x[t] − y[t−1], −0.01, 0.01)（默认）',
    'ts_mean': 'ΣW / n', 'ts_sum': 'ΣW', 'ts_std': '√s²(W)', 'ts_var': 'Σ(w − μ)² / (n − 1)',
    'ts_skew': 'mean((W − μ)³) / mean((W − μ)²)^(3/2)',
    'ts_kurt': 'mean((W − μ)⁴) / s²(W)² − 3',
    'ts_max': 'max(W)', 'ts_min': 'min(W)', 'ts_median': 'median(W)', 'ts_mad': 'mean(|W − μ|)',
    'ts_rank': '最新值在 W 中的平均升序名次 / n',
    'ts_arg_max': 'n − 1 − argmax(W)', 'ts_arg_min': 'n − 1 − argmin(W)',
    'ts_av_diff': 'x[t] − mean(W)', 'ts_backfill': 'x[t] 缺失时向前取最近有效值，最多跨 n 行',
    'ts_count_nans': 'Σ 1{w ∈ W 且 w 缺失}', 'ts_decay_linear': '加权均值，权重为 1, 2, …, n',
    'ts_quantile': 'σ × Φ⁻¹(clip(ts_rank(x,n), 10⁻⁶, 1 − 10⁻⁶))（默认）',
    'ts_scale': '(x[t] − min(W)) / (max(W) − min(W))',
    'ts_zscore': '(x[t] − mean(W)) / √s²(W)',
    'kth_element': 'W 中从最近往前数第 k 个有效值（默认 k=2）',
    'last_diff_value': 'W 中从最近往前找第一个与当前值不同的值',
    'ts_wma': '加权均值，权重为 0, 1, …, n−1',
    'ts_ema': '加权均值，权重为 α^n, …, α，α = 1 − 2/(1+n)',
    'ts_covariance': 'Σ((x − μx)(y − μy)) / (n − 1)',
    'ts_corr': 'Cov(x,y) / (σx × σy)', 'ts_regression': 'Cov(y,x) / Var(x)',
}

MISSING = {
    'inverse': '零分母和缺失输入返回缺失。', 'div': '零分母和缺失输入返回缺失。',
    'sqrt': '负数及缺失输入返回缺失。', 'log': '非正数及缺失输入在行情引擎中返回缺失。',
    'add': '行情引擎求和时跳过缺失项，全缺时返回缺失。filter=True 将缺失项填为零。',
    'sub': '任一项缺失时返回缺失。filter=True 将缺失项填为零。',
    'mul': '任一项缺失时返回缺失。filter=True 将缺失项填为零。',
    'min': '行情引擎忽略缺失项，全缺时返回缺失。', 'max': '行情引擎忽略缺失项，全缺时返回缺失。',
    'power': '不在实数定义域内、非有限值或绝对值超过 10⁶ 的结果视为缺失。',
    'signed_power': '非有限值或绝对值超过 10⁶ 的结果视为缺失。',
    'zscore': '截面统计忽略缺失。零方差或输入缺失时输出缺失。',
    'scale': '默认分母是非缺失绝对值之和。分母为零时返回缺失。',
    'is_nan': '缺失返回真，其余返回假。',
    'if_else': '按条件选取分支，选中分支的缺失值保留。建议使用比较或缺失检查构造条件。',
    'ts_backfill': '最长向前填充 n 行，超出限制继续保留缺失。',
    'ts_count_nans': '窗口不足 n 行时为空。完整窗口对缺失值本身计数。',
    'days_from_last_change': '连续两个缺失值视为相同。',
    'hump': '前一期输出或本期输入缺失时直接取本期输入。',
    'delay': '历史行不足或对应历史值缺失时返回缺失。',
    'delta': '历史行不足或两端任一值缺失时返回缺失。',
}

PPO_DIFFERENCES = {
    'add': 'PPO 使用逐元素加法，缺失值会传播。',
    'min': 'PPO 使用逐元素最小值，缺失值会传播。',
    'max': 'PPO 使用逐元素最大值，缺失值会传播。',
    'sign': 'PPO 调用 torch.sign，缺失输入的输出口径可能不同于 NumPy。',
    'log': 'PPO 直接执行张量对数，零值产生负无穷，负数产生 NaN。',
    'rank': 'PPO 使用从 0 开始的排序位置除以有效数，行情引擎用从 1 开始的平均排名。',
    'quantile': 'PPO 按排序位置映射正态分布，行情引擎对并列值采用平均排名。',
    'ts_rank': 'PPO 按大于与大于等于最新值的计数计算，和行情引擎的升序百分位不同。',
    'ts_quantile': 'PPO 在窗口中按有效值和并列位置算正态分位，行情引擎要求完整窗口。',
    'ts_median': '偶数窗口中，PPO 取较小的中间值，行情引擎取两个中间值的均值。',
    'ts_arg_max': 'PPO 忽略窗口内部分缺失，行情引擎要求完整窗口。',
    'ts_arg_min': 'PPO 忽略窗口内部分缺失，行情引擎要求完整窗口。',
    'kth_element': 'PPO 固定取第 2 个有效值，可跳过窗口内的缺失。',
    'last_diff_value': 'PPO 可以检查含缺失的窗口，行情引擎要求完整窗口。',
    'ts_corr': 'PPO 在近零方差窗口使用分母保护，行情引擎的常数窗口返回缺失。',
    'ts_wma': 'n=1 时行情引擎回退为均值，PPO 不做该回退。',
    'ts_ema': 'n=1 时权重和为零，在两个引擎中都可能输出缺失。',
}

PARAMETER_NOTES = {
    'x': '字段或子表达式。', 'y': '第二个字段、子表达式或常数，取决于算子。',
    'n': '按股票计算的历史行数，以交易记录为单位。',
    'condition': '用于选择分支的布尔序列。', 'a': '条件为真时返回的值。', 'b': '条件为假时返回的值。',
}

OPTIONAL_NOTES = {
    'filter': '为 true 时在运算前将缺失项填零。', 'driver': '可选 gaussian、uniform 或 cauchy。',
    'sigma': '正态或柯西分布的输出缩放系数。', 'useStd': '为 true 时去均值后除以总体标准差。',
    'limit': '正数时将去均值后的结果截断到 ±limit。', 'std': '离当日均值的截断标准差倍数。',
    'scale': '默认缩放分支使用的总绝对值目标。', 'longscale': '分开缩放时的正值目标。',
    'shortscale': '分开缩放时的负值绝对值目标。', 'hump': '前一期输出到本期输出的最大变化幅度。',
    'k': '从最近往前数的有效值序号，从 1 起算。',
}


def _sample_panel():
    return pd.DataFrame([
        {'date': day, 'code': code, 'close': float(10 + j + i % 4),
         'open': float(11 + j + i % 3), 'volume': float(1000 + j * 100 + i * 13 + i % 5)}
        for i, day in enumerate(pd.bdate_range('2025-01-01', periods=25))
        for j, code in enumerate(('000001', '000002', '000003'))
    ])


def _example_result(expression, panel):
    result = evaluate_expression(expression, panel, output_name='value').iloc[-3]
    source = panel[(panel['date'] == result['date']) & (panel['code'] == result['code'])].iloc[0]
    fields = sorted({node.id for node in ast.walk(ast.parse(expression, mode='eval'))
                     if isinstance(node, ast.Name) and node.id in {'open', 'close', 'volume'}})
    value = result['value']
    if pd.isna(value):
        value = None
    elif hasattr(value, 'item'):
        value = value.item()
    return {'code': result['code'], 'inputs': {name: float(source[name]) for name in fields},
            'value': round(value, 8) if type(value) is float else value}


@lru_cache(maxsize=1)
def catalog():
    _single_factor_root()
    from single_factor._vendor.alphagen.config import CONSTANTS, DELTA_TIMES, MAX_EXPR_LENGTH
    from single_factor._vendor.alphagen.data.expression import BinaryOperator, PairRollingOperator, RollingOperator, TernaryOperator
    from single_factor.expression import _IDEMPOTENT_UNARY

    classes = load_alphagen_operator_map()
    panel = _sample_panel()
    running = []
    for row in enrich_operators(list_operators()):
        name = row['name']
        if name not in classes:
            continue
        cls = classes[name]
        example = get_operator(name).example
        manual = signature(OPERATORS[name].func)
        series, mixed = '序列', '序列或常数'
        if issubclass(cls, PairRollingOperator):
            params = [('y', series), ('x', series), ('n', '正整数窗口')] if name == 'ts_regression' else [('x', series), ('y', series), ('n', '正整数窗口')]
            rules = ['两个输入都须依赖行情字段，最后一个参数从 PPO 窗口集合取值。']
        elif issubclass(cls, RollingOperator):
            params = [('x', series), ('n', '正整数窗口')]
            rules = ['输入须依赖行情字段，窗口从 PPO 窗口集合取值。']
        elif issubclass(cls, TernaryOperator):
            params = [('condition', '布尔序列'), ('a', mixed), ('b', mixed)]
            rules = ['至少一个参数须依赖行情字段，三元参数位置不能使用窗口 token。']
        elif issubclass(cls, BinaryOperator):
            params = [('x', mixed), ('y', mixed)]
            rules = ['至少一个输入须依赖行情字段，两个参数位置均不能使用窗口 token。']
        else:
            params = [('x', series)]
            rules = ['输入须依赖行情字段。']
        if name == 'abs':
            rules.append('生成时禁止 abs(abs(x)) 和 abs(reverse(x))。')
        elif name == 'reverse' or issubclass(cls, _IDEMPOTENT_UNARY):
            rules.append(f'生成时禁止 {name}({name}(x))。')
        if name in {'and_', 'or_', 'not_'}:
            missing = '按布尔值转换后判断。浮点 NaN 的布尔转换可以为真，建议显式使用 is_nan。'
        elif row['category'] == 'logic':
            missing = '使用逐元素比较规则，NaN 与普通数相等为假、不等为真。'
        elif issubclass(cls, (RollingOperator, PairRollingOperator)):
            missing = '行情引擎要求完整有效窗口。分母为零或窗口不足以计算统计量时可能返回缺失。'
        else:
            missing = '保留缺失输入。横截面统计使用有效值。' if row['category'] == 'cross_section' else '缺失输入通常会传播到结果。'
        notes = PARAMETER_NOTES
        if name == 'ts_regression':
            notes = {**notes, 'y': '因变量序列。', 'x': '自变量序列。'}
        if name in {'power', 'signed_power'}:
            notes = {**notes, 'x': '底数。', 'y': '指数，计算前截断到 −3～3。'}
        running.append({**row, 'example': example, 'signature': f"{name}({', '.join(key for key, _ in params)})",
                        'manual_signature': f'{name}{manual}',
                        'manual_parameters': [{'name': key, 'description': OPTIONAL_NOTES[key]}
                                              for key in manual.parameters if key in OPTIONAL_NOTES],
                        'parameters': [{'name': key, 'type': kind, 'description': notes[key]} for key, kind in params],
                        'output': '布尔序列' if row['category'] == 'logic' and name != 'if_else' else '数值序列',
                        'formula': FORMULAS[name], 'missing': MISSING.get(name, missing),
                        'constraints': rules, 'ppo_difference': PPO_DIFFERENCES.get(name),
                        'sample': _example_result(example, panel)})
    return {'operators': running, 'windows': DELTA_TIMES, 'constants': CONSTANTS, 'max_tokens': MAX_EXPR_LENGTH}
