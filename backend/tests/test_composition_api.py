"""因子组合 API 服务层测试：提交、参数校验、结果读取与选股清单。"""
from __future__ import annotations

import hashlib
import json
from datetime import date
from pathlib import Path

import pandas as pd
import pytest

import common
from errors import DomainError
from custom_bt.composition_trade_rules import CompositionTradeSignals
from repositories import company_source
from schemas import FactorCompositionRequest, FactorCompositionScreenRefreshRequest
from services import composition_service


def _write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def _write_confirmed(run_dir: Path) -> None:
    run_dir.mkdir(parents=True, exist_ok=True)
    rows = [
        {"factor_id": "f1", "accepted": True, "expression": "close", "score": 1.0, "ic": 0.08, "status": "confirmed", "confirmed": True},
        {"factor_id": "f2", "accepted": True, "expression": "ma5", "score": 0.8, "ic": 0.04, "status": "confirmed", "confirmed": True},
    ]
    path = run_dir / "confirmed_factors.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    _write_json(
        run_dir / "confirmation_manifest.json",
        {"status": "finished", "confirmed_sha256": hashlib.sha256(path.read_bytes()).hexdigest()},
    )


@pytest.fixture()
def composition_env(tmp_path, monkeypatch):
    pools_root = tmp_path / "pools"
    runs_root = tmp_path / "factor_runs"
    jobs_root = tmp_path / "jobs"
    results_root = tmp_path / "results" / "saved_backtests"
    pool_dir = pools_root / "pool_a"
    _write_json(
        pool_dir / "manifest.json",
        {
            "pool_id": "pool_a",
            "codes_file": "codes.txt",
            "selection_start": "2024-01-01",
            "selection_end": "2024-01-31",
            "source_signature": "sig",
        },
    )
    (pool_dir / "codes.txt").write_text("000001\n000002\n", encoding="utf-8")
    run_dir = runs_root / "run_a"
    _write_json(
        run_dir / "factor_run.json",
        {
            "run_id": "run_a",
            "pool_id": "pool_a",
            "snapshot_id": "snap_a",
            "source_signature": "sig",
        },
    )
    _write_confirmed(run_dir)
    monkeypatch.setattr(common, "POOLS_ROOT", pools_root)
    monkeypatch.setattr(common, "FACTOR_RUNS_ROOT", runs_root)
    monkeypatch.setattr(common, "JOBS_ROOT", jobs_root)
    monkeypatch.setattr(common, "RESULTS_ROOT", results_root)
    monkeypatch.setattr(common, "SNAPSHOT_ROOT", tmp_path / "snapshots")
    monkeypatch.setattr(company_source, "resolve_data_source", lambda *args, **kwargs: "local")
    monkeypatch.setattr(
        company_source,
        "meta",
        lambda: {"date_min": "2024-01-01", "date_max": "2024-12-31", "source_signature": "sig"},
    )
    from repositories import factor_admission_store, factor_library_store
    from contextlib import nullcontext
    def official(_, pool):
        if pool != "pool_a":
            return []
        return [{"library_factor_id": index, "pool_id": pool, "run_id": source, "factor_id": "same",
                 "expression": expression, "canonical_expression": expression, "effective_expression": expression,
                 "interpretation_expression": expression, "direction": 1, "training_ic": .07}
                for index, source, expression in [(1, "run_a", "close"), (2, "archived", "open")]]
    monkeypatch.setattr(factor_admission_store, "connection", lambda: nullcontext(None))
    monkeypatch.setattr(factor_admission_store, "read_official", official)
    monkeypatch.setattr(factor_library_store, "load_annotations", lambda _: {})
    monkeypatch.setattr(composition_service, "spawn_platform_job", lambda job_dir: None)
    return {
        "tmp": tmp_path,
        "pools_root": pools_root,
        "runs_root": runs_root,
        "jobs_root": jobs_root,
        "results_root": results_root,
    }


def _request(**overrides) -> FactorCompositionRequest:
    payload = {
        "pool_id": "pool_a",
        "library_factor_ids": [1],
        "mutual_ic_threshold": 0.8,
        "z_clip": 3.0,
        "sweep_sizes": [1],
        "max_factors": 1,
        "top_k": 20,
        "start_date": "2024-01-01",
        "end_date": "2024-01-31",
    }
    payload.update(overrides)
    return FactorCompositionRequest(**payload)


