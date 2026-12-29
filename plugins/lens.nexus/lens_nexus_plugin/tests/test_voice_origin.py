"""Voice context travels with the original request and never with a later typed send."""
import json

import httpx
import pytest
from pydantic import ValidationError

from lens_nexus.transport.websocket import SessionStream
from lens_nexus_plugin.bridge_models import NexusDmArgs, NexusPostArgs, NexusPromptArgs
from lens_nexus_plugin.tests.test_backend_routes import _backend, _mock_async_client
from lens_nexus_plugin.tests.test_comment_dm import _args
from lens_nexus_plugin.tests.test_submission_recovery_backend import make_backend, prompt_args

VOICE = {
    "origin": "voice",
    "voiceContext": {"before": "private draft", "selection": "old", "after": "!", "cue": "sorry"},
}


@pytest.mark.asyncio
@pytest.mark.parametrize("extra", [{"metadata": VOICE}, {}])
async def test_prompt_metadata_reaches_one_exact_input_without_journal_context(tmp_path, monkeypatch, extra):
    backend, _ = make_backend(tmp_path)
    frames = []

    def capture(self):
        frames.extend(self._pending.values())
        raise RuntimeError("simulate missing receipt")

    monkeypatch.setattr(SessionStream, "start", capture)
    args = NexusPromptArgs.model_validate({**prompt_args().model_dump(exclude_none=True), **extra})
    for _ in range(2):
        assert (await backend.prompt(args, None)).disposition == "ack_pending_uncertain"
    assert frames == [{
        "t": "input", "agentId": "a", "expectedSessionId": "s", "clientMessageId": "original",
        "text": "hello", **extra,
        "operatorProof": "test-proof", "carrierToken": "nx_sys_test_lens",
    }]
    assert all(b"private draft" not in f.read_bytes() for f in tmp_path.rglob("*") if f.is_file())


@pytest.mark.asyncio
async def test_bus_metadata_reaches_both_dm_and_post_shapes_only_for_voice(monkeypatch):
    backend = _backend(monkeypatch)
    sent = []

    def record(request):
        assert request.url.path == "/api/v1/messages"
        sent.append(json.loads(request.content))
        return httpx.Response(201, json={"messageId": "m_1"})

    _mock_async_client(monkeypatch, record)
    for extra in [{"metadata": VOICE}, {}]:
        await backend.dm(NexusDmArgs(name="Clerk", message="hello", **extra), None)
        await backend.dm_agent(_args(message="hello", **extra), None)
        await backend.post(NexusPostArgs(thread="room", message="hello", **extra), None)
        await backend.post(NexusPostArgs(thread="room", message="hello", clientMessageId="c1",
            expectedGatewayUrl=_args().expected_gateway_url, expectedThreadId="t1", **extra), None)
    assert len(sent) == 8
    assert all("metadata" not in body for body in sent[4:])
    assert sent[:4] == [{**body, "metadata": VOICE} for body in sent[4:]]
    assert sent[3]["idempotencyKey"] == "lens-post:c1" and sent[3]["expectedThreadId"] == "t1"


@pytest.mark.parametrize("metadata", [
    [], {"origin": "other"}, {**VOICE, "audio": "bytes"},
    {"origin": "voice", "voiceContext": {"before": "x" * 1025, "cue": "sorry"}},
    {"origin": "voice", "voiceContext": {"after": 13, "cue": "sorry"}},
])
def test_voice_metadata_is_a_bounded_text_only_object(metadata):
    with pytest.raises(ValidationError):
        NexusDmArgs(name="Clerk", message="hello", metadata=metadata)
