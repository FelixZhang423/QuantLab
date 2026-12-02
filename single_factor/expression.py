import re
from typing import List, Optional, Sequence, Type

from ._vendor.alphagen.data.expression import (
    Abs,
    BinaryOperator,
    Constant,
    DeltaTime,
    Expression,
    Greater,
    Less,
    Operator,
    Operators,
    PairRollingOperator,
    Reverse,
    RollingOperator,
    Sign,
    TernaryOperator,
    UnaryOperator,
)
from ._vendor.alphagen.data.parser import ExpressionParser, ExpressionParsingError
from ._vendor.alphagen.data.tokens import (
    ConstantToken,
    DeltaTimeToken,
    ExpressionToken,
    OperatorToken,
    SequenceIndicatorToken,
    SequenceIndicatorType,
    Token,
)
from ._vendor.alphagen.data.tree import InvalidExpressionException


_NUMERIC = re.compile(r"[+-]?[\d.]+")

# 横截面变换重复应用时可能改变舍入结果或缺失值，不能按严格幂等处理。
_IDEMPOTENT_UNARY: tuple[Type, ...] = (Abs, Sign)


class NamedFeature(Expression):
    def __init__(self, name: str) -> None:
        self.name = name

    def evaluate(self, data, period=slice(0, 1)):
        return data.feature(self.name, period)

    @property
    def is_featured(self) -> bool:
        return True

    def __str__(self) -> str:
        return f"${self.name}"


class NamedFeatureToken(Token):
    def __init__(self, name: str) -> None:
        self.name = name

    def __str__(self) -> str:
        return f"${self.name}"


class SingleFactorParser(ExpressionParser):
    """Expression parser whose feature vocabulary is supplied at runtime."""

    def __init__(
        self,
        feature_names: Sequence[str],
        operators: Optional[List[Type]] = None,
        ignore_case: bool = True,
    ) -> None:
        # Stored candidates use canonical quantops names (rank/ts_mean), not class names.
        from adapters.operator_registry import load_alphagen_operator_map
        canonical_operators = load_alphagen_operator_map()
        super().__init__(
            operators or Operators,
            ignore_case=ignore_case,
            non_positive_time_deltas_allowed=False,
            additional_operator_mapping={
                "Max": [Greater],
                "Min": [Less],
                **{name: [operator] for name, operator in canonical_operators.items()},
            },
        )
        self._named_features = {name.lower(): name for name in feature_names}

    def _get_next_item(self):
        top = self._pop_token()
        if top == "$":
            name = self._pop_token()
            if name not in self._named_features:
                raise ExpressionParsingError(f"Can't find the feature {name}")
            return NamedFeature(self._named_features[name])
        if self._tokens_eq(top, "Constant"):
            if self._pop_token() != "(":
                raise ExpressionParsingError("Constant should be followed by a left parenthesis")
            value = self._to_float(self._pop_token())
            if self._pop_token() != ")":
                raise ExpressionParsingError("Constant should be closed by a right parenthesis")
            return Constant(value)
        if _NUMERIC.fullmatch(top) is not None:
            value = self._to_float(top)
            if self._peek_token() == "d":
                self._pop_token()
                return self._as_delta_time(value)
            return Constant(value)
        if top in self._named_features:
            return NamedFeature(self._named_features[top])
        if (operators := self._operators.get(top)) is not None:
            return operators
        raise ExpressionParsingError(f"Cannot find the operator/feature name {top}")


