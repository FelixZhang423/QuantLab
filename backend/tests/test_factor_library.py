import hashlib
import json

from custom_bt import factor_classification as classifier
from repositories import mysql_store
from services import factor_library as lib


def test_same_expression_opposite_directions():
    expr = "reverse(quantile(winsorize(amount)))"
    low = classifier.classify({"expression": expr, "segments": {"train": {"ic": .1}}})
    high = classifier.classify({"expression": expr, "segments": {"train": {"ic": -.1}}})
    assert low["category"] == high["category"] == "成交活跃度"
    assert "较低" in low["preference"] and "较高" in high["preference"]
    assert high["effective_expression"] == f"-({expr})"
    assert classifier.classify({"expression": expr})["preference"] == "训练方向依据不足"


def test_compound_preference_targets_product():
    row = classifier.classify({"expression": "sign(normalize(mul(ma47,volume)))", "ic": -.06})
    assert row["category"] == "量价关系" and "乘积低于" in row["preference"]


def test_historical_override_uses_the_executed_expression_for_interpretation():
    row = classifier.classify({
        "expression": "rank(amount)", "backtest_expression": "reverse(rank(amount))",
        "segments": {"train": {"ic": -.1}},
    })
    assert row["canonical_expression"] == "rank(amount)"
    assert row["interpretation_expression"] == "reverse(rank(amount))"
    assert row["effective_expression"] == "-(reverse(rank(amount)))"
    assert "较高" in row["preference"]


def test_catalog_confirmation_source_filters_and_review(tmp_path, monkeypatch):
    monkeypatch.setattr(lib.common, "FACTOR_RUNS_ROOT", tmp_path)
    monkeypatch.setattr(lib.common, "VAR_ROOT", tmp_path)
    monkeypatch.setattr(mysql_store, "load_settings", lambda: None)
    for run, pool, ic, published in [("r1", "A", .1, True), ("r2", "B", -.1, False)]:
        root = tmp_path / run
        root.mkdir()
        (root / "factor_run.json").write_text(json.dumps({"pool_id": pool, "run_id": run}))
        candidate = {"factor_id": "f", "expression": "reverse(amount)", "ic": ic}
        (root / "candidate_factors.jsonl").write_text(json.dumps(candidate))
        if published:
            confirmed = json.dumps(dict(candidate, confirmed=True, status="confirmed")).encode()
            (root / "confirmed_factors.jsonl").write_bytes(confirmed)
            (root / "confirmation_manifest.json").write_text(json.dumps(
                {"status": "finished", "confirmed_sha256": hashlib.sha256(confirmed).hexdigest()}))
    assert lib.library()["total"] == 1
    assert lib.library(pool_id="B")["total"] == 0
    assert lib.library(scope="all")["total"] == 2
    assert lib.library(scope="all", limit=1, offset=1)["rows"][0]["pool_id"] in {"A", "B"}
    lib.save_review("reverse(amount)", 1, "成交活跃度", "人工修订")
    assert lib.library(q="人工")["total"] == 1
    assert lib.library(pool_id="B", scope="all")["rows"][0]["source"] == "规则"
    cat = next(c for c in lib.library()["categories"] if c["name"] == "成交活跃度")
    assert cat["count"] == 1