def test_create_composition_dispatches_equal_weight_payload(composition_env):
    response = composition_service.create_factor_composition(_request())

    assert response["status"] == "queued"
    assert response["operation"] == "compose_factors"
    assert response["selected_total"] == 1
    assert response["candidate_total"] == 1
    assert any("无法满仓" in warning for warning in response["warnings"])
    job_dir = composition_env["jobs_root"] / response["job_id"]
    config = json.loads((job_dir / "platform_job.json").read_text(encoding="utf-8"))
    payload = config["payload"]
    assert payload["pool_id"] == "pool_a"
    assert "weight_method" not in payload
    assert payload["library_factors"][0]["library_factor_id"] == 1
    assert payload["z_clip"] == 3.0
    assert payload["sweep_sizes"] == [1]
    assert payload["max_factors"] == 1
    assert payload["backtest_config"]["start_date"] == "2024-01-01"
    assert payload["backtest_config"]["end_date"] == "2024-01-31"
    assert payload["backtest_config"]["selection_mode"] == "top_n"
    assert payload["backtest_config"]["selection_quantile"] == 0.1
    assert payload["backtest_config"]["alpha_threshold"] == 0.5
    assert payload["backtest_config"]["buffer_ratio"] == 0.2
    assert payload["factor_run_dirs"] == []
    assert "risk_profile" not in payload


def test_composition_uses_saved_risk_settings_and_caps_requested_factor_count(composition_env, monkeypatch):
    from custom_bt.stock_risk import RiskSettings
    from services import stock_risk_service

    settings = RiskSettings(update_sessions=17).model_dump(mode="json")
    monkeypatch.setattr(stock_risk_service, "latest", lambda _: {"result": {"settings": settings}})
    response = composition_service.create_factor_composition(_request(risk_group="low", max_factors=10, sweep_sizes=[10]))
    config_path = composition_env["jobs_root"] / response["job_id"] / "platform_job.json"
    payload = json.loads(config_path.read_text(encoding="utf-8"))["payload"]
    assert payload["risk_profile"] == {"group": "low", "settings": settings}
    assert payload["max_factors"] == 1
    assert payload["sweep_sizes"] == [1]


def test_create_composition_dispatches_selection_mode(composition_env):
    response = composition_service.create_factor_composition(
        _request(
            selection_mode="buffer",
            selection_quantile=0.2,
            alpha_threshold=1.0,
            buffer_ratio=0.5,
        )
    )

    job_dir = composition_env["jobs_root"] / response["job_id"]
    payload = json.loads((job_dir / "platform_job.json").read_text(encoding="utf-8"))["payload"]
    config = payload["backtest_config"]
    assert config["selection_mode"] == "buffer"
    assert config["selection_quantile"] == 0.2
    assert config["alpha_threshold"] == 1.0
    assert config["buffer_ratio"] == 0.5


@pytest.mark.parametrize("trade_rule", [
    {"rule": "LC", "signals_csv": "date,code,available_date,COLOR\n2024-01-02,1,2024-01-02,1\n"},
    {"rule": "VOTE", "signal_files": {
        "LC": "date,code,available_date,COLOR\n2024-01-02,1,2024-01-02,1\n",
        "XK": "date,code,available_date,XC_COLOR\n2024-01-02,1,2024-01-02,1\n",
        "YOUYOU1": "date,code,available_date,YY\n2024-01-02,1,2024-01-02,36\n",
        "D4": "date,code,available_date,DHT,DIRECT\n2024-01-02,1,2024-01-02,1,10\n",
    }},
])
def test_create_composition_dispatches_archived_trade_rule(composition_env, trade_rule):
    response = composition_service.create_factor_composition(_request(trade_rule=trade_rule))
    job_dir = composition_env["jobs_root"] / response["job_id"]
    job = json.loads((job_dir / "platform_job.json").read_text(encoding="utf-8"))
    assert job["payload"]["trade_rule"] == trade_rule
    with pytest.raises(DomainError, match="只支持 TopK"):
        composition_service.create_factor_composition(_request(selection_mode="buffer", trade_rule=trade_rule))


@pytest.mark.parametrize(
    "overrides, expected",
    [
        ({"mutual_ic_threshold": 1.5}, "mutual_ic_threshold"),
        ({"z_clip": 0}, "z_clip"),
        ({"max_factors": 0}, "max_factors"),
        ({"sweep_sizes": [1, 2]}, "sweep_sizes"),
        ({"library_factor_ids": [1, 2], "max_factors": 1}, "max_factors"),
        ({"library_factor_ids": [999]}, "必须全部已入库"),
        ({"selection_mode": "unknown"}, "selection_mode"),
        ({"selection_quantile": 0}, "selection_quantile"),
        ({"alpha_threshold": float("nan")}, "alpha_threshold"),
        ({"buffer_ratio": -0.1}, "buffer_ratio"),
    ],
)
def test_create_composition_rejects_invalid_requests(composition_env, overrides, expected):
    with pytest.raises(DomainError) as error:
        composition_service.create_factor_composition(_request(**overrides))

    assert error.value.status_code == 422
    assert expected in error.value.detail


