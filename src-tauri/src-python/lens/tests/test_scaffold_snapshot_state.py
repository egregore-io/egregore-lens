from types import SimpleNamespace

from lens.agent_wrapper import LensAgent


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


def test_live_snapshot_exposes_runtime_system_scaffold_state():
    wrapper = LensAgent.__new__(LensAgent)
    wrapper._scaffolds = [
        _runtime_scaffold(
            "task_list",
            {
                "tasks": [
                    {
                        "id": "t1",
                        "content": "Inspect Pact state exposure",
                        "status": "in_progress",
                    }
                ]
            },
        )
    ]
    snapshot = {"scaffolds": []}

    wrapper._expose_runtime_scaffold_state(snapshot, include_file_tree=False)

    assert len(snapshot["scaffolds"]) == 1
    scaffold = snapshot["scaffolds"][0]
    assert scaffold["type"] == "task_list"
    assert scaffold["state"]["tasks"][0]["content"] == "Inspect Pact state exposure"
    assert scaffold["state"]["tasks"][0]["status"] == "in_progress"


def test_live_snapshot_dedupes_runtime_scaffold_already_projected():
    wrapper = LensAgent.__new__(LensAgent)
    wrapper._scaffolds = [
        _runtime_scaffold("task_list", {"tasks": [{"id": "t1"}]}),
    ]
    snapshot = {
        "scaffolds": [
            {
                "id": "task_list-id",
                "type": "task_list",
                "state": {"tasks": [{"id": "projected"}]},
            }
        ]
    }

    wrapper._expose_runtime_scaffold_state(snapshot, include_file_tree=False)

    assert len(snapshot["scaffolds"]) == 1
    assert snapshot["scaffolds"][0]["state"]["tasks"][0]["id"] == "projected"
