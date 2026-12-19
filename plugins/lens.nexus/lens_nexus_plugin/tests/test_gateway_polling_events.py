"""T-1902 regression tests: eliminate Gateway polling/metadata fanout in lens.nexus."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from lens.plugin import BackendHost
from lens.plugin.manifest import load_manifest
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import (
    NexusMembersArgs,
    NexusRailSeenArgs,
    NexusRailAgentRef,
    NexusRailUnreadArgs,
    NexusSetAgentAvatarArgs,
    NexusSetAgentJobRoleArgs,
)


def _make_backend(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> NexusBackend:
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    plugin_dir = Path(__file__).resolve().parents[2]
    manifest = load_manifest(plugin_dir)
    host = BackendHost(manifest)
    return NexusBackend(host)


def test_members_affordance_cache_and_invalidation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Repeated nexus.members reads reuse cached per-agent metadata instead of
    fanning out N GET /api/v1/agents/:id/metadata calls, and invalidate
    immediately on mutations, source invalidation, and agent-metadata events."""
    backend = _make_backend(tmp_path, monkeypatch)
    emitted: list[dict] = []
    monkeypatch.setattr("lens.trace_context.emit_lens_nexus_event", lambda **kw: emitted.append(kw))

    meta_calls: list[str] = []
    meta_state: dict[str, dict] = {
        "a_1": {"lens": {"project": "proj-a", "role": "dev"}, "role": "engineer"},
        "a_2": {"lens": {"project": "proj-b", "role": "qa"}, "role": "reviewer"},
    }

    async def _fake_get(path: str, **kwargs):
        if path.endswith("/metadata"):
            agent_id = path.split("/")[4]
            meta_calls.append(agent_id)
            return {"metadata": meta_state.get(agent_id, {})}
        raise AssertionError(f"unexpected GET {path}")

    async def _fake_patch(path: str, body: dict, **kwargs):
        if path.endswith("/metadata"):
            agent_id = path.split("/")[4]
            patch_meta = body.get("metadata", {})
            cur = dict(meta_state.get(agent_id, {}))
            for k, v in patch_meta.items():
                if isinstance(v, dict) and isinstance(cur.get(k), dict):
                    cur[k] = {**cur[k], **v}
                else:
                    cur[k] = v
            meta_state[agent_id] = cur
            return {"ok": True}
        raise AssertionError(f"unexpected PATCH {path}")

    fake_members_payload = SimpleNamespace(
        model_dump=lambda by_alias=True: {
            "members": [
                {
                    "agentId": "a_1",
                    "sessionId": "s_1",
                    "name": "alpha",
                    "agent": "claude",
                    "kind": "agent",
                    "presence": "online",
                },
                {
                    "agentId": "a_2",
                    "sessionId": "s_2",
                    "name": "beta",
                    "agent": "codex",
                    "kind": "agent",
                    "presence": "online",
                },
            ]
        }
    )
    fake_client = SimpleNamespace(
        configured_gateway="http://127.0.0.1:4100",
        auth=SimpleNamespace(bearer="tok", human_cookie=None, csrf_token=None),
        members=SimpleNamespace(list=AsyncMock(return_value=fake_members_payload)),
    )

    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def _fake_roster_source(_body):
        yield fake_client, ("http://127.0.0.1:4100", fake_client.auth)

    monkeypatch.setattr(backend, "_roster_source", _fake_roster_source)
    monkeypatch.setattr(backend, "_check_captured_source", AsyncMock())
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *a, **kw: None)
    monkeypatch.setattr(backend, "_source_client", AsyncMock(return_value=fake_client))
    monkeypatch.setattr(backend, "_get", _fake_get)
    monkeypatch.setattr(backend, "_patch_json", _fake_patch)

    async def _run() -> None:
        # 1. First read: 2 cache misses -> 2 metadata GETs.
        r1 = await backend.members(NexusMembersArgs(), object())
        assert [m.project for m in r1.members] == ["proj-a", "proj-b"]
        assert len(meta_calls) == 2

        # 2. Next 4 reads: 0 additional metadata GETs (100% cache hit!).
        for _ in range(4):
            r_again = await backend.members(NexusMembersArgs(), object())
            assert [m.project for m in r_again.members] == ["proj-a", "proj-b"]
        assert len(meta_calls) == 2
        assert any(
            e.get("event") == "nexus.members.affordance_cache"
            and e.get("data", {}).get("cache_hits") == 2
            and e.get("data", {}).get("cache_misses") == 0
            for e in emitted
        )

        # 3. Job role mutation invalidates only a_1 -> 1 metadata GET on next members().
        await backend.set_agent_job_role(
            NexusSetAgentJobRoleArgs(agentRef="a_1", jobRole="architect"),
            object(),
        )
        r2 = await backend.members(NexusMembersArgs(), object())
        assert r2.members[0].job_role == "architect"
        assert len(meta_calls) == 3

        # 4. Avatar mutation invalidates only a_2 -> 1 metadata GET on next members().
        await backend.set_agent_avatar(
            NexusSetAgentAvatarArgs(agentRef="a_2", avatar=None),
            object(),
        )
        await backend.members(NexusMembersArgs(), object())
        assert len(meta_calls) == 4

        # 5. Patch lens affordances invalidates only a_1 -> 1 metadata GET.
        await backend._patch_lens_agent_affordances("a_1", {"project": "proj-z"})
        r3 = await backend.members(NexusMembersArgs(), object())
        assert r3.members[0].project == "proj-z"
        assert len(meta_calls) == 5

        # 6. Gateway agent-metadata / resync invalidation clears all cached entries for gateway.
        backend._invalidate_affordance_cache(gateway="http://127.0.0.1:4100", reason="roster_changed")
        await backend.members(NexusMembersArgs(), object())
        assert len(meta_calls) == 7

    asyncio.run(_run())


