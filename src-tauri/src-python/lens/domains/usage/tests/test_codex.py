"""Native Codex quota and credit operations. All app-server data is synthetic."""

import json
import sys

import pytest

from lens.domains.usage import codex


def test_read_selects_codex_bucket_and_returns_only_usage_fields(monkeypatch):
    def rpc():
        return {
            "accountId": "DO-NOT-PERSIST",
            "rateLimits": {"primary": {"usedPercent": 11}},
            "rateLimitsByLimitId": {"codex": {
                "planType": "pro", "limitName": "DO-NOT-PERSIST",
                "primary": {"usedPercent": 61, "windowDurationMins": 10080, "resetsAt": 1800000000},
                "secondary": {"usedPercent": 11, "windowDurationMins": 300},
            }},
            "rateLimitResetCredits": {
                "availableCount": 3,
                "credits": [
                    {"id": "DO-NOT-PERSIST", "resetType": "codexRateLimits", "status": "available", "expiresAt": 1890000000},
                    {"resetType": "codexRateLimits", "status": "redeemed", "expiresAt": 1880000000},
                ],
            },
        }

    monkeypatch.setattr(codex, "_rpc", rpc)
    row = codex.read_codex()
    assert row["auth_state"] == "ok"
    assert row["plan"] == "pro"
    assert row["observed_at"] > 0
    week, short = row["windows"]
    assert week["weekly"] and week["percent_left"] == 39 and week["resets_at"] == 1800000000
    assert not short["weekly"] and short["percent_left"] == 89 and short["resets_at"] is None
    assert row["reset_credits"] == {"available_count": 3, "expires_at": [1890000000]}
    assert "DO-NOT-PERSIST" not in json.dumps(row)


def test_unknown_fields_amount_only_and_missing_window(monkeypatch):
    monkeypatch.setattr(codex, "_rpc", lambda *_: {
        "rateLimits": {"planType": "DO-NOT-PERSIST", "primary": {"usedPercent": None}, "secondary": None},
        "rateLimitResetCredits": {"availableCount": 2, "credits": None},
    })
    row = codex.read_codex()
    assert row["plan"] is None
    assert row["windows"] == []
    assert row["reset_credits"] == {"available_count": 2, "expires_at": []}


def fake_server(tmp_path, monkeypatch, lines):
    server = tmp_path / "codex_fixture.py"
    server.write_text(
        "import json,sys\n"
        "def read(): return json.loads(sys.stdin.readline())\n"
        "def emit(value): print(json.dumps(value), flush=True)\n"
        "init = read()\n"
        "assert init['method'] == 'initialize'\n"
        "emit({'id': init['id'], 'result': {'userAgent': 'fixture'}})\n"
        "assert read()['method'] == 'initialized'\n"
        "req = read()\n"
        "assert req['method'] == 'account/rateLimits/read'\n"
        "emit({'method':'account/rateLimits/updated','params':{'accountId':'DO-NOT-PERSIST'}})\n"
        + lines
    )
    monkeypatch.setattr(codex, "_COMMAND", (sys.executable, str(server)))


def test_stdio_waits_for_handshake_and_correlates_response(tmp_path, monkeypatch):
    fake_server(tmp_path, monkeypatch, "emit({'id':req['id'],'result':{'rateLimits':{'planType':'plus','primary':{'usedPercent':0}}}})\n")
    assert codex.read_codex()["plan"] == "plus"


@pytest.mark.parametrize(("message", "expected"), [
    ("HTTP 401 Unauthorized: DO-NOT-PERSIST", "expired"),
    ("403 Forbidden: DO-NOT-PERSIST", "no_access"),
    ("no authenticated account", "not_seen"),
])
def test_rpc_auth_failures_are_sanitized(tmp_path, monkeypatch, message, expected):
    fake_server(tmp_path, monkeypatch, f"emit({{'id':req['id'],'error':{{'code':-32600,'message':{message!r}}}}})\n")
    row = codex.read_codex()
    assert row["auth_state"] == expected
    assert row["windows"] == []
    assert "DO-NOT-PERSIST" not in json.dumps(row)


def test_rpc_transient_error_does_not_leak_response(tmp_path, monkeypatch):
    fake_server(tmp_path, monkeypatch, "emit({'id':req['id'],'error':{'code':-32000,'message':'DO-NOT-PERSIST'}})\n")
    with pytest.raises(RuntimeError, match="^Codex app-server is unavailable") as err:
        codex.read_codex()
    assert "DO-NOT-PERSIST" not in str(err.value)

@pytest.mark.parametrize("before", [None, 61])
def test_empty_codex_reply_cannot_create_or_replace_quota(tmp_path, monkeypatch, before):
    from lens.domains.usage.monitor import UsageMonitor

    store = UsageMonitor(tmp_path / "usage.db")
    if before is not None:
        monkeypatch.setattr(codex, "_rpc", lambda: {"rateLimits": {"primary": {"usedPercent": before}}})
        assert store.poll("codex", 1, now=1000)
    prior = next(row for row in store.snapshot().accounts if row.provider == "codex")
    monkeypatch.setattr(codex, "_rpc", lambda: {"rateLimits": {"primary": {}}, "rateLimitResetCredits": {}})
    assert not store.poll("codex", 1, now=1300)
    row = next(row for row in store.snapshot().accounts if row.provider == "codex")
    assert row.stale and row.windows == prior.windows and row.observed_at == prior.observed_at


@pytest.mark.parametrize("reply", [
    {"rateLimits": {"primary": {"usedPercent": 100}}},
    {"rateLimitResetCredits": {"availableCount": 0}},
])
def test_zero_remaining_and_credit_only_are_usable(monkeypatch, reply):
    monkeypatch.setattr(codex, "_rpc", lambda: reply)
    row = codex.read_codex()
    assert row["auth_state"] == "ok"
    if row["windows"]:
        assert row["windows"][0]["percent_left"] == 0
    else:
        assert row["reset_credits"]["available_count"] == 0
