"""Tests for impact:* ticket label validation, CLI, and MCP label_item."""
from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path
import sys
from typing import Any

import pytest

from lens import cli
from lens.domains.projects.action_item_labels import (
    IMPACT_LABELS,
    apply_label_change,
    normalize_label,
    validate_labels_for_write,
)
from lens.domains.projects.action_items import (
    action_item_create_impl,
    action_item_label_impl,
    action_item_update_impl,
    action_items_list_impl,
)
from lens.domains.projects.refs import ref_lookup_impl
from lens.plugin.tool_permissions import PluginToolCaller
from lens.plugin.tools import ToolInvalidInputError
from lens.schemas.projects import (
    ActionItemCreateArgs,
    ActionItemLabelArgs,
    ActionItemUpdateArgs,
    RefLookupArgs,
)


def _run(coro):
    return asyncio.run(coro)


class _FakeHandle:
    pass


def _setup_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    return db_path


def _create_ticket(item_id: str, title: str, labels: list[str] | None = None):
    now = 1_700_000_000_000
    return _run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item={
                    "id": item_id,
                    "title": title,
                    "description": "Details for " + title,
                    "status": "todo",
                    "priority": "high",
                    "labels": labels or [],
                    "createdAt": now,
                    "updatedAt": now,
                    "egregoreProjectId": "",
                    "project": "",
                }
            ),
            _FakeHandle(),
        )
    )


def test_impact_label_validation_rules():
    for lbl in IMPACT_LABELS:
        assert normalize_label(lbl) == lbl
        assert normalize_label(f"  {lbl.upper()}  ") == lbl

    assert normalize_label("demo") == "demo"
    for bad in ("impact:", "impact:unknown", "impact:feature", "", "   ", "bad\nlabel"):
        with pytest.raises(ValueError):
            normalize_label(bad)

    assert validate_labels_for_write(["demo", "impact:bug", "demo"]) == ["demo", "impact:bug"]
    with pytest.raises(ValueError, match="at most one impact"):
        validate_labels_for_write(["impact:bug", "impact:polish"])

    # Replacing an existing impact:* label preserves other labels.
    next_labels, changed = apply_label_change(["demo", "impact:bug"], action="add", label="impact:stability")
    assert changed is True
    assert next_labels == ["demo", "impact:stability"]

    # Adding the exact same impact label is an idempotent no-op.
    same_labels, changed_same = apply_label_change(["demo", "impact:stability"], action="add", label="impact:stability")
    assert changed_same is False
    assert same_labels == ["demo", "impact:stability"]

    # Removing an impact label leaves non-impact labels intact.
    removed, changed_rm = apply_label_change(["demo", "impact:stability"], action="remove", label="impact:stability")
    assert changed_rm is True
    assert removed == ["demo"]


