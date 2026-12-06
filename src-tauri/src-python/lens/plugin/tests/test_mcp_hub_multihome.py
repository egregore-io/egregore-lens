"""T-885: Hub lifecycle error codes and per-data-home provider identity on one shared MCP Hub.

1. A Hub that names the cause (``code``) decides retire vs re-register:
   ``registration_replaced`` retires without a takeover loop; ``lease_expired`` and
   ``provider_offline`` re-register cleanly. Without ``code`` (older Hub) the send-time lease
   heuristic still decides.
2. Option A for several Lens data homes on one Hub: the canonical default data home publishes
   bare ``action_board``; an explicitly paired alternate data home publishes only
   ``action_board_<tag>``; an unpaired alternate home does not publish. The default home keeps the
   legacy per-Hub publisher lock (so it interlocks with a pre-T-885 desktop); a paired home holds
   a per-(Hub, provider id) lock, so the desktop and a paired home publish side by side.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from pathlib import Path
from typing import Any

import httpx
import pytest

import lens.plugin.mcp_hub_provider as provider_mod
from lens.plugin.mcp_hub_provider import (
    LEGACY_PUBLISHER_LOCK,
    MCP_HUB_PAIRING_FILENAME,
    McpHubProviderHost,
    check_mcp_hub_publish_eligibility,
    default_lens_data_home,
    ensure_mcp_hub_pairing,
    hub_provider_id_for,
    read_mcp_hub_pairing,
    resolve_mcp_hub_publish_identity,
    start_mcp_hub_providers,
    stop_mcp_hub_providers,
)
from lens.plugin.tests.test_mcp_hub_provider import (  # noqa: F401  (fixtures)
    FakeMcpHub,
    _verified_caller,
    _write_hub_state,
    action_board_registry,
    isolated_env,
)
from lens.plugin.tools import PluginToolRegistry, ProviderCatalogSnapshot

_ENV_TO_CLEAR = (
    "XDG_DATA_HOME",
    "EGREGORE_LENS_DATA_HOME",
    "NEXUS_HOME",
    "LENS_MCP_HUB_STATE_DIR",
    "LENS_MCP_HUB_ALLOW_ALT_DATA_HOME",
    "LENS_DISABLE_MCP_HUB_PROVIDER",
)


class CodedFakeHub(FakeMcpHub):
    """FakeMcpHub that can answer one heartbeat or poll with a chosen status + JSON body."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.heartbeat_reply: dict[str, tuple[int, dict[str, Any]]] = {}
        self.poll_reply: dict[str, tuple[int, dict[str, Any]]] = {}
        # Hold the next catalog PUT until catalog_gate is set, then answer catalog_reply.
        self.catalog_gate: asyncio.Event | None = None
        self.catalog_started = asyncio.Event()
        self.catalog_reply: tuple[int, dict[str, Any]] | None = None
        # Provider ids a live successor owns: an ifVacant register is refused (409 provider_owned).
        self.live_successor: set[str] = set()
        self.refused_registers: list[dict[str, Any]] = []
        # Provider ids whose polls hang (no signal of any kind reaches the publisher).
        self.hang_polls: set[str] = set()

    async def handle(self, request: httpx.Request) -> httpx.Response:
        parts = [p for p in request.url.path.split("/") if p]
        if request.method == "POST" and request.url.path == "/providers/register":
            body = json.loads(request.content.decode("utf-8"))
            if body.get("ifVacant") is True and body.get("providerId") in self.live_successor:
                self.refused_registers.append(body)
                return httpx.Response(
                    409,
                    json={"error": "provider is owned by a live registration", "code": "provider_owned"},
                )
        if request.method == "POST" and parts[-2:] == ["invocations", "poll"] and len(parts) > 1 and parts[1] in self.hang_polls:
            await asyncio.sleep(3600)
        if (
            request.method == "PUT"
            and parts[-1:] == ["catalog"]
            and self.catalog_gate is not None
            and self.catalog_reply is not None
        ):
            gate, reply = self.catalog_gate, self.catalog_reply
            self.catalog_gate = None
            self.catalog_reply = None
            self.catalog_started.set()
            await gate.wait()
            return httpx.Response(reply[0], json=reply[1])
        if request.method == "POST" and len(parts) >= 3 and parts[0] == "providers":
            pid = parts[1]
            if parts[2] == "heartbeat" and pid in self.heartbeat_reply:
                status, body = self.heartbeat_reply.pop(pid)
                return httpx.Response(status, json=body)
            if parts[2:] == ["invocations", "poll"] and pid in self.poll_reply:
                status, body = self.poll_reply.pop(pid)
                return httpx.Response(status, json=body)
        return await super().handle(request)


