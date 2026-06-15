"""ComponentDTO resolution + the resolve_component injection (Phase 6b Stage 2)."""

from types import SimpleNamespace

from lens.runtime.egregore_adapter.component_dto import (
    LENS_COMPONENT_EVENT,
    component_event,
    component_resolver,
    resolve_component_dto,
)


def test_plain_text_resolves_to_none():
    # no context / no select / empty id → None (plain assistant text, nothing structured)
    assert resolve_component_dto(SimpleNamespace(context=None), "c1") is None
    assert resolve_component_dto(SimpleNamespace(), "c1") is None
    assert resolve_component_dto(SimpleNamespace(context=None), "") is None


def test_component_event_is_lens_component():
    ev = component_event({"type": "notification", "pact_id": "n1"})
    assert ev.name == LENS_COMPONENT_EVENT
    assert ev.value["type"] == "notification"


def test_resolver_serializes_a_selected_component(monkeypatch):
    node = SimpleNamespace(component=SimpleNamespace())
    agent = SimpleNamespace(context=SimpleNamespace(select=lambda _sel: [node]))
    monkeypatch.setattr(
        "pactree.components.serialization.component_to_dict",
        lambda _c: {"type": "system_control", "pact_id": "sc1"},
    )
    assert resolve_component_dto(agent, "sc1") == {"type": "system_control", "pact_id": "sc1"}
    ev = component_resolver(agent)("sc1")
    assert ev is not None and ev.name == LENS_COMPONENT_EVENT and ev.value["type"] == "system_control"


def test_resolver_returns_none_for_empty_select():
    agent = SimpleNamespace(context=SimpleNamespace(select=lambda _sel: []))
    assert component_resolver(agent)("x") is None