def test_backend_label_add_replace_remove_and_create_validation(tmp_path, monkeypatch):
    _setup_db(tmp_path, monkeypatch)

    # Create rejects unknown or duplicate impact:* labels.
    with pytest.raises(ValueError, match="invalid impact label"):
        _create_ticket("bad-1", "Bad impact label ticket", labels=["impact:nope"])
    with pytest.raises(ValueError, match="at most one impact"):
        _create_ticket("bad-2", "Two impact labels ticket", labels=["impact:bug", "impact:polish"])

    # Valid create with one impact:* + normal label.
    created = _create_ticket("good-1", "Valid impact ticket", labels=["demo", "impact:BUG"])
    assert created.labels == ["demo", "impact:bug"]

    # Update rejects unknown or multiple impact:* labels.
    with pytest.raises(ValueError, match="invalid impact label"):
        _run(
            action_item_update_impl(
                ActionItemUpdateArgs(id=created.id, patch={"labels": ["impact:bogus"]}),
                _FakeHandle(),
            )
        )
    with pytest.raises(ValueError, match="at most one impact"):
        _run(
            action_item_update_impl(
                ActionItemUpdateArgs(id=created.id, patch={"labels": ["impact:bug", "impact:overhaul"]}),
                _FakeHandle(),
            )
        )

    # Adding a new impact label atomically replaces the old one.
    replaced = _run(
        action_item_label_impl(
            ActionItemLabelArgs(
                id=created.id,
                action="add",
                label="impact:architecture",
                update_author="validator",
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )
    assert replaced.labels == ["demo", "impact:architecture"]

    # Idempotent add does not bump updatedAt.
    same = _run(
        action_item_label_impl(
            ActionItemLabelArgs(
                id=created.id,
                action="add",
                label="impact:architecture",
                update_author="validator",
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )
    assert same.updatedAt == replaced.updatedAt
    assert same.labels == ["demo", "impact:architecture"]

    # Add non-impact label and remove impact label.
    with_extra = _run(
        action_item_label_impl(
            ActionItemLabelArgs(id=created.id, action="add", label="release-blocker"),
            _FakeHandle(),
        )
    )
    assert with_extra.labels == ["demo", "impact:architecture", "release-blocker"]

    removed = _run(
        action_item_label_impl(
            ActionItemLabelArgs(id=created.id, action="remove", label="impact:architecture"),
            _FakeHandle(),
        )
    )
    assert removed.labels == ["demo", "release-blocker"]

    # Invalid impact label rejected on label add/remove.
    with pytest.raises(ValueError, match="invalid impact label"):
        _run(
            action_item_label_impl(
                ActionItemLabelArgs(id=created.id, action="add", label="impact:invalid"),
                _FakeHandle(),
            )
        )


def test_cli_and_mcp_label_commands(tmp_path, monkeypatch, capsys):
    _setup_db(tmp_path, monkeypatch)
    item = _create_ticket("cli-1", "Ticket for CLI and MCP label tests", labels=["ui"])

    class _LocalClient:
        async def invoke(self, method: str, args: dict[str, Any]):
            if method == "projects.ref_lookup":
                res = await ref_lookup_impl(RefLookupArgs(ref=args["ref"]), _FakeHandle())
                return res.model_dump(mode="json")
            if method == "projects.action_item_label":
                res = await action_item_label_impl(ActionItemLabelArgs(**args), _FakeHandle())
                return res.model_dump(mode="json")
            if method == "projects.action_items_list":
                res = await action_items_list_impl(_FakeHandle())
                return res.model_dump(mode="json")
            raise AssertionError(f"unexpected invoke: {method}")

    client = _LocalClient()

    # CLI add impact:bug
    add_args = cli.parser().parse_args(["projects", "ticket", "label", "add", item.ref, "impact:bug", "--who", "validator"])
    _run(cli.execute(add_args, client, io.StringIO()))
    added = json.loads(capsys.readouterr().out)
    assert added["labels"] == ["ui", "impact:bug"]

    # CLI replace with impact:polish
    rep_args = cli.parser().parse_args(["projects", "ticket", "label", "add", item.ref, "impact:polish", "--who", "validator"])
    _run(cli.execute(rep_args, client, io.StringIO()))
    replaced = json.loads(capsys.readouterr().out)
    assert replaced["labels"] == ["ui", "impact:polish"]

    # CLI reject invalid impact:*
    bad_args = cli.parser().parse_args(["projects", "ticket", "label", "add", item.ref, "impact:nope", "--who", "validator"])
    with pytest.raises(cli.CliError, match="invalid impact label"):
        _run(cli.execute(bad_args, client, io.StringIO()))

    # CLI remove impact:polish
    rm_args = cli.parser().parse_args(["projects", "ticket", "label", "remove", item.ref, "impact:polish", "--who", "validator"])
    _run(cli.execute(rm_args, client, io.StringIO()))
    removed = json.loads(capsys.readouterr().out)
    assert removed["labels"] == ["ui"]

    # MCP action_board.label_item + manifest check.
    plugin_root = Path(__file__).resolve().parents[6] / "plugins/lens.action-board"
    manifest = json.loads((plugin_root / "lens-plugin.json").read_text(encoding="utf-8"))
    tool_ids = {t["id"] for t in manifest["contributes"]["agentTools"]}
    assert "label_item" in tool_ids

    if str(plugin_root) not in sys.path:
        sys.path.insert(0, str(plugin_root))
    from lens_action_board import backend as ab_backend

    caller = PluginToolCaller(agent_id="a_validator", name="validator")
    res_add = _run(
        ab_backend._label_item(
            {"itemId": item.ref, "action": "add", "label": "impact:major-feature"},
            caller,
            _FakeHandle(),
        )
    )
    assert res_add["item"]["labels"] == ["ui", "impact:major-feature"]
    assert res_add["label"] == "impact:major-feature"

    res_rep = _run(
        ab_backend._label_item(
            {"itemId": item.ref, "action": "add", "label": "impact:overhaul"},
            caller,
            _FakeHandle(),
        )
    )
    assert res_rep["item"]["labels"] == ["ui", "impact:overhaul"]

    res_rm = _run(
        ab_backend._label_item(
            {"itemId": item.ref, "action": "remove", "label": "impact:overhaul"},
            caller,
            _FakeHandle(),
        )
    )
    assert res_rm["item"]["labels"] == ["ui"]

    with pytest.raises(ToolInvalidInputError, match="invalid impact label"):
        _run(
            ab_backend._label_item(
                {"itemId": item.ref, "action": "add", "label": "impact:bogus"},
                caller,
                _FakeHandle(),
            )
        )
