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


class _AsyncSessionContext:
    def __init__(self, session):
        self.session = session

    async def __aenter__(self):
        return self.session

    async def __aexit__(self, exc_type, exc, tb):
        return False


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
async def test_direct_agent_stream_mode_uses_egregore_astream_driver():
    class FakeSession:
        def __init__(self):
            self.sent_modes: list[str] = []

        def send(self, *_, **kwargs):
            self.sent_modes.append(kwargs["mode"])

            async def events():
                yield ContentChunk("hel")
                yield ContentChunk("lo")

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
    tokens: list[str] = []

    result = await agent.send(
        "Hello",
        mode="stream",
        session_id="s1",
        turn_id="t1",
        on_token=tokens.append,
    )

    assert fake_session.sent_modes == ["astream"]
    assert tokens == ["hel", "lo"]
    assert result == "hello"


@pytest.mark.asyncio
async def test_direct_agent_stream_mode_uses_acall_when_tools_are_mounted():
    class FakeSession:
        def __init__(self):
            self.sent_modes: list[str] = []

        def send(self, *_, **kwargs):
            self.sent_modes.append(kwargs["mode"])

            async def events():
                yield ContentChunk("tool loop safe")

            return events()

    fake_session = FakeSession()

    class FakeEgregoreAgent:
        def session(self, **_kwargs):
            return _AsyncSessionContext(fake_session)

    agent = object.__new__(DirectEgregoreAgent)
    agent._agent = FakeEgregoreAgent()
    agent.runtime = {
        "provider": "opencodego:deepseek-v4-pro",
        "scaffolds": [SimpleNamespace(type="shell")],
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
    }

    result = await agent.send(
        "List files",
        mode="stream",
        session_id="s1",
        turn_id="t1",
    )

    assert fake_session.sent_modes == ["acall"]
    assert result == "tool loop safe"