def _isolate_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    fake_home = tmp_path / "home"
    fake_home.mkdir(exist_ok=True)
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setenv("LENS_MCP_HUB_LOCK_DIR", str(tmp_path / "locks"))
    for name in _ENV_TO_CLEAR:
        monkeypatch.delenv(name, raising=False)
    return fake_home


def _use_default_data_home(monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.delenv("LENS_DATA_HOME", raising=False)
    home = default_lens_data_home()
    home.mkdir(parents=True, exist_ok=True)
    return home


async def _wait_for(predicate: Any, *, tries: int = 100, delay: float = 0.02) -> bool:
    for _ in range(tries):
        if predicate():
            return True
        await asyncio.sleep(delay)
    return bool(predicate())


def _host(
    registry: Any,
    state_dir: Path,
    client: httpx.AsyncClient,
    **kwargs: Any,
) -> McpHubProviderHost:
    opts: dict[str, Any] = {
        "state_dir": state_dir,
        "lease_ttl_sec": 10,
        "heartbeat_interval_sec": 0.04,
        "poll_wait_ms": 100,
        "initial_retry_sec": 0.04,
        "max_retry_sec": 0.1,
        "http_client": client,
    }
    opts.update(kwargs)
    return McpHubProviderHost(registry, **opts)


# ---------------------------------------------------------------------------
# 1. Hub lifecycle codes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_code_registration_replaced_retires_even_when_lease_timing_says_expired(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = tmp_path / "hub-replaced"
    base_url = "http://127.0.0.1:4201"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_r", pid=9101)
    hub = CodedFakeHub(base_url=base_url, admin_token="adm_r")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    host = _host(action_board_registry, state_dir, client, heartbeat_interval_sec=5.0)
    try:
        host.start()
        assert await _wait_for(lambda: "action_board" in host.active_registrations)
        # Local timing alone would call this a genuine expiry and re-register (taking the id back).
        host._registrations["action_board"].hub_lease_expires_at_ms = int(time.time() * 1000) - 100
        hub.poll_reply["action_board"] = (
            410,
            {"error": "provider 'action_board' is offline: registration replaced", "code": "registration_replaced"},
        )
        assert await _wait_for(lambda: "action_board" not in host.active_registrations)
        await asyncio.sleep(0.25)  # several supervisor cycles
        assert len(hub.register_calls) == 1, "registration_replaced must not start a takeover loop"
        assert "action_board" not in host.active_registrations
    finally:
        await host.stop()
        await client.aclose()


@pytest.mark.asyncio
async def test_code_registration_replaced_on_403_heartbeat_retires(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = tmp_path / "hub-replaced-403"
    base_url = "http://127.0.0.1:4202"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_r3", pid=9102)
    hub = CodedFakeHub(base_url=base_url, admin_token="adm_r3")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    host = _host(action_board_registry, state_dir, client)
    try:
        host.start()
        assert await _wait_for(lambda: "action_board" in host.active_registrations)
        hub.heartbeat_reply["action_board"] = (
            403,
            {"error": "provider token belongs to a replaced registration", "code": "registration_replaced"},
        )
        assert await _wait_for(lambda: "action_board" not in host.active_registrations)
        await asyncio.sleep(0.25)
        assert len(hub.register_calls) == 1
    finally:
        await host.stop()
        await client.aclose()


@pytest.mark.parametrize("code", ["lease_expired", "provider_offline"])
@pytest.mark.asyncio
async def test_code_lease_expired_or_offline_reregisters_even_when_lease_timing_looks_fresh(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
    code: str,
) -> None:
    state_dir = tmp_path / f"hub-{code}"
    base_url = "http://127.0.0.1:4203"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_e", pid=9103)
    hub = CodedFakeHub(base_url=base_url, admin_token="adm_e")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    host = _host(action_board_registry, state_dir, client, heartbeat_interval_sec=5.0)
    try:
        host.start()
        assert await _wait_for(lambda: "action_board" in host.active_registrations)
        first_reg = host.active_registrations["action_board"]
        # Fresh local + Hub lease: without a code the old heuristic would retire as displaced.
        reg = host._registrations["action_board"]
        assert reg.hub_lease_expires_at_ms is not None and reg.hub_lease_expires_at_ms > time.time() * 1000
        hub.poll_reply["action_board"] = (410, {"error": "provider 'action_board' is offline", "code": code})
        assert await _wait_for(lambda: len(hub.register_calls) >= 2)
        assert await _wait_for(
            lambda: host.active_registrations.get("action_board") not in (None, first_reg)
        )
    finally:
        await host.stop()
        await client.aclose()


@pytest.mark.asyncio
async def test_older_hub_without_code_keeps_the_lease_timing_fallback(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = tmp_path / "hub-old"
    base_url = "http://127.0.0.1:4204"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_o", pid=9104)
    hub = CodedFakeHub(base_url=base_url, admin_token="adm_o")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    host = _host(action_board_registry, state_dir, client, heartbeat_interval_sec=5.0)
    try:
        host.start()
        assert await _wait_for(lambda: "action_board" in host.active_registrations)

        # 1) Hub-reported lease already past -> genuine expiry -> clean re-register.
        host._registrations["action_board"].hub_lease_expires_at_ms = int(time.time() * 1000) - 100
        hub.poll_reply["action_board"] = (410, {"error": "provider 'action_board' is offline"})
        assert await _wait_for(lambda: len(hub.register_calls) >= 2)
        assert await _wait_for(lambda: "action_board" in host.active_registrations)

        # 2) Lease still fresh on both clocks -> displacement on the same Hub -> retire, no loop.
        hub.poll_reply["action_board"] = (410, {"error": "provider 'action_board' is offline"})
        assert await _wait_for(lambda: "action_board" not in host.active_registrations)
        await asyncio.sleep(0.25)
        assert len(hub.register_calls) == 2
    finally:
        await host.stop()
        await client.aclose()


def test_hub_lifecycle_code_only_reads_known_codes_on_lifecycle_statuses() -> None:
    from lens.plugin.mcp_hub_provider import hub_lifecycle_code

    def resp(status: int, body: Any) -> httpx.Response:
        return httpx.Response(status, json=body)

    assert hub_lifecycle_code(resp(410, {"code": "lease_expired"})) == "lease_expired"
    assert hub_lifecycle_code(resp(409, {"code": "registration_replaced"})) == "registration_replaced"
    assert hub_lifecycle_code(resp(403, {"code": "registration_replaced"})) == "registration_replaced"
    assert hub_lifecycle_code(resp(410, {"code": "provider_offline"})) == "provider_offline"
    assert hub_lifecycle_code(resp(410, {"error": "offline"})) is None  # older Hub
    assert hub_lifecycle_code(resp(403, {"code": "forbidden"})) is None  # not a lifecycle cause
    assert hub_lifecycle_code(resp(500, {"code": "lease_expired"})) is None
    assert hub_lifecycle_code(httpx.Response(410, text="not json")) is None


# ---------------------------------------------------------------------------
# 2. Option A: per-data-home provider identity on one Hub
# ---------------------------------------------------------------------------


def _patch_host_for_fake_hub(
    monkeypatch: pytest.MonkeyPatch,
    registry: PluginToolRegistry,
    client: httpx.AsyncClient,
) -> None:
    orig_host_cls = provider_mod.McpHubProviderHost

    def _patched_host(*args: Any, **kwargs: Any) -> McpHubProviderHost:
        kwargs["registry"] = registry
        kwargs["http_client"] = client
        kwargs["poll_wait_ms"] = 100
        kwargs["heartbeat_interval_sec"] = 5.0
        kwargs["initial_retry_sec"] = 0.04
        kwargs["max_retry_sec"] = 0.1
        return orig_host_cls(*args, **kwargs)

    monkeypatch.setattr(provider_mod, "McpHubProviderHost", _patched_host)


@pytest.mark.asyncio
async def test_default_data_home_publishes_bare_action_board_and_ignores_pairing_records(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    _isolate_env(monkeypatch, tmp_path)
    default_home = _use_default_data_home(monkeypatch)
    # Even a pairing record in the default home never suffixes the desktop's ids.
    (default_home / MCP_HUB_PAIRING_FILENAME).write_text(json.dumps({"tag": "zz99"}), encoding="utf-8")

    state_dir = tmp_path / "home" / ".nexus" / "mcp-hub"
    base_url = "http://127.0.0.1:4210"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_d", pid=9201)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_d")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    _patch_host_for_fake_hub(monkeypatch, action_board_registry, client)

    identity = resolve_mcp_hub_publish_identity()
    assert identity.eligible and identity.is_default_home and identity.home_tag is None
    await stop_mcp_hub_providers()
    try:
        host = await start_mcp_hub_providers(registry=action_board_registry)
        assert host is not None and host.home_tag is None
        assert await _wait_for(lambda: "action_board" in hub.providers)
        assert sorted(hub.providers) == ["action_board"]
        assert host.held_publisher_locks == frozenset({LEGACY_PUBLISHER_LOCK})
    finally:
        await stop_mcp_hub_providers()
        await client.aclose()


@pytest.mark.asyncio
async def test_paired_alternate_home_publishes_only_suffixed_id_and_serves_calls(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    _isolate_env(monkeypatch, tmp_path)
    alt_home = tmp_path / "sandbox-lens-data"
    monkeypatch.setenv("LENS_DATA_HOME", str(alt_home))
    state_dir = tmp_path / "shared-hub"
    monkeypatch.setenv("LENS_MCP_HUB_STATE_DIR", str(state_dir))
    base_url = "http://127.0.0.1:4211"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_p", pid=9202)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_p")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    _patch_host_for_fake_hub(monkeypatch, action_board_registry, client)

    assert not (alt_home / MCP_HUB_PAIRING_FILENAME).exists()
    await stop_mcp_hub_providers()
    try:
        host = await start_mcp_hub_providers(registry=action_board_registry)
        assert host is not None
        tag, issue = read_mcp_hub_pairing(alt_home)
        assert issue is None and tag is not None and len(tag) == 8 and tag.isalnum() and tag == tag.lower()
        assert host.home_tag == tag
        pid = f"action_board_{tag}"
        assert hub_provider_id_for("action_board", tag) == pid

        assert await _wait_for(lambda: pid in hub.providers)
        assert sorted(hub.providers) == [pid], "a paired home must never publish the bare id"
        reg_body = hub.register_calls[0]
        assert reg_body["providerId"] == pid
        assert reg_body["displayName"] == f"Action Board [{tag}]"
        assert {t["id"] for t in reg_body["tools"]} >= {"list_items", "create_item"}
        assert host.held_publisher_locks == frozenset({pid})

        # A call routed to the suffixed provider id runs the local action_board tool.
        reg_id = hub.providers[pid]["registrationId"]
        done = hub.enqueue_invocation(
            pid,
            {
                "requestId": "req_paired_list",
                "providerId": pid,
                "registrationId": reg_id,
                "toolId": "list_items",
                "arguments": {"projectId": "proj-paired"},
                "caller": _verified_caller(),
                "timeoutMs": 15000,
            },
        )
        await asyncio.wait_for(done.wait(), timeout=3.0)
        result = hub.submitted_results["req_paired_list"]
        assert result["registrationId"] == reg_id
        assert result.get("isError") is False, result
        assert result["structuredContent"]["total"] == 0

        # The tag is stable across restarts of the same data home.
        assert ensure_mcp_hub_pairing(alt_home) == (tag, None)
    finally:
        await stop_mcp_hub_providers()
        await client.aclose()


@pytest.mark.asyncio
async def test_unpaired_alternate_home_does_not_publish_or_create_a_pairing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    _isolate_env(monkeypatch, tmp_path)
    alt_home = tmp_path / "sandbox-unpaired"
    monkeypatch.setenv("LENS_DATA_HOME", str(alt_home))
    # Inheriting the desktop's (non-default) Nexus home is not pairing.
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "shared-nexus"))
    eligible, reason = check_mcp_hub_publish_eligibility()
    assert eligible is False and "not paired" in reason
    await stop_mcp_hub_providers()
    try:
        assert await start_mcp_hub_providers(registry=action_board_registry) is None
    finally:
        await stop_mcp_hub_providers()
    assert not (alt_home / MCP_HUB_PAIRING_FILENAME).exists()

    # A stale pairing record alone (no opt-in this run) still does not publish.
    alt_home.mkdir(parents=True, exist_ok=True)
    (alt_home / MCP_HUB_PAIRING_FILENAME).write_text(json.dumps({"tag": "ab12cd34"}), encoding="utf-8")
    assert check_mcp_hub_publish_eligibility()[0] is False


def test_unusable_pairing_record_fails_closed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate_env(monkeypatch, tmp_path)
    alt_home = tmp_path / "sandbox-bad-pairing"
    alt_home.mkdir()
    monkeypatch.setenv("LENS_DATA_HOME", str(alt_home))
    monkeypatch.setenv("LENS_MCP_HUB_ALLOW_ALT_DATA_HOME", "1")
    record = alt_home / MCP_HUB_PAIRING_FILENAME

    for bad in ({"tag": "UPPER"}, {"tag": "toolongtag9"}, {"tag": "a_b"}, {"tag": ""}, ["ab12"]):
        record.write_text(json.dumps(bad), encoding="utf-8")
        identity = resolve_mcp_hub_publish_identity()
        assert identity.eligible is False, bad
        assert record.read_text(encoding="utf-8") == json.dumps(bad), "must not overwrite operator data"

    record.unlink()
    target = tmp_path / "elsewhere.json"
    target.write_text(json.dumps({"tag": "ab12cd34"}), encoding="utf-8")
    os.symlink(target, record)
    assert resolve_mcp_hub_publish_identity().eligible is False

    record.unlink()
    identity = resolve_mcp_hub_publish_identity()
    assert identity.eligible is True and identity.home_tag is not None
    assert identity.reason.startswith("explicit_allow_alt_data_home")


@pytest.mark.asyncio
async def test_desktop_and_paired_home_hold_their_own_locks_and_publish_side_by_side(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    _isolate_env(monkeypatch, tmp_path)
    state_dir = tmp_path / "one-hub"
    base_url = "http://127.0.0.1:4212"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_s", pid=9203)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_s")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)

    desktop = _host(action_board_registry, state_dir, client, publisher_locks=True)
    paired = _host(action_board_registry, state_dir, client, publisher_locks=True, home_tag="ab12cd34")
    # A second process for the same paired home (same tag -> same provider id) must wait.
    paired_twin = _host(action_board_registry, state_dir, client, publisher_locks=True, home_tag="ab12cd34")
    try:
        desktop.start()
        paired.start()
        assert await _wait_for(
            lambda: "action_board" in hub.providers and "action_board_ab12cd34" in hub.providers
        )
        assert desktop.held_publisher_locks == frozenset({LEGACY_PUBLISHER_LOCK})
        assert paired.held_publisher_locks == frozenset({"action_board_ab12cd34"})
        desktop_reg = hub.providers["action_board"]["registrationId"]
        paired_reg = hub.providers["action_board_ab12cd34"]["registrationId"]

        paired_twin.start()
        await asyncio.sleep(0.3)
        assert paired_twin.held_publisher_locks == frozenset()
        assert paired_twin.active_registrations == {}
        # Neither publisher was displaced by the other or by the waiting twin.
        assert hub.providers["action_board"]["registrationId"] == desktop_reg
        assert hub.providers["action_board_ab12cd34"]["registrationId"] == paired_reg
        assert desktop.active_registrations == {"action_board": desktop_reg}
        assert paired.active_registrations == {"action_board_ab12cd34": paired_reg}
        assert len(hub.register_calls) == 2

        # When the paired home quits, its twin takes over that id (and only that id).
        await paired.stop()
        assert await _wait_for(lambda: paired_twin.held_publisher_locks == frozenset({"action_board_ab12cd34"}))
        assert await _wait_for(lambda: "action_board_ab12cd34" in paired_twin.active_registrations)
        assert hub.providers["action_board"]["registrationId"] == desktop_reg
    finally:
        for host in (paired_twin, paired, desktop):
            if not host._stopped:
                await host.stop()
        await client.aclose()