def test_gateway_recording_trace_header_and_rail_skips_recording_status(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """rail_unread and rail_seen pass with_status=False (avoiding unused /recording
    HTTP calls), and gateway_recording.read_history forwards X-Nexus-Trace-Id."""
    from lens.trace_context import reset_trace_id, set_trace_id
    from lens_nexus_plugin import gateway_recording

    captured_headers: list[dict[str, str]] = []
    captured_paths: list[str] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        captured_headers.append(dict(request.headers))
        captured_paths.append(request.url.path)
        hdrs = {"x-nexus-agent-id": "a_1", "x-nexus-session-id": "s_1"}
        if request.url.path.endswith("/history"):
            return httpx.Response(
                200,
                headers=hdrs,
                json={
                    "version": 1,
                    "binding": {
                        "gateway": "http://127.0.0.1:4100",
                        "agentId": "a_1",
                        "sessionId": "s_1",
                    },
                    "recordingId": "rec_1",
                    "nativeVersion": None,
                    "records": [],
                    "before": None,
                    "after": None,
                    "has_before": False,
                    "has_after": False,
                },
            )
        if request.url.path.endswith("/recording"):
            return httpx.Response(200, headers=hdrs, json={"status": "recording"})
        return httpx.Response(404)

    real_async_client = httpx.AsyncClient
    monkeypatch.setattr(
        gateway_recording.httpx,
        "AsyncClient",
        lambda *args, **kwargs: real_async_client(
            transport=httpx.MockTransport(_handler),
            **{k: v for k, v in kwargs.items() if k != "transport"},
        ),
    )

    async def _run_recording() -> None:
        tok = set_trace_id("tr_t1902_probe_12345")
        try:
            await gateway_recording.read_history(
                {"gateway": "http://127.0.0.1:4100", "agentId": "a_1", "sessionId": "s_1"},
                "tok",
                cursor=None,
                direction="before",
                limit=1,
                with_status=False,
            )
        finally:
            reset_trace_id(tok)

    asyncio.run(_run_recording())
    assert captured_paths == ["/api/v1/agent-sessions/s_1/history"]
    assert captured_headers[0].get("x-nexus-trace-id") == "tr_t1902_probe_12345"

    # Also verify backend.rail_unread and backend.rail_seen invoke _gateway_session_transcript with with_status=False.
    backend = _make_backend(tmp_path, monkeypatch)
    seen_with_status: list[bool | None] = []

    async def _fake_gst(body, *, with_status=None):
        seen_with_status.append(with_status)
        return {"rows": [], "hasMore": False}

    fake_auth = SimpleNamespace(bearer="tok", human_cookie=None, csrf_token=None)
    monkeypatch.setattr(backend, "_captured_source", AsyncMock(return_value=(object(), "http://127.0.0.1:4100", fake_auth)))
    monkeypatch.setattr(backend, "_check_captured_source", AsyncMock())
    monkeypatch.setattr(backend, "_read_viewer", lambda gw: ("viewer-1", "owner"))
    monkeypatch.setattr(backend, "_rail_current", lambda *a, **kw: (lambda: True))
    monkeypatch.setattr(backend, "_channel_history_viewer", lambda gw: None)
    monkeypatch.setattr(backend, "_gateway_session_transcript", _fake_gst)

    async def _run_rail() -> None:
        await backend.rail_unread(
            NexusRailUnreadArgs(
                expectedGatewayUrl="http://127.0.0.1:4100",
                threads=[],
                agents=[NexusRailAgentRef(agentId="a_1", sessionId="s_1")],
            ),
            object(),
        )
        await backend.rail_seen(
            NexusRailSeenArgs(
                expectedGatewayUrl="http://127.0.0.1:4100",
                kind="agent",
                agentId="a_1",
                sessionId="s_1",
                atHead=True,
            ),
            object(),
        )

    asyncio.run(_run_rail())
    assert seen_with_status == [False, False]


def test_bridge_latency_tail_hub_providers_and_accounts_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1902 bridge latency tail:
    1. _discover_live_hub_providers caches per (gateway, gen, agent) and coalesces
       concurrent probes instead of repeatedly hitting 3.1s stalls.
    2. AccountsManagerCommands.accounts_list caches + single-flights GET /api/v1/accounts
       and invalidates immediately on mutations.
    """
    from lens_nexus_plugin.accounts_commands import AccountIdArgs, AccountsManagerCommands

    backend = _make_backend(tmp_path, monkeypatch)
    emitted: list[dict] = []
    monkeypatch.setattr("lens.trace_context.emit_lens_nexus_event", lambda **kw: emitted.append(kw))

    # 1. Hub providers cache + invalidation
    post_calls = 0

    class _FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def aclose(self):
            return None

        async def post(self, url, **kwargs):
            nonlocal post_calls
            post_calls += 1
            return SimpleNamespace(
                status_code=200,
                json=lambda: {"result": {"tools": [{"name": "github__list_prs", "description": "PRs"}]}},
            )

        async def get(self, url, **kwargs):
            return SimpleNamespace(status_code=404, json=lambda: {})

    async def _fake_client():
        return _FakeClient(), "http://127.0.0.1:4100"

    monkeypatch.setattr(backend, "_configured_gateway", lambda: "http://127.0.0.1:4100")
    monkeypatch.setattr(backend, "_client", _fake_client)

    # 2. Accounts list cache + single-flight + mutation invalidation
    acct_gets = 0

    class _FakeTransport:
        async def get(self, path: str, **kwargs):
            nonlocal acct_gets
            if path == "/api/v1/accounts":
                acct_gets += 1
                await asyncio.sleep(0.01)
                return {"accounts": [{"id": "acc_1", "label": f"v{acct_gets}"}], "providerAvailable": True}
            raise AssertionError(f"unexpected GET {path}")

        async def post(self, path: str, body: dict):
            return {"account": {"id": "acc_1", "paused": True}}

    fake_tr = _FakeTransport()
    fake_nexus = SimpleNamespace(_transport=AsyncMock(return_value=fake_tr))
    cmds = AccountsManagerCommands(AsyncMock(return_value=fake_nexus))

    async def _run() -> None:
        p1, ok1 = await backend._discover_live_hub_providers(expected_gateway_url="http://127.0.0.1:4100")
        p2, ok2 = await backend._discover_live_hub_providers(expected_gateway_url="http://127.0.0.1:4100")
        assert ok1 is True and ok2 is True
        assert "github" in p1 and "github" in p2
        assert post_calls == 1
        assert any(e.get("event") == "nexus.mcp.hub_providers_cache" and e.get("outcome") == "hit" for e in emitted)

        # Concurrent accounts_list calls single-flight into 1 Gateway GET, then subsequent calls hit cache.
        r_a, r_b = await asyncio.gather(cmds.accounts_list(), cmds.accounts_list())
        r_c = await cmds.accounts_list()
        assert acct_gets == 1
        assert r_a["accounts"][0]["label"] == "v1"
        assert r_b["accounts"][0]["label"] == "v1"
        assert r_c["accounts"][0]["label"] == "v1"

        # Mutation invalidates cache immediately.
        await cmds.accounts_pause(AccountIdArgs(id="acc_1"))
        r_d = await cmds.accounts_list()
        assert acct_gets == 2
        assert r_d["accounts"][0]["label"] == "v2"

    asyncio.run(_run())


def test_gateway_history_concurrency_cap_prevents_429_burst(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """T-1902 (8.3.65 429 burst): _gateway_session_transcript caps process-wide
    concurrent Gateway /history reads at _GATEWAY_HISTORY_MAX_CONCURRENT (4) and
    _RAIL_CONCURRENCY is lowered to 3 so rail_unread + live pushes never overwhelm
    Gateway recording/service.ts:226."""
    import logging

    from lens_nexus_plugin import gateway_recording
    from lens_nexus_plugin.bridge_models import NexusSessionTranscriptArgs

    backend = _make_backend(tmp_path, monkeypatch)
    assert backend._RAIL_CONCURRENCY == 3
    assert backend._GATEWAY_HISTORY_MAX_CONCURRENT == 4

    scope = SimpleNamespace(gateway="http://127.0.0.1:4100", generation=backend._session_source_generation)
    monkeypatch.setattr(backend, "_recording_auth_scope", AsyncMock(return_value=scope))
    monkeypatch.setattr(
        backend._recording_auth,
        "acquire",
        AsyncMock(return_value=SimpleNamespace(access_token="tok-cap")),
    )

    active = 0
    max_active = 0

    async def _slow_read_history(binding, bearer, **kwargs):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        try:
            await asyncio.sleep(0.06)
            return {
                "events": [],
                "head": {"root_id": "r1", "revision": 1},
                "cursors": {},
                "has_before": False,
                "has_after": False,
            }
        finally:
            active -= 1

    monkeypatch.setattr(gateway_recording, "read_history", _slow_read_history)

    async def _run_burst() -> None:
        tasks = [
            backend._gateway_session_transcript(
                NexusSessionTranscriptArgs(
                    name=f"agent-{i}",
                    agentId=f"a_{i}",
                    sessionId=f"s_{i}",
                    expectedGatewayUrl="http://127.0.0.1:4100",
                    direction="before",
                    limit=50,
                )
            )
            for i in range(12)
        ]
        results = await asyncio.gather(*tasks)
        assert len(results) == 12

    with caplog.at_level(logging.INFO, logger="lens_nexus_plugin.backend"):
        asyncio.run(_run_burst())

    assert max_active == 4
    assert any(
        getattr(rec, "event", None) == "nexus.gateway.history_sem_wait"
        for rec in caplog.records
    )


def test_inflight_account_read_fenced_across_rename() -> None:
    """T-1902 r1 HOLD #1 (Timber repro): an in-flight accounts_list read started
    before accounts_rename must be detached and fenced by generation so it cannot
    repopulate stale account data into the 30s cache."""
    from lens_nexus_plugin.accounts_commands import AccountRenameArgs, AccountsManagerCommands

    async def run() -> None:
        gate, started = asyncio.Event(), asyncio.Event()

        class Client:
            label = "old"

            async def _transport(self):
                return self

            async def get(self, *a):
                old = self.label
                started.set()
                await gate.wait()
                return {"accounts": [{"label": old}]}

            async def patch(self, *a):
                self.label = "new"
                return {"label": self.label}

        client = Client()
        mgr = AccountsManagerCommands(AsyncMock(return_value=client))
        task = asyncio.create_task(mgr.accounts_list())
        await started.wait()
        await mgr.accounts_rename(AccountRenameArgs(id="abc", label="new"))
        gate.set()
        await task
        assert (await mgr.accounts_list())["accounts"][0]["label"] == "new"

    asyncio.run(run())


def test_inflight_affordance_read_fenced_across_avatar_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1902 r1 HOLD #1 (Timber repro): an in-flight affordance fetch started
    before avatar invalidation must be detached and fenced so it cannot poison
    the 300s cache with stale metadata."""
    b = _make_backend(tmp_path, monkeypatch)

    async def run() -> None:
        gate, started = asyncio.Event(), asyncio.Event()
        state = ["old"]

        async def fetch(*a):
            old = state[0]
            started.set()
            await gate.wait()
            return {"avatar": old}

        b._fetch_lens_agent_affordances_uncached = fetch  # type: ignore[method-assign]
        task = asyncio.create_task(b._lens_agent_affordances("ref"))
        await started.wait()
        state[0] = "new"
        b._invalidate_affordance_cache(agent_ref="ref", reason="set_agent_avatar")
        gate.set()
        await task
        assert (await b._lens_agent_affordances("ref"))["avatar"] == "new"

    asyncio.run(run())


def test_cross_client_roster_changed_invalidates_metadata_and_accounts_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1902 r1 HOLD #2: cross-client Gateway roster_changed events invalidate:
    - affordances on 'agent-metadata' or resync (NOT on plain fleet-roster/runtimes echoes)
    - accounts on 'accounts' or resync (NOT on plain fleet-roster/runtimes echoes)."""
    from lens_nexus_plugin.accounts_commands import AccountsManagerCommands

    backend = _make_backend(tmp_path, monkeypatch)
    captured_emit = {}

    class _FakeReader:
        def __init__(self, base_url, headers, topics, emit, **kwargs):
            self.base_url = base_url
            captured_emit["fn"] = emit

        def stop(self):
            pass

    monkeypatch.setattr("lens_nexus_plugin.backend.TopicEventReader", _FakeReader)
    monkeypatch.setattr(backend, "_route_fleet", lambda url, ev: None)

    avatar_ver = ["v1"]
    avatar_fetches = 0

    async def _fetch_aff(*a):
        nonlocal avatar_fetches
        avatar_fetches += 1
        return {"avatar": avatar_ver[0]}

    backend._fetch_lens_agent_affordances_uncached = _fetch_aff  # type: ignore[method-assign]

    acct_ver = ["a1"]
    acct_fetches = 0

    class _FakeAcctClient:
        async def _transport(self):
            return self

        async def get(self, *a):
            nonlocal acct_fetches
            acct_fetches += 1
            return {"accounts": [{"label": acct_ver[0]}], "providerAvailable": True}

    mgr = AccountsManagerCommands(AsyncMock(return_value=_FakeAcctClient()))
    backend._accounts_mgr = mgr
    backend._ensure_fleet_reader("http://127.0.0.1:4100", object(), ("fleet",))
    emit = captured_emit["fn"]

    async def run() -> None:
        assert (await backend._lens_agent_affordances("a_1"))["avatar"] == "v1"
        assert (await mgr.accounts_list())["accounts"][0]["label"] == "a1"
        assert avatar_fetches == 1 and acct_fetches == 1

        # Plain presence echo (fleet-roster + runtimes): MUST NOT invalidate either cache!
        await emit({"kind": "roster_changed", "keys": ["fleet-roster", "runtimes"], "resync": False})
        assert (await backend._lens_agent_affordances("a_1"))["avatar"] == "v1"
        assert (await mgr.accounts_list())["accounts"][0]["label"] == "a1"
        assert avatar_fetches == 1 and acct_fetches == 1

        # Cross-client agent-metadata change: invalidates affordances, keeps accounts cached.
        avatar_ver[0] = "v2"
        await emit({"kind": "roster_changed", "keys": ["agent-metadata", "fleet-roster"], "resync": False})
        assert (await backend._lens_agent_affordances("a_1"))["avatar"] == "v2"
        assert (await mgr.accounts_list())["accounts"][0]["label"] == "a1"
        assert avatar_fetches == 2 and acct_fetches == 1

        # Cross-client accounts change: invalidates accounts, keeps affordances cached.
        acct_ver[0] = "a2"
        await emit({"kind": "roster_changed", "keys": ["account-roster"], "resync": False})
        assert (await backend._lens_agent_affordances("a_1"))["avatar"] == "v2"
        assert (await mgr.accounts_list())["accounts"][0]["label"] == "a2"
        assert avatar_fetches == 2 and acct_fetches == 2

        # Resync invalidates BOTH caches.
        avatar_ver[0] = "v3"
        acct_ver[0] = "a3"
        await emit({"kind": "roster_changed", "keys": ["fleet-roster"], "resync": True})
        assert (await backend._lens_agent_affordances("a_1"))["avatar"] == "v3"
        assert (await mgr.accounts_list())["accounts"][0]["label"] == "a3"
        assert avatar_fetches == 3 and acct_fetches == 3

    asyncio.run(run())

