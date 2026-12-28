"""A dismissed Unconfirmed row stays dismissed across Lens restarts
("lens should keep track of what is 'x' even though its
unconfirmed, its annoying to see them pop up each time I restart lens").

The local operator's Gateway access token is minted again on every start,
and dismissals were keyed by a digest of that token, so the restarted
plugin never found them (the review copy's journal held the same command
dismissed under 11 scopes). A dismissal is the user's acknowledgement: it is
kept for the Gateway and the operator it was made under, bounded, matched
only to the same submission, and it carries the evidence it was made on.
"""
from __future__ import annotations

import sqlite3
from types import SimpleNamespace

import pytest

from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import NexusQueueDismissArgs, NexusSubmissionRecoveryArgs
from lens_nexus_plugin.recording_auth import RecordingAuthScope

_GATEWAY = "http://localhost:19999"


class _Operator:
    """The local operator's control auth: a minted token per start, a proved identity."""

    def __init__(self, token: str, identity: tuple[str, str] | None) -> None:
        self.token = token
        self.local_identity = identity

    def bearer(self, scope):
        return self.token

    def identity(self, scope):
        return self.local_identity

    def invalidate(self):
        return None


def _started(tmp_path, token: str, identity=("Director", "lens"), gateway: str = _GATEWAY):
    """One Lens start in local-operator mode: no stored credentials."""
    host = SimpleNamespace(storage_dir=tmp_path, storage=SimpleNamespace(get=lambda key, default=None: default))
    backend = NexusBackend(host)

    async def resolve():
        return gateway, "discovery"

    async def operator_auth(expected_source=None):
        return None

    backend._resolve_gateway = resolve
    backend._is_proven_local_gateway = lambda url: url == gateway
    backend._ensure_local_operator_auth = operator_auth
    backend._has_explicit_credentials = lambda *_args: False
    backend._configured_bearer = lambda url: None
    backend._bind_session_stream_emitter = lambda handle: None
    backend._control_auth = _Operator(token, identity)
    backend._control_scope = RecordingAuthScope(gateway=gateway, source="discovery",
                                                generation=backend._session_source_generation)
    return backend


async def _dismiss(backend, command: str, client: str | None = None, evidence: str = "unconfirmed"):
    client_ = await backend._nexus()
    fields = dict(name="Claude", agentId="a", sessionId="s", gateway=client_.configured_gateway,
                  sourceGeneration=client_.sessions.source_generation, commandId=command, evidence=evidence)
    if client is not None:
        fields["clientMessageId"] = client
    return await backend.queue_dismiss(NexusQueueDismissArgs(**fields), None)


async def _restored(backend, *selectors: dict) -> list[dict]:
    client_ = await backend._nexus()
    result = await backend.submission_recovery(NexusSubmissionRecoveryArgs(
        name="Claude", agentId="a", sessionId="s", gateway=client_.configured_gateway,
        queueEntries=list(selectors)), None)
    return result.model_dump(by_alias=True, exclude_none=True)["dismissed"]


@pytest.mark.asyncio
async def test_a_dismissal_survives_a_restart_that_mints_a_new_operator_token(tmp_path):
    await _dismiss(_started(tmp_path, "token-start-1"), "cmd_1", "lens:nexus:c1")
    restarted = _started(tmp_path, "token-start-2")
    assert await _restored(restarted, {"commandId": "cmd_1", "clientMessageId": "lens:nexus:c1"}) == [
        {"commandId": "cmd_1", "clientMessageId": "lens:nexus:c1", "evidence": "unconfirmed"},
    ]


@pytest.mark.asyncio
async def test_another_operator_or_gateway_never_sees_it(tmp_path):
    await _dismiss(_started(tmp_path, "token-1"), "cmd_1", "lens:nexus:c1")
    selector = {"commandId": "cmd_1", "clientMessageId": "lens:nexus:c1"}
    assert await _restored(_started(tmp_path, "token-2", identity=("Relayer", "lens")), selector) == []
    assert await _restored(_started(tmp_path, "token-3", gateway="http://localhost:20000"), selector) == []


@pytest.mark.asyncio
async def test_a_different_submission_reusing_an_id_is_not_dismissed(tmp_path):
    backend = _started(tmp_path, "token-1")
    await _dismiss(backend, "cmd_A", "lens:nexus:same")
    # Another command that reuses the client id, or the command id with another client id.
    assert await _restored(backend, {"commandId": "cmd_B", "clientMessageId": "lens:nexus:same"}) == []
    assert await _restored(backend, {"commandId": "cmd_A", "clientMessageId": "lens:nexus:other"}) == []
    # The same submission seen before its daemon mapping (local alias) is the same one.
    await _dismiss(backend, "lens:nexus:alias", "lens:nexus:alias")
    assert await _restored(backend, {"commandId": "cmd_C", "clientMessageId": "lens:nexus:alias"}) == [
        {"commandId": "cmd_C", "clientMessageId": "lens:nexus:alias", "evidence": "unconfirmed"},
    ]


@pytest.mark.asyncio
async def test_the_dismissal_ledger_is_bounded_per_operator(tmp_path):
    from lens_nexus_plugin.submission_recovery import DISMISSAL_CAPACITY

    backend = _started(tmp_path, "token-1")
    for index in range(DISMISSAL_CAPACITY + 3):
        await _dismiss(backend, f"cmd_{index}")
    db = sqlite3.connect(tmp_path / "submission-inspection.sqlite3")
    try:
        assert db.execute("SELECT count(*) FROM queue_dismissal_acks").fetchone()[0] == DISMISSAL_CAPACITY
    finally:
        db.close()
    assert await _restored(backend, {"commandId": "cmd_0"}) == []
    assert await _restored(backend, {"commandId": f"cmd_{DISMISSAL_CAPACITY + 2}"}) == [
        {"commandId": f"cmd_{DISMISSAL_CAPACITY + 2}", "evidence": "unconfirmed"},
    ]


@pytest.mark.asyncio
async def test_a_dismissal_says_which_evidence_it_acknowledged(tmp_path):
    backend = _started(tmp_path, "token-1")
    result = await _dismiss(backend, "cmd_failed", evidence="other")
    assert result.model_dump(by_alias=True, exclude_none=True)["dismissed"] == [
        {"commandId": "cmd_failed", "evidence": "other"},
    ]
    with pytest.raises(Exception):
        NexusQueueDismissArgs(name="Claude", agentId="a", sessionId="s", gateway=_GATEWAY,
                              sourceGeneration="g", commandId="cmd_x")


@pytest.mark.asyncio
async def test_an_operator_without_a_proved_identity_keeps_the_narrower_credential_key(tmp_path):
    backend = _started(tmp_path, "token-1", identity=None)
    await _dismiss(backend, "cmd_1")
    assert await _restored(backend, {"commandId": "cmd_1"}) == [{"commandId": "cmd_1", "evidence": "unconfirmed"}]
    # It is never offered to a proved operator, nor across a new token.
    assert await _restored(_started(tmp_path, "token-1"), {"commandId": "cmd_1"}) == []
    assert await _restored(_started(tmp_path, "token-2", identity=None), {"commandId": "cmd_1"}) == []
