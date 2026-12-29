import asyncio
from types import SimpleNamespace

import pytest

from lens_nexus.models import QueueSnapshot
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import NexusPromptArgs, NexusSubmissionRecoveryArgs


def make_backend(tmp_path):
    values = {"bearer": "secret", "bearerGatewayUrl": "http://localhost:19999"}
    host = SimpleNamespace(storage_dir=tmp_path, storage=SimpleNamespace(get=lambda key, default=None: values.get(key, default)))
    backend = NexusBackend(host)
    async def resolve():
        return "http://localhost:19999", "test"
    backend._resolve_gateway = resolve
    backend._bind_session_stream_emitter = lambda handle: None
    return backend, values


def prompt_args():
    return NexusPromptArgs(name="Claude", agentId="a", sessionId="s", expectedGatewayUrl="http://localhost:19999", message="hello", clientMessageId="original")


@pytest.mark.asyncio
@pytest.mark.parametrize("crash", [False, True])
async def test_direct_steer_restart_recovers_original_without_second_attempt(tmp_path, monkeypatch, crash):
    from lens_nexus.resources.sessions import SessionsResource
    from lens_nexus_plugin.bridge_models import NexusSteerArgs
    backend, _ = make_backend(tmp_path)
    calls = []

    class Reader:
        def send_steer(self, text, *, client_message_id, agent_id, authorship=None):
            calls.append(client_message_id)
            if crash:
                raise asyncio.CancelledError()
            raise ConnectionError("lost acknowledgement")

    async def reader(*args, **kwargs):
        return Reader()

    monkeypatch.setattr(backend, "_session_reader", reader)
    args = NexusSteerArgs(**prompt_args().model_dump(by_alias=True, exclude_none=True))
    if crash:
        with pytest.raises(asyncio.CancelledError):
            await backend.steer(args, None)
    else:
        result = await backend.steer(args, None)
        assert result.disposition == "ack_pending_uncertain"
    restarted, _ = make_backend(tmp_path)

    async def lookup(self, **kwargs):
        assert kwargs["client_message_id"] == "original"
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=[{
            "commandId": "cmd-steer", "clientMessageId": "original", "sessionId": "s",
            "state": "started", "mode": "redirect", "seq": 9, "revision": 2,
            "correlationOwned": True,
        }])

    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    result = await restarted.submission_recovery(NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway="http://localhost:19999"), None)
    assert result.entries[0].operation == "steer"
    assert result.entries[0].status == "accepted"
    monkeypatch.setattr(restarted, "_session_reader", lambda *a, **k: pytest.fail("duplicate must not dispatch"))
    duplicate = await restarted.steer(args, None)
    assert duplicate.disposition == "ack_pending_uncertain"
    assert calls == ["original"]


@pytest.mark.asyncio
async def test_direct_steer_auth_change_during_reader_capture_vetoes_dispatch(tmp_path, monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusSteerArgs
    backend, values = make_backend(tmp_path)

    async def reader(*args, **kwargs):
        values["bearer"] = "rotated"
        return SimpleNamespace(send_steer=lambda *a, **k: pytest.fail("must not submit with new credentials"))

    monkeypatch.setattr(backend, "_session_reader", reader)
    result = await backend.steer(NexusSteerArgs(name="Claude", agentId="a", sessionId="s", message="hello", clientMessageId="original"), None)
    assert result.disposition == "ack_pending_uncertain"
    recovery = await backend.submission_recovery(NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway="http://localhost:19999"), None)
    assert recovery.entries == []


@pytest.mark.asyncio
@pytest.mark.parametrize("accepted", [False, True])
async def test_crash_recovery_reads_original_identity_and_never_dispatches(tmp_path, accepted):
    from lens_nexus.resources.sessions import BoundSession, SessionsResource
    backend, _ = make_backend(tmp_path)
    # Simulate the process disappearing at the submission boundary; the durable
    # side may or may not have admitted it. Both restarts may only inspect.
    original_prompt = BoundSession.prompt
    calls = []
    async def disappear(self, text, **kwargs):
        calls.append(kwargs["client_message_id"])
        raise asyncio.CancelledError()
    BoundSession.prompt = disappear
    try:
        with pytest.raises(asyncio.CancelledError):
            await backend.prompt(prompt_args(), None)
    finally:
        BoundSession.prompt = original_prompt
    restarted, _ = make_backend(tmp_path)
    lookups = []
    async def lookup(self, **kwargs):
        lookups.append(kwargs)
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=[{
            "commandId": "cmd-original", "clientMessageId": "original", "sessionId": "s", "state": "started", "mode": "queue", "seq": 9, "revision": 2, "correlationOwned": True,
        }] if accepted else [])
    original_lookup = SessionsResource.queue_snapshot
    SessionsResource.queue_snapshot = lookup
    try:
        result = await restarted.submission_recovery(NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway="http://localhost:19999"), None)
        wire = result.model_dump(by_alias=True)
        assert wire["entries"][0]["clientMessageId"] == "original"
        assert wire["entries"][0]["command"] is not None if accepted else wire["entries"][0]["command"] is None
        assert lookups[0]["client_message_id"] == "original"
        # A retry of the same original request cannot become a second send.
        duplicate = await restarted.prompt(prompt_args(), None)
        assert duplicate.disposition == "ack_pending_uncertain"
        assert calls == ["original"]
    finally:
        SessionsResource.queue_snapshot = original_lookup