def test_create_composition_rejects_pool_mismatch(composition_env):
    with pytest.raises(DomainError, match="属于当前股票池"):
        composition_service.create_factor_composition(_request(pool_id="other_pool"))


@pytest.mark.parametrize("requested", [None, "chosen_snapshot"])
def test_library_composition_uses_shared_panel_without_source_directories(composition_env, requested):
    response = composition_service.create_factor_composition(
        _request(library_factor_ids=[1, 2], max_factors=2, snapshot_id=requested)
    )
    config = composition_env["jobs_root"] / response["job_id"] / "platform_job.json"
    payload = json.loads(config.read_text(encoding="utf-8"))["payload"]
    assert payload["snapshot_id"] == requested
    assert payload["factor_run_dirs"] == []
    assert [(row["factor_id"], row["source_run_id"], row["source_factor_id"]) for row in payload["library_factors"]] == [
        ("library_1", "run_a", "same"), ("library_2", "archived", "same"),
    ]


def test_create_composition_cannot_bypass_library_using_batch(composition_env):
    with pytest.raises(DomainError, match="正式因子库"):
        composition_service.create_factor_composition(_request(library_factor_ids=None, factor_run_ids=["run_a"]))


def test_library_composition_resolves_exact_source_pair(composition_env):
    response = composition_service.create_factor_composition(
        _request(library_factor_ids=None, factor_refs=[{"run_id": "archived", "factor_id": "same"}])
    )
    assert response["library_factor_ids"] == [2]
    assert response["selected_total"] == 1

    with pytest.raises(DomainError, match="必须全部已入库"):
        composition_service.create_factor_composition(
            _request(library_factor_ids=None, factor_refs=[{"run_id": "unlisted", "factor_id": "same"}])
        )


def _write_composition_result(results_root: Path) -> Path:
    composition_dir = results_root / "composite" / "pool_a" / "comp_1"
    size_dir = composition_dir / "comp_1_size_002"
    size_dir.mkdir(parents=True, exist_ok=True)
    _write_json(
        size_dir / "factor_weights.json",
        [
            {
                "factor_id": "f1",
                "weight": 0.5,
                "expression": "close",
                "effective_expression": "close",
                "preprocess": {"clip": 3.0},
                "direction": 1,
                "training_ic": 0.05,
            },
            {
                "factor_id": "f2",
                "weight": 0.5,
                "expression": "open",
                "effective_expression": "open",
                "preprocess": {"clip": 3.0},
                "direction": 1,
                "training_ic": 0.04,
            },
        ],
    )
    _write_json(
        size_dir / "latest_screen.json",
        {
            "signal_date": "2024-01-31",
            "execution_date": None,
            "execution_pending": True,
            "selected_count": 2,
            "rows": [
                {"rank": 1, "code": "000001", "composite_score": 1.2, "selected": True},
                {"rank": 2, "code": "000002", "composite_score": 0.8, "selected": True},
                {"rank": 3, "code": "000003", "composite_score": 0.2, "selected": False},
            ],
        },
    )
    _write_json(
        composition_dir / "composition_manifest.json",
        {
            "composition_id": "comp_1",
            "pool_id": "pool_a",
            "created_at": "2026-11-09T10:00:00",
            "weight_method": "equal",
            "candidate_count": 5,
            "selected_count": 4,
            "completed_sizes": [2],
            "default_size": 2,
            "z_clip": 3.0,
            "sizes": [
                {
                    "size": 2,
                    "output_dir": str(size_dir.resolve()),
                    "composition_metrics": {"ic": 0.05},
                    "backtest_summary": {"sharpe": 1.2},
                    "screen": {"selected_count": 2},
                }
            ],
        },
    )
    return composition_dir


