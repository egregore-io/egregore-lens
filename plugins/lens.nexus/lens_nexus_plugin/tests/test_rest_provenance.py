"""RED pins (Maintainer m_54fb80c3, revised m_9e074404): lab REST provenance.

Replacement seam, revised per Maintainer's four points:

  * CENTRALIZED allowlisted recorder inside the single ``_get`` funnel —
    never scattered per-route call sites.  Allowlist: whoami, members,
    threads, thread history, dm history.  Nothing else ever records.
  * Every row carries runId + readinessSha256 (lab env binding) and the
    ACTUAL ``authenticated`` boolean of the outgoing request (view-as
    ``anonymous=True`` reads record authenticated=False).
  * Product-path whoami: after a successful visible login the plugin
    itself reads /api/v1/whoami (canonical human identity — authenticated
    /members holds agents only) and that read records provenance.
  * Lab-gated (NEXUS_LAB_ROOT), bounded, swallowed, write-only.

Tests-first RED — the recorder and the whoami read do not exist yet.
No runtime (mock transport only).
"""

import asyncio
import json

import httpx

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import (
    NexusDmHistoryArgs,
    NexusEmptyArgs,
    NexusHistoryArgs,
    NexusLoginArgs,
    NexusThreadHistoryArgs,
    NexusThreadsArgs,
)

_RUN_ID = "v015-prov-test"
_READINESS = "feedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedface"


class _Storage:
    def __init__(self):
        self._kv = {
            "bearer": "tok_provenance",
            "bearerGatewayUrl": "http://localhost:19999",
        }

    def get(self, key, default=None):
        return self._kv.get(key, default)

    def set(self, key, value):
        self._kv[key] = value


class _Host:
    def __init__(self):
        self.storage = _Storage()


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _backend(monkeypatch):
    backend = NexusBackend(_Host())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args: None)
    return backend


def _mock_async_client(monkeypatch, handler):
    real_client = backend_module.httpx.AsyncClient

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)


def _handler(request):
    path = request.url.path
    if path == "/api/v1/whoami":
        return httpx.Response(
            200, json={"name": "director", "kind": "human", "session_id": "s1"}
        )
    if path == "/api/v1/members":
        return httpx.Response(200, json={"members": []})
    if path == "/api/v1/threads":
        return httpx.Response(200, json={"threads": []})
    if path.endswith("/history"):
        return httpx.Response(200, json={"entries": []})
    return httpx.Response(200, json={"ok": True})


def _lab_env(monkeypatch, tmp_path):
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))
    monkeypatch.setenv("NEXUS_V015_RUN_ID", _RUN_ID)
    monkeypatch.setenv("NEXUS_V015_READINESS_LEDGER_SHA256", _READINESS)


def _rows(lab_root):
    file = lab_root / "lab" / "rest-provenance.jsonl"
    assert file.exists(), "rest-provenance.jsonl was not written"
    return [json.loads(line) for line in file.read_text().splitlines() if line]


def _row_for(lab_root, path):
    matches = [row for row in _rows(lab_root) if row.get("path") == path]
    assert matches, f"no provenance row for {path}"
    return matches[-1]


# -- allowlisted reads record ------------------------------------------------


def test_members_read_records_bound_authenticated_row(monkeypatch, tmp_path):
    _lab_env(monkeypatch, tmp_path)
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, _handler)

    _run(backend.members(NexusEmptyArgs(), object()))

    row = _row_for(tmp_path, "/api/v1/members")
    assert row["runId"] == _RUN_ID
    assert row["readinessSha256"] == _READINESS
    assert row["authenticated"] is True


def test_threads_read_records_row(monkeypatch, tmp_path):
    _lab_env(monkeypatch, tmp_path)
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, _handler)

    _run(backend.threads(NexusThreadsArgs(), object()))

    row = _row_for(tmp_path, "/api/v1/threads")
    assert row["authenticated"] is True


def test_thread_history_records_row(monkeypatch, tmp_path):
    _lab_env(monkeypatch, tmp_path)
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, _handler)

    _run(backend.thread_history(NexusThreadHistoryArgs(name="core-leads"), object()))

    row = _row_for(tmp_path, "/api/v1/threads/core-leads/history")
    assert row["runId"] == _RUN_ID
    assert row["authenticated"] is True


def test_dm_history_records_row(monkeypatch, tmp_path):
    _lab_env(monkeypatch, tmp_path)
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, _handler)

    _run(backend.dm_history(NexusDmHistoryArgs(name="Proctor"), object()))

    row = _row_for(tmp_path, "/api/v1/dms/Proctor/history")
    assert row["authenticated"] is True