@pytest.mark.asyncio
async def test_storage_failure_is_proven_rejection_before_bind(tmp_path, monkeypatch):
    from lens_nexus.resources.sessions import SessionsResource
    backend, _ = make_backend(tmp_path)
    (tmp_path / "submission-inspection.sqlite3").write_bytes(b"not sqlite")
    monkeypatch.setattr(SessionsResource, "bind", lambda *a, **k: pytest.fail("must not bind/enqueue"))
    outcome = await backend.prompt(prompt_args(), None)
    assert outcome.disposition == "rejected_before_submission"
    assert outcome.client_message_id == "original"


@pytest.mark.asyncio
async def test_missing_write_auth_is_typed_pre_submission_rejection(tmp_path, monkeypatch):
    from lens_nexus.resources.sessions import SessionsResource
    backend, values = make_backend(tmp_path)
    values.clear()
    monkeypatch.setattr(SessionsResource, "bind", lambda *a, **k: pytest.fail("must not bind/enqueue"))
    outcome = await backend.prompt(prompt_args(), None)
    assert outcome.disposition == "rejected_before_submission"
    assert "not connected to nexus" in outcome.error.lower()


@pytest.mark.asyncio
async def test_auth_rotation_before_or_during_lookup_never_adopts_old_inspection(tmp_path, monkeypatch):
    from lens_nexus.resources.sessions import SessionsResource
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    backend, values = make_backend(tmp_path)
    client = await backend._nexus()
    scope = backend._submission_scope(client.configured_gateway)
    SubmissionJournal(tmp_path).capture(scope, client.configured_gateway, "a", "s", "Claude", "original", "prompt", "hello", now=1)
    args = NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway=client.configured_gateway)
    async def forbidden(*a, **k):
        pytest.fail("different credentials must not inspect old records")
    monkeypatch.setattr(SessionsResource, "queue_snapshot", forbidden)
    values["bearer"] = "rotated"
    assert (await backend.submission_recovery(args, None)).entries == []
    values["bearer"] = "secret"
    async def rotated_during_read(*a, **k):
        values["bearer"] = "rotated"
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=[])
    monkeypatch.setattr(SessionsResource, "queue_snapshot", rotated_during_read)
    with pytest.raises(Exception, match="authentication changed"):
        await backend.submission_recovery(args, None)


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["unowned", "foreign", "steer", "mapping"])
async def test_lookup_does_not_relabel_foreign_operation_or_command_mapping(tmp_path, monkeypatch, change):
    from lens_nexus.resources.sessions import SessionsResource
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    backend, _ = make_backend(tmp_path)
    client = await backend._nexus()
    scope = backend._submission_scope(client.configured_gateway)
    journal = SubmissionJournal(tmp_path)
    journal.capture(scope, client.configured_gateway, "a", "s", "Claude", "original", "prompt", "hello", now=1)
    if change == "mapping":
        journal.accept(scope, "original", "cmd-prior")
    async def lookup(*a, **k):
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=[{
            "commandId": "cmd", "clientMessageId": "original", "sessionId": "foreign" if change == "foreign" else "s",
            "state": "queued", "mode": "redirect" if change == "steer" else "queue", "seq": 9, "revision": 2, "correlationOwned": change != "unowned",
        }])
    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    async def no_origin(*a, **k):
        return False
    monkeypatch.setattr(SessionsResource, "prove_prompt_origin", no_origin)
    result = await backend.submission_recovery(NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway=client.configured_gateway), None)
    if change == "mapping":
        # Its arrival is known. Nobody looks again, so nothing can replace it.
        assert result.entries == [] and journal.pending(scope, "a", "s")[0]["commandId"] == "cmd-prior"
        return
    assert result.entries[0].command is None
    assert result.entries[0].status in ("unavailable", "operation_changed")