def test_get_composition_and_screen(composition_env, monkeypatch):
    _write_composition_result(composition_env["results_root"])
    monkeypatch.setattr(
        composition_service,
        "_screen_name_map",
        lambda: {"000001": "平安银行", "000002": "万科A"},
    )

    detail = composition_service.get_factor_composition("comp_1", "pool_a")
    assert detail["size"] == 2
    assert detail["available_sizes"] == [2]
    assert detail["manifest"]["weight_method"] == "equal"
    assert [row["factor_id"] for row in detail["weights"]] == ["f1", "f2"]

    screen = composition_service.get_factor_composition_screen("comp_1", "pool_a", limit=2)
    assert screen["size"] == 2
    assert screen["screen"]["returned_rows"] == 2
    assert screen["screen"]["total_returned_rows"] == 3
    assert [row["name"] for row in screen["screen"]["rows"]] == ["平安银行", "万科A"]

    listing = composition_service.get_factor_compositions("pool_a")
    assert listing["total"] == 1
    assert listing["compositions"][0]["composition_id"] == "comp_1"
    assert listing["compositions"][0]["selection_mode"] == "top_n"


def test_refresh_composition_screen_honors_saved_selection_mode(composition_env, monkeypatch):
    composition_dir = _write_composition_result(composition_env["results_root"])
    manifest_path = composition_dir / "composition_manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["backtest_config"] = {
        "top_k": 2,
        "max_weight_per_stock": 0.03,
        "selection_mode": "quantile",
        "selection_quantile": 0.5,
        "alpha_threshold": 0.5,
        "buffer_ratio": 0.2,
    }
    _write_json(manifest_path, manifest)
    monkeypatch.setattr(
        composition_service,
        "_load_refresh_panel",
        lambda *args, **kwargs: (_refresh_panel(), "local"),
    )

    response = composition_service.refresh_factor_composition_screen(
        "comp_1",
        FactorCompositionScreenRefreshRequest(
            pool_id="pool_a", signal_date="2024-02-01", size=2
        ),
    )

    assert response["screen"]["selection_mode"] == "quantile"
    assert response["screen"]["selection_quantile"] == 0.5


def test_refresh_uses_frozen_signals_and_holdings_on_signal_day(composition_env, monkeypatch):
    composition_dir = _write_composition_result(composition_env["results_root"])
    manifest_path = composition_dir / "composition_manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    archived = {"rule": "XK", "signals_csv": "date,code,available_date,XC_COLOR\n"
                "2024-02-01,000001,2024-02-01,4\n2024-02-01,000002,2024-02-01,1\n"}
    manifest["trade_rule"] = CompositionTradeSignals(**archived).metadata
    manifest["snapshot_id"] = "original"
    manifest["backtest_config"] = {"start_date": "2024-02-01", "end_date": "2024-02-02", "top_k": 2,
                                   "selection_mode": "top_n"}
    _write_json(manifest_path, manifest)
    _write_json(composition_dir / "trade_rule_signals.json", archived)
    result = Path(manifest["sizes"][0]["output_dir"])
    (result / "daily_report.csv").write_text("date\n2024-02-01\n2024-02-02\n", encoding="utf-8")
    (result / "positions.csv").write_text("date,code\n2024-02-01,000001\n", encoding="utf-8")

    def original_panel(*args, **kwargs):
        assert kwargs["snapshot_id"] == "original"
        panel = _refresh_panel()
        panel.attrs["snapshot_id"] = "original"
        return panel, "local"

    monkeypatch.setattr(composition_service, "_load_refresh_panel", original_panel)
    response = composition_service.refresh_factor_composition_screen(
        "comp_1", FactorCompositionScreenRefreshRequest(pool_id="pool_a", signal_date="2024-02-01", size=2),
    )
    assert response["screen"]["rule_exit_codes"] == ["000001"]
    assert response["screen"]["holdings_as_of"] == "2024-02-01"
    assert response["screen"]["signal_snapshot_id"] == "original"


def test_get_composition_restores_missing_weight_segments(composition_env):
    composition_dir = _write_composition_result(composition_env["results_root"])
    manifest_path = composition_dir / "composition_manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["source_factor_run_ids"] = ["source_run"]
    _write_json(manifest_path, manifest)

    segments = {"train": {"ic": 0.08}}
    run_dir = common.FACTOR_RUNS_ROOT / "source_run"
    record_path = run_dir / "confirmed_factors.jsonl"
    _write_json(record_path, {"factor_id": "f1", "status": "confirmed", "confirmed": True, "segments": segments})
    _write_json(run_dir / "confirmation_manifest.json", {
        "status": "finished",
        "confirmed_sha256": hashlib.sha256(record_path.read_bytes()).hexdigest(),
    })

    detail = composition_service.get_factor_composition("comp_1", "pool_a")

    assert detail["weights"][0]["segments"] == segments
    assert "segments" not in detail["weights"][1]


