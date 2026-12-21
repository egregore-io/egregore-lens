"""Comment metadata revision 1: closed, versioned, bounded; mentions identify exact
project-linked recipients and labels are display-only."""
from __future__ import annotations

import pytest

from lens.domains.comments import metadata as meta


def _mention(target: str = "planner", label: str = "Planner", **recipient: str) -> dict:
    base = {"project_id": "p1", "kind": "nexus-agent", "source": "http://127.0.0.1:8765", "target_id": target}
    base.update(recipient)
    return {"recipient": base, "label": label}


def test_omitted_and_empty_metadata_normalise_to_the_same_value():
    for raw in (None, {"v": 1}, {"v": 1, "mentions": []}):
        assert meta.validate_metadata_payload(raw) == {"mentions": [], "v": 1}
        assert meta.canonical_json(meta.validate_metadata_payload(raw)) == '{"mentions":[],"v":1}'
    assert meta.parse_stored(None) == {"mentions": [], "v": 1}


def test_mentions_keep_order_and_trim_labels():
    value = meta.validate_metadata_payload({"v": 1, "mentions": [_mention("builder", " Builder "), _mention("planner")]})
    assert [m["recipient"]["target_id"] for m in value["mentions"]] == ["builder", "planner"]
    assert value["mentions"][0]["label"] == "Builder"
    assert meta.parse_stored(meta.canonical_json(value)) == value


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        ([], "metadata must be an object"),
        ({}, "metadata needs v: 1"),
        ({"v": 2}, "metadata needs v: 1"),
        ({"v": True}, "metadata needs v: 1"),
        ({"v": 1, "send": True}, "unknown metadata fields: send"),
        ({"v": 1, "mentions": {}}, "mentions must be a list"),
        ({"v": 1, "mentions": [_mention()] * 1 + [{"label": "x"}]}, "mention needs recipient and label"),
        ({"v": 1, "mentions": [{**_mention(), "agentId": "a"}]}, "unknown mention fields: agentId"),
        ({"v": 1, "mentions": [{"recipient": {**_mention()["recipient"], "session": "s"}, "label": "P"}]},
         "unknown recipient fields: session"),
        ({"v": 1, "mentions": [_mention(label=" ")]}, "mention label cannot be empty"),
        ({"v": 1, "mentions": [_mention(label="l" * 121)]}, "mention label exceeds 120"),
        ({"v": 1, "mentions": [_mention(label="a\nb")]}, "mention label contains control characters"),
        ({"v": 1, "mentions": [_mention(), _mention(label="Planneralt")]}, "duplicate mention"),
        ({"v": 1, "mentions": [_mention("planner", "Same"), _mention("builder", "Same")]}, "ambiguous mention label"),
        ({"v": 1, "mentions": [_mention(kind="Nexus Agent")]}, "invalid recipient kind"),
        ({"v": 1, "mentions": [_mention(target_id="t" * 513)]}, "recipient target_id exceeds 512"),
        ({"v": 1, "mentions": [_mention(project_id="bad id")]}, "invalid project id"),
    ],
)
def test_invalid_metadata_is_refused(raw, message):
    with pytest.raises(RuntimeError, match=message):
        meta.validate_metadata_payload(raw)


def test_mentions_and_size_are_bounded(monkeypatch):
    with pytest.raises(RuntimeError, match="at most 32 mentions"):
        meta.validate_metadata_payload({"v": 1, "mentions": [_mention(f"t{i}", f"T{i}") for i in range(33)]})
    monkeypatch.setattr(meta, "METADATA_MAX_BYTES", 120)
    with pytest.raises(RuntimeError, match="metadata exceeds 120 bytes"):
        meta.validate_metadata_payload({"v": 1, "mentions": [_mention()]})