@pytest.mark.asyncio
async def test_stalled_early_records_do_not_starve_later_owned_submission(tmp_path, monkeypatch):
    from lens_nexus.resources.sessions import SessionsResource
    from lens_nexus_plugin import backend as module
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    backend, _ = make_backend(tmp_path)
    client = await backend._nexus()
    scope = backend._submission_scope(client.configured_gateway)
    journal = SubmissionJournal(tmp_path)
    for index in range(5):
        journal.capture(scope, client.configured_gateway, "a", "s", "Claude", f"original-{index}", "prompt", "hello", now=index)
    clock = [0.0]
    monkeypatch.setattr(module, "_recovery_now", lambda: clock[0])
    reads = []
    async def lookup(self, **kwargs):
        cid = kwargs["client_message_id"]
        reads.append(cid)
        if cid != "original-4":
            clock[0] += 2.0
            raise TimeoutError("simulated two-second stalled read")
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=[{
            "commandId": "healthy", "clientMessageId": cid, "sessionId": "s", "state": "queued", "mode": "queue", "seq": 9, "revision": 2, "correlationOwned": True,
        }])
    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    args = NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway=client.configured_gateway)
    await backend.submission_recovery(args, None)
    # Recreate backend as well: inspection cursor is durable, not another job.
    restarted, _ = make_backend(tmp_path)
    result = await restarted.submission_recovery(args, None)
    assert "original-4" in reads
    assert any(entry.client_message_id == "original-4" and entry.status == "accepted" for entry in result.entries)


@pytest.mark.asyncio
async def test_dismiss_persists_exact_source_without_upstream_mutation(tmp_path, monkeypatch):
    from lens_nexus_plugin import bridge_models
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    from lens_nexus.resources.sessions import SessionsResource
    backend, values = make_backend(tmp_path)
    client = await backend._nexus()
    gateway = client.configured_gateway
    scope = backend._submission_scope(gateway)
    journal = SubmissionJournal(tmp_path)
    journal.capture(scope, gateway, "a", "s", "Claude", "original", "prompt", "hello", now=1)
    async def no_lookup(*a, **k):
        pytest.fail("dismiss must be local storage only")
    monkeypatch.setattr(SessionsResource, "queue_snapshot", no_lookup)
    args_type = getattr(bridge_models, "NexusQueueDismissArgs", None)
    assert args_type is not None, "dismissal needs a typed durable plugin command"
    args = args_type(name="Claude", agentId="a", sessionId="s", gateway=gateway,
        sourceGeneration=client.sessions.source_generation,
        commandId="original", clientMessageId="original", evidence="unconfirmed")
    result = await backend.queue_dismiss(args, None)
    assert result.model_dump(by_alias=True)["dismissed"] == [{"commandId": "original", "clientMessageId": "original", "evidence": "unconfirmed"}]
    restarted, _ = make_backend(tmp_path)
    async def missing(*a, **k):
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=[])
    monkeypatch.setattr(SessionsResource, "queue_snapshot", missing)
    result = await restarted.submission_recovery(NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway=gateway), None)
    assert result.model_dump(by_alias=True)["dismissed"] == [{"commandId": "original", "clientMessageId": "original", "evidence": "unconfirmed"}]
    assert len(journal.pending(scope, "a", "s")) == 1
    values["bearer"] = "changed"
    with pytest.raises(Exception, match="source changed"):
        await backend.queue_dismiss(args, None)


@pytest.mark.asyncio
async def test_promoted_prompt_recovers_only_after_immutable_origin_proof(tmp_path, monkeypatch):
    from lens_nexus.resources.sessions import SessionsResource
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    backend, _ = make_backend(tmp_path)
    client = await backend._nexus()
    gateway = client.configured_gateway
    journal = SubmissionJournal(tmp_path)
    scope = backend._submission_scope(gateway)
    journal.capture(scope, gateway, "a", "s", "Claude", "original", "prompt", "hello", now=1)
    async def lookup(*a, **k):
        return QueueSnapshot(target="Claude", sessionId="s", seq=923, revision=5, commands=[{
            "commandId": "cmd-promoted", "clientMessageId": "original", "sessionId": "s",
            "state": "completed", "mode": "redirect", "seq": 923, "revision": 5, "correlationOwned": True}])
    proof_calls = []
    async def proof(self, **kwargs):
        proof_calls.append(kwargs)
        return True
    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    monkeypatch.setattr(SessionsResource, "prove_prompt_origin", proof, raising=False)
    result = await backend.submission_recovery(NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway=gateway), None)
    assert result.entries[0].status == "accepted"
    assert proof_calls[0] == dict(agent_id="a", session_id="s", gateway=gateway,
        client_message_id="original", command_id="cmd-promoted", command_seq=923, command_revision=5)
    assert journal.pending(scope, "a", "s")[0]["commandId"] == "cmd-promoted"


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["missing", "timeout", "rotated"])
async def test_origin_proof_cannot_relax_uncertainty_or_captured_auth(tmp_path, monkeypatch, outcome):
    from lens_nexus.resources.sessions import SessionsResource
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    backend, values = make_backend(tmp_path)
    client = await backend._nexus()
    gateway = client.configured_gateway
    scope = backend._submission_scope(gateway)
    journal = SubmissionJournal(tmp_path)
    journal.capture(scope, gateway, "a", "s", "Claude", "original", "prompt", "hello", now=1)
    async def lookup(*a, **k):
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=5, commands=[{
            "commandId": "cmd-promoted", "clientMessageId": "original", "sessionId": "s",
            "state": "completed", "mode": "redirect", "seq": 9, "revision": 5, "correlationOwned": True}])
    async def proof(*a, **k):
        if outcome == "rotated":
            values["bearer"] = "changed"
            return True
        if outcome == "timeout":
            raise TimeoutError("bounded proof lookup")
        return False
    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    monkeypatch.setattr(SessionsResource, "prove_prompt_origin", proof, raising=False)
    args = NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway=gateway)
    if outcome == "rotated":
        with pytest.raises(Exception, match="authentication changed"):
            await backend.submission_recovery(args, None)
    else:
        result = await backend.submission_recovery(args, None)
        assert result.entries[0].command is None
    assert journal.pending(scope, "a", "s")[0]["commandId"] is None


