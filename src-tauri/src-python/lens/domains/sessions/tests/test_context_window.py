"""context_window stamping — the brief's context-strip denominator (Track B).

Honesty rule: the key is written ONLY when the models.dev catalog reports a
real limit for the session's model; unknown models leave meta untouched.
"""

import lens.provider_catalog as provider_catalog
from lens.provider_catalog import (
    apply_context_window,
    context_window_for_provider,
)


class _Offering:
    def __init__(self, provider_id, limit_context):
        self.provider_id = provider_id
        self.limit_context = limit_context


class _Model:
    def __init__(self, offerings):
        self.offerings = offerings


def _patch_catalog(monkeypatch, mapping):
    def fake_get_model(model_id):
        return mapping.get(model_id)

    monkeypatch.setattr(provider_catalog.catalog, "get_model", fake_get_model)


def test_window_resolves_from_model_segment_of_provider(monkeypatch):
    _patch_catalog(
        monkeypatch, {"deepseek-v4-flash": _Model([_Offering("deepseek", 128000)])}
    )
    assert context_window_for_provider("opencode-go:deepseek-v4-flash") == 128000


def test_window_prefers_offering_matching_runtime_prefix(monkeypatch):
    _patch_catalog(
        monkeypatch,
        {
            "m": _Model(
                [_Offering("other", 100), _Offering("anthropic", 200000)]
            )
        },
    )
    assert context_window_for_provider("anthropic:m") == 200000


def test_unknown_model_reports_none(monkeypatch):
    _patch_catalog(monkeypatch, {})
    assert context_window_for_provider("opencode-go:mystery-model") is None
    assert context_window_for_provider(None) is None
    assert context_window_for_provider("") is None


def test_apply_context_window_stamps_only_real_values(monkeypatch):
    _patch_catalog(monkeypatch, {"known": _Model([_Offering("p", 64000)])})
    meta = {"provider": "p:known"}
    apply_context_window(meta)
    assert meta["context_window"] == 64000

    unknown = {"provider": "p:unknown"}
    apply_context_window(unknown)
    assert "context_window" not in unknown

    empty: dict = {}
    apply_context_window(empty)
    assert "context_window" not in empty
