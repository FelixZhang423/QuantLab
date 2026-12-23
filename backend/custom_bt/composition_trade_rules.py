"""Decode archived indicator states and apply them to factor-ranked candidates."""
from __future__ import annotations

import csv
import hashlib
import io
import re
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Iterable, Mapping

import pandas as pd


_FIELDS = {"LC": ("COLOR",), "XK": ("XC_COLOR",), "YOUYOU1": ("YY",), "D4": ("DHT", "DIRECT")}
_SELL_VALUES = {"LC": {"2"}, "XK": {"0", "2", "3", "4"}}


def _signal_rows(rule: str, signals_csv: str):
    fields = _FIELDS[rule]
    reader = csv.DictReader(io.StringIO(signals_csv.lstrip("\ufeff"), newline=""))
    columns = ("date", "code", "available_date", *fields)
    headers = reader.fieldnames or []
    if len(headers) != len(set(headers)) or not set(columns).issubset(headers):
        raise ValueError(f"{rule} 信号 CSV 必须包含 {'、'.join(columns)} 列")
    seen = set()
    for row in reader:
        try:
            day = date.fromisoformat(row["date"].strip())
            available = date.fromisoformat(row["available_date"].strip())
            code = row["code"].strip()
            values = tuple(row[field].strip() for field in fields)
            if None in row or not re.fullmatch(r"[0-9]{1,6}", code) or available < day:
                raise ValueError
            code = code.zfill(6)
        except (AttributeError, ValueError) as exc:
            raise ValueError(f"{rule} 信号 CSV 第 {reader.line_num} 行的日期、股票代码或状态无效") from exc
        key = (day, code)
        if key in seen:
            raise ValueError(f"{rule} 信号 CSV 第 {reader.line_num} 行重复：{day} {code}")
        seen.add(key)
        yield reader.line_num, day, available, code, values


def _decode_d4(signals_csv: str) -> dict[date, dict[str, str]]:
    events = []
    for line, day, available, code, (dht, raw_direct) in _signal_rows("D4", signals_csv):
        try:
            direct = Decimal(raw_direct) if raw_direct else None
            if dht not in {"", "0", "1"} or (direct is not None and not direct.is_finite()):
                raise ValueError
        except (InvalidOperation, ValueError) as exc:
            raise ValueError(f"D4 信号 CSV 第 {line} 行的 DHT 或 DIRECT 无效") from exc
        if dht and direct is not None:
            events.append((available, day, code, dht, direct))

    states: dict[date, dict[str, str]] = {}
    pivots: dict[str, tuple[date, Decimal]] = {}
    for available, day, code, dht, direct in sorted(events):
        pivot = pivots.get(code)
        if dht == "1" and (pivot is None or day > pivot[0]):
            pivots[code] = (day, direct)
        if available == day:
            signal = "neutral"
            if dht == "0" and pivot is not None:
                if direct > pivot[1]:
                    signal = "buy"
                elif direct < pivot[1]:
                    signal = "sell"
            states.setdefault(day, {})[code] = signal
    return states


def _decode(rule: str, signals_csv: str) -> dict[date, dict[str, str]]:
    if rule == "D4":
        return _decode_d4(signals_csv)
    states: dict[date, dict[str, str]] = {}
    for line, day, available, code, (value,) in _signal_rows(rule, signals_csv):
        if not value:
            continue
        if rule == "YOUYOU1" and re.fullmatch(r"[0-9]{1,10}", value):
            signal = {3: "buy", 4: "sell"}.get(int(value) // 10, "neutral")
        elif rule in _SELL_VALUES and (value == "1" or value in _SELL_VALUES[rule]):
            signal = "buy" if value == "1" else "sell"
        else:
            raise ValueError(f"{rule} 信号 CSV 第 {line} 行的状态无效")
        if available == day:
            states.setdefault(day, {})[code] = signal
    return states


class CompositionTradeSignals:
    def __init__(
        self, rule: str, signals_csv: str | None = None, signal_files: Mapping[str, str] | None = None,
    ) -> None:
        if rule == "VOTE":
            if signals_csv is not None or signal_files is None or set(signal_files) != set(_FIELDS):
                raise ValueError("四套规则投票需要分别上传 LC、XK、YOUYOU1 和 D4 的信号 CSV")
            self.metadata = {"rule": rule, "signal_sha256_by_rule": {
                name: hashlib.sha256(signal_files[name].encode("utf-8")).hexdigest() for name in _FIELDS
            }}
            self._states = self._vote(signal_files)
        else:
            if rule not in _FIELDS or not signals_csv or signal_files is not None:
                raise ValueError("单套买卖规则需要上传对应的信号 CSV")
            self.metadata = {"rule": rule, "signal_sha256": hashlib.sha256(signals_csv.encode("utf-8")).hexdigest()}
            self._states = _decode(rule, signals_csv)
        if not self._states:
            raise ValueError("信号 CSV 没有可在信号日收盘使用的买卖记录")

    @staticmethod
    def _vote(signal_files: Mapping[str, str]) -> dict[date, dict[str, str]]:
        votes: dict[date, dict[str, list[str]]] = {}
        for name, content in signal_files.items():
            states = _decode(name, content)
            if not states:
                raise ValueError(f"{name} 信号 CSV 没有可在信号日收盘使用的记录")
            for day, daily in states.items():
                for code, state in daily.items():
                    votes.setdefault(day, {}).setdefault(code, []).append(state)
        return {
            day: {code: "sell" if choices.count("sell") >= 2 else
                  "buy" if choices.count("buy") >= 3 and "sell" not in choices else "neutral"
                  for code, choices in daily.items()}
            for day, daily in votes.items()
        }

    def on(self, signal_date: pd.Timestamp) -> Mapping[str, str]:
        return self._states.get(signal_date.date(), {})

    def validate_coverage(self, quotes: pd.DataFrame, start: str, end: str) -> None:
        start_date, end_date = date.fromisoformat(start), date.fromisoformat(end)
        window = quotes[(quotes["date"] >= pd.Timestamp(start_date)) & (quotes["date"] <= pd.Timestamp(end_date))]
        for day, daily in window.groupby("date"):
            if any(code in self.on(pd.Timestamp(day)) for code in daily["code"]):
                return
        raise ValueError("信号 CSV 在本股票池及回测区间内没有可用记录")


def apply_trade_rule(
    ordered: Iterable[str], existing: Iterable[str], states: Mapping[str, str],
) -> tuple[list[str], dict[str, str], set[str]]:
    held = set(existing)
    exits = {code for code in held if states.get(code) == "sell"}
    candidates = []
    excluded = {}
    for code in ordered:
        state = states.get(code)
        if state == "sell":
            excluded[code] = "rule_sell"
        elif code in held or state == "buy":
            candidates.append(code)
        else:
            excluded[code] = "rule_neutral" if state == "neutral" else "rule_missing"
    return candidates, excluded, exits


def fixed_slot_weight(top_k: int, max_weight_per_stock: float) -> float:
    return min(1.0 / top_k, max_weight_per_stock)
