from types import SimpleNamespace

from lens import agent_wrapper
from lens.agent_wrapper import LensAgent


def test_snapshot_uses_pact_messages_when_python_facade_is_empty(monkeypatch):
    instance = object.__new__(LensAgent)
    instance._agent = SimpleNamespace(
        context=SimpleNamespace(_context=SimpleNamespace()),
    )
    instance._provider = "test:provider"

    pact_tree = {
        "id": "root",
        "nodeType": "root",
        "children": [
            {
                "id": "msg_1",
                "nodeType": "message_turn",
                "role": "assistant",
                "depth": 1,
                "content": "restored from pact",
            }
        ],
    }

    monkeypatch.setattr(agent_wrapper, "serialize_context", lambda ctx, include_file_tree=True: {})
    monkeypatch.setattr(agent_wrapper, "tool_calls_from_pact", lambda tree: [])
    monkeypatch.setattr(instance, "_expose_runtime_scaffold_state", lambda *args, **kwargs: None)
    monkeypatch.setattr(instance, "_usage_summary", lambda **kwargs: {})
    monkeypatch.setattr(instance, "_safe_context_pact", lambda ctx: pact_tree)
    monkeypatch.setattr(instance, "chat_messages", lambda: [])

    snap = instance.snapshot(fast_usage=True, include_file_tree=False)

    assert snap["messages"] == [
        {
            "id": "msg_1",
            "role": "assistant",
            "content": "restored from pact",
            "timestamp": snap["messages"][0]["timestamp"],
            "metadata": {},
        }
    ]

