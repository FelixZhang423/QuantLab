"""Factor admission and within-pool deduplication using transient market data."""
import ast
from datetime import date, datetime
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import pandas as pd

import common
from adapters.expressions import evaluate_expression
from custom_bt.factor_backtest import factor_id
from custom_bt.factor_classification import classify
from custom_bt.pool_source import load_pool_source
from repositories import company_source, factor_admission_store as store, factor_library_store
from repositories.panel_store import expression_fields, expression_lookback

MIN_STOCKS = 20
MIN_SESSIONS = 20


def key(row):
    return row["run_id"], row["factor_id"]


def complexity(row):
    def depth(node):
        return 1 + max(map(depth, ast.iter_child_nodes(node)), default=0)
    try:
        tree = ast.parse(row["canonical_expression"], mode="eval")
    except SyntaxError:
        return float("inf"), float("inf")
    return len(list(ast.walk(tree))), depth(tree)


def is_constant_signal(expression):
    """Prove cancellation for a small set of operators without relying on market data."""
    def fields(node):
        if isinstance(node, ast.Name):
            return {node.id: 1}
        if isinstance(node, ast.Constant) and type(node.value) in (int, float):
            return {} if np.isfinite(float(node.value)) else None
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
            inner = fields(node.operand)
            if isinstance(node.op, ast.USub) and inner is not None:
                return {name: -value for name, value in inner.items()}
            return inner
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Name) or node.keywords:
            return None
        op = node.func.id
        if op in {"reverse", "winsorize"} and len(node.args) == 1:
            inner = fields(node.args[0])
            if op == "winsorize" or inner is None:
                return {} if inner == {} else None
            return {name: -value for name, value in inner.items()}
        if op not in {"add", "sub"} or len(node.args) != 2:
            return None
        left, right = map(fields, node.args)
        if left is None or right is None:
            return None
        sign = 1 if op == "add" else -1
        for name, value in right.items():
            left[name] = left.get(name, 0) + sign * value
        return {name: value for name, value in left.items() if value}

    try:
        return fields(ast.parse(expression, mode="eval").body) == {}
    except (SyntaxError, RecursionError, OverflowError):
        return False


def policy(pool_id, manifest):
    config = json.loads(os.environ.get("QL_FACTOR_ADMISSION_POLICY", "{}"))
    options = config.get(pool_id, {})
    start = date.fromisoformat(options.get("start") or manifest["selection_start"])
    end = date.fromisoformat(options.get("end") or manifest["selection_end"])
    threshold = float(options.get("threshold", .8))
    if start > end or not 0 < threshold <= 1:
        raise ValueError("股票池入库窗口或相关性阈值无效")
    return {"start": start.isoformat(), "end": end.isoformat(), "threshold": threshold}


def valid_signal(frame):
    alpha = frame["alpha"].replace([np.inf, -np.inf], np.nan)
    return frame.assign(alpha=alpha).dropna(subset=["alpha"]).drop_duplicates(["date", "code"])


def correlation(left, right):
    pair = left.merge(right, on=["date", "code"], suffixes=("_l", "_r"))
    daily = []
    for _, group in pair.groupby("date"):
        if len(group) >= MIN_STOCKS and group.alpha_l.nunique() > 1 and group.alpha_r.nunique() > 1:
            value = group.alpha_l.corr(group.alpha_r)
            if np.isfinite(value):
                daily.append(abs(float(value)))
    return (float(np.mean(daily)) if daily else None), len(daily)


def analyze(candidates, members, signals, metadata, progress):
    duplicates = {row["canonical_expression"]: row for row in members}
    decisions = []
    for index, row in enumerate(candidates, 1):
        progress({"completed": index - 1, "total": len(candidates)})
        expr = row["canonical_expression"]
        result = {"factor": row, **metadata, "computed_at": datetime.now().isoformat(timespec="seconds")}
        same = duplicates.get(expr)
        if is_constant_signal(expr):
            result.update(status="rejected", reason="公式化简后为常数，无法区分池内股票")
        elif same:
            result.update(status="rejected", reason="公式重复", representative=list(key(same)))
        elif key(row) not in signals:
            result.update(status="pending", reason="行情或有效信号不足")
        else:
            best = None
            insufficient = False
            for member in duplicates.values():
                other = signals.get(key(member))
                value, days = correlation(signals[key(row)], other) if other is not None else (None, 0)
                if days < MIN_SESSIONS or value is None:
                    insufficient = True
                    continue
                if best is None or value > best[0]:
                    best = (value, days, list(key(member)))
            if best:
                result.update(correlation=best[0], usable_days=best[1], representative=best[2])
            if best and best[0] >= metadata["threshold"]:
                result.update(status="rejected", reason="高相关")
            elif insufficient:
                result.update(status="pending", reason=f"存在少于 {MIN_SESSIONS} 个共同有效交易日的比较")
            else:
                duplicates[expr] = row
                result.update(status="admitted", reason="相关性检查通过" if best else "同池首个因子")
        decisions.append(result)
    progress({"completed": len(candidates), "total": len(candidates)})
    return decisions