def test_get_screen_keeps_selected_rows_beyond_limit(composition_env, monkeypatch):
    composition_dir = _write_composition_result(composition_env["results_root"])
    monkeypatch.setattr(composition_service, "_screen_name_map", lambda: {})
    _write_json(
        composition_dir / "comp_1_size_002" / "latest_screen.json",
        {
            "signal_date": "2024-01-31",
            "execution_date": "2024-02-01",
            "execution_pending": False,
            "rows": [
                {"rank": 1, "code": "000001", "selected": True},
                {"rank": 2, "code": "000002", "selected": False},
                {"rank": 3, "code": "000003", "selected": False},
                {"rank": 4, "code": "000004", "selected": False},
                {"rank": 5, "code": "000005", "selected": True},
            ],
        },
    )

    screen = composition_service.get_factor_composition_screen("comp_1", "pool_a", limit=2)

    assert [row["rank"] for row in screen["screen"]["rows"]] == [1, 2, 5]
    assert screen["screen"]["returned_rows"] == 3
    assert screen["screen"]["total_returned_rows"] == 5


def test_screen_name_lookup_is_optional(monkeypatch):
    composition_service._name_cache = None
    composition_service._name_failed_at = 0.0

    def boom():
        raise RuntimeError("clickhouse offline")

    monkeypatch.setattr(composition_service.live_db, "live_dim_profiles", boom)
    try:
        assert composition_service._screen_name_map() == {}
    finally:
        composition_service._name_cache = None
        composition_service._name_failed_at = 0.0


def _refresh_panel() -> pd.DataFrame:
    panel = pd.DataFrame(
        [
            {"date": "2024-02-01", "code": "000001", "open": 10.0, "close": 10.0, "Ifsuspend": 0, "if_up": 0},
            {"date": "2024-02-01", "code": "000002", "open": 20.0, "close": 20.0, "Ifsuspend": 0, "if_up": 0},
            {"date": "2024-02-02", "code": "000001", "open": 10.5, "close": 10.8, "Ifsuspend": 0, "if_up": 0},
            {"date": "2024-02-02", "code": "000002", "open": 20.5, "close": 20.6, "Ifsuspend": 1, "if_up": 0},
        ]
    )
    panel.attrs["snapshot_id"] = "snap_refresh"
    return panel


def test_refresh_composition_screen_recomputes_next_open(composition_env, monkeypatch):
    composition_dir = _write_composition_result(composition_env["results_root"])
    monkeypatch.setattr(
        composition_service,
        "_load_refresh_panel",
        lambda *args, **kwargs: (_refresh_panel(), "local"),
    )
    request = FactorCompositionScreenRefreshRequest(
        pool_id="pool_a", signal_date="2024-02-01", size=2
    )

    response = composition_service.refresh_factor_composition_screen("comp_1", request)

    screen = response["screen"]
    assert response["composition_id"] == "comp_1"
    assert response["size"] == 2
    assert response["snapshot_id"] == "snap_refresh"
    assert response["data_source"] == "local"
    assert screen["signal_date"] == "2024-02-01"
    assert screen["execution_date"] == "2024-02-02"
    assert screen["execution_pending"] is False
    assert screen["selected_count"] == 1
    assert screen["buyable_count"] == 1
    assert [factor["factor_id"] for factor in screen["factors"]] == ["f1", "f2"]
    by_code = {row["code"]: row for row in screen["rows"]}
    assert by_code["000001"]["status"] == "buyable"
    assert by_code["000001"]["selected"] is True
    assert by_code["000002"]["blocked_reason"] == "next_open_suspended"
    assert by_code["000002"]["selected"] is False

    saved = json.loads(
        (composition_dir / "comp_1_size_002" / "latest_screen.json").read_text(encoding="utf-8")
    )
    assert saved["signal_date"] == "2024-02-01"
    assert saved["execution_date"] == "2024-02-02"
    assert saved["refreshed_at"] == response["refreshed_at"]
    assert saved["refresh_snapshot_id"] == "snap_refresh"
    assert "flat_rows" not in saved
    assert (composition_dir / "comp_1_size_002" / "latest_screen.csv").is_file()

    manifest = json.loads(
        (composition_dir / "composition_manifest.json").read_text(encoding="utf-8")
    )
    entry = manifest["sizes"][0]
    assert entry["screen"]["signal_date"] == "2024-02-01"
    assert entry["screen"]["execution_date"] == "2024-02-02"
    assert entry["screen"]["buyable_count"] == 1
    assert entry["screen_refreshed_at"] == response["refreshed_at"]
    assert entry["screen_refresh_snapshot_id"] == "snap_refresh"


