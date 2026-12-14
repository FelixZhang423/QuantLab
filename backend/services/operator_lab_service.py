"""Inspect expressions and evaluate them on company market data."""
from __future__ import annotations

import ast
from datetime import date, timedelta
from functools import lru_cache
from inspect import signature
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import pandas as pd

from adapters.expressions import ExpressionError, OPERATORS, _validate_ast, evaluate_expression
from adapters.operator_registry import get_operator, load_alphagen_operator_map
from custom_bt.canonical_expression import normalize_expression
from custom_bt.factor_generation import _single_factor_root
from custom_bt.operator_reference import catalog
from repositories import company_source
from services.pool_service import get_pool


def _call_name(node):
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
        try:
            return get_operator(node.func.id).canonical_name
        except KeyError:
            return node.func.id
    return None


def _redundant(node):
    name = _call_name(node)
    if name not in {'abs', 'sign', 'reverse'} or len(node.args) != 1 or node.keywords:
        return False
    inner = node.args[0]
    if not isinstance(inner, ast.Call) or len(inner.args) != 1 or inner.keywords:
        return False
    return _call_name(inner) == name or (name == 'abs' and _call_name(inner) == 'reverse')


class _Simplify(ast.NodeTransformer):
    def visit_Call(self, node):
        node = self.generic_visit(node)
        if not _redundant(node):
            return node
        inner = node.args[0]
        if _call_name(node) == 'reverse':
            return inner.args[0]
        if _call_name(inner) == 'reverse':
            node.args[0] = inner.args[0]
            return self.visit_Call(node)
        return inner


def _ast_view(node):
    if isinstance(node, ast.Call):
        return {'label': f'{node.func.id}()', 'children': [_ast_view(arg) for arg in (*node.args, *node.keywords)]}
    if isinstance(node, ast.keyword):
        return {'label': f'{node.arg}=', 'children': [_ast_view(node.value)]}
    children = [child for child in ast.iter_child_nodes(node) if not isinstance(child, ast.expr_context)]
    return {'label': type(node).__name__ if children else ast.unparse(node) or type(node).__name__,
            'children': [_ast_view(child) for child in children]}


@lru_cache(maxsize=1)
def _operator_classes():
    return load_alphagen_operator_map()


def _window_operand(name):
    from single_factor._vendor.alphagen.data.expression import PairRollingOperator, RollingOperator

    cls = _operator_classes().get(name)
    if cls is not None and issubclass(cls, PairRollingOperator):
        return 2
    if (cls is not None and issubclass(cls, RollingOperator)) or name == 'ts_product':
        return 1
    return None


def _expression_field(name):
    if name.startswith(company_source.VALUATION_PREFIX):
        return name.removeprefix(company_source.VALUATION_PREFIX) in company_source.VALUATION_FIELDS
    if name.startswith(company_source.FUNDAMENTAL_PREFIX):
        field = name.removeprefix(company_source.FUNDAMENTAL_PREFIX)
        return field in company_source.FUNDAMENTAL_FIELDS or field in company_source.DERIVED_FUNDAMENTAL_FIELDS
    if name.startswith(company_source.DERIVATIVE_PREFIX):
        return name.removeprefix(company_source.DERIVATIVE_PREFIX) in company_source.derivative_fields()
    # Use the panel's canonical column names so the validated symbols are present at evaluation.
    return name in company_source.panel_field_names() and company_source.is_expression_field(name)


def _number(node):
    try:
        value = ast.literal_eval(node)
    except (TypeError, ValueError):
        return None
    return value if type(value) in (int, float) else None