class SingleFactorExpressionBuilder:
    def __init__(self) -> None:
        self.stack: List[Expression] = []

    def get_tree(self) -> Expression:
        if len(self.stack) != 1:
            raise InvalidExpressionException(
                f"Expected only one tree, got {len(self.stack)}"
            )
        return self.stack[0]

    def add_token(self, token: Token) -> None:
        if not self.validate(token):
            raise InvalidExpressionException(
                f"Token {token} not allowed here, stack: {self.stack}"
            )
        if isinstance(token, OperatorToken):
            children = [self.stack.pop() for _ in range(token.operator.n_args())]
            self.stack.append(token.operator(*reversed(children)))
        elif isinstance(token, (NamedFeatureToken,)):
            self.stack.append(NamedFeature(token.name))
        elif isinstance(token, ConstantToken):
            self.stack.append(Constant(token.constant))
        elif isinstance(token, DeltaTimeToken):
            self.stack.append(DeltaTime(token.delta_time))
        elif isinstance(token, ExpressionToken):
            self.stack.append(token.expression)
        else:
            raise TypeError(f"unsupported token: {token}")

    def is_valid(self) -> bool:
        return len(self.stack) == 1 and self.stack[0].is_featured

    def has_operator(self) -> bool:
        """最终表达式是否至少使用了一个算子。

        裸字段（如 ``$close``）或裸常数虽然也是合法表达式，但不构成因子，
        不应作为 PPO 的终止状态或合格因子。
        """
        return len(self.stack) == 1 and isinstance(self.stack[0], Operator)

    def validate(self, token: Token) -> bool:
        if isinstance(token, OperatorToken):
            return self.validate_op(token.operator)
        if isinstance(token, DeltaTimeToken):
            return self.validate_dt()
        if isinstance(token, ConstantToken):
            return self.validate_const()
        if isinstance(token, (NamedFeatureToken, ExpressionToken)):
            return self.validate_featured_expr()
        return False

    def validate_op(self, op: Type) -> bool:
        if len(self.stack) < op.n_args():
            return False
        if issubclass(op, UnaryOperator):
            return self.stack[-1].is_featured
        if issubclass(op, BinaryOperator):
            return (
                self.stack[-1].is_featured or self.stack[-2].is_featured
            ) and not isinstance(self.stack[-1], DeltaTime) \
                and not isinstance(self.stack[-2], DeltaTime)
        if issubclass(op, RollingOperator):
            return (
                isinstance(self.stack[-1], DeltaTime)
                and self.stack[-2].is_featured
            )
        if issubclass(op, PairRollingOperator):
            return (
                isinstance(self.stack[-1], DeltaTime)
                and self.stack[-2].is_featured
                and self.stack[-3].is_featured
            )
        if issubclass(op, TernaryOperator):
            return (
                (self.stack[-1].is_featured or self.stack[-2].is_featured or self.stack[-3].is_featured)
                and not isinstance(self.stack[-1], DeltaTime)
                and not isinstance(self.stack[-2], DeltaTime)
                and not isinstance(self.stack[-3], DeltaTime)
            )
        return False

    def is_redundant_unary(self, op: Type) -> bool:
        """当前栈顶已经包含该单目算子时，再加一层不产生新信息。

        ``abs(abs(x)) == abs(x)``；``reverse(reverse(x)) == x``；
        ``abs(reverse(x)) == abs(x)``。这些重复层是 PPO 用来凑长度的
        无效 token，应在动作掩码阶段直接禁止。
        """
        if not self.stack or not issubclass(op, UnaryOperator):
            return False
        operand = self.stack[-1]
        if issubclass(op, Abs):
            return isinstance(operand, (Abs, Reverse))
        if issubclass(op, Reverse):
            return isinstance(operand, Reverse)
        if issubclass(op, _IDEMPOTENT_UNARY):
            return isinstance(operand, op)
        return False

    def validate_operator(self, op: Type) -> bool:
        """动作掩码使用的逐算子校验：结构合法且不是冗余的单目套娃。"""
        return self.validate_op(op) and not self.is_redundant_unary(op)

    def validate_dt(self) -> bool:
        return bool(self.stack) and self.stack[-1].is_featured

    def validate_const(self) -> bool:
        return not self.stack or self.stack[-1].is_featured

    def validate_featured_expr(self) -> bool:
        return not (self.stack and isinstance(self.stack[-1], DeltaTime))


def required_history(expr: Expression) -> int:
    """历史需求沿表达式路径累加；并行分支取最大值。"""
    children = [child for child in getattr(expr, "operands", ()) if isinstance(child, Expression) and not isinstance(child, DeltaTime)]
    history = max((required_history(child) for child in children), default=0)
    if isinstance(expr, (RollingOperator, PairRollingOperator)):
        from ._vendor.alphagen.data.expression import Ref, Delta
        history += expr._delta_time if isinstance(expr, (Ref, Delta)) else expr._delta_time - 1
    return history


def simplify_expression(expr: Expression) -> Expression:
    """折叠生成表达式中已知等价的冗余单目层。

    递归重建保留原始算子节点类型，滚动/配对算子的时间窗口不变。
    """
    if isinstance(expr, Abs):
        inner = simplify_expression(expr.operands[0])
        if isinstance(inner, Abs):
            return inner
        if isinstance(inner, Reverse):
            # abs(-x) == abs(x)
            return simplify_expression(Abs(inner.operands[0]))
        return Abs(inner)
    if isinstance(expr, Reverse):
        inner = simplify_expression(expr.operands[0])
        if isinstance(inner, Reverse):
            # -(-x) == x
            return inner.operands[0]
        return Reverse(inner)
    if isinstance(expr, _IDEMPOTENT_UNARY):
        inner = simplify_expression(expr.operands[0])
        if isinstance(inner, type(expr)):
            return inner
        return type(expr)(inner)
    if isinstance(expr, RollingOperator):
        return type(expr)(simplify_expression(expr._operand), expr._delta_time)
    if isinstance(expr, PairRollingOperator):
        return type(expr)(
            simplify_expression(expr._lhs),
            simplify_expression(expr._rhs),
            expr._delta_time,
        )
    if isinstance(expr, TernaryOperator):
        return type(expr)(*(simplify_expression(item) for item in expr.operands))
    if isinstance(expr, BinaryOperator):
        return type(expr)(*(simplify_expression(item) for item in expr.operands))
    if isinstance(expr, UnaryOperator):
        return type(expr)(simplify_expression(expr.operands[0]))
    return expr
