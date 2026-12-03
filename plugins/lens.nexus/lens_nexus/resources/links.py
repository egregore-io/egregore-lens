"""Gateway peer-link management resource (`/api/v1/links`)."""

from __future__ import annotations

from typing import Any, Sequence
from urllib.parse import quote

from ..models.common import Ok
from ..models.links import (
    PeerGrantCapability,
    PeerGrantsPage,
    PeerGrantsRevokeAllResult,
    PeerGrantSubjectKind,
    PeerGrantUpsertResult,
    PeerInviteCreateResult,
    PeerInviteGrantSpec,
    PeerInvitePreviewResult,
    PeerInvitesPage,
    PeerLinkActionResult,
    PeerLinkDetailResult,
    PeerLinkMode,
    PeerLinksPage,
    PeerLinkUpsertResult,
    PeerSessionHitlStatusResult,
    PeerSessionPresenceResult,
    PeerSharedThreadsPage,
)
from .base import Resource


class LinksResource(Resource):
    async def list(self) -> PeerLinksPage:
        payload = await (await self._transport()).get("/api/v1/links")
        return PeerLinksPage.model_validate(payload)

    async def detail(self, node: str) -> PeerLinkDetailResult:
        payload = await (await self._transport()).get(
            f"/api/v1/links/{quote(node, safe='')}"
        )
        return PeerLinkDetailResult.model_validate(payload)

    async def upsert(
        self,
        *,
        node: str,
        url: str | None = None,
        token: str | None = None,
        mode: PeerLinkMode | None = None,
    ) -> PeerLinkUpsertResult:
        body: dict[str, Any] = {"node": node}
        if url is not None:
            body["url"] = url
        if token is not None:
            body["token"] = token
        if mode is not None:
            body["mode"] = mode
        payload = await (await self._transport()).post("/api/v1/links", body)
        return PeerLinkUpsertResult.model_validate(payload)

    async def remove(self, node: str) -> Ok:
        await (await self._transport()).delete(
            f"/api/v1/links/{quote(node, safe='')}"
        )
        return Ok()

    async def approve(self, node: str) -> PeerLinkActionResult:
        payload = await (await self._transport()).post(
            f"/api/v1/links/{quote(node, safe='')}/approve",
            {},
        )
        return PeerLinkActionResult.model_validate(payload)

    async def refuse(self, node: str) -> PeerLinkActionResult:
        payload = await (await self._transport()).post(
            f"/api/v1/links/{quote(node, safe='')}/refuse",
            {},
        )
        return PeerLinkActionResult.model_validate(payload)

    async def list_invites(self) -> PeerInvitesPage:
        payload = await (await self._transport()).get("/api/v1/links/invites")
        return PeerInvitesPage.model_validate(payload)

    async def create_invite(
        self,
        *,
        node: str | None = None,
        mode: PeerLinkMode | None = None,
        owner_name: str | None = None,
        expires_in_ms: int | None = None,
        public_url: str | None = None,
        grants: Sequence[PeerInviteGrantSpec | dict[str, Any]] | None = None,
    ) -> PeerInviteCreateResult:
        body: dict[str, Any] = {}
        if node is not None:
            body["node"] = node
        if mode is not None:
            body["mode"] = mode
        if owner_name is not None:
            body["ownerName"] = owner_name
        if expires_in_ms is not None:
            body["expiresInMs"] = expires_in_ms
        if public_url is not None:
            body["publicUrl"] = public_url
        if grants is not None:
            serialized = []
            for grant in grants:
                if isinstance(grant, PeerInviteGrantSpec):
                    serialized.append(grant.model_dump(by_alias=True, exclude_none=True))
                else:
                    serialized.append(dict(grant))
            body["grants"] = serialized
        payload = await (await self._transport()).post("/api/v1/links/invites", body)
        return PeerInviteCreateResult.model_validate(payload)

    async def revoke_invite(self, invite_id: str) -> Ok:
        await (await self._transport()).delete(
            f"/api/v1/links/invites/{quote(invite_id, safe='')}"
        )
        return Ok()

    async def preview_invite(
        self,
        *,
        invite_code: str,
        probe_remote: bool | None = None,
    ) -> PeerInvitePreviewResult:
        body: dict[str, Any] = {"inviteCode": invite_code}
        if probe_remote is not None:
            body["probeRemote"] = probe_remote
        payload = await (await self._transport()).post(
            "/api/v1/links/accept/preview", body
        )
        return PeerInvitePreviewResult.model_validate(payload)

    async def accept_invite(
        self,
        *,
        invite_code: str | None = None,
        node: str | None = None,
        url: str | None = None,
        token: str | None = None,
        mode: PeerLinkMode | None = None,
    ) -> PeerLinkUpsertResult:
        body: dict[str, Any] = {}
        if invite_code is not None:
            body["inviteCode"] = invite_code
        if node is not None:
            body["node"] = node
        if url is not None:
            body["url"] = url
        if token is not None:
            body["token"] = token
        if mode is not None:
            body["mode"] = mode
        payload = await (await self._transport()).post("/api/v1/links/accept", body)
        return PeerLinkUpsertResult.model_validate(payload)

    async def list_grants(self, node: str) -> PeerGrantsPage:
        payload = await (await self._transport()).get(
            f"/api/v1/links/{quote(node, safe='')}/grants"
        )
        return PeerGrantsPage.model_validate(payload)

    async def upsert_grant(
        self,
        node: str,
        *,
        subject_kind: PeerGrantSubjectKind,
        subject_id: str,
        capabilities: Sequence[PeerGrantCapability] | None = None,
    ) -> PeerGrantUpsertResult:
        body: dict[str, Any] = {
            "subjectKind": subject_kind,
            "subjectId": subject_id,
        }
        if capabilities is not None:
            body["capabilities"] = list(capabilities)
        payload = await (await self._transport()).post(
            f"/api/v1/links/{quote(node, safe='')}/grants",
            body,
        )
        return PeerGrantUpsertResult.model_validate(payload)

    async def revoke_grant(
        self,
        node: str,
        *,
        subject_kind: PeerGrantSubjectKind,
        subject_id: str,
    ) -> Ok:
        await (await self._transport()).delete(
            f"/api/v1/links/{quote(node, safe='')}/grants/"
            f"{quote(subject_kind, safe='')}/{quote(subject_id, safe='')}"
        )
        return Ok()

    async def revoke_all_grants(self, node: str) -> PeerGrantsRevokeAllResult:
        payload = await (await self._transport()).delete(
            f"/api/v1/links/{quote(node, safe='')}/grants"
        )
        return PeerGrantsRevokeAllResult.model_validate(payload)

    async def list_threads(self, node: str) -> PeerSharedThreadsPage:
        payload = await (await self._transport()).get(
            f"/api/v1/links/{quote(node, safe='')}/threads"
        )
        return PeerSharedThreadsPage.model_validate(payload)

    async def share_thread(self, node: str, *, thread: str) -> dict[str, Any]:
        payload = await (await self._transport()).post(
            f"/api/v1/links/{quote(node, safe='')}/threads",
            {"thread": thread},
        )
        return dict(payload) if isinstance(payload, dict) else {"ok": True}

    async def unshare_thread(self, node: str, *, thread: str) -> Ok:
        await (await self._transport()).delete(
            f"/api/v1/links/{quote(node, safe='')}/threads/{quote(thread, safe='')}"
        )
        return Ok()

    async def session_presence(
        self,
        session_id: str,
        *,
        agent_id: str | None = None,
    ) -> PeerSessionPresenceResult:
        params: dict[str, str] = {}
        if agent_id is not None:
            params["agentId"] = agent_id
        payload = await (await self._transport()).get(
            f"/api/v1/sessions/{quote(session_id, safe='')}/presence",
            params=params or None,
        )
        return PeerSessionPresenceResult.model_validate(payload)

    async def session_hitl_status(
        self,
        session_id: str,
        *,
        agent_id: str | None = None,
        node: str | None = None,
    ) -> PeerSessionHitlStatusResult:
        params: dict[str, str] = {}
        if agent_id is not None:
            params["agentId"] = agent_id
        if node is not None:
            params["node"] = node
        payload = await (await self._transport()).get(
            f"/api/v1/sessions/{quote(session_id, safe='')}/hitl-status",
            params=params or None,
        )
        return PeerSessionHitlStatusResult.model_validate(payload)