def test_dm_history_view_as_records_authenticated_false(monkeypatch, tmp_path):
    """The deliberate anonymous ?me= view-as read (#78) still records —
    but truthfully, so the driver can refuse it for canonical evidence."""
    _lab_env(monkeypatch, tmp_path)
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, _handler)

    _run(backend.dm_history(NexusDmHistoryArgs(name="organizer", me="integrator"), object()))

    row = _row_for(tmp_path, "/api/v1/dms/organizer/history")
    assert row["authenticated"] is False


# -- product-path whoami -----------------------------------------------------


def test_login_reads_whoami_and_records_row(monkeypatch, tmp_path):
    """Canonical human identity: after a successful visible login the
    PRODUCT reads /api/v1/whoami (members holds agents only) and the read
    records an authenticated provenance row."""
    _lab_env(monkeypatch, tmp_path)
    backend = _backend(monkeypatch)

    def handler(request):
        if request.url.path == "/api/login":
            return httpx.Response(
                200,
                headers=[
                    ("set-cookie", "nexus_human=h1; Path=/"),
                    ("set-cookie", "nexus_csrf=c1; Path=/"),
                ],
                json={"ok": True},
            )
        return _handler(request)

    _mock_async_client(monkeypatch, handler)

    _run(backend.login(NexusLoginArgs(name="director", password="pw"), object()))

    row = _row_for(tmp_path, "/api/v1/whoami")
    assert row["authenticated"] is True
    assert row["payload"]["kind"] == "human"


# -- allowlist + gate guards -------------------------------------------------


def test_non_allowlisted_paths_never_record(monkeypatch, tmp_path):
    _lab_env(monkeypatch, tmp_path)
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, _handler)

    _run(backend._get("/api/v1/capabilities"))

    file = tmp_path / "lab" / "rest-provenance.jsonl"
    if file.exists():
        assert all(
            row.get("path") != "/api/v1/capabilities" for row in _rows(tmp_path)
        )


def test_no_rest_provenance_outside_lab(monkeypatch, tmp_path):
    """Gate guard: without NEXUS_LAB_ROOT no file may ever appear."""
    monkeypatch.delenv("NEXUS_LAB_ROOT", raising=False)
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, _handler)

    _run(backend.members(NexusEmptyArgs(), object()))

    assert not (tmp_path / "lab" / "rest-provenance.jsonl").exists()


# -- run-binding hard gate (Maintainer re-verdict m_aa26bfb5) ----------------------
# Writes require nonempty NEXUS_V015_RUN_ID + valid 64-hex readiness sha +
# lab root, checked BEFORE count/write so foreign/unbound traffic can never
# exhaust the 512-row budget.


def test_recorder_refuses_missing_run_id(monkeypatch, tmp_path):
    _lab_env(monkeypatch, tmp_path)
    monkeypatch.delenv("NEXUS_V015_RUN_ID", raising=False)
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, _handler)

    _run(backend.members(NexusEmptyArgs(), object()))

    assert not (tmp_path / "lab" / "rest-provenance.jsonl").exists()


def test_recorder_refuses_invalid_readiness_sha(monkeypatch, tmp_path):
    _lab_env(monkeypatch, tmp_path)
    monkeypatch.setenv("NEXUS_V015_READINESS_LEDGER_SHA256", "not-64-hex")
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, _handler)

    _run(backend.members(NexusEmptyArgs(), object()))

    assert not (tmp_path / "lab" / "rest-provenance.jsonl").exists()


def test_unbound_traffic_cannot_exhaust_budget(monkeypatch, tmp_path):
    """The gate precedes count/write: unbound reads never consume budget."""
    _lab_env(monkeypatch, tmp_path)
    monkeypatch.delenv("NEXUS_V015_RUN_ID", raising=False)
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, _handler)

    for _ in range(600):
        _run(backend.members(NexusEmptyArgs(), object()))
    assert not (tmp_path / "lab" / "rest-provenance.jsonl").exists()
    assert getattr(backend, "_rest_provenance_count", 0) == 0

    # Binding restored: the very next read still has full budget and writes.
    monkeypatch.setenv("NEXUS_V015_RUN_ID", _RUN_ID)
    _run(backend.members(NexusEmptyArgs(), object()))
    row = _row_for(tmp_path, "/api/v1/members")
    assert row["runId"] == _RUN_ID
    assert row["readinessSha256"] == _READINESS
