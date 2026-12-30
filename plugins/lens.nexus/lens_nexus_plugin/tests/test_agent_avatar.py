"""tests: optional custom avatar metadata on static Nexus agent identity (D-118a)."""

from __future__ import annotations

import asyncio
import base64
from typing import Any

import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.agent_avatar import (
    AGENT_AVATAR_MAX_IMAGE_BYTES,
    parse_agent_avatar_safe,
    validate_agent_avatar,
)
from lens_nexus_plugin.bridge_models import (
    NexusAgentAvatar,
    NexusMember,
    NexusSetAgentAvatarArgs,
)

PluginCommandError = backend_module.PluginCommandError


class _MemStorage:
    def __init__(self, initial: dict[str, Any] | None = None) -> None:
        self._data: dict[str, Any] = dict(initial or {})

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value


class _FakeHost:
    def __init__(self, storage: _MemStorage) -> None:
        self.storage = storage
        self.commands: dict[str, Any] = {}

    def command(self, fn: Any) -> None:
        self.commands[fn.__name__] = fn


def _sample_png_b64() -> str:
    return base64.b64encode(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR").decode("ascii")


def test_validate_agent_avatar_identicon_and_bounded_raster_images() -> None:
    assert validate_agent_avatar(None) is None
    assert validate_agent_avatar(
        {"kind": "identicon", "seed": "  auditor-42  ", "palette": "Cobalt"}
    ) == {"kind": "identicon", "seed": "auditor-42", "palette": "cobalt"}

    png_b64 = _sample_png_b64()
    assert validate_agent_avatar(
        {"kind": "image", "mime": "image/png", "data": png_b64}
    ) == {"kind": "image", "mime": "image/png", "data": png_b64}

    # Rejects SVG (XSS guard)
    svg_b64 = base64.b64encode(b"<svg onload=alert(1)/>").decode("ascii")
    with pytest.raises(ValueError, match="unsupported avatar.mime"):
        validate_agent_avatar({"kind": "image", "mime": "image/svg+xml", "data": svg_b64})

    # Rejects mismatched PNG magic bytes
    with pytest.raises(ValueError, match="magic bytes"):
        validate_agent_avatar({"kind": "image", "mime": "image/png", "data": svg_b64})

    # Rejects oversized (> 64 KiB)
    big_png = b"\x89PNG\r\n\x1a\n" + (b"\xab" * AGENT_AVATAR_MAX_IMAGE_BYTES)
    big_b64 = base64.b64encode(big_png).decode("ascii")
    with pytest.raises(ValueError, match="maximum image size|decoded size"):
        validate_agent_avatar({"kind": "image", "mime": "image/png", "data": big_b64})

    # Rejects unknown keys
    with pytest.raises(ValueError, match="unexpected"):
        validate_agent_avatar({"kind": "identicon", "seed": "ok", "lensExtra": 1})

    # Safe reader fails closed on untrusted Gateway data
    assert parse_agent_avatar_safe({"kind": "image", "mime": "image/svg+xml", "data": svg_b64}) is None


def test_set_agent_avatar_rpc_and_member_enrichment(monkeypatch) -> None:
    storage = _MemStorage({"gatewayUrl": "http://127.0.0.1:7777"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)

    patched: list[tuple[str, dict[str, Any]]] = []

    class _FakeClient:
        configured_gateway = "http://127.0.0.1:7777"
        auth = None

    async def _fake_source_client(_url):
        return _FakeClient()

    async def _fake_patch_json(path: str, payload: dict[str, Any], **kwargs):
        patched.append((path, payload))
        return {"ok": True}

    monkeypatch.setattr(backend, "_source_client", _fake_source_client)
    monkeypatch.setattr(backend, "_patch_json", _fake_patch_json)

    # 1. Valid identicon write patches metadata.avatar
    res = asyncio.run(
        backend.set_agent_avatar(
            NexusSetAgentAvatarArgs(
                agentRef="a_auditor",
                avatar=NexusAgentAvatar(kind="identicon", seed="auditor-v2", palette="indigo"),
                expectedGatewayUrl="http://127.0.0.1:7777",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert res.ok is True
    assert patched[-1] == (
        "/api/v1/agents/a_auditor/metadata",
        {"metadata": {"avatar": {"kind": "identicon", "seed": "auditor-v2", "palette": "indigo"}}},
    )

    # 2. Invalid image magic bytes refused BEFORE any Gateway HTTP patch
    bad_b64 = base64.b64encode(b"not-a-png").decode("ascii")
    before_count = len(patched)
    with pytest.raises(PluginCommandError):
        asyncio.run(
            backend.set_agent_avatar(
                NexusSetAgentAvatarArgs(
                    agentRef="a_auditor",
                    avatar=NexusAgentAvatar(kind="image", mime="image/png", data=bad_b64),
                ),
                None,  # type: ignore[arg-type]
            )
        )
    assert len(patched) == before_count

    # 3. Reset clears metadata.avatar to None
    cleared = asyncio.run(
        backend.set_agent_avatar(
            NexusSetAgentAvatarArgs(agentRef="a_auditor", avatar=None),
            None,  # type: ignore[arg-type]
        )
    )
    assert cleared.avatar is None
    assert patched[-1] == (
        "/api/v1/agents/a_auditor/metadata",
        {"metadata": {"avatar": None}},
    )

    # 4. Roster enrichment projects valid avatar metadata and ignores corrupted ones
    png_b64 = _sample_png_b64()

    async def _fake_get(path: str, **kwargs):
        return {
            "metadata": {
                "role": "builder",
                "avatar": {"kind": "image", "mime": "image/png", "data": png_b64},
            }
        }

    monkeypatch.setattr(backend, "_get", _fake_get)
    member = NexusMember(
        agentId="a_auditor",
        kind="agent",
        name="auditor",
        sessionId="s_auditor",
        presence="online",
    )
    asyncio.run(backend._enrich_member_affordances(member))
    assert member.job_role == "builder"
    assert member.avatar is not None
    assert member.avatar.kind == "image"
    assert member.avatar.mime == "image/png"
    assert member.avatar.data == png_b64


def test_status_propagates_agent_avatar_available_capability(monkeypatch) -> None:
    from lens_nexus.models.common import Status
    from lens_nexus_plugin.bridge_models import NexusEmptyArgs

    storage = _MemStorage({"gatewayUrl": "http://127.0.0.1:7777"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)

    async def _fake_resolve_gateway():
        return ("http://127.0.0.1:7777", "manual")

    monkeypatch.setattr(backend, "_resolve_gateway", _fake_resolve_gateway)
    monkeypatch.setattr(backend, "_write_authenticated", lambda _url: False)

    for advertised in (False, True):
        class _FakeNexus:
            async def status(self):
                return Status(
                    configured=True,
                    connected=True,
                    gatewayUrl="http://127.0.0.1:7777",
                    capabilitiesVersion=1,
                    agentAvatarAvailable=advertised,
                    writeAuthenticated=False,
                )

        async def _fake_nexus(_adv=_FakeNexus()):
            return _adv

        monkeypatch.setattr(backend, "_nexus", _fake_nexus)
        result = asyncio.run(backend.status(NexusEmptyArgs(), None))  # type: ignore[arg-type]
        dumped = result.model_dump(by_alias=True)
        assert result.agent_avatar_available is advertised
        if advertised:
            assert dumped["agentAvatarAvailable"] is True
        else:
            assert "agentAvatarAvailable" not in dumped


def test_operator_profile_read_and_update_on_human_identity_metadata(monkeypatch) -> None:
    from lens_nexus_plugin.bridge_models import (
        NexusOperatorProfileGetArgs,
        NexusOperatorProfileUpdateArgs,
    )

    storage = _MemStorage({"gatewayUrl": "http://127.0.0.1:7777"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)

    state: dict[str, Any] = {
        "metadata": {},
        "revision": 1,
    }
    patched_calls: list[tuple[str, dict[str, Any]]] = []

    class _FakeClient:
        configured_gateway = "http://127.0.0.1:7777"
        auth = None

    async def _fake_source_client(_url):
        return _FakeClient()

    async def _fake_get(path: str, params: dict[str, Any] | None = None, **kwargs):
        if path == "/api/v1/identities/resolve":
            assert params == {"subject": "operator"}
            return {
                "status": "found",
                "route": {
                    "id": "h_owner01",
                    "kind": "person",
                    "name": "operator-internal",
                    "node": {"id": "n1", "name": "local", "local": True},
                },
            }
        if path == "/api/v1/owner/profile":
            err = PluginCommandError("nexus gateway 404 on /api/v1/owner/profile", kind="upstream")
            err.status_code = 404  # type: ignore[attr-defined]
            raise err
        assert path == "/api/v1/agents/h_owner01/metadata"
        return {"metadata": dict(state["metadata"]), "revision": state["revision"]}

    async def _fake_patch_json(path: str, payload: dict[str, Any], **kwargs):
        patched_calls.append((path, payload))
        assert path == "/api/v1/agents/h_owner01/metadata"
        if "expectedRevision" in payload:
            assert payload["expectedRevision"] == state["revision"]
        for key, value in payload["metadata"].items():
            if value is None:
                state["metadata"].pop(key, None)
            else:
                state["metadata"][key] = value
        state["revision"] += 1
        return {"metadata": dict(state["metadata"]), "revision": state["revision"]}

    monkeypatch.setattr(backend, "_source_client", _fake_source_client)
    monkeypatch.setattr(backend, "_get", _fake_get)
    monkeypatch.setattr(backend, "_patch_json", _fake_patch_json)

    initial = asyncio.run(
        backend.operator_profile_get(
            NexusOperatorProfileGetArgs(expectedGatewayUrl="http://127.0.0.1:7777"),
            None,  # type: ignore[arg-type]
        )
    )
    assert initial.id == "h_owner01"
    assert initial.internal_name == "operator-internal"
    assert initial.display_name is None
    assert initial.name == "operator-internal"
    assert initial.email == ""
    assert initial.avatar is None
    assert initial.revision == 1

    png_b64 = _sample_png_b64()
    updated = asyncio.run(
        backend.operator_profile_update(
            NexusOperatorProfileUpdateArgs(
                displayName="  Studio Owner  ",
                avatar=NexusAgentAvatar(kind="image", mime="image/png", data=png_b64),
                expectedRevision=1,
                expectedGatewayUrl="http://127.0.0.1:7777",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert updated.id == "h_owner01"
    assert updated.internal_name == "operator-internal"
    assert updated.display_name == "Studio Owner"
    assert updated.name == "Studio Owner"
    assert updated.email == ""
    assert updated.avatar is not None and updated.avatar.kind == "image"
    assert updated.revision == 2

    # Clearing displayName falls back to internal name without touching avatar
    cleared = asyncio.run(
        backend.operator_profile_update(
            NexusOperatorProfileUpdateArgs(
                displayName="",
                expectedRevision=2,
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert cleared.display_name is None
    assert cleared.name == "operator-internal"
    assert cleared.email == ""
    assert cleared.avatar is not None and cleared.avatar.kind == "image"
    assert cleared.revision == 3

    # Email and peer email visibility are rejected with zero writes on legacy fallback
    before_len = len(patched_calls)
    for blocked_args in (
        NexusOperatorProfileUpdateArgs(email="not-an-email"),
        NexusOperatorProfileUpdateArgs(email="private@example.com"),
        NexusOperatorProfileUpdateArgs(shareEmailWithPeers=True),
    ):
        with pytest.raises(PluginCommandError):
            asyncio.run(
                backend.operator_profile_update(
                    blocked_args,
                    None,  # type: ignore[arg-type]
                )
            )
    assert len(patched_calls) == before_len
    assert "email" not in state["metadata"]


def test_operator_profile_uses_private_owner_profile_route_and_scrubs_legacy_metadata(
    monkeypatch,
) -> None:
    from lens_nexus_plugin.bridge_models import (
        NexusOperatorProfileGetArgs,
        NexusOperatorProfileUpdateArgs,
    )

    storage = _MemStorage({"gatewayUrl": "http://127.0.0.1:7777"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)

    owner_state: dict[str, Any] = {
        "ownerId": "h_owner01",
        "name": "Initial Operator",
        "email": "private@example.com",
        "shareEmailWithPeers": False,
        "updatedAtMs": 1000,
    }
    meta_state: dict[str, Any] = {
        "metadata": {
            "email": "stale-legacy@example.com",
            "displayName": "Stale Metadata Label",
        },
        "revision": 4,
    }
    owner_patches: list[dict[str, Any]] = []
    meta_patches: list[dict[str, Any]] = []
    fail_owner_get_status: list[int] = []
    fail_meta_get_status: list[int] = []
    patch_owner_id_override: list[str] = []
    meta_patch_fail_statuses: list[int] = []

    class _FakeClient:
        configured_gateway = "http://127.0.0.1:7777"
        auth = None

    async def _fake_source_client(_url):
        return _FakeClient()

    async def _fake_get(path: str, params: dict[str, Any] | None = None, **kwargs):
        if path == "/api/v1/identities/resolve":
            return {
                "status": "found",
                "route": {
                    "id": "h_owner01",
                    "kind": "person",
                    "name": owner_state["name"],
                    "node": {"id": "n1", "name": "local", "local": True},
                },
            }
        if path == "/api/v1/owner/profile":
            if fail_owner_get_status:
                code = fail_owner_get_status[0]
                err = PluginCommandError(
                    f"nexus gateway {code} on /api/v1/owner/profile", kind="upstream"
                )
                err.status_code = code  # type: ignore[attr-defined]
                raise err
            return dict(owner_state)
        assert path == "/api/v1/agents/h_owner01/metadata"
        if fail_meta_get_status:
            code = fail_meta_get_status.pop(0)
            err = PluginCommandError(
                f"nexus gateway {code} on /api/v1/agents/h_owner01/metadata", kind="upstream"
            )
            err.status_code = code  # type: ignore[attr-defined]
            raise err
        return {"metadata": dict(meta_state["metadata"]), "revision": meta_state["revision"]}

    async def _fake_patch_json(path: str, payload: dict[str, Any], **kwargs):
        if path == "/api/v1/owner/profile":
            owner_patches.append(dict(payload))
            if patch_owner_id_override:
                return {**owner_state, "ownerId": patch_owner_id_override[0]}
            if "name" in payload:
                owner_state["name"] = payload["name"]
            if "email" in payload:
                owner_state["email"] = payload["email"]
            if "shareEmailWithPeers" in payload:
                owner_state["shareEmailWithPeers"] = bool(payload["shareEmailWithPeers"])
            owner_state["updatedAtMs"] += 10
            return dict(owner_state)
        assert path == "/api/v1/agents/h_owner01/metadata"
        meta_patches.append(dict(payload))
        if meta_patch_fail_statuses:
            code = meta_patch_fail_statuses.pop(0)
            if code in (409, 412):
                meta_state["revision"] += 1
            err = PluginCommandError(
                f"nexus gateway {code} on /api/v1/agents/h_owner01/metadata", kind="upstream"
            )
            err.status_code = code  # type: ignore[attr-defined]
            raise err
        if "expectedRevision" in payload:
            assert payload["expectedRevision"] == meta_state["revision"]
        for key, value in payload["metadata"].items():
            if value is None:
                meta_state["metadata"].pop(key, None)
            else:
                meta_state["metadata"][key] = value
        meta_state["revision"] += 1
        return {"metadata": dict(meta_state["metadata"]), "revision": meta_state["revision"]}

    monkeypatch.setattr(backend, "_source_client", _fake_source_client)
    monkeypatch.setattr(backend, "_get", _fake_get)
    monkeypatch.setattr(backend, "_patch_json", _fake_patch_json)

    # Read uses private owner profile for name/email/share and ignores stale public metadata email/displayName.
    loaded = asyncio.run(
        backend.operator_profile_get(
            NexusOperatorProfileGetArgs(expectedGatewayUrl="http://127.0.0.1:7777"),
            None,  # type: ignore[arg-type]
        )
    )
    assert loaded.owner_profile_supported is True
    assert loaded.name == "Initial Operator"
    assert loaded.internal_name == "Initial Operator"
    assert loaded.display_name is None
    assert loaded.email == "private@example.com"
    assert loaded.share_email_with_peers is False
    assert loaded.owner_profile_updated_at_ms == 1000

    # Sharing-only update still scrubs BOTH stale email and stale displayName from agent-readable metadata,
    # retrying cleanly once on a transient 412 revision conflict.
    meta_patch_fail_statuses.append(412)
    shared = asyncio.run(
        backend.operator_profile_update(
            NexusOperatorProfileUpdateArgs(
                shareEmailWithPeers=True,
                expectedGatewayUrl="http://127.0.0.1:7777",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert owner_patches == [{"shareEmailWithPeers": True}]
    assert shared.share_email_with_peers is True
    assert "email" not in meta_state["metadata"]
    assert "displayName" not in meta_state["metadata"]
    assert len(meta_patches) == 2

    # Persistent cleanup failure on stale public metadata preserves the committed owner-profile change
    # and reports legacyMetadataCleanupFailed=True instead of discarding committed state or leaking raw errors.
    meta_state["metadata"]["email"] = "still-stale@example.com"
    meta_patch_fail_statuses.extend([412, 412])
    cleanup_partial = asyncio.run(
        backend.operator_profile_update(
            NexusOperatorProfileUpdateArgs(
                shareEmailWithPeers=False,
                expectedGatewayUrl="http://127.0.0.1:7777",
                expectedOwnerId="h_owner01",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert cleanup_partial.share_email_with_peers is False
    assert cleanup_partial.legacy_metadata_cleanup_failed is True
    meta_state["metadata"].pop("email", None)

    # Sharing-only update when first metadata GET raises 503 after owner PATCH commits:
    # still returns committed shareEmailWithPeers=True alongside legacyMetadataCleanupFailed=True.
    fail_meta_get_status.append(503)
    first_get_failed = asyncio.run(
        backend.operator_profile_update(
            NexusOperatorProfileUpdateArgs(
                shareEmailWithPeers=True,
                expectedGatewayUrl="http://127.0.0.1:7777",
                expectedOwnerId="h_owner01",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert first_get_failed.share_email_with_peers is True
    assert first_get_failed.legacy_metadata_cleanup_failed is True

    # Same-URL owner identity change (A -> B): expectedOwnerId rejects before ANY PATCH is sent.
    before_owner = len(owner_patches)
    before_meta = len(meta_patches)
    with pytest.raises(PluginCommandError) as stale_owner_err:
        asyncio.run(
            backend.operator_profile_update(
                NexusOperatorProfileUpdateArgs(
                    email="a-private@example.com",
                    expectedGatewayUrl="http://127.0.0.1:7777",
                    expectedOwnerId="h_owner_a_previous",
                ),
                None,  # type: ignore[arg-type]
            )
        )
    assert stale_owner_err.value.kind == "stale"
    assert len(owner_patches) == before_owner
    assert len(meta_patches) == before_meta

    # Updating name and email writes cleanly to /api/v1/owner/profile.
    updated = asyncio.run(
        backend.operator_profile_update(
            NexusOperatorProfileUpdateArgs(
                name="  Updated Operator  ",
                email="  shared@example.com  ",
                expectedGatewayUrl="http://127.0.0.1:7777",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert updated.name == "Updated Operator"
    assert updated.email == "shared@example.com"

    # Wrong ownerId in PATCH response fails closed and never publishes another h_* profile.
    patch_owner_id_override.append("h_other99")
    with pytest.raises(PluginCommandError, match="mismatched owner profile identity"):
        asyncio.run(
            backend.operator_profile_update(
                NexusOperatorProfileUpdateArgs(
                    name="Hijacked",
                    expectedGatewayUrl="http://127.0.0.1:7777",
                ),
                None,  # type: ignore[arg-type]
            )
        )
    patch_owner_id_override.clear()

    # Downgrade mid-session (403/404/405 during email save) rejects email with zero writes to public metadata.
    for downgrade_status in (403, 404, 405):
        fail_owner_get_status[:] = [downgrade_status]
        before_meta = len(meta_patches)
        before_owner = len(owner_patches)
        with pytest.raises(PluginCommandError):
            asyncio.run(
                backend.operator_profile_update(
                    NexusOperatorProfileUpdateArgs(
                        email="secret@example.com",
                        expectedGatewayUrl="http://127.0.0.1:7777",
                    ),
                    None,  # type: ignore[arg-type]
                )
            )
        assert len(meta_patches) == before_meta
        assert len(owner_patches) == before_owner
        assert "email" not in meta_state["metadata"]
    fail_owner_get_status.clear()

    # Blank name is rejected with zero writes when private owner profile is active.
    before_owner = len(owner_patches)
    before_meta = len(meta_patches)
    with pytest.raises(PluginCommandError):
        asyncio.run(
            backend.operator_profile_update(
                NexusOperatorProfileUpdateArgs(name="   "),
                None,  # type: ignore[arg-type]
            )
        )
    assert len(owner_patches) == before_owner
    assert len(meta_patches) == before_meta

    # Server errors on /api/v1/owner/profile fail closed instead of downgrading to public metadata.
    fail_owner_get_status.append(503)
    with pytest.raises(PluginCommandError):
        asyncio.run(
            backend.operator_profile_get(
                NexusOperatorProfileGetArgs(expectedGatewayUrl="http://127.0.0.1:7777"),
                None,  # type: ignore[arg-type]
            )
        )
