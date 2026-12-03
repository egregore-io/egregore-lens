"""T-881: Hub wire-name rules surfaced at the manifest boundary, and Nexus-exact tilde expansion."""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from lens.plugin.loader import load_bundled_plugins
from lens.plugin.mcp_hub_provider import (
    build_provider_tool_specs,
    expand_nexus_tilde,
    resolve_hub_state_dir,
)
from lens.plugin.tool_permissions import PluginToolPermissionStore
from lens.plugin.tools import HUB_MAX_WIRE_NAME_LEN, PluginToolRegistry, hub_wire_name_issue


@pytest.mark.parametrize(
    ("provider", "tool", "fragment"),
    [
        ("action_board", "list_items", None),
        ("action_board", "a__b", 'separator "__"'),
        ("action_board", "bad.name", "[a-zA-Z0-9_-]"),
        ("action_board", "", "1..64"),
        ("action_board", "x" * 65, "1..64"),
        ("Action", "ok", "[a-z][a-z0-9_]*"),
        ("9lives", "ok", "[a-z][a-z0-9_]*"),
        ("p" * 33, "ok", "1..32"),
        ("p" * 32, "t" * 31, "65 characters"),
    ],
)
def test_hub_wire_name_issue_mirrors_the_hub(provider: str, tool: str, fragment: str | None) -> None:
    issue = hub_wire_name_issue(provider, tool)
    if fragment is None:
        assert issue is None
    else:
        assert issue is not None and fragment in issue
    # Exactly the 64-character limit is allowed.
    assert hub_wire_name_issue("p" * 32, "t" * 30) is None
    assert HUB_MAX_WIRE_NAME_LEN == 64


def _plugin(tmp_path: Path, tool_ids: list[str], segment: str = "wiretest") -> str:
    """Write a temp plugin lens.<segment>; returns its tool namespace (segment, '-' -> '_')."""
    namespace = segment.replace("-", "_")
    package = "pkg_" + namespace.strip("_").replace("__", "_")
    plugin_dir = tmp_path / f"lens.{segment}"
    pkg = plugin_dir / package
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("")
    (pkg / "backend.py").write_text(
        "def ok(args, caller, app):\n    return {'ok': True}\n"
        "def register(host):\n"
        + "".join(f"    host.tool({tool!r}, ok)\n" for tool in tool_ids)
    )
    (plugin_dir / "lens-plugin.json").write_text(json.dumps({
        "id": f"lens.{segment}",
        "name": "Wire Test",
        "version": "0.1.0",
        "capabilities": ["mcp:tools"],
        "backend": {"kind": "python", "module": f"{package}.backend"},
        "contributes": {"agentTools": [
            {
                "id": tool,
                "title": tool[:40],
                "description": "Read tool.",
                "command": f"{namespace}.{tool}",
                "effect": "read",
                "resourceScope": f"mcp:{namespace}/read",
                "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
            }
            for tool in tool_ids
        ]},
    }))
    return namespace


