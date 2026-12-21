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
        def send_steer(self, text, *, client_message_id, agent_id):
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
    assert "Sign in" in outcome.error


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
    backend._ensure_local_operator_auth = operator_auth
    backend._has_explicit_credentials = lambda: False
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

    async def ack_prompt(self, text, **kwargs):
        return {
            "disposition": "acknowledged",
            "sessionId": "s",
            "clientMessageId": kwargs["client_message_id"],
            "receipt": {
                "commandId": "cmd-rot-1",
                "clientMessageId": kwargs["client_message_id"],
                "sessionId": "s",
                "state": "queued",
                "seq": 10,
                "revision": 1,
            },
        }

    monkeypatch.setattr(BoundSession, "prompt", ack_prompt)
    outcome = await started1.prompt(prompt_args(), None)
    assert outcome.disposition == "acknowledged"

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

    # Consumer reconciliation under the rotated token cleanly retires the row.
    await started2.submission_recovery(
        NexusSubmissionRecoveryArgs(
            name="Claude",
            agentId="a",
            sessionId="s",
            gateway="http://localhost:19999",
            reconciled=[{"clientMessageId": "original", "commandId": "cmd-rot-1"}],
        ),
        None,
    )
    assert SubmissionJournal(tmp_path).pending(started2._submission_scope("http://localhost:19999"), "a", "s") == []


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