@pytest.mark.asyncio
async def test_dismiss_storage_failure_does_not_report_success(tmp_path):
    from lens_nexus_plugin.bridge_models import NexusQueueDismissArgs
    backend, _ = make_backend(tmp_path)
    client = await backend._nexus()
    (tmp_path / "submission-inspection.sqlite3").write_bytes(b"invalid sqlite")
    with pytest.raises(Exception):
        await backend.queue_dismiss(NexusQueueDismissArgs(name="Claude", agentId="a", sessionId="s",
            gateway=client.configured_gateway, sourceGeneration=client.sessions.source_generation,
            commandId="original", evidence="unconfirmed"), None)


@pytest.mark.asyncio
async def test_recovery_restores_nonjournal_viewport_dismissals_in_exact_scope(tmp_path):
    from lens_nexus_plugin.bridge_models import NexusQueueDismissArgs
    backend, _ = make_backend(tmp_path)
    client = await backend._nexus()
    gateway = client.configured_gateway
    await backend.queue_dismiss(NexusQueueDismissArgs(name="Claude", agentId="a", sessionId="s",
        gateway=gateway, sourceGeneration=client.sessions.source_generation, commandId="terminal",
        evidence="unconfirmed"), None)
    restarted, _ = make_backend(tmp_path)
    args = dict(name="Claude", agentId="a", sessionId="s", gateway=gateway,
                queueEntries=[{"commandId": "terminal"}, {"commandId": "unrelated"}])
    result = await restarted.submission_recovery(NexusSubmissionRecoveryArgs(**args), None)
    assert [entry.command_id for entry in result.dismissed] == ["terminal"]
    assert result.entries == []
    args["sessionId"] = "replacement"
    assert (await restarted.submission_recovery(NexusSubmissionRecoveryArgs(**args), None)).dismissed == []


@pytest.mark.asyncio
async def test_historical_proof_transport_uses_captured_auth_scope(tmp_path, monkeypatch):
    backend, _ = make_backend(tmp_path)
    client = await backend._nexus()
    transport = await client._transport()
    calls = []
    async def get(path, **kwargs):
        calls.append((path, kwargs))
        return {"events": [], "gap": False, "nextSeq": 0, "latestSeq": 0}
    monkeypatch.setattr(backend, "_get", get)
    await transport.get("/api/conversation/prompt", params={"eventsAfter": 0})
    assert calls[0][1]["captured_scope"] == (client.configured_gateway, client.auth)


def _make_local_operator_backend(tmp_path, token: str, identity=("Director", "lens"), gateway: str = "http://localhost:19999"):
    from lens_nexus_plugin.recording_auth import RecordingAuthScope

    class _Operator:
        def __init__(self, tok: str, ident: tuple[str, str] | None) -> None:
            self.tok = tok
            self.ident = ident

        def bearer(self, scope):
            return self.tok

        def identity(self, scope):
            return self.ident

        def invalidate(self):
            return None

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
    backend._control_scope = RecordingAuthScope(
        gateway=gateway,
        source="discovery",
        generation=backend._session_source_generation,
    )
    return backend


