from datetime import date, timedelta

import numpy as np
import pandas as pd

from custom_bt import factor_admission as admission


def factor(identifier, expression):
    return {"run_id": "batch", "factor_id": identifier, "canonical_expression": expression}


def signal(values, count=20):
    days = [date(2024, 1, 1) + timedelta(days=i) for i in range(count)]
    return pd.DataFrame([(d, i, v) for d in days for i, v in enumerate(values)],
                        columns=["date", "code", "alpha"])


def test_dedup_exact_and_opposite_only_retained_factors_compare():
    a, b, c, same = (factor("a", "rank(close)"), factor("b", "reverse(rank(close))"),
                     factor("c", "rank(volume)"), factor("same", "rank(close)"))
    values = np.arange(20)
    alphas = {admission.key(a): signal(values), admission.key(b): signal(-values),
              admission.key(c): signal((-1)**values)}
    result = admission.analyze([a, b, c, same], [], alphas, {"threshold": .8}, lambda _: None)
    assert [r["status"] for r in result] == ["admitted", "rejected", "admitted", "rejected"]
    assert result[1]["correlation"] > .999
    assert result[1]["usable_days"] == 20 and result[1]["representative"] == ["batch", "a"]
    assert result[3]["reason"] == "公式重复"


def test_pairwise_missing_history_never_admits():
    a, b = factor("a", "rank(close)"), factor("b", "rank(volume)")
    alphas = {admission.key(a): signal(np.arange(20)),
              admission.key(b): signal(np.arange(20), count=19)}
    result = admission.analyze([b], [a], alphas, {"threshold": .8}, lambda _: None)
    assert result[0]["status"] == "pending"


def test_only_selected_pending_factors_are_processed(monkeypatch):
    from contextlib import contextmanager

    done = factor("admitted", "rank(close)")
    chosen = factor("selected", "sub(amount,amount)")
    unselected = factor("not_selected", "sub(close,close)")

    @contextmanager
    def session(pool):
        assert pool == "pool-a"
        yield None

    monkeypatch.setattr(admission.store, "connection", session)
    monkeypatch.setattr(admission.store, "read", lambda *_: ([done], [{"factor": done, "status": "admitted"}]))
    monkeypatch.setattr(admission, "qualified_factors", lambda *_: [done, chosen, unselected])
    monkeypatch.setattr(admission, "load_pool_source",
                        lambda _: ({"selection_start": "2024-01-01", "selection_end": "2024-12-31"}, [], "local"))
    written = []
    monkeypatch.setattr(admission.store, "write", lambda _, pool, decisions: written.extend(decisions))
    result = admission.run("pool-a", [admission.key(done), admission.key(chosen)], lambda _: None)
    assert result["rejected"] == 1
    assert [item["factor"] for item in written] == [chosen]


def test_structural_constant_factors_are_rejected_without_market_data():
    formulas = [
        "sub(sub(amount,5.0),amount)",
        "sub(amount,sub(amount,-5.0))",
        "sub(sub(amount,-5.0),amount)",
        "sub(add(-5.0,amount),amount)",
        "winsorize(winsorize(add(sub(sub(1.0,amount),5.0),amount)))",
    ]
    rows = [factor(str(index), formula) for index, formula in enumerate(formulas)]
    nonconstant = factor("variable", "sub(sub(amount,5.0),volume)")
    decisions = admission.analyze(rows + [nonconstant], [], {}, {"threshold": .8}, lambda _: None)
    assert all(item["status"] == "rejected" and "常数" in item["reason"] for item in decisions[:-1])
    assert decisions[-1]["status"] == "pending"
