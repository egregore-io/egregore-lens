from __future__ import annotations

import ast
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens_nexus_plugin.harnesses.base import (
    ModelSelection,
    ModelSupport,
    SessionModelError,
)
from lens_nexus_plugin.harnesses.registry import adapter_for_harness


BUILT_INS = ("claude", "codex", "hermes", "opencode")


class _Session:
    def __init__(
        self,
        *,
        values: list[str] | None,
        invocation: str = "configured-turn",
    ) -> None:
        self.target = SimpleNamespace(
            gateway="http://127.0.0.1:4551",
            agent_id="a_exact",
            session_id="s_exact",
        )
        self.values = values
        self.invocation = invocation
        self.invocations: list[tuple[str, dict[str, str], str | None]] = []

    async def commands(self):
        descriptor = SimpleNamespace(
            name="model",
            invocation=self.invocation,
            args=[
                SimpleNamespace(
                    name="model",
                    type="string",
                    required=True,
                    enum=self.values,
                )
            ],
        )
        return SimpleNamespace(
            catalog_version="target-revision-7",
            commands=[descriptor],
        )

    async def invoke(
        self,
        command: str,
        args: dict[str, str],
        *,
        client_command_id: str | None = None,
    ):
        self.invocations.append((command, args, client_command_id))


@pytest.mark.parametrize("harness", BUILT_INS)
@pytest.mark.asyncio
async def test_builtin_adapter_uses_only_the_bound_session_catalog(harness: str):
    session = _Session(values=["target-model-a", "target-model-b"])

    catalog = await adapter_for_harness(harness).catalog(session)

    assert catalog.support is ModelSupport.SELECTABLE
    assert catalog.revision == "target-revision-7"
    assert [model.id for model in catalog.models] == [
        "target-model-a",
        "target-model-b",
    ]
    assert all(model.provider == harness for model in catalog.models)


@pytest.mark.parametrize("harness", BUILT_INS)
@pytest.mark.asyncio
async def test_builtin_adapter_applies_through_the_exact_bound_session(harness: str):
    session = _Session(values=["target-model-a", "target-model-b"])
    selection = ModelSelection(provider=harness, model_id="target-model-b")

    acknowledgement = await adapter_for_harness(harness).apply(
        session,
        selection,
        client_command_id="model_apply_exact",
    )

    assert session.invocations == [
        ("model", {"model": "target-model-b"}, "model_apply_exact")
    ]
    assert acknowledgement.selection == selection
    assert acknowledgement.session_id == "s_exact"


@pytest.mark.parametrize("harness", BUILT_INS)
@pytest.mark.asyncio
async def test_missing_target_values_is_truthfully_unsupported(harness: str):
    session = _Session(values=None)

    catalog = await adapter_for_harness(harness).catalog(session)

    assert catalog.support is ModelSupport.UNSUPPORTED
    assert catalog.models == ()


@pytest.mark.asyncio
async def test_current_slash_passthrough_command_is_not_model_authority():
    session = _Session(
        values=["target-model-a"],
        invocation="structured",
    )

    catalog = await adapter_for_harness("claude").catalog(session)

    assert catalog.support is ModelSupport.UNSUPPORTED
    assert session.invocations == []


@pytest.mark.asyncio
async def test_unknown_selection_fails_before_session_mutation():
    session = _Session(values=["target-model-a"])

    with pytest.raises(SessionModelError, match="not in the live catalog"):
        await adapter_for_harness("codex").apply(
            session,
            ModelSelection(provider="codex", model_id="not-advertised"),
            client_command_id="model_apply_invalid",
        )

    assert session.invocations == []


@pytest.mark.asyncio
async def test_unknown_harness_is_truthfully_unsupported():
    catalog = await adapter_for_harness("future-harness").catalog(
        _Session(values=["target-model-a"])
    )

    assert catalog.support is ModelSupport.UNSUPPORTED
    assert catalog.models == ()


def test_production_adapters_define_no_static_model_catalogs():
    root = Path(__file__).parents[1] / "lens_nexus_plugin" / "harnesses"
    for path in root.glob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in tree.body:
            if not isinstance(node, (ast.Assign, ast.AnnAssign)):
                continue
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            names = [target.id for target in targets if isinstance(target, ast.Name)]
            if not any("MODEL" in name.upper() for name in names):
                continue
            value = node.value
            assert not isinstance(value, (ast.List, ast.Tuple, ast.Set, ast.Dict)), (
                f"{path.name} defines a static model catalog in production"
            )
