import asyncio
import sys
import types
from types import SimpleNamespace

import pytest

from lens.direct_agent import DirectEgregoreAgent


class _State:
    def __init__(self, payload):
        self._payload = payload

    def model_dump(self, *_, **__):
        return self._payload


def _runtime_scaffold(scaffold_type: str, payload: dict):
    return SimpleNamespace(
        id=f"{scaffold_type}-id",
        type=scaffold_type,
        metadata=SimpleNamespace(aux={"scaffold": "true"}),
        state=_State(payload),
        content="",
    )


def _init_content_chunk(self, text: str):
    self.text = text
    self.metadata = {}


ContentChunk = type(
    "ContentChunk",
    (),
    {
        "__module__": "egregore.core.agent.events.stream",
        "__init__": _init_content_chunk,
    },
)


class _InstructionScaffold:
    """Test scaffold shown to the agent."""

    type = "shell"

    def execute(self, command: str):
        return None


_InstructionScaffold.execute._is_scaffold_operation = True
_InstructionScaffold.execute._scaffold_operation_metadata = SimpleNamespace(
    name="execute",
    description="Run a shell command.",
    parameters={"command": {}},
)



def _delta_chunk(delta="", channel="text", component_id="c1", done=False):
    """A delta.StreamChunk view stand-in (live chunks ride session.send inline)."""
    chunk_type = type(
        "StreamChunk",
        (),
        {"__module__": "egregore.providers.core.delta", "__init__": lambda self: None},
    )
    chunk = chunk_type()
    chunk.delta = delta
    chunk.channel = channel
    chunk.component_id = component_id
    chunk.done = done
    return chunk


class _AsyncSessionContext:
    def __init__(self, session):
        self.session = session

    async def __aenter__(self):
        return self.session

    async def __aexit__(self, exc_type, exc, tb):
        return False


def test_direct_agent_mounts_builtin_context_pager(monkeypatch):
    captured_kwargs: dict[str, object] = {}

    class FakeEgregoreAgent:
        def __init__(self, **kwargs):
            captured_kwargs.update(kwargs)
            self.agent_id = "agent-1"

    class FakeContextPager:
        pass

    pager_module = types.ModuleType("egregore.core.auxiliaries.pager")
    pager_module.ContextPager = FakeContextPager
    monkeypatch.setitem(sys.modules, "egregore.core.auxiliaries.pager", pager_module)
    monkeypatch.setattr("lens.direct_agent.Agent", FakeEgregoreAgent)

    DirectEgregoreAgent(
        provider="opencodego:deepseek-v4-pro",
        auxiliaries={"pager": "pager"},
    )

    auxiliaries = captured_kwargs.get("auxiliaries")
    assert isinstance(auxiliaries, list)
    assert len(auxiliaries) == 1
    assert isinstance(auxiliaries[0], FakeContextPager)


def test_direct_agent_composes_scaffold_runtime_instructions_for_egregore(monkeypatch):
    captured_kwargs: dict[str, object] = {}

    class FakeEgregoreAgent:
        def __init__(self, **kwargs):
            captured_kwargs.update(kwargs)
            self.agent_id = "agent-1"

    monkeypatch.setattr("lens.direct_agent.Agent", FakeEgregoreAgent)

    agent = DirectEgregoreAgent(
        provider="opencodego:deepseek-v4-pro",
        scaffolds=[_InstructionScaffold()],
        instructions="Use the runtime profile.",
    )

    instructions = captured_kwargs["instructions"]
    assert isinstance(instructions, str)
    assert instructions.startswith("Use the runtime profile.")
    assert "## How scaffolds work in this runtime" in instructions
    assert "### `shell`" in instructions
    assert "`shell_execute(command)` - Run a shell command." in instructions
    assert agent.runtime["instructions"] == "Use the runtime profile."


def test_direct_agent_mirrors_lens_profile_into_agent_state():
    agent = object.__new__(DirectEgregoreAgent)
    agent._agent = SimpleNamespace(state=SimpleNamespace(store={}))
    agent.runtime = {"provider": "anthropic:claude", "scaffolds": []}

    agent.set_lens_profile_state(
        "ds-pro",
        {
            "name": "DS Pro",
            "provider": "anthropic:claude",
            "scaffold_profile_id": "workspace",
            "scaffolds": ["shell", "file_manager"],
            "auxiliaries": {"overseer": "reviewer"},
        },
    )

    assert agent._agent.state.store == {
        "lens_profile_id": "ds-pro",
        "lens_profile_name": "DS Pro",
        "lens_provider": "anthropic:claude",
        "lens_scaffold_profile_id": "workspace",
        "lens_scaffolds": ["shell", "file_manager"],
        "lens_auxiliaries": {"overseer": "reviewer"},
    }