def test_refresh_composition_screen_returns_pending_without_next_trading_day(composition_env, monkeypatch):
    _write_composition_result(composition_env["results_root"])
    panel = _refresh_panel()
    panel = panel[panel["date"] == "2024-02-01"].reset_index(drop=True)
    panel.attrs["snapshot_id"] = "snap_refresh"
    monkeypatch.setattr(
        composition_service,
        "_load_refresh_panel",
        lambda *args, **kwargs: (panel, "local"),
    )

    response = composition_service.refresh_factor_composition_screen(
        "comp_1",
        FactorCompositionScreenRefreshRequest(
            pool_id="pool_a", signal_date="2024-02-01", size=2
        ),
    )

    assert response["screen"]["execution_pending"] is True
    assert response["screen"]["execution_date"] is None
    assert response["refreshed_at"] is None



def test_refresh_composition_screen_rejects_unknown_signal_date(composition_env, monkeypatch):
    _write_composition_result(composition_env["results_root"])
    monkeypatch.setattr(
        composition_service,
        "_load_refresh_panel",
        lambda *args, **kwargs: (_refresh_panel(), "local"),
    )

    with pytest.raises(DomainError) as error:
        composition_service.refresh_factor_composition_screen(
            "comp_1",
            FactorCompositionScreenRefreshRequest(
                pool_id="pool_a", signal_date="2024-01-15", size=2
            ),
        )

    assert error.value.status_code == 422
    assert "没有可用的组合分" in error.value.detail


def test_refresh_composition_screen_rejects_future_signal_date(composition_env):
    _write_composition_result(composition_env["results_root"])

    with pytest.raises(DomainError) as error:
        composition_service.refresh_factor_composition_screen(
            "comp_1",
            FactorCompositionScreenRefreshRequest(
                pool_id="pool_a", signal_date="2099-01-01", size=2
            ),
        )

    assert error.value.status_code == 422
    assert "不能晚于今天" in error.value.detail


def test_load_refresh_panel_requests_signal_window_with_lookback(composition_env, monkeypatch):
    captured: dict = {}

    def fake_load(source, codes, config, **kwargs):
        captured.update(source=source, codes=codes, config=config, kwargs=kwargs)
        return _refresh_panel()

    monkeypatch.setattr(
        composition_service,
        "_generation_pool_source",
        lambda pool_id: ({"pool_id": pool_id}, ["000001", "000002"], "local"),
    )
    monkeypatch.setattr(
        composition_service.company_source, "resolve_data_source", lambda *args, **kwargs: "local"
    )
    monkeypatch.setattr(composition_service, "load_panel_for_pool", fake_load)

    panel, source = composition_service._load_refresh_panel(
        "pool_a", ["ts_mean(close, 5)"], date(2024, 2, 1), None
    )

    assert captured["source"] == "local"
    assert captured["codes"] == ["000001", "000002"]
    assert captured["config"].start_date == "2024-02-01"
    assert captured["config"].end_date == date.today().isoformat()
    assert captured["kwargs"]["pool_id"] == "pool_a"
    assert captured["kwargs"]["lookback_days"] == max(160, composition_service.expression_lookback(
        ["ts_mean(close, 5)"]
    ))
    assert "close" in captured["kwargs"]["fields"]
    assert source == "local"
    assert panel.attrs["snapshot_id"] == "snap_refresh"


def test_get_composition_rejects_unknown_size_and_path_traversal(composition_env):
    _write_composition_result(composition_env["results_root"])

    with pytest.raises(DomainError) as error:
        composition_service.get_factor_composition("comp_1", "pool_a", size=9)
    assert error.value.status_code == 404

    with pytest.raises(DomainError) as error:
        composition_service.get_factor_composition("../comp_1", "pool_a")
    assert error.value.status_code == 404


def test_composition_routes_are_registered():
    from api.main import app

    paths = set(app.openapi().get("paths", {}))
    assert "/api/factor-compositions" in paths
    assert "/api/factor-compositions/{composition_id}/screen" in paths
    assert "/api/factor-compositions/{composition_id}/screen/refresh" in paths
    assert "/api/factor-compositions/{composition_id}" in paths
    assert "/api/factor-compositions/{composition_id}/screen" in paths