@pytest.mark.asyncio
async def test_local_operator_submission_scope_survives_token_rotation_and_reconciles(tmp_path, monkeypatch):
    from lens_nexus.resources.sessions import BoundSession, SessionsResource
    from lens_nexus_plugin.submission_recovery import SubmissionJournal

    started1 = _make_local_operator_backend(tmp_path, "token-start-1")

    async def lost_reply(self, text, **kwargs):
        return {"disposition": "ack_pending_uncertain", "sessionId": "s", "clientMessageId": kwargs["client_message_id"]}

    monkeypatch.setattr(BoundSession, "prompt", lost_reply)
    outcome = await started1.prompt(prompt_args(), None)
    assert outcome.disposition == "ack_pending_uncertain"

    # Restart with a freshly minted local-operator access token for the same proved identity.
    started2 = _make_local_operator_backend(tmp_path, "token-start-2")
    assert started1._submission_scope("http://localhost:19999") == started2._submission_scope("http://localhost:19999")

    # Different operator, different gateway, or unproved operator stay isolated.
    other_operator = _make_local_operator_backend(tmp_path, "token-other", identity=("Relayer", "lens"))
    unproved = _make_local_operator_backend(tmp_path, "token-start-1", identity=None)
    assert other_operator._submission_scope("http://localhost:19999") != started2._submission_scope("http://localhost:19999")
    assert unproved._submission_scope("http://localhost:19999") != started2._submission_scope("http://localhost:19999")

    async def lookup(self, **kwargs):
        return QueueSnapshot(target="Claude", sessionId="s", seq=10, revision=2, commands=[{
            "commandId": "cmd-rot-1", "clientMessageId": "original", "sessionId": "s",
            "state": "completed", "mode": "queue", "seq": 10, "revision": 2, "correlationOwned": True,
        }])

    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    recovery = await started2.submission_recovery(
        NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway="http://localhost:19999"),
        None,
    )
    assert len(recovery.entries) == 1
    assert recovery.entries[0].status == "accepted"

    # What was found under the rotated token is known from then on.
    [record] = SubmissionJournal(tmp_path).pending(started2._submission_scope("http://localhost:19999"), "a", "s")
    assert (record["clientMessageId"], record["commandId"]) == ("original", "cmd-rot-1")


@pytest.mark.asyncio
async def test_local_operator_prompt_succeeds_when_legacy_rotated_scopes_filled_journal(tmp_path, monkeypatch):
    from lens_nexus.resources.sessions import BoundSession
    from lens_nexus_plugin.submission_recovery import SubmissionJournal

    journal = SubmissionJournal(tmp_path)
    for index in range(journal.capacity):
        journal.capture(
            f"legacy-rotated-scope-{index}",
            "http://localhost:19999",
            "a",
            "s",
            "Claude",
            f"legacy-{index}",
            "prompt",
            "old",
            now=index + 1,
        )

    backend = _make_local_operator_backend(tmp_path, "token-fresh")

    async def ack_prompt(self, text, **kwargs):
        return {
            "disposition": "acknowledged",
            "sessionId": "s",
            "clientMessageId": kwargs["client_message_id"],
            "receipt": {
                "commandId": "cmd-after-evict",
                "clientMessageId": kwargs["client_message_id"],
                "sessionId": "s",
                "state": "queued",
                "seq": 11,
                "revision": 1,
            },
        }

    monkeypatch.setattr(BoundSession, "prompt", ack_prompt)
    outcome = await backend.prompt(prompt_args(), None)
    assert outcome.disposition == "acknowledged"
    assert len(journal.pending(backend._submission_scope("http://localhost:19999"), "a", "s")) == 1
    assert journal.pending("legacy-rotated-scope-0", "a", "s") == []


@pytest.mark.asyncio
async def test_prompt_and_steer_preparation_failures_log_real_exception(tmp_path, caplog):
    import logging
    from lens_nexus_plugin.bridge_models import NexusSteerArgs

    backend, _ = make_backend(tmp_path)
    (tmp_path / "submission-inspection.sqlite3").write_bytes(b"not sqlite")

    with caplog.at_level(logging.ERROR, logger="lens_nexus_plugin.backend"):
        prompt_out = await backend.prompt(
            NexusPromptArgs(
                name="Claude",
                agentId="a",
                sessionId="s",
                expectedGatewayUrl="http://localhost:19999",
                message="sensitive prompt body never logged",
                clientMessageId="prompt-err-1",
            ),
            None,
        )
        steer_out = await backend.steer(
            NexusSteerArgs(
                name="Claude",
                agentId="a",
                sessionId="s",
                expectedGatewayUrl="http://localhost:19999",
                message="sensitive steer body never logged",
                clientMessageId="steer-err-1",
            ),
            None,
        )

    assert prompt_out.disposition == "rejected_before_submission"
    assert prompt_out.error == "Local submission preparation failed; no input was enqueued."
    assert steer_out.disposition == "rejected_before_submission"
    assert steer_out.error == "Local redirect preparation failed; no input was enqueued."

    prompt_records = [r for r in caplog.records if "nexus.prompt local submission preparation failed" in r.getMessage()]
    steer_records = [r for r in caplog.records if "nexus.steer local redirect preparation failed" in r.getMessage()]
    assert len(prompt_records) == 1
    assert len(steer_records) == 1
    assert prompt_records[0].exc_info is not None
    assert steer_records[0].exc_info is not None
    assert "not a database" in str(prompt_records[0].exc_info[1]).lower()
    assert "sensitive prompt body" not in caplog.text
    assert "sensitive steer body" not in caplog.text