def _validate_call(node):
    name = _call_name(node)
    if name not in _operator_classes() and name not in {'ts_step', 'ts_product'}:
        raise ValueError(f'{name} 未纳入算子库表达式测试范围')
    kwargs = {item.arg: item.value for item in node.keywords}
    if len(kwargs) != len(node.keywords):
        raise ValueError(f'{name} 的关键字参数重复')
    try:
        arguments = signature(OPERATORS[node.func.id].func).bind(*node.args, **kwargs).arguments
    except TypeError as exc:
        raise ValueError(f'{name} 参数无效：{exc}') from exc
    if name in {'add', 'sub', 'mul', 'max', 'min'} and len(node.args) < 2:
        raise ValueError(f'{name} 至少需要两个操作数')
    if 'driver' in arguments:
        driver = arguments['driver']
        value = driver.id if isinstance(driver, ast.Name) else driver.value if isinstance(driver, ast.Constant) else None
        if value not in ('gaussian', 'uniform', 'cauchy'):
            raise ValueError(f'{name} 的 driver 须为 gaussian、uniform 或 cauchy')
    if 'k' in arguments:
        k = _number(arguments['k'])
        if k is None or k < 1 or int(k) != k:
            raise ValueError(f'{name} 的 k 须为正整数')
    index = _window_operand(name)
    if index is None:
        return 120 if name in {'hump', 'days_from_last_change'} else 0
    window = node.args[index] if len(node.args) > index else next((kv.value for kv in node.keywords if kv.arg == 'n'), None)
    value = _number(window)
    if value is None or not 1 <= value <= 500 or int(value) != value:
        raise ValueError(f'{name} 的窗口须为 1～500 的整数常量')
    return int(value)


def _ppo_warnings(tree, redundancy):
    from single_factor._vendor.alphagen.config import CONSTANTS, DELTA_TIMES, MAX_EXPR_LENGTH
    from single_factor._vendor.alphagen.data.tokens import ConstantToken, DeltaTimeToken, OperatorToken
    from single_factor.expression import NamedFeatureToken, SingleFactorExpressionBuilder

    builder = SingleFactorExpressionBuilder()
    count = 1  # environment starts with BEG_TOKEN
    warnings = ['表达式包含 PPO 会屏蔽的冗余嵌套'] if redundancy else []

    def add(node, window=False):
        nonlocal count
        count += 1
        if isinstance(node, ast.Call):
            cls = _operator_classes().get(_call_name(node))
            if cls is None or node.keywords or len(node.args) != cls.n_args():
                raise ValueError(f'{_call_name(node)} 的调用形式不在 PPO 动作空间内')
            for index, arg in enumerate(node.args):
                add(arg, window=index == _window_operand(_call_name(node)))
            token = OperatorToken(cls)
        elif isinstance(node, ast.Name):
            if not _expression_field(node.id):
                raise ValueError(f'{node.id} 不是 PPO 行情字段')
            token = NamedFeatureToken(node.id)
        else:
            value = _number(node)
            if window and value in DELTA_TIMES:
                token = DeltaTimeToken(int(value))
            elif not window and value in CONSTANTS:
                token = ConstantToken(value)
            else:
                raise ValueError('表达式包含 PPO 未提供的窗口、常量或中缀语法')
        if not builder.validate(token):
            raise ValueError('参数组合无法通过 PPO 表达式构造器')
        builder.add_token(token)

    try:
        add(tree.body)
        if count > MAX_EXPR_LENGTH:
            warnings.append(f'超过 PPO 的 {MAX_EXPR_LENGTH} token 上限（含起始 token）')
        if not builder.is_valid() or not builder.has_operator():
            warnings.append('PPO 表达式须依赖行情字段且至少使用一个算子')
    except ValueError as exc:
        warnings.append(str(exc))
    return warnings