def test_manifest_boundary_marks_only_the_incompatible_tool(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    long_id = "a" * 60  # wiretest__ + 60 = 70 > 64: fine locally, refused by the Hub
    _plugin(tmp_path, ["fine", long_id])
    reg = PluginToolRegistry(permission_store=PluginToolPermissionStore(tmp_path / "perm.sqlite3"))
    with caplog.at_level("WARNING"):
        loaded = load_bundled_plugins(tmp_path, tool_registry=reg)
    assert loaded.get("lens.wiretest") and loaded.get("lens.wiretest").ok
    # Both tools are registered and usable locally; only the long one is not Hub-publishable.
    issues = reg.hub_compatibility_issues()
    assert [(row["toolId"], "70 characters" in row["issue"]) for row in issues] == [(long_id, True)]
    assert any("cannot be published to the Nexus MCP Hub" in record.getMessage() and long_id in record.getMessage()
               for record in caplog.records)
    descriptors = {row["toolId"]: row for row in reg.list_tools()} if callable(getattr(reg, "list_tools", None)) else {}
    if descriptors:
        assert descriptors["fine"]["hubPublishable"] is True
        assert descriptors[long_id]["hubPublishable"] is False
    # The Hub catalog keeps the valid tool and skips only the incompatible one.
    snapshot = reg.provider_catalogs()["wiretest"]
    assert [spec["id"] for spec in build_provider_tool_specs(snapshot)] == ["fine"]


@pytest.mark.skipif(os.name != "posix", reason="Nexus home parity is claimed for POSIX hosts only")
def test_expand_nexus_tilde_matches_nexus(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    assert expand_nexus_tilde("~") == str(tmp_path / "home")
    assert expand_nexus_tilde("~/.nexus-custom") == str(tmp_path / "home" / ".nexus-custom")
    # Nexus does not expand ~user or anything not at the start.
    assert expand_nexus_tilde("~root/x") == "~root/x"
    assert expand_nexus_tilde("/srv/~/x") == "/srv/~/x"
    assert expand_nexus_tilde("relative") == "relative"
    # An empty HOME falls back to the account's home directory, as Nexus's home_dir() does.
    monkeypatch.setenv("HOME", "")
    expanded = expand_nexus_tilde("~/x")
    assert not expanded.startswith("~") and expanded.endswith("/x")
    import pwd
    assert expanded == os.path.join(pwd.getpwuid(os.getuid()).pw_dir, "x")


def test_hub_state_dir_precedence_and_expansion(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.delenv("LENS_MCP_HUB_STATE_DIR", raising=False)
    monkeypatch.setenv("NEXUS_HOME", "~/.nexus-custom")
    assert resolve_hub_state_dir() == tmp_path / "home" / ".nexus-custom" / "mcp-hub"
    monkeypatch.setenv("NEXUS_HOME", "~root/nexus")
    assert resolve_hub_state_dir() == Path("~root/nexus") / "mcp-hub"
    monkeypatch.setenv("LENS_MCP_HUB_STATE_DIR", "~/hub-override")
    assert resolve_hub_state_dir() == tmp_path / "home" / "hub-override"
    assert resolve_hub_state_dir(Path("~/explicit")) == tmp_path / "home" / "explicit"
    monkeypatch.delenv("LENS_MCP_HUB_STATE_DIR", raising=False)
    monkeypatch.delenv("NEXUS_HOME", raising=False)
    assert resolve_hub_state_dir() == tmp_path / "home" / ".nexus" / "mcp-hub"


@pytest.mark.parametrize("segment", ["wire-test-", "wire--test"])
def test_namespace_that_cannot_round_trip_stays_local(tmp_path: Path, segment: str) -> None:
    """A legal manifest segment with a trailing or doubled hyphen makes a namespace ending in "_" or
    containing "__": the Hub would split its wire name into another provider/tool, so it stays local."""
    namespace = _plugin(tmp_path, ["fine"], segment=segment)
    reg = PluginToolRegistry(permission_store=PluginToolPermissionStore(tmp_path / "perm.sqlite3"))
    loaded = load_bundled_plugins(tmp_path, tool_registry=reg)
    assert loaded.get(f"lens.{segment}") and loaded.get(f"lens.{segment}").ok
    issues = reg.hub_compatibility_issues()
    assert len(issues) == 1 and "route to a different provider/tool" in issues[0]["issue"]
    snapshot = reg.provider_catalogs()[namespace]
    assert build_provider_tool_specs(snapshot) == []


def test_normal_hyphenated_namespace_is_publishable(tmp_path: Path) -> None:
    namespace = _plugin(tmp_path, ["fine"], segment="wire-test")
    reg = PluginToolRegistry(permission_store=PluginToolPermissionStore(tmp_path / "perm.sqlite3"))
    load_bundled_plugins(tmp_path, tool_registry=reg)
    assert namespace == "wire_test"
    assert reg.hub_compatibility_issues() == []
    assert [spec["id"] for spec in build_provider_tool_specs(reg.provider_catalogs()[namespace])] == ["fine"]


def test_round_trip_rule_table() -> None:
    assert hub_wire_name_issue("wire_test", "fine") is None
    assert "different provider/tool" in (hub_wire_name_issue("wire_test_", "fine") or "")
    assert "different provider/tool" in (hub_wire_name_issue("wire__test", "fine") or "")
    # A tool id starting with "_" still splits back exactly ("p" + "__" + "_t" -> ["p", "_t"]).
    assert hub_wire_name_issue("p", "_t") is None
