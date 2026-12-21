from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
import stat
import time

import pytest

from lens_nexus_plugin.approval_rules import ApprovalRuleStore, RuleSelector, RuleUse
from lens_nexus_plugin.read_marks import read_viewer


VIEWER = read_viewer("http://127.0.0.1:55502", "approver", "project")
OTHER = read_viewer("http://127.0.0.1:55502", "clerk", "project")
SELECTOR = RuleSelector("agent", "agy", "project", "Bash", "ab" * 32)


def use(request="r1", **kw):
    return RuleUse("session", "runtime", request, kw.get("deadline", time.time_ns() // 1_000_000 + 60_000))


def create(store, **options):
    receipt = {"requestId": "create", "state": "settled", "resolvedBy": "lens", **options.pop("receipt", {})}
    return store.create_confirmed(VIEWER, SELECTOR, use("create"), "once", receipt, first_winner=options.pop("first_winner", True), **options)


def test_creation_needs_this_direct_reply(tmp_path: Path):
    store = ApprovalRuleStore(tmp_path)
    assert not create(store, first_winner=False)
    for invalid in ({"state": "delivery_unknown"}, {"resolvedBy": "tui"}, {"requestId": "other"}, {"selectedOptionId": "deny"}):
        assert not create(store, receipt=invalid)
    assert store.list_rules(VIEWER) == []
    rule = create(store, label="Repository status")
    assert rule["enabled"] and rule["label"] == "Repository status"
    assert store.list_rules(VIEWER) == [rule]
    assert stat.S_IMODE(store.path.stat().st_mode) == 0o600


def test_exact_selector_and_viewer_controls(tmp_path: Path):
    store = ApprovalRuleStore(tmp_path)
    rule = create(store)
    for name, other in (("agent_id","renamed"), ("harness","codex"), ("project_id","p2"), ("tool_id","Shell"), ("action_digest","cd" * 32)):
        assert store.reserve(VIEWER, replace(SELECTOR, **{name: other}), use()) is None
    for other in (OTHER, read_viewer("http://127.0.0.1:55503", "approver", "project")):
        assert store.list_rules(other) == []
        assert store.reserve(other, SELECTOR, use()) is None
        assert not store.set_enabled(other, rule["id"], False)
        assert not store.delete(other, rule["id"])
    assert store.set_enabled(VIEWER, rule["id"], False)
    assert not store.reserve(VIEWER, SELECTOR, use())
    assert store.set_enabled(VIEWER, rule["id"], True)
    assert store.reserve(VIEWER, SELECTOR, use()) is not None
    assert store.delete(VIEWER, rule["id"])
    assert not store.list_rules(VIEWER)
    assert not store.reserve(VIEWER, SELECTOR, use("new"))


def test_single_use_across_concurrent_watches_restart_and_terminal_races(tmp_path: Path):
    store = ApprovalRuleStore(tmp_path)
    rule = create(store)
    request = use()
    def reserve(_):
        return ApprovalRuleStore(tmp_path).reserve(VIEWER, SELECTOR, request)
    with ThreadPoolExecutor(max_workers=4) as pool:
        tokens = [token for token in pool.map(reserve, range(8)) if token]
    assert len(tokens) == 1
    token = tokens[0]
    assert not store.finish(OTHER, token, "applied")
    assert store.finish(VIEWER, token, "already_settled")
    assert not store.finish(VIEWER, token, "applied")
    assert not reserve(None)
    receipt = store.list_receipts(VIEWER, rule["id"])[0]
    assert receipt["result"] == "already_settled" and set(receipt) == {"id", "ruleId", "result", "atMs"}
    assert store.list_receipts(OTHER) == []


def test_saturated_store_keeps_unexpired_reservations_and_rejects_expired_replay(tmp_path: Path):
    store = ApprovalRuleStore(tmp_path, receipt_capacity=2)
    create(store)
    # Manual creation is not an automatic use receipt.
    assert not store.list_receipts(VIEWER)
    first_use = use()
    t1 = store.reserve(VIEWER, SELECTOR, first_use)
    store.finish(VIEWER, t1, "delivery_unknown")
    assert store.reserve(VIEWER, SELECTOR, use("r2"))
    assert store.reserve(VIEWER, SELECTOR, use("r3")) is None
    assert store.reserve(VIEWER, SELECTOR, first_use) is None
    assert store.reserve(VIEWER, SELECTOR, use("expired", deadline=0)) is None
    with pytest.raises(ValueError):
        store.finish(VIEWER, t1, "raw command should never be recorded")


def test_dispatch_gate_consumes_once_and_disable_cancels_old_claim(tmp_path: Path):
    store = ApprovalRuleStore(tmp_path)
    rule = create(store)
    assert not store.reserve(VIEWER, SELECTOR, use("create"))
    token = store.reserve(VIEWER, SELECTOR, use())
    assert not store.finish(VIEWER, token, "applied")
    assert not store.dispatchable(OTHER, token)
    assert store.set_enabled(VIEWER, rule["id"], False)
    assert store.set_enabled(VIEWER, rule["id"], True)
    assert not store.dispatchable(VIEWER, token)
    assert not store.finish(VIEWER, token, "applied")
    token = store.reserve(VIEWER, SELECTOR, use("new"))
    assert store.dispatchable(VIEWER, token) == rule["id"]
    assert not store.dispatchable(VIEWER, token)
    assert store.finish(VIEWER, token, "applied")


def test_only_expired_claims_make_room_in_bounded_receipts(tmp_path, monkeypatch):
    from lens_nexus_plugin import approval_rules

    now = 1000
    monkeypatch.setattr(approval_rules, "_now_ms", lambda: now)
    store = ApprovalRuleStore(tmp_path, receipt_capacity=2)
    create(store)
    short = use("expires", deadline=1010)
    long = use("retained", deadline=1100)
    token = store.reserve(VIEWER, SELECTOR, short)
    assert store.reserve(VIEWER, SELECTOR, long)
    now = 1020
    assert not store.dispatchable(VIEWER, token)
    assert store.reserve(VIEWER, SELECTOR, use("fresh", deadline=1100))
    assert len(store.list_receipts(VIEWER)) == 2
    assert not store.reserve(VIEWER, SELECTOR, short)
    assert not store.reserve(VIEWER, SELECTOR, long)


def test_database_omits_request_bodies_and_operator_identity(tmp_path):
    store = ApprovalRuleStore(tmp_path)
    create(store, receipt={"rawInput": "a secret command", "message": "a private response"})
    request = RuleUse("private-session", "private-runtime", "private-request", use().deadline_at_ms)
    store.reserve(VIEWER, SELECTOR, request)
    database = store.path.read_bytes()
    assert all(value not in database for value in (
        b"approver", b"127.0.0.1", b"private-session", b"private-runtime",
        b"private-request", b"a secret command", b"a private response",
    ))


def test_wall_clock_rollback_cannot_reopen_a_pruned_receipt(tmp_path, monkeypatch):
    from lens_nexus_plugin import approval_rules

    now = 1000
    monkeypatch.setattr(approval_rules, "_now_ms", lambda: now)
    store = ApprovalRuleStore(tmp_path, receipt_capacity=1)
    rule = create(store)
    old = use("old", deadline=1010)
    token = store.reserve(VIEWER, SELECTOR, old)
    assert store.dispatchable(VIEWER, token) == rule["id"]
    store.finish(VIEWER, token, "applied")
    now = 1030
    assert store.reserve(VIEWER, SELECTOR, use("middle", deadline=1040))
    now = 1050
    assert store.reserve(VIEWER, SELECTOR, use("replacement", deadline=1051))
    now = 1005
    # A cold start with more storage and a rewound local clock must still refuse.
    assert not ApprovalRuleStore(tmp_path, receipt_capacity=2).reserve(VIEWER, SELECTOR, old)