def test_direct_agent_live_snapshot_exposes_runtime_scaffold_state():
    agent = object.__new__(DirectEgregoreAgent)
    agent.runtime = {
        "scaffolds": [
            _runtime_scaffold(
                "task_list",
                {
                    "tasks": [
                        {
                            "id": "t1",
                            "content": "Expose DirectAgent state",
                            "status": "in_progress",
                        }
                    ]
                },
            )
        ]
    }
    snapshot = {"scaffolds": []}

    agent._expose_runtime_scaffold_state(snapshot, include_file_tree=False)

    assert len(snapshot["scaffolds"]) == 1
    scaffold = snapshot["scaffolds"][0]
    assert scaffold["type"] == "task_list"
    assert scaffold["state"]["tasks"][0]["content"] == "Expose DirectAgent state"
    assert scaffold["state"]["tasks"][0]["status"] == "in_progress"


@pytest.mark.asyncio
async def test_direct_agent_invokes_live_scaffold_operation():
    class _Result:
        def model_dump(self, *_, **__):
            return {"success": True, "message": "read ok"}

    class _Scaffold:
        type = "file_manager"

        def read(self, path: str):
            self.path = path
            return _Result()

    scaffold = _Scaffold()
    agent = object.__new__(DirectEgregoreAgent)
    agent.runtime = {"scaffolds": [scaffold]}

    result = await agent.invoke_scaffold(
        "file_manager",
        "read",
        {"path": "/tmp/example.txt"},
    )

    assert scaffold.path == "/tmp/example.txt"
    assert result == {"ok": True, "result": {"success": True, "message": "read ok"}}


def test_direct_agent_context_explorer_snapshot_uses_live_runtime_state(monkeypatch):
    agent = object.__new__(DirectEgregoreAgent)
    agent._agent = SimpleNamespace(context=SimpleNamespace(_context=object()))

    monkeypatch.setattr(
        agent,
        "snapshot",
        lambda include_context_debug=False: {"messages": [{"id": "turn-live"}]},
    )
    monkeypatch.setattr(
        agent,
        "_context_debug_snapshot",
        lambda _ctx: {"pact": {"nodeType": "root"}},
    )
    monkeypatch.setattr(
        agent,
        "message_turn_first_seen_index",
        lambda: {"turn-live": {"message_turn_id": "turn-live"}},
    )

    snapshot = agent.context_explorer_snapshot("current")

    assert snapshot["messages"] == [{"id": "turn-live"}]
    assert snapshot["context_debug"] == {"pact": {"nodeType": "root"}}
    assert snapshot["message_turn_first_seen"] == {
        "turn-live": {"message_turn_id": "turn-live"},
    }


def test_direct_agent_context_explorer_snapshot_resolves_historical_snapshot(monkeypatch):
    pact_tree = {
        "nodeType": "root",
        "children": [
            {
                "nodeType": "message_turn",
                "id": "turn-old",
                "role": "assistant",
                "depth": 1,
                "created_at_ns": 1_000_000,
                "children": [
                    {
                        "nodeType": "text_content",
                        "id": "text-old",
                        "content": "Historical answer.",
                    }
                ],
            }
        ],
    }
    history_snapshot = SimpleNamespace(
        id="snapshot-1",
        message_cycle=3,
        provider_name="opencodego:deepseek-v4-pro",
        pact_tree=pact_tree,
        trigger="final",
        turn_id="turn-old",
        timestamp=None,
    )
    agent = object.__new__(DirectEgregoreAgent)
    agent._agent = SimpleNamespace(
        history=SimpleNamespace(
            snapshots=[history_snapshot],
            flush=lambda timeout=0: None,
        ),
    )
    agent.runtime = {
        "provider": "opencodego:deepseek-v4-pro",
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
        "outbound_ai_request_count": 0,
        "outbound_ai_request_counts_by_turn": {},
        "outbound_ai_request_log": [],
    }
    monkeypatch.setattr(agent, "_usage_summary", lambda: {"total": 0})

    snapshot = agent.context_explorer_snapshot("latest")

    assert snapshot["episode"] == 3
    assert snapshot["context_debug"]["snapshot"]["id"] == "snapshot-1"
    assert snapshot["message_turn_first_seen"]["turn-old"]["first_seen_cycle"] == 3
    assert snapshot["messages"][0]["content"] == "Historical answer."