def refused_command(**changes):
    return {"commandId": "cmd-steer", "clientMessageId": "original", "sessionId": "s", "state": "failed", "mode": "redirect",
            "seq": 9, "revision": 2, "error": "no active turn to steer", "errorCode": -32006, "correlationOwned": True, **changes}


def answer_steer(backend, monkeypatch, frame, commands):
    """One redirect, answered by `frame`; Nexus's own record of it is `commands`."""
    from contextlib import nullcontext
    from lens_nexus.resources.sessions import SessionsResource
    from lens_nexus_plugin import backend as backend_module
    sent, reads = [], []

    async def reader(*args, **kwargs):
        return SimpleNamespace(
            send_steer=lambda text, *, client_message_id, agent_id, authorship=None: sent.append(client_message_id),
            steer_result=lambda cid: frame and {"t": "steer.err", "clientMessageId": cid, **frame},
            command_receipt=lambda cid: None)

    async def lookup(self, **kwargs):
        reads.append(kwargs["client_message_id"])
        if isinstance(commands, Exception):
            raise commands
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=commands)

    monkeypatch.setattr(backend, "_session_reader", reader)
    monkeypatch.setattr(backend_module, "_lease_reader", lambda *a: nullcontext())
    monkeypatch.setattr(backend_module, "_STEER_TIMEOUT_S", 0.05)
    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    return sent, reads


def steer_args():
    from lens_nexus_plugin.bridge_models import NexusSteerArgs
    return NexusSteerArgs(**prompt_args().model_dump(by_alias=True, exclude_none=True, exclude={"retry"}))


REFUSAL = {"status": 409, "error": "no active turn to steer"}


@pytest.mark.asyncio
async def test_redirect_nexus_refused_by_code_is_reported_as_refused(tmp_path, monkeypatch):
    backend, _ = make_backend(tmp_path)
    sent, reads = answer_steer(backend, monkeypatch, REFUSAL, [refused_command()])
    result = await backend.steer(steer_args(), None)
    assert (result.disposition, result.client_message_id) == ("refused_no_turn", "original")
    assert sent == reads == ["original"]


@pytest.mark.asyncio
@pytest.mark.parametrize("frame,commands", [
    (None, [refused_command()]),                                                          # no answer at all
    ({"status": 503, "error": "daemon IPC request timed out"}, [refused_command()]),      # the wait ended first
    (REFUSAL, []),                                                                        # words, but no record
    (REFUSAL, ConnectionError("gone")),
    (REFUSAL, [refused_command(errorCode=None)]),
    (REFUSAL, [refused_command(errorCode=-32011)]),                                       # Nexus does not know either
    (REFUSAL, [refused_command(state="started", errorCode=None)]),
    (REFUSAL, [refused_command(clientMessageId="another")]),
    (REFUSAL, [refused_command(correlationOwned=False)]),
])
async def test_redirect_without_that_code_stays_unknown(tmp_path, monkeypatch, frame, commands):
    backend, _ = make_backend(tmp_path)
    sent, _ = answer_steer(backend, monkeypatch, frame, commands)
    result = await backend.steer(steer_args(), None)
    assert result.disposition == "ack_pending_uncertain"
    assert sent == ["original"]


@pytest.mark.asyncio
async def test_after_a_restart_only_the_prompt_is_left_of_a_refused_redirect(tmp_path, monkeypatch):
    from lens_nexus.resources.sessions import BoundSession, SessionsResource
    backend, _ = make_backend(tmp_path)
    answer_steer(backend, monkeypatch, REFUSAL, [refused_command()])
    await backend.steer(steer_args(), None)

    async def disappear(self, text, **kwargs):
        raise asyncio.CancelledError()

    monkeypatch.setattr(BoundSession, "prompt", disappear)
    with pytest.raises(asyncio.CancelledError):
        await backend.prompt(prompt_args().model_copy(update={"client_message_id": "original:prompt"}), None)
    restarted, _ = make_backend(tmp_path)

    async def lookup(self, **kwargs):
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=[])

    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    result = await restarted.submission_recovery(NexusSubmissionRecoveryArgs(
        name="Claude", agentId="a", sessionId="s", gateway="http://localhost:19999",
        queueEntries=[{"commandId": "cmd-steer", "clientMessageId": "original"}]), None)
    assert [(entry.client_message_id, entry.operation) for entry in result.entries] == [("original:prompt", "prompt")]
    assert [(row.command_id, row.client_message_id) for row in result.dismissed] == [("cmd-steer", "original")]


