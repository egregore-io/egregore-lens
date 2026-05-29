from types import SimpleNamespace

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