@pytest.mark.asyncio
async def test_direct_agent_stream_mode_uses_raw_stream_transport():
    # ONE consumption surface: session.send yields typed facts plus live
    # delta.StreamChunk views inline in astream mode.
    class FakeSession:
        def __init__(self):
            self.sent_modes = []

        def send(self, *_, **kwargs):
            self.sent_modes.append(kwargs["mode"])

            async def events():
                yield _delta_chunk("thinking", channel="reasoning", component_id="c-reason")
                yield _delta_chunk("hel", channel="text", component_id="c-text")
                yield _delta_chunk("lo", channel="text", component_id="c-text")
                yield _delta_chunk(channel="done", done=True)

            return events()

    fake_session = FakeSession()

    class FakeEgregoreAgent:
        def session(self, **_kwargs):
            return _AsyncSessionContext(fake_session)

    agent = object.__new__(DirectEgregoreAgent)
    agent._agent = FakeEgregoreAgent()
    agent.runtime = {
        "provider": "opencodego:deepseek-v4-pro",
        "scaffolds": [],
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
    }
    chunks: list[dict] = []

    result = await agent.send(
        "Hello",
        mode="stream",
        session_id="s1",
        turn_id="t1",
        on_chunk=chunks.append,
    )

    assert fake_session.sent_modes == ["astream"]
    # Chunks forward VERBATIM: channel names are egregore's ("text", not
    # "content"), and component_id IS the committed tree node id.
    painted = [c for c in chunks if c["delta"]]
    assert [c["delta"] for c in painted] == ["thinking", "hel", "lo"]
    assert [c["channel"] for c in painted] == ["reasoning", "text", "text"]
    assert painted[1]["component_id"] == "c-text"
    done_markers = [c for c in chunks if c["done"]]
    assert len(done_markers) == 1
    assert result == "hello"


@pytest.mark.asyncio
async def test_direct_agent_stream_idle_timeout_returns_partial_visible_output(monkeypatch):
    class HangingStream:
        def __init__(self):
            self.index = 0
            self.closed = False

        def __aiter__(self):
            return self

        async def __anext__(self):
            if self.index == 0:
                self.index += 1
                return _delta_chunk("partial", channel="text")
            await asyncio.sleep(10)
            raise StopAsyncIteration

        async def aclose(self):
            self.closed = True

    hanging_stream = HangingStream()

    class FakeSession:
        def send(self, *_, **__):
            return hanging_stream

    class FakeEgregoreAgent:
        def session(self, **_kwargs):
            return _AsyncSessionContext(FakeSession())

    agent = object.__new__(DirectEgregoreAgent)
    agent._agent = FakeEgregoreAgent()
    agent.runtime = {
        "provider": "opencodego:deepseek-v4-pro",
        "scaffolds": [],
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
    }
    monkeypatch.setenv("LENS_STREAM_IDLE_TIMEOUT_SECONDS", "0.01")

    result = await agent.send(
        "Hello",
        mode="stream",
        session_id="s1",
        turn_id="t1",
    )

    assert result == "partial"
    assert hanging_stream.closed is True


@pytest.mark.asyncio
async def test_direct_agent_stream_turn_timeout_returns_partial_visible_output(monkeypatch):
    class BusyStream:
        def __init__(self):
            self.closed = False

        def __aiter__(self):
            return self

        async def __anext__(self):
            await asyncio.sleep(0.002)
            return _delta_chunk("x", channel="text")

        async def aclose(self):
            self.closed = True

    busy_stream = BusyStream()

    class FakeSession:
        def send(self, *_, **__):
            return busy_stream

    class FakeEgregoreAgent:
        def session(self, **_kwargs):
            return _AsyncSessionContext(FakeSession())

    agent = object.__new__(DirectEgregoreAgent)
    agent._agent = FakeEgregoreAgent()
    agent.runtime = {
        "provider": "opencodego:deepseek-v4-pro",
        "scaffolds": [],
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
    }
    monkeypatch.setenv("LENS_STREAM_IDLE_TIMEOUT_SECONDS", "10")
    monkeypatch.setenv("LENS_STREAM_TURN_TIMEOUT_SECONDS", "0.01")

    result = await agent.send(
        "Hello",
        mode="stream",
        session_id="s1",
        turn_id="t1",
    )

    assert result
    assert set(result) == {"x"}
    assert busy_stream.closed is True


@pytest.mark.asyncio
async def test_direct_agent_stream_idle_timeout_raises_before_visible_output(monkeypatch):
    class HangingStream:
        def __aiter__(self):
            return self

        async def __anext__(self):
            await asyncio.sleep(10)
            raise StopAsyncIteration

        async def aclose(self):
            return None

    class FakeSession:
        def send(self, *_, **__):
            return HangingStream()

    class FakeEgregoreAgent:
        def session(self, **_kwargs):
            return _AsyncSessionContext(FakeSession())

    agent = object.__new__(DirectEgregoreAgent)
    agent._agent = FakeEgregoreAgent()
    agent.runtime = {
        "provider": "opencodego:deepseek-v4-pro",
        "scaffolds": [],
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
    }
    monkeypatch.setenv("LENS_STREAM_IDLE_TIMEOUT_SECONDS", "0.01")
    monkeypatch.setattr("lens.direct_agent.LENS_SEND_RETRY_BASE_DELAY_SECONDS", 0.01)

    with pytest.raises(TimeoutError, match="provider stream idle"):
        await agent.send(
            "Hello",
            mode="stream",
            session_id="s1",
            turn_id="t1",
        )
