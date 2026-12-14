from pathlib import Path
import subprocess
import sys

import pandas as pd
import pytest

from services import operator_lab_service as lab


@pytest.mark.parametrize('check', [
    "assert len(get_operator_library()['operators']) == 62",
    "assert inspect_operator_expression(OperatorExpressionRequest(expression='close'))['fields'] == ['close']",
    "assert inspect_operator_expression(OperatorExpressionRequest(expression='ts_mean(close,5)'))['lookback'] == 5",
])
def test_operator_lab_starts_from_backend_directory(check):
    backend = Path(__file__).resolve().parents[1]
    script = (
        "import sys; sys.path.insert(0, '.'); "
        "from api.routers.data import get_operator_library, inspect_operator_expression, OperatorExpressionRequest; "
        + check
    )
    result = subprocess.run([sys.executable, '-I', '-c', script], cwd=backend,
                            capture_output=True, text=True, timeout=45)
    assert result.returncode == 0, result.stderr


def test_catalog_matches_registry_and_reports_engine_differences():
    items = {row['name']: row for row in lab.catalog()['operators']}
    assert len(items) == 62
    assert items['ts_corr']['signature'] == 'ts_corr(x, y, n)'
    assert items['ts_corr']['parameters'][-1]['type'] == '正整数窗口'
    assert items['rank']['ppo_difference']
    assert all(row['formula'] and row['missing'] and row['constraints'] for row in items.values())


def test_inspection_validates_and_simplifies_real_operator_calls():
    result = lab.inspect_expression('Abs(abs(Mean(close,5)))')[0]
    assert result['simplified'] == 'abs(ts_mean(close, 5))'
    assert result['redundancy'][0]['operator'] == 'abs'
    assert result['ast']['children']
    for expr in ('ts_mean(close)', 'ts_mean(close,-5)', 'close.__class__', 'close ** (2 ** 999999)',
                 'quantile(close, driver=3)', 'ts_mean(close, n=5, n=10)'):
        with pytest.raises(ValueError):
            lab.inspect_expression(expr)


def test_calculate_evaluates_expression_on_pool_quotes(monkeypatch):
    frame = pd.DataFrame({'date': pd.to_datetime(['2026-01-05', '2026-01-06']), 'code': ['000001'] * 2, 'close': [4.0, 9.0]})
    monkeypatch.setattr(lab, 'get_pool', lambda _: {'codes': ['000001']})
    monkeypatch.setattr(lab.company_source, 'trading_dates', lambda *_: ['2026-01-05', '2026-01-06'])
    monkeypatch.setattr(lab.company_source, 'load_panel', lambda *_, **__: frame)
    result = lab.calculate('sqrt(close)', 'pool', '2026-01-05', '2026-01-06')
    assert [row['value'] for row in result['rows']] == [2.0, 3.0]


def test_calculate_reports_expression_runtime_error(monkeypatch):
    frame = pd.DataFrame({'date': pd.to_datetime(['2026-01-05']), 'code': ['000001'], 'close': [4.0]})
    monkeypatch.setattr(lab, 'get_pool', lambda _: {'codes': ['000001']})
    monkeypatch.setattr(lab.company_source, 'trading_dates', lambda *_: ['2026-01-05'])
    monkeypatch.setattr(lab.company_source, 'load_panel', lambda *_, **__: frame)
    with pytest.raises(ValueError, match='表达式计算失败'):
        lab.calculate('1 / 0', 'pool', '2026-01-05', '2026-01-05')


def test_valuation_expression_uses_aligned_pool_panel(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from api.routers.data import router

    monkeypatch.setattr(lab, 'get_pool', lambda _: {'codes': ['000001']})
    monkeypatch.setattr(lab.company_source, 'trading_dates', lambda *_: ['2026-01-05', '2026-01-06'])

    def write_panel(codes, fields, path, start, end):
        assert codes == ['000001'] and fields == ['close', 'val_EVToFCFF']
        pd.DataFrame({'date': pd.to_datetime([start, end]), 'code': codes * 2,
                      'close': [10.0, 11.0], 'val_EVToFCFF': [None, 2.0]}).to_parquet(path)

    monkeypatch.setattr(lab.company_source, 'write_pool_panel', write_panel)
    app = FastAPI()
    app.include_router(router)
    with TestClient(app) as client:
        result = client.post('/api/operators/calculate', json={'expression': 'ts_mean(val_EVToFCFF,2)',
                             'pool_id': 'pool', 'start_date': '2026-01-05', 'end_date': '2026-01-06'})
        assert result.status_code == 200
        assert result.json()['valid_count'] == 0
        assert [row['value'] for row in result.json()['rows']] == [None, None]