def test_backfill_shares_interpretation_and_preserves_manual_review(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from custom_bt.ai_research import llm_client
    from custom_bt.factor_interpretation import backfill_interpretations

    monkeypatch.setattr(lib.common, "FACTOR_RUNS_ROOT", tmp_path)
    monkeypatch.setattr(lib.common, "VAR_ROOT", tmp_path)
    monkeypatch.setattr(mysql_store, "load_settings", lambda: None)
    for pool, ic, confirmed in (("A", -.1, True), ("B", -.2, True), ("C", .3, True), ("D", -.4, False), ("E", .5, True)):
        root = tmp_path / pool
        root.mkdir()
        record = {"expression": {"D": "rank(volume)", "E": "rank(close)"}.get(pool, "rank(amount)"),
                  "factor_id": "f", "segments": {"train": {"ic": ic}}}
        (root / "factor_run.json").write_text(json.dumps({"pool_id": pool}), encoding="utf-8")
        (root / "candidate_factors.jsonl").write_text(json.dumps(record), encoding="utf-8")
        if confirmed:
            payload = json.dumps(dict(record, confirmed=True, status="confirmed")).encode()
            (root / "confirmed_factors.jsonl").write_bytes(payload)
            (root / "confirmation_manifest.json").write_text(json.dumps(
                {"status": "finished", "confirmed_sha256": hashlib.sha256(payload).hexdigest()}), encoding="utf-8")

    calls = []
    malformed = True
    def complete(prompt, system):
        payload = json.loads(prompt)
        calls.append(list(payload["有效表达式"].values()))
        assert set(payload) == {"类别", "原始表达式", "有效表达式", "术语"}
        return SimpleNamespace(parsed={key: {
            "name": "低成交额倾向",
            "category": [] if malformed and payload["有效表达式"][key] == "rank(close)" else "成交活跃度",
            "preference": "偏向池内低成交额股票",
            "calculation": "在所选股票池内计算成交额横截面排名。",
            "economic_meaning": "反映成交活跃度暴露。",
        } for key in payload["有效表达式"]})

    monkeypatch.setattr(llm_client, "resolve_llm_settings", lambda *a: {"provider": "deepseek", "api_key": "test"})
    monkeypatch.setattr(llm_client, "create_llm_client", lambda *a: SimpleNamespace(complete_json=complete))
    assert backfill_interpretations(tmp_path, tmp_path, pool_id="A", job_id="test-interp")["completed"] == 1
    assert calls == [["-(rank(amount))"]]
    rows = {row["pool_id"]: row for row in lib.library(scope="all")["rows"]}
    assert rows["A"]["name"] == rows["B"]["name"] == "低成交额倾向"
    assert rows["A"]["training_ic"] == -.1 and rows["B"]["training_ic"] == -.2
    assert "训练集 IC 为负，因此反向使用。" in rows["B"]["explanation"]
    assert rows["C"]["name"] == ""
    assert rows["D"]["interpretation_status"] == "pending"
    assert not rows["D"]["confirmed"]
    assert backfill_interpretations(tmp_path, tmp_path, pool_id="D")["completed"] == 0
    lib.save_review("rank(amount)", -1, "成交活跃度", "人工偏好", "人工命名", "人工计算。", "人工含义。")
    assert backfill_interpretations(tmp_path, tmp_path, pool_id="A")["completed"] == 0
    row = lib.library(pool_id="B", q="人工命名")["rows"][0]
    assert row["name"] == "人工命名" and row["source"] == "人工复核"
    assert row["explanation"] == "人工计算。训练集 IC 为负，因此反向使用。人工含义。"
    assert row["model_interpretation"]["trigger"] == "backfill"
    assert row["model_interpretation"]["job_id"] == "test-interp"
    assert row["model_interpretation"]["interpreted_at"]
    assert calls == [["-(rank(amount))"]]
    result = backfill_interpretations(tmp_path, tmp_path)
    assert (result["completed"], result["pending"]) == (1, 1)
    assert set(calls[-1]) == {"rank(amount)", "rank(close)"}
    malformed = False
    result = backfill_interpretations(tmp_path, tmp_path)
    assert (result["completed"], result["pending"]) == (1, 0)
    assert calls[-1] == ["rank(close)"]


def test_library_endpoint_uses_pool_filter(tmp_path, monkeypatch):
    from api.main import app
    from api.routers.factor_library import Backfill, router

    monkeypatch.setattr(lib.common, "FACTOR_RUNS_ROOT", tmp_path)
    monkeypatch.setattr(lib.common, "VAR_ROOT", tmp_path)
    monkeypatch.setattr(lib.common, "JOBS_ROOT", tmp_path / "jobs")
    monkeypatch.setattr(mysql_store, "load_settings", lambda: None)
    spawned = []
    monkeypatch.setattr("workers.job_dispatcher.spawn_platform_job", spawned.append)

    routes = {route.path: route for route in router.routes}
    assert routes.keys() <= app.openapi()["paths"].keys()
    route = routes["/api/factor-library"]
    response = route.endpoint(pool_id="empty", offset=0, limit=20)
    assert response["total"] == 0
    assert len(response["categories"]) == len(classifier.CATEGORIES)

    route = routes["/api/factor-library/interpretations/backfill"]
    response = route.endpoint(Backfill(pool_id="empty"))
    assert route.status_code == 202 and route.methods == {"POST"}
    assert spawned[0].name == response["job_id"]
    assert json.loads((spawned[0] / "platform_job.json").read_text("utf-8"))["payload"] == {"pool_id": "empty"}

def test_admission_statistics_use_pool_and_batch_before_status_and_pagination(monkeypatch):
    from contextlib import contextmanager
    from repositories import factor_admission_store

    def row(fid, run_id, pool_id, category="成交活跃度", interpretation="ready"):
        return {"factor_id": fid, "run_id": run_id, "pool_id": pool_id,
                "category": category, "interpretation_status": interpretation,
                "canonical_expression": f"rank({fid})", "expression": f"rank({fid})"}

    a = {**row("amount", "run-a", "pool-a"), "library_factor_id": 101, "effective_expression": "rank(amount)"}
    b = row("volume", "run-a", "pool-a")
    c = row("open", "run-b", "pool-b", category="待分类", interpretation="pending")
    d = row("close", "run-a", "pool-a")
    official, decisions = [a, c], [
        {"factor": a, "status": "admitted"}, {"factor": c, "status": "admitted"},
        {"factor": d, "status": "rejected"},
    ]

    @contextmanager
    def connection():
        yield None

    monkeypatch.setattr(factor_admission_store, "connection", connection)
    monkeypatch.setattr(factor_admission_store, "read", lambda _, pool: (
        [r for r in official if not pool or r["pool_id"] == pool],
        [d for d in decisions if not pool or d["factor"]["pool_id"] == pool],
    ))
    monkeypatch.setattr(lib, "library", lambda pool_id, limit: {
        "rows": [r for r in [row("amount", "run-a", "pool-a"), b, c, d] if not pool_id or r["pool_id"] == pool_id],
        "categories": [{"name": name} for name in classifier.CATEGORIES],
    })

    qualified = lib.admission_library("pool-a", "run-a", None, "", "admission", 0, 1, "pending")
    assert [r["factor_id"] for r in qualified["rows"]] == ["volume"]
    assert qualified["statistics"] == {"total": 3, "pending": 1, "admitted": 1, "rejected": 1}

    catalog = lib.admission_library("", None, "成交活跃度", "", "official", 0, 1, "")
    assert catalog["total"] == 1
    assert catalog["rows"][0]["library_factor_id"] == 101
    assert catalog["rows"][0]["effective_expression"] == "rank(amount)"
    assert catalog["statistics"] == {
        "total": 2, "stock_pools": 2,
        "classified_categories": 1, "interpreted": 1,
    }
    filtered = lib.admission_library("pool-b", None, None, "", "official", 0, 1, "")
    assert filtered["statistics"]["stock_pools"] == 1