def _owned(client: str, state: str = "started") -> dict:
    return {"commandId": f"cmd-{client}", "clientMessageId": client, "sessionId": "s", "state": state, "mode": "queue",
            "seq": 9, "revision": 2, "correlationOwned": True}


def _recovery(**more) -> NexusSubmissionRecoveryArgs:
    return NexusSubmissionRecoveryArgs(name="Claude", agentId="a", sessionId="s", gateway="http://localhost:19999", **more)


@pytest.mark.asyncio
async def test_only_messages_without_a_known_arrival_are_looked_up(tmp_path, monkeypatch):
    from lens_nexus.resources.sessions import BoundSession, SessionsResource
    backend, _ = make_backend(tmp_path)
    lookups, told = [], {}

    async def prompt(self, text, **kwargs):
        client = kwargs["client_message_id"]
        if client.startswith("lost"):
            return {"disposition": "ack_pending_uncertain", "sessionId": "s", "clientMessageId": client}
        return {"disposition": "acknowledged", "sessionId": "s", "clientMessageId": client, "receipt": {
            "commandId": f"cmd-{client}", "clientMessageId": client, "sessionId": "s", "state": "queued", "seq": 10, "revision": 1}}

    async def lookup(self, **kwargs):
        lookups.append(kwargs["client_message_id"])
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=told.get(lookups[-1], []))

    monkeypatch.setattr(BoundSession, "prompt", prompt)
    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    for client in [*(f"known-{index}" for index in range(20)), "lost-1", "lost-2", "lost-3"]:
        await backend.prompt(prompt_args().model_copy(update={"client_message_id": client}), None)
    await asyncio.gather(*backend._arrival_notes)
    # Lens has heard of one of them meanwhile.
    result = await backend.submission_recovery(_recovery(reconciled=[{"clientMessageId": "lost-1", "commandId": "cmd-lost-1"}]), None)
    assert lookups == ["lost-2", "lost-3"] and [entry.status for entry in result.entries] == ["searching", "searching"]
    told["lost-2"] = [_owned("lost-2")]
    result = await backend.submission_recovery(_recovery(), None)
    assert [(entry.client_message_id, entry.status) for entry in result.entries] == [("lost-2", "accepted"), ("lost-3", "searching")]
    lookups.clear()
    assert [entry.client_message_id for entry in (await backend.submission_recovery(_recovery(), None)).entries] == ["lost-3"]
    assert lookups == ["lost-3"]
    # Only when no event can come is one that Nexus has looked up too, because the chat says so.
    told["known-7"] = [_owned("known-7", "completed")]
    result = await backend.submission_recovery(_recovery(named=["known-7"]), None)
    assert [(entry.client_message_id, entry.status) for entry in result.entries] == [("known-7", "accepted"), ("lost-3", "searching")]
    # Known or not: the same request is never a second send.
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    journal, scope = SubmissionJournal(tmp_path), backend._submission_scope("http://localhost:19999")
    for client in ("known-1", "lost-2", "lost-3"):
        assert not journal.capture(scope, "http://localhost:19999", "a", "s", "Claude", client, "prompt", "hello", now=1)


@pytest.mark.asyncio
async def test_a_lookup_writes_to_disk_once_however_many_messages_are_open(tmp_path, monkeypatch):
    import threading
    from contextlib import contextmanager
    from lens_nexus.resources.sessions import SessionsResource
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    backend, _ = make_backend(tmp_path)
    scope, journal = backend._submission_scope("http://localhost:19999"), SubmissionJournal(tmp_path)
    for index in range(20):
        journal.capture(scope, "http://localhost:19999", "a", "s", "Claude", f"m{index}", "prompt", "hello", now=index)

    async def lookup(self, **kwargs):
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=[_owned(kwargs["client_message_id"])])

    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    changes, threads, opened = [], set(), SubmissionJournal._db

    @contextmanager
    def counted(self):
        threads.add(threading.current_thread())
        with opened(self) as db:
            before = db.total_changes
            yield db
            changes.append(db.total_changes > before)

    monkeypatch.setattr(SubmissionJournal, "_db", counted)
    result = await backend.submission_recovery(_recovery(), None)
    assert [entry.status for entry in result.entries] == ["accepted"] * 20
    assert changes.count(True) == 1 and threading.current_thread() not in threads