def inspect_expression(expression):
    _single_factor_root()
    try:
        expression = normalize_expression(expression)
        preliminary = ast.parse(expression, mode='eval')
        nodes = list(ast.walk(preliminary))
        drivers = {'gaussian', 'uniform', 'cauchy'}
        function_nodes = {id(node.func) for node in nodes if isinstance(node, ast.Call)}
        fields = sorted({node.id for node in nodes if isinstance(node, ast.Name)
                         and id(node) not in function_nodes and node.id not in drivers})
        allowed_fields = {name for name in fields if _expression_field(name)}
        tree = _validate_ast(expression, dict.fromkeys(allowed_fields | drivers))
    except (SyntaxError, ExpressionError, RecursionError) as exc:
        raise ValueError(str(exc)) from exc
    if len(nodes) > 160 or len(fields) > 24:
        raise ValueError('表达式测试最多支持 160 个 AST 节点和 24 个行情字段')
    if set(fields) - allowed_fields:
        raise ValueError(f'无效行情字段：{", ".join(sorted(set(fields) - allowed_fields))}')

    allowed_strings = {id(arg) for node in ast.walk(tree) if _call_name(node) in {'quantile', 'ts_quantile'}
                       for arg in (*node.args, *(keyword.value for keyword in node.keywords))
                       if isinstance(arg, ast.Constant) and arg.value in drivers}
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant):
            value = node.value
            if type(value) in (int, float) and abs(value) <= 1e6:
                continue
            if type(value) is bool or id(node) in allowed_strings:
                continue
            raise ValueError('表达式常量超出测试范围')
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Pow):
            exponent = _number(node.right)
            if exponent is None or abs(exponent) > 10 or (
                _number(node.left) is None and not any(isinstance(part, ast.Name) and part.id in allowed_fields
                                                     for part in ast.walk(node.left))
            ):
                raise ValueError('中缀幂运算只接受 −10～10 的常量指数。可使用 power(x,y) 测试算子')
    lookbacks = {id(node): _validate_call(node) for node in ast.walk(tree) if isinstance(node, ast.Call)}

    def history(node):
        return lookbacks.get(id(node), 0) + max((history(child) for child in ast.iter_child_nodes(node)), default=0)

    redundancy = [{'operator': _call_name(node), 'expression': ast.unparse(node)}
                  for node in ast.walk(tree) if _redundant(node)]
    result = {'normalized': expression, 'fields': fields, 'ast': _ast_view(tree.body),
              'redundancy': redundancy, 'ppo_warnings': _ppo_warnings(tree, redundancy), 'lookback': history(tree),
              'simplified': ast.unparse(_Simplify().visit(tree))}
    return result, expression


def calculate(expression, pool_id, start_date, end_date):
    info, executable = inspect_expression(expression)
    start, end = date.fromisoformat(start_date), date.fromisoformat(end_date)
    if end < start or (end - start).days > 366 or info['lookback'] > 500:
        raise ValueError('行情测试区间最多 366 个自然日，累计回看最多 500 个交易记录')
    codes = sorted(set(get_pool(pool_id)['codes']))
    start_margin = date.fromordinal(max(1, start.toordinal() - info['lookback'] * 3 - 30))
    sessions = company_source.trading_dates(start_margin.isoformat(), end.isoformat())
    previous = [day for day in sessions if day < start.isoformat()]
    window = [day for day in sessions if day >= start.isoformat()]
    if not window:
        raise ValueError('所选区间没有可用行情交易日')
    days = (previous[-info['lookback']:] if info['lookback'] else []) + window
    if len(days) * len(codes) > 120_000:
        raise ValueError('本次测试超过 120,000 条行情记录，请缩短区间或选择较小的股票池')
    special = (company_source.FUNDAMENTAL_PREFIX, company_source.VALUATION_PREFIX, company_source.DERIVATIVE_PREFIX)
    if any(field.startswith(special) for field in info['fields']):
        with TemporaryDirectory(prefix='quantlab-operator-') as temporary:
            path = Path(temporary) / 'panel.parquet'
            company_source.write_pool_panel(codes, ['close', *info['fields']], path, days[0], days[-1])
            panel = pd.read_parquet(path)
    else:
        panel = company_source.load_panel(codes, days[0], days[-1], columns=info['fields'] or ['close'])
    if panel.empty:
        raise ValueError('股票池在所选区间没有行情数据')
    try:
        alpha = evaluate_expression(executable, panel, output_name='value')
    except ExpressionError as exc:
        raise ValueError(f'表达式计算失败：{exc}') from exc
    alpha['date'] = pd.to_datetime(alpha['date']).dt.strftime('%Y-%m-%d')
    alpha = alpha[alpha['date'].between(start.isoformat(), end.isoformat())].sort_values(['date', 'code'])
    values = pd.to_numeric(alpha['value'], errors='coerce')
    finite = np.isfinite(values)
    rows = alpha.tail(200).assign(value=values.where(finite).astype(object).where(finite, None))
    return {'rows': rows.to_dict('records'), 'row_count': len(alpha), 'valid_count': int(finite.sum()),
            'infinite_count': int(np.isinf(values).sum()), 'warmup_start': days[0]}

