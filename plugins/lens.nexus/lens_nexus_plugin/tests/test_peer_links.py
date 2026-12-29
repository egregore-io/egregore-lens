"""Focused tests for remote agents, remote session node routing, and `/api/v1/links`."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus import Nexus, NexusAuth
from lens_nexus.models import Agent, Member, Runtime
from lens_nexus.models.hook_requests import parse_frame
from lens_nexus.transport.websocket import SessionTarget
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import (
    NexusLinkAcceptArgs,
    NexusLinkAcceptPreviewArgs,
    NexusLinkInviteCreateArgs,
    NexusLinkInviteRevokeArgs,
    NexusLinkNodeArgs,
    NexusLinksListArgs,
    NexusLinkThreadArgs,
    NexusLinkUpsertArgs,
    NexusLinkVisibilitySetArgs,
    NexusMember,
    NexusSessionHitlStatusArgs,
    NexusSessionPresenceArgs,
)
from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry
from lens_nexus_plugin.tests.program_identity import ProgramIdentity, install_program_identity


def test_remote_member_agent_and_runtime_models_preserve_remote_fields():
    local_member = Member.model_validate(
        {"agentId": "a_1", "name": "aide", "sessionId": "s_1", "presence": "online"}
    )
    local_dump = local_member.model_dump(by_alias=True)
    assert "remote" not in local_dump
    assert "node" not in local_dump
    assert "remoteName" not in local_dump

    remote_member = Member.model_validate(
        {
            "agentId": "a_1",
            "name": "aide@laptop",
            "sessionId": "s_1",
            "presence": "unreachable",
            "remote": True,
            "node": "laptop",
            "remoteName": "aide",
        }
    )
    assert remote_member.remote is True
    assert remote_member.node == "laptop"
    assert remote_member.remote_name == "aide"
    assert remote_member.presence == "unreachable"

    remote_agent = Agent.model_validate(
        {
            "agentId": "a_1",
            "name": "aide@laptop",
            "disabled": False,
            "remote": True,
            "node": "laptop",
            "remoteName": "aide",
        }
    )
    assert remote_agent.remote is True
    assert remote_agent.node == "laptop"
    assert remote_agent.remote_name == "aide"

    remote_runtime = Runtime.model_validate(
        {
            "runtimeId": "s_1",
            "agentId": "a_1",
            "name": "aide@laptop",
            "presence": "unreachable",
            "harness": "claude",
            "remote": True,
            "node": "laptop",
        }
    )
    assert remote_runtime.remote is True
    assert remote_runtime.node == "laptop"


def test_session_target_ws_url_propagates_remote_node():
    local = SessionTarget("http://127.0.0.1:8795", "a_1", "s_1", name="aide")
    local_qs = parse_qs(urlsplit(local.ws_url).query)
    assert "node" not in local_qs

    remote = SessionTarget(
        "http://127.0.0.1:8795", "a_1", "s_1", name="aide@laptop", node="Laptop"
    )
    remote_qs = parse_qs(urlsplit(remote.ws_url).query)
    assert remote_qs["node"] == ["laptop"]
    assert remote_qs["agentId"] == ["a_1"]
    assert remote_qs["expectedSessionId"] == ["s_1"]


def test_observe_reader_and_registry_isolate_local_and_remote_sessions():
    registry = ObserveRegistry()
    local_key = registry._reader_key("http://127.0.0.1:8795", "aide", "s_1", "a_1")
    remote_key = registry._reader_key(
        "http://127.0.0.1:8795", "aide@laptop", "s_1", "a_1", "laptop"
    )
    assert local_key != remote_key

    reader = ObserveReader.__new__(ObserveReader)
    reader._base_url = "http://127.0.0.1:8795"
    reader.name = "aide@laptop"
    reader.expected_agent_id = "a_1"
    reader.expected_session_id = "s_1"
    reader.expected_node = "laptop"
    reader._separate_recording = False
    reader._recorder = None
    reader._recording_stalled = False
    reader._lock = SimpleNamespace(__enter__=lambda s: s, __exit__=lambda *a: False)
    reader._handshake_resume_cursor_locked = lambda: None
    reader._handshake_legacy_after_id_locked = lambda: None

    ws_qs = parse_qs(urlsplit(reader._ws_url()).query)
    assert ws_qs["node"] == ["laptop"]
    assert ws_qs["agentId"] == ["a_1"]
    assert ws_qs["expectedSessionId"] == ["s_1"]


@pytest.mark.asyncio
async def test_enrich_member_affordances_skips_remote_agents():
    backend = NexusBackend.__new__(NexusBackend)
    backend._lens_agent_affordances = AsyncMock(return_value={"project": "local-proj"})
    remote = NexusMember.model_validate(
        {
            "agentId": "a_1",
            "name": "courier@laptop",
            "sessionId": "s_1",
            "kind": "trusted.agent",
            "agent": "claude",
            "presence": "online",
            "remote": True,
            "node": "laptop",
            "remoteName": "courier",
        }
    )
    await backend._enrich_member_affordances(remote)
    backend._lens_agent_affordances.assert_not_awaited()
    assert remote.project is None


@pytest.mark.asyncio
async def test_peer_links_backend_commands_cover_full_api_and_501():
    gateway = "http://127.0.0.1:8795"
    seen: list[tuple[str, str, dict | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        seen.append((request.method, request.url.path, body))
        path = request.url.path
        if request.method == "GET" and path == "/api/v1/links":
            return httpx.Response(
                200,
                json={
                    "node": "workstation",
                    "links": [
                        {
                            "node": "laptop",
                            "url": "http://192.0.2.2:8795",
                            "direction": "outbound",
                            "mode": "owner",
                            "generation": 1,
                            "status": "connected",
                            "rosterSynced": True,
                            "rosterRevision": 3,
                            "remoteAgentCount": 2,
                            "createdAt": 1000,
                            "updatedAt": 2000,
                        }
                    ],
                },
            )
        if request.method == "POST" and path == "/api/v1/links":
            return httpx.Response(
                201,
                json={
                    "localNode": "workstation",
                    "token": "nxlink_secret_1234567890",
                    "link": {
                        "node": body["node"],
                        "direction": "inbound",
                        "mode": body.get("mode", "owner"),
                        "generation": 1,
                        "status": "disconnected",
                        "rosterSynced": False,
                        "rosterRevision": 0,
                        "remoteAgentCount": 0,
                        "createdAt": 1000,
                        "updatedAt": 1000,
                    },
                },
            )
        if request.method == "GET" and path == "/api/v1/links/invites":
            return httpx.Response(
                200,
                json={
                    "node": "workstation",
                    "invites": [
                        {
                            "inviteId": "inv_1",
                            "node": "laptop",
                            "mode": "owner",
                            "expiresAt": 9999999999999,
                            "grants": [],
                            "createdAt": 1000,
                        }
                    ],
                },
            )
        if request.method == "POST" and path == "/api/v1/links/invites":
            if body.get("mode") == "talk":
                return httpx.Response(
                    501,
                    json={
                        "error": {
                            "code": "not_implemented",
                            "message": "talk-only peer invites are not available yet",
                        }
                    },
                )
            return httpx.Response(
                201,
                json={
                    "localNode": "workstation",
                    "token": "nxinv_secret_1234567890",
                    "inviteCode": "nxinvite_abc123",
                    "invite": {
                        "inviteId": "inv_2",
                        "node": body["node"],
                        "mode": body.get("mode", "owner"),
                        "expiresAt": 9999999999999,
                        "grants": [],
                        "createdAt": 1000,
                    },
                },
            )
        if request.method == "DELETE" and path == "/api/v1/links/invites/inv_1":
            return httpx.Response(200, json={"ok": True, "inviteId": "inv_1"})
        if request.method == "POST" and path == "/api/v1/links/accept":
            return httpx.Response(
                201,
                json={
                    "localNode": "workstation",
                    "link": {
                        "node": "peerbox",
                        "url": "http://192.0.2.9:8795",
                        "direction": "outbound",
                        "mode": "owner",
                        "generation": 1,
                        "status": "connecting",
                        "rosterSynced": False,
                        "rosterRevision": 0,
                        "remoteAgentCount": 0,
                        "createdAt": 1000,
                        "updatedAt": 1000,
                    },
                },
            )
        if request.method == "GET" and path == "/api/v1/links/laptop/grants":
            return httpx.Response(
                200,
                json={
                    "node": "laptop",
                    "grants": [
                        {
                            "node": "laptop",
                            "subjectKind": "agent",
                            "subjectId": "a_aide",
                            "capabilities": ["session.read", "dm"],
                            "createdAt": 1000,
                        }
                    ],
                },
            )
        if request.method == "POST" and path == "/api/v1/links/laptop/grants":
            return httpx.Response(
                201,
                json={
                    "grant": {
                        "node": "laptop",
                        "subjectKind": body["subjectKind"],
                        "subjectId": body["subjectId"],
                        "capabilities": body.get("capabilities", ["dm"]),
                        "createdAt": 1000,
                    }
                },
            )
        if request.method == "DELETE" and path == "/api/v1/links/laptop/grants/agent/a_aide":
            return httpx.Response(200, json={"ok": True})
        if request.method == "GET" and path == "/api/v1/links/laptop/threads":
            return httpx.Response(
                200,
                json={
                    "node": "laptop",
                    "threads": [
                        {"threadName": "core-leads", "node": "laptop", "createdAt": 1000}
                    ],
                },
            )
        if request.method == "POST" and path == "/api/v1/links/laptop/threads":
            return httpx.Response(201, json={"ok": True})
        if request.method == "DELETE" and path == "/api/v1/links/laptop/threads/core-leads":
            return httpx.Response(200, json={"ok": True})
        if request.method == "DELETE" and path == "/api/v1/links/laptop":
            return httpx.Response(200, json={"ok": True, "node": "laptop"})
        return httpx.Response(404, json={"error": {"code": "not_found", "message": path}})

    client = Nexus(
        gateway=gateway,
        auth=NexusAuth(bearer="admin_token", gateway=gateway),
        client_transport=httpx.MockTransport(handler),
    )
    backend = NexusBackend.__new__(NexusBackend)
    backend._source_client = AsyncMock(return_value=client)
    handle = SimpleNamespace(emit=Mock())

    listed = await backend.links_list(NexusLinksListArgs(expectedGatewayUrl=gateway), handle)
    assert listed.node == "workstation"
    assert len(listed.links) == 1 and listed.links[0].node == "laptop"

    upserted = await backend.link_upsert(
        NexusLinkUpsertArgs(expectedGatewayUrl=gateway, node="studio", mode="owner"),
        handle,
    )
    assert upserted.link.node == "studio"
    assert upserted.token == "nxlink_secret_1234567890"

    invites = await backend.link_invites_list(NexusLinksListArgs(expectedGatewayUrl=gateway), handle)
    assert len(invites.invites) == 1

    created = await backend.link_invite_create(
        NexusLinkInviteCreateArgs(expectedGatewayUrl=gateway, node="laptop", mode="owner"),
        handle,
    )
    assert created.invite_code == "nxinvite_abc123"

    with pytest.raises(PluginCommandError) as exc_info:
        await backend.link_invite_create(
            NexusLinkInviteCreateArgs(expectedGatewayUrl=gateway, node="teammate", mode="talk"),
            handle,
        )
    assert exc_info.value.kind == "unsupported"
    assert "talk-only peer invites are not available yet" in str(exc_info.value)

    await backend.link_invite_revoke(
        NexusLinkInviteRevokeArgs(expectedGatewayUrl=gateway, inviteId="inv_1"), handle
    )
    accepted = await backend.link_accept(
        NexusLinkAcceptArgs(expectedGatewayUrl=gateway, inviteCode="nxinvite_peer"), handle
    )
    assert accepted.link.node == "peerbox"

    # peer grants were retired in Nexus 0.2.2; Lens no longer exposes grant commands.
    for retired in ("link_grants_list", "link_grant_upsert", "link_grant_revoke", "link_grants_revoke_all"):
        assert not hasattr(backend, retired)

    threads = await backend.link_threads_list(
        NexusLinkNodeArgs(expectedGatewayUrl=gateway, node="laptop"), handle
    )
    assert threads.threads[0].thread_name == "core-leads"
    await backend.link_thread_share(
        NexusLinkThreadArgs(expectedGatewayUrl=gateway, node="laptop", thread="ops"), handle
    )
    await backend.link_thread_unshare(
        NexusLinkThreadArgs(expectedGatewayUrl=gateway, node="laptop", thread="core-leads"), handle
    )
    await backend.link_remove(
        NexusLinkNodeArgs(expectedGatewayUrl=gateway, node="laptop"), handle
    )
    assert ("DELETE", "/api/v1/links/laptop", None) in seen


@pytest.mark.asyncio
async def test_talk_only_endpoints_preview_approval_presence_and_hitl_status():
    gateway = "http://127.0.0.1:8795"
    seen: list[tuple[str, str, str, dict | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        seen.append((request.method, request.url.path, str(request.url.query), body))
        path = request.url.path
        if request.method == "GET" and path == "/api/v1/links":
            return httpx.Response(
                200,
                json={
                    "node": "overseer-desktop",
                    "ownerName": "Overseer",
                    "fingerprint": "nxk_112233445566",
                    "links": [
                        {
                            "node": "copyist-desktop",
                            "direction": "inbound",
                            "mode": "talk",
                            "approvalState": "pending",
                            "ownerName": "Copyist",
                            "fingerprint": "nxk_aabbccddeeff",
                            "generation": 1,
                            "status": "connected",
                            "rosterSynced": True,
                            "rosterRevision": 2,
                            "remoteAgentCount": 1,
                            "createdAt": 1000,
                            "updatedAt": 2000,
                            "inUse": [
                                {
                                    "peerNode": "copyist-desktop",
                                    "callerName": "Copyist",
                                    "callerQualified": "Copyist@copyist-desktop",
                                    "agentId": "a_aide",
                                    "sessionId": "s_aide",
                                    "since": 1500,
                                }
                            ],
                        }
                    ],
                },
            )
        if request.method == "GET" and path == "/api/v1/links/copyist-desktop":
            return httpx.Response(
                200,
                json={
                    "link": {
                        "node": "copyist-desktop",
                        "direction": "inbound",
                        "mode": "talk",
                        "approvalState": "approved",
                        "ownerName": "Copyist",
                        "fingerprint": "nxk_aabbccddeeff",
                        "generation": 1,
                        "status": "connected",
                        "rosterSynced": True,
                        "rosterRevision": 2,
                        "remoteAgentCount": 1,
                        "createdAt": 1000,
                        "updatedAt": 2000,
                    },
                    "grants": [
                        {
                            "node": "copyist-desktop",
                            "subjectKind": "agent",
                            "subjectId": "a_aide",
                            "capabilities": ["session.read", "session.prompt"],
                            "createdAt": 1000,
                        }
                    ],
                    "sharedThreads": [
                        {"threadName": "core-leads", "node": "copyist-desktop", "createdAt": 1000}
                    ],
                    "remoteAgents": [
                        {"agentId": "a_r1", "name": "janitor@copyist-desktop", "remoteName": "janitor"}
                    ],
                    "inUse": [
                        {
                            "peerNode": "copyist-desktop",
                            "callerName": "Copyist",
                            "callerQualified": "Copyist@copyist-desktop",
                            "agentId": "a_aide",
                            "sessionId": "s_aide",
                            "since": 1500,
                        }
                    ],
                },
            )
        if request.method == "POST" and path == "/api/v1/links/invites":
            return httpx.Response(
                201,
                json={
                    "localNode": "overseer-desktop",
                    "token": "nxinv_talk_token",
                    "inviteCode": "nxinvite_talk_123",
                    "invite": {
                        "inviteId": "inv_talk",
                        "node": "*",
                        "mode": "talk",
                        "ownerName": body.get("ownerName", "Overseer"),
                        "expiresAt": 9999999999999,
                        "grants": body.get("grants", []),
                        "createdAt": 1000,
                        "timeLeftMs": 3600000,
                        "status": "active",
                    },
                },
            )
        if request.method == "POST" and path == "/api/v1/links/accept/preview":
            code = body["inviteCode"]
            if code == "used":
                return httpx.Response(
                    409,
                    json={"error": {"code": "invite_used", "message": "peer invite has already been used"}},
                )
            if code == "expired":
                return httpx.Response(
                    410,
                    json={"error": {"code": "invite_expired", "message": "peer invite has expired"}},
                )
            return httpx.Response(
                200,
                json={
                    "machine": "overseer-desktop",
                    "owner": "Overseer",
                    "mode": "talk",
                    "fingerprint": "nxk_112233445566",
                    "url": "http://192.0.2.1:8795",
                    "expiresAt": 9999999999999,
                    "timeLeftMs": 3480000,
                    "status": "valid",
                },
            )
        if request.method == "POST" and path == "/api/v1/links/copyist-desktop/approve":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "link": {
                        "node": "copyist-desktop",
                        "direction": "inbound",
                        "mode": "talk",
                        "approvalState": "approved",
                        "ownerName": "Copyist",
                        "fingerprint": "nxk_aabbccddeeff",
                        "generation": 1,
                        "status": "connected",
                        "createdAt": 1000,
                        "updatedAt": 3000,
                    },
                },
            )
        if request.method == "POST" and path == "/api/v1/links/copyist-desktop/refuse":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "link": {
                        "node": "copyist-desktop",
                        "direction": "inbound",
                        "mode": "talk",
                        "approvalState": "refused",
                        "ownerName": "Copyist",
                        "fingerprint": "nxk_aabbccddeeff",
                        "generation": 1,
                        "status": "disconnected",
                        "createdAt": 1000,
                        "updatedAt": 3000,
                    },
                },
            )
        if request.method == "DELETE" and path == "/api/v1/links/copyist-desktop/grants":
            return httpx.Response(
                200,
                json={"ok": True, "node": "copyist-desktop", "revokedCount": 3},
            )
        if request.method == "GET" and path == "/api/v1/sessions/s_aide/presence":
            return httpx.Response(
                200,
                json={
                    "sessionId": "s_aide",
                    "inUse": [
                        {
                            "peerNode": "copyist-desktop",
                            "callerName": "Copyist",
                            "callerQualified": "Copyist@copyist-desktop",
                            "agentId": "a_aide",
                            "sessionId": "s_aide",
                            "since": 1500,
                        }
                    ],
                    "lastPrompter": {
                        "peerNode": "copyist-desktop",
                        "callerName": "Copyist",
                        "callerQualified": "Copyist@copyist-desktop",
                        "at": 1700,
                    },
                },
            )
        if request.method == "GET" and path == "/api/v1/sessions/s_janitor/hitl-status":
            return httpx.Response(
                200,
                json={
                    "state": "waiting_on_owner",
                    "ownerName": "Copyist",
                    "pendingCount": 1,
                    "updatedAt": 2500,
                },
            )
        return httpx.Response(404, json={"error": {"code": "not_found", "message": path}})

    client = Nexus(
        gateway=gateway,
        auth=NexusAuth(bearer="admin_token", gateway=gateway),
        client_transport=httpx.MockTransport(handler),
    )
    backend = NexusBackend.__new__(NexusBackend)
    backend._source_client = AsyncMock(return_value=client)
    handle = SimpleNamespace(emit=Mock())

    listed = await backend.links_list(NexusLinksListArgs(expectedGatewayUrl=gateway), handle)
    assert listed.owner_name == "Overseer"
    assert listed.fingerprint == "nxk_112233445566"
    assert listed.links[0].approval_state == "pending"
    assert listed.links[0].owner_name == "Copyist"
    assert listed.links[0].in_use[0].caller_qualified == "Copyist@copyist-desktop"

    detail = await backend.link_detail(
        NexusLinkNodeArgs(expectedGatewayUrl=gateway, node="copyist-desktop"), handle
    )
    assert detail.link.fingerprint == "nxk_aabbccddeeff"
    assert len(detail.grants) == 1
    assert len(detail.remote_agents) == 1
    assert len(detail.in_use) == 1

    created = await backend.link_invite_create(
        NexusLinkInviteCreateArgs(
            expectedGatewayUrl=gateway,
            mode="talk",
            ownerName="Overseer",
            expiresInMs=3600000,
        ),
        handle,
    )
    assert created.invite.node == "*"
    assert created.invite.owner_name == "Overseer"

    preview = await backend.link_accept_preview(
        NexusLinkAcceptPreviewArgs(
            expectedGatewayUrl=gateway,
            inviteCode="nxinvite_talk_123",
            probeRemote=True,
        ),
        handle,
    )
    assert preview.machine == "overseer-desktop"
    assert preview.owner == "Overseer"
    assert preview.mode == "talk"

    with pytest.raises(PluginCommandError) as used_exc:
        await backend.link_accept_preview(
            NexusLinkAcceptPreviewArgs(expectedGatewayUrl=gateway, inviteCode="used"), handle
        )
    assert used_exc.value.kind == "user"
    assert "invite_used" in str(used_exc.value)

    with pytest.raises(PluginCommandError) as exp_exc:
        await backend.link_accept_preview(
            NexusLinkAcceptPreviewArgs(expectedGatewayUrl=gateway, inviteCode="expired"), handle
        )
    assert exp_exc.value.kind == "user"
    assert "invite_expired" in str(exp_exc.value)

    approved = await backend.link_approve(
        NexusLinkNodeArgs(expectedGatewayUrl=gateway, node="copyist-desktop"), handle
    )
    assert approved.link.approval_state == "approved"

    refused = await backend.link_refuse(
        NexusLinkNodeArgs(expectedGatewayUrl=gateway, node="copyist-desktop"), handle
    )
    assert refused.link.approval_state == "refused"

    presence = await backend.session_presence(
        NexusSessionPresenceArgs(
            expectedGatewayUrl=gateway, sessionId="s_aide", agentId="a_aide"
        ),
        handle,
    )
    assert presence.in_use[0].caller_name == "Copyist"
    assert presence.last_prompter is not None
    assert presence.last_prompter.caller_qualified == "Copyist@copyist-desktop"

    hitl = await backend.session_hitl_status(
        NexusSessionHitlStatusArgs(
            expectedGatewayUrl=gateway,
            sessionId="s_janitor",
            agentId="a_janitor",
            node="copyist-desktop",
        ),
        handle,
    )
    assert hitl.state == "waiting_on_owner"
    assert hitl.owner_name == "Copyist"
    assert hitl.pending_count == 1
    assert any(
        m == "GET" and p == "/api/v1/sessions/s_janitor/hitl-status" and "node=copyist-desktop" in q
        for m, p, q, _ in seen
    )


def test_hook_request_frame_preserves_prompted_by_attribution():
    parsed = parse_frame(
        {
            "t": "acp.request",
            "agentId": "a_aide",
            "sessionId": "s_aide",
            "runtimeId": "rt_1",
            "streamIncarnation": "inc_1",
            "seq": 1,
            "requestId": "req_1",
            "harness": "claude",
            "method": "session/request_permission",
            "createdAtMs": 1000,
            "params": {
                "sessionId": "s_aide",
                "toolCall": {"toolCallId": "tc_1", "title": "Run tests"},
                "options": [
                    {"optionId": "allow", "name": "Allow once", "kind": "allow_once"},
                    {"optionId": "deny", "name": "Deny", "kind": "reject_once"},
                ],
            },
            "promptedBy": {
                "peerNode": "copyist-desktop",
                "callerName": "Copyist",
                "callerQualified": "Copyist@copyist-desktop",
                "at": 950,
            },
        },
        agent_id="a_aide",
        session_id="s_aide",
    )
    assert parsed["promptedBy"]["callerQualified"] == "Copyist@copyist-desktop"
    assert parsed["promptedBy"]["peerNode"] == "copyist-desktop"


def test_node_isolation_in_session_bound_observe_registry_and_lane_viewer():
    from lens_nexus.errors import NexusProtocolError
    from lens_nexus.transport.websocket import SessionStream

    # 1. SDK SessionStream session.bound rejects remote frame on local target and wrong-node frame on peer target
    local_stream = SessionStream(
        SessionTarget("http://127.0.0.1:8795", "a_shared", "s_shared", name="courier"),
        auth=NexusAuth(bearer="tok", gateway="http://127.0.0.1:8795"),
    )
    with pytest.raises(NexusProtocolError):
        local_stream.feed_frame(
            {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared", "node": "laptop"}
        )
    with pytest.raises(NexusProtocolError):
        local_stream.feed_frame(
            {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared", "remote": True}
        )
    local_stream.feed_frame(
        {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared"}
    )

    remote_stream = SessionStream(
        SessionTarget("http://127.0.0.1:8795", "a_shared", "s_shared", name="courier@laptop", node="laptop"),
        auth=NexusAuth(bearer="tok", gateway="http://127.0.0.1:8795"),
    )
    with pytest.raises(NexusProtocolError):
        remote_stream.feed_frame(
            {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared"}
        )
    with pytest.raises(NexusProtocolError):
        remote_stream.feed_frame(
            {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared", "node": "studio"}
        )
    remote_stream.feed_frame(
        {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared", "node": "laptop"}
    )

    # 2. ObserveRegistry.lookup / stop with expected_node=None MUST NOT match a remote reader with same IDs
    registry = ObserveRegistry()
    remote_reader = SimpleNamespace(
        name="courier@laptop",
        _base_url="http://127.0.0.1:8795",
        expected_agent_id="a_shared",
        expected_session_id="s_shared",
        expected_node="laptop",
        source_generation="gen1",
        stop=Mock(),
    )
    remote_key = registry._reader_key("http://127.0.0.1:8795", "courier@laptop", "s_shared", "a_shared", "laptop")
    registry._readers[remote_key] = remote_reader
    assert registry.lookup("http://127.0.0.1:8795", "a_shared", "s_shared") is None
    assert registry.lookup("http://127.0.0.1:8795", "a_shared", "s_shared", "laptop") is remote_reader
    registry.stop("courier", "s_shared", "a_shared", "http://127.0.0.1:8795", expected_node=None)
    assert remote_key in registry._readers
    remote_reader.stop.assert_not_called()
    registry.stop("courier@laptop", "s_shared", "a_shared", "http://127.0.0.1:8795", expected_node="laptop")
    assert remote_key not in registry._readers
    remote_reader.stop.assert_called_once()

    # 3. ObserveReader._emit_mutation carries node for remote and omits for local
    emitted: list[dict] = []
    obs_remote = ObserveReader.__new__(ObserveReader)
    obs_remote.name = "courier@laptop"
    obs_remote._base_url = "http://127.0.0.1:8795"
    obs_remote.expected_agent_id = "a_shared"
    obs_remote.expected_session_id = "s_shared"
    obs_remote.expected_node = "laptop"
    obs_remote.observed_session_id = "s_shared"
    obs_remote._on_mutation = emitted.append
    obs_remote._emit_mutation({"op": "live"})
    assert emitted[-1]["node"] == "laptop"

    # 4. Lane history viewer scoping isolates local vs peer retained caches
    local_viewer = NexusBackend._scoped_lane_viewer("human:overseer", None)
    peer_viewer = NexusBackend._scoped_lane_viewer("human:overseer", "Laptop")
    assert local_viewer == "human:overseer"
    assert peer_viewer != local_viewer
    assert "laptop" in peer_viewer

    # 5. Occurrence source tuple preserves exact 3-part local ABI and distinct paired 3-part remote ABI
    from lens_nexus_plugin.projections.observe import _occurrence_source_tuple
    from lens_nexus_plugin.projections.occurrence import text_occurrence_id

    local_src = _occurrence_source_tuple("http://127.0.0.1:8795", "a_shared", "s_shared", None)
    remote_src = _occurrence_source_tuple("http://127.0.0.1:8795", "a_shared", "s_shared", "Laptop")
    assert local_src == ("http://127.0.0.1:8795", "a_shared", "s_shared")
    assert len(remote_src) == 3 and remote_src != local_src
    local_occ = text_occurrence_id(local_src, "m_1", ("boot-A", 1))
    remote_occ = text_occurrence_id(remote_src, "m_1", ("boot-A", 1))
    assert local_occ is not None and remote_occ is not None and local_occ != remote_occ


@pytest.mark.asyncio
async def test_peer_prompt_steer_skip_local_journal_and_peer_interrupt_accepts_ack(tmp_path):
    from lens_nexus_plugin.bridge_models import (
        NexusInterruptArgs,
        NexusPromptArgs,
        NexusSteerArgs,
    )
    from lens_nexus_plugin.submission_recovery import SubmissionJournal

    host = SimpleNamespace(
        storage=SimpleNamespace(get=lambda *a, **kw: None),
        storage_dir=tmp_path,
        command=lambda fn: fn,
    )
    backend = NexusBackend(host)
    backend._session_source_generation = "gen-1"
    backend._require_portable_session_write_auth = Mock()
    backend._bind_session_stream_emitter = Mock()

    bound_calls: list[dict] = []

    class _FakeBound:
        async def prompt(self, message, *, client_message_id, model_selection=None, authorship=None):
            bound_calls.append({"op": "prompt", "message": message, "cid": client_message_id})
            return {
                "disposition": "acknowledged",
                "sessionId": "s_shared",
                "clientMessageId": client_message_id,
                "receipt": {
                    "commandId": "cmd_peer_1",
                    "clientMessageId": client_message_id,
                    "sessionId": "s_shared",
                    "state": "queued",
                    "seq": 1,
                    "revision": 1,
                },
            }

    class _FakeSessions:
        source_generation = "gen-1"

        def bind(self, **kwargs):
            bound_calls.append({"op": "bind", **kwargs})
            return _FakeBound()

    class _FakeClient:
        configured_gateway = "http://127.0.0.1:8795"
        sessions = _FakeSessions()

    async def fake_nexus():
        return _FakeClient()

    backend._nexus = fake_nexus  # type: ignore[method-assign]

    async def fake_gateway():
        return _FakeClient.configured_gateway, "test"

    backend._resolve_gateway = fake_gateway  # type: ignore[method-assign]

    # 1. Peer prompt MUST NOT write into the local node-less SubmissionJournal.
    res = await backend.prompt(
        NexusPromptArgs(
            name="courier@laptop",
            agentId="a_shared",
            sessionId="s_shared",
            node="laptop",
            expectedGatewayUrl="http://127.0.0.1:8795",
            message="peer secret prompt",
            clientMessageId="cid_peer_1",
        ),
        app_handle=object(),
    )
    assert res.disposition == "acknowledged"
    assert bound_calls[0]["node"] == "laptop"
    journal = SubmissionJournal(tmp_path)
    scope = backend._submission_scope("http://127.0.0.1:8795")
    assert journal.inspection_order(scope, "a_shared", "s_shared") == []

    # 2. Peer steer MUST NOT write into the local node-less SubmissionJournal either.
    async def fake_steer_attempt(body, app_handle, *, gateway, scope, generation, author):
        from lens_nexus_plugin.bridge_models import NexusSteerResult

        return NexusSteerResult(
            sessionId=body.session_id,
            accepted=True,
            delivery="steered",
        )

    backend._steer_attempt = fake_steer_attempt  # type: ignore[method-assign]
    steer_res = await backend.steer(
        NexusSteerArgs(
            name="courier@laptop",
            agentId="a_shared",
            sessionId="s_shared",
            node="laptop",
            expectedGatewayUrl="http://127.0.0.1:8795",
            message="peer steer text",
            clientMessageId="cid_peer_steer_1",
        ),
        app_handle=object(),
    )
    assert getattr(steer_res, "accepted", False) is True
    assert journal.inspection_order(scope, "a_shared", "s_shared") == []

    # 3. Peer interrupt accepts validated synchronous interrupt.ack without command.receipt.
    class _FakeReader:
        def send_interrupt(self, *, client_message_id, agent_id):
            self.sent = (client_message_id, agent_id)

        def interrupt_result(self, cid):
            return {
                "t": "interrupt.ack",
                "clientMessageId": cid,
                "sessionId": "s_shared",
                "interrupted": True,
            }

        def command_receipt(self, cid):
            return None

    fake_reader = _FakeReader()

    async def fake_session_reader(*args, **kwargs):
        assert kwargs.get("expected_node") == "laptop"
        return fake_reader

    backend._session_reader = fake_session_reader  # type: ignore[method-assign]
    backend._observers = SimpleNamespace(acquire=Mock(), release=Mock())  # type: ignore[assignment]
    int_res = await backend.interrupt(
        NexusInterruptArgs(
            name="courier@laptop",
            agentId="a_shared",
            sessionId="s_shared",
            node="laptop",
            expectedGatewayUrl="http://127.0.0.1:8795",
            clientMessageId="cid_int_1",
        ),
        app_handle=object(),
    )
    assert int_res.session_id == "s_shared"
    assert int_res.interrupted is True
    assert int_res.command_id is None


@pytest.mark.asyncio
async def test_observe_reader_gates_mutation_sends_on_positive_captured_session_bound(monkeypatch):
    import aiohttp
    from lens_nexus_plugin.projections import observe as observe_mod

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    def _run_case(expected_node: str | None, bound_frame: dict, *, expect_send: bool):
        sent: list[dict] = []

        class _Socket:
            def __init__(self):
                self._frames = [bound_frame]

            async def send_json(self, payload):
                sent.append(payload)
                reader._stop.set()

            def __aiter__(self):
                return self

            async def __anext__(self):
                if self._frames:
                    return SimpleNamespace(
                        type=aiohttp.WSMsgType.TEXT,
                        data=json.dumps(self._frames.pop(0)),
                    )
                await asyncio.sleep(0.2)
                raise StopAsyncIteration

        class _Connect:
            async def __aenter__(self):
                return _Socket()

            async def __aexit__(self, *_a):
                return False

        class _Session:
            def __init__(self, **_kw):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_a):
                return False

            def ws_connect(self, _url, **_kw):
                return _Connect()

        monkeypatch.setattr(observe_mod.aiohttp, "ClientSession", _Session)
        reader = ObserveReader(
            "http://127.0.0.1:8795",
            {},
            "courier@laptop" if expected_node else "courier",
            expected_agent_id="a_shared",
            expected_session_id="s_shared",
            expected_node=expected_node,
        )
        reader.send_interrupt(client_message_id="int_gate_1", agent_id="a_shared")
        return reader, sent

    import asyncio

    # 1. Local reader receiving a remote session.bound MUST fail before sending queued Stop.
    reader_bad_local, sent_bad_local = _run_case(
        None,
        {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared", "node": "laptop"},
        expect_send=False,
    )
    with pytest.raises(RuntimeError, match="session.bound"):
        await asyncio.wait_for(reader_bad_local._run_ws_once(), timeout=1.0)
    assert sent_bad_local == []

    # 2. Peer reader receiving a node-less session.bound MUST fail before sending queued Stop.
    reader_bad_peer, sent_bad_peer = _run_case(
        "laptop",
        {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared"},
        expect_send=False,
    )
    with pytest.raises(RuntimeError, match="session.bound"):
        await asyncio.wait_for(reader_bad_peer._run_ws_once(), timeout=1.0)
    assert sent_bad_peer == []

    # 3. Peer reader receiving positive matching session.bound DOES flush queued Stop.
    reader_ok_peer, sent_ok_peer = _run_case(
        "laptop",
        {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared", "node": "laptop"},
        expect_send=True,
    )
    await asyncio.wait_for(reader_ok_peer._run_ws_once(), timeout=1.0)
    assert len(sent_ok_peer) == 1
    assert sent_ok_peer[0]["t"] == "interrupt"
    assert sent_ok_peer[0]["clientMessageId"] == "int_gate_1"


@pytest.mark.asyncio
async def test_sdk_bound_session_interrupt_peer_vs_local():
    gateway = "http://127.0.0.1:8795"
    client = Nexus(
        gateway=gateway,
        auth=NexusAuth(bearer="tok", gateway=gateway),
    )

    # Peer session (node set): accepts validated interrupt.ack without awaiting command_receipt
    peer = client.sessions.bind(
        agent_id="a_shared",
        session_id="s_shared",
        name="courier@laptop",
        node="laptop",
    )
    peer.stream.start = lambda: None  # type: ignore[method-assign]
    peer.stream.feed_frame(
        {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared", "node": "laptop"}
    )
    frame = peer.stream.enqueue_interrupt(client_message_id="sdk_peer_int_1")
    peer.stream.feed_frame(
        {
            "t": "interrupt.ack",
            "sessionId": "s_shared",
            "clientMessageId": frame["clientMessageId"],
            "interrupted": True,
        }
    )
    peer_res = await peer.interrupt(client_message_id="sdk_peer_int_1", timeout=0.2)
    assert peer_res.interrupted is True
    assert peer_res.command_id is None

    # Local session (node None): still requires command_receipt after interrupt.ack
    local = client.sessions.bind(
        agent_id="a_shared",
        session_id="s_shared",
        name="courier",
    )
    local.stream.start = lambda: None  # type: ignore[method-assign]
    local.stream.feed_frame(
        {"t": "session.bound", "agentId": "a_shared", "sessionId": "s_shared"}
    )
    local_frame = local.stream.enqueue_interrupt(client_message_id="sdk_local_int_1")
    local.stream.feed_frame(
        {
            "t": "interrupt.ack",
            "sessionId": "s_shared",
            "clientMessageId": local_frame["clientMessageId"],
            "interrupted": True,
        }
    )
    with pytest.raises(Exception, match="not acknowledged"):
        await local.interrupt(client_message_id="sdk_local_int_1", timeout=0.05)

    local.stream.feed_frame(
        {
            "t": "command.receipt",
            "sessionId": "s_shared",
            "clientId": "sdk_local_int_1",
            "commandId": "cmd_local_1",
            "commandKind": "harness.interrupt",
            "state": "completed",
            "seq": 1,
            "revision": 1,
            "callerId": "s_human",
            "callerKind": "local.human",
            "callerName": "Operator",
            "callerSessionId": "s_human",
        }
    )
    local_res = await local.interrupt(client_message_id="sdk_local_int_1", timeout=0.2)
    assert local_res.interrupted is True
    assert local_res.command_id == "cmd_local_1"


@pytest.mark.asyncio
async def test_links_list_uses_link_admin_auth_on_local_operator_and_handles_403_cleanly(
    monkeypatch, tmp_path
):
    from collections import deque
    import time
    from lens_nexus_plugin import backend as backend_module
    from lens_nexus_plugin import local_operator_auth, recording_auth
    from lens_nexus_plugin.bridge_models import NexusEmptyArgs

    gateway = "http://127.0.0.1:8795"
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": gateway, "pid": backend_module.os.getpid()},
    )
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_CONTROL_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_LINK_ADMIN_MINT_ATTEMPTS", deque())

    real_client = httpx.AsyncClient
    requests: list[tuple[str, str, str | None, dict | None]] = []
    mode = {"login": "local-operator", "mint_status": 201, "links_status": 200}

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        auth_header = request.headers.get("authorization")
        requests.append((request.method, request.url.path, auth_header, body))
        path = request.url.path
        now = int(time.time() * 1000)
        if path == "/api/v1/health":
            return httpx.Response(200, json={"ok": True})
        if path == "/api/login":
            return httpx.Response(
                200,
                json={"name": "Overseer", "project": "default", "mode": mode["login"]},
            )
        if path == "/api/v1/whoami":
            return httpx.Response(
                200,
                json={
                    "name": "Overseer",
                    "project": "default",
                    "sessionId": "local-operator",
                    "kind": "human",
                    "locality": "local",
                    "tier": "admin",
                },
            )
        if path == "/api/v1/auth/tokens":
            assert request.headers.get("x-nexus-program-token") == "nx_sys_test"
            scopes = body["scopes"]
            if scopes == ["admin:*"] and mode["mint_status"] != 201:
                return httpx.Response(mode["mint_status"], json={"error": {"code": "forbidden", "message": "secret-mint-denial"}})
            token_value = "link-admin-access" if scopes == ["admin:*"] else "control-access"
            return httpx.Response(
                201,
                json={
                    "tokenId": f"id-{token_value}",
                    "familyId": f"fam-{token_value}",
                    "accessToken": token_value,
                    "refreshToken": f"ref-{token_value}",
                    "expiresAt": now + 900_000,
                    "refreshExpiresAt": now + 3_600_000,
                    "scopes": scopes,
                },
            )
        if path == "/api/v1/links":
            if mode["links_status"] != 200:
                return httpx.Response(
                    mode["links_status"],
                    json={"error": {"code": "forbidden", "message": "admin scope required"}},
                )
            if auth_header != "Bearer link-admin-access":
                return httpx.Response(
                    403,
                    json={"error": {"code": "forbidden", "message": "admin:* required"}},
                )
            return httpx.Response(
                200,
                json={
                    "node": "workstation",
                    "links": [
                        {
                            "node": "laptop",
                            "direction": "outbound",
                            "mode": "owner",
                            "generation": 1,
                            "status": "connected",
                            "rosterSynced": True,
                            "rosterRevision": 1,
                            "remoteAgentCount": 1,
                            "createdAt": 1000,
                            "updatedAt": 2000,
                        }
                    ],
                },
            )
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: real_client(**{**kwargs, "transport": httpx.MockTransport(handler)}),
    )

    storage_values: dict[str, str] = {}
    host = SimpleNamespace(
        storage=SimpleNamespace(get=lambda key, *_a: storage_values.get(key)),
        storage_dir=tmp_path,
    )
    backend = NexusBackend(host)

    async def resolve_gateway():
        return gateway, "storage"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    from lens_nexus_plugin import daemon_ipc

    async def _fake_ipc(**_kwargs):
        if mode["login"] == "remote":
            raise daemon_ipc.DaemonIpcUnavailable("remote")
        return ProgramIdentity(
            token="nx_sys_test", daemon_boot_id="boot-test", name="Overseer", project="default"
        )

    install_program_identity(monkeypatch, _fake_ipc)
    handle = SimpleNamespace(emit=Mock())

    # 1. Status mints CONTROL_SCOPES only (no admin:*); links_list mints LinkAdminAuth ("admin:*") and succeeds.
    status = await backend.status(NexusEmptyArgs(), handle)
    assert status.connected and status.write_authenticated
    listed = await backend.links_list(NexusLinksListArgs(expectedGatewayUrl=gateway), handle)
    assert listed.node == "workstation"
    assert [link.node for link in listed.links] == ["laptop"]

    minted = [b["scopes"] for _, p, _, b in requests if p == "/api/v1/auth/tokens"]
    assert minted == [list(local_operator_auth.CONTROL_SCOPES), ["admin:*"]]
    links_reqs = [(auth, p) for _, p, auth, _ in requests if p == "/api/v1/links"]
    assert links_reqs == [("Bearer link-admin-access", "/api/v1/links")]

    # 2. Non-local gateway (mode="remote") returning 403 produces kind="auth", not generic control 403.
    backend._invalidate_session_sources()
    mode["login"] = "remote"
    mode["links_status"] = 403
    with pytest.raises(PluginCommandError) as remote_err:
        await backend.links_list(NexusLinksListArgs(expectedGatewayUrl=gateway), handle)
    assert remote_err.value.kind == "auth"
    assert "Gateway control request unavailable" not in str(remote_err.value)
    assert "admin scope required" in str(remote_err.value)

    # 3. Explicit non-admin bearer hitting 403 on /api/v1/links also produces kind="auth".
    storage_values.update({"bearer": "non-admin-token", "bearerGatewayUrl": gateway})
    with pytest.raises(PluginCommandError) as explicit_err:
        await backend.links_list(NexusLinksListArgs(expectedGatewayUrl=gateway), handle)
    assert explicit_err.value.kind == "auth"
    assert "Gateway control request unavailable" not in str(explicit_err.value)

    # 4. Local-operator gateway refusing admin:* mint with 403 produces sanitized kind="auth" without body leak.
    storage_values.clear()
    backend._invalidate_session_sources()
    mode["login"] = "local-operator"
    mode["mint_status"] = 403
    with pytest.raises(PluginCommandError) as mint_err:
        await backend.links_list(NexusLinksListArgs(expectedGatewayUrl=gateway), handle)
    assert mint_err.value.kind == "auth"
    assert "403" in str(mint_err.value)
    assert "secret-mint-denial" not in str(mint_err.value)


@pytest.mark.asyncio
async def test_links_list_fails_closed_during_pending_sign_in_and_never_mints_old_admin_authority(
    monkeypatch, tmp_path
):
    import asyncio
    from collections import deque
    import time
    from lens_nexus_plugin import backend as backend_module
    from lens_nexus_plugin import local_operator_auth, recording_auth
    from lens_nexus_plugin.bridge_models import NexusLoginArgs

    gateway = "http://127.0.0.1:8795"
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": gateway, "pid": backend_module.os.getpid()},
    )
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_CONTROL_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_LINK_ADMIN_MINT_ATTEMPTS", deque())

    real_client = httpx.AsyncClient
    login_post_entered = asyncio.Event()
    release_login_post = asyncio.Event()
    requests: list[tuple[str, str, str | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        requests.append((request.method, path, request.headers.get("authorization")))
        now = int(time.time() * 1000)
        if path == "/api/v1/health":
            return httpx.Response(200, json={"ok": True})
        if path == "/api/login" and request.method == "GET":
            return httpx.Response(200, json={"name": "Overseer", "project": "default", "mode": "local-operator"})
        if path == "/api/login" and request.method == "POST":
            return httpx.Response(
                200,
                headers=[
                    ("set-cookie", "nexus_human=new-human-cookie; Path=/"),
                    ("set-cookie", "nexus_csrf=new-human-csrf; Path=/"),
                ],
                json={"ok": True},
            )
        if path == "/api/v1/whoami":
            return httpx.Response(
                200,
                json={
                    "name": "Overseer",
                    "project": "default",
                    "sessionId": "local-operator",
                    "kind": "human",
                    "locality": "local",
                    "tier": "admin",
                },
            )
        if path == "/api/v1/auth/tokens":
            assert request.headers.get("x-nexus-program-token") == "nx_sys_test"
            body = json.loads(request.content.decode("utf-8"))
            scopes = body["scopes"]
            token_value = "link-admin-access" if scopes == ["admin:*"] else "control-access"
            return httpx.Response(
                201,
                json={
                    "tokenId": f"id-{token_value}",
                    "familyId": f"fam-{token_value}",
                    "accessToken": token_value,
                    "refreshToken": f"ref-{token_value}",
                    "expiresAt": now + 900_000,
                    "refreshExpiresAt": now + 3_600_000,
                    "scopes": scopes,
                },
            )
        if path == "/api/v1/links":
            return httpx.Response(200, json={"node": "workstation", "links": []})
        return httpx.Response(200, json={"ok": True})

    class _AsyncTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            if request.url.path == "/api/login" and request.method == "POST":
                login_post_entered.set()
                await release_login_post.wait()
            return handler(request)

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: real_client(**{**kwargs, "transport": _AsyncTransport()}),
    )

    storage_values: dict[str, str] = {}
    host = SimpleNamespace(
        storage=SimpleNamespace(
            get=lambda key, *_a: storage_values.get(key),
            set=lambda key, val: storage_values.__setitem__(key, val) if val is not None else storage_values.pop(key, None),
        ),
        storage_dir=tmp_path,
    )
    backend = NexusBackend(host)

    async def resolve_gateway():
        return gateway, "storage"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    from lens_nexus_plugin import daemon_ipc

    async def _fake_ipc(**_kwargs):
        return ProgramIdentity(
            token="nx_sys_test", daemon_boot_id="boot-test", name="Overseer", project="default"
        )

    install_program_identity(monkeypatch, _fake_ipc)
    handle = SimpleNamespace(emit=Mock())

    # Establish pre-login link client and clear request log.
    pre_login_client = await backend._link_client(gateway)
    requests.clear()

    login_task = asyncio.create_task(
        backend.login(NexusLoginArgs(name="Overseer", password="secret"), handle)
    )
    try:
        await asyncio.wait_for(login_post_entered.wait(), timeout=2.0)

        # During pending sign-in, links_list fails closed without minting or sending.
        with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
            await backend.links_list(NexusLinksListArgs(expectedGatewayUrl=gateway), handle)
        with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
            await pre_login_client.links.list()
        assert not any(path == "/api/v1/auth/tokens" for _, path, _ in requests)
        assert not any(path == "/api/v1/links" for _, path, _ in requests)
    finally:
        release_login_post.set()
    await asyncio.wait_for(login_task, timeout=2.0)

    # After login completes, the pre-login link client stays retired and cannot send old admin auth.
    with pytest.raises(PluginCommandError, match="scope changed"):
        await pre_login_client.links.list()
    assert not any(auth == "Bearer link-admin-access" for _, path, auth in requests if path == "/api/v1/links")


@pytest.mark.asyncio
async def test_explicit_credential_link_mutations_fail_closed_on_pending_login_and_generation_rotation(
    monkeypatch, tmp_path
):
    import asyncio
    from lens_nexus_plugin import backend as backend_module
    from lens_nexus_plugin.bridge_models import NexusLoginArgs

    gateway = "http://127.0.0.1:8796"
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")

    real_client = httpx.AsyncClient
    login_post_entered = asyncio.Event()
    release_login_post = asyncio.Event()
    requests: list[tuple[str, str, str | None, str | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        requests.append(
            (
                request.method,
                path,
                request.headers.get("authorization"),
                request.headers.get("cookie"),
            )
        )
        if path == "/api/v1/health":
            return httpx.Response(200, json={"ok": True})
        if path == "/api/login" and request.method == "POST":
            return httpx.Response(
                200,
                headers=[
                    ("set-cookie", "nexus_human=new-human-cookie; Path=/"),
                    ("set-cookie", "nexus_csrf=new-human-csrf; Path=/"),
                ],
                json={"ok": True},
            )
        if path == "/api/v1/whoami":
            return httpx.Response(
                200,
                json={
                    "name": "Overseer",
                    "project": "default",
                    "sessionId": "session-1",
                    "kind": "human",
                    "locality": "remote",
                    "tier": "admin",
                },
            )
        if path == "/api/v1/links" and request.method == "GET":
            return httpx.Response(200, json={"node": "workstation", "links": []})
        if path == "/api/v1/links" and request.method == "POST":
            return httpx.Response(
                201,
                json={
                    "link": {
                        "node": "studio",
                        "direction": "outbound",
                        "mode": "owner",
                        "generation": 1,
                        "status": "connected",
                        "rosterSynced": False,
                        "rosterRevision": 0,
                        "remoteAgentCount": 0,
                        "createdAt": 1000,
                        "updatedAt": 1000,
                    },
                    "token": "nxlink_secret_123",
                },
            )
        return httpx.Response(200, json={"ok": True})

    class _AsyncTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            if request.url.path == "/api/login" and request.method == "POST":
                login_post_entered.set()
                await release_login_post.wait()
            return handler(request)

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: real_client(**{**kwargs, "transport": _AsyncTransport()}),
    )

    storage_values: dict[str, str] = {
        "bearer": "explicit-admin-token",
        "bearerGatewayUrl": gateway,
    }
    host = SimpleNamespace(
        storage=SimpleNamespace(
            get=lambda key, *_a: storage_values.get(key),
            set=lambda key, val: (
                storage_values.__setitem__(key, val)
                if val is not None
                else storage_values.pop(key, None)
            ),
        ),
        storage_dir=tmp_path,
    )
    backend = NexusBackend(host)

    async def resolve_gateway():
        return gateway, "storage"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    handle = SimpleNamespace(emit=Mock())

    # 1. Explicit bearer works before sign-in and restricts transport routes/methods.
    pre_login_client = await backend._link_client(gateway)
    transport = await pre_login_client._transport()
    for bad_path in ("/api/v1/messages", "/api/v1/links/../messages", "/api/v1/links?q=1"):
        with pytest.raises(PluginCommandError):
            await transport._request("GET", bad_path)
    with pytest.raises(PluginCommandError):
        await transport._request("HEAD", "/api/v1/links")
    assert requests == []

    upserted = await backend.link_upsert(
        NexusLinkUpsertArgs(expectedGatewayUrl=gateway, node="studio", mode="owner"),
        handle,
    )
    assert upserted.link.node == "studio"
    assert [(m, p, a) for m, p, a, _ in requests] == [
        ("POST", "/api/v1/links", "Bearer explicit-admin-token")
    ]
    requests.clear()

    # 2. While login() is pending, both backend.link_upsert and pre-built client fail closed.
    login_task = asyncio.create_task(
        backend.login(NexusLoginArgs(name="Overseer", password="secret"), handle)
    )
    try:
        await asyncio.wait_for(login_post_entered.wait(), timeout=2.0)

        with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
            await backend.link_upsert(
                NexusLinkUpsertArgs(expectedGatewayUrl=gateway, node="studio", mode="owner"),
                handle,
            )
        with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
            await pre_login_client.links.upsert(node="studio", mode="owner")
        with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
            await pre_login_client.links.remove("studio")
        with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
            await pre_login_client.links.list()
        assert not any(p.startswith("/api/v1/links") for _, p, _, _ in requests)
    finally:
        release_login_post.set()
    await asyncio.wait_for(login_task, timeout=2.0)

    # 3. After login() completes (even with same explicit bearer in storage), pre-login client
    # stays retired by rotated source generation and dispatches zero HTTP requests.
    with pytest.raises(PluginCommandError, match="scope changed"):
        await pre_login_client.links.upsert(node="studio", mode="owner")
    with pytest.raises(PluginCommandError, match="scope changed"):
        await pre_login_client.links.list()
    assert not any(p.startswith("/api/v1/links") for _, p, _, _ in requests)

    # 4. Explicit cookie+csrf client racing with generation rotation during _resolve_gateway
    # fails closed at HTTP dispatch with zero network request.
    storage_values.clear()
    storage_values.update(
        {
            "humanCookie": "cookie-1",
            "csrfToken": "csrf-1",
            "authGatewayUrl": gateway,
        }
    )
    backend._invalidate_session_sources()
    cookie_client = await backend._link_client(gateway)
    requests.clear()

    rotate_on_resolve = False

    async def racing_resolve_gateway():
        if rotate_on_resolve:
            backend._invalidate_session_sources()
        return gateway, "storage"

    monkeypatch.setattr(backend, "_resolve_gateway", racing_resolve_gateway)
    cookie_upserted = await cookie_client.links.upsert(node="studio", mode="owner")
    assert cookie_upserted.link.node == "studio"
    assert [(m, p, c) for m, p, _, c in requests] == [
        ("POST", "/api/v1/links", "nexus_human=cookie-1; nexus_csrf=csrf-1")
    ]
    requests.clear()

    rotate_on_resolve = True
    with pytest.raises(PluginCommandError, match="scope changed"):
        await cookie_client.links.upsert(node="studio", mode="owner")
    assert requests == []


@pytest.mark.asyncio
async def test_peer_observer_park_with_colliding_ids_keeps_local_active_and_checkpoints_only_peer(
    tmp_path, monkeypatch
):
    """Reviewer P1: releasing a peer lane whose agent/session IDs equal a local
    lane must park and checkpoint only the peer reader (absent node = local)."""
    from lens_nexus_plugin import backend as backend_mod
    from lens_nexus_plugin import lane_history

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    registry = ObserveRegistry(max_readers=8)
    be = object.__new__(NexusBackend)
    be._observers = registry
    be._session_source_generation = registry.source_generation
    be._live_write_epoch = 0
    be._live_writer_id = "test-writer"
    be._host = SimpleNamespace(storage_dir=tmp_path, storage={})
    be._scoped_bearer = lambda _url: "test"
    be._scoped_pair = lambda _url: (None, None)
    be._bind_session_stream_emitter = lambda _app: None
    be._channel_history_viewer = lambda _url: "viewer-1"
    be._will_await_cached_live_stream_id = lambda *_a, **_kw: False
    be._control_scope = None
    url = "http://127.0.0.1:4242"
    cached_reads: list[tuple] = []

    async def spy_cached_stream_id(*args, **kwargs):
        cached_reads.append(args)
        return None

    async def noop(*_args, **_kwargs):
        return None

    async def fake_nexus():
        return SimpleNamespace(
            configured_gateway=url,
            sessions=SimpleNamespace(source_generation=registry.source_generation),
        )

    be._cached_live_stream_id = spy_cached_stream_id
    be._fence_observer_read = noop
    be._check_captured_source = noop
    be._nexus = fake_nexus

    def args(name: str, node: str | None, **extra):
        return backend_mod.NexusObserveArgs(
            name=name,
            agentId="a_shared",
            sessionId="s_shared",
            observerEpoch=1,
            **({"node": node} if node is not None else {}),
            **extra,
        )

    await be.observe_tail(args("courier", None, expectedGatewayUrl=url), object())
    await be.observe_tail(args("courier@laptop", "laptop", expectedGatewayUrl=url), object())
    # The cached resume read carries the exact node (absent = local).
    assert [call[3] if len(call) > 3 else None for call in cached_reads] == [None, "laptop"]

    local_reader = registry.lookup(url, "a_shared", "s_shared")
    peer_reader = registry.lookup(url, "a_shared", "s_shared", "laptop")
    assert local_reader is not None and peer_reader is not None
    assert local_reader is not peer_reader
    local_reader._events.append({"id": "ev-local", "role": "agent", "when": 100, "text": "local-row"})
    peer_reader._events.append({"id": "ev-peer", "role": "agent", "when": 101, "text": "peer-row"})

    await be.observe_park(args("courier@laptop", "laptop", gateway=url), object())

    assert peer_reader.parked
    assert not local_reader.parked
    assert not local_reader._stop.is_set()
    assert registry.lookup(url, "a_shared", "s_shared") is local_reader

    store = lane_history.LaneHistoryStore(tmp_path, url)
    peer_key = (NexusBackend._scoped_lane_viewer("viewer-1", "laptop"), "a_shared", "s_shared")
    local_key = ("viewer-1", "a_shared", "s_shared")

    def texts(key):
        saved = store.read(key, "live")
        return [row.get("text") for row in (saved or {}).get("events", [])] if isinstance(saved, dict) else []

    assert texts(peer_key) == ["peer-row"]
    assert "peer-row" not in texts(local_key)
    assert "local-row" not in texts(local_key)


@pytest.mark.asyncio
async def test_who_a_linked_computer_sees_reaches_nexus_as_chosen_and_comes_back():
    gateway = "http://127.0.0.1:8795"
    sent: list[tuple[str, dict]] = []
    seen = {"mode": "selected", "agentIds": ["a_keeper"]}
    link = {"node": "laptop", "direction": "inbound", "mode": "talk", "visibility": seen}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json={"node": "workstation", "links": [link, {"node": "older", "direction": "inbound"}]})
        sent.append((request.url.path, json.loads(request.content)))
        if request.url.path.endswith("/invites"):
            return httpx.Response(201, json={
                "invite": {"inviteId": "inv_1", "node": "laptop", "expiresAt": 1}, "token": "raw", "inviteCode": "nxinvite_abc123"})
        return httpx.Response(200, json={"ok": True, "link": link, "localNode": "workstation"})

    client = Nexus(
        gateway=gateway,
        auth=NexusAuth(bearer="admin_token", gateway=gateway),
        client_transport=httpx.MockTransport(handler),
    )
    backend = NexusBackend.__new__(NexusBackend)
    backend._source_client = AsyncMock(return_value=client)
    app = SimpleNamespace(emit=Mock())
    here = {"expectedGatewayUrl": gateway}

    await backend.link_invite_create(NexusLinkInviteCreateArgs(**here, mode="talk", visibility="none"), app)
    await backend.link_accept(NexusLinkAcceptArgs(**here, inviteCode="nxinvite_peer", visibility="a_keeper"), app)
    await backend.link_accept(NexusLinkAcceptArgs(**here, inviteCode="nxinvite_peer"), app)
    changed = await backend.link_visibility_set(
        NexusLinkVisibilitySetArgs(**here, node="laptop", visibility="a_keeper"), app
    )
    assert sent == [
        ("/api/v1/links/invites", {"mode": "talk", "visibility": "none"}),
        ("/api/v1/links/accept", {"inviteCode": "nxinvite_peer", "visibility": "a_keeper"}),
        ("/api/v1/links/accept", {"inviteCode": "nxinvite_peer"}),
        ("/api/v1/links/laptop/visibility", {"visibility": "a_keeper"}),
    ]
    assert changed.model_dump(by_alias=True)["link"]["visibility"]["agentIds"] == ["a_keeper"]
    listed = (await backend.links_list(NexusLinksListArgs(**here), app)).model_dump(by_alias=True)["links"]
    assert listed[0]["visibility"]["mode"] == "selected"
    # A Nexus without the choice says nothing, and nothing is made up for it.
    assert "visibility" not in listed[1]