def test_known_messages_leave_room_for_new_ones_and_open_ones_are_never_pushed_out(tmp_path):
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    journal = SubmissionJournal(tmp_path, capacity=4)
    capture = lambda client, now: journal.capture("scope", "g", "a", "s", "Claude", client, "prompt", "hello", now=now)
    assert capture("open", 1)
    for index in range(12):
        assert capture(f"known-{index}", 2 + index)
        journal.settle("scope", {f"known-{index}": f"cmd-{index}"})
    assert [record["clientMessageId"] for record in journal.pending("scope", "a", "s")] == ["open", "known-9", "known-10", "known-11"]
    assert [record["clientMessageId"] for record in journal.inspection_order("scope", "a", "s")] == ["open"]
    for index in range(3):
        assert capture(f"open-{index}", 20 + index)
    with pytest.raises(ValueError, match="capacity"):
        capture("one-too-many", 30)


@pytest.mark.asyncio
async def test_opening_a_chat_tells_what_was_left_open_and_what_was_dismissed(tmp_path, monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusObserveArgs, NexusQueueDismissArgs
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    gateway = "http://localhost:19999"
    backend, _ = make_backend(tmp_path)
    scope, journal = backend._submission_scope(gateway), SubmissionJournal(tmp_path)
    for client in ("heard", "open"):
        journal.capture(scope, gateway, "a", "s", "Claude", client, "prompt", "hello", now=1)
    generation = (await backend._nexus()).sessions.source_generation
    for session in ("s", "other"):
        await backend.queue_dismiss(NexusQueueDismissArgs(name="Claude", agentId="a", sessionId=session, gateway=gateway,
            sourceGeneration=generation, commandId=f"gone-{session}", evidence="other"), None)
    reader = SimpleNamespace(live=True, turn_active=False, queue_live=True, tail=lambda: [],
                             queue_snapshot=lambda: {"sessionId": "s", "commands": [_owned("heard"), {**_owned("open"), "correlationOwned": False}]})
    backend._observers = SimpleNamespace(ensure=lambda *_a, **_k: reader, lookup=lambda *_: reader)
    args = dict(name="Claude", agentId="a", sessionId="s", expectedGatewayUrl=gateway)
    told = await backend.observe_tail(NexusObserveArgs(**args, withSubmissions=True), None)
    assert told.submissions.model_dump(by_alias=True, exclude_none=True) == {
        "open": 1, "dismissed": [{"commandId": "gone-s", "evidence": "other"}]}
    assert (await backend.observe_tail(NexusObserveArgs(**args), None)).submissions is None
    # Nexus's queue has already spoken of one: nobody asks about it again.
    assert [record["clientMessageId"] for record in journal.inspection_order(scope, "a", "s")] == ["open"]


@pytest.mark.asyncio
async def test_slow_empty_answers_do_not_keep_a_later_message_from_its_turn(tmp_path, monkeypatch):
    """Every one of them is an answer. Together they use up the time of a round."""
    from contextlib import contextmanager
    from lens_nexus.resources.sessions import SessionsResource
    from lens_nexus_plugin import backend as module
    from lens_nexus_plugin.submission_recovery import SubmissionJournal
    gateway = "http://localhost:19999"
    backend, _ = make_backend(tmp_path)
    scope, journal = backend._submission_scope(gateway), SubmissionJournal(tmp_path)
    for index in range(12):
        journal.capture(scope, gateway, "a", "s", "Claude", f"m{index:02}", "prompt", "hello", now=index)
    clock, reads = [0.0], []
    monkeypatch.setattr(module, "_recovery_now", lambda: clock[0])

    async def lookup(self, **kwargs):
        reads.append(kwargs["client_message_id"])
        clock[0] += 1.9
        return QueueSnapshot(target="Claude", sessionId="s", seq=9, revision=9, commands=[_owned("m11")] if reads[-1] == "m11" else [])

    monkeypatch.setattr(SessionsResource, "queue_snapshot", lookup)
    writes, opened = [], SubmissionJournal._db

    @contextmanager
    def counted(self):
        with opened(self) as db:
            before = db.total_changes
            yield db
            writes.append(db.total_changes > before)

    monkeypatch.setattr(SubmissionJournal, "_db", counted)
    for round_ in range(3):
        writes.clear()
        restarted, _ = make_backend(tmp_path)
        result = await restarted.submission_recovery(_recovery(), None)
        assert len(result.entries) == 12 and writes.count(True) <= 2
    assert reads.count("m11") == 1 and max(reads.count(f"m{index:02}") for index in range(12)) <= 2
    assert [entry.client_message_id for entry in result.entries if entry.status == "accepted"] == ["m11"]