class _StubRegistry:
    """Minimal registry exposing one fixed provider catalog for reconcile tests."""

    def __init__(self, snapshots: dict[str, ProviderCatalogSnapshot]) -> None:
        self._snapshots = snapshots

    def provider_catalogs(self) -> dict[str, ProviderCatalogSnapshot]:
        return dict(self._snapshots)

    def on_list_changed(self, _cb: Any) -> Any:
        return lambda: None


@pytest.mark.asyncio
async def test_suffix_that_pushes_a_wire_name_over_64_keeps_that_tool_local(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    valid_tool = action_board_registry._tools["action_board__list_items"]
    # "action_board__" + 45 chars = 59 (fits bare); "action_board_ab12cd34__" + 45 = 68 (does not).
    long_tool = type(valid_tool)(**{**valid_tool.__dict__, "tool_id": "x" * 45})
    long_ns_tool = type(valid_tool)(**{**valid_tool.__dict__, "namespace": "n" * 25, "tool_id": "ok"})
    snapshots = {
        "action_board": ProviderCatalogSnapshot(
            provider_id="action_board", display_name="Action Board", version="0.1.0",
            tools=(valid_tool, long_tool),
        ),
        # 25 + len("_ab12cd34") = 34 > 32: the whole namespace cannot carry the suffix.
        "n" * 25: ProviderCatalogSnapshot(
            provider_id="n" * 25, display_name="Long", version=None, tools=(long_ns_tool,),
        ),
    }
    registry = _StubRegistry(snapshots)

    state_dir = tmp_path / "hub-wire"
    base_url = "http://127.0.0.1:4213"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_w", pid=9204)

    async def registered(home_tag: str | None) -> dict[str, list[str]]:
        hub = FakeMcpHub(base_url=base_url, admin_token="adm_w")
        client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
        host = _host(registry, state_dir, client, home_tag=home_tag)
        try:
            await host.reconcile_once()
            return {c["providerId"]: sorted(t["id"] for t in c["tools"]) for c in hub.register_calls}
        finally:
            await host.stop()
            await client.aclose()

    assert await registered(None) == {
        "action_board": ["list_items", "x" * 45],
        "n" * 25: ["ok"],
    }
    assert await registered("ab12cd34") == {"action_board_ab12cd34": ["list_items"]}


# ---------------------------------------------------------------------------
# Bravo hold on 4c503325: late catalog replies, legacy lock interlock, pairing publish
# ---------------------------------------------------------------------------


def _change_catalog(registry: PluginToolRegistry, description: str) -> None:
    tool = registry._tools["action_board__list_items"]
    registry._tools["action_board__list_items"] = type(tool)(**{**tool.__dict__, "description": description})
    registry._notify_list_changed()


@pytest.mark.asyncio
async def test_late_stale_catalog_reply_after_replacement_never_registers_again(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = tmp_path / "hub-late-catalog"
    base_url = "http://127.0.0.1:4220"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_lc", pid=9301)
    hub = CodedFakeHub(base_url=base_url, admin_token="adm_lc")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    host = _host(action_board_registry, state_dir, client)
    try:
        host.start()
        assert await _wait_for(lambda: "action_board" in host.active_registrations)
        # Hold the catalog reply; it will come back typed lease_expired, late.
        gate = asyncio.Event()
        hub.catalog_gate = gate
        hub.catalog_reply = (410, {"error": "provider 'action_board' is offline: lease expired", "code": "lease_expired"})
        _change_catalog(action_board_registry, "late catalog reply")
        await asyncio.wait_for(hub.catalog_started.wait(), timeout=2.0)

        # Meanwhile another publisher replaces the registration on the same live Hub, and the
        # heartbeat learns it first.
        hub.providers["action_board"]["registrationId"] = "reg_successor"
        hub.providers["action_board"]["providerToken"] = "nxprov_successor"
        hub.heartbeat_reply["action_board"] = (
            403,
            {"error": "provider token belongs to a replaced registration", "code": "registration_replaced"},
        )
        assert await _wait_for(lambda: "action_board" not in host.active_registrations)

        gate.set()  # the held stale catalog reply settles now
        await asyncio.sleep(0.3)
        assert len(hub.register_calls) == 1, "the retired owner must not POST a fresh registration"
        assert hub.providers["action_board"]["registrationId"] == "reg_successor"

        # A temporary discovery outage is not a new Hub: the same fingerprint coming back keeps
        # the retirement witness.
        hub_json = state_dir / "hub.json"
        saved = hub_json.read_text(encoding="utf-8")
        hub_json.unlink()
        host._wake_event.set()
        await asyncio.sleep(0.2)
        hub_json.write_text(saved, encoding="utf-8")
        host._wake_event.set()
        await asyncio.sleep(0.3)
        assert len(hub.register_calls) == 1
        assert hub.providers["action_board"]["registrationId"] == "reg_successor"
        assert host.active_registrations == {}
    finally:
        await host.stop()
        await client.aclose()


@pytest.mark.asyncio
async def test_late_stale_catalog_reply_under_a_restarted_hub_registers_on_the_new_hub(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = tmp_path / "hub-restart-catalog"
    base_url = "http://127.0.0.1:4221"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_r1", pid=9302)
    hub = CodedFakeHub(base_url=base_url, admin_token="adm_r1")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    host = _host(action_board_registry, state_dir, client, heartbeat_interval_sec=5.0)
    try:
        host.start()
        assert await _wait_for(lambda: "action_board" in host.active_registrations)
        gate = asyncio.Event()
        hub.catalog_gate = gate
        hub.catalog_reply = (410, {"error": "provider 'action_board' is offline: lease expired", "code": "lease_expired"})
        _change_catalog(action_board_registry, "restart catalog reply")
        await asyncio.wait_for(hub.catalog_started.wait(), timeout=2.0)

        # The Hub genuinely restarts (new URL, admin token, pid) while the reply is held.
        new_url = "http://127.0.0.1:4222"
        hub.reset_for_restart(base_url=new_url, admin_token="adm_r2")
        _write_hub_state(state_dir, admin_base_url=new_url, admin_token="adm_r2", pid=9303)
        gate.set()

        assert await _wait_for(lambda: "action_board" in hub.providers)
        assert await _wait_for(lambda: "action_board" in host.active_registrations)
        assert host._registrations["action_board"].hub_base_url == new_url
        assert len(hub.register_calls) == 2
    finally:
        await host.stop()
        await client.aclose()


@pytest.mark.asyncio
async def test_coded_generic_forbidden_is_not_taken_as_displacement(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = tmp_path / "hub-forbidden"
    base_url = "http://127.0.0.1:4223"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_f", pid=9304)
    hub = CodedFakeHub(base_url=base_url, admin_token="adm_f")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    host = _host(action_board_registry, state_dir, client)
    try:
        host.start()
        assert await _wait_for(lambda: "action_board" in host.active_registrations)
        reg_id = host.active_registrations["action_board"]
        # Same live Hub, fresh lease: the no-code fallback would call a 403 displacement.
        hub.heartbeat_reply["action_board"] = (403, {"error": "invalid provider or admin bearer token", "code": "forbidden"})
        assert await _wait_for(lambda: "action_board" not in hub.heartbeat_reply), "the coded 403 was delivered"
        await asyncio.sleep(0.2)
        assert host.active_registrations.get("action_board") == reg_id
        assert "action_board" not in host._displaced_hub_fingerprints
        assert len(hub.register_calls) == 1
    finally:
        await host.stop()
        await client.aclose()


@pytest.mark.asyncio
async def test_new_default_interlocks_with_a_legacy_desktop_on_the_legacy_lock(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    _isolate_env(monkeypatch, tmp_path)
    state_dir = tmp_path / "upgrade-hub"
    base_url = "http://127.0.0.1:4224"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_u", pid=9305)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_u")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)

    # The installed (pre-T-885) desktop holds hub-<hash>.lock and owns bare action_board.
    legacy_path = provider_mod.resolve_publisher_lock_path(state_dir)
    assert legacy_path.name.startswith("hub-") and legacy_path.name.count("-") == 1
    legacy_fd = provider_mod._acquire_publisher_lock(state_dir)
    assert legacy_fd is not None
    hub.providers["action_board"] = {"providerId": "action_board", "registrationId": "reg_old", "providerToken": "nxprov_old"}

    desktop = _host(action_board_registry, state_dir, client, publisher_locks=True)
    paired = _host(action_board_registry, state_dir, client, publisher_locks=True, home_tag="ab12cd34")
    try:
        desktop.start()
        paired.start()
        assert await _wait_for(lambda: "action_board_ab12cd34" in hub.providers)
        await asyncio.sleep(0.3)
        assert [c["providerId"] for c in hub.register_calls] == ["action_board_ab12cd34"]
        assert hub.providers["action_board"]["registrationId"] == "reg_old"
        assert desktop.held_publisher_locks == frozenset()
        assert desktop.active_registrations == {}
        assert paired.held_publisher_locks == frozenset({"action_board_ab12cd34"})

        # The old desktop quits (its registration goes with it): the new default takes the
        # legacy lock and publishes bare action_board.
        hub.providers.pop("action_board")
        provider_mod._release_lock_fd(legacy_fd)
        legacy_fd = None
        assert await _wait_for(lambda: desktop.held_publisher_locks == frozenset({LEGACY_PUBLISHER_LOCK}))
        assert await _wait_for(lambda: "action_board" in desktop.active_registrations)
    finally:
        if legacy_fd is not None:
            provider_mod._release_lock_fd(legacy_fd)
        for host in (paired, desktop):
            if not host._stopped:
                await host.stop()
        await client.aclose()


def test_racing_first_pairing_publishes_one_complete_record(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate_env(monkeypatch, tmp_path)
    home = tmp_path / "race-home"
    home.mkdir()
    calls: list[int] = []

    def gen() -> str:
        calls.append(1)
        if len(calls) == 1:
            # Another process completes its pairing between our read and our publish.
            assert ensure_mcp_hub_pairing(home) == ("winner01", None)
            return "loser002"
        return "winner01"

    monkeypatch.setattr(provider_mod, "_generate_home_tag", gen)
    assert ensure_mcp_hub_pairing(home) == ("winner01", None)
    assert sorted(p.name for p in home.iterdir()) == [MCP_HUB_PAIRING_FILENAME], "no candidate left behind"
    assert read_mcp_hub_pairing(home) == ("winner01", None)


def test_concurrent_first_pairings_agree_on_one_tag(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import threading

    _isolate_env(monkeypatch, tmp_path)
    home = tmp_path / "threads-home"
    home.mkdir()
    barrier = threading.Barrier(8)
    results: list[tuple[str | None, str | None]] = []
    lock = threading.Lock()

    def worker() -> None:
        barrier.wait()
        result = ensure_mcp_hub_pairing(home)
        with lock:
            results.append(result)

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    tags = {tag for tag, _issue in results}
    assert len(results) == 8 and all(issue is None for _tag, issue in results)
    assert len(tags) == 1 and None not in tags
    assert sorted(p.name for p in home.iterdir()) == [MCP_HUB_PAIRING_FILENAME]


def test_interrupted_pairing_write_leaves_no_final_record(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate_env(monkeypatch, tmp_path)
    home = tmp_path / "interrupted-home"
    home.mkdir()

    def boom(_fd: int) -> None:
        raise OSError(5, "simulated I/O error")

    with monkeypatch.context() as patch:
        patch.setattr(provider_mod.os, "fsync", boom)
        tag, issue = ensure_mcp_hub_pairing(home)
    assert tag is None and issue is not None
    assert list(home.iterdir()) == [], "neither a final record nor a candidate is left"
    tag, issue = ensure_mcp_hub_pairing(home)
    assert issue is None and tag is not None


@pytest.mark.asyncio
async def test_recovery_from_a_held_expiry_never_replaces_an_unannounced_live_successor(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    """Bravo R1 pair control: the successor registers, and NO displacement signal reaches the
    recovering Lens before its held expiry settles. The successor keeps its registration; once the
    id is vacant again Lens recovers normally."""
    state_dir = tmp_path / "hub-unannounced-successor"
    base_url = "http://127.0.0.1:4225"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_us", pid=9306)
    hub = CodedFakeHub(base_url=base_url, admin_token="adm_us")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    host = _host(action_board_registry, state_dir, client, heartbeat_interval_sec=30.0)
    try:
        host.start()
        assert await _wait_for(lambda: "action_board" in host.active_registrations)
        assert hub.register_calls[0].get("ifVacant") is True
        # From here no heartbeat (30 s interval) and no poll answer reaches Lens.
        hub.hang_polls.add("action_board")
        await asyncio.sleep(0.25)
        gate = asyncio.Event()
        hub.catalog_gate = gate
        hub.catalog_reply = (410, {"error": "provider 'action_board' is offline: lease expired", "code": "lease_expired"})
        _change_catalog(action_board_registry, "held expiry")
        await asyncio.wait_for(hub.catalog_started.wait(), timeout=2.0)

        # A successor registers; Lens hears nothing about it.
        hub.providers["action_board"]["registrationId"] = "reg_successor"
        hub.providers["action_board"]["providerToken"] = "nxprov_successor"
        hub.live_successor.add("action_board")
        gate.set()  # the held expiry settles

        assert await _wait_for(lambda: len(hub.refused_registers) >= 2)
        assert len(hub.register_calls) == 1, "no registration was admitted over the live successor"
        assert hub.providers["action_board"]["registrationId"] == "reg_successor"
        assert host.active_registrations == {}
        assert "action_board" not in host._displaced_hub_fingerprints, "provider_owned is not a displacement"

        # The successor goes away: the id is vacant, and Lens recovers.
        hub.live_successor.discard("action_board")
        hub.providers.pop("action_board")
        hub.hang_polls.discard("action_board")
        assert await _wait_for(lambda: "action_board" in host.active_registrations)
        assert len(hub.register_calls) == 2 and hub.register_calls[1].get("ifVacant") is True
    finally:
        await host.stop()
        await client.aclose()
