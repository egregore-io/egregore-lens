from __future__ import annotations

from lens.provider_catalog import build_catalog


def _find_model(provider: str, model_id: str) -> dict:
    for group in build_catalog():
        if group.get("provider") != provider:
            continue
        for model in group.get("models", []):
            if model.get("model") == model_id or model.get("id") == f"{provider}:{model_id}":
                return model
    raise AssertionError(f"{provider}:{model_id} not found in provider catalog")


def test_opencode_haiku_45_is_image_attachment_capable_from_models_dev_catalog():
    model = _find_model("opencode", "claude-haiku-4-5")

    assert model["id"] == "opencode:claude-haiku-4-5"
    assert model["model"] == "claude-haiku-4-5"
    assert model["attachment"] is True