def signal_panel(rows, codes, window):
    specs = {}
    fields = {"close"}
    history = 0
    for row in rows:
        expression = row["effective_expression"]
        try:
            fields.update(expression_fields([expression]))
            history = max(history, expression_lookback([expression]))
            specs[key(row)] = expression
        except (ValueError, KeyError, SyntaxError):
            continue
    if not specs:
        return {}
    start = pd.Timestamp(window["start"])
    fetch_start = (start - pd.Timedelta(days=history * 3 + 30)).date()
    with TemporaryDirectory() as tmp:
        path = Path(tmp) / "panel.parquet"
        company_source.write_pool_panel(codes, sorted(fields), path, fetch_start, window["end"])
        panel = pd.read_parquet(path)
    signals = {}
    for identity, expression in specs.items():
        try:
            frame = evaluate_expression(expression, panel, output_name="alpha")
            frame = valid_signal(frame[pd.to_datetime(frame.date).between(start, pd.Timestamp(window["end"]))])
            if sum(group.alpha.nunique() > 1 and len(group) >= MIN_STOCKS for _, group in frame.groupby("date")) >= MIN_SESSIONS:
                signals[identity] = frame
        except (KeyError, TypeError, ValueError, ArithmeticError):
            continue
    return signals


def qualified_factors(pool_id, requested):
    """Load the selected confirmed factors without importing the service layer."""
    manifests, _ = factor_library_store.load_runs(common.FACTOR_RUNS_ROOT, pool_id, "confirmed")
    rows = []
    for run_id, manifest in manifests.items():
        if manifest.get("confirmation_status") != "finished":
            continue
        for index, record in enumerate(manifest.get("confirmed_factors") or [], 1):
            expression = record.get("expression") or ""
            fid = record.get("factor_id") or factor_id(index, expression)
            if (run_id, fid) not in requested:
                continue
            try:
                info = classify(record)
            except (KeyError, TypeError, ValueError, SyntaxError):
                continue
            rows.append({
                "run_id": run_id,
                "pool_id": manifest.get("pool_id"),
                "factor_id": fid,
                "expression": expression,
                "name": record.get("name") or "",
                "created_at": manifest.get("created_at"),
                "local_available": manifest.get("local_available", False),
                **info,
            })
    return rows


def run(pool_id, selection, progress):
    requested = {tuple(item) for item in selection}
    if not requested:
        raise ValueError("请选择待处理因子")

    with store.connection(pool_id) as cur:
        members, saved = store.read(cur, pool_id)
        completed = {key(item["factor"]) for item in saved if item["status"] != "pending"}
        remaining = requested - completed
        candidates = []
        if remaining:
            candidates = [row for row in qualified_factors(pool_id, remaining) if key(row) in remaining]
            known_candidates = {key(row): row for row in candidates}
            for item in saved:
                identity = key(item["factor"])
                if item["status"] == "pending" and identity in remaining and identity not in known_candidates:
                    known_candidates[identity] = item["factor"]
            candidates = list(known_candidates.values())
            if remaining - {key(row) for row in candidates}:
                raise ValueError("所选记录必须为同一股票池的合格因子")

        decisions = []
        if candidates:
            candidates.sort(key=key)
            candidates.sort(key=lambda row: row.get("created_at") or "", reverse=True)
            candidates.sort(key=complexity)
            manifest, codes, _ = load_pool_source(pool_id)
            window = policy(pool_id, manifest)
            known = {row["canonical_expression"] for row in members}
            active = [row for row in candidates
                      if row["canonical_expression"] not in known
                      and not is_constant_signal(row["canonical_expression"])]
            signals = signal_panel(members + active, codes, window) if active else {}
            decisions = analyze(candidates, members, signals, window, progress)
            store.write(cur, pool_id, decisions)

        totals = {status: sum(d["status"] == status for d in decisions)
                  for status in ("admitted", "rejected", "pending")}
        return {"pool_id": pool_id, "decisions": decisions, **totals}
