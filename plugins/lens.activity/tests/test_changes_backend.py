"""Tests for Changes: read-only git reader, paging, line tracking, history cutoff, worktree watcher, attribution, and store."""
from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from lens.plugin.tool_permissions import PluginToolCaller

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

MAKER = PluginToolCaller(agent_id="a_s_maker", name="Maker")
REVIEWER = PluginToolCaller(agent_id="a_s_reviewer", name="Reviewer")
_ALL_PASS_CHECKLIST: list[dict[str, str]] = [
    {"id": "right_way", "answer": "yes"},
    {"id": "as_planned", "answer": "yes"},
    {"id": "does_it_hold", "answer": "yes"},
    {"id": "proof", "answer": "yes"},
    {"id": "side_effects", "answer": "yes"},
    {"id": "architecture_claim", "answer": "yes"},
]
NOBODY = PluginToolCaller(agent_id="local-cli", name="local-cli")


class Host:
    pass


def git(folder: Path, *args: str, at: int = 1_700_000_000, stdin: str | None = None) -> str:
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(folder),
        "GIT_AUTHOR_NAME": "Git Author",
        "GIT_AUTHOR_EMAIL": "author@example.invalid",
        "GIT_COMMITTER_NAME": "Git Author",
        "GIT_COMMITTER_EMAIL": "author@example.invalid",
        "GIT_AUTHOR_DATE": f"@{at} +0000",
        "GIT_COMMITTER_DATE": f"@{at} +0000",
    }
    res = subprocess.run(
        ["git", *args],
        cwd=folder,
        env=env,
        input=stdin,
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout.strip()


def init_sample_repo(root: Path, *, base_ts: int = 1_700_000_000) -> dict[str, Any]:
    """Create a repository with merges, an inner merge, moved lines, word edits, and an unmerged branch."""
    root.mkdir(parents=True, exist_ok=True)
    git(root, "init", "-q", "-b", "main")
    (root / "app.py").write_text(
        "\n".join([
            "def first_block():",
            "    alpha = 1",
            "    beta = 2",
            "    gamma = 3",
            "    return alpha + beta + gamma",
            "",
            "def middle_one():",
            "    return 10",
            "",
            "def middle_two():",
            "    return 20",
            "",
            "def greet(name):",
            "    return f'Hello, {name}!'",
            "",
            "def tail_anchor():",
            "    return 99",
            "",
        ]),
        encoding="utf-8",
    )
    git(root, "add", "app.py")
    git(root, "commit", "-q", "-m", "Initial commit", at=base_ts + 100)

    # Feature branch with an inner merge + moved block + single-word edit + test file.
    git(root, "checkout", "-q", "-b", "feature-main")
    git(root, "checkout", "-q", "-b", "feature-sub")
    (root / "helper.py").write_text("def help_value():\n    return 7\n", encoding="utf-8")
    git(root, "add", "helper.py")
    git(root, "commit", "-q", "-m", "Add helper", at=base_ts + 200)
    git(root, "checkout", "-q", "feature-main")
    (root / "app.py").write_text(
        "\n".join([
            "def middle_one():",
            "    return 10",
            "",
            "def middle_two():",
            "    return 20",
            "",
            "def greet(name):",
            "    return f'Welcome, {name}!'",
            "",
            "def tail_anchor():",
            "    return 99",
            "",
            "def first_block():",
            "    alpha = 1",
            "    beta = 2",
            "    gamma = 3",
            "    return alpha + beta + gamma",
            "",
        ]),
        encoding="utf-8",
    )
    (root / "test_app.py").write_text("def test_greet():\n    assert True\n", encoding="utf-8")
    git(root, "add", "app.py", "test_app.py")
    git(root, "commit", "-q", "-m", "Move block and update greeting", at=base_ts + 300)
    git(root, "merge", "-q", "--no-ff", "-m", "Merge inner helper", "feature-sub", at=base_ts + 400)
    inner_merge = git(root, "rev-parse", "HEAD")

    git(root, "checkout", "-q", "main")
    git(root, "merge", "-q", "--no-ff", "-m", "Merge feature work", "feature-main", at=base_ts + 500)
    outer_merge = git(root, "rev-parse", "HEAD")

    # Second unattributed merge on main.
    git(root, "checkout", "-q", "-b", "side-cleanup")
    (root / "notes.txt").write_text("cleanup\n", encoding="utf-8")
    git(root, "add", "notes.txt")
    git(root, "commit", "-q", "-m", "Cleanup note", at=base_ts + 600)
    git(root, "checkout", "-q", "main")
    git(root, "merge", "-q", "--no-ff", "-m", "Merge cleanup", "side-cleanup", at=base_ts + 700)
    second_merge = git(root, "rev-parse", "HEAD")

    # Unmerged work branch.
    git(root, "checkout", "-q", "-b", "work-in-progress")
    (root / "draft.py").write_text("DRAFT = True\n", encoding="utf-8")
    git(root, "add", "draft.py")
    git(root, "commit", "-q", "-m", "Draft work on branch", at=base_ts + 800)
    wip_oid = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "-q", "main")

    return {
        "root": root,
        "outer_merge": outer_merge,
        "inner_merge": inner_merge,
        "second_merge": second_merge,
        "wip_branch": "work-in-progress",
        "wip_oid": wip_oid,
    }


class ChangesWorld:
    def __init__(
        self,
        home: Path,
        tools: Any,
        events: list[Any],
        event_signal: threading.Event,
        data: Any = None,
    ) -> None:
        self.home = home
        self.tools = tools
        self.events = events
        self.event_signal = event_signal
        self.data = data
        self.live_agents: dict[str, tuple[str, str]] = {}
        self.app = Host()

    def run(self, wire: str, **body: Any) -> Any:
        from lens.runtime.command import dispatch, to_jsonable

        return to_jsonable(asyncio.run(dispatch(wire, body, self.app)))

    def tool(self, name: str, who: PluginToolCaller, **arguments: Any) -> Any:
        return asyncio.run(self.tools.call_tool(name, arguments, who, app_handle=self.app))["structuredContent"]

    def wait_for_background_checks(self, timeout: float = 5.0) -> bool:
        from lens_activity import backend as activity_backend

        svc = activity_backend._ACTIVE_CHANGES_SERVICE
        if svc is None:
            return True
        return svc.wait_for_background_checks(timeout=timeout)

    def create_project_with_repo(self, repo_path: Path, *, name: str = "Demo Project", label: str = "demo") -> tuple[str, str]:
        from lens.stores.scaffold_cache import _connect_ui_cache_db

        project_id = f"proj_{time.time_ns()}"
        resource_id = f"res_{time.time_ns()}"
        now = time.time()
        with _connect_ui_cache_db() as conn:
            conn.execute(
                """
                INSERT INTO projects (id, name, icon, color, description, created_at, updated_at)
                VALUES (?, ?, NULL, NULL, '', ?, ?)
                """,
                (project_id, name, now, now),
            )
            conn.execute(
                """
                INSERT INTO project_resources (id, project_id, kind, label, uri, path, role, metadata_json, created_at, updated_at)
                VALUES (?, ?, 'repo', ?, ?, ?, 'workspace', '{}', ?, ?)
                """,
                (resource_id, project_id, label, repo_path.as_uri(), str(repo_path), now, now),
            )
            conn.commit()
        return project_id, resource_id

    def link_repo(self, project_id: str, repo_path: Path, *, label: str = "extra") -> str:
        from lens.stores.scaffold_cache import _connect_ui_cache_db

        resource_id = f"res_{time.time_ns()}"
        now = time.time()
        with _connect_ui_cache_db() as conn:
            conn.execute(
                """
                INSERT INTO project_resources (id, project_id, kind, label, uri, path, role, metadata_json, created_at, updated_at)
                VALUES (?, ?, 'repo', ?, ?, ?, 'workspace', '{}', ?, ?)
                """,
                (resource_id, project_id, label, repo_path.as_uri(), str(repo_path), now, now),
            )
            conn.commit()
        return resource_id

    def create_ticket(
        self,
        project_id: str,
        title: str = "Track change",
        *,
        description: str = "",
        status: str = "in_progress",
        parent_id: str | None = None,
    ) -> Any:
        from lens.domains.projects.action_items import action_item_create_impl
        from lens.schemas import ActionItem, ActionItemCreateArgs

        now = int(time.time() * 1000)
        item = ActionItem(
            id=f"item-{time.time_ns()}",
            title=title,
            description=description,
            status=status,
            createdAt=now,
            updatedAt=now,
            egregoreProjectId=project_id,
            parent_id=parent_id,
        )
        return asyncio.run(action_item_create_impl(ActionItemCreateArgs(item=item), self.app))

    def link_commit_attribution(
        self,
        item_id: str,
        *,
        to_type: str,
        to_ref: str,
        agent_id: str,
        agent_name: str,
    ) -> None:
        from lens.stores.board_schema import ensure_board_schema
        from lens.stores.scaffold_cache import _connect_ui_cache_db

        now = time.time()
        with _connect_ui_cache_db() as conn:
            ensure_board_schema(conn)
            conn.execute(
                """
                INSERT INTO board_links (id, from_id, to_type, to_ref, kind, state, metadata_json, revision, created_at, updated_at)
                VALUES (?, ?, ?, ?, 'implemented_in', 'active', ?, 1, ?, ?)
                """,
                (
                    f"lnk_{time.time_ns()}",
                    item_id,
                    to_type,
                    to_ref,
                    json.dumps({"agentId": agent_id, "agentName": agent_name}),
                    now,
                    now,
                ),
            )
            conn.commit()


@pytest.fixture
def world(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import lens.appspace as appspace
    import lens.domains.projects._helpers as helpers
    import lens.stores.scaffold_cache as cache
    from lens.bus import default_bus, reset_default_bus
    from lens.domains.projects.service import ProjectsService
    from lens.plugin.data.api import DataLayer
    from lens.plugin.host import shut_down_backends
    from lens.plugin.interop import InteropBroker
    from lens.plugin.loader import load_bundled_plugins
    from lens.plugin.tools import PluginToolRegistry
    from lens.runtime.command import _REGISTRY

    (tmp_path / "cache").mkdir()
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setattr(cache, "UI_CACHE_DB_PATH", tmp_path / "cache" / "ui-cache.sqlite3")
    monkeypatch.setattr(appspace, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers, "LENS_DATA_HOME", tmp_path)
    for wire in [wire for wire in _REGISTRY if wire.startswith("activity.")]:
        monkeypatch.delitem(_REGISTRY, wire)
    ProjectsService()
    reset_default_bus()
    bus = default_bus()
    bus.set_delivery("sync")
    root = tmp_path / "bundled-plugins"
    root.mkdir()
    (root / "lens.activity").symlink_to(Path(__file__).resolve().parents[1])
    tools = PluginToolRegistry()
    interop = InteropBroker(tmp_path / "interop.sqlite3")
    data_layer = DataLayer(tmp_path)
    registry = load_bundled_plugins(
        root,
        interop=interop,
        tool_registry=tools,
        lane_bus=bus,
        data_layer=data_layer,
    )
    assert registry.get("lens.activity").error is None
    events: list[Any] = []
    signal = threading.Event()

    def capture(event: Any) -> None:
        events.append(event)
        signal.set()

    bus.subscribe("lens.core", "lens.activity/changes", capture)
    loaded = registry.get("lens.activity")
    plugin_data = getattr(loaded.host, "data", None) if loaded and loaded.host else None
    w = ChangesWorld(tmp_path, tools, events, signal, data=plugin_data)

    async def _world_live_agents(_app: Any) -> dict[str, tuple[str, str]]:
        return dict(w.live_agents)

    monkeypatch.setattr("lens_activity.backend._live_nexus_agents", _world_live_agents)
    yield w
    asyncio.run(shut_down_backends())
    interop.close()
    close_engine = getattr(data_layer._engine, "close", None)
    if callable(close_engine):
        close_engine()
    bus.close()
    for wire in [wire for wire in _REGISTRY if wire.startswith("activity.")]:
        _REGISTRY.pop(wire)
    reset_default_bus()
    import gc

    gc.collect()


def test_reads_merges_branches_children_files_moved_lines_and_changed_spans(world: ChangesWorld, tmp_path: Path):
    repo = init_sample_repo(tmp_path / "repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    listing = world.run("activity.changes_list", projectId=project_id)
    assert [gate["id"] for gate in listing["gates"]] == ["review", "tests", "install", "done"]
    assert listing["totalBranches"] == 1
    assert listing["olderBranchesCount"] == 0
    assert [item["subject"] for item in listing["branches"]] == ["Draft work on branch"]
    assert [item["subject"] for item in listing["merges"]] == ["Merge cleanup", "Merge feature work"]

    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=repo["outer_merge"])
    assert detail["kind"] == "merge"
    assert detail["explained"] is False
    assert detail["explanation"] is None
    assert detail["title"] == "Merge feature work"
    assert [child["oid"] for child in detail["children"]] == [repo["inner_merge"]]
    file_map = {item["path"]: item for item in detail["files"]}
    assert set(file_map.keys()) == {"app.py", "helper.py", "test_app.py"}
    assert file_map["test_app.py"]["isTest"] is True
    assert file_map["app.py"]["isTest"] is False

    diff = world.run("activity.change_diff", projectId=project_id, repoId=repo_id, oid=repo["outer_merge"], path="app.py")
    assert len(diff["files"]) == 1
    app_diff = diff["files"][0]
    assert app_diff["movedLines"] > 0
    lines = [line for hunk in app_diff["hunks"] for line in hunk["lines"]]
    moved_from = [line for line in lines if line["kind"] == "moved_from"]
    moved_to = [line for line in lines if line["kind"] == "moved_to"]
    assert moved_from and moved_from[0]["movedCount"] >= 3
    assert moved_from[0]["movedToLine"] is not None
    assert len(moved_to) >= 3

    del_greet = next(line for line in lines if line["kind"] == "del" and "Hello" in line["text"])
    add_greet = next(line for line in lines if line["kind"] == "add" and "Welcome" in line["text"])
    assert del_greet["text"][del_greet["changedSpan"][0] : del_greet["changedSpan"][1]] == "Hello"
    assert add_greet["text"][add_greet["changedSpan"][0] : add_greet["changedSpan"][1]] == "Welcome"


def test_separate_lists_and_cursors_reach_all_forty_branches_and_five_merges(world: ChangesWorld, tmp_path: Path):
    repo_root = tmp_path / "paged-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base", at=1_700_000_000)

    expected_merges: list[str] = []
    for idx in range(5):
        branch = f"merged-item-{idx}"
        git(repo_root, "checkout", "-q", "-b", branch)
        (repo_root / f"m{idx}.txt").write_text(f"merge {idx}\n", encoding="utf-8")
        git(repo_root, "add", f"m{idx}.txt")
        git(repo_root, "commit", "-q", "-m", f"Work {idx}", at=1_700_000_100 + idx * 20)
        git(repo_root, "checkout", "-q", "main")
        git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge item {idx}", branch, at=1_700_000_110 + idx * 20)
        expected_merges.append(git(repo_root, "rev-parse", "HEAD"))

    # Create 40 unmerged branches with distinct commit timestamps.
    expected_branches: set[str] = set()
    git(repo_root, "checkout", "-q", "-b", "seed-wip")
    (repo_root / "wip.txt").write_text("wip\n", encoding="utf-8")
    git(repo_root, "add", "wip.txt")
    git(repo_root, "commit", "-q", "-m", "Unmerged tip", at=1_700_001_000)
    wip_tip = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "branch", "-D", "seed-wip")

    updates = "\n".join(f"create refs/heads/open/branch-{idx:02d} {wip_tip}" for idx in range(40)) + "\n"
    git(repo_root, "update-ref", "--stdin", stdin=updates)
    expected_branches = {f"open/branch-{idx:02d}" for idx in range(40)}

    project_id, _ = world.create_project_with_repo(repo_root, label="paged")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    # First page with limit=10 returns merges AND branches without merges disappearing.
    first = world.run("activity.changes_list", projectId=project_id, limit=10)
    assert len(first["merges"]) == 5
    assert "mergesNextCursor" not in first
    assert len(first["branches"]) == 10
    assert first["totalBranches"] == 40
    assert first.get("branchesNextCursor")

    # Page through all 40 unmerged branches using branchesCursor.
    seen_branches = {item["branch"] for item in first["branches"]}
    cursor = first["branchesNextCursor"]
    while cursor:
        nxt = world.run("activity.changes_list", projectId=project_id, limit=10, branchesCursor=cursor)
        for item in nxt["branches"]:
            assert item["branch"] not in seen_branches
            seen_branches.add(item["branch"])
        cursor = nxt.get("branchesNextCursor")
    assert seen_branches == expected_branches

    # Page through all 5 merges using mergesCursor with limit=2.
    seen_merges: list[str] = []
    m_cursor: str | None = None
    while True:
        page = world.run(
            "activity.changes_list",
            projectId=project_id,
            limit=2,
            mergesCursor=m_cursor,
            includeUnmerged=False,
        )
        for item in page["merges"]:
            assert item["oid"] not in seen_merges
            seen_merges.append(item["oid"])
        m_cursor = page.get("mergesNextCursor")
        if not m_cursor:
            break
    assert set(seen_merges) == set(expected_merges)


def test_project_line_branch_and_install_commit_line_tracking(world: ChangesWorld, tmp_path: Path):
    repo_root = tmp_path / "line-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base on main", at=1_700_000_000)

    # Build line branches off main (main stays frozen, like a real release/build line).
    git(repo_root, "checkout", "-q", "-b", "build-line")
    git(repo_root, "checkout", "-q", "-b", "feature-alpha")
    (repo_root / "alpha.txt").write_text("alpha\n", encoding="utf-8")
    git(repo_root, "add", "alpha.txt")
    git(repo_root, "commit", "-q", "-m", "Alpha work", at=1_700_000_100)
    git(repo_root, "checkout", "-q", "build-line")
    git(repo_root, "merge", "-q", "--no-ff", "-m", "Merge alpha into build-line", "feature-alpha", at=1_700_000_200)
    merge_alpha = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "-b", "feature-beta")
    (repo_root / "beta.txt").write_text("beta\n", encoding="utf-8")
    git(repo_root, "add", "beta.txt")
    git(repo_root, "commit", "-q", "-m", "Beta work", at=1_700_000_300)
    git(repo_root, "checkout", "-q", "build-line")
    git(repo_root, "merge", "-q", "--no-ff", "-m", "Merge beta into build-line", "feature-beta", at=1_700_000_400)
    merge_beta = git(repo_root, "rev-parse", "HEAD")

    # Extra unmerged work ahead of build-line.
    git(repo_root, "checkout", "-q", "-b", "feature-gamma")
    (repo_root / "gamma.txt").write_text("gamma\n", encoding="utf-8")
    git(repo_root, "add", "gamma.txt")
    git(repo_root, "commit", "-q", "-m", "Gamma pending", at=1_700_000_500)
    git(repo_root, "checkout", "-q", "main")

    project_id, repo_id = world.create_project_with_repo(repo_root, label="line-test")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    # Default line is main: no merges yet, all branches unmerged.
    on_main = world.run("activity.changes_list", projectId=project_id)
    assert on_main["merges"] == []
    assert "feature-alpha" in {item["branch"] for item in on_main["branches"]}
    assert "feature-beta" in {item["branch"] for item in on_main["branches"]}

    # Point the project's line at build-line: merges appear, merged branches disappear from unmerged.
    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, ref="build-line")
    on_build_line = world.run("activity.changes_list", projectId=project_id)
    assert [m["oid"] for m in on_build_line["merges"]] == [merge_beta, merge_alpha]
    assert {b["branch"] for b in on_build_line["branches"]} == {"feature-gamma"}

    # Reset line back to default, then record the install gate with merge_alpha -> commit becomes the line!
    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id)
    world.run(
        "activity.change_gate_event",
        projectId=project_id,
        changeKey=f"{repo_id}:merge:{merge_alpha}",
        gateId="install",
        note="Installed build",
        repoId=repo_id,
        oid=merge_alpha,
    )
    after_install = world.run("activity.changes_list", projectId=project_id)
    assert after_install["repos"][0]["lineOid"] == merge_alpha
    assert [m["oid"] for m in after_install["merges"]] == [merge_alpha]
    unmerged_names = {b["branch"] for b in after_install["branches"]}
    assert "feature-alpha" not in unmerged_names
    assert "feature-beta" in unmerged_names
    assert "feature-gamma" in unmerged_names


def test_history_cutoff_keeps_past_out_of_review_and_preserves_open_ticket_branches(world: ChangesWorld, tmp_path: Path):
    repo_root = tmp_path / "cutoff-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base", at=1_700_000_000)

    # Past merge (before Changes was switched on).
    git(repo_root, "checkout", "-q", "-b", "old-merged")
    (repo_root / "old.txt").write_text("old\n", encoding="utf-8")
    git(repo_root, "add", "old.txt")
    git(repo_root, "commit", "-q", "-m", "Old feature", at=1_700_000_100)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", "Old merge", "old-merged", at=1_700_000_200)
    old_merge = git(repo_root, "rev-parse", "HEAD")

    # Three old unmerged branches: one untouched, one linked to an open ticket, one linked to a closed ticket.
    for name, offset in (("stale-branch", 210), ("open-ticket-branch", 220), ("closed-ticket-branch", 230)):
        git(repo_root, "checkout", "-q", "-b", name, "main")
        (repo_root / f"{name}.txt").write_text(f"{name}\n", encoding="utf-8")
        git(repo_root, "add", f"{name}.txt")
        git(repo_root, "commit", "-q", "-m", f"Work on {name}", at=1_700_000_000 + offset)
    git(repo_root, "checkout", "-q", "main")

    # Cutoff at 1_700_000_500 (500s after base).
    cutoff_ms = 1_700_000_500 * 1000

    # New merge + new branch after Changes was switched on.
    git(repo_root, "checkout", "-q", "-b", "fresh-merged")
    (repo_root / "fresh.txt").write_text("fresh\n", encoding="utf-8")
    git(repo_root, "add", "fresh.txt")
    git(repo_root, "commit", "-q", "-m", "Fresh feature", at=1_700_000_600)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", "Fresh merge", "fresh-merged", at=1_700_000_700)
    fresh_merge = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "-b", "moved-branch", "main")
    (repo_root / "moved.txt").write_text("moved\n", encoding="utf-8")
    git(repo_root, "add", "moved.txt")
    git(repo_root, "commit", "-q", "-m", "Moved after cutoff", at=1_700_000_800)
    git(repo_root, "checkout", "-q", "main")

    project_id, _ = world.create_project_with_repo(repo_root, label="cutoff")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=cutoff_ms)

    open_ticket = world.create_ticket(project_id, title="Open work", status="in_progress")
    closed_ticket = world.create_ticket(project_id, title="Done work", status="done")
    world.link_commit_attribution(
        open_ticket.id, to_type="branch", to_ref="open-ticket-branch", agent_id="a_s_maker", agent_name="Maker"
    )
    world.link_commit_attribution(
        closed_ticket.id, to_type="branch", to_ref="closed-ticket-branch", agent_id="a_s_maker", agent_name="Maker"
    )

    listing = world.run("activity.changes_list", projectId=project_id)
    merges_by_oid = {m["oid"]: m for m in listing["merges"]}
    assert merges_by_oid[old_merge]["historical"] is True
    assert merges_by_oid[old_merge]["gate"] is None
    assert merges_by_oid[fresh_merge]["historical"] is False
    assert merges_by_oid[fresh_merge]["gate"]["gateId"] == "done"

    active_branch_names = {b["branch"] for b in listing["branches"]}
    assert active_branch_names == {"moved-branch", "open-ticket-branch"}
    assert listing["totalBranches"] == 2
    assert listing["olderBranchesCount"] == 2
    assert "olderBranches" not in listing

    # Loading older branches on demand reveals stale + closed-ticket branches without gates.
    with_older = world.run("activity.changes_list", projectId=project_id, includeOlderBranches=True)
    older_names = {b["branch"] for b in with_older["olderBranches"]}
    assert older_names == {"stale-branch", "closed-ticket-branch"}
    assert all(b["historical"] is True and b["gate"] is None for b in with_older["olderBranches"])


def test_first_page_under_one_second_with_one_thousand_branches(world: ChangesWorld, tmp_path: Path):
    repo_root = tmp_path / "many-branches"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "readme.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "readme.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    git(repo_root, "checkout", "-q", "-b", "seed-branch")
    (repo_root / "feature.txt").write_text("work\n", encoding="utf-8")
    git(repo_root, "add", "feature.txt")
    git(repo_root, "commit", "-q", "-m", "Branch work", at=1_700_000_100)
    tip_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "branch", "-D", "seed-branch")

    ref_updates = "\n".join(f"create refs/heads/work/item-{idx:04d} {tip_oid}" for idx in range(1000)) + "\n"
    git(repo_root, "update-ref", "--stdin", stdin=ref_updates)

    project_id, _ = world.create_project_with_repo(repo_root, label="large")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    started = time.perf_counter()
    first_page = world.run("activity.changes_list", projectId=project_id, limit=30)
    elapsed = time.perf_counter() - started

    assert elapsed < 1.0, f"first page with 1,000 branches took {elapsed:.3f}s"
    assert first_page["totalBranches"] == 1000
    assert len(first_page["branches"]) == 30
    assert first_page.get("branchesNextCursor")

    # Cached read serves almost instantaneously.
    cached_start = time.perf_counter()
    second_read = world.run("activity.changes_list", projectId=project_id, limit=30)
    cached_elapsed = time.perf_counter() - cached_start
    assert cached_elapsed < 0.25
    assert second_read["totalBranches"] == 1000


def test_attribution_reads_board_links_and_never_guesses(world: ChangesWorld, tmp_path: Path):
    repo = init_sample_repo(tmp_path / "attr-repo")
    project_id, _ = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    ticket = world.create_ticket(project_id, title="Keep known makers")

    world.link_commit_attribution(
        ticket.id,
        to_type="merge_commit",
        to_ref=repo["outer_merge"],
        agent_id="a_s_maker",
        agent_name="Maker",
    )

    listing = world.run("activity.changes_list", projectId=project_id)
    by_oid = {item["oid"]: item for item in listing["merges"]}

    known = by_oid[repo["outer_merge"]]
    assert known["makers"] == ["Maker"]
    assert [t["ref"] for t in known["tickets"]] == [ticket.ref]

    # The second merge has no board_links record -> never guesses from git author or branch name.
    unknown = by_oid[repo["second_merge"]]
    assert unknown["agents"] == []
    assert unknown["makers"] == ["?"]
    assert unknown["tickets"] == []


def test_store_explanation_proof_verdicts_gate_progression_and_custom_gates(world: ChangesWorld, tmp_path: Path):
    from lens.plugin.tools import PluginToolError

    repo = init_sample_repo(tmp_path / "store-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    ticket = world.create_ticket(project_id, title="Move through gates")
    world.link_commit_attribution(
        ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id="a_s_maker",
        agent_name="Maker",
    )
    change_key = f"{repo_id}:branch:{repo['wip_branch']}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=change_key, ready=True)

    # Initially unexplained, at Review gate with no reviewer yet (not automatically operator's turn).
    initial = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert initial["explained"] is False
    assert initial["gate"]["gateId"] == "review"
    assert initial["gate"]["turn"] == ""
    assert initial["gate"]["reason"] == "No reviewer yet"

    # Reviewer writes explanation, before/now, steps, importance, and tags.
    explained = world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        repoId=repo_id,
        branch=repo["wip_branch"],
        title="Cleaner greeting and helper",
        explanation="Moves the helper block and updates the greeting.",
        before="Greeting used an older word.",
        now="Greeting welcomes the user cleanly.",
        steps=[{"title": "Greeting update", "text": "Changes the text.", "files": ["app.py"]}],
        tag="normal",
        tagReason="Touches user-facing copy.",
        tags=["Greeting"],
    )["note"]
    assert explained["explained"] is True
    assert explained["writtenBy"] == "a_s_reviewer"

    # Stopping without a comment or reason is refused.
    with pytest.raises(PluginToolError, match="comment"):
        world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=change_key, verdict="stop")

    # Stopping with a reason holds the change at Review and assigns turn to the maker.
    world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        verdict="stop",
        reason="Add a test for empty names.",
    )
    stopped = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert stopped["gate"]["gateId"] == "review"
    assert stopped["gate"]["stopped"] is True
    assert stopped["gate"]["stoppedBy"] == "Reviewer"
    assert stopped["gate"]["turn"] == "Maker"

    # Passing moves the change past Review and Tests: no run failed.
    world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    at_merge = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert at_merge["gate"]["gateId"] == "install"
    assert at_merge["gate"]["passedGateIds"] == ["review", "tests"]
    # What the reviewer said before stays readable behind the newest word.
    (review,) = at_merge["verdicts"]
    assert review["verdict"] == "pass"
    assert [(said["verdict"], said["reason"], said["commentId"], said["commentCount"]) for said in review["earlier"]] == [
        ("stop", "Add a test for empty names.", None, 0)
    ]
    assert at_merge["repoPath"] == str(repo["root"].resolve())

    # A passing build entry is told by event and keeps it there.
    world.events.clear()
    world.tool(
        "activity__set",
        MAKER,
        ticket=ticket.ref,
        source="lens.ext.check-queue",
        kind="build",
        key="run-green-1",
        state="passed",
        commit=repo["wip_oid"],
        durationS=12,
    )
    assert any(ev.type == "changes.updated" and ev.payload["projectId"] == project_id for ev in world.events)
    at_install = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert at_install["gate"]["gateId"] == "install"
    assert at_install["gate"]["passedGateIds"] == ["review", "tests"]

    # Attach proof and link an extra ticket manually.
    world.tool(
        "activity__change_proof_add",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        proof={"kind": "test_flip", "label": "Greeting uses Welcome", "before": "failed", "now": "passed"},
    )
    extra_ticket = world.create_ticket(project_id, title="Follow-up")
    world.run("activity.change_link_ticket", projectId=project_id, changeKey=change_key, ticketRef=extra_ticket.ref)

    # Recording the install gate event moves it to Released (done).
    world.run("activity.change_gate_event", projectId=project_id, changeKey=change_key, gateId="install", note="Installed")
    done = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert done["gate"]["gateId"] == "done"
    assert len(done["proofs"]) == 1
    assert extra_ticket.ref in [t["ref"] for t in done["tickets"]]

    # Customise gates per project (rename, add custom gate, remove one).
    updated_gates = world.run(
        "activity.change_gates_set",
        projectId=project_id,
        gates=[
            {"id": "review", "name": "Code check", "hint": "Peer read", "kind": "review"},
            {"id": "security", "name": "Security", "hint": "Audit sign-off", "kind": "custom"},
            {"id": "done", "name": "Released", "hint": "", "kind": "done"},
        ],
    )["gates"]
    assert [g["id"] for g in updated_gates] == ["review", "security", "done"]
    custom_view = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert custom_view["gate"]["gateId"] == "security"

    # Unknown caller cannot write explanations or verdicts.
    with pytest.raises(PluginToolError, match="known agent"):
        world.tool("activity__change_explain", NOBODY, projectId=project_id, changeKey=change_key, explanation="nope")

    # Plugin off: tools are unavailable.
    world.tools.set_plugins_off(["lens.activity"])
    with pytest.raises(PluginToolError):
        world.tool("activity__changes_list", MAKER, projectId=project_id)
    world.tools.set_plugins_off([])


@pytest.mark.skipif(sys.platform != "linux", reason="inotify watcher is Linux-specific")
def test_ref_watcher_publishes_event_without_timer_and_invalidates_cache(world: ChangesWorld, tmp_path: Path):
    repo = init_sample_repo(tmp_path / "watch-repo")
    project_id, _ = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    initial = world.run("activity.changes_list", projectId=project_id, watch=True)
    assert initial["live"] is True
    assert initial["totalBranches"] == 1
    world.events.clear()
    world.event_signal.clear()

    # Create a new local branch -> kernel inotify wakes the watcher and publishes changes.updated.
    git(repo["root"], "branch", "new-watched-branch", repo["wip_oid"])
    assert world.event_signal.wait(timeout=3.0), "expected event-driven changes.updated from git ref watcher"
    assert any(
        ev.type == "changes.updated" and ev.payload["projectId"] == project_id
        for ev in world.events
    )

    refreshed = world.run("activity.changes_list", projectId=project_id, watch=True)
    assert refreshed["totalBranches"] == 2
    assert any(item["branch"] == "new-watched-branch" for item in refreshed["branches"])

    world.run("activity.changes_unwatch", projectId=project_id)


@pytest.mark.skipif(sys.platform != "linux", reason="inotify watcher is Linux-specific")
def test_ref_watcher_shares_watch_across_two_worktrees_and_keeps_events_until_last_owner_leaves(
    world: ChangesWorld, tmp_path: Path
):
    repo = init_sample_repo(tmp_path / "main-worktree")
    linked_worktree = tmp_path / "linked-worktree"
    git(repo["root"], "worktree", "add", "-q", "-b", "wt-branch", str(linked_worktree), "main")

    project_one, _ = world.create_project_with_repo(repo["root"], name="First", label="first")
    project_two, _ = world.create_project_with_repo(linked_worktree, name="Second", label="second")
    world.run("activity.change_config_set", projectId=project_one, enabledAt=1_699_000_000_000)
    world.run("activity.change_config_set", projectId=project_two, enabledAt=1_699_000_000_000)

    first_list = world.run("activity.changes_list", projectId=project_one, watch=True)
    second_list = world.run("activity.changes_list", projectId=project_two, watch=True)
    assert first_list["live"] is True
    assert second_list["live"] is True

    # Both projects receive ref events when a branch is added in the shared repository.
    world.events.clear()
    world.event_signal.clear()
    git(repo["root"], "branch", "shared-wt-one", repo["wip_oid"])
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        notified = {ev.payload["projectId"] for ev in world.events if ev.type == "changes.updated"}
        if {project_one, project_two}.issubset(notified):
            break
        time.sleep(0.05)
    notified = {ev.payload["projectId"] for ev in world.events if ev.type == "changes.updated"}
    assert {project_one, project_two}.issubset(notified)

    # Unwatching the first worktree must NOT stop events for the second worktree.
    world.run("activity.changes_unwatch", projectId=project_one)
    world.events.clear()
    world.event_signal.clear()
    git(linked_worktree, "branch", "shared-wt-two", repo["wip_oid"])
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        notified = {ev.payload["projectId"] for ev in world.events if ev.type == "changes.updated"}
        if project_two in notified:
            break
        time.sleep(0.05)
    notified = {ev.payload["projectId"] for ev in world.events if ev.type == "changes.updated"}
    assert project_two in notified
    assert project_one not in notified

    world.run("activity.changes_unwatch", projectId=project_two)


def test_reports_live_false_when_platform_watcher_is_unavailable(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity import git_watch

    repo = init_sample_repo(tmp_path / "nonlive-repo")
    project_id, _ = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    # Simulate an OS without inotify by disabling watch_repo on the watcher class.
    monkeypatch.setattr(git_watch.GitRefWatcher, "watch_repo", lambda self, *a, **kw: False)
    monkeypatch.setattr(git_watch.GitRefWatcher, "supported", property(lambda self: False))

    listing = world.run("activity.changes_list", projectId=project_id, watch=True)
    assert listing["live"] is False


def test_rejects_unsafe_git_arguments(world: ChangesWorld, tmp_path: Path):
    repo = init_sample_repo(tmp_path / "safe-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])

    with pytest.raises(Exception):
        world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid="--exec=bad")
    with pytest.raises(Exception):
        world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch="--all")
    with pytest.raises(Exception):
        world.run("activity.change_diff", projectId=project_id, repoId=repo_id, oid=repo["outer_merge"], path="../etc/passwd")


def test_in_progress_branch_waits_for_review_readiness_and_turn_follows_named_reviewer(
    world: ChangesWorld, tmp_path: Path
):
    repo = init_sample_repo(tmp_path / "workflow-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    # Branch linked to an in_progress ticket with no explanation or handoff is "In progress", not Review.
    in_prog_ticket = world.create_ticket(project_id, title="Active build", status="in_progress")
    world.link_commit_attribution(
        in_prog_ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id="a_s_maker",
        agent_name="Maker",
    )

    listing = world.run("activity.changes_list", projectId=project_id)
    wip = next(item for item in listing["branches"] if item["branch"] == repo["wip_branch"])
    assert wip["inProgress"] is True
    assert wip["gate"] is None

    # A clean merge already counts under Released (done), never waiting in Review.
    merge_item = next(item for item in listing["merges"] if item["oid"] == repo["outer_merge"])
    assert merge_item["gate"]["gateId"] == "done"

    # Handing over the in-progress branch (or writing an explanation) moves it from In progress to Review.
    wip_key = f"{repo_id}:branch:{repo['wip_branch']}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=wip_key, ready=True)
    after_handoff = world.run("activity.changes_list", projectId=project_id)
    wip_ready = next(item for item in after_handoff["branches"] if item["branch"] == repo["wip_branch"])
    assert wip_ready["inProgress"] is False
    assert wip_ready["gate"]["gateId"] == "review"
    assert wip_ready["gate"]["turn"] == ""
    assert wip_ready["gate"]["reason"] == "No reviewer yet"

    # Naming an agent reviewer on the branch assigns turn to that agent, not the operator.
    world.live_agents = {"a_s_reviewer": ("Reviewer", "reviewer-seed")}
    world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=wip_key,
        role="reviewer",
        agentId="a_s_reviewer",
    )
    after_agent_rev = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert after_agent_rev["gate"]["turn"] == "Reviewer"
    assert after_agent_rev["reviewerChosen"] is True

    # Asking the operator explicitly makes it "You" (Your turn).
    world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=wip_key,
        role="reviewer",
        agentId="operator",
    )
    after_op_rev = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert after_op_rev["gate"]["turn"] == "You"


def test_cleans_unexplained_commit_subject_prefixes_and_trailing_ticket_refs(
    world: ChangesWorld, tmp_path: Path
):
    repo_root = tmp_path / "clean-title-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "a.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "a.txt")
    git(repo_root, "commit", "-q", "-m", "Initial", at=1_700_000_000)

    git(repo_root, "checkout", "-q", "-b", "branch-one")
    (repo_root / "b.txt").write_text("one\n", encoding="utf-8")
    git(repo_root, "add", "b.txt")
    git(repo_root, "commit", "-q", "-m", "feat(queue): wire safe retries (T-42)", at=1_700_000_100)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", "Join: held data goes with the chat (T-77)", "branch-one", at=1_700_000_200)
    merge_oid = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "-b", "feat/t99-windows-dialogs-and-card-builder")
    (repo_root / "c.txt").write_text("two\n", encoding="utf-8")
    git(repo_root, "add", "c.txt")
    git(repo_root, "commit", "-q", "-m", "T-99: newest commit subject unrelated to branch", at=1_700_000_300)
    branch_tip = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")

    project_id, _ = world.create_project_with_repo(repo_root, label="titles")
    ticket = world.create_ticket(project_id, title="Dialogs", status="in_review")
    world.link_commit_attribution(
        ticket.id,
        to_type="commit",
        to_ref=branch_tip,
        agent_id="a_s_builder",
        agent_name="Builder",
    )
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    listing = world.run("activity.changes_list", projectId=project_id)
    merge = next(m for m in listing["merges"] if m["oid"] == merge_oid)
    branch = next(b for b in listing["branches"] if b["branch"] == "feat/t99-windows-dialogs-and-card-builder")
    assert merge["title"] == "Held data goes with the chat"
    assert merge["subject"] == "Join: held data goes with the chat (T-77)"
    assert branch["title"] == "Windows dialogs and card"


def test_resolves_commit_attribution_and_agent_names_with_avatar_seed_and_total_merges(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity import backend as activity_backend

    repo = init_sample_repo(tmp_path / "seed-repo")
    project_id, _ = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    ticket = world.create_ticket(project_id, title="Direct commit link", status="in_review")

    # Board link with to_type='commit' and empty agentName (like real Lens DB rows) on the newest merge.
    world.link_commit_attribution(
        ticket.id,
        to_type="commit",
        to_ref=repo["second_merge"],
        agent_id="a_s_builder_1",
        agent_name="",
    )

    async def fake_live_agents(_app: Any) -> dict[str, tuple[str, str]]:
        return {"a_s_builder_1": ("Builder", "builder-identity-seed")}

    monkeypatch.setattr(activity_backend, "_live_nexus_agents", fake_live_agents)
    listing = world.run("activity.changes_list", projectId=project_id, limit=1)
    # Page 1 returned 1 merge, while totalMerges reports all 2 merges on the line.
    assert len(listing["merges"]) == 1
    assert listing["totalMerges"] == 2
    entry = listing["merges"][0]
    assert entry["makers"] == ["Builder"]
    assert entry["agents"] == [{"id": "a_s_builder_1", "name": "Builder", "avatarSeed": "builder-identity-seed"}]


def test_resolves_merge_attribution_from_child_commits_and_unassigned_tickets(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.stores.scaffold_cache import _connect_ui_cache_db
    from lens_activity import backend as activity_backend

    repo = init_sample_repo(tmp_path / "child-attr-repo")
    project_id, _ = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    # Ticket with project_id = NULL (legacy/unassigned ticket whose commit landed in this repo).
    ticket = world.create_ticket(project_id, title="Unassigned ticket", status="in_review")
    with _connect_ui_cache_db() as conn:
        conn.execute("UPDATE action_items SET project_id = NULL WHERE id = ?", (ticket.id,))
        conn.commit()

    # Pin lives on an inner child commit inside outer_merge, not on outer_merge itself.
    world.link_commit_attribution(
        ticket.id,
        to_type="pin",
        to_ref=repo["inner_merge"][:9],
        agent_id="a_s_maker",
        agent_name="",
    )

    async def fake_live_agents(_app: Any) -> dict[str, tuple[str, str]]:
        return {"a_s_maker": ("Maker", "maker-identity-seed")}

    monkeypatch.setattr(activity_backend, "_live_nexus_agents", fake_live_agents)
    listing = world.run("activity.changes_list", projectId=project_id)
    outer = next(m for m in listing["merges"] if m["oid"] == repo["outer_merge"])
    assert outer["makers"] == ["Maker"]
    assert [t["ref"] for t in outer["tickets"]] == [ticket.ref]


def test_branch_diff_pins_requested_head_oid_against_line_merge_base(world: ChangesWorld, tmp_path: Path):
    repo = init_sample_repo(tmp_path / "branch-oid-diff-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    first_oid = repo["wip_oid"]
    # Add a second commit on the unmerged branch.
    git(repo["root"], "checkout", "-q", repo["wip_branch"])
    (repo["root"] / "wip.txt").write_text("draft\nsecond commit line\n", encoding="utf-8")
    git(repo["root"], "add", "wip.txt")
    git(repo["root"], "commit", "-q", "-m", "Extend draft", at=1_700_000_900)
    second_oid = git(repo["root"], "rev-parse", "HEAD")
    git(repo["root"], "checkout", "-q", "main")

    # Requesting the branch pinned to first_oid returns only the first commit's lines.
    first_diff = world.run(
        "activity.change_diff",
        projectId=project_id,
        repoId=repo_id,
        branch=repo["wip_branch"],
        oid=first_oid,
    )
    first_lines = [line["text"] for f in first_diff["files"] for h in f["hunks"] for line in h["lines"]]
    assert "DRAFT = True" in first_lines
    assert "second commit line" not in first_lines

    # Requesting the branch pinned to second_oid returns the full branch diff from merge-base to second_oid.
    second_diff = world.run(
        "activity.change_diff",
        projectId=project_id,
        repoId=repo_id,
        branch=repo["wip_branch"],
        oid=second_oid,
    )
    second_lines = [line["text"] for f in second_diff["files"] for h in f["hunks"] for line in h["lines"]]
    assert "DRAFT = True" in second_lines
    assert "second commit line" in second_lines


def test_operator_stop_verdict_requires_verified_open_user_comment_on_this_change(
    world: ChangesWorld, tmp_path: Path
):
    from lens.domains.comments.threads import (
        comment_entry_append_impl,
        comment_thread_close_impl,
        comment_thread_open_impl,
    )
    from lens.schemas import CommentEntryAppendArgs, CommentThreadOpenArgs, CommentThreadStateArgs
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    repo = init_sample_repo(tmp_path / "stop-verdict-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert repo["wip_oid"] in detail.get("commitOids", [])
    wip_key = detail["changeKey"]
    wip_file = str(repo["root"] / "draft.py")

    def open_and_note(
        *,
        path: str,
        revision: dict[str, str] | None,
        body: str,
        as_agent: bool = False,
        close_after: bool = False,
        created_at_s: float | None = None,
    ) -> str:
        subject: dict[str, Any] = {
            "kind": "file",
            "v": 1,
            "path": path,
            "startLine": 1,
            "endLine": 1,
            "block": "code",
            "anchor": "DRAFT = True",
            "projectId": project_id,
        }
        if revision is not None:
            subject["revision"] = revision
        thread = asyncio.run(comment_thread_open_impl(CommentThreadOpenArgs(subject=subject), Host()))
        if as_agent or created_at_s is not None:
            entry_ts = created_at_s if created_at_s is not None else time.time()
            with _connect_ui_cache_db() as conn:
                conn.execute(
                    """INSERT INTO comment_entries
                       (id, thread_id, number, kind, author_type, author_id, author_label, source,
                        relay_provider_id, relay_message_id, body, created_at, metadata_json)
                       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')""",
                    (
                        f"entry-{thread.id}",
                        thread.id,
                        "reply" if as_agent else "note",
                        "agent" if as_agent else "user",
                        "a_s_reviewer" if as_agent else "operator",
                        "Reviewer" if as_agent else "You",
                        "relay" if as_agent else "local_user",
                        "nexus" if as_agent else None,
                        f"msg-{thread.id}" if as_agent else None,
                        body,
                        entry_ts,
                    ),
                )
                conn.commit()
        else:
            asyncio.run(
                comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body=body), Host())
            )
        if close_after:
            asyncio.run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=thread.id), Host()))
        return thread.id

    # 1. Missing commentId is refused even when commentCount > 0 is passed.
    with pytest.raises(ValueError, match="comment"):
        world.run(
            "activity.change_verdict",
            projectId=project_id,
            changeKey=wip_key,
            verdict="stop",
            commentCount=5,
        )

    # 2. Old file comment without revision is refused.
    old_id = open_and_note(path=wip_file, revision=None, body="Old note", created_at_s=1_600_000_000.0)
    with pytest.raises(ValueError, match="comment"):
        world.run("activity.change_verdict", projectId=project_id, changeKey=wip_key, verdict="stop", commentId=old_id)

    # 3. Comment on another commit / branch is refused.
    other_id = open_and_note(
        path=wip_file,
        revision={"commit": repo["outer_merge"], "branch": "feature-main"},
        body="Other work",
    )
    with pytest.raises(ValueError, match="comment"):
        world.run("activity.change_verdict", projectId=project_id, changeKey=wip_key, verdict="stop", commentId=other_id)

    # 4. Agent-only comment on this change is refused.
    agent_id = open_and_note(
        path=wip_file,
        revision={"commit": repo["wip_oid"], "branch": repo["wip_branch"]},
        body="Agent note",
        as_agent=True,
    )
    with pytest.raises(ValueError, match="comment"):
        world.run("activity.change_verdict", projectId=project_id, changeKey=wip_key, verdict="stop", commentId=agent_id)

    # 5. Closed/resolved user comment on this change is refused.
    closed_id = open_and_note(
        path=wip_file,
        revision={"commit": repo["wip_oid"], "branch": repo["wip_branch"]},
        body="Already resolved",
        close_after=True,
    )
    with pytest.raises(ValueError, match="comment"):
        world.run("activity.change_verdict", projectId=project_id, changeKey=wip_key, verdict="stop", commentId=closed_id)

    # 5b. Open user comment predating when the change began is refused.
    stale_time_id = open_and_note(
        path=wip_file,
        revision={"commit": repo["wip_oid"], "branch": repo["wip_branch"]},
        body="Predates change start",
        created_at_s=1_600_000_000.0,
    )
    with pytest.raises(ValueError, match="comment"):
        world.run("activity.change_verdict", projectId=project_id, changeKey=wip_key, verdict="stop", commentId=stale_time_id)

    # 6. Open user comment on this change's line since it began SUCCEEDS and records commentId.
    valid_id = open_and_note(
        path=wip_file,
        revision={"commit": repo["wip_oid"], "branch": repo["wip_branch"]},
        body="Please replace draft flag.",
    )
    saved = world.run(
        "activity.change_verdict",
        projectId=project_id,
        changeKey=wip_key,
        verdict="stop",
        commentId=valid_id,
    )
    assert saved["verdict"]["verdict"] == "stop"
    assert saved["verdict"]["commentId"] == valid_id
    # Among the earlier reviews it still leads to the comment, its only reason.
    passed = world.run("activity.change_verdict", projectId=project_id, changeKey=wip_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    (stop,) = passed["verdict"]["earlier"]
    assert (stop["verdict"], stop["reason"], stop["commentId"], stop["commentCount"]) == ("stop", None, valid_id, 1)

    # 7. After the branch merges into main, the comment written on the branch commit STILL validates for the merge.
    git(repo["root"], "merge", "-q", "--no-ff", "-m", "Merge draft work", repo["wip_branch"], at=1_700_000_950)
    merged_oid = git(repo["root"], "rev-parse", "HEAD")
    merge_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=merged_oid)
    assert repo["wip_oid"] in merge_detail.get("commitOids", [])
    merged_stop = world.run(
        "activity.change_verdict",
        projectId=project_id,
        changeKey=merge_detail["changeKey"],
        verdict="stop",
        commentId=valid_id,
    )
    assert merged_stop["verdict"]["commentId"] == valid_id

    # 8. When discussions have moved to Nexus (discussions_moved == True), Stop verifies via read_in_nexus.
    with _connect_ui_cache_db() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('shared_discussions', '{}', ?)",
            (time.time(),),
        )
        conn.commit()

    nexus_calls: list[tuple[str, dict[str, Any]]] = []

    async def fake_thread_cli(method: str, args: dict[str, Any], _agent_id: Any) -> dict[str, Any]:
        nexus_calls.append((method, args))
        if method == "comments.threads_list" and args.get("thread_id") == "nexus-th-1":
            return {
                "threads": [{
                    "thread": {
                        "id": "nexus-th-1",
                        "ref": "TH-77",
                        "state": "open",
                        "subject_kind": "file",
                        "subject": {
                            "kind": "file",
                            "v": 1,
                            "path": wip_file,
                            "startLine": 1,
                            "endLine": 1,
                            "block": "code",
                            "anchor": "DRAFT = True",
                            "revision": {"commit": repo["wip_oid"], "branch": repo["wip_branch"]},
                        },
                    },
                    "entries": [{
                        "id": "nexus-en-1",
                        "author": {"type": "user", "id": "operator", "label": "You"},
                        "source": "local_user",
                        "created_at": int(time.time() * 1000),
                    }],
                    "entries_before": None,
                }],
                "threads_before": None,
            }
        if method == "comments.threads_list" and args.get("thread_id") in whole_threads:
            return {
                "threads": [{
                    "thread": {
                        "id": args["thread_id"],
                        "ref": "TH-78",
                        "state": "open",
                        "subject_kind": "element",
                        "subject": {
                            "kind": "element", "v": 1, "owner": "lens.activity", "elementId": merge_detail["changeKey"],
                            "projectId": project_id, "title": "Draft work", "link": "lens://project/change",
                            **whole_threads[args["thread_id"]],
                        },
                    },
                    **page_of(args["thread_id"], None, 50),
                }],
                "threads_before": None,
            }
        if method == "comments.entries_list":
            page = page_of(args["thread_id"], args["before"], args["limit"])
            return {"thread_id": args["thread_id"], "entries": page["entries"], "before": page["entries_before"]}
        return {"threads": [], "threads_before": None}

    # How many replies of agents came after the person's comment. "endless" never gets to one.
    replies = {"whole-50": 50, "whole-460": 460}

    def page_of(thread_id: str, before: int | None, limit: int) -> dict[str, Any]:
        """The entries before one number, the oldest first. Number 1 is the person's."""
        if thread_id == "endless":
            return {"entries": [entry(7)], "entries_before": 7}
        end = before or replies.get(thread_id, 0) + 2
        start = max(1, end - limit)
        return {"entries": [entry(number) for number in range(start, end)], "entries_before": start if start > 1 else None}

    def entry(number: int) -> dict[str, Any]:
        person = number == 1
        return {
            "id": f"nexus-whole-{number}",
            "author": {"type": "user" if person else "agent", "id": "operator" if person else "a_s_builder", "label": "Name"},
            "source": "local_user" if person else "relay",
            "created_at": int(time.time() * 1000),
        }

    # Comments on a change as a whole: on this one, and on what only looks like it.
    whole_threads: dict[str, dict[str, str]] = {
        "whole": {},
        "whole-50": {},
        "whole-460": {},
        "endless": {},
        "whole-of-another-change": {"elementId": wip_key},
        "whole-of-another-project": {"projectId": "elsewhere"},
        "whole-of-another-plugin": {"owner": "lens.other"},
    }
    world.app.thread_cli = fake_thread_cli
    try:
        nexus_stop = world.run(
            "activity.change_verdict",
            projectId=project_id,
            changeKey=merge_detail["changeKey"],
            verdict="stop",
            commentId="nexus-th-1",
        )
        assert nexus_stop["verdict"]["commentId"] == "nexus-th-1"
        assert any(m == "comments.threads_list" and a.get("thread_id") == "nexus-th-1" for m, a in nexus_calls)

        # 9. A comment on the change as a whole is enough, when it is on this very change, however many replies followed.
        accepted = ("whole", "whole-50", "whole-460")
        for comment_id in accepted:
            whole_stop = world.run(
                "activity.change_verdict",
                projectId=project_id,
                changeKey=merge_detail["changeKey"],
                verdict="stop",
                commentId=comment_id,
            )
            assert whole_stop["verdict"]["commentId"] == comment_id

        for refused in ("missing-in-nexus", *(name for name in whole_threads if name not in accepted)):
            with pytest.raises(ValueError, match="comment"):
                world.run(
                    "activity.change_verdict",
                    projectId=project_id,
                    changeKey=merge_detail["changeKey"],
                    verdict="stop",
                    commentId=refused,
                )
    finally:
        delattr(world.app, "thread_cli")


def test_ticket_changes_lists_branches_merges_and_manually_linked_changes_for_a_ticket(
    world: ChangesWorld, tmp_path: Path
):
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    # Project without a linked repository returns changes=None.
    bare_project_id = f"proj_{time.time_ns()}"
    now = time.time()
    with _connect_ui_cache_db() as conn:
        conn.execute(
            "INSERT INTO projects (id, name, icon, color, description, created_at, updated_at) VALUES (?, 'NoRepo', NULL, NULL, '', ?, ?)",
            (bare_project_id, now, now),
        )
        conn.commit()
    bare_ticket = world.create_ticket(bare_project_id, title="No repo ticket", status="todo")
    bare_res = world.run("activity.ticket_changes", itemId=bare_ticket.id)
    assert bare_res["changes"] is None

    # Project with a repo: one merge linked via board_links + one branch linked manually.
    repo = init_sample_repo(tmp_path / "ticket-changes-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Track changes on ticket", status="in_review")
    world.link_commit_attribution(
        ticket.id,
        to_type="commit",
        to_ref=repo["outer_merge"],
        agent_id="a_s_maker",
        agent_name="Maker",
    )
    wip_key = f"{repo_id}:branch:{repo['wip_branch']}"
    world.run(
        "activity.change_link_ticket",
        projectId=project_id,
        changeKey=wip_key,
        ticketRef=ticket.ref,
        unlink=False,
    )

    listed = world.run("activity.ticket_changes", itemId=ticket.id)
    assert listed["projectId"] == project_id
    keys = [item["changeKey"] for item in listed["changes"]]
    assert keys == [wip_key, f"{repo_id}:merge:{repo['outer_merge']}"]
    assert all(item["oid"] != repo["second_merge"] for item in listed["changes"])

    # Unlinking the branch removes it from the ticket's changes.
    world.run(
        "activity.change_link_ticket",
        projectId=project_id,
        changeKey=wip_key,
        ticketRef=ticket.ref,
        unlink=True,
    )
    after_unlink = world.run("activity.ticket_changes", itemId=ticket.id)
    assert [item["changeKey"] for item in after_unlink["changes"]] == [f"{repo_id}:merge:{repo['outer_merge']}"]


def test_ticket_changes_finds_merges_past_100_and_keeps_uncovered_direct_commits(
    world: ChangesWorld, tmp_path: Path
):
    repo_root = tmp_path / "deep-history-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("0\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="deep")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    old_ticket = world.create_ticket(project_id, title="Old merged work", status="done")
    direct_ticket = world.create_ticket(project_id, title="Direct commit work", status="done")

    # 1. Create a merge for old_ticket BEFORE 105 newer merges.
    git(repo_root, "checkout", "-q", "-b", "old-work")
    (repo_root / "old.txt").write_text("old\n", encoding="utf-8")
    git(repo_root, "add", "old.txt")
    git(repo_root, "commit", "-q", "-m", f"feat: build old work ({old_ticket.ref})", at=1_700_000_100)
    old_child_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge {old_ticket.ref} old work", "old-work", at=1_700_000_200)
    old_merge_oid = git(repo_root, "rev-parse", "HEAD")

    # 2. Add a direct commit on main (no merge) for old_ticket AND one for direct_ticket.
    (repo_root / "direct-old.txt").write_text("hotfix\n", encoding="utf-8")
    git(repo_root, "add", "direct-old.txt")
    git(repo_root, "commit", "-q", "-m", f"fix: direct follow-up ({old_ticket.ref})", at=1_700_000_300)
    direct_old_oid = git(repo_root, "rev-parse", "HEAD")

    (repo_root / "direct-only.txt").write_text("solo\n", encoding="utf-8")
    git(repo_root, "add", "direct-only.txt")
    git(repo_root, "commit", "-q", "-m", f"chore: direct solo ({direct_ticket.ref})", at=1_700_000_400)
    direct_only_oid = git(repo_root, "rev-parse", "HEAD")

    # 3. Bury old_merge under 105 newer merges so it sits past the newest 100 merges page.
    for i in range(105):
        ts = 1_700_001_000 + i * 10
        bname = f"filler-{i}"
        git(repo_root, "checkout", "-q", "-b", bname)
        (repo_root / "filler.txt").write_text(f"{i}\n", encoding="utf-8")
        git(repo_root, "add", "filler.txt")
        git(repo_root, "commit", "-q", "-m", f"Filler {i}", at=ts)
        git(repo_root, "checkout", "-q", "main")
        git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge filler {i}", bname, at=ts + 1)

    # old_ticket finds its old merge past 100, deduplicates old_child_oid, and keeps direct_old_oid in commits.
    old_res = world.run("activity.ticket_changes", itemId=old_ticket.id)
    assert [c["oid"] for c in old_res["changes"]] == [old_merge_oid]
    commit_oids = [c["oid"] for c in old_res["commits"]]
    assert direct_old_oid in commit_oids
    assert old_child_oid not in commit_oids

    # direct_ticket has no merges, so changes is empty and its direct commit stays visible in commits.
    direct_res = world.run("activity.ticket_changes", itemId=direct_ticket.id)
    assert direct_res["changes"] == []
    assert [c["oid"] for c in direct_res["commits"]] == [direct_only_oid]


def test_ticket_changes_failed_git_raises_and_partial_repo_sets_incomplete(
    world: ChangesWorld, tmp_path: Path, monkeypatch
):
    from lens_activity import commits as commits_mod, git_reader as gr_mod
    from lens.domains.projects.repo_branches import _Git, _GitFailed

    repo = init_sample_repo(tmp_path / "fail-check-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])
    ticket = world.create_ticket(project_id, title="Failure must not look empty", status="in_progress")

    # 1. If git log --grep fails (exit 128), find_ticket_changes raises instead of returning empty.
    real_run = _Git.run

    def fail_grep(self, root, *args, **kwargs):
        if any(str(a).startswith("--grep=") for a in args):
            ok = kwargs.get("ok", (0,))
            if 128 in ok:
                return 128, b""
            raise _GitFailed(128, "fatal: git log failed")
        return real_run(self, root, *args, **kwargs)

    monkeypatch.setattr(_Git, "run", fail_grep)
    with pytest.raises((RuntimeError, _GitFailed)):
        world.run("activity.ticket_changes", itemId=ticket.id)
    monkeypatch.setattr(_Git, "run", real_run)

    # 2. If one of several repositories fails during commits.of_ticket, incomplete is True.
    second_broken = tmp_path / "missing-repo"
    from types import SimpleNamespace
    from lens.domains.projects import repo_commits as rc_mod

    monkeypatch.setattr(
        rc_mod,
        "_repos",
        lambda pid: [
            SimpleNamespace(id=repo_id, label="ok", real=str(repo["root"])),
            SimpleNamespace(id="broken", label="broken", real=str(second_broken)),
        ],
    )
    ref_num = int(ticket.ref.split("-")[1])
    partial = commits_mod.of_ticket(project_id, ref_num)
    assert partial["incomplete"] is True

    # 3. Many linked SHAs resolve from one cached rev-list --parents call instead of N*5 git calls.
    calls: list[tuple[str, ...]] = []

    def counting_run(self, root, *args, **kwargs):
        calls.append(tuple(str(a) for a in args))
        return real_run(self, root, *args, **kwargs)

    tip_sha = git(repo["root"], "rev-parse", f"{repo['outer_merge']}^2")
    reader = gr_mod.GitChangesReader()
    monkeypatch.setattr(_Git, "run", counting_run)
    many_shas = {repo["outer_merge"], repo["inner_merge"], tip_sha, *(f"{i:040x}" for i in range(40))}
    first = reader.find_ticket_changes(
        repo_id, "main", str(repo["root"]), ref_number=ref_num, linked_shas=many_shas, linked_branches=set()
    )
    first_calls = len(calls)
    calls.clear()
    second = reader.find_ticket_changes(
        repo_id, "main", str(repo["root"]), ref_number=ref_num, linked_shas=many_shas, linked_branches=set()
    )
    second_calls = len(calls)
    assert [m["oid"] for m in first["merges"]] == [repo["outer_merge"]]
    assert [m["oid"] for m in second["merges"]] == [repo["outer_merge"]]
    # Cold call does one rev-list --parents plus log/refs (well under 15, never 43*5=215).
    assert first_calls < 15
    # Warm call reuses cached line graph and merge record (even fewer git calls).
    assert second_calls < first_calls


def test_commit_detail_attribution_part_of_in_your_lens_and_file_order(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    repo_root = tmp_path / "commit-window-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "app.ts").write_text("export const a = 1;\n", encoding="utf-8")
    git(repo_root, "add", "app.ts")
    git(repo_root, "commit", "-q", "-m", "Initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    ticket = world.create_ticket(project_id, title="Commit detail ticket", status="in_review")

    # 1. Direct commit on main (not part of any change, no Lens attribution).
    (repo_root / "direct.ts").write_text("export const direct = true;\n", encoding="utf-8")
    git(repo_root, "add", "direct.ts")
    git(repo_root, "commit", "-q", "-m", "chore: standalone direct commit", at=1_700_000_050)
    direct_oid = git(repo_root, "rev-parse", "HEAD")

    # 2. Branch with a multi-file commit (test file + source file + binary file), merged into main.
    git(repo_root, "checkout", "-q", "-b", "feat/sample-work")
    (repo_root / "app.test.ts").write_text("expect(1).toBe(1);\n", encoding="utf-8")
    (repo_root / "app.ts").write_text("export const a = 2;\n", encoding="utf-8")
    (repo_root / "icon.bin").write_bytes(b"\x00\x01\x02\x03\xff\xfe")
    git(repo_root, "add", "app.test.ts", "app.ts", "icon.bin")
    git(repo_root, "commit", "-q", "-m", f"feat(ui): update app ({ticket.ref})", at=1_700_000_100)
    merged_child_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge {ticket.ref}: sample work", "feat/sample-work", at=1_700_000_200)
    merge_oid = git(repo_root, "rev-parse", "HEAD")

    # 3. Unmerged branch with two commits (first is older, second has an unrelated subject).
    git(repo_root, "checkout", "-q", "-b", "feat/t77-pending-work-builder")
    (repo_root / "pending.ts").write_text("export const pending = 1;\n", encoding="utf-8")
    git(repo_root, "add", "pending.ts")
    git(repo_root, "commit", "-q", "-m", "feat: first pending commit", at=1_700_000_300)
    pending_oid = git(repo_root, "rev-parse", "HEAD")
    (repo_root / "pending2.ts").write_text("export const pending2 = 2;\n", encoding="utf-8")
    git(repo_root, "add", "pending2.ts")
    git(repo_root, "commit", "-q", "-m", "chore: unrelated tip commit subject", at=1_700_000_310)
    pending_tip_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")

    # Record Lens attribution ONLY for merged_child_oid (never for direct_oid).
    world.link_commit_attribution(
        ticket.id,
        to_type="commit",
        to_ref=merged_child_oid,
        agent_id="a_s_builder",
        agent_name="Builder",
    )

    # Without an installed Lens build-manifest.json, inYourLens stays None even if a manual line is set.
    missing_manifest = tmp_path / "no-manifest.json"
    monkeypatch.setenv("LENS_BUILD_MANIFEST", str(missing_manifest))
    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, ref="main")
    detail = world.run("activity.commit_detail", projectId=project_id, oid=merged_child_oid[:8])
    assert detail["oid"] == merged_child_oid
    assert detail["title"] == "Update app"
    assert detail["makers"] == ["Builder"]
    assert [t["ref"] for t in detail["tickets"]] == [ticket.ref]
    assert detail["partOf"]["oid"] == merge_oid
    assert detail["partOf"]["inYourLens"] is None
    # Non-test files come first, test file is sorted last, binary file marked binary.
    assert [f["name"] for f in detail["files"]] == ["app.ts", "icon.bin", "app.test.ts"]
    assert next(f for f in detail["files"] if f["name"] == "icon.bin")["binary"] is True

    # Direct commit has NO partOf and NO guessed maker (even though git has a committer/author).
    direct_detail = world.run("activity.commit_detail", projectId=project_id, oid=direct_oid)
    assert direct_detail["partOf"] is None
    assert direct_detail["makers"] == []
    assert direct_detail["agents"] == []

    # Unexplained branch uses the humanized branch name (no prefix, ticket, or trailing agent), NOT the tip subject.
    pending_detail = world.run("activity.commit_detail", projectId=project_id, oid=pending_oid)
    assert pending_detail["partOf"]["branch"] == "feat/t77-pending-work-builder"
    assert pending_detail["partOf"]["merged"] is False
    assert pending_detail["partOf"]["title"] == "Pending work"
    assert pending_detail["partOf"]["inYourLens"] is None

    # With a real build-manifest.json, inYourLens tracks the running Lens build commit automatically.
    manifest_path = tmp_path / "build-manifest.json"
    manifest_path.write_text(json.dumps({"lensCommit": merge_oid}), encoding="utf-8")
    monkeypatch.setenv("LENS_BUILD_MANIFEST", str(manifest_path))

    detail_installed = world.run("activity.commit_detail", projectId=project_id, oid=merged_child_oid)
    assert detail_installed["partOf"]["inYourLens"] is True
    pending_not_installed = world.run("activity.commit_detail", projectId=project_id, oid=pending_oid)
    assert pending_not_installed["partOf"]["inYourLens"] is False

    # After Lens upgrades to a build containing pending_tip_oid, inYourLens flips automatically without config.
    manifest_path.write_text(json.dumps({"lensCommit": pending_tip_oid}), encoding="utf-8")
    import os as _os
    st = manifest_path.stat()
    _os.utime(manifest_path, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))
    pending_now_installed = world.run("activity.commit_detail", projectId=project_id, oid=pending_oid)
    assert pending_now_installed["partOf"]["inYourLens"] is True

    # If build-manifest.json names a commit from another repo (not present here), inYourLens is None.
    manifest_path.write_text(json.dumps({"lensCommit": "f" * 40}), encoding="utf-8")
    st2 = manifest_path.stat()
    _os.utime(manifest_path, ns=(st2.st_atime_ns, st2.st_mtime_ns + 2_000_000))
    other_repo = world.run("activity.commit_detail", projectId=project_id, oid=merged_child_oid)
    assert other_repo["partOf"]["inYourLens"] is None

    # Unknown commit raises clearly.
    with pytest.raises(Exception, match="Commit not found"):
        world.run("activity.commit_detail", projectId=project_id, oid="deadbeef1234")


def test_changed_spans_snap_to_whole_words():
    from lens_activity.git_reader import _changed_spans

    old_line = "      [contentWidth, turns, viewportHeight],"
    new_line = "      [clampLongUser, contentWidth, turns, viewportHeight],"
    old_span, new_span = _changed_spans(old_line, new_line)
    assert old_span is None
    assert new_span is not None
    assert new_line[new_span[0]:new_span[1]] == "clampLongUser, "

    old_call = "  return getValue(item);"
    new_call = "  return setValue(item);"
    o2, n2 = _changed_spans(old_call, new_call)
    assert o2 is not None and old_call[o2[0]:o2[1]] == "getValue"
    assert n2 is not None and new_call[n2[0]:n2[1]] == "setValue"

    old_cond = "if (ready && flag)"
    new_cond = "if (ready && flagNext)"
    o3, n3 = _changed_spans(old_cond, new_cond)
    assert o3 is not None and old_cond[o3[0]:o3[1]] == "flag"
    assert n3 is not None and new_cond[n3[0]:n3[1]] == "flagNext"


def test_commit_detail_inherits_ticket_from_enclosing_branch_and_merge(
    world: ChangesWorld, tmp_path: Path
):
    repo_root = tmp_path / "commit-ticket-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, _ = world.create_project_with_repo(repo_root, label="egregore-lens")
    branch_ticket = world.create_ticket(project_id, title="Branch ticket", status="in_progress")
    merge_ticket = world.create_ticket(project_id, title="Merge ticket", status="in_review")

    # 1. Commit on an unmerged branch naming the ticket (commit message omits the ticket).
    branch_name = f"fix/{branch_ticket.ref.lower().replace('-', '')}-chat-view-builder"
    git(repo_root, "checkout", "-q", "-b", branch_name)
    (repo_root / "branch.ts").write_text("export const b = 1;\n", encoding="utf-8")
    git(repo_root, "add", "branch.ts")
    git(repo_root, "commit", "-q", "-m", "Estimate collapsed reasoning height", at=1_700_000_100)
    branch_commit_oid = git(repo_root, "rev-parse", "HEAD")

    # 2. Commit merged into main where only the enclosing merge message names the ticket.
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "checkout", "-q", "-b", "temp-merge-work")
    (repo_root / "merged.ts").write_text("export const m = 1;\n", encoding="utf-8")
    git(repo_root, "add", "merged.ts")
    git(repo_root, "commit", "-q", "-m", "Keep list height stable", at=1_700_000_200)
    merged_commit_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")
    git(
        repo_root,
        "merge",
        "-q",
        "--no-ff",
        "-m",
        f"Join: the chat keeps its place ({merge_ticket.ref})",
        "temp-merge-work",
        at=1_700_000_210,
    )
    git(repo_root, "branch", "-q", "-D", "temp-merge-work")

    from_branch = world.run("activity.commit_detail", projectId=project_id, oid=branch_commit_oid)
    assert [t["ref"] for t in from_branch["tickets"]] == [branch_ticket.ref]
    assert from_branch["makers"] == []

    from_merge = world.run("activity.commit_detail", projectId=project_id, oid=merged_commit_oid)
    assert [t["ref"] for t in from_merge["tickets"]] == [merge_ticket.ref]
    assert from_merge["makers"] == []


def test_change_takes_reviewer_from_ticket_in_review_and_never_picks_one(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    repo = init_sample_repo(tmp_path / "reviewer-ticket-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Ship review link", status="in_progress")
    world.link_commit_attribution(
        ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )
    world.link_commit_attribution(
        ticket.id,
        to_type="commit",
        to_ref=repo["wip_oid"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )

    # Entering in_review with nobody named leaves "No reviewer yet" and never invents one.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"status": "in_review"}),
            world.app,
        )
    )
    unassigned = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert unassigned["reviewerId"] is None
    assert unassigned["reviewerName"] is None
    assert unassigned["gate"]["gateId"] == "review"
    assert unassigned["gate"]["reason"] == "No reviewer yet"
    assert unassigned["gate"]["turn"] == ""

    # Naming an agent reviewer on the ticket makes the change show that reviewer.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"status": "in_review", "reviewerId": "PeerReviewer"}),
            world.app,
        )
    )
    with_agent = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert with_agent["reviewerName"] == "PeerReviewer"
    assert with_agent["gate"]["reason"] == "Waiting for PeerReviewer"
    assert with_agent["gate"]["turn"] == "PeerReviewer"

    # Reassigning the ticket reviewer to the person ("you") updates the change to operator.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"reviewerId": "you"}),
            world.app,
        )
    )
    with_person = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert with_person["reviewerId"] == "operator"
    assert with_person["reviewerName"] == "You"
    assert with_person["gate"]["turn"] == "You"

    # Clearing the reviewer on the ticket returns to "No reviewer yet".
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"reviewerId": ""}),
            world.app,
        )
    )
    cleared = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert cleared["reviewerId"] is None
    assert cleared["reviewerName"] is None
    assert cleared["gate"]["reason"] == "No reviewer yet"


def test_review_message_sends_one_enriched_notice_only_while_plugin_is_active(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    repo = init_sample_repo(tmp_path / "review-msg-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Notify reviewer once", status="in_progress")
    world.link_commit_attribution(
        ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )

    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket.id,
                patch={"status": "in_review", "reviewerId": "PeerReviewer"},
                update_author="Coordinator",
            ),
            world.app,
        )
    )
    # Process all staged board events (both item.status_changed and review.started).
    staged = board_store.list_events(item_id=ticket.id)
    now_ms = int(time.time() * 1000)
    for ev in staged:
        board_hooks.process_event(ev, now_ms=now_ms)

    sent: list[dict[str, Any]] = []

    def fake_send(recipient_id: str, body: str, **kwargs: Any) -> str:
        sent.append({"recipient_id": recipient_id, "body": body, **kwargs})
        return f"msg_{len(sent)}"

    board_hooks.flush_due_intents(
        sender=fake_send,
        now_ms=now_ms + 60_000,
        route_non_urgent_to_inbox=False,
    )
    reviewer_msgs = [m for m in sent if m["recipient_id"] == "PeerReviewer"]
    assert len(reviewer_msgs) == 1
    body = reviewer_msgs[0]["body"]
    expected_key = f"{repo_id}:branch:{repo['wip_branch']}"
    expected_link = f"lens://project/{project_id}/change/{repo_id}/branch/{repo['wip_branch']}"
    assert ticket.ref in body
    assert expected_key in body
    assert expected_link in body
    assert "activity__change_explain" in body
    assert "activity__change_verdict" in body
    assert "action_board__request_attention" in body
    # Coalesced once — the change link appears only once for the guidance line, not duplicated as two notices.
    assert body.count(f"Ready for review: {ticket.ref}") == 1

    # When Change Management is off (unregistered), the review message carries none of its words.
    board_hooks.unregister_review_message_enricher("lens.activity")
    sent.clear()
    ticket_off = world.create_ticket(project_id, title="Plain review without plugin", status="in_progress")
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket_off.id,
                patch={"status": "in_review", "reviewerId": "PeerReviewer"},
                update_author="Coordinator",
            ),
            world.app,
        )
    )
    for ev in board_store.list_events(item_id=ticket_off.id):
        board_hooks.process_event(ev, now_ms=now_ms + 120_000)
    board_hooks.flush_due_intents(
        sender=fake_send,
        now_ms=now_ms + 180_000,
        route_non_urgent_to_inbox=False,
    )
    reviewer_msgs_off = [m for m in sent if m["recipient_id"] == "PeerReviewer"]
    assert len(reviewer_msgs_off) == 1
    assert "activity__change_explain" not in reviewer_msgs_off[0]["body"]
    assert "lens://project/" not in reviewer_msgs_off[0]["body"]


def test_builder_writes_change_document_and_reviewer_edits_without_builder_self_pass(
    world: ChangesWorld, tmp_path: Path
):
    from lens.plugin.tools import PluginToolError

    repo = init_sample_repo(tmp_path / "authorship-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Authorship gate", status="in_review")
    world.link_commit_attribution(
        ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )
    change_key = f"{repo_id}:branch:{repo['wip_branch']}"

    # Builder leaves a handover note (allowed); it does not fill explanation fields.
    handed = world.tool(
        "activity__change_builder_note",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        note="Implemented draft flag and verified locally.",
    )["note"]
    assert handed["builderNote"] == "Implemented draft flag and verified locally."
    assert handed["builderNoteByName"] == "Maker"
    assert handed["explained"] is False

    # Reviewer cannot pass while any of the six fields is missing; error names every missing field.
    with pytest.raises(PluginToolError) as missing_all:
        world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    for field_name in ("title", "summary", "before", "now", "importance", "tags"):
        assert field_name in str(missing_all.value)

    # Builder authors the initial plan (with diagram and reused utility) before finishing.
    first = world.tool(
        "activity__change_explain",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        title="Plan: add draft toggle",
        summary="Planned draft configuration toggle.",
        diagram="flowchart LR\n  Config --> DraftFlag",
        existingUsed=["Reused shared config loader"],
        rulesChecked=[{"rule": "Style guide", "link": "AGENTS.md", "status": "followed"}],
        importance="light",
    )["note"]
    assert first["writtenByName"] == "Maker"
    assert first["writtenByRole"] == "builder"
    assert first["initialPlan"] is not None
    assert first["initialPlan"]["title"] == "Plan: add draft toggle"
    assert first["initialPlan"]["diagram"] == "flowchart LR\n  Config --> DraftFlag"
    assert first["initialPlan"]["role"] == "builder"

    # Filling only title, summary, importance still refuses pass and names before, now, tags.
    with pytest.raises(PluginToolError) as missing_some:
        world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    err_msg = str(missing_some.value)
    assert "before" in err_msg and "now" in err_msg and "tags" in err_msg
    assert "title" not in err_msg and "summary" not in err_msg and "importance" not in err_msg

    # Builder updates the document after building; first plan stays preserved intact!
    after_build = world.tool(
        "activity__change_explain",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        title="Add draft toggle",
        summary="Adds a draft configuration toggle with persistence.",
        before="No draft flag existed.",
        now="Draft flag controls draft mode.",
        tags=["Config", "config", "Draft"],
    )["note"]
    assert after_build["title"] == "Add draft toggle"
    assert after_build["initialPlan"]["title"] == "Plan: add draft toggle"
    assert after_build["initialPlan"]["summary"] == "Planned draft configuration toggle."
    assert len(after_build["revisions"]) == 2
    assert after_build["revisions"][0]["role"] == "builder"

    # Builder STILL cannot pass their own change.
    with pytest.raises(PluginToolError, match="builder cannot pass"):
        world.tool("activity__change_verdict", MAKER, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)

    # Independent reviewer checks against the code, edits summary, and passes cleanly;
    # initialPlan remains the builder's original plan and revisions show both authors.
    edited = world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        summary="Adds a draft configuration toggle.",
    )["note"]
    assert edited["writtenByName"] == "Reviewer"
    assert edited["writtenByRole"] == "reviewer"
    assert edited["initialPlan"]["title"] == "Plan: add draft toggle"
    assert [r["role"] for r in edited["revisions"]] == ["builder", "builder", "reviewer"]

    world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert detail["title"] == "Add draft toggle"
    assert detail["summary"] == "Adds a draft configuration toggle."
    assert detail["before"] == "No draft flag existed."
    assert detail["now"] == "Draft flag controls draft mode."
    assert detail["importance"] == "light"
    assert detail["tags"] == ["Config", "Draft"]
    assert detail["writtenByName"] == "Reviewer"
    assert detail["builderNote"] == "Implemented draft flag and verified locally."
    assert detail["builderNoteByName"] == "Maker"
    assert detail["gate"]["gateId"] == "install"


def test_build_tool_runs_on_branch_commit_stay_attached_to_branch_and_merge(
    world: ChangesWorld, tmp_path: Path
):
    repo = init_sample_repo(tmp_path / "build-runs-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Build tool results", status="in_review")
    world.link_commit_attribution(
        ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )
    world.link_commit_attribution(
        ticket.id,
        to_type="commit",
        to_ref=repo["wip_oid"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )

    # Record a build run against the branch tip commit via activity__set (same path as bq).
    world.tool(
        "activity__set",
        MAKER,
        ticket=ticket.ref,
        source="lens.ext.check-queue",
        kind="build",
        key="run-branch-1",
        state="passed",
        label="plugin-unit-tests",
        commit=repo["wip_oid"][:12],
        durationS=24,
        logPath="/tmp/run-branch-1.log",
    )

    branch_detail = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"]
    )
    assert len(branch_detail["builds"]) == 1
    assert branch_detail["builds"][0]["label"] == "plugin-unit-tests"
    assert branch_detail["builds"][0]["state"] == "passed"
    assert branch_detail["builds"][0]["byName"] == "Maker"
    assert branch_detail["builds"][0]["durationS"] == 24
    assert branch_detail["builds"][0]["logPath"] == "/tmp/run-branch-1.log"

    # Merge the branch into main; the build run recorded on the branch commit stays attached to the merge.
    git(repo["root"], "checkout", "-q", "main")
    git(
        repo["root"],
        "merge",
        "-q",
        "--no-ff",
        "-m",
        f"Merge build run branch ({ticket.ref})",
        repo["wip_branch"],
        at=1_700_000_900,
    )
    merge_oid = git(repo["root"], "rev-parse", "HEAD")
    merge_detail = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_id, oid=merge_oid
    )
    assert len(merge_detail["builds"]) == 1
    assert merge_detail["builds"][0]["key"] == "run-branch-1"


def test_full_review_lifecycle_with_needs_you_and_single_store_answer(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import action_items
    from lens.domains.projects.needs_you import needs_you_list_sync, needs_you_request_sync
    from lens.schemas import ActionItemUpdateArgs, NeedsYouListArgs, NeedsYouRequestArgs

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    repo = init_sample_repo(tmp_path / "full-review-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    # 1. Builder builds on branch and records a passing build tool run.
    ticket = world.create_ticket(project_id, title="End to end review flow", status="in_progress")
    world.link_commit_attribution(
        ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )
    world.link_commit_attribution(
        ticket.id,
        to_type="commit",
        to_ref=repo["wip_oid"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )
    world.tool(
        "activity__set",
        MAKER,
        ticket=ticket.ref,
        source="lens.ext.check-queue",
        kind="build",
        key="run-full-1",
        state="passed",
        label="review-flow-tests",
        commit=repo["wip_oid"],
        durationS=19,
    )

    # 2. PM moves ticket to in_review naming the reviewer.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket.id,
                patch={"status": "in_review", "reviewerId": REVIEWER.name},
                update_author="Coordinator",
            ),
            world.app,
        )
    )
    now_ms = int(time.time() * 1000)
    for ev in board_store.list_events(item_id=ticket.id):
        board_hooks.process_event(ev, now_ms=now_ms)
    delivered: list[dict[str, Any]] = []
    board_hooks.flush_due_intents(
        sender=lambda recipient_id, body, **kw: delivered.append({"to": recipient_id, "body": body}) or "m_1",
        now_ms=now_ms + 60_000,
        route_non_urgent_to_inbox=False,
    )
    change_key = f"{repo_id}:branch:{repo['wip_branch']}"
    change_link = f"lens://project/{project_id}/change/{repo_id}/branch/{repo['wip_branch']}"
    rev_msgs = [m for m in delivered if m["to"] == REVIEWER.name]
    assert len(rev_msgs) == 1
    assert change_link in rev_msgs[0]["body"]

    # 3. Reviewer escalates a question via Needs you linked to the change (one store).
    world.events.clear()
    asked = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="action",
            action_kind="general",
            project_id=project_id,
            agent_id=REVIEWER.agent_id,
            agent_name=REVIEWER.name,
            reason="Try it on your phone",
            detail="Turn off Wi-Fi and verify the draft screen opens quickly.",
            link=change_link,
        ),
        world.app,
    )
    # Needs-you bus event refreshes Changes automatically.
    assert any(ev.type == "changes.updated" for ev in world.events)

    waiting = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"]
    )
    assert waiting["gate"]["gateId"] == "review"
    assert waiting["gate"]["waitingForAnswer"] is True
    assert waiting["gate"]["reason"] == "Waits for your answer"
    assert waiting["gate"]["turn"] == "You"
    assert len(waiting["needsYou"]) == 1
    assert waiting["needsYou"][0]["id"] == asked.item.id
    assert waiting["needsYou"][0]["reason"] == "Try it on your phone"

    # 4. Operator answers once on the change -> clears the single Needs-you item.
    answered = world.run(
        "activity.change_answer_needs_you",
        projectId=project_id,
        changeKey=change_key,
        needsYouId=asked.item.id,
        outcome="good",
    )
    assert answered["cleared"] is True
    open_after = needs_you_list_sync(NeedsYouListArgs(project_id=project_id, include_resolved=False))
    assert open_after.counts.total == 0

    after_answer = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"]
    )
    assert after_answer["needsYou"] == []
    assert after_answer["gate"]["waitingForAnswer"] is False
    assert after_answer["gate"]["turn"] == REVIEWER.name

    # 5. Reviewer fills all six fields and passes -> every line filled from real data.
    world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        title="Draft mode toggle on branch",
        summary="Enables the draft toggle cleanly for staged work.",
        before="Draft mode could not be toggled from config.",
        now="Draft mode is controlled by a single explicit flag.",
        importance="normal",
        tags=["Config", "Draft"],
    )
    world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)

    passed = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"]
    )
    assert passed["title"] == "Draft mode toggle on branch"
    assert passed["makers"] == ["Maker"]
    assert passed["writtenByName"] == "Reviewer"
    assert passed["importance"] == "normal"
    assert passed["tags"] == ["Config", "Draft"]
    assert passed["builds"][0]["label"] == "review-flow-tests"
    assert passed["builds"][0]["state"] == "passed"
    assert passed["verdicts"][0]["verdict"] == "pass"
    # Review AND Tests gates both passed -> stands at Merge (install) gate!
    assert passed["gate"]["gateId"] == "install"
    assert passed["gate"]["passedGateIds"] == ["review", "tests"]


def test_builder_check_uses_own_commits_so_joined_branch_maker_may_pass(
    world: ChangesWorld, tmp_path: Path
):
    from lens.plugin.tools import PluginToolError

    repo_root = tmp_path / "join-builder-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const base = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    # Branch A made by MAKER (a branch that gets joined into another branch).
    git(repo_root, "checkout", "-q", "-b", "feat/joined-piece")
    (repo_root / "joined.ts").write_text("export const joined = 1;\n", encoding="utf-8")
    git(repo_root, "add", "joined.ts")
    git(repo_root, "commit", "-q", "-m", "Add joined piece", at=1_700_000_100)
    joined_oid = git(repo_root, "rev-parse", "HEAD")

    # Branch B made by REVIEWER (the joiner): has an own commit and joins branch A.
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "checkout", "-q", "-b", "feat/join-branch")
    (repo_root / "own.ts").write_text("export const own = 1;\n", encoding="utf-8")
    git(repo_root, "add", "own.ts")
    git(repo_root, "commit", "-q", "-m", "Prepare join branch", at=1_700_000_200)
    own_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "merge", "-q", "--no-ff", "-m", "Join piece into branch", "feat/joined-piece", at=1_700_000_250)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    ticket_a = world.create_ticket(project_id, title="Joined branch work", status="in_review")
    ticket_b = world.create_ticket(project_id, title="Join branch work", status="in_review")
    world.link_commit_attribution(
        ticket_a.id, to_type="commit", to_ref=joined_oid, agent_id=MAKER.agent_id, agent_name=MAKER.name
    )
    world.link_commit_attribution(
        ticket_b.id, to_type="commit", to_ref=own_oid, agent_id=REVIEWER.agent_id, agent_name=REVIEWER.name
    )

    change_key = f"{repo_id}:branch:feat/join-branch"

    # Maker of the own commit on the join branch CAN explain it, but still cannot self-pass.
    explained_by_builder = world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        title="Join branch draft",
        summary="Initial explanation by builder.",
        before="Old",
        now="New",
        importance="normal",
        tags=["Join"],
    )["note"]
    assert explained_by_builder["writtenByRole"] == "builder"

    # Maker of the joined branch IS allowed to edit the explanation and pass the join branch.
    world.tool(
        "activity__change_explain",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        title="Join branch with own commit",
        summary="Brings the joined piece onto the branch with a local commit.",
        before="Only the base module existed.",
        now="Both the local commit and the joined piece are present.",
        importance="normal",
        tags=["Join"],
    )
    with pytest.raises(PluginToolError, match="cannot pass their own change"):
        world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)

    verdict = world.tool(
        "activity__change_verdict", MAKER, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST
    )["verdict"]
    assert verdict["verdict"] == "pass"
    assert verdict["actorName"] == MAKER.name


def test_decision_needs_you_returns_options_and_refuses_good_shortcut(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.projects import action_decisions
    from lens.schemas import ActionDecisionAsker, ActionDecisionCreateArgs, ActionDecisionOptionInput

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    repo = init_sample_repo(tmp_path / "decision-options-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    change_key = f"{repo_id}:branch:{repo['wip_branch']}"
    change_link = f"lens://project/{project_id}/change/{repo_id}/branch/{repo['wip_branch']}"

    decision = asyncio.run(
        action_decisions.action_decision_create_impl(
            ActionDecisionCreateArgs(
                project_id=project_id,
                title="Which rollout cadence should this branch use?",
                context=f"Needed before passing {change_link}.",
                options=[
                    ActionDecisionOptionInput(label="Ship tonight", description="Include in tonight's bundle."),
                    ActionDecisionOptionInput(label="Wait until morning", description="Bundle with tomorrow's build."),
                ],
                recommended_key="a",
                recommendation="Low risk to ship tonight.",
                asker=ActionDecisionAsker(kind="agent", id=REVIEWER.agent_id),
            ),
            world.app,
        )
    )

    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert len(detail["needsYou"]) == 1
    ny = detail["needsYou"][0]
    assert ny["type"] == "decision"
    assert ny["decision"]["id"] == decision.id
    assert ny["decision"]["ref"] == decision.ref
    assert [opt["label"] for opt in ny["decision"]["options"]] == ["Ship tonight", "Wait until morning"]
    assert ny["decision"]["options"][0]["recommended"] is True

    # Never resolve a decision with the word "Good".
    with pytest.raises(ValueError, match="decision"):
        world.run(
            "activity.change_answer_needs_you",
            projectId=project_id,
            changeKey=change_key,
            needsYouId=ny["id"],
            outcome="good",
        )

    delivered: list[dict[str, Any]] = []

    async def _fake_deliver(_app: Any, recipient: str, message: str, **_kw: Any) -> dict[str, Any]:
        delivered.append({"recipient": recipient, "message": message})
        return {"ok": True}

    monkeypatch.setattr("lens.domains.board.delivery.deliver_via_lens_nexus_async", _fake_deliver)

    answered = world.run(
        "activity.change_answer_decision",
        projectId=project_id,
        changeKey=change_key,
        decisionId=decision.id,
        expectedRevision=decision.revision,
        optionKey="b",
    )
    assert answered["cleared"] is True
    assert answered["decisionRef"] == decision.ref
    assert answered["agentNotified"] is True
    assert answered["agentNotifyError"] is None
    assert len(delivered) == 1
    assert "Wait until morning" in delivered[0]["message"]

    after = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert after["needsYou"] == []


def test_needs_you_delivery_failure_is_reported_and_read_error_keeps_last_state(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
):
    from lens.domains.projects import needs_you as needs_you_mod
    from lens.schemas import NeedsYouRequestArgs

    repo = init_sample_repo(tmp_path / "notify-failure-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    change_key = f"{repo_id}:branch:{repo['wip_branch']}"
    change_link = f"lens://project/{project_id}/change/{repo_id}/branch/{repo['wip_branch']}"

    asked = needs_you_mod.needs_you_request_sync(
        NeedsYouRequestArgs(
            type="conversation",
            project_id=project_id,
            agent_id=REVIEWER.agent_id,
            agent_name=REVIEWER.name,
            reason="Confirm mobile layout",
            detail="Does the top bar stay legible at 390px?",
            link=change_link,
        ),
        world.app,
    )

    first = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert len(first["needsYou"]) == 1

    # A failing Needs-you read logs a warning and keeps the last known question rather than wiping it.
    def _boom(_args: Any) -> Any:
        raise RuntimeError("sqlite busy")

    with monkeypatch.context() as mp:
        mp.setattr(needs_you_mod, "needs_you_list_sync", _boom)
        with caplog.at_level("WARNING", logger="lens_activity.changes_service"):
            kept = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert len(kept["needsYou"]) == 1
    assert kept["needsYou"][0]["id"] == asked.item.id
    assert any("keeping last known state" in rec.message for rec in caplog.records)

    # A failed delivery is reported back (never swallowed), and retryNotifyOnly succeeds once reachable.
    attempts = {"count": 0}

    async def _flaky_deliver(_app: Any, recipient: str, message: str, **_kw: Any) -> dict[str, Any]:
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise RuntimeError("gateway offline")
        return {"ok": True}

    monkeypatch.setattr("lens.domains.board.delivery.deliver_via_lens_nexus_async", _flaky_deliver)

    failed = world.run(
        "activity.change_answer_needs_you",
        projectId=project_id,
        changeKey=change_key,
        needsYouId=asked.item.id,
        outcome="good",
    )
    assert failed["cleared"] is True
    assert failed["agentNotified"] is False
    assert "gateway offline" in (failed["agentNotifyError"] or "")

    retried = world.run(
        "activity.change_answer_needs_you",
        projectId=project_id,
        changeKey=change_key,
        needsYouId=asked.item.id,
        outcome="good",
        retryNotifyOnly=True,
    )
    assert retried["cleared"] is True
    assert retried["agentNotified"] is True
    assert retried["agentNotifyError"] is None


def test_unresolved_durable_agent_id_never_leaks_to_user_labels(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.projects import action_items
    from lens.domains.projects.needs_you import needs_you_request_sync
    from lens.schemas import ActionItemUpdateArgs, NeedsYouRequestArgs

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    repo = init_sample_repo(tmp_path / "opaque-id-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    unknown_id = "a_s_99887766554433221100aabbccddeeff"
    ticket = world.create_ticket(project_id, title="Opaque reviewer check", status="in_progress")
    world.link_commit_attribution(
        ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"status": "in_review", "reviewerId": unknown_id}),
            world.app,
        )
    )
    change_link = f"lens://project/{project_id}/change/{repo_id}/branch/{repo['wip_branch']}"
    needs_you_request_sync(
        NeedsYouRequestArgs(
            type="action",
            action_kind="general",
            project_id=project_id,
            agent_id=unknown_id,
            agent_name=unknown_id,
            reason="Check the dark theme",
            link=change_link,
        ),
        world.app,
    )

    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert detail["reviewerName"] == "An agent"
    assert detail["reviewerAvatarSeed"] in ("", None)
    assert detail["needsYou"][0]["agentName"] == "An agent"
    assert unknown_id not in (detail["reviewerName"] or "")
    assert unknown_id not in (detail["gate"]["reason"] or "")
    assert unknown_id not in (detail["needsYou"][0]["agentName"] or "")


def _read_ticket_status_and_latest_author(item_id: str) -> tuple[str, str]:
    from lens.domains.projects.action_items import _read_connection

    with _read_connection() as conn:
        row = conn.execute("SELECT status FROM action_items WHERE id = ?", (item_id,)).fetchone()
        upd = conn.execute(
            "SELECT author FROM action_item_updates WHERE item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
            (item_id,),
        ).fetchone()
    return (str(row[0]) if row else ""), (str(upd[0]) if upd else "")


def _merge_for_review(repo_root: Path, branch: str) -> None:
    """Land the branch before exercising pass-time closing and withdrawal."""
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-edit", branch)


def test_pass_closes_core_and_child_tickets_ignores_related_and_reopens_cleanly_on_withdraw(
    world: ChangesWorld, tmp_path: Path
):
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs

    repo_root = tmp_path / "pass-close-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    core = world.create_ticket(project_id, title="Core work item", status="in_review")
    child_todo = world.create_ticket(project_id, title="First child task", status="todo", parent_id=core.id)
    child_active = world.create_ticket(project_id, title="Second child task", status="in_progress", parent_id=core.id)
    child_done = world.create_ticket(project_id, title="Already finished child", status="done", parent_id=core.id)
    extra_ticket = world.create_ticket(project_id, title="Manually linked ticket", status="in_progress")
    commit_only = world.create_ticket(project_id, title="Named only in commit message", status="in_progress")
    related_ticket = world.create_ticket(project_id, title="Related board ticket", status="in_progress")

    # Link related_ticket via Action Board's real ticket-to-ticket relation command (not parent/child).
    from lens.domains.projects.action_item_associations import action_item_link_add_impl
    from lens.schemas import ActionItemLinkAddArgs

    asyncio.run(
        action_item_link_add_impl(
            ActionItemLinkAddArgs(
                source_item_id=core.id,
                target_item_id=related_ticket.id,
                kind="relates_to",
            ),
            world.app,
        )
    )

    branch_name = f"feat/{core.ref.lower().replace('-', '')}-close-core-builder"
    git(repo_root, "checkout", "-q", "-b", branch_name)
    (repo_root / "work.ts").write_text("export const done = true;\n", encoding="utf-8")
    git(repo_root, "add", "work.ts")
    git(repo_root, "commit", "-q", "-m", f"Implement feature ({commit_only.ref})", at=1_700_000_100)

    _merge_for_review(repo_root, branch_name)
    change_key = f"{repo_id}:branch:{branch_name}"
    world.run("activity.change_link_ticket", projectId=project_id, changeKey=change_key, ticketRef=extra_ticket.ref)

    # Preview button says beforehand what passing will close.
    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch_name)
    plan = detail["passPlan"]
    assert plan["coreStatus"] == "clear"
    assert plan["coreTicket"]["ref"] == core.ref
    assert plan["buttonLabel"] == f"Pass and close {core.ref} and 2 child tickets"
    assert [entry["ref"] for entry in plan["willClose"]] == [core.ref, child_todo.ref, child_active.ref]

    # Operator passes -> core and its two open children close; related/manual/commit-only stay untouched.
    passed = world.run(
        "activity.change_verdict",
        projectId=project_id,
        changeKey=change_key,
        verdict="pass", checklist=_ALL_PASS_CHECKLIST,
    )["verdict"]
    assert passed["verdict"] == "pass"
    assert [entry["ref"] for entry in passed["ticketEffects"]["closed"]] == [core.ref, child_todo.ref, child_active.ref]

    core_status, core_author = _read_ticket_status_and_latest_author(core.id)
    c1_status, c1_author = _read_ticket_status_and_latest_author(child_todo.id)
    c2_status, _ = _read_ticket_status_and_latest_author(child_active.id)
    assert core_status == "done" and core_author == "user"
    assert c1_status == "done" and c1_author == "user"
    assert c2_status == "done"
    assert _read_ticket_status_and_latest_author(child_done.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(extra_ticket.id)[0] == "in_progress"
    assert _read_ticket_status_and_latest_author(commit_only.id)[0] == "in_progress"
    assert _read_ticket_status_and_latest_author(related_ticket.id)[0] == "in_progress"

    # Somebody changes child_active meanwhile -> withdrawing must NOT overwrite it.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=child_active.id, patch={"status": "blocked"}, update_author="Coordinator"),
            world.app,
        )
    )

    withdrawn = world.run(
        "activity.change_verdict",
        projectId=project_id,
        changeKey=change_key,
        verdict="withdraw",
    )["verdict"]
    assert withdrawn["verdict"] == "withdrawn"
    assert [entry["ref"] for entry in withdrawn["ticketEffects"]["reopened"]] == [core.ref, child_todo.ref]
    assert [entry["ref"] for entry in withdrawn["ticketEffects"]["skipped"]] == [child_active.ref]

    # Core and child_todo returned to their exact prior states; child_active stayed blocked; child_done stayed done.
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(child_todo.id)[0] == "todo"
    assert _read_ticket_status_and_latest_author(child_active.id)[0] == "blocked"
    assert _read_ticket_status_and_latest_author(child_done.id)[0] == "done"


def test_pass_waits_for_last_unpassed_change_and_agent_pass_respects_board_refusal(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.projects import action_items
    from lens_activity.changes_store import ChangesStore

    monkeypatch.setattr(ChangesStore, "now_ms", lambda _self: 1_700_000_500_000)

    repo_root = tmp_path / "multi-change-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    core = world.create_ticket(project_id, title="Two-branch story", status="in_review")
    child_own_branch = world.create_ticket(project_id, title="Update mobile header", status="in_review", parent_id=core.id)
    child_plain = world.create_ticket(project_id, title="Refresh cache metrics", status="todo", parent_id=core.id)

    core_slug = core.ref.lower().replace("-", "")
    child_slug = child_own_branch.ref.lower().replace("-", "")

    # Branch 1 names core in branch name.
    branch_one = f"feat/{core_slug}-part-one-builder"
    git(repo_root, "checkout", "-q", "-b", branch_one)
    (repo_root / "one.ts").write_text("export const one = 1;\n", encoding="utf-8")
    git(repo_root, "add", "one.ts")
    git(repo_root, "commit", "-q", "-m", "Part one", at=1_700_000_100)

    # Branch 2 has a plain branch name, checked out in a linked worktree whose folder names core,
    # and is handed over for review so the Changes page classifies it as standing in Review.
    git(repo_root, "checkout", "-q", "main")
    wt_two = tmp_path / f"{core_slug}-part-two"
    git(repo_root, "worktree", "add", "-q", "-b", "plain-second-part", str(wt_two), "main")
    (wt_two / "two.ts").write_text("export const two = 2;\n", encoding="utf-8")
    git(wt_two, "add", "two.ts")
    git(wt_two, "commit", "-q", "-m", "Part two", at=1_700_000_200)
    ck_two = f"{repo_id}:branch:plain-second-part"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=ck_two, ready=True)

    # Child's own unpassed branch.
    branch_child = f"feat/{child_slug}-child-work-builder"
    git(repo_root, "checkout", "-q", "-b", branch_child)
    (repo_root / "child.ts").write_text("export const child = 1;\n", encoding="utf-8")
    git(repo_root, "add", "child.ts")
    git(repo_root, "commit", "-q", "-m", "Child work", at=1_700_000_300)
    git(repo_root, "checkout", "-q", "main")

    # Passing branch 1 keeps core open because branch 2 (via worktree) is still unpassed.
    detail_one = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch_one)
    assert detail_one["passPlan"]["buttonLabel"] == "Pass it"
    assert detail_one["passPlan"]["keptOpen"] == [
        {
            "ref": core.ref,
            "otherCount": 1,
            "passedCount": 1,
            "totalCount": 2,
            "stillToDo": None,
            "staleBranches": [],
            "message": f"{core.ref} stays open (1 of 2 changes passed)",
        }
    ]

    ck_one = f"{repo_id}:branch:{branch_one}"
    pass_one = world.run("activity.change_verdict", projectId=project_id, changeKey=ck_one, verdict="pass", checklist=_ALL_PASS_CHECKLIST)["verdict"]
    assert pass_one["ticketEffects"]["closed"] == []
    assert pass_one["ticketEffects"]["keptOpen"][0]["message"] == f"{core.ref} stays open (1 of 2 changes passed)"
    assert pass_one["ticketEffects"]["note"] == f"{core.ref} stays open (1 of 2 changes passed)"
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_progress"
    assert _read_ticket_status_and_latest_author(child_plain.id)[0] == "todo"

    _merge_for_review(repo_root, "plain-second-part")
    # Now branch 2 is the LAST unpassed change for core -> preview says it closes core and child_plain,
    # while child_own_branch stays open because of its own unpassed branch.
    detail_two = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch="plain-second-part")
    assert detail_two["passPlan"]["buttonLabel"] == f"Pass and close {core.ref} and 1 child ticket"
    assert detail_two["passPlan"]["keptOpen"] == [
        {
            "ref": child_own_branch.ref,
            "otherCount": 1,
            "passedCount": 1,
            "totalCount": 2,
            "stillToDo": None,
            "staleBranches": [],
            "message": f"{child_own_branch.ref} stays open (1 of 2 changes passed)",
        }
    ]

    # Reviewing agent fills the six fields and passes branch 2 -> closes core & child_plain with REVIEWER as author.
    world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_id,
        changeKey=ck_two,
        title="Finish second half",
        summary="Completes the second half of the story.",
        before="Only part one existed.",
        now="Both parts are complete.",
        importance="normal",
        tags=["Core"],
    )
    agent_pass = world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=ck_two,
        verdict="pass", checklist=_ALL_PASS_CHECKLIST,
    )["verdict"]
    assert [entry["ref"] for entry in agent_pass["ticketEffects"]["closed"]] == [core.ref, child_plain.ref]
    assert agent_pass["ticketEffects"]["keptOpen"][0]["ref"] == child_own_branch.ref
    core_status, core_author = _read_ticket_status_and_latest_author(core.id)
    assert core_status == "done" and core_author == REVIEWER.name
    assert _read_ticket_status_and_latest_author(child_plain.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(child_own_branch.id)[0] == "in_progress"

    # If Action Board refuses closing when child's own branch passes, the pass STILL counts and says what was not closed.
    _merge_for_review(repo_root, branch_child)
    ck_child = f"{repo_id}:branch:{branch_child}"

    async def _refuse_close(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("Done-check requires a recorded PASS and merge confirmation")

    with monkeypatch.context() as mp:
        mp.setattr(action_items, "action_item_update_impl", _refuse_close)
        refused_pass = world.run(
            "activity.change_verdict",
            projectId=project_id,
            changeKey=ck_child,
            verdict="pass", checklist=_ALL_PASS_CHECKLIST,
        )["verdict"]
    assert refused_pass["verdict"] == "pass"
    assert refused_pass["ticketEffects"]["closed"] == []
    assert refused_pass["ticketEffects"]["refused"] == [
        {
            "ref": child_own_branch.ref,
            "message": f"{child_own_branch.ref} was not closed. The board refused it.",
        }
    ]
    assert _read_ticket_status_and_latest_author(child_own_branch.id)[0] == "in_progress"


def test_stop_moves_only_core_ticket_to_in_progress_and_unclear_core_closes_nothing(
    world: ChangesWorld, tmp_path: Path
):
    repo_root = tmp_path / "stop-and-unclear-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    core = world.create_ticket(project_id, title="Reviewable ticket", status="in_review")
    child = world.create_ticket(project_id, title="Child stays todo", status="todo", parent_id=core.id)
    other = world.create_ticket(project_id, title="Second ticket", status="in_review")

    core_slug = core.ref.lower().replace("-", "")
    other_slug = other.ref.lower().replace("-", "")

    # 1. Stopping moves ONLY core ticket back to in_progress; child stays todo.
    br_core = f"feat/{core_slug}-stop-case-builder"
    git(repo_root, "checkout", "-q", "-b", br_core)
    (repo_root / "a.ts").write_text("export const a = 1;\n", encoding="utf-8")
    git(repo_root, "add", "a.ts")
    git(repo_root, "commit", "-q", "-m", "Add a", at=1_700_000_100)

    stopped = world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=f"{repo_id}:branch:{br_core}",
        verdict="stop",
        reason="Missing edge case check.",
    )["verdict"]
    assert stopped["verdict"] == "stop"
    assert stopped["ticketEffects"]["reopened"][0]["ref"] == core.ref
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_progress"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "todo"

    # 2. Branch with NO ticket closes nothing and says so.
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "checkout", "-q", "-b", "chore/plain-cleanup")
    (repo_root / "b.ts").write_text("export const b = 1;\n", encoding="utf-8")
    git(repo_root, "add", "b.ts")
    git(repo_root, "commit", "-q", "-m", "Cleanup", at=1_700_000_200)

    none_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch="chore/plain-cleanup")
    assert none_detail["passPlan"]["coreStatus"] == "none"
    assert none_detail["passPlan"]["buttonLabel"] == "Pass it"
    assert none_detail["passPlan"]["note"] == "No ticket belongs to this branch, so none closes."

    # 3. Branch naming SEVERAL tickets closes nothing and says so.
    git(repo_root, "checkout", "-q", "main")
    br_ambig = f"feat/{core_slug}-{other_slug}-combined"
    git(repo_root, "checkout", "-q", "-b", br_ambig)
    (repo_root / "c.ts").write_text("export const c = 1;\n", encoding="utf-8")
    git(repo_root, "add", "c.ts")
    git(repo_root, "commit", "-q", "-m", "Combined", at=1_700_000_300)

    ambig_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_ambig)
    assert ambig_detail["passPlan"]["coreStatus"] == "ambiguous"
    assert ambig_detail["passPlan"]["buttonLabel"] == "Pass it"
    assert ambig_detail["passPlan"]["note"] == f"Not clear which ticket this is for ({core.ref}, {other.ref}), so none closes."
    ambig_pass = world.run(
        "activity.change_verdict",
        projectId=project_id,
        changeKey=f"{repo_id}:branch:{br_ambig}",
        verdict="pass", checklist=_ALL_PASS_CHECKLIST,
    )["verdict"]
    assert ambig_pass["ticketEffects"]["closed"] == []
    assert _read_ticket_status_and_latest_author(other.id)[0] == "in_review"

    # 4. Stopping a branch whose ticket is in To do or Backlog leaves it untouched.
    todo_ticket = world.create_ticket(project_id, title="Not started ticket", status="todo")
    todo_slug = todo_ticket.ref.lower().replace("-", "")
    git(repo_root, "checkout", "-q", "main")
    br_todo = f"feat/{todo_slug}-early-draft-builder"
    git(repo_root, "checkout", "-q", "-b", br_todo)
    (repo_root / "d.ts").write_text("export const d = 1;\n", encoding="utf-8")
    git(repo_root, "add", "d.ts")
    git(repo_root, "commit", "-q", "-m", "Draft", at=1_700_000_400)
    world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=f"{repo_id}:branch:{br_todo}",
        verdict="stop",
        reason="Wait until ready.",
    )
    assert _read_ticket_status_and_latest_author(todo_ticket.id)[0] == "todo"


def test_in_progress_sibling_blocks_closing_while_older_and_stale_branches_do_not(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity.changes_store import ChangesStore

    eight_days_s = 8 * 24 * 60 * 60
    base_now_s = 1_700_000_500 + eight_days_s
    monkeypatch.setattr(ChangesStore, "now_ms", lambda _self: base_now_s * 1000)

    repo_root = tmp_path / "sibling-stage-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_600_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_700_000_000_000)

    ticket = world.create_ticket(project_id, title="Active feature ticket", status="in_progress")
    slug = ticket.ref.lower().replace("-", "")

    # Older branch from before enabledAt (no review activity) -> never counts or blocks.
    br_old = f"feat/{slug}-old-attempt-builder"
    git(repo_root, "checkout", "-q", "-b", br_old)
    (repo_root / "old.ts").write_text("export const old = 1;\n", encoding="utf-8")
    git(repo_root, "add", "old.ts")
    git(repo_root, "commit", "-q", "-m", "Old attempt", at=1_650_000_000)

    # Branch created after enabledAt with no commit for 8 days -> stale, only named, does not hold.
    git(repo_root, "checkout", "-q", "main")
    br_stale = f"feat/{slug}-stale-wip-builder"
    git(repo_root, "checkout", "-q", "-b", br_stale)
    (repo_root / "stale.ts").write_text("export const stale = 1;\n", encoding="utf-8")
    git(repo_root, "add", "stale.ts")
    git(repo_root, "commit", "-q", "-m", "Stale experiment", at=1_700_000_100)

    # Recent branch that is still In progress (2 days old) -> DOES hold the ticket open.
    git(repo_root, "checkout", "-q", "main")
    br_wip = f"feat/{slug}-wip-experiment-builder"
    git(repo_root, "checkout", "-q", "-b", br_wip)
    (repo_root / "wip.ts").write_text("export const wip = 1;\n", encoding="utf-8")
    git(repo_root, "add", "wip.ts")
    git(repo_root, "commit", "-q", "-m", "Recent experiment", at=base_now_s - 2 * 24 * 60 * 60)

    # Ready branch being reviewed and passed.
    git(repo_root, "checkout", "-q", "main")
    br_ready = f"feat/{slug}-ready-fix-builder"
    git(repo_root, "checkout", "-q", "-b", br_ready)
    (repo_root / "ready.ts").write_text("export const ready = 1;\n", encoding="utf-8")
    git(repo_root, "add", "ready.ts")
    git(repo_root, "commit", "-q", "-m", "Ready fix", at=base_now_s - 60)
    ck_ready = f"{repo_id}:branch:{br_ready}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=ck_ready, ready=True)

    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_ready)
    assert detail["passPlan"]["buttonLabel"] == "Pass it"
    assert detail["passPlan"]["keptOpen"][0]["otherCount"] == 1
    assert detail["passPlan"]["keptOpen"][0]["staleBranches"] == [br_stale]
    assert br_old not in detail["passPlan"]["note"]
    assert br_stale in detail["passPlan"]["note"]
    assert "1 of 2 changes passed" in detail["passPlan"]["note"]

    verdict = world.run("activity.change_verdict", projectId=project_id, changeKey=ck_ready, verdict="pass", checklist=_ALL_PASS_CHECKLIST)["verdict"]
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_progress"
    assert "1 of 2 changes passed" in verdict["ticketEffects"]["note"]
    assert br_stale in verdict["ticketEffects"]["note"]

    # Once the recent clock advances so br_wip is also older than 7 days, passing closes the ticket
    # while naming both stale branches (and still ignoring the pre-enabledAt older branch).
    monkeypatch.setattr(ChangesStore, "now_ms", lambda _self: (base_now_s + eight_days_s) * 1000)
    _merge_for_review(repo_root, br_ready)
    detail_after = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_ready)
    assert detail_after["passPlan"]["buttonLabel"] == f"Pass and close {ticket.ref}"
    assert detail_after["passPlan"]["keptOpen"] == []
    assert br_stale in detail_after["passPlan"]["note"]
    assert br_wip in detail_after["passPlan"]["note"]
    assert br_old not in detail_after["passPlan"]["note"]

    world.run("activity.change_verdict", projectId=project_id, changeKey=ck_ready, verdict="withdraw")
    world.run("activity.change_verdict", projectId=project_id, changeKey=ck_ready, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"


def test_branch_name_overrides_reused_worktree_folder_ticket(
    world: ChangesWorld, tmp_path: Path
):
    repo_root = tmp_path / "reused-wt-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    old_ticket = world.create_ticket(project_id, title="Previous folder ticket", status="in_review")
    new_ticket = world.create_ticket(project_id, title="Current branch ticket", status="in_review")
    old_slug = old_ticket.ref.lower().replace("-", "")
    new_slug = new_ticket.ref.lower().replace("-", "")

    # Folder still carries old_ticket's number, while the checked-out branch is for new_ticket.
    reused_wt = tmp_path / f"{old_slug}-reused-folder"
    br_new = f"feat/{new_slug}-actual-work-builder"
    git(repo_root, "worktree", "add", "-q", "-b", br_new, str(reused_wt), "main")
    (reused_wt / "work.ts").write_text("export const ok = 1;\n", encoding="utf-8")
    git(reused_wt, "add", "work.ts")
    git(reused_wt, "commit", "-q", "-m", "New work", at=1_700_000_100)

    _merge_for_review(repo_root, br_new)
    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_new)
    assert detail["passPlan"]["coreStatus"] == "clear"
    assert detail["passPlan"]["coreTicket"]["ref"] == new_ticket.ref
    assert detail["passPlan"]["buttonLabel"] == f"Pass and close {new_ticket.ref}"

    world.run("activity.change_verdict", projectId=project_id, changeKey=f"{repo_id}:branch:{br_new}", verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(new_ticket.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(old_ticket.id)[0] == "in_review"


def test_second_pass_and_pass_then_stop_preserve_and_restore_closed_tickets(
    world: ChangesWorld, tmp_path: Path
):
    repo_root = tmp_path / "repeat-pass-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    core = world.create_ticket(project_id, title="Story with child", status="in_review")
    child = world.create_ticket(project_id, title="Followup child task", status="todo", parent_id=core.id)
    slug = core.ref.lower().replace("-", "")
    br = f"feat/{slug}-repeat-pass-builder"
    git(repo_root, "checkout", "-q", "-b", br)
    (repo_root / "work.ts").write_text("export const x = 1;\n", encoding="utf-8")
    git(repo_root, "add", "work.ts")
    git(repo_root, "commit", "-q", "-m", "Work", at=1_700_000_100)
    _merge_for_review(repo_root, br)
    ck = f"{repo_id}:branch:{br}"

    # 1. First pass closes core and child; second pass by same reviewer keeps both in closed list.
    world.run("activity.change_verdict", projectId=project_id, changeKey=ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    second = world.run("activity.change_verdict", projectId=project_id, changeKey=ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)["verdict"]
    assert [e["ref"] for e in second["ticketEffects"]["closed"]] == [core.ref, child.ref]

    # Withdrawing after the second pass still reopens both.
    world.run("activity.change_verdict", projectId=project_id, changeKey=ck, verdict="withdraw")
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "todo"

    # 2. Pass, then stop by the same reviewer: child is restored to todo and core moves to in_progress.
    world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_id,
        changeKey=ck,
        title="Repeat pass check",
        summary="Checks repeat pass and stop behavior.",
        before="Old.",
        now="New.",
        importance="normal",
        tags=["Review"],
    )
    world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(core.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "done"

    world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=ck,
        verdict="stop",
        reason="Found a regression.",
    )
    assert _read_ticket_status_and_latest_author(child.id)[0] == "todo"
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_progress"


def test_two_reviewers_pass_transfer_on_withdraw_and_stop_blocks_pass_closing(
    world: ChangesWorld, tmp_path: Path
):
    repo_root = tmp_path / "two-reviewers-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    core = world.create_ticket(project_id, title="Two reviewer story", status="in_review")
    child = world.create_ticket(project_id, title="Two reviewer child", status="todo", parent_id=core.id)
    slug = core.ref.lower().replace("-", "")
    br = f"feat/{slug}-two-reviewers-builder"
    git(repo_root, "checkout", "-q", "-b", br)
    (repo_root / "work.ts").write_text("export const ok = 1;\n", encoding="utf-8")
    git(repo_root, "add", "work.ts")
    git(repo_root, "commit", "-q", "-m", "Work", at=1_700_000_100)
    _merge_for_review(repo_root, br)
    ck = f"{repo_id}:branch:{br}"

    world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_id,
        changeKey=ck,
        title="Two reviewer change",
        summary="Tests two reviewers passing and withdrawing.",
        before="Old.",
        now="New.",
        importance="normal",
        tags=["Review"],
    )

    # 1. Reviewer 1 passes (closes core + child), then operator also passes.
    world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    world.run("activity.change_verdict", projectId=project_id, changeKey=ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(core.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "done"

    # Reviewer 1 withdraws while operator's pass still stands -> nothing reopens; closed list transfers to operator.
    world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=ck, verdict="withdraw")
    assert _read_ticket_status_and_latest_author(core.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "done"

    # Operator withdraws last standing pass -> both reopen to their prior states!
    world.run("activity.change_verdict", projectId=project_id, changeKey=ck, verdict="withdraw")
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "todo"

    # 2. Reviewer 1 stops -> operator sees "Pass it" (closes nothing) and passing closes nothing while stop stands.
    world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=ck,
        verdict="stop",
        reason="Needs another check.",
    )
    # Move core back to in_review so we can prove operator pass won't close it while stop stands.
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs

    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=core.id, patch={"status": "in_review"}, update_author="user"),
            world.app,
        )
    )
    blocked_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br)
    assert blocked_detail["passPlan"]["buttonLabel"] == "Pass it"
    assert blocked_detail["passPlan"]["note"] == "This change is still stopped, so no ticket closes."

    blocked_pass = world.run("activity.change_verdict", projectId=project_id, changeKey=ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)["verdict"]
    assert blocked_pass["ticketEffects"]["closed"] == []
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "todo"


def test_planning_failure_never_breaks_detail_page_or_verdict(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity import ticket_closing

    repo_root = tmp_path / "plan-error-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Resilient ticket", status="in_review")
    slug = ticket.ref.lower().replace("-", "")
    br = f"feat/{slug}-resilient-builder"
    git(repo_root, "checkout", "-q", "-b", br)
    (repo_root / "work.ts").write_text("export const ok = 1;\n", encoding="utf-8")
    git(repo_root, "add", "work.ts")
    git(repo_root, "commit", "-q", "-m", "Work", at=1_700_000_100)
    ck = f"{repo_id}:branch:{br}"

    def _boom(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("sqlite busy secret detail")

    with monkeypatch.context() as mp:
        mp.setattr(ticket_closing, "plan_pass_ticket_closing", _boom)
        detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br)
        assert detail["passPlan"] is None

        passed = world.run("activity.change_verdict", projectId=project_id, changeKey=ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)["verdict"]
        assert passed["verdict"] == "pass"
        assert passed["ticketEffects"]["closed"] == []
        assert passed["ticketEffects"]["note"] == "No ticket was closed. The board could not be read."
        assert "sqlite busy" not in (passed["ticketEffects"]["note"] or "")


def test_named_reviewer_gate_restricts_other_agents_but_always_allows_person(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.projects import action_items
    from lens.plugin.tools import PluginToolError
    from lens.schemas import ActionItemUpdateArgs

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    other_agent = PluginToolCaller(agent_id="a_s_other_agent", name="Observer")

    repo = init_sample_repo(tmp_path / "named-reviewer-gate-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Named reviewer check", status="in_progress")
    world.link_commit_attribution(
        ticket.id, to_type="branch", to_ref=repo["wip_branch"], agent_id=MAKER.agent_id, agent_name=MAKER.name
    )
    change_key = f"{repo_id}:branch:{repo['wip_branch']}"

    # 1. With a reviewer named on the ticket, another non-builder agent is refused on explain, pass, and stop.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"status": "in_review", "reviewerId": REVIEWER.name}),
            world.app,
        )
    )
    with pytest.raises(PluginToolError, match="named to review"):
        world.tool(
            "activity__change_explain",
            other_agent,
            projectId=project_id,
            changeKey=change_key,
            title="Unauthorized",
            summary="Should fail.",
            before="Old",
            now="New",
            importance="normal",
            tags=["Check"],
        )
    with pytest.raises(PluginToolError, match="named to review"):
        world.tool(
            "activity__change_verdict",
            other_agent,
            projectId=project_id,
            changeKey=change_key,
            verdict="stop",
            reason="Not my review.",
        )

    # Named reviewer succeeds on explain; other_agent is still refused on pass.
    world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        title="Checked by named reviewer",
        summary="Verified by the assigned reviewer.",
        before="Old.",
        now="New.",
        importance="normal",
        tags=["Review"],
    )
    with pytest.raises(PluginToolError, match="named to review"):
        world.tool(
            "activity__change_verdict",
            other_agent,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass", checklist=_ALL_PASS_CHECKLIST,
        )

    # The person (operator) always may pass even while an agent reviewer is named.
    op_pass = world.run("activity.change_verdict", projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)["verdict"]
    assert op_pass["verdict"] == "pass"
    world.run("activity.change_verdict", projectId=project_id, changeKey=change_key, verdict="withdraw")

    # Named reviewer succeeds on pass.
    rev_pass = world.tool(
        "activity__change_verdict", REVIEWER, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST
    )["verdict"]
    assert rev_pass["verdict"] == "pass"

    # 2. When nobody is named, any non-builder agent may explain and pass.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"status": "in_review", "reviewerId": ""}),
            world.app,
        )
    )
    world.tool(
        "activity__change_explain",
        other_agent,
        projectId=project_id,
        changeKey=change_key,
        title="Unassigned review allowed",
        summary="Any non-builder agent may review when no reviewer is named.",
        before="Old.",
        now="New.",
        importance="light",
        tags=["Open"],
    )
    open_pass = world.tool(
        "activity__change_verdict", other_agent, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST
    )["verdict"]
    assert open_pass["verdict"] == "pass"


def test_agent_stop_rejects_caller_comment_count_and_verifies_real_comment(
    world: ChangesWorld, tmp_path: Path
):
    from lens.domains.comments.threads import comment_entry_append_impl, comment_thread_open_impl
    from lens.plugin.tools import PluginToolError
    from lens.schemas import CommentEntryAppendArgs, CommentThreadOpenArgs

    repo = init_sample_repo(tmp_path / "agent-stop-comment-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    change_key = f"{repo_id}:branch:{repo['wip_branch']}"

    # 1. Supplying caller commentCount is rejected at the tool boundary, and empty stop is rejected by the service.
    with pytest.raises(PluginToolError, match="undeclared property"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="stop",
            commentCount=5,
        )
    with pytest.raises(PluginToolError, match="reason or cite an open comment"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="stop",
        )
    with pytest.raises(ValueError, match="comment"):
        world.run(
            "activity.change_verdict",
            projectId=project_id,
            changeKey=change_key,
            verdict="stop",
            commentCount=5,
        )

    # 2. Supplying a non-existent commentId is refused.
    with pytest.raises(PluginToolError, match="existing open comment"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="stop",
            commentId="th_does_not_exist",
        )

    # 2b. Supplying a real comment that belongs to ANOTHER change is refused.
    wip_file = str(repo["root"] / "draft.py")
    foreign_thread = asyncio.run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(
                subject={
                    "kind": "file",
                    "v": 1,
                    "path": wip_file,
                    "startLine": 1,
                    "endLine": 1,
                    "block": "code",
                    "anchor": "DRAFT = True",
                    "projectId": project_id,
                    "revision": {"commit": repo["outer_merge"], "branch": "feature-main"},
                }
            ),
            world.app,
        )
    )
    asyncio.run(
        comment_entry_append_impl(
            CommentEntryAppendArgs(
                thread_id=foreign_thread.id,
                kind="note",
                body="Comment on an unrelated change.",
            ),
            world.app,
        )
    )
    with pytest.raises(PluginToolError, match="another change"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="stop",
            commentId=foreign_thread.id,
        )

    # 3. Supplying a real open comment written by the reviewer on this change succeeds with server-counted commentCount=1.
    opened_thread = asyncio.run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(
                subject={
                    "kind": "file",
                    "v": 1,
                    "path": wip_file,
                    "startLine": 1,
                    "endLine": 1,
                    "block": "code",
                    "anchor": "DRAFT = True",
                    "projectId": project_id,
                    "revision": {"commit": repo["wip_oid"], "branch": repo["wip_branch"]},
                }
            ),
            world.app,
        )
    )
    asyncio.run(
        comment_entry_append_impl(
            CommentEntryAppendArgs(
                thread_id=opened_thread.id,
                kind="note",
                body="This path drops errors silently.",
                author={"id": REVIEWER.agent_id, "label": REVIEWER.name},
            ),
            world.app,
        )
    )
    stopped_with_comment = world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        verdict="stop",
        commentId=opened_thread.id,
    )["verdict"]
    assert stopped_with_comment["verdict"] == "stop"
    assert stopped_with_comment["commentId"] == opened_thread.id
    assert stopped_with_comment["commentCount"] == 1

    # 4. Supplying a reason succeeds with server-counted commentCount=0.
    stopped_with_reason = world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        verdict="stop",
        reason="Missing guard on empty input.",
    )["verdict"]
    assert stopped_with_reason["verdict"] == "stop"
    assert stopped_with_reason["commentId"] is None
    assert stopped_with_reason["commentCount"] == 0


def test_ticket_without_project_gets_review_message_link_and_shows_reviewer_on_change(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    repo_root = tmp_path / "projectless-ticket-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    # Create a ticket with NO project (empty project_id).
    ticket = world.create_ticket("", title="Unscoped board ticket", status="in_progress")
    slug = ticket.ref.lower().replace("-", "")
    branch_name = f"feat/{slug}-projectless-builder"
    git(repo_root, "checkout", "-q", "-b", branch_name)
    (repo_root / "work.ts").write_text("export const x = 1;\n", encoding="utf-8")
    git(repo_root, "add", "work.ts")
    git(repo_root, "commit", "-q", "-m", "Work on projectless ticket", at=1_700_000_100)

    # Move the projectless ticket to in_review naming REVIEWER.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket.id,
                patch={"status": "in_review", "reviewerId": REVIEWER.name},
                update_author="Coordinator",
            ),
            world.app,
        )
    )

    now_ms = int(time.time() * 1000)
    for ev in board_store.list_events(item_id=ticket.id):
        board_hooks.process_event(ev, now_ms=now_ms)
    delivered: list[dict[str, Any]] = []
    board_hooks.flush_due_intents(
        sender=lambda recipient_id, body, **kw: delivered.append({"to": recipient_id, "body": body}) or "m_1",
        now_ms=now_ms + 60_000,
        route_non_urgent_to_inbox=False,
    )

    expected_link = f"lens://project/{project_id}/change/{repo_id}/branch/{branch_name}"
    rev_msgs = [m for m in delivered if m["to"] == REVIEWER.name]
    assert len(rev_msgs) == 1
    assert expected_link in rev_msgs[0]["body"]
    assert "activity__change_explain" in rev_msgs[0]["body"]

    # Before merge the named reviewer can pass without closing the ticket.
    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch_name)
    assert detail["reviewerName"] == REVIEWER.name
    assert detail["gate"]["reason"] == f"Waiting for {REVIEWER.name}"
    assert detail["passPlan"]["willClose"] == []
    _merge_for_review(repo_root, branch_name)
    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch_name)
    assert detail["passPlan"]["buttonLabel"] == f"Pass and close {ticket.ref}"

    world.run(
        "activity.change_verdict",
        projectId=project_id,
        changeKey=f"{repo_id}:branch:{branch_name}",
        verdict="pass", checklist=_ALL_PASS_CHECKLIST,
    )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"


def test_named_reviewer_matches_only_by_id_when_id_known_and_refuses_ambiguous_name(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.plugin.tools import PluginToolCaller, PluginToolError

    repo = init_sample_repo(tmp_path / "strict-reviewer-id-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    change_key = f"{repo_id}:branch:{repo['wip_branch']}"
    rev_one = PluginToolCaller(agent_id="a_s_auditor_one", name="Auditor")
    rev_impostor = PluginToolCaller(agent_id="a_s_auditor_two", name="Auditor")

    live_both = {
        "a_s_auditor_one": ("Auditor", "seed-1"),
        "a_s_auditor_two": ("Auditor", "seed-2"),
    }

    async def _fake_live_both(_app: object) -> dict[str, tuple[str, str]]:
        return live_both

    # 1. Reviewer named by explicit id: same name with a different id MUST be refused.
    with monkeypatch.context() as mp:
        mp.setattr("lens_activity.backend._live_nexus_agents", _fake_live_both)
        world.run(
            "activity.change_assign",
            projectId=project_id,
            changeKey=change_key,
            role="reviewer",
            agentId=rev_one.agent_id,
        )
        with pytest.raises(PluginToolError, match="named to review"):
            world.tool(
                "activity__change_explain",
                rev_impostor,
                projectId=project_id,
                changeKey=change_key,
                title="Impostor title",
                summary="Impostor summary.",
                before="Before.",
                now="Now.",
                importance="normal",
                tags=["review"],
            )
        with pytest.raises(PluginToolError, match="named to review"):
            world.tool(
                "activity__change_verdict",
                rev_impostor,
                projectId=project_id,
                changeKey=change_key,
                verdict="stop",
                reason="Impostor stop.",
            )
        # Real reviewer with matching id succeeds.
        world.tool(
            "activity__change_explain",
            rev_one,
            projectId=project_id,
            changeKey=change_key,
            title="Verified title",
            summary="Verified summary.",
            before="Before.",
            now="Now.",
            importance="normal",
            tags=["review"],
        )

    # 2. Legacy plain-name reviewer (no id) when TWO live agents share that name: BOTH are refused.
    from lens_activity.changes_store import ChangeNote, CHANGES_STORE, _record_key

    rec_id = _record_key("note", project_id, change_key)
    with world.data.transaction(store=CHANGES_STORE) as tx:
        col = tx.collection(ChangeNote)
        stored = col.get(rec_id)
        assert stored is not None
        col.update(rec_id, expected_revision=stored.revision, reviewer_id=None, reviewer_name="Auditor")
    with monkeypatch.context() as mp:
        mp.setattr("lens_activity.backend._live_nexus_agents", _fake_live_both)
        for caller in (rev_one, rev_impostor):
            with pytest.raises(PluginToolError, match="named to review"):
                world.tool(
                    "activity__change_verdict",
                    caller,
                    projectId=project_id,
                    changeKey=change_key,
                    verdict="pass", checklist=_ALL_PASS_CHECKLIST,
                )

    # 3. Plain name only when EXACTLY ONE live agent has that name: that agent succeeds, other id refused.
    async def _fake_live_one(_app: object) -> dict[str, tuple[str, str]]:
        return {"a_s_auditor_one": ("Auditor", "seed-1")}

    with monkeypatch.context() as mp:
        mp.setattr("lens_activity.backend._live_nexus_agents", _fake_live_one)
        with pytest.raises(PluginToolError, match="named to review"):
            world.tool(
                "activity__change_verdict",
                rev_impostor,
                projectId=project_id,
                changeKey=change_key,
                verdict="pass", checklist=_ALL_PASS_CHECKLIST,
            )
        passed = world.tool(
            "activity__change_verdict",
            rev_one,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass", checklist=_ALL_PASS_CHECKLIST,
        )["verdict"]
        assert passed["verdict"] == "pass"


def test_reassigned_reviewer_invalidates_former_pass_and_stop_while_keeping_them_readable(
    world: ChangesWorld, tmp_path: Path
):
    from lens.plugin.tools import PluginToolCaller

    repo = init_sample_repo(tmp_path / "reassigned-reviewer-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    change_key = f"{repo_id}:branch:{repo['wip_branch']}"
    rev_a = PluginToolCaller(agent_id="a_s_rev_a", name="ReviewerA")
    rev_b = PluginToolCaller(agent_id="a_s_rev_b", name="ReviewerB")
    world.live_agents = {
        rev_a.agent_id: (rev_a.name, "seed-a"),
        rev_b.agent_id: (rev_b.name, "seed-b"),
    }

    # Reviewer A explains and passes the change -> gate passes Review.
    world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=change_key,
        role="reviewer",
        agentId=rev_a.agent_id,
    )
    world.tool(
        "activity__change_explain",
        rev_a,
        projectId=project_id,
        changeKey=change_key,
        title="Draft change",
        summary="Summary of draft.",
        before="Before.",
        now="Now.",
        importance="normal",
        tags=["draft"],
    )
    world.tool("activity__change_verdict", rev_a, projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    passed_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert "review" in passed_detail["gate"]["passedGateIds"]

    # Naming Reviewer B invalidates Reviewer A's pass in the gate, but keeps it readable marked fromBefore.
    world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=change_key,
        role="reviewer",
        agentId=rev_b.agent_id,
    )
    reassigned = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert reassigned["gate"]["gateId"] == "review"
    assert "review" not in reassigned["gate"]["passedGateIds"]
    assert reassigned["gate"]["reason"] == "Waiting for ReviewerB"
    former_pass = next(v for v in reassigned["verdicts"] if v["actorId"] == rev_a.agent_id)
    assert former_pass["verdict"] == "pass"
    assert former_pass.get("fromBefore") is True

    # Now switch back to A, let A stop the change, then switch to B -> A's stop no longer holds the change.
    world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=change_key,
        role="reviewer",
        agentId=rev_a.agent_id,
    )
    world.tool(
        "activity__change_verdict",
        rev_a,
        projectId=project_id,
        changeKey=change_key,
        verdict="stop",
        reason="Missing edge test.",
    )
    stopped = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert stopped["gate"]["stopped"] is True

    world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=change_key,
        role="reviewer",
        agentId=rev_b.agent_id,
    )
    unheld = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert unheld["gate"]["stopped"] is False
    assert unheld["gate"]["gateId"] == "review"
    assert unheld["gate"]["reason"] == "Waiting for ReviewerB"
    assert "no longer holds" in (unheld["gate"].get("formerStopNote") or "").lower()
    former_stop = next(v for v in unheld["verdicts"] if v["actorId"] == rev_a.agent_id)
    assert former_stop["verdict"] == "stop"
    assert former_stop.get("fromBefore") is True

    # The operator's pass ALWAYS counts even while Reviewer B is named.
    world.run("activity.change_verdict", projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    op_passed = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=repo["wip_branch"])
    assert "review" in op_passed["gate"]["passedGateIds"]


def test_ticket_closing_uses_same_review_pass_rule_on_reassigned_reviewer(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.plugin.tools import PluginToolCaller
    from lens_activity.changes_store import ChangesStore

    monkeypatch.setattr(ChangesStore, "now_ms", lambda _self: 1_700_000_500_000)

    repo_root = tmp_path / "closing-reassigned-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const base = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Dual branch ticket", status="in_review")
    slug = ticket.ref.lower().replace("-", "")
    br_one = f"feat/{slug}-first-part-builder"
    br_two = f"feat/{slug}-second-part-builder"
    git(repo_root, "checkout", "-q", "-b", br_one)
    (repo_root / "one.ts").write_text("export const one = 1;\n", encoding="utf-8")
    git(repo_root, "add", "one.ts")
    git(repo_root, "commit", "-q", "-m", "Part one", at=1_700_000_100)

    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "checkout", "-q", "-b", br_two)
    (repo_root / "two.ts").write_text("export const two = 2;\n", encoding="utf-8")
    git(repo_root, "add", "two.ts")
    git(repo_root, "commit", "-q", "-m", "Part two", at=1_700_000_200)
    git(repo_root, "checkout", "-q", "main")

    ck_one = f"{repo_id}:branch:{br_one}"
    ck_two = f"{repo_id}:branch:{br_two}"
    rev_a = PluginToolCaller(agent_id="a_s_rev_a", name="ReviewerA")
    rev_b = PluginToolCaller(agent_id="a_s_rev_b", name="ReviewerB")
    world.live_agents = {
        rev_a.agent_id: (rev_a.name, "seed-a"),
        rev_b.agent_id: (rev_b.name, "seed-b"),
    }

    # Reviewer A passes branch 1 -> ticket stays open while branch 2 is still in review.
    world.run("activity.change_assign", projectId=project_id, changeKey=ck_one, role="reviewer", agentId=rev_a.agent_id)
    world.tool(
        "activity__change_explain",
        rev_a,
        projectId=project_id,
        changeKey=ck_one,
        title="Part one",
        summary="Part one summary.",
        before="Before.",
        now="Now.",
        importance="normal",
        tags=["part"],
    )
    world.tool("activity__change_verdict", rev_a, projectId=project_id, changeKey=ck_one, verdict="pass", checklist=_ALL_PASS_CHECKLIST)

    # Now reassign branch 1 to Reviewer B -> Reviewer A's pass no longer counts!
    world.run("activity.change_assign", projectId=project_id, changeKey=ck_one, role="reviewer", agentId=rev_b.agent_id)

    # Preview on branch 2 must report ticket stays open because branch 1 no longer stands passed.
    detail_two = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_two)
    assert detail_two["passPlan"]["buttonLabel"] == "Pass it"
    assert any(item["ref"] == ticket.ref for item in detail_two["passPlan"]["keptOpen"])

    # Passing branch 2 must NOT close the ticket while branch 1 awaits Reviewer B; it moves to in_progress.
    world.run("activity.change_verdict", projectId=project_id, changeKey=ck_two, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_progress"

    _merge_for_review(repo_root, br_one)
    # Once Reviewer B passes branch 1, the ticket closes cleanly.
    world.tool("activity__change_verdict", rev_b, projectId=project_id, changeKey=ck_one, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"


def test_other_unpassed_or_stopped_merge_keeps_ticket_open_in_preview_and_closing(
    world: ChangesWorld, tmp_path: Path
):
    repo_root = tmp_path / "merge-blocks-close-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const base = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    ticket = world.create_ticket(project_id, title="Merge and branch ticket", status="in_review")
    slug = ticket.ref.lower().replace("-", "")

    # 1. Historical merge BEFORE enabledAt (should NOT block closing).
    br_old = f"feat/{slug}-historical-part-builder"
    git(repo_root, "checkout", "-q", "-b", br_old)
    (repo_root / "old.ts").write_text("export const old = 1;\n", encoding="utf-8")
    git(repo_root, "add", "old.ts")
    git(repo_root, "commit", "-q", "-m", "Historical part", at=1_700_000_050)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_old}'", br_old, at=1_700_000_060)
    git(repo_root, "branch", "-D", "-q", br_old)

    # Switch Changes on AFTER the historical merge.
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_700_000_100_000)

    # 2. Active merge AFTER enabledAt standing in Review (unpassed).
    br_active_merge = f"feat/{slug}-merged-part-builder"
    git(repo_root, "checkout", "-q", "-b", br_active_merge)
    (repo_root / "merged.ts").write_text("export const merged = 1;\n", encoding="utf-8")
    git(repo_root, "add", "merged.ts")
    git(repo_root, "commit", "-q", "-m", "Active merged part", at=1_700_000_200)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_active_merge}'", br_active_merge, at=1_700_000_250)
    merge_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_active_merge)
    merge_ck = f"{repo_id}:merge:{merge_oid}"

    # 3. Unmerged branch for the same ticket.
    br_open = f"feat/{slug}-followup-part-builder"
    git(repo_root, "checkout", "-q", "-b", br_open)
    (repo_root / "followup.ts").write_text("export const followup = 1;\n", encoding="utf-8")
    git(repo_root, "add", "followup.ts")
    git(repo_root, "commit", "-q", "-m", "Followup branch", at=1_700_000_300)
    git(repo_root, "checkout", "-q", "main")
    open_ck = f"{repo_id}:branch:{br_open}"

    # A clean merge counts under Released (and does not block closing the open branch once it passes).
    # Stopping the active merge keeps the ticket open in both preview and passing.
    world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=merge_ck,
        verdict="stop",
        reason="Regression in merged code.",
    )
    detail_stopped = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_open)
    assert detail_stopped["passPlan"]["buttonLabel"] == "Pass it"
    assert detail_stopped["passPlan"]["keptOpen"][0]["ref"] == ticket.ref
    assert detail_stopped["passPlan"]["keptOpen"][0]["otherCount"] == 1

    # Passing the open branch must keep the ticket open (stayed in_progress from the stop) while the stopped merge holds it.
    world.run("activity.change_verdict", projectId=project_id, changeKey=open_ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_progress"
    world.run("activity.change_verdict", projectId=project_id, changeKey=open_ck, verdict="withdraw")

    # Passing the active merge while REVIEWER's stop still stands does not clear it; withdrawing the stop does.
    world.run("activity.change_verdict", projectId=project_id, changeKey=merge_ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=merge_ck, verdict="withdraw")

    _merge_for_review(repo_root, br_open)
    detail_clear = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_open)
    assert detail_clear["passPlan"]["buttonLabel"] == f"Pass and close {ticket.ref}"
    assert detail_clear["passPlan"]["keptOpen"] == []

    world.run("activity.change_verdict", projectId=project_id, changeKey=open_ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"


def test_merge_only_ticket_reference_preserves_reviewer_and_gate_enforcement(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.projects import action_items
    from lens.plugin.tools import PluginToolCaller, PluginToolError
    from lens.schemas import ActionItemUpdateArgs

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    repo_root = tmp_path / "merge-only-reviewer-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const base = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    other_project_id, _ = world.create_project_with_repo(tmp_path / "other-proj", name="Other Project", label="other")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    rev_a = PluginToolCaller(agent_id="a_s_merge_rev_a", name="MergeRevA")
    rev_b = PluginToolCaller(agent_id="a_s_merge_rev_b", name="MergeRevB")

    # Case 1: Ticket referenced ONLY through the merge subject (branch deleted, no board_links).
    ticket_one = world.create_ticket(project_id, title="Merge subject only ticket", status="in_progress")
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket_one.id,
                patch={"status": "in_review", "reviewerId": rev_a.agent_id},
                update_author="Coordinator",
            ),
            world.app,
        )
    )
    slug_one = ticket_one.ref.lower().replace("-", "")
    br_one = f"feat/{slug_one}-merge-only-builder"
    git(repo_root, "checkout", "-q", "-b", br_one)
    (repo_root / "m1.ts").write_text("export const m1 = 1;\n", encoding="utf-8")
    git(repo_root, "add", "m1.ts")
    git(repo_root, "commit", "-q", "-m", "Work one", at=1_700_000_100)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_one}'", br_one, at=1_700_000_120)
    merge_one_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_one)
    merge_one_ck = f"{repo_id}:merge:{merge_one_oid}"

    live_map = {
        rev_a.agent_id: (rev_a.name, "seed-a"),
        rev_b.agent_id: (rev_b.name, "seed-b"),
    }

    async def _fake_live(_app: object) -> dict[str, tuple[str, str]]:
        return live_map

    with monkeypatch.context() as mp:
        mp.setattr("lens_activity.backend._live_nexus_agents", _fake_live)
        detail_one = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=merge_one_oid)
        assert detail_one["reviewerId"] == rev_a.agent_id
        assert detail_one["reviewerName"] == rev_a.name
        assert detail_one["gate"]["gateId"] == "done"
        with pytest.raises(PluginToolError, match="named to review"):
            world.tool(
                "activity__change_explain",
                rev_b,
                projectId=project_id,
                changeKey=merge_one_ck,
                title="Wrong reviewer",
                summary="Wrong.",
                before="Before.",
                now="Now.",
                importance="normal",
                tags=["review"],
            )

    # Case 2: Ticket in ANOTHER project linked ONLY through a merge_commit board_link.
    ticket_two = world.create_ticket(other_project_id, title="Cross project merge link ticket", status="in_progress")
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket_two.id,
                patch={"status": "in_review", "reviewerId": rev_a.agent_id},
                update_author="Coordinator",
            ),
            world.app,
        )
    )
    git(repo_root, "checkout", "-q", "-b", "plain-merge-branch")
    (repo_root / "m2.ts").write_text("export const m2 = 2;\n", encoding="utf-8")
    git(repo_root, "add", "m2.ts")
    git(repo_root, "commit", "-q", "-m", "Work two", at=1_700_000_200)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", "Merge plain work", "plain-merge-branch", at=1_700_000_220)
    merge_two_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", "plain-merge-branch")
    world.link_commit_attribution(
        ticket_two.id,
        to_type="merge_commit",
        to_ref=merge_two_oid,
        agent_id="a_s_maker",
        agent_name="Maker",
    )

    with monkeypatch.context() as mp:
        mp.setattr("lens_activity.backend._live_nexus_agents", _fake_live)
        detail_two = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=merge_two_oid)
        assert detail_two["reviewerId"] == rev_a.agent_id
        assert detail_two["reviewerName"] == rev_a.name
        assert detail_two["gate"]["gateId"] == "done"


def test_stopped_merge_beyond_100_merges_still_blocks_ticket_closing(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity.changes_store import ChangesStore

    monkeypatch.setattr(ChangesStore, "now_ms", lambda _self: 1_700_006_000_000)

    repo_root = tmp_path / "many-merges-stop-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const base = 0;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Long-running ticket", status="in_review")
    slug = ticket.ref.lower().replace("-", "")

    # Create 102 merges for this ticket: the oldest one (102nd back, past 100!) is stopped;
    # the newer 101 are passed.
    oldest_merge_oid = ""
    for idx in range(102):
        br = f"feat/{slug}-part-{idx}-builder"
        git(repo_root, "checkout", "-q", "-b", br)
        git(repo_root, "commit", "-q", "--allow-empty", "-m", f"Part {idx}", at=1_700_001_000 + idx * 10)
        git(repo_root, "checkout", "-q", "main")
        git(
            repo_root,
            "merge",
            "-q",
            "--no-ff",
            "-m",
            f"Merge branch '{br}'",
            br,
            at=1_700_001_005 + idx * 10,
        )
        m_oid = git(repo_root, "rev-parse", "HEAD")
        git(repo_root, "branch", "-D", "-q", br)
        m_ck = f"{repo_id}:merge:{m_oid}"
        if idx == 0:
            oldest_merge_oid = m_oid
            world.tool(
                "activity__change_verdict",
                REVIEWER,
                projectId=project_id,
                changeKey=m_ck,
                verdict="stop",
                reason="Oldest merge still stopped.",
            )
        else:
            world.run("activity.change_verdict", projectId=project_id, changeKey=m_ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)

    # Open branch for the same ticket.
    br_open = f"feat/{slug}-final-branch-builder"
    git(repo_root, "checkout", "-q", "-b", br_open)
    git(repo_root, "commit", "-q", "--allow-empty", "-m", "Final branch", at=1_700_005_000)
    git(repo_root, "checkout", "-q", "main")
    open_ck = f"{repo_id}:branch:{br_open}"

    # Preview and pass MUST find the stopped merge 102 merges deep and keep the ticket open.
    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_open)
    assert detail["passPlan"]["buttonLabel"] == "Pass it"
    assert detail["passPlan"]["keptOpen"][0]["ref"] == ticket.ref
    assert detail["passPlan"]["keptOpen"][0]["otherCount"] == 1

    world.run("activity.change_verdict", projectId=project_id, changeKey=open_ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    # Stopping merge #0 moved the ticket to in_progress, and passing open_ck must NOT close it.
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_progress"
    world.run("activity.change_verdict", projectId=project_id, changeKey=open_ck, verdict="withdraw")

    # Clearing the stop and passing the 102nd merge unblocks closing.
    oldest_ck = f"{repo_id}:merge:{oldest_merge_oid}"
    world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=oldest_ck, verdict="withdraw")
    world.run("activity.change_verdict", projectId=project_id, changeKey=oldest_ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)

    _merge_for_review(repo_root, br_open)
    detail_clear = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_open)
    assert detail_clear["passPlan"]["buttonLabel"] == f"Pass and close {ticket.ref}"
    world.run("activity.change_verdict", projectId=project_id, changeKey=open_ck, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"

















def test_a_change_says_what_runs_already_and_when_its_explanation_is_old(world: ChangesWorld, tmp_path: Path, monkeypatch):
    import lens_activity.changes_service as service_module

    repo_root = tmp_path / "words-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")

    def commit(name: str, at: int) -> str:
        (repo_root / f"{name}.txt").write_text(f"{name}\n", encoding="utf-8")
        git(repo_root, "add", f"{name}.txt")
        git(repo_root, "commit", "-q", "-m", f"Add {name}", at=at)
        return git(repo_root, "rev-parse", "HEAD")

    base = commit("base", 1_700_000_000)
    git(repo_root, "checkout", "-q", "-b", "paint-the-pier")
    first = commit("first", 1_700_000_100)
    project_id, repo_id = world.create_project_with_repo(repo_root, label="words-test")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    key = f"{repo_id}:branch:paint-the-pier"

    def detail() -> dict[str, Any]:
        return world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch="paint-the-pier")

    def runs(oid: str | None) -> Any:
        monkeypatch.setattr(service_module, "read_installed_lens_commit", lambda: oid)
        return detail()["release"]

    assert runs(None) is None
    assert runs("f" * 40) is None  # The program that runs is another one.
    assert runs(base) == {"state": "part", "newer": 1}
    assert runs(first) == {"state": "all", "newer": 0}

    world.tool("activity__change_explain", REVIEWER, projectId=project_id, changeKey=key, summary="The pier is blue.")
    assert detail()["newerThanWords"] == 0
    commit("second", 1_700_000_200)
    assert detail()["newerThanWords"] == 1
    # Another tag does not make the words new, other words do.
    world.tool("activity__change_explain", REVIEWER, projectId=project_id, changeKey=key, tags=["pier"])
    assert detail()["newerThanWords"] == 1
    world.tool("activity__change_explain", REVIEWER, projectId=project_id, changeKey=key, summary="Pier and rail are blue.")
    assert detail()["newerThanWords"] == 0


def test_branch_without_recorded_commits_belongs_to_the_agent_it_names_else_to_the_owner_of_its_ticket(world: ChangesWorld, tmp_path: Path):
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    from lens_activity.attribution_read import load_project_attribution

    repo = init_sample_repo(tmp_path / "owned-repo")
    project_id, _repo_id = world.create_project_with_repo(repo["root"])
    owned = world.create_ticket(project_id, title="Owned")
    unowned = world.create_ticket(project_id, title="Unowned")
    builder, helper = "a_s_" + "1" * 32, "a_s_" + "2" * 32
    with _connect_ui_cache_db() as conn:
        conn.execute(
            "UPDATE action_items SET assignee_json = ? WHERE id = ?",
            (json.dumps({"type": "agent", "id": builder}), owned.id),
        )
        conn.commit()
    index = load_project_attribution(
        project_id, live_agents={builder: ("Builder", "builder-seed"), helper: ("helper", "helper-seed")}
    )

    def makers(branch: str) -> list[str]:
        return index.resolve(branch=branch)["makers"]

    number = owned.ref.removeprefix("T-")
    # Several work under one ticket: the name on the branch counts before the owner of the ticket.
    assert makers(f"fix/t{number}-keep-words-helper") == ["helper"]
    assert index.resolve(branch=f"fix/t{number}-keep-words")["agents"] == [
        {"id": builder, "name": "Builder", "avatarSeed": "builder-seed"}
    ]
    assert makers(f"fix/t{unowned.ref.removeprefix('T-')}-keep-words-helper") == ["helper"]
    assert makers(f"fix/t{unowned.ref.removeprefix('T-')}-keep-words") == ["?"]
    assert makers("fix/keep-words-somebody") == ["?"]

    # A branch without a trailing agent suffix attributes to the agent working in its worktree before ticket owner.
    from lens.domains.board import store as board_store

    wt_dir = tmp_path / "worktree-helper"
    wt_branch = f"fix/t{number}-keep-words"
    git(repo["root"], "worktree", "add", "-b", wt_branch, str(wt_dir), "HEAD")
    (wt_dir / "note.txt").write_text("worktree change\n", encoding="utf-8")
    git(wt_dir, "add", "note.txt")
    git(wt_dir, "commit", "-m", "Add worktree note")
    board_store.add_link(
        from_id=owned.id,
        kind="implemented_in",
        to_type="worktree",
        to_ref=str(wt_dir),
        metadata={"agentId": helper, "agentName": "helper"},
        actor=helper,
    )
    world.live_agents = {builder: ("Builder", "builder-seed"), helper: ("helper", "helper-seed")}
    listed = world.run("activity.changes_list", projectId=project_id)
    wt_change = next(item for item in listed["branches"] if item.get("branch") == wt_branch)
    assert wt_change["agents"] == [{"id": helper, "name": "helper", "avatarSeed": "helper-seed"}]

    # Same branch name in a second repo must stay scoped by repo in both list_changes and change_detail.
    repo_two = init_sample_repo(tmp_path / "owned-repo-two")
    repo_two_id = world.link_repo(project_id, repo_two["root"], label="second")
    wt_two = tmp_path / "worktree-repo-two"
    git(repo_two["root"], "worktree", "add", "-b", wt_branch, str(wt_two), "HEAD")
    (wt_two / "two.txt").write_text("repo two\n", encoding="utf-8")
    git(wt_two, "add", "two.txt")
    git(wt_two, "commit", "-m", "Repo two note")

    listed_both = world.run("activity.changes_list", projectId=project_id)
    by_repo = {item["repoId"]: item for item in listed_both["branches"] if item.get("branch") == wt_branch}
    assert by_repo[_repo_id]["agents"] == [{"id": helper, "name": "helper", "avatarSeed": "helper-seed"}]
    assert by_repo[repo_two_id]["agents"] == [{"id": builder, "name": "Builder", "avatarSeed": "builder-seed"}]
    detail_one = world.run("activity.change_detail", projectId=project_id, repoId=_repo_id, branch=wt_branch, includeFiles=False)
    detail_two = world.run("activity.change_detail", projectId=project_id, repoId=repo_two_id, branch=wt_branch, includeFiles=False)
    assert detail_one["agents"] == by_repo[_repo_id]["agents"]
    assert detail_two["agents"] == by_repo[repo_two_id]["agents"]

    # Reusing a worktree path for a different ticket/branch must ignore stale worktree links from the prior ticket.
    second_ticket = world.create_ticket(project_id, title="Second owned")
    with _connect_ui_cache_db() as conn:
        conn.execute(
            "UPDATE action_items SET assignee_json = ? WHERE id = ?",
            (json.dumps({"type": "agent", "id": builder}), second_ticket.id),
        )
        conn.commit()
    recycled_branch = f"fix/t{second_ticket.ref.removeprefix('T-')}-recycled"
    git(wt_dir, "checkout", "-b", recycled_branch)
    (wt_dir / "recycled.txt").write_text("second ticket\n", encoding="utf-8")
    git(wt_dir, "add", "recycled.txt")
    git(wt_dir, "commit", "-m", "Second ticket work in recycled worktree")
    listed_recycled = world.run("activity.changes_list", projectId=project_id)
    recycled_item = next(item for item in listed_recycled["branches"] if item.get("branch") == recycled_branch)
    assert recycled_item["agents"] == [{"id": builder, "name": "Builder", "avatarSeed": "builder-seed"}]
    detail_recycled = world.run(
        "activity.change_detail", projectId=project_id, repoId=_repo_id, branch=recycled_branch, includeFiles=False
    )
    assert detail_recycled["agents"] == [{"id": builder, "name": "Builder", "avatarSeed": "builder-seed"}]


def test_reviewer_who_owns_the_ticket_is_not_its_builder_even_when_the_branch_ends_in_that_name(
    world: ChangesWorld, tmp_path: Path
):
    from lens.domains.board import store
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    from lens_activity.attribution_read import load_project_attribution

    repo = init_sample_repo(tmp_path / "reviewed-repo")
    project_id, _repo_id = world.create_project_with_repo(repo["root"])
    ticket = world.create_ticket(project_id, title="Handed over")
    reviewer, helper = "a_s_" + "1" * 32, "a_s_" + "2" * 32
    with _connect_ui_cache_db() as conn:
        conn.execute(
            "UPDATE action_items SET assignee_json = ? WHERE id = ?",
            (json.dumps({"type": "agent", "id": reviewer}), ticket.id),
        )
        conn.commit()
    store.start_review_round(item_id=ticket.id, reviewer_id=reviewer, actor=helper, pin="abcd1234")
    index = load_project_attribution(
        project_id, live_agents={reviewer: ("Reviewer", "reviewer-seed"), helper: ("helper", "helper-seed")}
    )
    number = ticket.ref.removeprefix("T-")
    assert index.tickets_by_ref[ticket.ref].reviewer_id == reviewer
    assert index.resolve(branch=f"fix/t{number}-keep-words-reviewer")["makers"] == ["?"]
    # The same where only a linked ticket, not the name of the branch, says who reviews.
    assert index.resolve(branch="fix/windows-reviewer", extra_refs=[ticket.ref])["makers"] == ["?"]
    assert index.resolve(branch="fix/windows-helper", extra_refs=[ticket.ref])["makers"] == ["helper"]
    assert index.resolve(branch=f"fix/t{number}-keep-words-helper")["makers"] == ["helper"]


def test_passed_review_clears_tests_unless_a_run_failed_or_goes_on():
    from lens_activity.changes_store import DEFAULT_GATES, evaluate_gate

    def stage(*builds: str, proofs: tuple[dict, ...] = ()) -> str:
        return evaluate_gate(
            [dict(gate) for gate in DEFAULT_GATES],
            verdicts=[{"actorId": "a_s_peer", "actorName": "Peer", "verdict": "pass", "reason": None, "updatedAt": 1}],
            builds=[{"state": state} for state in builds],
            proofs=list(proofs),
            gate_events={},
            makers=["Builder"],
        )["gateId"]

    assert stage() == "install"
    assert stage("passed") == "install"
    assert stage("failed") == "tests"
    assert stage("running") == "tests"

    short = {"kind": "run", "label": "Regression suite", "passed": 9, "total": 10}
    assert stage(proofs=(short,)) == "tests"
    assert stage("passed", proofs=(short,)) == "tests"
    assert stage(proofs=({"kind": "test_flip", "label": "Empty names", "before": "failed", "now": "failed"},)) == "tests"
    # The newest run of the same suite counts, not another suite.
    assert stage(proofs=(short, {**short, "passed": 10})) == "install"
    assert stage(proofs=(short, {"kind": "run", "label": "Other suite", "passed": 3, "total": 3})) == "tests"

def test_change_verdicts_sync_to_ticket_review_round_and_ticket_show(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
):
    import argparse
    import asyncio
    from lens import cli as lens_cli
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import refs as project_refs
    from lens.domains.projects import role_policies
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    repo = init_sample_repo(tmp_path / "verdict-sync-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])
    owner_id = "a_s_" + "a" * 32
    builder_id = "a_s_" + "b" * 32
    reviewer_id = "a_s_" + "c" * 32
    pm_id = "a_s_" + "d" * 32
    world.live_agents = {
        owner_id: ("Owner", "owner-seed"),
        builder_id: ("Builder", "builder-seed"),
        reviewer_id: ("Reviewer", "reviewer-seed"),
        pm_id: ("Coordinator", "pm-seed"),
    }
    role_policies.set_policy(
        project_id,
        {
            "pm": pm_id,
            "members": {
                pm_id: {"roles": ["pm"]},
                owner_id: {"roles": ["builder"]},
                builder_id: {"roles": ["builder"]},
                reviewer_id: {"roles": ["reviewer"]},
            },
            "coalesceWindowSec": 5,
        },
    )

    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    ticket = world.create_ticket(project_id, title="Verdict sync target", status="in_review")
    ticket_num = ticket.ref.removeprefix("T-")
    asyncio.run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket.id,
                patch={"assignee": {"type": "user", "id": owner_id}},
                expected_project_id=project_id,
                expected_updated_at=ticket.updatedAt,
                update_author="user",
                update_source="ui",
            ),
            world.app,
        )
    )

    branch = f"feat/t{ticket_num}-verdict-sync-builder"
    git(repo["root"], "checkout", "-b", branch)
    (repo["root"] / "sync_file.txt").write_text("hello\n", encoding="utf-8")
    git(repo["root"], "add", "sync_file.txt")
    git(repo["root"], "commit", "-m", f"Add file for {ticket.ref}")
    tip = git(repo["root"], "rev-parse", "HEAD")
    git(repo["root"], "checkout", "main")
    world.link_commit_attribution(
        ticket.id, to_type="commit", to_ref=tip, agent_id=builder_id, agent_name="Builder"
    )
    change_key = f"{repo_id}:branch:{branch}"

    # No review round exists on the ticket yet.
    assert board_store.list_review_rounds(ticket.id) == []

    # Reviewer stops the change -> opens a round on the ticket and records HOLD with reasons and link.
    reviewer_caller = PluginToolCaller(agent_id=reviewer_id, name="Reviewer")
    world.tool(
        "activity__change_verdict",
        reviewer_caller,
        projectId=project_id,
        changeKey=change_key,
        verdict="stop",
        reason="Missing error check on empty input",
    )

    rounds = board_store.list_review_rounds(ticket.id)
    assert len(rounds) == 1
    assert rounds[0]["verdict"] == "HOLD"
    assert rounds[0]["reviewerId"] == reviewer_id
    assert "Missing error check on empty input" in rounds[0]["body"]
    expected_link = f"lens://project/{project_id}/change/{repo_id}/branch/{branch}"
    assert rounds[0]["changeLink"] == expected_link

    # Processing the recorded review.verdict event notifies BOTH change builder and ticket owner.
    events = [ev for ev in board_store.list_events(ticket.id) if ev["type"] == "review.verdict"]
    assert len(events) == 1
    sent: list[dict[str, Any]] = []
    t0 = 1_700_000_000_000
    board_hooks.process_event(events[-1], now_ms=t0)
    board_hooks.flush_due_intents(
        sender=lambda to, body, priority, idempotency_key: (
            sent.append({"to": to, "body": body, "priority": priority}) or f"m_{len(sent)}"
        ),
        now_ms=t0 + 6_000,
    )
    assert {m["to"] for m in sent} == {builder_id, owner_id}
    assert all(
        m["priority"] == "urgent"
        and "Missing error check on empty input" in m["body"]
        and expected_link in m["body"]
        for m in sent
    )

    # ticket show prints who, when, and the reasons.
    looked_up = project_refs._ref_lookup_sync(ticket.ref, "T", int(ticket_num), None)
    assert looked_up.task is not None
    assert looked_up.task.activeReview is not None
    assert looked_up.task.activeReview["lastVerdict"]["verdict"] == "HOLD"

    class _FakeCliClient:
        async def invoke(self, method: str, payload: dict[str, Any]) -> dict[str, Any]:
            if method == "projects.ref_lookup":
                return looked_up.model_dump(mode="json")
            if method == "projects.action_item_updates_list":
                return {"updates": [], "doneCheck": None}
            if method == "comments.threads_list":
                return {"threads": [], "threads_before": None}
            raise AssertionError(f"unexpected CLI call: {method}")

    import io

    args = lens_cli.parser().parse_args(["projects", "ticket", "show", ticket.ref])
    asyncio.run(lens_cli.execute(args, _FakeCliClient(), io.StringIO("")))
    shown = capsys.readouterr().out
    assert "last verdict: HOLD by Reviewer at " in shown
    assert "Missing error check on empty input" in shown

    # Withdrawing the verdict removes it from the ticket.
    world.tool(
        "activity__change_verdict",
        reviewer_caller,
        projectId=project_id,
        changeKey=change_key,
        verdict="withdraw",
    )
    after_wd = board_store.get_item(ticket.id)
    assert after_wd["activeReview"] is None or (
        after_wd["activeReview"]["verdict"] is None
        and after_wd["activeReview"]["lastVerdict"] is None
    )

    # Passing the change records PASS on the ticket and notifies builder, owner, and PM/merger.
    world.tool(
        "activity__change_explain",
        reviewer_caller,
        projectId=project_id,
        changeKey=change_key,
        title="Add sync file",
        summary="Adds sync file with guard.",
        before="No sync file existed.",
        now="Sync file handles empty input.",
        importance="normal",
        tags=["sync"],
    )
    world.tool(
        "activity__change_verdict",
        reviewer_caller,
        projectId=project_id,
        changeKey=change_key,
        verdict="pass", checklist=_ALL_PASS_CHECKLIST,
    )
    after_pass = board_store.get_item(ticket.id)
    assert after_pass["activeReview"]["verdict"] == "PASS"
    pass_events = [
        ev
        for ev in board_store.list_events(ticket.id)
        if ev["type"] == "review.verdict" and ev["payload"].get("verdict") == "PASS"
    ]
    assert len(pass_events) == 1
    sent.clear()
    board_hooks.process_event(pass_events[-1], now_ms=t0 + 20_000)
    board_hooks.flush_due_intents(
        sender=lambda to, body, priority, idempotency_key: (
            sent.append({"to": to, "body": body, "priority": priority}) or f"m_{len(sent)}"
        ),
        now_ms=t0 + 26_000,
        route_non_urgent_to_inbox=False,
    )
    assert {m["to"] for m in sent} == {builder_id, owner_id, pm_id}
    assert all("PASS" in m["body"] and expected_link in m["body"] for m in sent)

    # Regression: when a cited stop comment thread ends with a builder reply, the ticket HOLD
    # uses the reviewer's own comment rather than the builder's reply.
    from lens_activity.ticket_closing import _extract_comment_reason

    cited_thread = {
        "entries": [
            {
                "author": {"type": "agent", "id": reviewer_id, "name": "Reviewer"},
                "source": "agent",
                "body": "Null dereference on empty list",
            },
            {
                "author": {"type": "agent", "id": builder_id, "name": "Builder"},
                "source": "agent",
                "body": "Will check that shortly",
            },
        ]
    }
    assert (
        _extract_comment_reason(cited_thread, actor_id=reviewer_id, actor_name="Reviewer")
        == "Null dereference on empty list"
    )
    # And withdrawing an unrelated change never erases a ticket-only PASS on the same ticket.
    t_only = world.create_ticket(project_id, title="Ticket only verdict", status="in_review")
    t_only_num = t_only.ref.removeprefix("T-")
    r_ticket_only = board_store.start_review_round(
        item_id=t_only.id, reviewer_id=reviewer_id, pin=tip, actor=builder_id
    )
    board_store.record_review_verdict(
        item_id=t_only.id,
        round_ref=r_ticket_only["roundRef"],
        verdict="PASS",
        body="Approved directly on ticket",
        actor=reviewer_id,
    )
    br_unrelated = f"feat/t{t_only_num}-unrelated-withdraw-builder"
    git(repo["root"], "checkout", "-b", br_unrelated)
    (repo["root"] / "unrelated.txt").write_text("x\n", encoding="utf-8")
    git(repo["root"], "add", "unrelated.txt")
    git(repo["root"], "commit", "-m", f"Unrelated work for {t_only.ref}")
    git(repo["root"], "checkout", "main")
    world.tool(
        "activity__change_verdict",
        reviewer_caller,
        projectId=project_id,
        changeKey=f"{repo_id}:branch:{br_unrelated}",
        verdict="withdraw",
    )
    assert board_store.get_item(t_only.id)["activeReview"]["verdict"] == "PASS"


def test_change_assign_builder_and_reviewer_precedence_auth_sync_notices_and_cli(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
):
    import asyncio
    import io
    from lens import cli as lens_cli
    from lens.domains.board import delivery as board_delivery
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import role_policies
    from lens.plugin.tools import PluginToolError

    repo = init_sample_repo(tmp_path / "assign-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])

    pm_id = "a_s_" + "1" * 32
    builder_a = "a_s_" + "2" * 32
    builder_b = "a_s_" + "3" * 32
    reviewer_a = "a_s_" + "4" * 32
    reviewer_b = "a_s_" + "5" * 32
    bystander = "a_s_" + "6" * 32
    world.live_agents = {
        pm_id: ("Coordinator", "pm-seed"),
        builder_a: ("BuilderA", "ba-seed"),
        builder_b: ("BuilderB", "bb-seed"),
        reviewer_a: ("ReviewerA", "ra-seed"),
        reviewer_b: ("ReviewerB", "rb-seed"),
        bystander: ("Bystander", "by-seed"),
    }
    role_policies.set_policy(
        project_id,
        {
            "pm": pm_id,
            "members": {
                pm_id: {"roles": ["pm"]},
                builder_a: {"roles": ["builder"]},
                builder_b: {"roles": ["builder"]},
                reviewer_a: {"roles": ["reviewer"]},
                reviewer_b: {"roles": ["reviewer"]},
                bystander: {"roles": ["builder"]},
            },
            "coalesceWindowSec": 5,
        },
    )

    direct_notices: list[dict[str, Any]] = []

    async def _fake_deliver(
        _app: Any,
        recipient: str,
        body: str,
        *,
        priority: str = "normal",
        idempotency_key: str = "",
        gateway_url: str | None = None,
    ) -> str:
        direct_notices.append({"to": recipient, "body": body, "priority": priority})
        return f"m_{len(direct_notices)}"

    monkeypatch.setattr(board_delivery, "deliver_via_lens_nexus_async", _fake_deliver)

    ticket = world.create_ticket(project_id, title="Assign roles target", status="in_review")
    ticket_num = ticket.ref.removeprefix("T-")
    branch = f"feat/t{ticket_num}-assign-roles-buildera"
    git(repo["root"], "checkout", "-b", branch)
    (repo["root"] / "first.txt").write_text("one\n", encoding="utf-8")
    git(repo["root"], "add", "first.txt")
    git(repo["root"], "commit", "-m", f"Initial work for {ticket.ref}")
    tip_1 = git(repo["root"], "rev-parse", "HEAD")
    git(repo["root"], "checkout", "main")
    world.link_commit_attribution(
        ticket.id, to_type="commit", to_ref=tip_1, agent_id=builder_a, agent_name="BuilderA"
    )
    change_key = f"{repo_id}:branch:{branch}"

    # Before any manual choice: derived builder is BuilderA, builderChosen/reviewerChosen are False.
    before = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert before["makers"] == ["BuilderA"]
    assert before["builderChosen"] is False
    assert before["reviewerChosen"] is False

    # 1. Authorization: bystander and local-cli are refused.
    bystander_caller = PluginToolCaller(agent_id=bystander, name="Bystander")
    with pytest.raises(PluginToolError, match="PM|ticket owner"):
        world.tool(
            "activity__change_assign",
            bystander_caller,
            projectId=project_id,
            changeKey=change_key,
            role="reviewer",
            agentId=reviewer_a,
        )
    with pytest.raises(PluginToolError, match="PM|ticket owner"):
        world.tool(
            "activity__change_assign",
            NOBODY,
            projectId=project_id,
            changeKey=change_key,
            role="reviewer",
            agentId=reviewer_a,
        )

    # 2. Cannot assign the review to the builder.
    pm_caller = PluginToolCaller(agent_id=pm_id, name="Coordinator")
    with pytest.raises(PluginToolError, match="builder"):
        world.tool(
            "activity__change_assign",
            pm_caller,
            projectId=project_id,
            changeKey=change_key,
            role="reviewer",
            agentId=builder_a,
        )

    # 3. Person assigns builder -> BuilderB (no open Stop -> NO message sent, core ticket owner updated).
    res_builder = world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=change_key,
        role="builder",
        agentId=builder_b,
    )
    assert res_builder["agentId"] == builder_b
    assert res_builder["agentName"] == "BuilderB"
    assert res_builder["builderChosen"] is True
    assert res_builder["notified"] is False
    assert direct_notices == []
    assert board_store.get_item(ticket.id)["owner"] == builder_b

    # Choice overrides derived commits AND stays after a new commit attributed to BuilderA!
    git(repo["root"], "checkout", branch)
    (repo["root"] / "second.txt").write_text("two\n", encoding="utf-8")
    git(repo["root"], "add", "second.txt")
    git(repo["root"], "commit", "-m", f"Followup work for {ticket.ref}")
    tip_2 = git(repo["root"], "rev-parse", "HEAD")
    git(repo["root"], "checkout", "main")
    world.link_commit_attribution(
        ticket.id, to_type="commit", to_ref=tip_2, agent_id=builder_a, agent_name="BuilderA"
    )

    after_commit = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert after_commit["makers"] == ["BuilderB"]
    assert [a["id"] for a in after_commit["agents"]] == [builder_b]
    assert after_commit["builderChosen"] is True

    # Chosen builder (BuilderB) can explain their change, but still cannot self-pass.
    builder_b_caller = PluginToolCaller(agent_id=builder_b, name="BuilderB")
    builder_explain = world.tool(
        "activity__change_explain",
        builder_b_caller,
        projectId=project_id,
        changeKey=change_key,
        title="Chosen builder plan",
        summary="Explained by chosen builder.",
    )["note"]
    assert builder_explain["writtenByRole"] == "builder"
    with pytest.raises(PluginToolError, match="builder cannot pass"):
        world.tool(
            "activity__change_verdict",
            builder_b_caller,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass", checklist=_ALL_PASS_CHECKLIST,
        )

    # 4. Ticket owner (now BuilderB) MAY assign reviewer -> core ticket review round takes it over
    #    and stages ONE review.started request for ReviewerA!
    res_rev = world.tool(
        "activity__change_assign",
        builder_b_caller,
        projectId=project_id,
        changeKey=change_key,
        role="reviewer",
        agentId=reviewer_a,
    )
    assert res_rev["agentId"] == reviewer_a
    assert res_rev["agentName"] == "ReviewerA"
    assert res_rev["reviewerChosen"] is True
    assert res_rev["notified"] is True
    assert direct_notices == []  # Handled by board review.started hook, not double-sent!
    active_rev = board_store.get_item(ticket.id)["activeReview"]
    assert active_rev is not None and active_rev["reviewerId"] == reviewer_a
    started_events = [ev for ev in board_store.list_events(ticket.id) if ev["type"] == "review.started"]
    assert len(started_events) == 1

    # 5. ReviewerA stops the change -> chosen builder (BuilderB) hears of the Stop!
    rev_a_caller = PluginToolCaller(agent_id=reviewer_a, name="ReviewerA")
    world.tool(
        "activity__change_verdict",
        rev_a_caller,
        projectId=project_id,
        changeKey=change_key,
        verdict="stop",
        reason="Check null handling before merge",
    )
    verdict_events = [ev for ev in board_store.list_events(ticket.id) if ev["type"] == "review.verdict"]
    assert verdict_events[-1]["payload"]["changeBuilderId"] == builder_b

    # 6. Reassigning builder to BuilderA while an open Stop exists sends ONE urgent Stop notice to BuilderA!
    direct_notices.clear()
    res_rebuilder = world.tool(
        "activity__change_assign",
        pm_caller,
        projectId=project_id,
        changeKey=change_key,
        role="builder",
        agentId=builder_a,
    )
    assert res_rebuilder["notified"] is True
    assert len(direct_notices) == 1
    assert direct_notices[0]["to"] == builder_a
    assert direct_notices[0]["priority"] == "urgent"
    assert "Check null handling before merge" in direct_notices[0]["body"]

    # 7. Branch with NO core ticket: assigns only the change and sends ONE direct review request to ReviewerB.
    no_ticket_branch = "feat/orphan-helper-work"
    git(repo["root"], "checkout", "-b", no_ticket_branch)
    (repo["root"] / "orphan.txt").write_text("orphan\n", encoding="utf-8")
    git(repo["root"], "add", "orphan.txt")
    git(repo["root"], "commit", "-m", "Orphan change")
    git(repo["root"], "checkout", "main")
    orphan_key = f"{repo_id}:branch:{no_ticket_branch}"

    direct_notices.clear()
    res_orphan = world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=orphan_key,
        role="reviewer",
        agentId=reviewer_b,
    )
    assert res_orphan["coreTicketRef"] is None
    assert res_orphan["notified"] is True
    assert len(direct_notices) == 1
    assert direct_notices[0]["to"] == reviewer_b
    assert "Ready for review" in direct_notices[0]["body"]

    # 8. CLI: lens-cmd activity change assign --builder none clears back to derived attribution.
    class _CliToolClient:
        async def invoke(self, method: str, payload: dict[str, Any]) -> dict[str, Any]:
            assert method == "plugins.tool_invoke"
            res = (
                await world.tools.call_tool(
                    payload["tool"], payload["arguments"], pm_caller, app_handle=world.app
                )
            )["structuredContent"]
            return {"ok": True, "result": res}

    args = lens_cli.parser().parse_args(
        [
            "activity",
            "change",
            "assign",
            "--project",
            project_id,
            "--change",
            change_key,
            "--builder",
            "none",
        ]
    )
    asyncio.run(lens_cli.execute(args, _CliToolClient(), io.StringIO("")))
    cli_out = json.loads(capsys.readouterr().out)
    assert cli_out["role"] == "builder"
    assert cli_out.get("agentId") is None
    assert cli_out["builderChosen"] is False

    reverted = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert reverted["builderChosen"] is False
    assert reverted["makers"] == ["BuilderA"]

    # 9. Failed ticket sync keeps the choice on the change and returns a plain warning; retrying succeeds.
    def _boom_sync(*_a: Any, **_kw: Any) -> None:
        raise RuntimeError("simulated ticket write failure")

    with monkeypatch.context() as mp:
        mp.setattr(board_store, "_sync_canonical_action_item_conn", _boom_sync)
        warned = world.run(
            "activity.change_assign",
            projectId=project_id,
            changeKey=change_key,
            role="builder",
            agentId=builder_b,
        )
    assert warned["agentId"] == builder_b
    assert warned["builderChosen"] is True
    assert warned["ticketSyncWarning"] == "Assigned here. The ticket could not take it over: simulated ticket write failure"
    kept = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert kept["builderChosen"] is True
    assert kept["makers"] == ["BuilderB"]
    # Choosing again repeats the ticket sync cleanly without warning.
    retried = world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=change_key,
        role="builder",
        agentId=builder_b,
    )
    assert retried["ticketSyncWarning"] is None
    assert board_store.get_item(ticket.id)["owner"] == builder_b
    # Revert back to derived builder for the next check.
    world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=change_key,
        role="builder",
        agentId=None,
    )

    # 10. Comment-only Stop without a usable reviewer-authored comment is refused.
    from lens.domains.comments.threads import comment_entry_append_impl, comment_thread_open_impl
    from lens.schemas import CommentEntryAppendArgs, CommentThreadOpenArgs

    builder_only_thread = asyncio.run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(
                subject={
                    "kind": "file",
                    "v": 1,
                    "path": str(repo["root"] / "second.txt"),
                    "startLine": 1,
                    "endLine": 1,
                    "block": "code",
                    "anchor": "two",
                    "projectId": project_id,
                    "revision": {"commit": tip_2, "branch": branch},
                }
            ),
            world.app,
        )
    )
    asyncio.run(
        comment_entry_append_impl(
            CommentEntryAppendArgs(
                thread_id=builder_only_thread.id,
                kind="note",
                body="Builder note only",
                author={"id": builder_a, "label": "BuilderA"},
            ),
            world.app,
        )
    )

    with pytest.raises(PluginToolError, match="your own non-empty comment"):
        world.tool(
            "activity__change_verdict",
            rev_a_caller,
            projectId=project_id,
            changeKey=change_key,
            verdict="stop",
            commentId=builder_only_thread.id,
        )


def test_assign_change_role_writes_change_first_warns_on_ticket_failure_and_preserves_handover_note(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from contextlib import contextmanager
    from lens.domains.board import store as board_store
    from lens.domains.projects import action_items
    from lens_activity.changes_store import ChangesStore

    repo = init_sample_repo(tmp_path / "change-first-assign-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])

    builder_a = "a_s_" + "a" * 32
    builder_b = "a_s_" + "b" * 32
    world.live_agents = {
        builder_a: ("BuilderA", "ba-seed"),
        builder_b: ("BuilderB", "bb-seed"),
    }

    ticket = world.create_ticket(project_id, title="Change-first assign target", status="in_review")
    ticket_num = ticket.ref.removeprefix("T-")
    branch = f"feat/t{ticket_num}-change-first-buildera"
    git(repo["root"], "checkout", "-b", branch)
    (repo["root"] / "work.txt").write_text("one\n", encoding="utf-8")
    git(repo["root"], "add", "work.txt")
    git(repo["root"], "commit", "-m", f"Initial work for {ticket.ref}")
    tip = git(repo["root"], "rev-parse", "HEAD")
    git(repo["root"], "checkout", "main")
    world.link_commit_attribution(
        ticket.id, to_type="commit", to_ref=tip, agent_id=builder_a, agent_name="BuilderA"
    )
    change_key = f"{repo_id}:branch:{branch}"

    # 1. Failing set_assignment never touches the ticket DB.
    before_owner = board_store.get_item(ticket.id)["owner"]

    def _fail_set_assignment(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("assignment write failed")

    with monkeypatch.context() as mp:
        mp.setattr(ChangesStore, "set_assignment", _fail_set_assignment)
        with pytest.raises(RuntimeError, match="assignment write failed"):
            world.run(
                "activity.change_assign",
                projectId=project_id,
                changeKey=change_key,
                role="builder",
                agentId=builder_b,
            )
    assert board_store.get_item(ticket.id)["owner"] == before_owner
    after_fail_store = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert after_fail_store["builderChosen"] is False
    assert after_fail_store["makers"] == ["BuilderA"]

    # 2. Failing ticket sync keeps the change assignment AND any intervening handover note intact,
    #    returns a plain warning, and choosing again repeats the ticket sync cleanly.
    real_set_assignment = ChangesStore.set_assignment
    real_write_tx = action_items._write_transaction
    stores: list[ChangesStore] = []

    def _interleaved_set_assignment(self: ChangesStore, *args: Any, **kwargs: Any) -> Any:
        result = real_set_assignment(self, *args, **kwargs)
        saved = self.set_builder_note(
            project_id, change_key, by=builder_a, note="Saved during assignment"
        )
        assert saved.builder_note == "Saved during assignment"
        stores.append(self)
        return result

    @contextmanager
    def _failing_ticket_tx():
        with real_write_tx() as conn:
            yield conn
            raise RuntimeError("ticket database busy")

    with monkeypatch.context() as mp:
        mp.setattr(ChangesStore, "set_assignment", _interleaved_set_assignment)
        mp.setattr(action_items, "_write_transaction", _failing_ticket_tx)
        res = world.run(
            "activity.change_assign",
            projectId=project_id,
            changeKey=change_key,
            role="builder",
            agentId=builder_b,
        )
    assert res["agentId"] == builder_b
    assert res["builderChosen"] is True
    assert res["ticketSyncWarning"] == "Assigned here. The ticket could not take it over: ticket database busy"
    assert board_store.get_item(ticket.id)["owner"] == before_owner
    note = stores[0].get_note(project_id, change_key)
    assert note is not None
    assert note.builder_id == builder_b
    assert note.builder_note == "Saved during assignment"

    # Repeating the assignment syncs the ticket and clears the warning.
    repeated = world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=change_key,
        role="builder",
        agentId=builder_b,
    )
    assert repeated["ticketSyncWarning"] is None
    assert board_store.get_item(ticket.id)["owner"] == builder_b


def test_distinct_builder_and_reviewer_ids_sharing_display_label_can_assign_explain_and_pass(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from lens.domains.board import delivery as board_delivery
    from lens.plugin.tools import PluginToolCaller

    repo = init_sample_repo(tmp_path / "shared-label-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])

    builder_id = "a_s_" + "c" * 32
    reviewer_id = "a_s_" + "d" * 32
    world.live_agents = {
        builder_id: ("SharedLabel", "seed-builder"),
        reviewer_id: ("SharedLabel", "seed-reviewer"),
    }

    async def _fake_deliver(*_args: Any, **_kwargs: Any) -> str:
        return "m_1"

    monkeypatch.setattr(board_delivery, "deliver_via_lens_nexus_async", _fake_deliver)

    ticket = world.create_ticket(project_id, title="Shared display label target", status="in_review")
    ticket_num = ticket.ref.removeprefix("T-")
    branch = f"feat/t{ticket_num}-shared-label-work"
    git(repo["root"], "checkout", "-b", branch)
    (repo["root"] / "work.txt").write_text("one\n", encoding="utf-8")
    git(repo["root"], "add", "work.txt")
    git(repo["root"], "commit", "-m", f"Initial work for {ticket.ref}")
    tip = git(repo["root"], "rev-parse", "HEAD")
    git(repo["root"], "checkout", "main")
    world.link_commit_attribution(
        ticket.id, to_type="commit", to_ref=tip, agent_id=builder_id, agent_name="SharedLabel"
    )
    change_key = f"{repo_id}:branch:{branch}"

    # Assigning by ambiguous display label alone must ask for the agent id instead of guessing.
    with pytest.raises(ValueError, match="specify the agent id"):
        world.run(
            "activity.change_assign",
            projectId=project_id,
            changeKey=change_key,
            role="reviewer",
            agentId="SharedLabel",
        )

    # Assigning the distinct reviewer ID who happens to share the builder's label succeeds.
    assigned = world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=change_key,
        role="reviewer",
        agentId=reviewer_id,
    )
    assert assigned["agentId"] == reviewer_id

    # That distinct reviewer can also explain and pass the change (never mistaken for the builder).
    reviewer_caller = PluginToolCaller(agent_id=reviewer_id, name="SharedLabel")
    world.tool(
        "activity__change_explain",
        reviewer_caller,
        projectId=project_id,
        changeKey=change_key,
        title="Shared label change",
        summary="Updated work file.",
        before="File did not exist.",
        now="File contains initial work.",
        importance="light",
        tags=["work"],
    )
    passed = world.tool(
        "activity__change_verdict",
        reviewer_caller,
        projectId=project_id,
        changeKey=change_key,
        verdict="pass", checklist=_ALL_PASS_CHECKLIST,
    )["verdict"]
    assert passed["verdict"] == "pass"

    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert detail["gate"]["gateId"] != "review"
    assert "review" in detail["gate"]["passedGateIds"]


def test_simultaneous_assignment_of_one_agent_to_builder_and_reviewer_refuses_second_call(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from lens_activity.changes_store import ChangesStore

    repo = init_sample_repo(tmp_path / "simultaneous-roles-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])

    builder_a = "a_s_" + "7" * 32
    candidate = "a_s_" + "8" * 32
    world.live_agents = {
        builder_a: ("BuilderA", "ba-seed"),
        candidate: ("Candidate", "cand-seed"),
    }

    ticket = world.create_ticket(project_id, title="Simultaneous roles target", status="in_review")
    ticket_num = ticket.ref.removeprefix("T-")
    branch = f"feat/t{ticket_num}-simultaneous-roles-buildera"
    git(repo["root"], "checkout", "-b", branch)
    (repo["root"] / "work.txt").write_text("one\n", encoding="utf-8")
    git(repo["root"], "add", "work.txt")
    git(repo["root"], "commit", "-m", f"Initial work for {ticket.ref}")
    tip = git(repo["root"], "rev-parse", "HEAD")
    git(repo["root"], "checkout", "main")
    world.link_commit_attribution(
        ticket.id, to_type="commit", to_ref=tip, agent_id=builder_a, agent_name="BuilderA"
    )
    change_key = f"{repo_id}:branch:{branch}"

    real_set_assignment = ChangesStore.set_assignment
    barrier = Barrier(2, timeout=5)

    def _simultaneous_set_assignment(self: ChangesStore, *args: Any, **kwargs: Any) -> Any:
        barrier.wait()
        return real_set_assignment(self, *args, **kwargs)

    def _assign(role: str) -> str:
        try:
            return str(
                world.run(
                    "activity.change_assign",
                    projectId=project_id,
                    changeKey=change_key,
                    role=role,
                    agentId=candidate,
                )["agentId"]
            )
        except Exception as exc:
            return str(exc)

    with monkeypatch.context() as mp:
        mp.setattr(ChangesStore, "set_assignment", _simultaneous_set_assignment)
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(_assign, ["builder", "reviewer"]))

    assert results.count(candidate) == 1, results
    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert not (detail["builderChosen"] and detail["reviewerChosen"])


def test_stale_paused_assignment_skips_ticket_overwrite_and_notices(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from lens.domains.board import delivery as board_delivery
    from lens.domains.board import store as board_store
    from lens_activity.changes_store import ChangesStore

    repo = init_sample_repo(tmp_path / "stale-assign-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])

    builder_a = "a_s_" + "1" * 32
    builder_b = "a_s_" + "2" * 32
    reviewer = "a_s_" + "3" * 32
    world.live_agents = {
        builder_a: ("BuilderA", "ba-seed"),
        builder_b: ("BuilderB", "bb-seed"),
        reviewer: ("Reviewer", "rev-seed"),
    }

    sent: list[dict[str, Any]] = []

    async def _capture_deliver(_app: Any, recipient: str, body: str, **_kw: Any) -> str:
        sent.append({"to": recipient, "body": body})
        return f"m_{len(sent)}"

    monkeypatch.setattr(board_delivery, "deliver_via_lens_nexus_async", _capture_deliver)

    ticket = world.create_ticket(project_id, title="Stale assign target", status="in_review")
    ticket_num = ticket.ref.removeprefix("T-")
    branch = f"feat/t{ticket_num}-stale-assign-work"
    git(repo["root"], "checkout", "-b", branch)
    (repo["root"] / "work.txt").write_text("one\n", encoding="utf-8")
    git(repo["root"], "add", "work.txt")
    git(repo["root"], "commit", "-m", f"Work for {ticket.ref}")
    tip = git(repo["root"], "rev-parse", "HEAD")
    git(repo["root"], "checkout", "main")
    world.link_commit_attribution(
        ticket.id, to_type="commit", to_ref=tip, agent_id=builder_a, agent_name="BuilderA"
    )
    change_key = f"{repo_id}:branch:{branch}"
    # Place an active Stop so a non-stale builder switch would trigger a direct notice.
    world.tool(
        "activity__change_verdict",
        PluginToolCaller(agent_id=reviewer, name="Reviewer"),
        projectId=project_id,
        changeKey=change_key,
        verdict="stop",
        reason="Open stop for builder notice check.",
    )

    real_set_assignment = ChangesStore.set_assignment
    b_saved = Event()
    a_done = Event()

    def _pause_b_after_store(self: ChangesStore, *args: Any, **kwargs: Any) -> Any:
        result = real_set_assignment(self, *args, **kwargs)
        if kwargs.get("agent_id") == builder_b:
            b_saved.set()
            assert a_done.wait(timeout=5)
        return result

    with monkeypatch.context() as mp:
        mp.setattr(ChangesStore, "set_assignment", _pause_b_after_store)
        with ThreadPoolExecutor(1) as pool:
            fut_b = pool.submit(
                world.run,
                "activity.change_assign",
                projectId=project_id,
                changeKey=change_key,
                role="builder",
                agentId=builder_b,
            )
            assert b_saved.wait(timeout=5)
            # Complete A while B is paused before ticket sync.
            res_a = world.run(
                "activity.change_assign",
                projectId=project_id,
                changeKey=change_key,
                role="builder",
                agentId=builder_a,
            )
            a_done.set()
            res_b = fut_b.result(timeout=5)

    assert res_a["ticketSyncWarning"] is None
    assert res_b["ticketSyncWarning"] is None
    assert board_store.get_item(ticket.id)["owner"] == builder_a
    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert detail["makers"] == ["BuilderA"]
    # Superseded B must NOT have sent a stale HOLD notice.
    assert not any(m["to"] == builder_b for m in sent)


def test_failed_reviewer_ticket_commit_after_staging_falls_back_and_reports_honest_notified(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from contextlib import contextmanager
    from lens.domains.board import delivery as board_delivery
    from lens.domains.projects import action_items

    repo = init_sample_repo(tmp_path / "reviewer-stage-fail-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])

    builder = "a_s_" + "4" * 32
    reviewer_one = "a_s_" + "5" * 32
    reviewer_two = "a_s_" + "6" * 32
    world.live_agents = {
        builder: ("Builder", "b-seed"),
        reviewer_one: ("ReviewerOne", "r1-seed"),
        reviewer_two: ("ReviewerTwo", "r2-seed"),
    }

    ticket = world.create_ticket(project_id, title="Reviewer stage commit fail target", status="in_review")
    ticket_num = ticket.ref.removeprefix("T-")
    branch = f"feat/t{ticket_num}-reviewer-stage-fail-work"
    git(repo["root"], "checkout", "-b", branch)
    (repo["root"] / "work.txt").write_text("one\n", encoding="utf-8")
    git(repo["root"], "add", "work.txt")
    git(repo["root"], "commit", "-m", f"Work for {ticket.ref}")
    tip = git(repo["root"], "rev-parse", "HEAD")
    git(repo["root"], "checkout", "main")
    world.link_commit_attribution(
        ticket.id, to_type="commit", to_ref=tip, agent_id=builder, agent_name="Builder"
    )
    change_key = f"{repo_id}:branch:{branch}"

    real_tx = action_items._write_transaction

    @contextmanager
    def _fail_after_stage():
        with real_tx() as conn:
            yield conn
            raise RuntimeError("commit failed after staging")

    # 1. Ticket commit fails after start_review_round_conn staged -> falls back to direct delivery and succeeds.
    direct_sent: list[dict[str, Any]] = []

    async def _deliver_ok(_app: Any, recipient: str, body: str, **_kw: Any) -> str:
        direct_sent.append({"to": recipient, "body": body})
        return "m_fallback_1"

    with monkeypatch.context() as mp:
        mp.setattr(action_items, "_write_transaction", _fail_after_stage)
        mp.setattr(board_delivery, "deliver_via_lens_nexus_async", _deliver_ok)
        res_ok = world.run(
            "activity.change_assign",
            projectId=project_id,
            changeKey=change_key,
            role="reviewer",
            agentId=reviewer_one,
        )
    assert res_ok["ticketSyncWarning"] == "Assigned here. The ticket could not take it over: commit failed after staging"
    assert res_ok["notified"] is True
    assert len(direct_sent) == 1
    assert direct_sent[0]["to"] == reviewer_one

    # 2. If fallback direct delivery ALSO fails, notified MUST be False (never falsely True from rolled-back staging).
    async def _deliver_fail(_app: Any, _recipient: str, _body: str, **_kw: Any) -> str:
        raise RuntimeError("nexus offline")

    with monkeypatch.context() as mp:
        mp.setattr(action_items, "_write_transaction", _fail_after_stage)
        mp.setattr(board_delivery, "deliver_via_lens_nexus_async", _deliver_fail)
        res_fail = world.run(
            "activity.change_assign",
            projectId=project_id,
            changeKey=change_key,
            role="reviewer",
            agentId=reviewer_two,
        )
    assert res_fail["ticketSyncWarning"] == "Assigned here. The ticket could not take it over: commit failed after staging"
    assert res_fail["notified"] is False


def test_superseded_assignment_failing_before_ticket_lock_suppresses_warning_and_notice(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from concurrent.futures import ThreadPoolExecutor
    from contextlib import contextmanager
    from threading import Event
    from lens.domains.board import delivery as board_delivery
    from lens.domains.projects import action_items
    from lens_activity.changes_store import ChangesStore

    repo = init_sample_repo(tmp_path / "superseded-busy-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])

    builder = "a_s_" + "1" * 32
    rev_b = "a_s_" + "2" * 32
    rev_c = "a_s_" + "3" * 32
    world.live_agents = {
        builder: ("Builder", "b-seed"),
        rev_b: ("ReviewerB", "rb-seed"),
        rev_c: ("ReviewerC", "rc-seed"),
    }

    sent: list[dict[str, Any]] = []

    async def _capture_deliver(_app: Any, recipient: str, body: str, **_kw: Any) -> str:
        sent.append({"to": recipient, "body": body})
        return f"m_{len(sent)}"

    monkeypatch.setattr(board_delivery, "deliver_via_lens_nexus_async", _capture_deliver)

    ticket = world.create_ticket(project_id, title="Superseded reviewer busy target", status="in_review")
    ticket_num = ticket.ref.removeprefix("T-")
    branch = f"feat/t{ticket_num}-superseded-busy-work"
    git(repo["root"], "checkout", "-b", branch)
    (repo["root"] / "work.txt").write_text("one\n", encoding="utf-8")
    git(repo["root"], "add", "work.txt")
    git(repo["root"], "commit", "-m", f"Work for {ticket.ref}")
    tip = git(repo["root"], "rev-parse", "HEAD")
    git(repo["root"], "checkout", "main")
    world.link_commit_attribution(
        ticket.id, to_type="commit", to_ref=tip, agent_id=builder, agent_name="Builder"
    )
    change_key = f"{repo_id}:branch:{branch}"

    real_set_assignment = ChangesStore.set_assignment
    real_tx = action_items._write_transaction
    b_saved = Event()
    c_done = Event()
    fail_next_tx_for_b = False

    def _pause_b(self: ChangesStore, *args: Any, **kwargs: Any) -> Any:
        result = real_set_assignment(self, *args, **kwargs)
        if kwargs.get("agent_id") == rev_b:
            b_saved.set()
            assert c_done.wait(timeout=5)
        return result

    @contextmanager
    def _busy_for_b():
        if fail_next_tx_for_b:
            raise RuntimeError("ticket busy")
        with real_tx() as conn:
            yield conn

    with monkeypatch.context() as mp:
        mp.setattr(ChangesStore, "set_assignment", _pause_b)
        mp.setattr(action_items, "_write_transaction", _busy_for_b)
        with ThreadPoolExecutor(1) as pool:
            fut_b = pool.submit(
                world.run,
                "activity.change_assign",
                projectId=project_id,
                changeKey=change_key,
                role="reviewer",
                agentId=rev_b,
            )
            assert b_saved.wait(timeout=5)
            # Fully assign C while B is paused before entering _write_transaction.
            res_c = world.run(
                "activity.change_assign",
                projectId=project_id,
                changeKey=change_key,
                role="reviewer",
                agentId=rev_c,
            )
            assert res_c["ticketSyncWarning"] is None
            fail_next_tx_for_b = True
            c_done.set()
            res_b = fut_b.result(timeout=5)

    # Superseded B must NOT receive a direct review request and must NOT emit an Assigned-here warning.
    assert res_b["ticketSyncWarning"] is None
    assert res_b["notified"] is False
    assert not any(m["to"] == rev_b for m in sent)

    detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert detail["reviewerId"] == rev_c


def test_agents_can_list_changes_with_a_finished_merge_in_them(world: ChangesWorld, tmp_path: Path):
    repo = init_sample_repo(tmp_path / "listed-repo")
    project_id, _repo_id = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    ticket = world.create_ticket(project_id, title="Listed", status="in_review")
    world.link_commit_attribution(
        ticket.id, to_type="merge_commit", to_ref=repo["outer_merge"], agent_id="a_s_maker", agent_name="Maker"
    )
    # What comes back is held against what the tool declares.
    listed = world.tool("activity__changes_list", MAKER, projectId=project_id)
    assert repo["outer_merge"] in {merge["oid"] for merge in listed["merges"]}


def test_every_agent_tool_answers_within_what_it_declares(world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """An answer with a field its tool does not declare is refused, so each one is called with everything filled in."""
    from lens.domains.projects import role_policies
    from lens.runtime.command import _REGISTRY

    repo = init_sample_repo(tmp_path / "answers-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"])
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    ticket = world.create_ticket(project_id, title="Draft flag", status="in_review")
    world.live_agents.update({a.agent_id: (a.name, "seed") for a in (MAKER, REVIEWER)})
    role_policies.set_policy(project_id, {"pm": MAKER.agent_id, "members": {
        MAKER.agent_id: {"roles": ["pm"]}, REVIEWER.agent_id: {"roles": ["reviewer"]}}})
    change = {"projectId": project_id, "changeKey": f"{repo_id}:branch:{repo['wip_branch']}"}
    place = {"repoId": repo_id, "branch": repo["wip_branch"]}
    called: set[str] = set()

    def call(name: str, who: PluginToolCaller, **arguments: Any) -> Any:
        called.add(name)
        return world.tool(f"activity__{name}", who, **arguments)

    async def _stub_members(body: Any = None, app_handle: Any = None) -> dict[str, Any]:
        return {
            "members": [
                {"name": "operator-human", "kind": "human"},
                {"agentId": MAKER.agent_id, "name": MAKER.name, "kind": "agent"},
                {"agentId": REVIEWER.agent_id, "name": REVIEWER.name, "kind": "agent"},
            ]
        }

    async def _stub_read_message(body: Any = None, app_handle: Any = None) -> dict[str, Any] | None:
        if isinstance(body, dict) and body.get("id") == "m_proof_all":
            return {
                "id": "m_proof_all",
                "from": "operator-human",
                "scope": "dm",
                "projectId": project_id,
                "thread": f"dm:{MAKER.agent_id}",
                "body": "approve everything for main",
                "createdAt": int(time.time() * 1000) + 60_000,
            }
        return None

    monkeypatch.setitem(_REGISTRY, "nexus.members", _stub_members)
    monkeypatch.setitem(_REGISTRY, "nexus.read_message", _stub_read_message)

    build = {"ticket": ticket.ref, "source": "test.queue", "kind": "build", "key": "run-1"}
    call("set", MAKER, **build, state="running", label="Tests")
    call("set", MAKER, **build, state="failed", label="Tests", commit=repo["wip_oid"], logPath="/logs/run.log", durationS=42)
    assert [entry["state"] for entry in call("list", MAKER, ticket=ticket.ref)["entries"]] == ["failed"]

    call("change_builder_note", MAKER, **change, **place, note="Adds the draft flag.")
    call("change_plan_template", MAKER, projectId=project_id, ticketRef=ticket.ref)
    world.run("activity.change_link_ticket", **change, ticketRef=ticket.ref)
    call("change_assign", MAKER, **change, role="reviewer", agentId=REVIEWER.agent_id)
    call("change_proof_add", MAKER, **change, proof={"kind": "test_flip", "label": "Draft", "before": "failed", "now": "passed"})
    explained = call(
        "change_explain", REVIEWER, **change, **place, title="Draft flag", summary="A flag.", explanation="Adds a flag.",
        before="No flag.", now="A flag.", implications={"risk": "None."}, steps=[{"title": "Flag", "text": "New.", "files": ["draft.py"]}],
        changesArchitecture=True, architectureNote="Adds draft flag contract.",
        tag="normal", tagReason="Small.", tags=["Draft"],
    )
    call(
        "change_architecture_approval",
        MAKER,
        **change,
        decision="approved",
        note="Fits.",
        expectedPlanRevision=explained["note"]["planRevision"],
    )
    call(
        "change_document_add",
        REVIEWER,
        **change,
        kind="note",
        text="Check flag naming.",
        expectedPlanRevision=explained["note"]["planRevision"],
    )
    call("change_verdict", REVIEWER, **change, verdict="stop", reason="Name it.")
    call(
        "change_verdict",
        REVIEWER,
        **change,
        verdict="pass",
        reason="Named.",
        expectedPlanRevision=explained["note"]["planRevision"],
        checklist=_ALL_PASS_CHECKLIST,
    )
    world.link_commit_attribution(
        ticket.id, to_type="merge_commit", to_ref=repo["outer_merge"], agent_id=MAKER.agent_id, agent_name=MAKER.name
    )
    listed = call("changes_list", MAKER, projectId=project_id, includeOlderBranches=True)
    assert listed["merges"] and repo["wip_branch"] in {branch["branch"] for branch in listed["branches"]}
    call("change_resolve", REVIEWER, **change, resolution="merged", via=repo["outer_merge"], reason="Landed in outer merge.")
    call("change_resolve", REVIEWER, **change, resolution="clear")
    call("set", MAKER, **build, state="passed", label="Tests", commit=repo["wip_oid"], durationS=18)
    approve_res = call(
        "change_approve_all",
        MAKER,
        projectId=project_id,
        repoId=repo_id,
        targetBranch="main",
        expectedTargetOid=git(repo["root"], "rev-parse", "refs/heads/main"),
        changes=[{"changeKey": change["changeKey"], "expectedHeadOid": repo["wip_oid"]}],
        proofMessageId="m_proof_all",
    )
    assert approve_res["status"] in ("merged", "empty", "not_ready")

    declared = json.loads((Path(__file__).resolve().parents[1] / "lens-plugin.json").read_text(encoding="utf-8"))
    assert called == {tool["id"] for tool in declared["contributes"]["agentTools"]}


def test_merge_ends_from_git_target_line_and_counts_under_released(
    world: ChangesWorld,
    tmp_path: Path,
):
    repo_root = tmp_path / "target-line-merge-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    # Create a separate configured target line branch (release-line) alongside main.
    git(repo_root, "branch", "release-line", "main")

    project_id, repo_id = world.create_project_with_repo(repo_root, label="line-demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    # 1. Default branch (main): unmerged branch stands at Review/Merge, then clears straight to Released on git merge.
    branch_default = "feat/default-line-work"
    git(repo_root, "checkout", "-q", "-b", branch_default, "main")
    (repo_root / "default.txt").write_text("default\n", encoding="utf-8")
    git(repo_root, "add", "default.txt")
    git(repo_root, "commit", "-q", "-m", "Default line work", at=1_700_000_100)
    git(repo_root, "checkout", "-q", "main")
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=f"{repo_id}:branch:{branch_default}", ready=True)
    world.run("activity.change_verdict", projectId=project_id, changeKey=f"{repo_id}:branch:{branch_default}", verdict="pass", checklist=_ALL_PASS_CHECKLIST)

    before_merge = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch_default)
    assert before_merge["merged"] is False
    assert before_merge["gate"]["gateId"] == "install"

    # Merge into main (default branch): no gate event needed; Merge ends by itself and counts under Released.
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{branch_default}'", branch_default, at=1_700_000_200)
    merge_oid = git(repo_root, "rev-parse", "HEAD")

    after_merge_branch = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch_default)
    assert after_merge_branch["merged"] is True
    assert after_merge_branch["gate"]["gateId"] == "done"
    assert after_merge_branch["gate"]["gateName"] == "Merged"
    assert set(after_merge_branch["gate"]["passedGateIds"]) >= {"review", "tests", "install", "done"}

    after_merge_commit = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=merge_oid)
    assert after_merge_commit["merged"] is True
    assert after_merge_commit["gate"]["gateId"] == "done"

    # 2. Configured target line (release-line): merging into main does NOT mark it merged, merging into release-line DOES.
    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, ref="release-line")
    branch_custom = "feat/custom-line-work"
    git(repo_root, "checkout", "-q", "-b", branch_custom, "release-line")
    (repo_root / "custom.txt").write_text("custom\n", encoding="utf-8")
    git(repo_root, "add", "custom.txt")
    git(repo_root, "commit", "-q", "-m", "Custom line work", at=1_700_000_300)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{branch_custom}'", branch_custom, at=1_700_000_320)
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=f"{repo_id}:branch:{branch_custom}", ready=True)

    still_unmerged = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch_custom)
    assert still_unmerged["merged"] is False
    assert still_unmerged["gate"]["gateId"] == "review"

    git(repo_root, "checkout", "-q", "release-line")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{branch_custom}'", branch_custom, at=1_700_000_340)
    git(repo_root, "checkout", "-q", "main")

    now_merged = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch_custom)
    assert now_merged["merged"] is True
    assert now_merged["gate"]["gateId"] == "done"


def _seed_reviewer_pass(
    world: ChangesWorld,
    project_id: str,
    change_key: str,
    commit_oid: str,
    *,
    actor: PluginToolCaller = REVIEWER,
) -> None:
    from lens_activity.changes_store import CHANGES_STORE, ChangeVerdict, _record_key

    rec_id = _record_key("verdict", project_id, change_key, actor.agent_id)
    with world.data.transaction(store=CHANGES_STORE) as tx:
        col = tx.collection(ChangeVerdict)
        existing = col.get(rec_id)
        if existing is None:
            col.create(
                ChangeVerdict(
                    id=rec_id,
                    project_id=project_id,
                    change_key=change_key,
                    actor_id=actor.agent_id,
                    actor_name=actor.name,
                    verdict="pass", checklist=_ALL_PASS_CHECKLIST,
                    reason="Approved",
                    commit_oid=commit_oid.strip().lower(),
                    updated_ms=1_700_000_000_000,
                )
            )
        else:
            col.update(
                rec_id,
                expected_revision=existing.revision,
                verdict="pass", checklist=_ALL_PASS_CHECKLIST,
                reason="Approved",
                commit_oid=commit_oid.strip().lower(),
            )


def test_merge_autocloses_core_and_children_once_respecting_stops_cutoff_and_other_changes(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs
    from lens_activity.changes_store import ChangesStore

    monkeypatch.setattr(ChangesStore, "now_ms", lambda _self: 1_700_001_000_000)

    repo_root = tmp_path / "merge-autoclose-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="autoclose-demo")

    # 1. Merge from BEFORE Changes was enabled must NEVER close its ticket.
    pre_ticket = world.create_ticket(project_id, title="Pre-cutoff ticket", status="in_review")
    pre_slug = pre_ticket.ref.lower().replace("-", "")
    br_pre = f"feat/{pre_slug}-before-enable-builder"
    git(repo_root, "checkout", "-q", "-b", br_pre)
    (repo_root / "pre.txt").write_text("pre\n", encoding="utf-8")
    git(repo_root, "add", "pre.txt")
    git(repo_root, "commit", "-q", "-m", "Before enable", at=1_700_000_050)
    pre_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_pre}", pre_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_pre}'", br_pre, at=1_700_000_080)
    git(repo_root, "branch", "-D", "-q", br_pre)

    # Enable Changes and mergeCloseSince AFTER the pre-cutoff merge.
    world.run(
        "activity.change_config_set",
        projectId=project_id,
        enabledAt=1_700_000_100_000,
        mergeCloseSince=1_700_000_100_000,
    )

    # 2. Offline merge AFTER enabledAt closes core + open child ONCE, never related/extraTickets.
    core = world.create_ticket(project_id, title="Merge autoclose core", status="in_review")
    child = world.create_ticket(project_id, title="Merge autoclose child", status="in_progress", parent_id=core.id)
    related = world.create_ticket(project_id, title="Unrelated extra ticket", status="in_progress")
    core_slug = core.ref.lower().replace("-", "")
    br_core = f"feat/{core_slug}-autoclose-work-builder"
    git(repo_root, "checkout", "-q", "-b", br_core)
    (repo_root / "core.txt").write_text("core\n", encoding="utf-8")
    git(repo_root, "add", "core.txt")
    git(repo_root, "commit", "-q", "-m", f"Work for {core.ref}", at=1_700_000_200)
    world.tool(
        "activity__change_explain", REVIEWER, projectId=project_id,
        changeKey=f"{repo_id}:branch:{br_core}", title="Complete the core change",
        summary="The core file is ready for merge.", before="Only the base file existed.",
        now="The branch includes the core file.", importance="normal", tags=["Core"],
    )
    passed = world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=f"{repo_id}:branch:{br_core}",
        verdict="pass", checklist=_ALL_PASS_CHECKLIST,
        reason="Approved",
    )["verdict"]
    assert passed["verdict"] == "pass"
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "in_progress"
    assert passed["ticketEffects"]["closed"] == []
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_core}'", br_core, at=1_700_000_250)
    core_merge_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_core)
    world.run(
        "activity.change_link_ticket",
        projectId=project_id,
        changeKey=f"{repo_id}:merge:{core_merge_oid}",
        ticketRef=related.ref,
    )

    from lens.domains.projects.search import _changes

    hits = asyncio.run(_changes(project_id, core_merge_oid, 5, world.app))
    assert [hit["link"] for hit in hits] == [f"lens://project/{project_id}/change/{repo_id}/merge/{core_merge_oid}"]
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "in_progress"

    # First read (as when Lens starts after an offline merge) closes core + child, leaves pre_ticket and related open.
    listing = world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(pre_ticket.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(core.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(related.id)[0] == "in_progress"
    merged_entry = next(m for m in listing["merges"] if m["oid"] == core_merge_oid)
    assert merged_entry["gate"]["gateId"] == "done"
    assert {e["ref"] for e in merged_entry["mergeCloseEffects"]["closed"]} == {core.ref, child.ref}

    # Reopen core manually -> subsequent reads must NOT re-close it (happens strictly once).
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=core.id, patch={"status": "in_progress"}, update_author="user"),
            world.app,
        )
    )
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_progress"

    # 3. A branch with an active Stop that is merged anyway closes NOTHING and says so.
    stopped_ticket = world.create_ticket(project_id, title="Stopped before merge", status="in_review")
    stopped_slug = stopped_ticket.ref.lower().replace("-", "")
    br_stopped = f"feat/{stopped_slug}-stopped-branch-builder"
    git(repo_root, "checkout", "-q", "-b", br_stopped)
    (repo_root / "stopped.txt").write_text("stopped\n", encoding="utf-8")
    git(repo_root, "add", "stopped.txt")
    git(repo_root, "commit", "-q", "-m", "Stopped work", at=1_700_000_300)
    git(repo_root, "checkout", "-q", "main")
    world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=f"{repo_id}:branch:{br_stopped}",
        verdict="stop",
        reason="Missing guard check.",
    )
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_stopped}'", br_stopped, at=1_700_000_350)
    stopped_merge_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_stopped)

    stopped_detail = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_id, oid=stopped_merge_oid
    )
    assert _read_ticket_status_and_latest_author(stopped_ticket.id)[0] != "done"
    assert stopped_detail["mergeCloseEffects"]["stopped"] is True
    assert stopped_detail["mergeCloseEffects"]["closed"] == []
    assert "merged while stopped" in stopped_detail["mergeCloseEffects"]["note"].lower()
    assert stopped_detail["gate"]["stopped"] is True

    # 4. A merge when another branch for the same ticket is still in review keeps the ticket open.
    shared_ticket = world.create_ticket(project_id, title="Two-branch ticket", status="in_review")
    shared_slug = shared_ticket.ref.lower().replace("-", "")
    br_first = f"feat/{shared_slug}-first-branch-builder"
    br_second = f"feat/{shared_slug}-second-branch-builder"
    git(repo_root, "checkout", "-q", "-b", br_first)
    (repo_root / "first.txt").write_text("first\n", encoding="utf-8")
    git(repo_root, "add", "first.txt")
    git(repo_root, "commit", "-q", "-m", "First branch", at=1_700_000_400)
    first_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_first}", first_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "checkout", "-q", "-b", br_second)
    (repo_root / "second.txt").write_text("second\n", encoding="utf-8")
    git(repo_root, "add", "second.txt")
    git(repo_root, "commit", "-q", "-m", "Second branch", at=1_700_000_420)
    second_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_second}", second_tip)
    git(repo_root, "checkout", "-q", "main")
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=f"{repo_id}:branch:{br_second}", ready=True)

    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_first}'", br_first, at=1_700_000_450)
    first_merge_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_first)

    first_detail = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_id, oid=first_merge_oid
    )
    assert _read_ticket_status_and_latest_author(shared_ticket.id)[0] == "in_progress"
    assert first_detail["mergeCloseEffects"]["closed"] == []
    assert first_detail["mergeCloseEffects"]["keptOpen"][0]["ref"] == shared_ticket.ref

    # Once the second branch merges, the ticket closes automatically.
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_second}'", br_second, at=1_700_000_480)
    git(repo_root, "branch", "-D", "-q", br_second)
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(shared_ticket.id)[0] == "done"


def test_manual_stage_moves_for_operator_with_undo_and_agent_refusal(
    world: ChangesWorld,
    tmp_path: Path,
):
    from lens.plugin.tools import PluginToolError

    repo_root = tmp_path / "manual-stage-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="manual-stage")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Manual stage ticket", status="in_review")
    child = world.create_ticket(project_id, title="Manual stage child", status="in_progress", parent_id=ticket.id)
    slug = ticket.ref.lower().replace("-", "")
    branch = f"feat/{slug}-manual-stage-builder"
    git(repo_root, "checkout", "-q", "-b", branch)
    (repo_root / "stage.txt").write_text("stage\n", encoding="utf-8")
    git(repo_root, "add", "stage.txt")
    git(repo_root, "commit", "-q", "-m", f"Work for {ticket.ref}", at=1_700_000_100)
    tip_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")
    change_key = f"{repo_id}:branch:{branch}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=change_key, ready=True)

    # 1. Agents have NO tool to move stages by hand.
    with pytest.raises(PluginToolError):
        world.tool(
            "activity__change_gate_event",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            gateId="tests",
        )

    # 2. Review stays with Pass and Stop; skipping ahead to Merge while at Review is refused.
    with pytest.raises(ValueError, match="Pass and Stop"):
        world.run("activity.change_gate_event", projectId=project_id, changeKey=change_key, gateId="review")
    with pytest.raises(ValueError, match="next stage"):
        world.run("activity.change_gate_event", projectId=project_id, changeKey=change_key, gateId="install")

    # 3. Record a failing build and pass Review -> Tests is now next.
    world.tool(
        "activity__set",
        MAKER,
        ticket=ticket.ref,
        source="lens.ext.check-queue",
        kind="build",
        key="manual-stage-run",
        state="failed",
        commit=tip_oid,
    )
    world.run("activity.change_verdict", projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    # Reopen ticket so we can verify manual "Mark as merged" closes it too.
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs

    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"status": "in_review"}, update_author="user"),
            world.app,
        )
    )
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=child.id, patch={"status": "in_progress"}, update_author="user"),
            world.app,
        )
    )

    at_tests = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert at_tests["gate"]["gateId"] == "tests"

    # Operator marks Tests by hand -> moves to Merge (install) with who and when recorded.
    world.run("activity.change_gate_event", projectId=project_id, changeKey=change_key, gateId="tests")
    at_merge = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert at_merge["gate"]["gateId"] == "install"
    assert at_merge["gateEvents"]["tests"]["by"] == "operator"
    assert at_merge["gateEvents"]["tests"]["byName"] == "You"
    assert at_merge["gateEvents"]["tests"]["at"] > 0

    # Operator marks Merge by hand -> moves to Released (done) and closes ticket + child.
    world.run("activity.change_gate_event", projectId=project_id, changeKey=change_key, gateId="install")
    at_done = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert at_done["gate"]["gateId"] == "done"
    assert at_done["gateEvents"]["install"]["byName"] == "You"
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "done"

    # Taking Merge back reopens the tickets it closed and returns to Merge.
    world.run("activity.change_gate_event", projectId=project_id, changeKey=change_key, gateId="install", undo=True)
    undone_merge = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert undone_merge["gate"]["gateId"] == "install"
    assert "install" not in undone_merge["gateEvents"]
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "in_progress"

    # Taking Tests back returns to Tests.
    world.run("activity.change_gate_event", projectId=project_id, changeKey=change_key, gateId="tests", undo=True)
    undone_tests = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert undone_tests["gate"]["gateId"] == "tests"
    assert "tests" not in undone_tests["gateEvents"]


def test_merge_close_since_skips_preexisting_merges_and_closes_only_arriving_outer_change(
    world: ChangesWorld,
    tmp_path: Path,
):
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs
    from lens_activity.changes_store import CHANGES_STORE, ProjectConfig, _record_key

    repo_root = tmp_path / "merge-close-since-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="since-demo")

    # Simulate an existing project upgraded from an earlier version: enabledAt is set in the past,
    # while merge_close_since is still 0 (never noted yet).
    from lens.domains.projects.search import _changes

    rec_id = _record_key("config", project_id)
    configs = world.data.collection(ProjectConfig)
    assert configs.get(rec_id) is None
    asyncio.run(_changes(project_id, "base", 5, world.app))
    assert configs.get(rec_id) is None
    with world.data.transaction(store=CHANGES_STORE) as tx:
        tx.collection(ProjectConfig).create(
            ProjectConfig(
                id=rec_id,
                project_id=project_id,
                enabled_at=1_700_000_000_000,
                merge_close_since=0,
                lines={},
                updated_ms=1_700_000_000_000,
            )
        )

    before = configs.get(rec_id)
    asyncio.run(_changes(project_id, "base", 5, world.app))
    assert configs.get(rec_id) == before

    # 1. Existing merges already on main AFTER enabledAt (but BEFORE first read by this version).
    old_ticket = world.create_ticket(project_id, title="Preexisting merged ticket", status="in_review")
    old_slug = old_ticket.ref.lower().replace("-", "")
    br_old = f"feat/{old_slug}-already-on-line-builder"
    git(repo_root, "checkout", "-q", "-b", br_old)
    (repo_root / "old.txt").write_text("old\n", encoding="utf-8")
    git(repo_root, "add", "old.txt")
    git(repo_root, "commit", "-q", "-m", "Already merged work", at=1_700_000_100)
    old_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_old}", old_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_old}'", br_old, at=1_700_000_120)
    old_merge_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_old)

    # First read notes mergeCloseSince once; old merge counts as Released, but its ticket stays untouched.
    first_read = world.run("activity.changes_list", projectId=project_id)
    noted_since = int(first_read["mergeCloseSince"])
    assert noted_since > 1_700_000_120_000
    assert _read_ticket_status_and_latest_author(old_ticket.id)[0] == "in_review"
    old_entry = next(m for m in first_read["merges"] if m["oid"] == old_merge_oid)
    assert old_entry["gate"]["gateId"] == "done"

    # Subsequent reads keep the same mergeCloseSince and still never close old_ticket.
    second_read = world.run("activity.changes_list", projectId=project_id)
    assert second_read["mergeCloseSince"] == noted_since
    assert _read_ticket_status_and_latest_author(old_ticket.id)[0] == "in_review"

    # 2. A new merge arriving AFTER mergeCloseSince closes its ticket strictly once.
    new_ts = (noted_since // 1000) + 60
    new_ticket = world.create_ticket(project_id, title="New post-cutoff ticket", status="in_review")
    new_slug = new_ticket.ref.lower().replace("-", "")
    br_new = f"feat/{new_slug}-arrives-after-builder"
    git(repo_root, "checkout", "-q", "-b", br_new)
    (repo_root / "new.txt").write_text("new\n", encoding="utf-8")
    git(repo_root, "add", "new.txt")
    git(repo_root, "commit", "-q", "-m", "New work", at=new_ts - 10)
    new_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_new}", new_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_new}'", br_new, at=new_ts)
    git(repo_root, "branch", "-D", "-q", br_new)

    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(new_ticket.id)[0] == "done"

    # Reopen manually -> a later read does NOT close it again.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=new_ticket.id, patch={"status": "in_progress"}, update_author="user"),
            world.app,
        )
    )
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(new_ticket.id)[0] == "in_progress"

    # 3. A big branch carrying inner merges arrives on main: ONLY the outer arriving change closes its ticket;
    #    inner merges (even with newer timestamps and tracked ChangeNotes) stay untouched.
    outer_ticket = world.create_ticket(project_id, title="Outer arrival ticket", status="in_review")
    inner_a = world.create_ticket(project_id, title="Inner merge alpha", status="in_review")
    inner_b = world.create_ticket(project_id, title="Inner merge beta", status="in_review")
    outer_slug = outer_ticket.ref.lower().replace("-", "")
    inner_a_slug = inner_a.ref.lower().replace("-", "")
    inner_b_slug = inner_b.ref.lower().replace("-", "")

    br_outer = f"feat/{outer_slug}-integration-line-builder"
    git(repo_root, "checkout", "-q", "-b", br_outer, "main")

    br_inner_a = f"feat/{inner_a_slug}-inner-alpha-builder"
    git(repo_root, "checkout", "-q", "-b", br_inner_a, br_outer)
    (repo_root / "inner_a.txt").write_text("alpha\n", encoding="utf-8")
    git(repo_root, "add", "inner_a.txt")
    git(repo_root, "commit", "-q", "-m", "Inner alpha", at=new_ts + 100)
    inner_a_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_inner_a}", inner_a_tip)
    git(repo_root, "checkout", "-q", br_outer)
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_inner_a}'", br_inner_a, at=new_ts + 110)

    br_inner_b = f"feat/{inner_b_slug}-inner-beta-builder"
    git(repo_root, "checkout", "-q", "-b", br_inner_b, br_outer)
    (repo_root / "inner_b.txt").write_text("beta\n", encoding="utf-8")
    git(repo_root, "add", "inner_b.txt")
    git(repo_root, "commit", "-q", "-m", "Inner beta", at=new_ts + 120)
    inner_b_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_inner_b}", inner_b_tip)
    # Give inner_b a tracked ChangeNote and keep its local branch ref around to prove tracked branches
    # arriving inside an outer merge do NOT close their own tickets either.
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=f"{repo_id}:branch:{br_inner_b}", ready=True)
    git(repo_root, "checkout", "-q", br_outer)
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_inner_b}'", br_inner_b, at=new_ts + 130)
    outer_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_outer}", outer_tip)

    # Now merge the big integration branch onto main.
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_outer}'", br_outer, at=new_ts + 200)
    outer_merge_oid = git(repo_root, "rev-parse", "HEAD")

    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(outer_ticket.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(inner_a.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(inner_b.id)[0] == "in_review"
    # Opening an inner merge detail also must NOT close its ticket.
    outer_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=outer_merge_oid)
    assert len(outer_detail["children"]) == 2
    world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=outer_detail["children"][0]["oid"])
    assert _read_ticket_status_and_latest_author(inner_a.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(inner_b.id)[0] == "in_review"


def test_deleted_configured_merge_line_fails_closed_on_main_merges(
    world: ChangesWorld,
    tmp_path: Path,
):
    repo_root = tmp_path / "deleted-line-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)
    git(repo_root, "branch", "release", "main")

    project_id, repo_id = world.create_project_with_repo(repo_root, label="strict-line")
    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, ref="release")
    # Seed initial state while release exists.
    world.run("activity.changes_list", projectId=project_id)

    # Delete the configured release branch, then merge a ticket branch onto main.
    git(repo_root, "branch", "-D", "-q", "release")
    ticket = world.create_ticket(project_id, title="Main merge while release missing", status="in_review")
    slug = ticket.ref.lower().replace("-", "")
    branch = f"feat/{slug}-missing-line-work"
    git(repo_root, "checkout", "-q", "-b", branch, "main")
    (repo_root / "work.txt").write_text("work\n", encoding="utf-8")
    git(repo_root, "add", "work.txt")
    git(repo_root, "commit", "-q", "-m", f"Work for {ticket.ref}", at=1_700_000_100)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{branch}'", branch, at=1_700_000_200)
    merge_oid = git(repo_root, "rev-parse", "HEAD")

    listing = world.run("activity.changes_list", projectId=project_id)
    assert listing["merges"] == []
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_review"

    branch_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert branch_detail["merged"] is False
    merge_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=merge_oid)
    assert merge_detail["merged"] is False
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_review"


def test_first_parent_arrival_tracking_skips_future_preexisting_catches_same_second_and_pages_past_two_hundred(
    world: ChangesWorld,
    tmp_path: Path,
):
    import time

    repo_root = tmp_path / "arrival-tracking-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="arrival-demo")

    # 1. Preexisting merge with a FUTURE committer timestamp already on main before first read.
    now_sec = int(time.time())
    future_sec = now_sec + 7200
    pre_future_ticket = world.create_ticket(project_id, title="Preexisting future-dated merge", status="in_review")
    pre_slug = pre_future_ticket.ref.lower().replace("-", "")
    br_future = f"feat/{pre_slug}-preexisting-future-work"
    git(repo_root, "checkout", "-q", "-b", br_future, "main")
    (repo_root / "future.txt").write_text("future\n", encoding="utf-8")
    git(repo_root, "add", "future.txt")
    git(repo_root, "commit", "-q", "-m", "Future preexisting commit", at=future_sec - 10)
    future_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_future}", future_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_future}'", br_future, at=future_sec)
    git(repo_root, "branch", "-D", "-q", br_future)

    # First read seeds the observed line tip and closes NOTHING, even the future-dated merge.
    first_read = world.run("activity.changes_list", projectId=project_id)
    first_read_sec = int(first_read["mergeCloseSince"]) // 1000
    assert _read_ticket_status_and_latest_author(pre_future_ticket.id)[0] == "in_review"

    # 2. A new merge arriving in the EXACT SAME second as first read closes immediately.
    same_sec_ticket = world.create_ticket(project_id, title="Same-second arrival", status="in_review")
    same_slug = same_sec_ticket.ref.lower().replace("-", "")
    br_same = f"feat/{same_slug}-same-second-arrival"
    git(repo_root, "checkout", "-q", "-b", br_same, "main")
    (repo_root / "same.txt").write_text("same\n", encoding="utf-8")
    git(repo_root, "add", "same.txt")
    git(repo_root, "commit", "-q", "-m", "Same-second commit", at=first_read_sec)
    same_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_same}", same_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_same}'", br_same, at=first_read_sec)
    git(repo_root, "branch", "-D", "-q", br_same)

    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(pre_future_ticket.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(same_sec_ticket.id)[0] == "done"

    # 3. More than 200 offline merges arrive at once: the oldest (205th from tip) AND newest both close.
    early_ticket = world.create_ticket(project_id, title="Rebuild search index", status="in_review")
    late_ticket = world.create_ticket(project_id, title="Migrate cache storage", status="in_review")
    early_slug = early_ticket.ref.lower().replace("-", "")
    late_slug = late_ticket.ref.lower().replace("-", "")

    main_tip = git(repo_root, "rev-parse", "main")
    tree_oid = git(repo_root, "rev-parse", "main^{tree}")

    def _plumb_merge(
        parent_main: str, subject: str, stamp: int, *, pass_branch: str | None = None
    ) -> str:
        side_oid = git(
            repo_root,
            "commit-tree",
            tree_oid,
            "-p",
            parent_main,
            "-m",
            "Side commit",
            at=stamp,
        )
        if pass_branch:
            _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{pass_branch}", side_oid)
        return git(
            repo_root,
            "commit-tree",
            tree_oid,
            "-p",
            parent_main,
            "-p",
            side_oid,
            "-m",
            subject,
            at=stamp,
        )

    base_stamp = first_read_sec + 10
    early_branch = f"feat/{early_slug}-batch-early"
    late_branch = f"feat/{late_slug}-batch-late"
    cur_tip = _plumb_merge(main_tip, f"Merge branch '{early_branch}'", base_stamp, pass_branch=early_branch)
    for idx in range(203):
        cur_tip = _plumb_merge(cur_tip, f"Merge branch 'chore/filler-item-{idx}'", base_stamp + idx + 1)
    cur_tip = _plumb_merge(cur_tip, f"Merge branch '{late_branch}'", base_stamp + 205, pass_branch=late_branch)
    git(repo_root, "update-ref", "refs/heads/main", cur_tip)

    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(early_ticket.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(late_ticket.id)[0] == "done"


def test_manual_merge_validates_inputs_rejects_repo_mismatch_recovers_on_save_failure_and_orders_undo(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from lens_activity.changes_store import ChangesStore

    monkeypatch.setattr(ChangesStore, "now_ms", lambda _self: 1_700_000_500_000)

    repo_a = tmp_path / "manual-guard-repo-a"
    repo_a.mkdir()
    git(repo_a, "init", "-q", "-b", "main")
    (repo_a / "a.txt").write_text("a\n", encoding="utf-8")
    git(repo_a, "add", "a.txt")
    git(repo_a, "commit", "-q", "-m", "Base A", at=1_700_000_000)

    repo_b = tmp_path / "manual-guard-repo-b"
    repo_b.mkdir()
    git(repo_b, "init", "-q", "-b", "main")
    (repo_b / "b.txt").write_text("b\n", encoding="utf-8")
    git(repo_b, "add", "b.txt")
    git(repo_b, "commit", "-q", "-m", "Base B", at=1_700_000_000)

    project_id, repo_a_id = world.create_project_with_repo(repo_a, label="repo-a")
    repo_b_id = world.link_repo(project_id, repo_b, label="repo-b")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Manual guard ticket", status="in_review")
    slug = ticket.ref.lower().replace("-", "")
    branch = f"feat/{slug}-manual-guards"

    # Create the same branch name in repo_b and advance repo_b to Merge while repo_a is still at Review,
    # proving repoId=repo_b with changeKey=repo_a cannot borrow repo_b's stage to mark repo_a merged.
    for root in (repo_a, repo_b):
        git(root, "checkout", "-q", "-b", branch, "main")
        (root / "work.txt").write_text("work\n", encoding="utf-8")
        git(root, "add", "work.txt")
        git(root, "commit", "-q", "-m", f"Work for {ticket.ref}", at=1_700_000_100)
        git(root, "checkout", "-q", "main")

    tip_a = git(repo_a, "rev-parse", branch)
    change_key_a = f"{repo_a_id}:branch:{branch}"
    change_key_b = f"{repo_b_id}:branch:{branch}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=change_key_a, ready=True)
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=change_key_b, ready=True)
    world.run("activity.change_verdict", projectId=project_id, changeKey=change_key_b, verdict="pass", checklist=_ALL_PASS_CHECKLIST)

    # 1. Mismatched repoId vs changeKey is rejected before checking stage or touching any ticket.
    with pytest.raises(ValueError, match="repoId does not match changeKey"):
        world.run(
            "activity.change_gate_event",
            projectId=project_id,
            changeKey=change_key_a,
            repoId=repo_b_id,
            gateId="install",
        )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_progress"

    # Now remove the duplicate branch in repo_b so repo_a is the sole change for this ticket,
    # and advance repo_a to Merge via Review pass + manual Tests.
    git(repo_b, "branch", "-D", "-q", branch)
    world.tool(
        "activity__set",
        MAKER,
        ticket=ticket.ref,
        source="lens.ext.check-queue",
        kind="build",
        key="guard-failing-run",
        state="failed",
        commit=tip_a,
    )
    world.run("activity.change_verdict", projectId=project_id, changeKey=change_key_a, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs

    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"status": "in_review"}, update_author="user"),
            world.app,
        )
    )
    world.run("activity.change_gate_event", projectId=project_id, changeKey=change_key_a, gateId="tests")

    # 2. Multiline note is rejected BEFORE closing the ticket (leaves no closed ticket without Undo).
    with pytest.raises(ValueError, match="single line"):
        world.run(
            "activity.change_gate_event",
            projectId=project_id,
            changeKey=change_key_a,
            gateId="install",
            note="first line\nsecond line",
        )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_review"
    detail_after_bad_note = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_a_id, branch=branch
    )
    assert "install" not in detail_after_bad_note["gateEvents"]

    # 3. Simulated save failure when storing ticket effects reopens the closed ticket and clears the stage.
    saw_closed_before_save: list[str] = []

    def _fail_effects(*_args: Any, **_kwargs: Any) -> Any:
        saw_closed_before_save.append(_read_ticket_status_and_latest_author(ticket.id)[0])
        raise RuntimeError("disk full while saving effects")

    with monkeypatch.context() as mp:
        mp.setattr(ChangesStore, "set_gate_event_ticket_effects", _fail_effects)
        with pytest.raises(RuntimeError, match="disk full"):
            world.run(
                "activity.change_gate_event",
                projectId=project_id,
                changeKey=change_key_a,
                gateId="install",
                note="clean single line",
            )
    assert saw_closed_before_save == ["done"]
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_review"
    detail_after_save_fail = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_a_id, branch=branch
    )
    assert "install" not in detail_after_save_fail["gateEvents"]

    # 4. Valid manual Merge succeeds, closes the ticket, and blocks undoing Tests until Merge is undone first.
    world.run(
        "activity.change_gate_event",
        projectId=project_id,
        changeKey=change_key_a,
        gateId="install",
        note="verified manually",
    )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"

    with pytest.raises(ValueError, match="Take back Merge before taking back Tests"):
        world.run(
            "activity.change_gate_event",
            projectId=project_id,
            changeKey=change_key_a,
            gateId="tests",
            undo=True,
        )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"

    # Taking back Merge first reopens the ticket, then taking back Tests succeeds cleanly.
    world.run(
        "activity.change_gate_event",
        projectId=project_id,
        changeKey=change_key_a,
        gateId="install",
        undo=True,
    )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_review"
    world.run(
        "activity.change_gate_event",
        projectId=project_id,
        changeKey=change_key_a,
        gateId="tests",
        undo=True,
    )
    final_detail = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_a_id, branch=branch
    )
    assert final_detail["gate"]["gateId"] == "tests"
    assert "tests" not in final_detail["gateEvents"]


def test_incomplete_arrival_git_log_preserves_tip_for_retry(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from lens_activity.git_reader import _Git

    repo_root = tmp_path / "incomplete-log-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="retry-tip")
    # First read seeds tip at base commit.
    world.run("activity.changes_list", projectId=project_id)

    ticket = world.create_ticket(project_id, title="Transient git log failure", status="in_review")
    slug = ticket.ref.lower().replace("-", "")
    branch = f"feat/{slug}-transient-log"
    git(repo_root, "checkout", "-q", "-b", branch, "main")
    (repo_root / "work.txt").write_text("work\n", encoding="utf-8")
    git(repo_root, "add", "work.txt")
    git(repo_root, "commit", "-q", "-m", "Work commit", at=1_700_000_100)
    branch_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{branch}", branch_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{branch}'", branch, at=1_700_000_200)
    git(repo_root, "branch", "-D", "-q", branch)

    # Inject a single exit-128 failure from `git log --no-walk=unsorted`.
    real_run = _Git.run
    failed_once = {"done": False}

    def _flaky_run(self: _Git, cwd: str, *args: str, ok: tuple[int, ...] = (0,)) -> tuple[int, bytes]:
        if "--no-walk=unsorted" in args and not failed_once["done"]:
            failed_once["done"] = True
            return 128, b""
        return real_run(self, cwd, *args, ok=ok)

    with monkeypatch.context() as mp:
        mp.setattr(_Git, "run", _flaky_run)
        world.run("activity.changes_list", projectId=project_id)

    assert failed_once["done"] is True
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_review"

    # Once git recovers, rereading sees the preserved previous tip and closes the ticket.
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"


def test_manual_merge_concurrency_planning_error_and_reopen_failure_preserve_recovery(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs
    from lens_activity import ticket_closing
    from lens_activity.changes_store import ChangesStore

    repo_root = tmp_path / "manual-merge-recovery-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="recovery-demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    core = world.create_ticket(project_id, title="Ship billing export", status="in_review")
    child = world.create_ticket(project_id, title="Refresh invoice archive", status="in_progress", parent_id=core.id)
    slug = core.ref.lower().replace("-", "")
    branch = f"feat/{slug}-manual-recovery"
    git(repo_root, "checkout", "-q", "-b", branch, "main")
    (repo_root / "work.txt").write_text("work\n", encoding="utf-8")
    git(repo_root, "add", "work.txt")
    git(repo_root, "commit", "-q", "-m", f"Work for {core.ref}", at=1_700_000_100)
    git(repo_root, "checkout", "-q", "main")
    change_key = f"{repo_id}:branch:{branch}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=change_key, ready=True)
    world.run("activity.change_verdict", projectId=project_id, changeKey=change_key, verdict="pass", checklist=_ALL_PASS_CHECKLIST)

    # Reopen core and child so manual Merge will close both.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=core.id, patch={"status": "in_review"}, update_author="user"),
            world.app,
        )
    )
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=child.id, patch={"status": "in_progress"}, update_author="user"),
            world.app,
        )
    )

    # 1. Failed closure planning raises and does NOT record Merge.
    def _boom_plan(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("board unavailable")

    with monkeypatch.context() as mp:
        mp.setattr(ticket_closing, "plan_pass_ticket_closing", _boom_plan)
        with pytest.raises(ValueError, match="Could not check tickets to close"):
            world.run("activity.change_gate_event", projectId=project_id, changeKey=change_key, gateId="install")
    detail_after_plan_fail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert "install" not in detail_after_plan_fail["gateEvents"]
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_review"

    # 2. Concurrent duplicate manual Merge: pause first before record_gate_event, complete second, resume first.
    real_record = ChangesStore.record_gate_event
    first_paused = Event()
    second_done = Event()
    calls = {"count": 0}

    def _pause_first(self: ChangesStore, *args: Any, **kwargs: Any) -> Any:
        calls["count"] += 1
        if calls["count"] == 1:
            first_paused.set()
            assert second_done.wait(timeout=5)
        return real_record(self, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(ChangesStore, "record_gate_event", _pause_first)
        with ThreadPoolExecutor(1) as pool:
            fut_first = pool.submit(
                world.run,
                "activity.change_gate_event",
                projectId=project_id,
                changeKey=change_key,
                gateId="install",
            )
            assert first_paused.wait(timeout=5)
            # Second completes while first is paused before record_gate_event.
            world.run("activity.change_gate_event", projectId=project_id, changeKey=change_key, gateId="install")
            second_done.set()
            with pytest.raises(ValueError, match="already marked"):
                fut_first.result(timeout=5)

    assert _read_ticket_status_and_latest_author(core.id)[0] == "done"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "done"

    # 3. Undo fails when reopening child is refused: surfaces error, keeps gate event with retry info for child.
    real_update = action_items.action_item_update_impl

    async def _refuse_child(args: Any, app_handle: Any) -> Any:
        if args.id == child.id:
            raise RuntimeError("child reopen blocked")
        return await real_update(args, app_handle)

    with monkeypatch.context() as mp:
        mp.setattr(action_items, "action_item_update_impl", _refuse_child)
        with pytest.raises(ValueError, match="was not reopened"):
            world.run(
                "activity.change_gate_event",
                projectId=project_id,
                changeKey=change_key,
                gateId="install",
                undo=True,
            )

    # Core reopened, child is still Done, and Merge remains marked with child's retry entry intact.
    assert _read_ticket_status_and_latest_author(core.id)[0] == "in_review"
    assert _read_ticket_status_and_latest_author(child.id)[0] == "done"
    mid_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert "install" in mid_detail["gateEvents"]
    remaining = mid_detail["gateEvents"]["install"]["ticketEffects"]["closed"]
    assert [entry["ref"] for entry in remaining] == [child.ref]

    # Retrying Undo once the board recovers reopens child and clears the Merge gate event.
    world.run(
        "activity.change_gate_event",
        projectId=project_id,
        changeKey=change_key,
        gateId="install",
        undo=True,
    )
    assert _read_ticket_status_and_latest_author(child.id)[0] == "in_progress"
    final_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert "install" not in final_detail["gateEvents"]


def test_reviewer_reminder_on_ticket_pass_and_one_hour_idle_wait_respects_job_switch(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from lens.domains.board import delivery as board_delivery
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects.action_items import _write_transaction

    repo_root = tmp_path / "review-reminder-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="reminder-demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    builder_id = "a_s_" + "a" * 32
    reviewer_id = "a_s_" + "b" * 32
    other_reviewer_id = "a_s_" + "c" * 32
    world.live_agents = {
        builder_id: ("Builder", "builder-seed"),
        reviewer_id: ("Reviewer", "reviewer-seed"),
        other_reviewer_id: ("ReviewerTwo", "reviewer-two-seed"),
    }

    sent: list[dict[str, Any]] = []

    async def _capture_deliver(_app: Any, recipient: str, body: str, **_kw: Any) -> str:
        sent.append({"to": recipient, "body": body})
        return f"m_rem_{len(sent)}"

    monkeypatch.setattr(board_delivery, "deliver_via_lens_nexus_async", _capture_deliver)

    # 1. Ticket passed directly while its open change has no verdict -> immediate short message to reviewer, pass NOT refused.
    # A second open branch on the same ticket assigned to another reviewer must NOT be sent to ticket reviewer A.
    ticket_pass = world.create_ticket(project_id, title="Direct pass reminder check", status="in_review")
    slug_pass = ticket_pass.ref.lower().replace("-", "")
    br_pass = f"feat/{slug_pass}-direct-pass-work"
    br_other_reviewer = f"feat/{slug_pass}-assigned-elsewhere"
    git(repo_root, "checkout", "-q", "-b", br_pass, "main")
    (repo_root / "pass.txt").write_text("work\n", encoding="utf-8")
    git(repo_root, "add", "pass.txt")
    git(repo_root, "commit", "-q", "-m", f"Work for {ticket_pass.ref}", at=1_700_000_100)
    git(repo_root, "checkout", "-q", "-b", br_other_reviewer, "main")
    (repo_root / "other.txt").write_text("other work\n", encoding="utf-8")
    git(repo_root, "add", "other.txt")
    git(repo_root, "commit", "-q", "-m", f"Other branch for {ticket_pass.ref}", at=1_700_000_150)
    git(repo_root, "checkout", "-q", "main")

    # Assign br_other_reviewer to other_reviewer_id directly on the change before the ticket pass.
    world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=f"{repo_id}:branch:{br_other_reviewer}",
        role="reviewer",
        agentId=other_reviewer_id,
    )

    with _write_transaction() as conn:
        board_store.ensure_board_schema(conn)
        board_store._ensure_board_item_from_canonical_conn(conn, ticket_pass.id)
        started = board_store.start_review_round_conn(
            conn,
            item_id=ticket_pass.id,
            reviewer_id=reviewer_id,
            actor=builder_id,
            status="in_review",
        )
        verdict_ev = board_store.record_review_verdict_conn(
            conn,
            item_id=ticket_pass.id,
            round_ref=started["roundRef"],
            verdict="PASS",
            body="Looks good",
            actor=reviewer_id,
            actor_name="Reviewer",
        )

    # Process the ticket-pass event: pass stands and reviewer gets one short reminder ONLY for their own branch.
    board_hooks.process_event(verdict_ev["event"])
    assert len(sent) == 1
    assert sent[0]["to"] == reviewer_id
    assert f"You passed {ticket_pass.ref}, but the change is still open" in sent[0]["body"]
    assert f"lens://project/{project_id}/change/{repo_id}/branch/{br_pass}" in sent[0]["body"]
    assert br_other_reviewer not in sent[0]["body"]

    # Re-processing the same event does NOT double-send.
    board_hooks.process_event(verdict_ev["event"])
    assert len(sent) == 1

    # A mirrored change PASS (with changeKey set) does NOT trigger a spurious "forgot the change" reminder.
    mirrored_event = dict(verdict_ev["event"])
    mirrored_event["id"] = "ev_mirrored_pass_check"
    mirrored_event["payload"] = {**verdict_ev["event"]["payload"], "changeKey": f"{repo_id}:branch:{br_pass}"}
    board_hooks.process_event(mirrored_event)
    assert len(sent) == 1

    # When the Jobs-page switch is OFF, passing another ticket sends nothing.
    ticket_off = world.create_ticket(project_id, title="Disabled job switch check", status="in_review")
    slug_off = ticket_off.ref.lower().replace("-", "")
    br_off = f"feat/{slug_off}-switch-off-work"
    git(repo_root, "checkout", "-q", "-b", br_off, "main")
    (repo_root / "off.txt").write_text("off\n", encoding="utf-8")
    git(repo_root, "add", "off.txt")
    git(repo_root, "commit", "-q", "-m", f"Work for {ticket_off.ref}", at=1_700_000_200)
    git(repo_root, "checkout", "-q", "main")
    with _write_transaction() as conn:
        board_store.ensure_board_schema(conn)
        board_store._ensure_board_item_from_canonical_conn(conn, ticket_off.id)
        started_off = board_store.start_review_round_conn(
            conn, item_id=ticket_off.id, reviewer_id=reviewer_id, actor=builder_id, status="in_review"
        )
        verdict_off = board_store.record_review_verdict_conn(
            conn, item_id=ticket_off.id, round_ref=started_off["roundRef"], verdict="PASS", body="ok", actor=reviewer_id
        )
    unreg = board_hooks.register_review_reminder_enabled_check(lambda: False)
    try:
        board_hooks.process_event(verdict_off["event"])
    finally:
        unreg()
    assert len(sent) == 1
    git(repo_root, "branch", "-D", "-q", br_off)

    # 2. Waiting change: quiet under 1h and while reviewer is working; sends ONCE after 1h while reviewer is idle.
    ticket_wait = world.create_ticket(project_id, title="Waiting review reminder check", status="in_review")
    slug_wait = ticket_wait.ref.lower().replace("-", "")
    br_wait = f"feat/{slug_wait}-waiting-review"
    git(repo_root, "checkout", "-q", "-b", br_wait, "main")
    (repo_root / "wait.txt").write_text("wait\n", encoding="utf-8")
    git(repo_root, "add", "wait.txt")
    git(repo_root, "commit", "-q", "-m", f"Work for {ticket_wait.ref}", at=1_700_000_300)
    git(repo_root, "checkout", "-q", "main")
    with _write_transaction() as conn:
        board_store.ensure_board_schema(conn)
        board_store._ensure_board_item_from_canonical_conn(conn, ticket_wait.id)
        board_store.start_review_round_conn(
            conn, item_id=ticket_wait.id, reviewer_id=reviewer_id, actor=builder_id, status="in_review"
        )
    wait_start_ms = int(time.time() * 1000)

    facts_box: dict[str, dict[str, Any]] = {}

    async def _fake_facts(_app: Any) -> dict[str, dict[str, Any]]:
        return dict(facts_box)

    monkeypatch.setattr(board_delivery, "collect_nexus_runtime_facts_async", _fake_facts)

    # Wire verb rejects caller-supplied nowMs and uses server clock only.
    with pytest.raises(Exception):
        world.run(
            "activity.review_reminder_check", projectId=project_id, nowMs=wait_start_ms + 75 * 60 * 1000
        )

    from lens_activity.changes_store import ChangesStore

    clock = {"now": wait_start_ms + 30 * 60 * 1000}
    monkeypatch.setattr(ChangesStore, "now_ms", staticmethod(lambda: clock["now"]))

    # Under 1 hour (30m) even while idle -> nothing sent.
    facts_box[reviewer_id] = {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0}
    res_early = world.run("activity.review_reminder_check", projectId=project_id)
    assert res_early["reminded"] == 0
    assert len(sent) == 1

    # Over 1 hour (75m) while reviewer IS working -> nothing sent.
    clock["now"] = wait_start_ms + 75 * 60 * 1000
    facts_box[reviewer_id] = {"fresh": True, "turnActive": True, "backgroundTasks": 0, "liveSubagents": 0}
    res_busy = world.run("activity.review_reminder_check", projectId=project_id)
    assert res_busy["reminded"] == 0
    assert len(sent) == 1

    # Over 1 hour (75m) while reviewer is idle, BUT Jobs-page switch is OFF -> nothing sent.
    facts_box[reviewer_id] = {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0}
    unreg_sched = board_hooks.register_review_reminder_enabled_check(lambda: False)
    try:
        res_disabled = world.run("activity.review_reminder_check", projectId=project_id)
    finally:
        unreg_sched()
    assert res_disabled["reminded"] == 0
    assert res_disabled.get("skipped") == "disabled"
    assert len(sent) == 1

    # Over 1 hour (75m) while reviewer is NOT working and switch is ON -> sends ONCE to reviewer only, with change link.
    res_due = world.run("activity.review_reminder_check", projectId=project_id)
    assert res_due["reminded"] == 1
    assert len(sent) == 2
    assert sent[1]["to"] == reviewer_id
    assert ticket_wait.ref in sent[1]["body"]
    assert f"lens://project/{project_id}/change/{repo_id}/branch/{br_wait}" in sent[1]["body"]

    # Running again 3 hours later -> NEVER sends a second message (strictly once, no escalation).
    clock["now"] = wait_start_ms + 4 * 60 * 60 * 1000
    res_again = world.run("activity.review_reminder_check", projectId=project_id)
    assert res_again["reminded"] == 0
    assert len(sent) == 2


def test_builtin_review_reminder_job_seeds_on_jobs_page_and_tracks_switch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    import sys

    nexus_root = Path(__file__).resolve().parents[2] / "lens.nexus"
    if str(nexus_root) not in sys.path:
        sys.path.insert(0, str(nexus_root))
    fake_nexus = tmp_path / "nexus"
    fake_nexus.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_nexus.chmod(0o755)
    monkeypatch.setenv("NEXUS_BIN", str(fake_nexus))
    from lens_nexus_plugin.nexus_loops_fallback import FallbackLoopService
    from lens_nexus_plugin.review_reminder_job import (
        REVIEW_REMINDER_JOB_NAME,
        ensure_review_reminder_job,
        is_review_reminder_job_enabled,
    )

    fallback = FallbackLoopService(tmp_path / "jobs-state")
    monkeypatch.setattr(sys, "executable", "/opt/transient-worktree/.venv/bin/egregore-lens-desktop")
    first = ensure_review_reminder_job(fallback)
    assert first["seeded"] is True
    job_id = first["id"]
    assert Path(first["script"]).is_file()
    assert is_review_reminder_job_enabled(fallback) is True
    seeded_row = next(row for row in fallback.snapshot()["loops"] if row["id"] == job_id)
    assert "transient-worktree" not in seeded_row["command"]
    assert "-I" in seeded_row["command"]

    # Idempotent second call never duplicates the job.
    second = ensure_review_reminder_job(fallback)
    assert second["seeded"] is False
    assert second["id"] == job_id
    loops = fallback.snapshot()["loops"]
    matching = [row for row in loops if row["name"] == REVIEW_REMINDER_JOB_NAME]
    assert len(matching) == 1

    # Turning the switch off on the Jobs page flips the reader to False; turning back on flips to True.
    fallback.set_enabled(job_id, False)
    assert is_review_reminder_job_enabled(fallback) is False
    fallback.set_enabled(job_id, True)
    assert is_review_reminder_job_enabled(fallback) is True

    # Deleting the job keeps it permanently off and never re-seeds it.
    fallback.delete(job_id)
    assert is_review_reminder_job_enabled(fallback) is False
    third = ensure_review_reminder_job(fallback)
    assert third["seeded"] is False

    # Execute the deployed standalone script with isolated `python3 -I` against a real AF_UNIX reply.sock.
    import socket
    import struct

    data_home = tmp_path / "lens-home"
    sock_path = data_home / "comment-reply" / "reply.sock"
    sock_path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    received: list[dict[str, Any]] = []

    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sock_path))
    sock_path.chmod(0o600)
    srv.listen(2)
    srv.settimeout(5.0)

    def _serve_one() -> None:
        conn, _ = srv.accept()
        with conn:
            hdr = conn.recv(4)
            (n,) = struct.unpack(">I", hdr)
            body = b""
            while len(body) < n:
                body += conn.recv(n - len(body))
            received.append(json.loads(body.decode("utf-8")))
            resp = json.dumps({"v": 1, "ok": True, "result": {"reminded": 0, "checked": 1}}).encode("utf-8")
            conn.sendall(struct.pack(">I", len(resp)) + resp)

    t = threading.Thread(target=_serve_one, daemon=True)
    t.start()
    try:
        import shlex

        proc = subprocess.run(
            [*shlex.split(seeded_row["command"]), "--data-home", str(data_home)],
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        )
    finally:
        t.join(timeout=5)
        srv.close()

    assert len(received) == 1
    assert received[0]["kind"] == "cli_invoke"
    assert received[0]["method"] == "activity.review_reminder_check"
    assert json.loads(proc.stdout)["ok"] is True

    # LoopCommands must NOT mark built-in jobs seeded after a transient seeding failure; it retries on next list.
    from lens_nexus_plugin import loop_commands

    fallback_retry = FallbackLoopService(tmp_path / "jobs-retry-state")
    attempts = {"pending": 0, "reminder": 0}

    def _ok_pending(_svc: Any) -> dict[str, Any]:
        attempts["pending"] += 1
        return {"seeded": True}

    def _flaky_reminder(svc: Any) -> dict[str, Any]:
        attempts["reminder"] += 1
        if attempts["reminder"] == 1:
            raise OSError("temporary scheduler lock")
        return ensure_review_reminder_job(svc)

    monkeypatch.setattr(loop_commands, "ensure_pending_installs_job", _ok_pending)
    monkeypatch.setattr(loop_commands, "ensure_review_reminder_job", _flaky_reminder)
    cmds = loop_commands.LoopCommands(lambda: None, service=fallback_retry, seed_builtin_jobs=False)
    cmds._seed_builtin_jobs = True
    cmds._seed_builtin_jobs_sync()
    assert attempts == {"pending": 1, "reminder": 1}
    assert cmds._pending_installs_seeded is True
    assert cmds._review_reminder_seeded is False
    assert cmds._builtin_seeded is False

    # Next loops_list retries ONLY the failed job and marks seeding complete once both succeed.
    orig_snapshot = fallback_retry.snapshot
    monkeypatch.setattr(
        fallback_retry,
        "snapshot",
        lambda *a, **kw: {**orig_snapshot(*a, **kw), "scheduler": "in-process", "companion_ready": True},
    )
    asyncio.run(cmds.loops_list(loop_commands.LoopScope()))
    assert attempts == {"pending": 1, "reminder": 2}
    assert cmds._review_reminder_seeded is True
    assert cmds._builtin_seeded is True
    assert is_review_reminder_job_enabled(fallback_retry) is True


def test_still_to_do_note_in_progress_merge_guard_and_manual_done(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs
    from lens.stores.scaffold_cache import _connect_ui_cache_db
    from lens_activity.changes_store import ChangesStore

    eight_days_s = 8 * 24 * 60 * 60
    base_now_s = 1_700_000_500 + eight_days_s
    monkeypatch.setattr(ChangesStore, "now_ms", lambda _self: base_now_s * 1000)

    repo_root = tmp_path / "ticket-guard-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="guard-demo")
    world.run(
        "activity.change_config_set",
        projectId=project_id,
        enabledAt=1_700_000_000_000,
        mergeCloseSince=1_700_000_000_000,
    )

    ticket = world.create_ticket(project_id, title="Multi-part guarded ticket", status="in_review")
    slug = ticket.ref.lower().replace("-", "")

    # 1. Three active branches: one ready for review, one in progress, one in review, plus one stale (>7d).
    br_stale = f"feat/{slug}-stale-note-builder"
    git(repo_root, "checkout", "-q", "-b", br_stale)
    (repo_root / "stale.ts").write_text("export const stale = 1;\n", encoding="utf-8")
    git(repo_root, "add", "stale.ts")
    git(repo_root, "commit", "-q", "-m", "Stale part", at=1_700_000_100)

    git(repo_root, "checkout", "-q", "main")
    br_wip = f"feat/{slug}-wip-part-builder"
    git(repo_root, "checkout", "-q", "-b", br_wip)
    (repo_root / "wip.ts").write_text("export const wip = 1;\n", encoding="utf-8")
    git(repo_root, "add", "wip.ts")
    git(repo_root, "commit", "-q", "-m", "WIP part", at=base_now_s - 3600)

    git(repo_root, "checkout", "-q", "main")
    br_rev = f"feat/{slug}-review-part-builder"
    git(repo_root, "checkout", "-q", "-b", br_rev)
    (repo_root / "rev.ts").write_text("export const rev = 1;\n", encoding="utf-8")
    git(repo_root, "add", "rev.ts")
    git(repo_root, "commit", "-q", "-m", "Review part", at=base_now_s - 1800)
    ck_rev = f"{repo_id}:branch:{br_rev}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=ck_rev, ready=True)

    git(repo_root, "checkout", "-q", "main")
    br_pass = f"feat/{slug}-first-pass-builder"
    git(repo_root, "checkout", "-q", "-b", br_pass)
    (repo_root / "pass.ts").write_text("export const pass = 1;\n", encoding="utf-8")
    git(repo_root, "add", "pass.ts")
    git(repo_root, "commit", "-q", "-m", "First pass part", at=base_now_s - 600)
    ck_pass = f"{repo_id}:branch:{br_pass}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=ck_pass, ready=True)

    detail_three = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_pass)
    assert detail_three["passPlan"]["buttonLabel"] == "Pass it"
    assert "1 of 3 changes passed" in detail_three["passPlan"]["note"]
    assert br_stale in detail_three["passPlan"]["note"]

    # 2. Merging a passed br_pass while sibling branches (including stale open ones) remain open keeps ticket open.
    pass_tip = git(repo_root, "rev-parse", br_pass)
    _seed_reviewer_pass(world, project_id, ck_pass, pass_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_pass}'", br_pass, at=base_now_s - 300)
    first_merge_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_pass)
    merge_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=first_merge_oid)
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_progress"
    assert merge_detail["mergeCloseEffects"]["closed"] == []
    assert "1 of 4 changes passed" in merge_detail["mergeCloseEffects"]["note"]

    # 3. Merge br_wip -> only br_rev remains; add a "Still to do:" note in action_item_updates.
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_wip}'", br_wip, at=base_now_s - 200)
    git(repo_root, "branch", "-D", "-q", br_wip)
    with _connect_ui_cache_db() as conn:
        conn.execute(
            """
            INSERT INTO action_item_updates (id, item_id, kind, body, author, source, auto, created_at)
            VALUES (?, ?, 'note', ?, 'peer', 'cli', 0, ?)
            """,
            ("upd_still_1", ticket.id, "Still to do: add final migration note", float(base_now_s - 150) * 1000.0),
        )
        conn.commit()

    # Even when br_rev is the last unpassed branch, "Still to do:" keeps the ticket open.
    detail_note = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_rev)
    assert detail_note["passPlan"]["buttonLabel"] == "Pass it"
    assert 'Still to do: add final migration note' in detail_note["passPlan"]["note"]
    assert br_stale in detail_note["passPlan"]["note"]

    pass_held = world.run("activity.change_verdict", projectId=project_id, changeKey=ck_rev, verdict="pass", checklist=_ALL_PASS_CHECKLIST)["verdict"]
    assert pass_held["ticketEffects"]["closed"] == []
    assert 'Still to do: add final migration note' in pass_held["ticketEffects"]["note"]
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_progress"

    # 4. A later "Nothing left to do" in comment_entries clears the earlier action_item_updates note.
    with _connect_ui_cache_db() as conn:
        conn.execute(
            """
            INSERT INTO comment_threads (id, ref_number, subject_kind, subject_version, subject_key, subject_json, project_id, state, created_at)
            VALUES (?, 9001, 'task', 1, ?, '{}', ?, 'open', ?)
            """,
            ("thr_guard_1", ticket.id, project_id, float(base_now_s - 100) * 1000.0),
        )
        conn.execute(
            """
            INSERT INTO comment_entries (id, thread_id, number, kind, author_type, author_id, author_label, source, body, created_at)
            VALUES (?, ?, 1, 'note', 'user', 'u_1', 'User', 'local_user', ?, ?)
            """,
            ("ent_clear_1", "thr_guard_1", "Nothing left to do — ready to close.", float(base_now_s - 90) * 1000.0),
        )
        conn.commit()

    world.run("activity.change_verdict", projectId=project_id, changeKey=ck_rev, verdict="withdraw")
    detail_cleared = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_rev)
    assert detail_cleared["passPlan"]["willClose"] == []
    assert detail_cleared["passPlan"]["keptOpen"] == []
    assert br_stale in detail_cleared["passPlan"]["note"]

    # 5. A new "Still to do:" in comment_entries holds the ticket open on merge, too; manual Done still works.
    with _connect_ui_cache_db() as conn:
        conn.execute(
            """
            INSERT INTO comment_entries (id, thread_id, number, kind, author_type, author_id, author_label, source, body, created_at)
            VALUES (?, ?, 2, 'note', 'user', 'u_1', 'User', 'local_user', ?, ?)
            """,
            ("ent_still_2", "thr_guard_1", "Still to do: update release notes", float(base_now_s - 80) * 1000.0),
        )
        conn.commit()

    rev_tip = git(repo_root, "rev-parse", br_rev)
    _seed_reviewer_pass(world, project_id, ck_rev, rev_tip)
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_rev}'", br_rev, at=base_now_s - 60)
    rev_merge_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_rev)
    rev_merge_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=rev_merge_oid)
    assert rev_merge_detail["mergeCloseEffects"]["closed"] == []
    assert "Still to do: update release notes" in rev_merge_detail["mergeCloseEffects"]["note"]
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_progress"

    # Manual move to Done remains allowed at any time.
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"status": "done"}, update_author="user"),
            world.app,
        )
    )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"


def test_sibling_pass_tip_binding_and_deleted_merged_branch_pass_counting(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity.changes_store import ChangesStore

    base_now_s = 1_700_000_500
    monkeypatch.setattr(ChangesStore, "now_ms", lambda _self: base_now_s * 1000)

    repo_root = tmp_path / "tip-bind-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.ts").write_text("export const v = 1;\n", encoding="utf-8")
    git(repo_root, "add", "base.ts")
    git(repo_root, "commit", "-q", "-m", "initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="tip-demo")
    world.run(
        "activity.change_config_set",
        projectId=project_id,
        enabledAt=1_700_000_000_000,
        mergeCloseSince=1_700_000_000_000,
    )

    # Case 1: Pass A, commit new work on A, pass B -> ticket must stay open in in_progress.
    t_tip = world.create_ticket(project_id, title="Tip-bound sibling pass", status="in_review")
    s_tip = t_tip.ref.lower().replace("-", "")
    br_a = f"feat/{s_tip}-part-a"
    br_b = f"feat/{s_tip}-part-b"

    git(repo_root, "checkout", "-q", "-b", br_a)
    (repo_root / "a.ts").write_text("export const a = 1;\n", encoding="utf-8")
    git(repo_root, "add", "a.ts")
    git(repo_root, "commit", "-q", "-m", "A v1", at=1_700_000_100)
    ck_a = f"{repo_id}:branch:{br_a}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=ck_a, ready=True)

    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "checkout", "-q", "-b", br_b)
    (repo_root / "b.ts").write_text("export const b = 1;\n", encoding="utf-8")
    git(repo_root, "add", "b.ts")
    git(repo_root, "commit", "-q", "-m", "B v1", at=1_700_000_120)
    ck_b = f"{repo_id}:branch:{br_b}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=ck_b, ready=True)

    world.run("activity.change_verdict", projectId=project_id, changeKey=ck_a, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(t_tip.id)[0] == "in_progress"

    # New commit on A invalidates the earlier pass on A.
    git(repo_root, "checkout", "-q", br_a)
    (repo_root / "a.ts").write_text("export const a = 2;\n", encoding="utf-8")
    git(repo_root, "add", "a.ts")
    git(repo_root, "commit", "-q", "-m", "A v2", at=1_700_000_150)
    git(repo_root, "checkout", "-q", "main")

    detail_b = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_b)
    assert detail_b["passPlan"]["buttonLabel"] == "Pass it"
    assert "1 of 2 changes passed" in detail_b["passPlan"]["note"]
    world.run("activity.change_verdict", projectId=project_id, changeKey=ck_b, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(t_tip.id)[0] == "in_progress"

    # Detail on A after A v2 invalidates A's earlier pass in gate/fromBefore (allowing a fresh pass).
    detail_a_stale = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_a)
    assert "review" not in detail_a_stale["gate"]["passedGateIds"]
    stale_pass = next(v for v in detail_a_stale["verdicts"] if v["verdict"] == "pass")
    assert stale_pass.get("fromBefore") is True
    assert stale_pass["commitOid"] != detail_a_stale["oid"]

    # Race check: if A v3 lands right after A v2 pass is saved (before ticket closing runs), ticket stays open.
    orig_set_verdict = ChangesStore.set_verdict

    def _race_commit_after_save(self: Any, *args: Any, **kwargs: Any) -> Any:
        stored = orig_set_verdict(self, *args, **kwargs)
        if args[1] == ck_a and kwargs.get("verdict") == "pass":
            git(repo_root, "checkout", "-q", br_a)
            (repo_root / "a.ts").write_text("export const a = 3;\n", encoding="utf-8")
            git(repo_root, "add", "a.ts")
            git(repo_root, "commit", "-q", "-m", "A v3", at=1_700_000_180)
            git(repo_root, "checkout", "-q", "main")
        return stored

    with monkeypatch.context() as mp:
        mp.setattr(ChangesStore, "set_verdict", _race_commit_after_save)
        raced = world.run("activity.change_verdict", projectId=project_id, changeKey=ck_a, verdict="pass", checklist=_ALL_PASS_CHECKLIST)["verdict"]
    assert raced["ticketEffects"]["closed"] == []
    assert "new commits" in raced["ticketEffects"]["note"].lower()
    assert _read_ticket_status_and_latest_author(t_tip.id)[0] == "in_progress"

    _merge_for_review(repo_root, br_a)
    # A fresh pass on A v3 (no race) closes the ticket cleanly.
    world.run("activity.change_verdict", projectId=project_id, changeKey=ck_a, verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(t_tip.id)[0] == "done"

    # A stop verdict is preserved even after new commits land on the branch.
    t_stop = world.create_ticket(project_id, title="Stop preserved across new tip", status="in_review")
    s_stop = t_stop.ref.lower().replace("-", "")
    br_stop = f"feat/{s_stop}-stopped"
    git(repo_root, "checkout", "-q", "-b", br_stop)
    (repo_root / "stop.ts").write_text("export const s = 1;\n", encoding="utf-8")
    git(repo_root, "add", "stop.ts")
    git(repo_root, "commit", "-q", "-m", "S v1", at=1_700_000_190)
    ck_stop = f"{repo_id}:branch:{br_stop}"
    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=ck_stop, ready=True)
    world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=ck_stop, verdict="stop", reason="Needs guard.")
    (repo_root / "stop.ts").write_text("export const s = 2;\n", encoding="utf-8")
    git(repo_root, "add", "stop.ts")
    git(repo_root, "commit", "-q", "-m", "S v2", at=1_700_000_195)
    git(repo_root, "checkout", "-q", "main")
    detail_stop = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_stop)
    assert detail_stop["gate"]["stopped"] is True
    assert not any(v.get("fromBefore") for v in detail_stop["verdicts"] if v["verdict"] == "stop")

    # Case 2: Pass X, merge and delete X, preview Y while Z is open -> "2 of 3 changes passed".
    t_del = world.create_ticket(project_id, title="Merged deleted sibling", status="in_review")
    s_del = t_del.ref.lower().replace("-", "")
    br_x = f"feat/{s_del}-part-x"
    br_y = f"feat/{s_del}-part-y"
    br_z = f"feat/{s_del}-part-z"

    for br, stamp in ((br_x, 1_700_000_200), (br_y, 1_700_000_220), (br_z, 1_700_000_240)):
        git(repo_root, "checkout", "-q", "main")
        git(repo_root, "checkout", "-q", "-b", br)
        (repo_root / f"{br.split('-')[-1]}.ts").write_text("export const ok = 1;\n", encoding="utf-8")
        git(repo_root, "add", f"{br.split('-')[-1]}.ts")
        git(repo_root, "commit", "-q", "-m", br, at=stamp)
        world.run("activity.change_ready_for_review", projectId=project_id, changeKey=f"{repo_id}:branch:{br}", ready=True)

    git(repo_root, "checkout", "-q", "main")
    world.run("activity.change_verdict", projectId=project_id, changeKey=f"{repo_id}:branch:{br_x}", verdict="pass", checklist=_ALL_PASS_CHECKLIST)
    assert _read_ticket_status_and_latest_author(t_del.id)[0] == "in_progress"

    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_x}'", br_x, at=1_700_000_260)
    git(repo_root, "branch", "-D", "-q", br_x)

    detail_y = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_y)
    assert detail_y["passPlan"]["buttonLabel"] == "Pass it"
    assert "2 of 3 changes passed" in detail_y["passPlan"]["note"]
    assert _read_ticket_status_and_latest_author(t_del.id)[0] == "in_progress"


def test_split_change_detail_and_files_endpoints_return_coherent_head_and_pass_plan(
    world: ChangesWorld, tmp_path: Path
):
    repo_root = tmp_path / "split-detail-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.py").write_text("x = 1\n", encoding="utf-8")
    git(repo_root, "add", "base.py")
    git(repo_root, "commit", "-q", "-m", "Initial", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root)
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    ticket = world.create_ticket(project_id, title="Fast opening change", status="in_review")
    slug = ticket.ref.lower().replace("-", "")
    branch = f"feat/{slug}-fast-open"

    git(repo_root, "checkout", "-q", "-b", branch)
    (repo_root / "alpha.py").write_text("a = 1\nb = 2\nc = 3\n", encoding="utf-8")
    (repo_root / "beta.py").write_text("b = 1\n", encoding="utf-8")
    git(repo_root, "add", "alpha.py", "beta.py")
    git(repo_root, "commit", "-q", "-m", "Add alpha and beta", at=1_700_000_050)
    head_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")

    # First read: fast metadata omits files, children, and passPlan and marks filesLoaded=False.
    initial_detail = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=branch,
        includeFiles=False,
    )
    assert initial_detail["filesLoaded"] is False
    assert initial_detail["files"] == []
    assert initial_detail["filesCount"] is None
    assert initial_detail["additions"] is None
    assert initial_detail["deletions"] is None
    assert initial_detail["children"] == []
    assert initial_detail["passPlan"] is None
    assert initial_detail["headOid"] == head_oid
    assert initial_detail["changeKey"] == f"{repo_id}:branch:{branch}"

    # Follow-up read: change_files returns matching changeKey + headOid, sorted files, counts, and passPlan.
    files_bundle = world.run(
        "activity.change_files",
        projectId=project_id,
        repoId=repo_id,
        branch=branch,
    )
    assert files_bundle["filesLoaded"] is True
    assert files_bundle["changeKey"] == initial_detail["changeKey"]
    assert files_bundle["headOid"] == initial_detail["headOid"]
    assert files_bundle["filesCount"] == 2
    assert files_bundle["filesTruncated"] is False
    assert files_bundle["nextCursor"] is None
    assert [f["path"] for f in files_bundle["files"]] == ["alpha.py", "beta.py"]
    assert files_bundle["additions"] == 4
    assert files_bundle["deletions"] == 0
    assert files_bundle["passPlan"] is not None
    assert files_bundle["passPlan"]["willClose"] == []
    assert files_bundle["passPlan"]["buttonLabel"] == "Pass it"


def test_branch_merged_another_way_detected_by_patch_and_noop_merge_and_cached(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity.git_reader import GitChangesReader

    now_s = int(time.time())
    base_ts = now_s - 600

    repo_root = tmp_path / "merged-other-way-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "app.py").write_text("line1 = 1\nline2 = 2\nline3 = 3\nline4 = 4\nline5 = 5\n", encoding="utf-8")
    git(repo_root, "add", "app.py")
    git(repo_root, "commit", "-q", "-m", "Initial", at=base_ts)

    project_id, repo_id = world.create_project_with_repo(repo_root)
    world.run(
        "activity.change_config_set",
        projectId=project_id,
        enabledAt=(base_ts - 600) * 1000,
        mergeCloseSince=(base_ts - 600) * 1000,
    )
    # Seed initial tip on main before branches land.
    world.run("activity.changes_list", projectId=project_id)

    # 1. Patch-equivalent cherry-pick branch (with ticket).
    t_cherry = world.create_ticket(project_id, title="Cherry picked work", status="in_review")
    s_cherry = t_cherry.ref.lower().replace("-", "")
    br_cherry = f"fix/{s_cherry}-cherry-work"
    git(repo_root, "checkout", "-q", "-b", br_cherry)
    (repo_root / "cherry.py").write_text("value = 'cherry'\n", encoding="utf-8")
    git(repo_root, "add", "cherry.py")
    git(repo_root, "commit", "-q", "-m", "Cherry fix", at=base_ts + 40)
    cherry_commit = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "cherry-pick", cherry_commit, at=base_ts + 60)
    main_cherry_oid = git(repo_root, "rev-parse", "HEAD")

    # 2. No-op 3-way merge branch (squashed into main with different commit structure + unrelated main edit).
    br_squash = "feat/squashed-other-way"
    git(repo_root, "checkout", "-q", "-b", br_squash)
    (repo_root / "sq.py").write_text("step = 1\n", encoding="utf-8")
    git(repo_root, "add", "sq.py")
    git(repo_root, "commit", "-q", "-m", "Part one", at=base_ts + 70)
    (repo_root / "sq.py").write_text("step = 2\n", encoding="utf-8")
    git(repo_root, "add", "sq.py")
    git(repo_root, "commit", "-q", "-m", "Part two", at=base_ts + 80)
    git(repo_root, "checkout", "-q", "main")
    (repo_root / "sq.py").write_text("step = 2\n", encoding="utf-8")
    (repo_root / "other.py").write_text("other = True\n", encoding="utf-8")
    git(repo_root, "add", "sq.py", "other.py")
    git(repo_root, "commit", "-q", "-m", "Land squashed work and other file", at=base_ts + 90)

    # 3. Empty-commit branch must NOT be falsely flagged as merged another way.
    br_empty = "feat/empty-wip"
    git(repo_root, "checkout", "-q", "-b", br_empty)
    git(repo_root, "commit", "-q", "--allow-empty", "-m", "Empty placeholder", at=base_ts + 95)
    git(repo_root, "checkout", "-q", "main")

    check_calls = 0
    sync_calls = 0
    in_list_call = False
    real_check = GitChangesReader.check_branch_merged_another_way

    def _counting_check(self, *args, **kwargs):
        nonlocal check_calls, sync_calls
        check_calls += 1
        if in_list_call:
            sync_calls += 1
        return real_check(self, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(GitChangesReader, "check_branch_merged_another_way", _counting_check)
        world.events.clear()
        world.event_signal.clear()
        in_list_call = True
        try:
            first_listed = world.run("activity.changes_list", projectId=project_id)
        finally:
            in_list_call = False

        # Request path never runs merged-another-way git checks synchronously; unchecked branches report pending.
        assert sync_calls == 0
        first_by_branch = {b["branch"]: b for b in first_listed["branches"]}
        assert first_by_branch[br_cherry].get("mergeCheckStatus") == "pending"
        assert first_by_branch[br_squash].get("mergeCheckStatus") == "pending"
        assert first_by_branch[br_empty].get("mergeCheckStatus") == "pending"

        # Background worker completes checks and publishes a refresh so the page updates itself.
        assert world.wait_for_background_checks(timeout=10.0)
        assert world.event_signal.is_set()

        listed = world.run("activity.changes_list", projectId=project_id)
        open_branches = {b["branch"]: b for b in listed["branches"]}
        assert br_cherry not in open_branches
        assert br_squash not in open_branches
        assert br_empty in open_branches
        assert open_branches[br_empty].get("mergeCheckStatus") is None

        merged_by_branch = {m["branch"]: m for m in listed["merges"] if m.get("branch")}
        assert br_cherry in merged_by_branch
        assert merged_by_branch[br_cherry]["merged"] is True
        assert merged_by_branch[br_cherry]["mergedAnotherWay"]["method"] == "cherry"
        assert merged_by_branch[br_cherry]["mergedAnotherWay"]["viaOid"] == main_cherry_oid

        assert br_squash in merged_by_branch
        assert merged_by_branch[br_squash]["merged"] is True
        assert merged_by_branch[br_squash]["mergedAnotherWay"]["method"] == "noop_merge"
        assert merged_by_branch[br_squash]["mergedAnotherWay"]["viaOid"] is not None

        # Branches merged another way display as merged on Changes, but NEVER auto-close tickets.
        assert _read_ticket_status_and_latest_author(t_cherry.id)[0] == "in_review"

        # Second read with unchanged branch + main hits persistent BranchMergeCheck cache (zero new checks).
        calls_after_first = check_calls
        assert calls_after_first > 0
        world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_cherry, includeFiles=False)
        assert check_calls == calls_after_first

    # Follow-up commit B on the cherry-picked branch reopens it in Changes until cherry-picked,
    # and cherry-picking B STILL never auto-closes the ticket (even with a reviewer pass).
    git(repo_root, "checkout", "-q", br_cherry)
    (repo_root / "cherry.py").write_text("value = 'cherry-b'\n", encoding="utf-8")
    git(repo_root, "add", "cherry.py")
    git(repo_root, "commit", "-q", "-m", "Cherry follow-up B", at=base_ts + 120)
    cherry_commit_b = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_cherry}", cherry_commit_b)
    git(repo_root, "checkout", "-q", "main")

    assert _read_ticket_status_and_latest_author(t_cherry.id)[0] == "in_review"
    listed_reopened_b = world.run("activity.changes_list", projectId=project_id)
    assert world.wait_for_background_checks(timeout=10.0)
    listed_reopened_b = world.run("activity.changes_list", projectId=project_id)
    assert br_cherry in {b["branch"] for b in listed_reopened_b["branches"]}

    git(repo_root, "cherry-pick", cherry_commit_b, at=base_ts + 140)
    world.run("activity.changes_list", projectId=project_id)
    assert world.wait_for_background_checks(timeout=10.0)
    listed_after_b = world.run("activity.changes_list", projectId=project_id)
    assert br_cherry not in {b["branch"] for b in listed_after_b["branches"]}
    assert _read_ticket_status_and_latest_author(t_cherry.id)[0] == "in_review"


def test_merge_autoclose_guards_block_todo_unpassed_merged_another_way_and_other_open_branches(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs
    from lens_activity.changes_store import ChangesStore

    eight_days_s = 8 * 24 * 60 * 60
    base_now_s = 1_700_000_500 + eight_days_s
    monkeypatch.setattr(ChangesStore, "now_ms", lambda _self: base_now_s * 1000)

    repo_root = tmp_path / "autoclose-guards-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.py").write_text("base = 1\n", encoding="utf-8")
    git(repo_root, "add", "base.py")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="autoclose-guards")
    world.run(
        "activity.change_config_set",
        projectId=project_id,
        enabledAt=(base_now_s - 3600) * 1000,
        mergeCloseSince=(base_now_s - 3600) * 1000,
    )
    # Seed tip on main.
    world.run("activity.changes_list", projectId=project_id)

    # 1. Todo ticket + branch cherry-picked ("merged another way") -> NEVER closes from Todo,
    #    even after unrelated main commits, and even if a passed branch is directly merged while Todo.
    todo_ticket = world.create_ticket(project_id, title="Unfinished review sender fix", status="todo")
    todo_slug = todo_ticket.ref.lower().replace("-", "")
    br_todo_cherry = f"fix/{todo_slug}-cherry-partial-builder"
    git(repo_root, "checkout", "-q", "-b", br_todo_cherry, "main")
    (repo_root / "sender.py").write_text("sender = 'partial'\n", encoding="utf-8")
    git(repo_root, "add", "sender.py")
    git(repo_root, "commit", "-q", "-m", "Partial sender fix", at=base_now_s - 600)
    cherry_sha = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_todo_cherry}", cherry_sha)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "cherry-pick", cherry_sha, at=base_now_s - 500)

    world.run("activity.changes_list", projectId=project_id)
    assert world.wait_for_background_checks(timeout=10.0)
    listed_todo = world.run("activity.changes_list", projectId=project_id)
    assert any(m.get("branch") == br_todo_cherry and m.get("merged") for m in listed_todo["merges"])
    assert _read_ticket_status_and_latest_author(todo_ticket.id)[0] == "todo"

    # Unrelated commit on main + reread still leaves Todo untouched.
    (repo_root / "unrelated.txt").write_text("tick\n", encoding="utf-8")
    git(repo_root, "add", "unrelated.txt")
    git(repo_root, "commit", "-q", "-m", "Unrelated main commit", at=base_now_s - 450)
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(todo_ticket.id)[0] == "todo"

    # Even a direct merge of a reviewer-passed branch NEVER auto-closes a ticket standing in Todo.
    br_todo_direct = f"fix/{todo_slug}-direct-merge-builder"
    git(repo_root, "checkout", "-q", "-b", br_todo_direct, "main")
    (repo_root / "sender_direct.py").write_text("direct = 1\n", encoding="utf-8")
    git(repo_root, "add", "sender_direct.py")
    git(repo_root, "commit", "-q", "-m", "Direct merge work", at=base_now_s - 400)
    direct_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_todo_direct}", direct_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_todo_direct}'", br_todo_direct, at=base_now_s - 380)
    git(repo_root, "branch", "-D", "-q", br_todo_direct)
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(todo_ticket.id)[0] == "todo"

    # 2. Multi-branch ticket with an untouched open sibling branch (even older than 7 days / pre-enabledAt):
    #    neither a cherry-picked sibling nor a passed directly-merged sibling may close the ticket.
    multi_ticket = world.create_ticket(project_id, title="Multi-branch board feature", status="in_review")
    multi_slug = multi_ticket.ref.lower().replace("-", "")
    br_open_sibling = f"feat/{multi_slug}-open-sibling-builder"
    git(repo_root, "checkout", "-q", "-b", br_open_sibling, "main")
    (repo_root / "sibling_open.py").write_text("open_work = 1\n", encoding="utf-8")
    git(repo_root, "add", "sibling_open.py")
    git(repo_root, "commit", "-q", "-m", "Open sibling work", at=1_700_000_100)
    git(repo_root, "checkout", "-q", "main")

    br_cherry_sibling = f"fix/{multi_slug}-cherry-sibling-builder"
    git(repo_root, "checkout", "-q", "-b", br_cherry_sibling, "main")
    (repo_root / "sibling_cherry.py").write_text("cherry_work = 1\n", encoding="utf-8")
    git(repo_root, "add", "sibling_cherry.py")
    git(repo_root, "commit", "-q", "-m", "Cherry sibling fix", at=base_now_s - 340)
    sib_cherry_sha = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "cherry-pick", sib_cherry_sha, at=base_now_s - 330)
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(multi_ticket.id)[0] == "in_review"

    br_passed_sibling = f"feat/{multi_slug}-passed-sibling-builder"
    git(repo_root, "checkout", "-q", "-b", br_passed_sibling, "main")
    (repo_root / "sibling_passed.py").write_text("passed_work = 1\n", encoding="utf-8")
    git(repo_root, "add", "sibling_passed.py")
    git(repo_root, "commit", "-q", "-m", "Passed sibling part", at=base_now_s - 300)
    passed_sib_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_passed_sibling}", passed_sib_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_passed_sibling}'", br_passed_sibling, at=base_now_s - 280)
    git(repo_root, "branch", "-D", "-q", br_passed_sibling)
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(multi_ticket.id)[0] != "done"

    # 3. Direct merge without a reviewer pass, or with a pass on an earlier commit (unreviewed follow-up),
    #    closes NOTHING.
    unpassed_ticket = world.create_ticket(project_id, title="Unreviewed merge guard", status="in_review")
    unpassed_slug = unpassed_ticket.ref.lower().replace("-", "")
    br_unpassed = f"feat/{unpassed_slug}-no-pass-builder"
    git(repo_root, "checkout", "-q", "-b", br_unpassed, "main")
    (repo_root / "unpassed.py").write_text("step = 1\n", encoding="utf-8")
    git(repo_root, "add", "unpassed.py")
    git(repo_root, "commit", "-q", "-m", "Reviewed commit", at=base_now_s - 250)
    reviewed_sha = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_unpassed}", reviewed_sha)
    (repo_root / "unpassed.py").write_text("step = 2\n", encoding="utf-8")
    git(repo_root, "add", "unpassed.py")
    git(repo_root, "commit", "-q", "-m", "Unreviewed follow-up", at=base_now_s - 240)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_unpassed}'", br_unpassed, at=base_now_s - 230)
    unpassed_merge_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_unpassed)

    unpassed_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=unpassed_merge_oid)
    assert _read_ticket_status_and_latest_author(unpassed_ticket.id)[0] == "in_review"
    assert unpassed_detail["mergeCloseEffects"]["unpassed"] is True
    assert unpassed_detail["mergeCloseEffects"]["closed"] == []

    # 4. Explicit manual link (activity.change_link_ticket) on a plain-named open branch holds the ticket open,
    #    and a custom gate event with id "review" never substitutes for an actual current-tip reviewer PASS.
    linked_ticket = world.create_ticket(project_id, title="Linked plain branch guard", status="in_review")
    linked_slug = linked_ticket.ref.lower().replace("-", "")
    br_plain = "feat/plain-linked-open"
    git(repo_root, "checkout", "-q", "-b", br_plain, "main")
    (repo_root / "plain.py").write_text("plain = 1\n", encoding="utf-8")
    git(repo_root, "add", "plain.py")
    git(repo_root, "commit", "-q", "-m", "Plain open branch work", at=base_now_s - 220)
    git(repo_root, "checkout", "-q", "main")
    world.run(
        "activity.change_link_ticket",
        projectId=project_id,
        changeKey=f"{repo_id}:branch:{br_plain}",
        ticketRef=linked_ticket.ref,
    )
    tc_listed = world.run("activity.ticket_changes", itemId=linked_ticket.id)
    assert any(c.get("branch") == br_plain for c in (tc_listed.get("changes") or ()))

    br_linked_merged = f"feat/{linked_slug}-merged-while-plain-open"
    git(repo_root, "checkout", "-q", "-b", br_linked_merged, "main")
    (repo_root / "linked_merged.py").write_text("done_part = 1\n", encoding="utf-8")
    git(repo_root, "add", "linked_merged.py")
    git(repo_root, "commit", "-q", "-m", "Merged part", at=base_now_s - 215)
    linked_merged_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_linked_merged}", linked_merged_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_linked_merged}'", br_linked_merged, at=base_now_s - 210)
    git(repo_root, "branch", "-D", "-q", br_linked_merged)
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(linked_ticket.id)[0] != "done"

    # Board link on a non-tip commit of a plain-named open branch also holds the ticket open.
    board_linked_ticket = world.create_ticket(project_id, title="Invoice archive sync", status="in_review")
    board_slug = board_linked_ticket.ref.lower().replace("-", "")
    br_board_plain = "feat/plain-board-open"
    git(repo_root, "checkout", "-q", "-b", br_board_plain, "main")
    (repo_root / "board_plain.py").write_text("step = 1\n", encoding="utf-8")
    git(repo_root, "add", "board_plain.py")
    git(repo_root, "commit", "-q", "-m", "First board-linked commit", at=base_now_s - 208)
    board_linked_sha = git(repo_root, "rev-parse", "HEAD")
    (repo_root / "board_plain.py").write_text("step = 2\n", encoding="utf-8")
    git(repo_root, "add", "board_plain.py")
    git(repo_root, "commit", "-q", "-m", "Follow-up tip commit", at=base_now_s - 206)
    git(repo_root, "checkout", "-q", "main")
    world.link_commit_attribution(
        board_linked_ticket.id,
        to_type="commit",
        to_ref=board_linked_sha,
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )
    br_board_merged = f"feat/{board_slug}-merged-while-board-open"
    git(repo_root, "checkout", "-q", "-b", br_board_merged, "main")
    (repo_root / "board_merged.py").write_text("part = 1\n", encoding="utf-8")
    git(repo_root, "add", "board_merged.py")
    git(repo_root, "commit", "-q", "-m", "Board merged part", at=base_now_s - 204)
    board_merged_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_board_merged}", board_merged_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_board_merged}'", br_board_merged, at=base_now_s - 203)
    git(repo_root, "branch", "-D", "-q", br_board_merged)
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(board_linked_ticket.id)[0] != "done"

    # Custom gate event keyed "review" on commit A followed by commit B and merge without any PASS closes NOTHING.
    from lens_activity.changes_store import CHANGES_STORE, ChangeNote, _record_key

    gate_ticket = world.create_ticket(project_id, title="Custom review gate fallback guard", status="in_review")
    gate_slug = gate_ticket.ref.lower().replace("-", "")
    br_gate = f"feat/{gate_slug}-custom-review-gate"
    git(repo_root, "checkout", "-q", "-b", br_gate, "main")
    (repo_root / "gate.py").write_text("gate = 'a'\n", encoding="utf-8")
    git(repo_root, "add", "gate.py")
    git(repo_root, "commit", "-q", "-m", "Commit A", at=base_now_s - 202)
    gate_a_sha = git(repo_root, "rev-parse", "HEAD")
    ck_gate = f"{repo_id}:branch:{br_gate}"
    with world.data.transaction(store=CHANGES_STORE) as tx:
        tx.collection(ChangeNote).create(
            ChangeNote(
                id=_record_key("note", project_id, ck_gate),
                project_id=project_id,
                change_key=ck_gate,
                repo_id=repo_id,
                branch=br_gate,
                gate_events={"review": {"by": "operator", "byName": "You", "at": base_now_s * 1000, "oid": gate_a_sha}},
                updated_ms=base_now_s * 1000,
            )
        )
    (repo_root / "gate.py").write_text("gate = 'b'\n", encoding="utf-8")
    git(repo_root, "add", "gate.py")
    git(repo_root, "commit", "-q", "-m", "Commit B", at=base_now_s - 201)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_gate}'", br_gate, at=base_now_s - 200)
    gate_merge_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_gate)
    gate_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=gate_merge_oid)
    assert _read_ticket_status_and_latest_author(gate_ticket.id)[0] == "in_review"
    assert gate_detail["mergeCloseEffects"]["unpassed"] is True
    assert gate_detail["mergeCloseEffects"]["closed"] == []

    # 5. Concurrent PASS->STOP during arrival scan and newly added sibling worktree after warm cache both block close.
    from lens_activity.git_reader import GitChangesReader

    race_ticket = world.create_ticket(project_id, title="Concurrent stop verdict race", status="in_review")
    race_slug = race_ticket.ref.lower().replace("-", "")
    br_race = f"feat/{race_slug}-race-stop"
    git(repo_root, "checkout", "-q", "-b", br_race, "main")
    (repo_root / "race.py").write_text("race = 1\n", encoding="utf-8")
    git(repo_root, "add", "race.py")
    git(repo_root, "commit", "-q", "-m", "Race work", at=base_now_s - 196)
    race_tip = git(repo_root, "rev-parse", "HEAD")
    ck_race = f"{repo_id}:branch:{br_race}"
    _seed_reviewer_pass(world, project_id, ck_race, race_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_race}'", br_race, at=base_now_s - 195)
    race_merge_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "branch", "-D", "-q", br_race)

    real_arrivals = GitChangesReader.list_first_parent_arrivals
    switched = {"done": False}

    def _arrivals_then_stop(self, *args: Any, **kwargs: Any):
        out = real_arrivals(self, *args, **kwargs)
        if not switched["done"]:
            switched["done"] = True
            from lens_activity.changes_store import ChangeVerdict

            rec_id = _record_key("verdict", project_id, ck_race, REVIEWER.agent_id)
            with world.data.transaction(store=CHANGES_STORE) as tx:
                col = tx.collection(ChangeVerdict)
                v = col.get(rec_id)
                assert v is not None
                col.update(
                    rec_id,
                    expected_revision=v.revision,
                    verdict="stop",
                    reason="Late stop arrived during scan",
                )
        return out

    with monkeypatch.context() as mp:
        mp.setattr(GitChangesReader, "list_first_parent_arrivals", _arrivals_then_stop)
        world.run("activity.changes_list", projectId=project_id)
    assert switched["done"] is True
    assert _read_ticket_status_and_latest_author(race_ticket.id)[0] == "in_review"
    race_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=race_merge_oid)
    assert race_detail["mergeCloseEffects"]["stopped"] is True
    assert race_detail["mergeCloseEffects"]["closed"] == []

    # Warm branch_worktree_map cache, then add a sibling worktree carrying the ticket slug on a plain branch.
    wt_ticket = world.create_ticket(project_id, title="Fresh worktree cache guard", status="in_review")
    wt_slug = wt_ticket.ref.lower().replace("-", "")
    br_wt_plain = "feat/plain-wt-sibling"
    git(repo_root, "checkout", "-q", "-b", br_wt_plain, "main")
    (repo_root / "wt_plain.py").write_text("wt = 1\n", encoding="utf-8")
    git(repo_root, "add", "wt_plain.py")
    git(repo_root, "commit", "-q", "-m", "Plain sibling commit", at=base_now_s - 194)
    git(repo_root, "checkout", "-q", "main")
    # Warm worktree cache via a normal read BEFORE creating the worktree folder.
    world.run("activity.changes_list", projectId=project_id)
    wt_dir = tmp_path / f"{wt_slug}-open"
    git(repo_root, "worktree", "add", "-q", str(wt_dir), br_wt_plain)
    br_wt_merged = f"feat/{wt_slug}-merged-with-wt"
    git(repo_root, "checkout", "-q", "-b", br_wt_merged, "main")
    (repo_root / "wt_merged.py").write_text("wt_merged = 1\n", encoding="utf-8")
    git(repo_root, "add", "wt_merged.py")
    git(repo_root, "commit", "-q", "-m", "Merged branch while worktree sibling open", at=base_now_s - 193)
    wt_merged_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_wt_merged}", wt_merged_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_wt_merged}'", br_wt_merged, at=base_now_s - 192)
    git(repo_root, "branch", "-D", "-q", br_wt_merged)
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(wt_ticket.id)[0] != "done"
    git(repo_root, "worktree", "remove", "--force", str(wt_dir))

    # 6. Positive control + fail-closed on scan error: single branch passed at its exact merged tip,
    #    no other open branches, in_review ticket -> stays open when sibling scan fails, then closes ONCE
    #    after recovery; if moved back to todo, further main commits never re-close it.

    clean_ticket = world.create_ticket(project_id, title="Clean passed merge", status="in_review")
    clean_slug = clean_ticket.ref.lower().replace("-", "")
    br_clean = f"feat/{clean_slug}-clean-passed-builder"
    git(repo_root, "checkout", "-q", "-b", br_clean, "main")
    (repo_root / "clean.py").write_text("clean = True\n", encoding="utf-8")
    git(repo_root, "add", "clean.py")
    git(repo_root, "commit", "-q", "-m", "Clean reviewed work", at=base_now_s - 190)
    clean_tip = git(repo_root, "rev-parse", "HEAD")
    _seed_reviewer_pass(world, project_id, f"{repo_id}:branch:{br_clean}", clean_tip)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge branch '{br_clean}'", br_clean, at=base_now_s - 180)
    git(repo_root, "branch", "-D", "-q", br_clean)

    real_wt_map = GitChangesReader.branch_worktree_map

    def _failing_wt_map(self, real: str, *, git: Any = None, strict: bool = False):
        if strict:
            raise RuntimeError("transient worktree scan failure")
        return real_wt_map(self, real, git=git, strict=strict)

    with monkeypatch.context() as mp:
        mp.setattr(GitChangesReader, "branch_worktree_map", _failing_wt_map)
        world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(clean_ticket.id)[0] == "in_review"

    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(clean_ticket.id)[0] == "done"

    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=clean_ticket.id, patch={"status": "todo"}, update_author="user"),
            world.app,
        )
    )
    (repo_root / "unrelated2.txt").write_text("tick2\n", encoding="utf-8")
    git(repo_root, "add", "unrelated2.txt")
    git(repo_root, "commit", "-q", "-m", "Later main commit", at=base_now_s - 100)
    world.run("activity.changes_list", projectId=project_id)
    assert _read_ticket_status_and_latest_author(clean_ticket.id)[0] == "todo"


def test_manual_change_resolve_marks_merged_or_not_needed_and_reopens_on_clear(
    world: ChangesWorld, tmp_path: Path
):
    repo_root = tmp_path / "manual-resolve-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "seed.py").write_text("seed = 1\n", encoding="utf-8")
    git(repo_root, "add", "seed.py")
    git(repo_root, "commit", "-q", "-m", "Seed", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root)
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Alternative repair", status="in_review")
    slug = ticket.ref.lower().replace("-", "")
    br_manual = f"fix/{slug}-manual-merge"
    br_drop = f"fix/{slug}-dropped-attempt"

    git(repo_root, "checkout", "-q", "-b", br_manual)
    (repo_root / "alt.py").write_text("alt = 1\n", encoding="utf-8")
    git(repo_root, "add", "alt.py")
    git(repo_root, "commit", "-q", "-m", "Original repair", at=1_700_000_020)
    git(repo_root, "checkout", "-q", "main")

    git(repo_root, "checkout", "-q", "-b", br_drop)
    (repo_root / "drop.py").write_text("drop = 1\n", encoding="utf-8")
    git(repo_root, "add", "drop.py")
    git(repo_root, "commit", "-q", "-m", "Abandoned attempt", at=1_700_000_025)
    git(repo_root, "checkout", "-q", "main")

    (repo_root / "different.py").write_text("other = 2\n", encoding="utf-8")
    git(repo_root, "add", "different.py")
    git(repo_root, "commit", "-q", "-m", "Landed another way", at=1_700_000_030)
    via_oid = git(repo_root, "rev-parse", "HEAD")

    ck_manual = f"{repo_id}:branch:{br_manual}"
    ck_drop = f"{repo_id}:branch:{br_drop}"

    # 1. Mark the abandoned attempt as not needed -> leaves open list and stops holding the ticket open.
    world.run(
        "activity.change_resolve",
        projectId=project_id,
        changeKey=ck_drop,
        resolution="not_needed",
        reason="Replaced by cleaner design",
    )
    listed_after_drop = world.run("activity.changes_list", projectId=project_id, includeOlderBranches=True)
    assert br_drop not in {b["branch"] for b in listed_after_drop["branches"]}
    older_drop = next(b for b in listed_after_drop["olderBranches"] if b["branch"] == br_drop)
    assert older_drop["notNeeded"]["reason"] == "Replaced by cleaner design"

    # 2. Mark the manual branch as merged with via_oid -> leaves open list, shows mergedAnotherWay, closes ticket.
    world.run(
        "activity.change_resolve",
        projectId=project_id,
        changeKey=ck_manual,
        resolution="merged",
        via=via_oid,
        reason="Fix included in broader refactor",
    )
    # Repeating the merged mark preserves the original close receipt so clear still reopens the ticket.
    world.run(
        "activity.change_resolve",
        projectId=project_id,
        changeKey=ck_manual,
        resolution="merged",
        via=via_oid,
        reason="Fix included in broader refactor",
    )
    listed_after_merge = world.run("activity.changes_list", projectId=project_id)
    assert br_manual not in {b["branch"] for b in listed_after_merge["branches"]}
    merged_entry = next(m for m in listed_after_merge["merges"] if m.get("branch") == br_manual)
    assert merged_entry["merged"] is True
    assert merged_entry["mergedAnotherWay"]["method"] == "manual"
    assert merged_entry["mergedAnotherWay"]["viaOid"] == via_oid
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"

    # 3. Take back the manual merged mark -> branch returns to open list and ticket reopens safely.
    world.run(
        "activity.change_resolve",
        projectId=project_id,
        changeKey=ck_manual,
        resolution="clear",
    )
    listed_after_clear = world.run("activity.changes_list", projectId=project_id)
    assert br_manual in {b["branch"] for b in listed_after_clear["branches"]}
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_review"

    # 4. Mark merged, manually reopen the ticket to in_review, mark merged again on the same tip,
    #    then clear -> newest closure receipt replaces the earlier one so clear reopens to in_review.
    from lens.domains.projects import action_items
    from lens.domains.projects.action_items import ActionItemUpdateArgs

    world.run(
        "activity.change_resolve",
        projectId=project_id,
        changeKey=ck_manual,
        resolution="merged",
        via=via_oid,
        reason="First mark",
    )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket.id, patch={"status": "in_review"}),
            world.app,
        )
    )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_review"
    world.run(
        "activity.change_resolve",
        projectId=project_id,
        changeKey=ck_manual,
        resolution="merged",
        via=via_oid,
        reason="Second mark after manual reopen",
    )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "done"
    world.run(
        "activity.change_resolve",
        projectId=project_id,
        changeKey=ck_manual,
        resolution="clear",
    )
    assert _read_ticket_status_and_latest_author(ticket.id)[0] == "in_review"


def test_attribution_cache_invalidates_when_repo_commits_or_branches_move(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity import attribution_read

    repo_root = tmp_path / "attr-cache-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "a.py").write_text("a = 1\n", encoding="utf-8")
    git(repo_root, "add", "a.py")
    git(repo_root, "commit", "-q", "-m", "Init", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root)
    attribution_read.invalidate_project_attribution(project_id)

    full_loads = 0
    orig_parse = attribution_read._parse_metadata

    def _spy_parse(*args, **kwargs):
        nonlocal full_loads
        full_loads += 1
        return orig_parse(*args, **kwargs)

    # Create one ticket so _parse_metadata is called during an uncached load.
    world.create_ticket(project_id, title="Cache check", status="todo")

    with monkeypatch.context() as mp:
        mp.setattr(attribution_read, "_parse_metadata", _spy_parse)
        # First call populates attribution cache.
        world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch="main", includeFiles=False)
        after_first = full_loads
        assert after_first > 0

        # Immediate second call with unchanged DB and unchanged git refs hits attribution cache.
        world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch="main", includeFiles=False)
        assert full_loads == after_first

        # Adding a new branch/commit changes repo_stamp_sig and drops cached attribution immediately.
        git(repo_root, "checkout", "-q", "-b", "feat/new-branch")
        (repo_root / "b.py").write_text("b = 2\n", encoding="utf-8")
        git(repo_root, "add", "b.py")
        git(repo_root, "commit", "-q", "-m", "New branch commit", at=1_700_000_050)
        git(repo_root, "checkout", "-q", "main")

        world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch="main", includeFiles=False)
        assert full_loads > after_first


def test_merged_another_way_rejects_merge_only_edits_and_whitespace_literal_differences(
    tmp_path: Path,
):
    from lens_activity.git_reader import GitChangesReader

    repo_root = tmp_path / "strict-merge-proof-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "city.py").write_text('CITY = "Old"\n', encoding="utf-8")
    git(repo_root, "add", "city.py")
    git(repo_root, "commit", "-q", "-m", "Base", at=1_700_000_000)

    # 1. Distinct whitespace inside a string literal ("NewYork" vs "New York") must stay open.
    git(repo_root, "checkout", "-q", "-b", "fix/city-literal")
    (repo_root / "city.py").write_text('CITY = "NewYork"\n', encoding="utf-8")
    git(repo_root, "add", "city.py")
    git(repo_root, "commit", "-q", "-m", "Set city literal", at=1_700_000_010)
    ws_tip = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "main")
    (repo_root / "city.py").write_text('CITY = "New York"\n', encoding="utf-8")
    git(repo_root, "add", "city.py")
    git(repo_root, "commit", "-q", "-m", "Set city with space", at=1_700_000_020)
    main_after_city = git(repo_root, "rev-parse", "HEAD")

    # 2. A branch whose non-merge commit was cherry-picked onto main, plus a merge commit that
    #    alone added a file missing on main, must NOT be marked merged another way.
    git(repo_root, "checkout", "-q", "-b", "feat/side-helper", main_after_city)
    (repo_root / "side.py").write_text("SIDE = 1\n", encoding="utf-8")
    git(repo_root, "add", "side.py")
    git(repo_root, "commit", "-q", "-m", "Side commit", at=1_700_000_030)
    side_oid = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "-b", "feat/merge-only-file", main_after_city)
    (repo_root / "shared.py").write_text("SHARED = 1\n", encoding="utf-8")
    git(repo_root, "add", "shared.py")
    git(repo_root, "commit", "-q", "-m", "Shared work", at=1_700_000_040)
    shared_oid = git(repo_root, "rev-parse", "HEAD")
    # Merge side_oid with --no-commit and add a merge-only file inside the merge commit itself.
    git(repo_root, "merge", "--no-ff", "--no-commit", side_oid)
    (repo_root / "merge_only.py").write_text("ONLY_IN_MERGE = True\n", encoding="utf-8")
    git(repo_root, "add", "merge_only.py")
    git(repo_root, "commit", "-q", "-m", "Merge side with extra file", at=1_700_000_050)
    merge_only_tip = git(repo_root, "rev-parse", "HEAD")

    # Cherry-pick BOTH non-merge commits onto main, leaving merge_only.py missing from main.
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "cherry-pick", shared_oid, at=1_700_000_060)
    git(repo_root, "cherry-pick", side_oid, at=1_700_000_070)
    main_tip = git(repo_root, "rev-parse", "HEAD")

    reader = GitChangesReader()
    ws_check = reader.check_branch_merged_another_way(
        "repo-1", "repo", str(repo_root), tip_oid=ws_tip, line_oid=main_after_city
    )
    assert ws_check["status"] == "open"

    merge_only_check = reader.check_branch_merged_another_way(
        "repo-1", "repo", str(repo_root), tip_oid=merge_only_tip, line_oid=main_tip
    )
    assert merge_only_check["status"] == "open"

    # 3. Same line edited in two different functions (customer_price vs vendor_price) must stay open
    #    because a clean 3-way merge still adds the customer edit.
    git(repo_root, "checkout", "-q", "main")
    (repo_root / "pricing.py").write_text(
        "def customer_price():\n"
        "    margin = 1\n"
        "    tax = 2\n"
        "    fee = 3\n"
        "    rate = 10\n"
        "    return rate\n\n"
        "def vendor_price():\n"
        "    margin = 1\n"
        "    tax = 2\n"
        "    fee = 3\n"
        "    rate = 10\n"
        "    return rate\n",
        encoding="utf-8",
    )
    git(repo_root, "add", "pricing.py")
    git(repo_root, "commit", "-q", "-m", "Add pricing helpers", at=1_700_000_080)
    pricing_base = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "-b", "fix/customer-rate", pricing_base)
    (repo_root / "pricing.py").write_text(
        "def customer_price():\n"
        "    margin = 1\n"
        "    tax = 2\n"
        "    fee = 3\n"
        "    rate = 20\n"
        "    return rate\n\n"
        "def vendor_price():\n"
        "    margin = 1\n"
        "    tax = 2\n"
        "    fee = 3\n"
        "    rate = 10\n"
        "    return rate\n",
        encoding="utf-8",
    )
    git(repo_root, "add", "pricing.py")
    git(repo_root, "commit", "-q", "-m", "Update customer rate", at=1_700_000_090)
    customer_tip = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "main")
    (repo_root / "pricing.py").write_text(
        "def customer_price():\n"
        "    margin = 1\n"
        "    tax = 2\n"
        "    fee = 3\n"
        "    rate = 10\n"
        "    return rate\n\n"
        "def vendor_price():\n"
        "    margin = 1\n"
        "    tax = 2\n"
        "    fee = 3\n"
        "    rate = 20\n"
        "    return rate\n",
        encoding="utf-8",
    )
    git(repo_root, "add", "pricing.py")
    git(repo_root, "commit", "-q", "-m", "Update vendor rate", at=1_700_000_100)
    vendor_main = git(repo_root, "rev-parse", "HEAD")

    ambiguous_check = reader.check_branch_merged_another_way(
        "repo-1", "repo", str(repo_root), tip_oid=customer_tip, line_oid=vendor_main
    )
    assert ambiguous_check["status"] == "open"

    # 4. Identical JSON blocks where main edits vendor.price 0->1 then customer.price 0->2:
    #    merge-tree conflicts and must stay open rather than accepting vendor as proof.
    git(repo_root, "checkout", "-q", "main")
    (repo_root / "catalog.json").write_text(
        "{\n"
        '  "customer": {\n'
        '    "currency": "USD",\n'
        '    "tier": "std",\n'
        '    "tax": 0,\n'
        '    "price": 0,\n'
        '    "active": true\n'
        "  },\n"
        '  "vendor": {\n'
        '    "currency": "USD",\n'
        '    "tier": "std",\n'
        '    "tax": 0,\n'
        '    "price": 0,\n'
        '    "active": true\n'
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    git(repo_root, "add", "catalog.json")
    git(repo_root, "commit", "-q", "-m", "Add catalog json", at=1_700_000_110)
    json_base = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "-b", "fix/customer-json-price", json_base)
    (repo_root / "catalog.json").write_text(
        "{\n"
        '  "customer": {\n'
        '    "currency": "USD",\n'
        '    "tier": "std",\n'
        '    "tax": 0,\n'
        '    "price": 1,\n'
        '    "active": true\n'
        "  },\n"
        '  "vendor": {\n'
        '    "currency": "USD",\n'
        '    "tier": "std",\n'
        '    "tax": 0,\n'
        '    "price": 0,\n'
        '    "active": true\n'
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    git(repo_root, "add", "catalog.json")
    git(repo_root, "commit", "-q", "-m", "Set customer price to 1", at=1_700_000_120)
    json_feature_tip = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "main")
    (repo_root / "catalog.json").write_text(
        "{\n"
        '  "customer": {\n'
        '    "currency": "USD",\n'
        '    "tier": "std",\n'
        '    "tax": 0,\n'
        '    "price": 0,\n'
        '    "active": true\n'
        "  },\n"
        '  "vendor": {\n'
        '    "currency": "USD",\n'
        '    "tier": "std",\n'
        '    "tax": 0,\n'
        '    "price": 1,\n'
        '    "active": true\n'
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    git(repo_root, "add", "catalog.json")
    git(repo_root, "commit", "-q", "-m", "Set vendor price to 1", at=1_700_000_130)
    (repo_root / "catalog.json").write_text(
        "{\n"
        '  "customer": {\n'
        '    "currency": "USD",\n'
        '    "tier": "std",\n'
        '    "tax": 0,\n'
        '    "price": 2,\n'
        '    "active": true\n'
        "  },\n"
        '  "vendor": {\n'
        '    "currency": "USD",\n'
        '    "tier": "std",\n'
        '    "tax": 0,\n'
        '    "price": 1,\n'
        '    "active": true\n'
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    git(repo_root, "add", "catalog.json")
    git(repo_root, "commit", "-q", "-m", "Set customer price to 2", at=1_700_000_140)
    json_main_tip = git(repo_root, "rev-parse", "HEAD")

    json_conflict_check = reader.check_branch_merged_another_way(
        "repo-1", "repo", str(repo_root), tip_oid=json_feature_tip, line_oid=json_main_tip
    )
    assert json_conflict_check["status"] == "open"


def test_manual_resolution_reopens_on_new_commits_and_stale_verdict_is_rejected(
    world: ChangesWorld, tmp_path: Path
):
    now_s = int(time.time())
    repo_root = tmp_path / "tip-bound-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.py").write_text("base = 1\n", encoding="utf-8")
    git(repo_root, "add", "base.py")
    git(repo_root, "commit", "-q", "-m", "Base", at=now_s - 600)

    project_id, repo_id = world.create_project_with_repo(repo_root)
    world.run("activity.change_config_set", projectId=project_id, enabledAt=(now_s - 900) * 1000)

    ticket = world.create_ticket(project_id, title="Two-branch feature", status="in_review")
    slug = ticket.ref.lower().replace("-", "")
    br_a = f"feat/{slug}-alpha"
    br_b = f"feat/{slug}-beta"

    git(repo_root, "checkout", "-q", "-b", br_a)
    (repo_root / "alpha.py").write_text("alpha = 1\n", encoding="utf-8")
    git(repo_root, "add", "alpha.py")
    git(repo_root, "commit", "-q", "-m", "Alpha commit", at=now_s - 300)
    alpha_tip_first = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")

    git(repo_root, "checkout", "-q", "-b", br_b)
    (repo_root / "beta.py").write_text("beta = 1\n", encoding="utf-8")
    git(repo_root, "add", "beta.py")
    git(repo_root, "commit", "-q", "-m", "Beta commit", at=now_s - 250)
    beta_tip = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")

    (repo_root / "main_extra.py").write_text("m = 1\n", encoding="utf-8")
    git(repo_root, "add", "main_extra.py")
    git(repo_root, "commit", "-q", "-m", "Main advance", at=now_s - 200)
    via_oid = git(repo_root, "rev-parse", "HEAD")

    ck_a = f"{repo_id}:branch:{br_a}"
    ck_b = f"{repo_id}:branch:{br_b}"

    # Resolve alpha as not_needed at alpha_tip_first -> beta's passPlan sees no other open branch.
    world.run(
        "activity.change_resolve",
        projectId=project_id,
        changeKey=ck_a,
        resolution="not_needed",
        reason="Superseded",
        expectedHeadOid=alpha_tip_first,
    )
    listed_resolved = world.run("activity.changes_list", projectId=project_id)
    assert br_a not in {b["branch"] for b in listed_resolved["branches"]}
    beta_detail_before = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_b)
    assert beta_detail_before["passPlan"]["keptOpen"] == []

    # Read alpha detail at alpha_tip_first (before pushing a new unseen commit).
    alpha_detail_before = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=br_a,
        includeFiles=False,
    )
    assert alpha_detail_before["headOid"] == alpha_tip_first

    # Push new commit onto alpha -> manual resolution no longer applies and branch reopens everywhere.
    git(repo_root, "checkout", "-q", br_a)
    (repo_root / "alpha.py").write_text("alpha = 2\n", encoding="utf-8")
    git(repo_root, "add", "alpha.py")
    git(repo_root, "commit", "-q", "-m", "Alpha follow-up", at=now_s - 100)
    alpha_tip_second = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")

    listed_reopened = world.run("activity.changes_list", projectId=project_id)
    assert br_a in {b["branch"] for b in listed_reopened["branches"]}
    reopened_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_a)
    assert reopened_detail["merged"] is False
    assert reopened_detail["notNeeded"] is None
    assert reopened_detail["mergedAnotherWay"] is None

    # Ticket closing now sees reopened alpha as an open sibling branch again.
    beta_detail_after = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_b)
    assert any(item["ref"] == ticket.ref for item in beta_detail_after["passPlan"]["keptOpen"])

    # Stale change_files read pinned to old headOid reports filesLoaded=False with live headOid.
    stale_files = world.run(
        "activity.change_files",
        projectId=project_id,
        repoId=repo_id,
        branch=br_a,
        baseOid=alpha_detail_before["baseOid"],
        headOid=alpha_tip_first,
    )
    assert stale_files["filesLoaded"] is False
    assert stale_files["headOid"] == alpha_tip_second
    assert stale_files["passPlan"] is None

    # Pinned change_diff for old (baseOid, headOid) reads the exact old commit diff, not the new commit.
    pinned_diff = world.run(
        "activity.change_diff",
        projectId=project_id,
        repoId=repo_id,
        branch=br_a,
        baseOid=alpha_detail_before["baseOid"],
        headOid=alpha_tip_first,
        path="alpha.py",
    )
    assert pinned_diff["headOid"] == alpha_tip_first
    added_lines = [
        ln["text"]
        for hunk in pinned_diff["files"][0]["hunks"]
        for ln in hunk["lines"]
        if ln["kind"] == "add"
    ]
    assert "alpha = 1" in added_lines
    assert "alpha = 2" not in added_lines

    # Stale Pass verdict citing alpha_tip_first MUST be rejected server-side so unseen alpha_tip_second is never approved.
    with pytest.raises(ValueError, match="New commits arrived"):
        world.run(
            "activity.change_verdict",
            projectId=project_id,
            changeKey=ck_a,
            verdict="pass", checklist=_ALL_PASS_CHECKLIST,
            expectedHeadOid=alpha_tip_first,
        )
    # Stale manual resolve citing old headOid is also rejected.
    with pytest.raises(ValueError, match="New commits arrived"):
        world.run(
            "activity.change_resolve",
            projectId=project_id,
            changeKey=ck_a,
            resolution="merged",
            via=via_oid,
            expectedHeadOid=alpha_tip_first,
        )
    # No verdict was recorded on alpha.
    alpha_after_reject = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=br_a,
        includeFiles=False,
    )
    assert alpha_after_reject["verdicts"] == []

    # Verdict citing current tip succeeds and records that exact commit.
    accepted = world.run(
        "activity.change_verdict",
        projectId=project_id,
        changeKey=ck_b,
        verdict="pass", checklist=_ALL_PASS_CHECKLIST,
        expectedHeadOid=beta_tip,
    )
    assert accepted["verdict"]["verdict"] == "pass"
    assert accepted["verdict"]["commitOid"] == beta_tip

    # Stale withdraw citing old tip is rejected and leaves the newer pass verdict intact.
    with pytest.raises(ValueError, match="New commits arrived"):
        world.run(
            "activity.change_verdict",
            projectId=project_id,
            changeKey=ck_b,
            verdict="withdraw",
            expectedHeadOid=alpha_tip_first,
        )
    detail_after_stale_withdraw = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=br_b,
        includeFiles=False,
    )
    assert any(v["verdict"] == "pass" for v in detail_after_stale_withdraw["verdicts"])

    # Agent withdraw citing stale tip is also rejected.
    with pytest.raises(Exception, match="New commits arrived"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=ck_b,
            verdict="withdraw",
            expectedHeadOid=alpha_tip_first,
        )

    # Mark resolved on current tip, then verify stale clear citing old tip is rejected and keeps resolution.
    world.run(
        "activity.change_resolve",
        projectId=project_id,
        changeKey=ck_b,
        resolution="not_needed",
        reason="Superseded",
        expectedHeadOid=beta_tip,
    )
    with pytest.raises(ValueError, match="New commits arrived"):
        world.run(
            "activity.change_resolve",
            projectId=project_id,
            changeKey=ck_b,
            resolution="clear",
            expectedHeadOid=alpha_tip_first,
        )
    detail_after_stale_clear = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=br_b,
        includeFiles=False,
    )
    assert detail_after_stale_clear["notNeeded"] is not None
    assert detail_after_stale_clear["notNeeded"]["reason"] == "Superseded"


def test_pass_plan_error_is_surfaced_when_closing_planner_fails(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity import ticket_closing

    repo_root = tmp_path / "plan-fail-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "a.py").write_text("a = 1\n", encoding="utf-8")
    git(repo_root, "add", "a.py")
    git(repo_root, "commit", "-q", "-m", "Init", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root)
    git(repo_root, "checkout", "-q", "-b", "feat/plan-err")
    (repo_root / "b.py").write_text("b = 2\n", encoding="utf-8")
    git(repo_root, "add", "b.py")
    git(repo_root, "commit", "-q", "-m", "Branch work", at=1_700_000_050)
    git(repo_root, "checkout", "-q", "main")

    def _boom(*args, **kwargs):
        raise RuntimeError("board unavailable")

    with monkeypatch.context() as mp:
        mp.setattr(ticket_closing, "plan_pass_ticket_closing", _boom)
        files_res = world.run(
            "activity.change_files",
            projectId=project_id,
            repoId=repo_id,
            branch="feat/plan-err",
        )
        assert files_res["passPlan"] is None
        assert files_res["passPlanError"]

        detail_res = world.run(
            "activity.change_detail",
            projectId=project_id,
            repoId=repo_id,
            branch="feat/plan-err",
            includeFiles=True,
        )
        assert detail_res["passPlan"] is None
        assert detail_res["passPlanError"]


def test_cli_activity_verdict_and_resolve_parse_head_sha():
    import argparse
    from lens import cli_activity

    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="plugin", required=True)
    cli_activity.add_parser(sub)

    head_sha = "a" * 40
    v_args = parser.parse_args(
        ["activity", "change", "verdict", "--project", "p1", "--change", "r1:branch:b", "pass", "--head", head_sha]
    )
    assert v_args.expected_head_oid == head_sha

    r_args = parser.parse_args(
        [
            "activity",
            "change",
            "resolve",
            "--project",
            "p1",
            "--change",
            "r1:branch:b",
            "merged",
            "--via",
            "b" * 40,
            "--head",
            head_sha,
        ]
    )
    assert r_args.expected_head_oid == head_sha

    list_args = parser.parse_args(
        [
            "activity",
            "change",
            "list",
            "--project",
            "p1",
            "--limit",
            "30",
            "--merges-cursor",
            "1700000000000|" + ("c" * 40),
            "--branches-cursor",
            "1700000000000|r1:branch:feat/demo",
            "--older-branches",
            "--older-branches-cursor",
            "1699000000000|r1:branch:feat/old",
        ]
    )
    assert list_args.merges_cursor == "1700000000000|" + ("c" * 40)
    assert list_args.branches_cursor == "1700000000000|r1:branch:feat/demo"
    assert list_args.include_older_branches is True
    assert list_args.older_branches_cursor == "1699000000000|r1:branch:feat/old"


def test_changes_list_tool_compacts_heavy_rows_and_pages_within_interop_limits(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    from lens_activity import changes_service
    from lens_activity.changes_store import ChangesStore

    class _QuietLanes:
        def publish(self, *args: Any, **kwargs: Any) -> None:
            return None

    store = ChangesStore(world.data, _QuietLanes())

    repo_root = tmp_path / "compact-list-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="compact-demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    long_text = ("Detailed review rationale " * 40).strip()
    merge_oids: list[str] = []
    for idx in range(30):
        bname = f"feat/merged-item-{idx:02d}"
        git(repo_root, "checkout", "-q", "-b", bname, "main")
        (repo_root / f"m_{idx:02d}.txt").write_text(f"merge {idx}\n", encoding="utf-8")
        git(repo_root, "add", f"m_{idx:02d}.txt")
        git(repo_root, "commit", "-q", "-m", f"Work {idx}", at=1_700_001_000 + idx * 20)
        git(repo_root, "checkout", "-q", "main")
        git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge work {idx}", bname, at=1_700_001_010 + idx * 20)
        oid = git(repo_root, "rev-parse", "HEAD")
        merge_oids.append(oid)
        git(repo_root, "branch", "-D", bname)
        ck = f"{repo_id}:merge:{oid}"
        store.set_explanation(
            project_id,
            ck,
            by=REVIEWER.agent_id,
            by_name=REVIEWER.name,
            repo_id=repo_id,
            oid=oid,
            title=f"Merged item {idx}",
            summary=long_text,
            explanation=long_text,
            before_text=long_text,
            now_text=long_text,
            implications={"risk": long_text, "scope": "wide"},
            steps=[{"title": f"Change detail {n}", "text": long_text, "files": [f"m_{idx:02d}.txt"]} for n in range(4)],
            tag="normal",
            tag_reason=long_text[:550],
            tags=["core", "activity"],
        )
        # Seed multiple prior verdicts so earlier history would blow past 10,000 JSON nodes if uncompacted.
        for review_idx in range(6):
            store.set_verdict(
                project_id,
                ck,
                actor_id=REVIEWER.agent_id,
                actor_name=REVIEWER.name,
                verdict="stop" if review_idx < 5 else "pass",
                reason=f"Review {review_idx}: " + long_text[:450],
                commit_oid=oid,
                checklist=_ALL_PASS_CHECKLIST if review_idx == 5 else None,
            )

    branch_names: list[str] = []
    for idx in range(12):
        bname = f"feat/open-review-{idx:02d}"
        git(repo_root, "checkout", "-q", "-b", bname, "main")
        (repo_root / f"b_{idx:02d}.txt").write_text(f"branch {idx}\n", encoding="utf-8")
        git(repo_root, "add", f"b_{idx:02d}.txt")
        git(repo_root, "commit", "-q", "-m", f"Open branch {idx}", at=1_700_005_000 + idx * 20)
        tip = git(repo_root, "rev-parse", "HEAD")
        git(repo_root, "checkout", "-q", "main")
        branch_names.append(bname)
        ck = f"{repo_id}:branch:{bname}"
        ticket = world.create_ticket(project_id, title=f"Review ticket {idx}", status="in_review")
        store.link_ticket(project_id, ck, ticket.ref)
        store.set_builder_note(
            project_id,
            ck,
            by=MAKER.agent_id,
            by_name=MAKER.name,
            note=long_text,
            repo_id=repo_id,
            branch=bname,
        )
        for run_idx in range(5):
            world.tool(
                "activity__set",
                MAKER,
                ticket=ticket.ref,
                source="test.queue",
                kind="build",
                key=f"run-{idx}-{run_idx}",
                state="passed",
                label="Suite",
                commit=tip,
            )
        for review_idx in range(5):
            store.set_verdict(
                project_id,
                ck,
                actor_id=REVIEWER.agent_id,
                actor_name=REVIEWER.name,
                verdict="stop",
                reason=f"Hold {review_idx}: " + long_text[:450],
                commit_oid=tip,
            )

    # Raw UI RPC stays full-detail (and proves the uncompacted payload exceeds the 10,000-node tool ceiling).
    raw_listed = world.run("activity.changes_list", projectId=project_id, limit=30)
    assert changes_service._json_node_count(raw_listed) > 10_000
    assert raw_listed["merges"][0]["explanation"] == long_text

    # Agent tool call with limit=30 succeeds cleanly through real interop schema validation.
    tool_listed = world.tool("activity__changes_list", MAKER, projectId=project_id, limit=30)
    assert len(tool_listed["merges"]) == 30
    assert len(tool_listed["branches"]) == 12
    assert changes_service._json_node_count(tool_listed) <= changes_service.TOOL_LIST_MAX_NODES
    sample_merge = tool_listed["merges"][0]
    assert "explanation" not in sample_merge
    assert "before" not in sample_merge
    assert "steps" not in sample_merge
    assert sample_merge["summary"].endswith("…")
    assert sample_merge["verdicts"][0]["reason"].endswith("…")
    assert "earlier" not in sample_merge["verdicts"][0]
    assert sample_merge["verdicts"][0]["earlierCount"] == 5
    sample_branch = tool_listed["branches"][0]
    assert len(sample_branch["builds"]) == 3
    assert sample_branch["gate"]["stopped"] is True

    # Under a tighter budget, trimming stops cleanly with exact cursors that page without gaps or duplicates.
    with monkeypatch.context() as mp:
        mp.setattr(changes_service, "TOOL_LIST_MAX_NODES", 1400)
        collected_merges: list[str] = []
        merges_cursor: str | None = None
        pages = 0
        while True:
            pages += 1
            assert pages <= 20
            kwargs: dict[str, Any] = {
                "projectId": project_id,
                "limit": 30,
                "includeUnmerged": False,
            }
            if merges_cursor:
                kwargs["mergesCursor"] = merges_cursor
            page = world.tool("activity__changes_list", MAKER, **kwargs)
            assert changes_service._json_node_count(page) <= 1400
            assert page["merges"]
            collected_merges.extend(item["oid"] for item in page["merges"])
            merges_cursor = page.get("mergesNextCursor")
            if not merges_cursor:
                break
        assert pages > 1
        assert len(collected_merges) == len(set(collected_merges)) == 30
        assert set(collected_merges) == set(merge_oids)

        mp.setattr(changes_service, "TOOL_LIST_MAX_NODES", 700)
        collected_branches: list[str] = []
        branches_cursor: str | None = None
        b_pages = 0
        while True:
            b_pages += 1
            assert b_pages <= 15
            kwargs = {"projectId": project_id, "limit": 12}
            if branches_cursor:
                kwargs["branchesCursor"] = branches_cursor
            page = world.tool("activity__changes_list", MAKER, **kwargs)
            assert changes_service._json_node_count(page) <= 700
            assert page["branches"]
            collected_branches.extend(item["branch"] for item in page["branches"])
            branches_cursor = page.get("branchesNextCursor")
            if not branches_cursor:
                break
        assert b_pages > 1
        assert len(collected_branches) == len(set(collected_branches)) == 12
        assert set(collected_branches) == set(branch_names)


def test_changes_list_cursor_handles_tied_multi_repo_merges_long_branches_and_older_cursor_alone(
    world: ChangesWorld,
    tmp_path: Path,
):
    import argparse
    from lens import cli_activity

    # 1. Two linked copies of the same repo produce tied (time, oid) merges with distinct changeKeys.
    repo_a = init_sample_repo(tmp_path / "tied-repo-a")
    repo_b = init_sample_repo(tmp_path / "tied-repo-b")
    project_id, _repo_a_id = world.create_project_with_repo(repo_a["root"], label="copy-a")
    world.link_repo(project_id, repo_b["root"], label="copy-b")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    full = world.tool("activity__changes_list", MAKER, projectId=project_id, limit=30)
    expected_merge_keys = [m["changeKey"] for m in full["merges"]]
    assert len(expected_merge_keys) == len(set(expected_merge_keys)) == 4

    # Both the UI RPC and the agent tool must walk all 4 distinct merge changeKeys at limit=1.
    for call_fn in (
        lambda **kw: world.run("activity.changes_list", **kw),
        lambda **kw: world.tool("activity__changes_list", MAKER, **kw),
    ):
        seen: list[str] = []
        cursor: str | None = None
        pages = 0
        while True:
            pages += 1
            assert pages <= 10
            kwargs: dict[str, Any] = {
                "projectId": project_id,
                "limit": 1,
                "includeUnmerged": False,
            }
            if cursor:
                kwargs["mergesCursor"] = cursor
            page = call_fn(**kwargs)
            assert len(page["merges"]) == 1
            seen.append(page["merges"][0]["changeKey"])
            cursor = page.get("mergesNextCursor")
            if not cursor:
                break
        assert seen == expected_merge_keys

    # 2. Valid long nested Git refs (>1100 chars -> cursors >1024 chars) round-trip cleanly through both
    #    active and older branch cursors, and olderBranchesCursor alone implies older branches.
    long_base = "feat/" + "/".join(["long-branch-segment"] * 60) + "/"
    active_long_names = [f"{long_base}active-one", f"{long_base}active-two"]
    older_long_names = [f"{long_base}older-one", f"{long_base}older-two"]
    for idx, bname in enumerate(active_long_names):
        git(repo_a["root"], "checkout", "-q", "-b", bname, "main")
        (repo_a["root"] / f"long_active_{idx}.txt").write_text(f"{idx}\n", encoding="utf-8")
        git(repo_a["root"], "add", f"long_active_{idx}.txt")
        git(repo_a["root"], "commit", "-q", "-m", f"Long active {idx}", at=1_700_010_000 + idx * 10)
    for idx, bname in enumerate(older_long_names):
        git(repo_a["root"], "checkout", "-q", "-b", bname, "main")
        (repo_a["root"] / f"long_older_{idx}.txt").write_text(f"{idx}\n", encoding="utf-8")
        git(repo_a["root"], "add", f"long_older_{idx}.txt")
        git(repo_a["root"], "commit", "-q", "-m", f"Long older {idx}", at=1_690_000_000 + idx * 10)
    git(repo_a["root"], "checkout", "-q", "main")

    # Active long branches round-trip through branchesCursor (>1024 chars).
    first_active = world.tool("activity__changes_list", MAKER, projectId=project_id, limit=1)
    active_cursor = first_active.get("branchesNextCursor")
    assert active_cursor and len(active_cursor) > 1024
    second_active = world.tool(
        "activity__changes_list", MAKER, projectId=project_id, limit=1, branchesCursor=active_cursor
    )
    assert second_active["branches"]
    assert second_active["branches"][0]["changeKey"] != first_active["branches"][0]["changeKey"]

    # Older long branches round-trip through olderBranchesCursor (>1024 chars) WITHOUT includeOlderBranches.
    first_older = world.tool(
        "activity__changes_list",
        MAKER,
        projectId=project_id,
        limit=1,
        includeOlderBranches=True,
    )
    older_cursor = first_older.get("olderBranchesNextCursor")
    assert older_cursor and len(older_cursor) > 1024
    second_older = world.tool(
        "activity__changes_list",
        MAKER,
        projectId=project_id,
        limit=1,
        olderBranchesCursor=older_cursor,
    )
    assert second_older.get("olderBranches")
    assert second_older["olderBranches"][0]["branch"] == older_long_names[0]

    # 3. Twenty same-second merges (exceeding bounded + 16) plus older merges page 1-by-1 without loss.
    burst_root = tmp_path / "same-second-merges-repo"
    burst_root.mkdir()
    git(burst_root, "init", "-q", "-b", "main")
    (burst_root / "seed.txt").write_text("seed\n", encoding="utf-8")
    git(burst_root, "add", "seed.txt")
    git(burst_root, "commit", "-q", "-m", "Seed commit", at=1_700_000_000)
    # Two older merges before the same-second burst so cursor transition past the tie group is also tested.
    for idx in range(2):
        bname = f"feat/before-burst-{idx}"
        git(burst_root, "checkout", "-q", "-b", bname, "main")
        (burst_root / f"pre_{idx}.txt").write_text(f"pre {idx}\n", encoding="utf-8")
        git(burst_root, "add", f"pre_{idx}.txt")
        git(burst_root, "commit", "-q", "-m", f"Pre {idx}", at=1_700_000_100 + idx * 10)
        git(burst_root, "checkout", "-q", "main")
        git(burst_root, "merge", "-q", "--no-ff", "-m", f"Merge pre {idx}", bname, at=1_700_000_105 + idx * 10)
        git(burst_root, "branch", "-D", bname)
    same_ts = 1_700_005_000
    for idx in range(20):
        bname = f"feat/burst-{idx:02d}"
        git(burst_root, "checkout", "-q", "-b", bname, "main")
        (burst_root / f"burst_{idx:02d}.txt").write_text(f"burst {idx}\n", encoding="utf-8")
        git(burst_root, "add", f"burst_{idx:02d}.txt")
        git(burst_root, "commit", "-q", "-m", f"Burst work {idx}", at=same_ts)
        git(burst_root, "checkout", "-q", "main")
        git(burst_root, "merge", "-q", "--no-ff", "-m", f"Merge burst {idx}", bname, at=same_ts)
        git(burst_root, "branch", "-D", bname)

    burst_project_id, _ = world.create_project_with_repo(
        burst_root, name="Burst Project", label="burst-demo"
    )
    world.run("activity.change_config_set", projectId=burst_project_id, enabledAt=1_699_000_000_000)
    full_burst = world.tool("activity__changes_list", MAKER, projectId=burst_project_id, limit=30)
    expected_burst_keys = [m["changeKey"] for m in full_burst["merges"]]
    assert len(expected_burst_keys) == 22

    walked_burst: list[str] = []
    burst_cursor: str | None = None
    burst_pages = 0
    while True:
        burst_pages += 1
        assert burst_pages <= 30
        kwargs = {"projectId": burst_project_id, "limit": 1, "includeUnmerged": False}
        if burst_cursor:
            kwargs["mergesCursor"] = burst_cursor
        page = world.tool("activity__changes_list", MAKER, **kwargs)
        assert len(page["merges"]) == 1
        walked_burst.append(page["merges"][0]["changeKey"])
        burst_cursor = page.get("mergesNextCursor")
        if not burst_cursor:
            break
    assert walked_burst == expected_burst_keys

    # 4. CLI --older-branches-cursor alone implies includeOlderBranches=True when dispatching.
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="plugin", required=True)
    cli_activity.add_parser(sub)
    parsed = parser.parse_args(
        ["activity", "change", "list", "--project", project_id, "--older-branches-cursor", older_cursor]
    )
    dispatched: list[tuple[str, dict[str, Any]]] = []

    class _FakeClient:
        async def invoke(self, cmd: str, payload: dict[str, Any]) -> dict[str, Any]:
            dispatched.append((cmd, payload))
            return {"ok": True, "result": {"merges": [], "branches": [], "olderBranches": []}}

    asyncio.run(cli_activity._execute_change(parsed, _FakeClient()))
    assert len(dispatched) == 1
    assert dispatched[0][1]["arguments"]["includeOlderBranches"] is True
    assert dispatched[0][1]["arguments"]["olderBranchesCursor"] == older_cursor


def test_former_main_lines_mark_old_branches_merged_without_deleting_and_keep_ticket_history(
    world: ChangesWorld, tmp_path: Path
):
    now_s = int(time.time())
    base_ts = now_s - 3600

    repo_root = tmp_path / "former-line-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=base_ts)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="former-demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=(base_ts - 600) * 1000)

    ticket_old = world.create_ticket(project_id, title="Historical shipped work", status="done")
    old_slug = ticket_old.ref.lower().replace("-", "")
    old_branch = f"feat/{old_slug}-historical-work"

    git(repo_root, "checkout", "-q", "-b", old_branch)
    (repo_root / "old.txt").write_text("old shipped\n", encoding="utf-8")
    git(repo_root, "add", "old.txt")
    git(repo_root, "commit", "-q", "-m", f"Ship {ticket_old.ref} work", at=base_ts + 60)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge {old_branch}", old_branch, at=base_ts + 120)
    old_merge_oid = git(repo_root, "rev-parse", "HEAD")

    # Tag the former main line, then switch main onto a new history that does not descend from old_merge_oid.
    git(repo_root, "tag", "archive-main-line", old_merge_oid)
    git(repo_root, "checkout", "-q", "--orphan", "fresh-main")
    git(repo_root, "rm", "-rf", "-q", ".")
    (repo_root / "base.txt").write_text("fresh main\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Fresh main line", at=base_ts + 240)
    git(repo_root, "branch", "-M", "fresh-main", "main")

    # A truly unmerged branch off the current main line.
    open_branch = "feat/still-open-work"
    git(repo_root, "checkout", "-q", "-b", open_branch)
    (repo_root / "open.txt").write_text("open\n", encoding="utf-8")
    git(repo_root, "add", "open.txt")
    git(repo_root, "commit", "-q", "-m", "Still open work", at=base_ts + 300)
    git(repo_root, "checkout", "-q", "main")

    # Before configuring formerRefs, old_branch appears unmerged and ticket_changes misses old_merge_oid.
    before = world.run("activity.changes_list", projectId=project_id)
    assert {b["branch"] for b in before["branches"]} == {old_branch, open_branch}
    before_detail = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_id, branch=old_branch, includeFiles=False
    )
    assert before_detail["merged"] is False
    before_ticket = world.run("activity.ticket_changes", itemId=ticket_old.id)
    assert old_merge_oid not in {c["oid"] for c in (before_ticket["changes"] or [])}

    # Invalid former ref shapes are rejected.
    with pytest.raises(Exception):
        world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, formerRefs=["--bad-flag"])

    # Configure per-repo former main line without changing the active line.
    set_resp = world.run(
        "activity.change_line_set",
        projectId=project_id,
        repoId=repo_id,
        formerRefs=["archive-main-line"],
    )
    assert set_resp["line"]["formerRefs"] == ["archive-main-line"]
    assert set_resp["line"]["ref"] is None

    after = world.run("activity.changes_list", projectId=project_id)
    assert after["repos"][0]["formerLineRefs"] == ["archive-main-line"]
    assert after["repos"][0]["lineConfigured"] is False
    assert {b["branch"] for b in after["branches"]} == {open_branch}

    # Branches are never deleted by configuring former main lines.
    assert git(repo_root, "rev-parse", "--verify", f"refs/heads/{old_branch}")

    # Direct detail for the old branch marks it merged, and ticket history still finds its historical merge.
    after_detail = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_id, branch=old_branch, includeFiles=False
    )
    assert after_detail["merged"] is True
    after_ticket = world.run("activity.ticket_changes", itemId=ticket_old.id)
    ticket_change_oids = {c["oid"] for c in (after_ticket["changes"] or [])}
    assert old_merge_oid in ticket_change_oids
    assert all(c["branch"] != old_branch or c["merged"] for c in (after_ticket["changes"] or []))

    # Clearing formerRefs restores previous view without touching active line.
    cleared = world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, formerRefs=[])
    assert cleared["line"]["formerRefs"] == []


def test_background_merge_checks_prioritize_newest_and_skip_old_branches_until_opened(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity.git_reader import GitChangesReader

    now_s = int(time.time())
    day_s = 24 * 60 * 60

    repo_root = tmp_path / "bg-order-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "app.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "app.txt")
    git(repo_root, "commit", "-q", "-m", "Base", at=now_s - 30 * day_s)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="bg-order")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=(now_s - 40 * day_s) * 1000)

    # 1. Branch older than 14 days, cherry-picked into main: skipped by background list checks until opened.
    br_old = "feat/old-cherry"
    git(repo_root, "checkout", "-q", "-b", br_old)
    (repo_root / "old_cherry.txt").write_text("old cherry\n", encoding="utf-8")
    git(repo_root, "add", "old_cherry.txt")
    git(repo_root, "commit", "-q", "-m", "Old cherry", at=now_s - 20 * day_s)
    old_tip = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "cherry-pick", old_tip, at=now_s - 19 * day_s)

    # 2. Recent branch (2 days old).
    br_mid = "feat/recent-mid"
    git(repo_root, "checkout", "-q", "-b", br_mid)
    (repo_root / "mid.txt").write_text("mid\n", encoding="utf-8")
    git(repo_root, "add", "mid.txt")
    git(repo_root, "commit", "-q", "-m", "Mid work", at=now_s - 2 * day_s)
    mid_tip = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")

    # 3. Newest branch (1 hour old).
    br_new = "feat/recent-newest"
    git(repo_root, "checkout", "-q", "-b", br_new)
    (repo_root / "new.txt").write_text("new\n", encoding="utf-8")
    git(repo_root, "add", "new.txt")
    git(repo_root, "commit", "-q", "-m", "Newest work", at=now_s - 3600)
    new_tip = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")

    checked_tips: list[str] = []
    gate = threading.Event()
    real_check = GitChangesReader.check_branch_merged_another_way

    def _recording_check(self, repo_id_arg, label_arg, real_arg, *, tip_oid, line_oid):
        gate.wait(timeout=5.0)
        checked_tips.append(tip_oid)
        return real_check(self, repo_id_arg, label_arg, real_arg, tip_oid=tip_oid, line_oid=line_oid)

    with monkeypatch.context() as mp:
        mp.setattr(GitChangesReader, "check_branch_merged_another_way", _recording_check)
        first = world.run("activity.changes_list", projectId=project_id)
        by_name = {b["branch"]: b for b in first["branches"]}
        assert by_name[br_new].get("mergeCheckStatus") == "pending"
        assert by_name[br_mid].get("mergeCheckStatus") == "pending"
        assert by_name[br_old].get("mergeCheckStatus") is None

        gate.set()
        assert world.wait_for_background_checks(timeout=10.0)
        # Newest branch checked first; >14-day branch was not checked automatically.
        assert checked_tips == [new_tip, mid_tip]

        # Opening the older branch explicitly checks it and caches the merged-another-way result.
        detail_old = world.run(
            "activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_old, includeFiles=False
        )
        assert detail_old["merged"] is True
        assert detail_old["mergedAnotherWay"]["method"] == "cherry"
        assert old_tip in checked_tips

        after_open = world.run("activity.changes_list", projectId=project_id)
        assert br_old not in {b["branch"] for b in after_open["branches"]}
        assert br_old in {m["branch"] for m in after_open["merges"] if m.get("branch")}

        # Advancing main carries forward the confirmed old cherry-pick in background without re-running git diff.
        (repo_root / "advance.txt").write_text("next\n", encoding="utf-8")
        git(repo_root, "add", "advance.txt")
        git(repo_root, "commit", "-q", "-m", "Advance main", at=now_s - 60)
        calls_before_advance = len(checked_tips)
        world.run("activity.changes_list", projectId=project_id)
        assert world.wait_for_background_checks(timeout=10.0)
        after_advance = world.run("activity.changes_list", projectId=project_id)
        assert br_old not in {b["branch"] for b in after_advance["branches"]}
        assert br_old in {m["branch"] for m in after_advance["merges"] if m.get("branch")}
        assert old_tip not in checked_tips[calls_before_advance:]


def test_former_line_merge_proof_provenance_order_removal_and_inflight_change(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens_activity.git_reader import GitChangesReader

    now_s = int(time.time())
    base_ts = now_s - 3600

    repo_root = tmp_path / "provenance-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base", at=base_ts)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="provenance-demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=(base_ts - 600) * 1000)

    # Branch 1 and Branch 2 are cherry-picked ONLY into former line A, NOT into active line B.
    br_a = "feat/former-cherry-one"
    git(repo_root, "checkout", "-q", "-b", br_a)
    (repo_root / "one.txt").write_text("one\n", encoding="utf-8")
    git(repo_root, "add", "one.txt")
    git(repo_root, "commit", "-q", "-m", "Former cherry one", at=base_ts + 30)
    sha_a = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "main")
    br_b = "feat/former-cherry-two"
    git(repo_root, "checkout", "-q", "-b", br_b)
    (repo_root / "two.txt").write_text("two\n", encoding="utf-8")
    git(repo_root, "add", "two.txt")
    git(repo_root, "commit", "-q", "-m", "Former cherry two", at=base_ts + 40)
    sha_b = git(repo_root, "rev-parse", "HEAD")

    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "checkout", "-q", "-b", "former-branch")
    git(repo_root, "cherry-pick", sha_a, at=base_ts + 60)
    git(repo_root, "cherry-pick", sha_b, at=base_ts + 70)
    former_a_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "tag", "former-a", former_a_oid)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "branch", "-D", "-q", "former-branch")

    # Active main advances with unrelated work (does NOT contain sha_a or sha_b).
    (repo_root / "active.txt").write_text("active\n", encoding="utf-8")
    git(repo_root, "add", "active.txt")
    git(repo_root, "commit", "-q", "-m", "Active work", at=base_ts + 90)

    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, formerRefs=["former-a"])

    # Order 1: opening detail FIRST must prove br_a via former-a (never overwrite with open).
    detail_first = world.run(
        "activity.change_detail", projectId=project_id, repoId=repo_id, branch=br_a, includeFiles=False
    )
    assert detail_first["merged"] is True
    assert detail_first["mergedAnotherWay"]["method"] == "cherry"

    # Order 2: list + background worker proves br_b via former-a while keeping br_a merged.
    world.run("activity.changes_list", projectId=project_id)
    assert world.wait_for_background_checks(timeout=10.0)
    listed_with_former = world.run("activity.changes_list", projectId=project_id)
    merged_names = {m["branch"] for m in listed_with_former["merges"] if m.get("branch")}
    assert br_a in merged_names
    assert br_b in merged_names
    assert br_a not in {b["branch"] for b in listed_with_former["branches"]}
    assert br_b not in {b["branch"] for b in listed_with_former["branches"]}

    # Removing former-a WITHOUT moving active main invalidates former-only proofs immediately.
    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, formerRefs=[])
    world.run("activity.changes_list", projectId=project_id)
    assert world.wait_for_background_checks(timeout=10.0)
    listed_without_former = world.run("activity.changes_list", projectId=project_id)
    open_without = {b["branch"] for b in listed_without_former["branches"]}
    assert br_a in open_without
    assert br_b in open_without

    # Advancing active main after former-a was removed STILL keeps them open (no false carry-forward).
    (repo_root / "active2.txt").write_text("active2\n", encoding="utf-8")
    git(repo_root, "add", "active2.txt")
    git(repo_root, "commit", "-q", "-m", "Active work 2", at=base_ts + 120)
    world.run("activity.changes_list", projectId=project_id)
    assert world.wait_for_background_checks(timeout=10.0)
    listed_after_advance = world.run("activity.changes_list", projectId=project_id)
    assert br_a in {b["branch"] for b in listed_after_advance["branches"]}
    assert br_b in {b["branch"] for b in listed_after_advance["branches"]}

    # In-flight config change: worker starts while former-a is configured, former-a is removed mid-check,
    # and the stale worker must NOT persist a merged proof over the new config.
    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, formerRefs=["former-a"])
    entered = threading.Event()
    release = threading.Event()
    real_check = GitChangesReader.check_branch_merged_another_way

    def _blocked_check(self, *args, **kwargs):
        entered.set()
        release.wait(timeout=5.0)
        return real_check(self, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(GitChangesReader, "check_branch_merged_another_way", _blocked_check)
        world.run("activity.changes_list", projectId=project_id)
        assert entered.wait(timeout=5.0)
        # Remove former-a while the background worker is mid-check.
        world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, formerRefs=[])
        release.set()
        assert world.wait_for_background_checks(timeout=10.0)

    # Fresh list under empty formerRefs sees both branches open (never poisoned by stale in-flight check).
    world.run("activity.changes_list", projectId=project_id)
    assert world.wait_for_background_checks(timeout=10.0)
    listed_final = world.run("activity.changes_list", projectId=project_id)
    assert br_a in {b["branch"] for b in listed_final["branches"]}
    assert br_b in {b["branch"] for b in listed_final["branches"]}


def test_loose_former_tag_move_and_delete_invalidate_list_cache(
    world: ChangesWorld, tmp_path: Path
):
    now_s = int(time.time())
    base_ts = now_s - 3600

    repo_root = tmp_path / "loose-tag-cache-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base", at=base_ts)
    base_oid = git(repo_root, "rev-parse", "HEAD")

    br_tag = "feat/loose-tag-branch"
    git(repo_root, "checkout", "-q", "-b", br_tag)
    (repo_root / "work.txt").write_text("work\n", encoding="utf-8")
    git(repo_root, "add", "work.txt")
    git(repo_root, "commit", "-q", "-m", "Branch work", at=base_ts + 30)
    branch_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")

    # Loose tag starts at base_oid (does NOT contain br_tag).
    git(repo_root, "tag", "moving-former", base_oid)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="loose-tag-demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=(base_ts - 600) * 1000)
    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, formerRefs=["moving-former"])

    # Warm _list_cache with main & br_tag unchanged.
    first = world.run("activity.changes_list", projectId=project_id)
    assert br_tag in {b["branch"] for b in first["branches"]}

    # Move ONLY the loose tag (main and refs/heads untouched) -> br_tag immediately disappears.
    git(repo_root, "tag", "-f", "moving-former", branch_oid)
    second = world.run("activity.changes_list", projectId=project_id)
    assert br_tag not in {b["branch"] for b in second["branches"]}

    # Delete ONLY the loose tag (main and refs/heads untouched) -> br_tag immediately reappears.
    git(repo_root, "tag", "-d", "moving-former")
    third = world.run("activity.changes_list", projectId=project_id)
    assert br_tag in {b["branch"] for b in third["branches"]}


def test_ticket_changes_scans_valid_former_lines_when_active_line_missing(
    world: ChangesWorld, tmp_path: Path
):
    now_s = int(time.time())
    base_ts = now_s - 3600

    repo_root = tmp_path / "missing-active-former-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "base.txt").write_text("base\n", encoding="utf-8")
    git(repo_root, "add", "base.txt")
    git(repo_root, "commit", "-q", "-m", "Base", at=base_ts)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="missing-active")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=(base_ts - 600) * 1000)

    ticket_named = world.create_ticket(project_id, title="Named former merge", status="done")
    named_slug = ticket_named.ref.lower().replace("-", "")
    br_named = f"feat/{named_slug}-former-named"
    git(repo_root, "checkout", "-q", "-b", br_named)
    (repo_root / "named.txt").write_text("named\n", encoding="utf-8")
    git(repo_root, "add", "named.txt")
    git(repo_root, "commit", "-q", "-m", f"Implement {ticket_named.ref}", at=base_ts + 30)
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", f"Merge {br_named}", br_named, at=base_ts + 40)
    named_merge_oid = git(repo_root, "rev-parse", "HEAD")

    ticket_linked = world.create_ticket(project_id, title="Linked former merge", status="done")
    git(repo_root, "checkout", "-q", "-b", "feat/plain-former")
    (repo_root / "linked.txt").write_text("linked\n", encoding="utf-8")
    git(repo_root, "add", "linked.txt")
    git(repo_root, "commit", "-q", "-m", "Plain commit without ref", at=base_ts + 50)
    linked_commit_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")
    git(repo_root, "merge", "-q", "--no-ff", "-m", "Merge plain branch", "feat/plain-former", at=base_ts + 60)
    linked_merge_oid = git(repo_root, "rev-parse", "HEAD")
    world.link_commit_attribution(
        ticket_linked.id,
        to_type="commit",
        to_ref=linked_commit_oid,
        agent_id="a_maker",
        agent_name="Maker",
    )

    git(repo_root, "tag", "archive-line", linked_merge_oid)

    # Point active line at a missing ref while keeping valid formerRefs.
    world.run(
        "activity.change_line_set",
        projectId=project_id,
        repoId=repo_id,
        ref="deleted-active-line",
        formerRefs=["archive-line"],
    )

    named_res = world.run("activity.ticket_changes", itemId=ticket_named.id)
    assert named_merge_oid in {c["oid"] for c in (named_res["changes"] or [])}

    linked_res = world.run("activity.ticket_changes", itemId=ticket_linked.id)
    assert linked_merge_oid in {c["oid"] for c in (linked_res["changes"] or [])}


def test_change_management_builder_plan_template_review_confirmation_and_reviewer_edit(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.cli import parser as build_parser
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import action_items, done_check
    from lens.plugin.tools import PluginToolCaller, PluginToolError
    from lens.schemas import ActionItemUpdateArgs, TicketDoneCheckArgs

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    # 1. Plugin manifest carries the Change Management name.
    manifest_path = Path(__file__).resolve().parents[1] / "lens-plugin.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert manifest["name"] == "Change Management"

    repo = init_sample_repo(tmp_path / "builder-explain-repo")
    (repo["root"] / "AGENTS.md").write_text("# Repository Rules\nUse shared helpers.\n", encoding="utf-8")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    # 2. Assigning a ticket to a builder includes Change Management plan-first guidance.
    ticket = world.create_ticket(
        project_id,
        title="Builder explains the change",
        status="todo",
    )
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket.id,
                patch={"assignee": {"type": "profile", "id": MAKER.agent_id}, "status": "in_progress"},
                update_author="Coordinator",
            ),
            world.app,
        )
    )
    now_ms = int(time.time() * 1000)
    for ev in board_store.list_events(item_id=ticket.id):
        board_hooks.process_event(ev, now_ms=now_ms)
    sent: list[dict[str, Any]] = []

    def fake_send(recipient_id: str, body: str, **kwargs: Any) -> str:
        sent.append({"recipient_id": recipient_id, "body": body, **kwargs})
        return f"msg_{len(sent)}"

    board_hooks.flush_due_intents(sender=fake_send, now_ms=now_ms + 60_000, route_non_urgent_to_inbox=False)
    assign_msgs = [m for m in sent if m["recipient_id"] == MAKER.agent_id]
    assert assign_msgs, "expected assignment message to builder"
    assert "Change Management is active" in assign_msgs[-1]["body"]
    assert "diagram" in assign_msgs[-1]["body"]
    assert "activity__change_plan_template" in assign_msgs[-1]["body"]

    # 3. Link branch and fetch the starter plan template pre-filled from Lens context.
    world.link_commit_attribution(
        ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )
    change_key = f"{repo_id}:branch:{repo['wip_branch']}"
    tpl = world.tool(
        "activity__change_plan_template",
        MAKER,
        projectId=project_id,
        ticketRef=ticket.ref,
    )["template"]
    assert tpl["changeKey"] == change_key
    assert tpl["ticket"]["ref"] == ticket.ref
    assert tpl["ticket"]["title"] == "Builder explains the change"
    assert any(r["link"] == "AGENTS.md" for r in tpl["applicableRules"])
    assert tpl["starter"]["diagram"]
    assert len(tpl["starter"]["steps"]) >= 1

    # 4. Unconfirmed review request via CLI/MCP status update prompts the builder and does NOT move ticket.
    sent.clear()
    unconfirmed = asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket.id,
                patch={"status": "in_review", "reviewerId": REVIEWER.agent_id},
                update_author=MAKER.name,
                update_source="cli",
            ),
            world.app,
        )
    )
    assert unconfirmed.status == "in_progress"
    assert unconfirmed.reviewConfirmation is not None
    assert unconfirmed.reviewConfirmation["pending"] is True
    assert (
        unconfirmed.reviewConfirmation["question"]
        == "You have asked for a review. Do you want to change anything in your change document?"
    )
    assert unconfirmed.reviewConfirmation["changeKey"] == change_key
    assert any(r["link"] == "AGENTS.md" for r in unconfirmed.reviewConfirmation["applicableRules"])
    assert set(unconfirmed.reviewConfirmation["missingFields"]) == {
        "title",
        "summary",
        "before",
        "now",
        "importance",
        "tags",
    }

    # Unconfirmed done-check yes also prompts without starting a review round.
    dc_unconfirmed = asyncio.run(
        done_check.ticket_command_impl(
            TicketDoneCheckArgs(
                item_id=ticket.id,
                expected_project_id=project_id,
                expected_updated_at=unconfirmed.updatedAt,
                answer="yes",
                reviewer_id=REVIEWER.agent_id,
            ),
            world.app,
            actor=MAKER.agent_id,
            name=MAKER.name,
            role="builder",
        )
    )
    assert dc_unconfirmed["pending"] is True
    assert dc_unconfirmed["status"] == "in_progress"
    assert (
        dc_unconfirmed["reviewConfirmation"]["question"]
        == "You have asked for a review. Do you want to change anything in your change document?"
    )

    # Self-review request must still raise the normal error rather than returning a confirmation prompt.
    with pytest.raises(RuntimeError, match="cannot be asked to review"):
        asyncio.run(
            action_items.action_item_update_impl(
                ActionItemUpdateArgs(
                    id=ticket.id,
                    patch={"status": "in_review", "reviewerId": MAKER.agent_id},
                    update_author=MAKER.name,
                    update_source="cli",
                ),
                world.app,
            )
        )

    # 5. Builder writes initial plan, then updates after building; confirmed request moves to in_review.
    world.tool(
        "activity__change_explain",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        title="Initial plan",
        summary="Planned refactor.",
        before="Old path",
        now="Planned new path",
        diagram="flowchart LR\n  A --> B",
        importance="normal",
        tags=["Review"],
    )
    world.tool(
        "activity__change_explain",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        title="Final implementation",
        now="Implemented new path with guard.",
    )
    confirmed = asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket.id,
                patch={"status": "in_review", "reviewerId": REVIEWER.agent_id},
                update_author=MAKER.name,
                update_source="cli",
                confirm_change_document=True,
            ),
            world.app,
        )
    )
    assert confirmed.status == "in_review"
    assert confirmed.reviewConfirmation is None

    # Reviewer message instructs verifying/editing builder's document against the code with the checklist.
    for ev in board_store.list_events(item_id=ticket.id):
        board_hooks.process_event(ev, now_ms=now_ms + 120_000)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=now_ms + 180_000, route_non_urgent_to_inbox=False)
    rev_msgs = [m for m in sent if m["recipient_id"] == REVIEWER.agent_id]
    assert len(rev_msgs) == 1
    assert "Check the builder's change document against what was really built" in rev_msgs[0]["body"]
    assert "1. Right way" in rev_msgs[0]["body"]
    assert "activity__change_explain" in rev_msgs[0]["body"]

    # Named reviewer and builder can edit; an unrelated third party is refused when reviewer is named.
    world.live_agents.update({a.agent_id: (a.name, "seed") for a in (MAKER, REVIEWER)})
    world.run(
        "activity.change_assign",
        projectId=project_id,
        changeKey=change_key,
        role="reviewer",
        agentId=REVIEWER.agent_id,
    )
    outsider = PluginToolCaller(agent_id="a_outsider", name="Outsider")
    with pytest.raises(PluginToolError, match="named to review"):
        world.tool(
            "activity__change_explain",
            outsider,
            projectId=project_id,
            changeKey=change_key,
            summary="Unauthorized edit",
        )
    reviewer_edit = world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        summary="Verified against code and clarified edge case.",
    )["note"]
    assert reviewer_edit["initialPlan"]["title"] == "Initial plan"
    assert reviewer_edit["title"] == "Final implementation"
    assert reviewer_edit["writtenByRole"] == "reviewer"

    # 6. CLI flags parse cleanly for status --confirm-document, done-check --confirm-document, template, explain --diagram.
    parser = build_parser()
    ns_status = parser.parse_args(["projects", "ticket", "status", ticket.ref, "in_review", "--confirm-document"])
    assert ns_status.confirm_document is True
    ns_dc = parser.parse_args(["projects", "ticket", "done-check", ticket.ref, "yes", "--confirm-document"])
    assert ns_dc.confirm_document is True
    ns_tpl = parser.parse_args(["activity", "change", "template", "--project", project_id, "--ticket", ticket.ref])
    assert ns_tpl.change_verb == "template"
    ns_exp = parser.parse_args(
        [
            "activity",
            "change",
            "explain",
            "--project",
            project_id,
            "--change",
            change_key,
            "--diagram",
            "A-->B",
            "--changes-architecture",
            "yes",
            "--architecture-note",
            "Adds review gate",
        ]
    )
    assert ns_exp.diagram == "A-->B"
    assert ns_exp.changes_architecture == "yes"
    assert ns_exp.architecture_note == "Adds review gate"

    # 7. When Change Management is inactive (unregistered), review request proceeds directly without prompt.
    board_hooks.unregister_review_request_gate("lens.activity")
    board_hooks.unregister_assignment_message_enricher("lens.activity")
    ticket_plain = world.create_ticket(project_id, title="No plugin prompt", status="in_progress")
    plain_res = asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket_plain.id,
                patch={"status": "in_review", "reviewerId": REVIEWER.agent_id},
                update_author=MAKER.name,
                update_source="cli",
            ),
            world.app,
        )
    )
    assert plain_res.status == "in_review"
    assert plain_res.reviewConfirmation is None


def test_review_gate_fails_closed_preserves_builder_initial_plan_and_checks_template_scope(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import action_items, done_check
    from lens.plugin.tools import PluginToolCaller, PluginToolError
    from lens.schemas import ActionItemUpdateArgs, TicketDoneCheckArgs

    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "lens.action-board"))
    from lens_action_board import backend as action_board_backend

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    repo_a = init_sample_repo(tmp_path / "scope-repo-a")
    repo_b = init_sample_repo(tmp_path / "scope-repo-b")
    project_a, repo_a_id = world.create_project_with_repo(repo_a["root"], name="Project A", label="repo-a")
    project_b, repo_b_id = world.create_project_with_repo(repo_b["root"], name="Project B", label="repo-b")
    world.run("activity.change_config_set", projectId=project_a, enabledAt=1_699_000_000_000)
    world.run("activity.change_config_set", projectId=project_b, enabledAt=1_699_000_000_000)

    ticket_a1 = world.create_ticket(project_a, title="Primary ticket in project A", status="in_progress")
    ticket_a2 = world.create_ticket(project_a, title="Unlinked ticket in project A", status="in_progress")
    ticket_b1 = world.create_ticket(project_b, title="Ticket in project B", status="in_progress")
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket_a1.id,
                patch={"assignee": {"type": "profile", "id": MAKER.agent_id}},
                update_author="Coordinator",
            ),
            world.app,
        )
    )

    change_key_a = f"{repo_a_id}:branch:{repo_a['wip_branch']}"
    change_key_b = f"{repo_b_id}:branch:{repo_b['wip_branch']}"
    world.link_commit_attribution(
        ticket_a1.id,
        to_type="branch",
        to_ref=repo_a["wip_branch"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )

    # 1. Active review gate failure MUST fail closed on CLI, done-check, and MCP (no transition, no notice).
    def _broken_gate(_context: dict[str, Any]) -> dict[str, Any] | None:
        raise RuntimeError("change document store unavailable")

    events_before = len(board_store.list_events(item_id=ticket_a1.id))
    sent: list[dict[str, Any]] = []

    def _fake_send(recipient_id: str, body: str, **kwargs: Any) -> str:
        sent.append({"recipient_id": recipient_id, "body": body, **kwargs})
        return f"msg_{len(sent)}"

    unregister = board_hooks.register_review_request_gate("lens.activity", _broken_gate)
    try:
        # CLI status transition fails closed.
        with pytest.raises(board_hooks.ReviewRequestGateError, match="change document store unavailable"):
            asyncio.run(
                action_items.action_item_update_impl(
                    ActionItemUpdateArgs(
                        id=ticket_a1.id,
                        patch={"status": "in_review", "reviewerId": REVIEWER.agent_id},
                        update_author=MAKER.name,
                        update_source="cli",
                    ),
                    world.app,
                )
            )
        assert _read_ticket_status_and_latest_author(ticket_a1.id)[0] == "in_progress"

        # Done-check yes fails closed.
        fresh_items = asyncio.run(action_items.action_items_list_impl(world.app)).items
        current_a1 = next(item for item in fresh_items if item.id == ticket_a1.id)
        with pytest.raises(board_hooks.ReviewRequestGateError, match="change document store unavailable"):
            asyncio.run(
                done_check.ticket_command_impl(
                    TicketDoneCheckArgs(
                        item_id=ticket_a1.id,
                        expected_project_id=project_a,
                        expected_updated_at=current_a1.updatedAt,
                        answer="yes",
                        reviewer_id=REVIEWER.agent_id,
                    ),
                    world.app,
                    actor=MAKER.agent_id,
                    name=MAKER.name,
                    role="builder",
                )
            )
        assert _read_ticket_status_and_latest_author(ticket_a1.id)[0] == "in_progress"

        # MCP action_board__update_item fails closed with a structured PluginToolError.
        with pytest.raises(PluginToolError) as mcp_exc:
            asyncio.run(
                action_board_backend._update_item(
                    {
                        "itemId": ticket_a1.id,
                        "status": "in_review",
                        "reviewerId": REVIEWER.agent_id,
                    },
                    MAKER,
                    world.app,
                )
            )
        assert mcp_exc.value.error_code == "review_gate_failed"
        assert "change document store unavailable" in str(mcp_exc.value)
        assert _read_ticket_status_and_latest_author(ticket_a1.id)[0] == "in_progress"
        assert len(board_store.list_events(item_id=ticket_a1.id)) == events_before

        now_ms = int(time.time() * 1000)
        for ev in board_store.list_events(item_id=ticket_a1.id)[events_before:]:
            board_hooks.process_event(ev, now_ms=now_ms)
        board_hooks.flush_due_intents(sender=_fake_send, now_ms=now_ms + 60_000, route_non_urgent_to_inbox=False)
        assert [m for m in sent if m["recipient_id"] == REVIEWER.agent_id] == []
    finally:
        unregister()

    # 2. Reviewer editing first must NOT pin initialPlan; first builder plan is preserved across later edits.
    early_reviewer = world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_a,
        changeKey=change_key_a,
        title="Reviewer early title",
    )["note"]
    assert early_reviewer["title"] == "Reviewer early title"
    assert early_reviewer["initialPlan"] is None

    builder_plan = world.tool(
        "activity__change_explain",
        MAKER,
        projectId=project_a,
        changeKey=change_key_a,
        summary="Builder initial plan summary",
        before="Old flow",
        now="Planned flow",
        diagram="flowchart LR\n  Old --> Planned",
        changesArchitecture=True,
        architectureNote="Introduces review gate hook",
    )["note"]
    assert builder_plan["initialPlan"] is not None
    assert builder_plan["initialPlan"]["role"] == "builder"
    assert builder_plan["initialPlan"]["title"] is None
    assert builder_plan["initialPlan"]["summary"] == "Builder initial plan summary"
    assert builder_plan["initialPlan"]["changesArchitecture"] is True
    assert builder_plan["initialPlan"]["architectureNote"] == "Introduces review gate hook"

    builder_post = world.tool(
        "activity__change_explain",
        MAKER,
        projectId=project_a,
        changeKey=change_key_a,
        title="Final built title",
        summary="Final built summary",
        now="Built flow",
        changesArchitecture=False,
    )["note"]
    assert builder_post["initialPlan"]["summary"] == "Builder initial plan summary"
    assert builder_post["initialPlan"]["changesArchitecture"] is True
    assert builder_post["title"] == "Final built title"
    assert builder_post["changesArchitecture"] is False

    reviewer_post = world.tool(
        "activity__change_explain",
        REVIEWER,
        projectId=project_a,
        changeKey=change_key_a,
        title="Reviewer checked title",
        summary="Reviewer verified summary",
    )["note"]
    assert reviewer_post["initialPlan"]["summary"] == "Builder initial plan summary"
    assert reviewer_post["initialPlan"]["role"] == "builder"
    assert reviewer_post["title"] == "Reviewer checked title"

    # 3. build_plan_template refuses cross-project tickets, foreign changes, unknown tickets, and unlinked pairs.
    with pytest.raises(PluginToolError, match="does not belong to project"):
        world.tool("activity__change_plan_template", MAKER, projectId=project_a, ticketRef=ticket_b1.ref)

    with pytest.raises(PluginToolError, match="Linked repository unavailable"):
        world.tool("activity__change_plan_template", MAKER, projectId=project_a, changeKey=change_key_b)

    missing_ref = f"T-{int(ticket_a1.ref.split('-')[1]) + 9000}"
    with pytest.raises(PluginToolError, match="was not found"):
        world.tool("activity__change_plan_template", MAKER, projectId=project_a, ticketRef=missing_ref)

    with pytest.raises(PluginToolError, match="not associated with ticket"):
        world.tool(
            "activity__change_plan_template",
            MAKER,
            projectId=project_a,
            ticketRef=ticket_a2.ref,
            changeKey=change_key_a,
        )

    # Explicitly linking ticket_a2 to change_key_a allows the combined template call.
    world.run("activity.change_link_ticket", projectId=project_a, changeKey=change_key_a, ticketRef=ticket_a2.ref)
    linked_tpl = world.tool(
        "activity__change_plan_template",
        MAKER,
        projectId=project_a,
        ticketRef=ticket_a2.ref,
        changeKey=change_key_a,
    )["template"]
    assert linked_tpl["ticket"]["ref"] == ticket_a2.ref
    assert linked_tpl["changeKey"] == change_key_a
    assert "architecture" in linked_tpl["architectureQuestion"].lower()
    assert linked_tpl["starter"]["changesArchitecture"] is False


def test_pm_architecture_gate_shared_reviewer_checklist_and_detail_wire_fields(
    world: ChangesWorld, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from lens.cli import parser as build_parser
    from lens.domains.board import hooks as board_hooks
    from lens.domains.projects import action_items, role_policies
    from lens.domains.projects.review_checklist import (
        default_reviewer_role_guide,
        load_reviewer_checklist,
    )
    from lens.plugin.tools import PluginToolCaller, PluginToolError

    async def _no_live(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", _no_live)

    repo = init_sample_repo(tmp_path / "arch-gate-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], name="Arch Gate", label="arch")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    pm_caller = PluginToolCaller(agent_id="a_pm_gate", name="Project PM")
    world.live_agents.update(
        {
            MAKER.agent_id: (MAKER.name, "seed-maker"),
            REVIEWER.agent_id: (REVIEWER.name, "seed-rev"),
            pm_caller.agent_id: (pm_caller.name, "seed-pm"),
        }
    )
    role_policies.set_policy(
        project_id,
        {"pm": pm_caller.agent_id, "members": {pm_caller.agent_id: {"roles": ["pm"]}}},
    )

    ticket = world.create_ticket(project_id, title="Introduce new bridge boundary", status="in_progress")
    change_key = f"{repo_id}:branch:{repo['wip_branch']}"
    world.link_commit_attribution(
        ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )

    # 1. Marking changesArchitecture=True without architectureNote is rejected.
    with pytest.raises(PluginToolError, match="architectureNote"):
        world.tool(
            "activity__change_explain",
            MAKER,
            projectId=project_id,
            changeKey=change_key,
            title="New bridge route",
            summary="Adds bridge route",
            before="Direct call",
            now="Bridge call",
            changesArchitecture=True,
            importance="critical",
            tags=["Architecture"],
        )

    # 2. Builder writes complete architecture-changing plan with diagram, reused helpers, and rules.
    world.tool(
        "activity__change_explain",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        title="New bridge route",
        summary="Routes state updates through the bridge.",
        before="Plugins called host directly.",
        now="Plugins talk through the bridge.",
        diagram="flowchart LR\n  Plugin --> Bridge --> Host",
        existingUsed=["bridge_client.send_event"],
        rulesChecked=[{"rule": "Plugin boundary", "link": "AGENTS.md", "status": "followed"}],
        changesArchitecture=True,
        architectureNote="Adds a new way between plugin and host via the bridge.",
        importance="critical",
        tags=["Architecture"],
    )

    # Detail wire includes all builder document fields AND the canonical shared reviewer checklist.
    shared = load_reviewer_checklist()
    assert any(item["id"] == "architecture_claim" for item in shared["items"])
    assert "Architecture change true?" in default_reviewer_role_guide()

    detail = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=repo["wip_branch"],
    )
    assert detail["diagram"] == "flowchart LR\n  Plugin --> Bridge --> Host"
    assert detail["existingUsed"] == ["bridge_client.send_event"]
    assert detail["rulesChecked"][0]["rule"] == "Plugin boundary"
    assert detail["changesArchitecture"] is True
    assert "new way between plugin and host" in detail["architectureNote"]
    assert detail["architectureApproval"] is None
    assert detail["writtenByRole"] == "builder"
    assert detail["initialPlan"]["title"] == "New bridge route"
    assert len(detail["revisions"]) == 1
    assert detail["reviewChecklist"] == shared["items"]
    assert detail["gate"]["gateId"] == "review"
    assert "PM approval" in detail["gate"]["reason"]

    # Review request gate flags architectureApprovalRequired while pending.
    gate_prompt = board_hooks.evaluate_review_request_gate(
        {"projectId": project_id, "itemId": ticket.id, "itemRef": ticket.ref}
    )
    assert gate_prompt is not None
    assert gate_prompt["architectureApprovalRequired"] is True

    # Review message addendum pulls directly from the same shared checklist file (including item 6).
    rev_addenda = board_hooks._enrich_review_message(
        {"projectId": project_id, "itemId": ticket.id, "itemRef": ticket.ref}
    )
    assert any("6. Architecture change true?" in part for part in rev_addenda)

    # 3. Neither reviewer nor operator may pass while PM plan approval is pending.
    plan_rev_1 = detail["planRevision"]
    assert plan_rev_1 == 1
    with pytest.raises(PluginToolError, match="expectedPlanRevision"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            checklist=_ALL_PASS_CHECKLIST,
        )
    with pytest.raises(ValueError, match="expectedPlanRevision"):
        world.run(
            "activity.change_verdict",
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            checklist=_ALL_PASS_CHECKLIST,
        )
    with pytest.raises(PluginToolError, match="PM plan approval"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            expectedPlanRevision=plan_rev_1,
            checklist=_ALL_PASS_CHECKLIST,
        )
    with pytest.raises(ValueError, match="approve the architecture plan"):
        world.run(
            "activity.change_verdict",
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            expectedPlanRevision=plan_rev_1,
            checklist=_ALL_PASS_CHECKLIST,
        )

    # 4. Non-PM builder and reviewer cannot approve; PM must pass expectedPlanRevision.
    with pytest.raises(PluginToolError, match="project PM"):
        world.tool(
            "activity__change_architecture_approval",
            MAKER,
            projectId=project_id,
            changeKey=change_key,
            decision="approved",
            expectedPlanRevision=plan_rev_1,
        )
    with pytest.raises(PluginToolError, match="project PM"):
        world.tool(
            "activity__change_architecture_approval",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            decision="approved",
            expectedPlanRevision=plan_rev_1,
        )
    with pytest.raises(PluginToolError, match="expectedPlanRevision"):
        world.tool(
            "activity__change_architecture_approval",
            pm_caller,
            projectId=project_id,
            changeKey=change_key,
            decision="approved",
        )
    with pytest.raises(PluginToolError, match="reason"):
        world.tool(
            "activity__change_architecture_approval",
            pm_caller,
            projectId=project_id,
            changeKey=change_key,
            decision="rejected",
            expectedPlanRevision=plan_rev_1,
        )

    rejected = world.tool(
        "activity__change_architecture_approval",
        pm_caller,
        projectId=project_id,
        changeKey=change_key,
        decision="rejected",
        note="Reuse existing transport channel instead.",
        expectedPlanRevision=plan_rev_1,
    )["note"]
    assert rejected["architectureApproval"]["decision"] == "rejected"
    assert rejected["architectureApproval"]["planRevision"] == plan_rev_1
    detail_rejected = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=repo["wip_branch"],
    )
    assert detail_rejected["gate"]["stopped"] is True
    assert "Reuse existing transport channel" in detail_rejected["gate"]["reason"]

    approved_rev_1 = world.tool(
        "activity__change_architecture_approval",
        pm_caller,
        projectId=project_id,
        changeKey=change_key,
        decision="approved",
        note="Fits the bridge boundary.",
        expectedPlanRevision=plan_rev_1,
    )["note"]
    assert approved_rev_1["architectureApproval"]["decision"] == "approved"
    assert approved_rev_1["architectureApproval"]["byName"] == pm_caller.name
    assert approved_rev_1["architectureApproval"]["planRevision"] == plan_rev_1

    # 5. Checklist enforcement on pass: missing checklist, partial checklist, negative answer,
    #    and unreasoned not_checked are all rejected; all 6 answered (with reasoned not_checked) passes.
    with pytest.raises(PluginToolError, match="answering all 6"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            expectedPlanRevision=plan_rev_1,
        )
    with pytest.raises(PluginToolError, match="answering all 6"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            expectedPlanRevision=plan_rev_1,
            checklist=[{"id": "right_way", "answer": "no", "detail": "Wrong layer"}],
        )
    with pytest.raises(PluginToolError, match="'no' checklist answer"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            expectedPlanRevision=plan_rev_1,
            checklist=[
                {"id": "right_way", "answer": "no", "detail": "Wrong layer"},
                {"id": "as_planned", "answer": "yes"},
                {"id": "does_it_hold", "answer": "yes"},
                {"id": "proof", "answer": "yes"},
                {"id": "side_effects", "answer": "yes"},
                {"id": "architecture_claim", "answer": "yes"},
            ],
        )
    with pytest.raises(PluginToolError, match="unknown reviewer checklist item"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            expectedPlanRevision=plan_rev_1,
            checklist=[{"id": "bogus", "answer": "yes"}],
        )
    with pytest.raises(PluginToolError, match="requires a detail"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            expectedPlanRevision=plan_rev_1,
            checklist=[
                {"id": "right_way", "answer": "yes"},
                {"id": "as_planned", "answer": "yes"},
                {"id": "does_it_hold", "answer": "not_checked"},
                {"id": "proof", "answer": "yes"},
                {"id": "side_effects", "answer": "yes"},
                {"id": "architecture_claim", "answer": "yes"},
            ],
        )

    six_answers_with_not_checked = [
        {"id": "right_way", "answer": "yes"},
        {"id": "as_planned", "answer": "yes"},
        {"id": "does_it_hold", "answer": "not_checked", "detail": "Windows tested in CI"},
        {"id": "proof", "answer": "yes"},
        {"id": "side_effects", "answer": "yes"},
        {"id": "architecture_claim", "answer": "yes"},
    ]
    passed_rev_1 = world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        verdict="pass",
        expectedPlanRevision=plan_rev_1,
        checklist=six_answers_with_not_checked,
    )["verdict"]
    assert passed_rev_1["verdict"] == "pass"
    assert passed_rev_1["planRevision"] == plan_rev_1
    assert [c["id"] for c in passed_rev_1["checklist"]] == [
        "right_way",
        "as_planned",
        "does_it_hold",
        "proof",
        "side_effects",
        "architecture_claim",
    ]
    detail_passed_1 = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=repo["wip_branch"],
    )
    assert detail_passed_1["gate"]["gateId"] == "install"

    # 6. Stale approval race + stale reviewer PASS after architecture edit:
    #    PM viewed plan A (plan_rev_1); builder edits architectureNote to plan B (plan_rev_2).
    edited_arch = world.tool(
        "activity__change_explain",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        architectureNote="Also introduces a second background worker.",
    )["note"]
    plan_rev_2 = edited_arch["planRevision"]
    assert plan_rev_2 == plan_rev_1 + 1
    assert edited_arch["architectureApproval"] is None

    # PM submitting stale approval for plan A (plan_rev_1) is rejected.
    with pytest.raises(PluginToolError, match="plan changed since you loaded it"):
        world.tool(
            "activity__change_architecture_approval",
            pm_caller,
            projectId=project_id,
            changeKey=change_key,
            decision="approved",
            expectedPlanRevision=plan_rev_1,
        )

    # PM reloads and approves plan B (plan_rev_2): gate MUST NOT jump to Merge on stale rev-1 PASS!
    world.tool(
        "activity__change_architecture_approval",
        pm_caller,
        projectId=project_id,
        changeKey=change_key,
        decision="approved",
        note="Approved with worker scope.",
        expectedPlanRevision=plan_rev_2,
    )
    detail_after_reapprove = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=repo["wip_branch"],
    )
    assert detail_after_reapprove["gate"]["gateId"] == "review"
    assert detail_after_reapprove["verdicts"][0]["fromBefore"] is True

    # Ticket-closing validity helper uses the exact same plan-revision rule as the gate.
    from lens_activity import backend as activity_backend
    from lens_activity.ticket_closing import _change_stands_passed

    svc = activity_backend._ACTIVE_CHANGES_SERVICE
    assert svc is not None
    notes_map = svc.store.list_notes(project_id)
    verdicts_map = svc.store.list_verdicts(project_id)
    attr_idx = svc._load_attribution(project_id, (), live_agents=world.live_agents)
    raw_branch = {"oid": repo["wip_oid"], "branchTipOid": repo["wip_oid"], "branch": repo["wip_branch"]}
    assert (
        _change_stands_passed(
            change_key,
            raw_branch,
            attribution=attr_idx,
            verdicts_by_change=verdicts_map,
            notes=notes_map,
            live_agents=world.live_agents,
            expected_tip_oid=repo["wip_oid"],
        )
        is False
    )

    # Reviewer or operator omitting expectedPlanRevision on a versioned plan after reapproval is rejected.
    with pytest.raises(PluginToolError, match="expectedPlanRevision"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            checklist=six_answers_with_not_checked,
        )
    with pytest.raises(ValueError, match="expectedPlanRevision"):
        world.run(
            "activity.change_verdict",
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            checklist=six_answers_with_not_checked,
        )

    # Reviewer submitting a verdict against stale plan_rev_1 is rejected.
    with pytest.raises(PluginToolError, match="plan changed since you loaded it"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="pass",
            expectedPlanRevision=plan_rev_1,
            checklist=six_answers_with_not_checked,
        )

    # Fresh reviewer PASS bound to plan_rev_2 advances the gate AND satisfies ticket closing.
    passed_rev_2 = world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        verdict="pass",
        expectedPlanRevision=plan_rev_2,
        checklist=six_answers_with_not_checked,
    )["verdict"]
    assert passed_rev_2["planRevision"] == plan_rev_2
    detail_passed_2 = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=repo["wip_branch"],
    )
    assert detail_passed_2["gate"]["gateId"] == "install"
    assert (
        _change_stands_passed(
            change_key,
            raw_branch,
            attribution=attr_idx,
            verdicts_by_change=svc.store.list_verdicts(project_id),
            notes=svc.store.list_notes(project_id),
            live_agents=world.live_agents,
            expected_tip_oid=repo["wip_oid"],
        )
        is True
    )

    # 7. CLI parser handles approve-architecture --plan-revision and verdict --checklist / --plan-revision.
    parser = build_parser()
    ns_arch = parser.parse_args(
        [
            "activity",
            "change",
            "approve-architecture",
            "--project",
            project_id,
            "--change",
            change_key,
            "approved",
            "--plan-revision",
            str(plan_rev_2),
            "--note",
            "Matches plan",
        ]
    )
    assert ns_arch.decision == "approved"
    assert ns_arch.expected_plan_revision == plan_rev_2
    assert ns_arch.note == "Matches plan"
    ns_vd = parser.parse_args(
        [
            "activity",
            "change",
            "verdict",
            "--project",
            project_id,
            "--change",
            change_key,
            "pass",
            "--plan-revision",
            str(plan_rev_2),
            "--checklist",
            "right_way=yes",
            "--checklist",
            "architecture_claim=yes",
        ]
    )
    assert ns_vd.expected_plan_revision == plan_rev_2
    assert ns_vd.checklist == ["right_way=yes", "architecture_claim=yes"]


def test_target_branch_merge_queue_walkthrough_conflict_moved_dirty_undo_and_pm_proof(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    """End-to-end real-Git coverage for target-branch queues, walkthrough merge, conflict/moved/dirty guards, CAS undo, and verified PM approve-all proof."""
    from lens.domains.projects import role_policies
    from lens.plugin.tools import PluginToolError
    from lens.runtime.command import _REGISTRY

    repo_root = tmp_path / "merge-target-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "shared.txt").write_text("line1\nline2\n", encoding="utf-8")
    (repo_root / "other.txt").write_text("other\n", encoding="utf-8")
    git(repo_root, "add", "shared.txt", "other.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)
    base_oid = git(repo_root, "rev-parse", "HEAD")

    # Create a second integration target branch `nightly` and park main checkout on a neutral branch so nightly is non-checked-out.
    git(repo_root, "branch", "nightly", "main")

    # Feature A (critical): edits shared.txt
    git(repo_root, "checkout", "-q", "-b", "feat/alpha", "nightly")
    (repo_root / "shared.txt").write_text("alpha-line1\nline2\n", encoding="utf-8")
    git(repo_root, "add", "shared.txt")
    git(repo_root, "commit", "-q", "-m", "Alpha critical fix", at=1_700_000_100)
    alpha_oid = git(repo_root, "rev-parse", "HEAD")

    # Feature B (normal): edits other.txt (clean alongside alpha)
    git(repo_root, "checkout", "-q", "-b", "feat/beta", "nightly")
    (repo_root / "other.txt").write_text("beta-other\n", encoding="utf-8")
    git(repo_root, "add", "other.txt")
    git(repo_root, "commit", "-q", "-m", "Beta normal change", at=1_700_000_200)
    beta_oid = git(repo_root, "rev-parse", "HEAD")

    # Feature C (light): conflicts with Feature A on shared.txt
    git(repo_root, "checkout", "-q", "-b", "feat/conflict", "nightly")
    (repo_root / "shared.txt").write_text("conflict-line1\nline2\n", encoding="utf-8")
    git(repo_root, "add", "shared.txt")
    git(repo_root, "commit", "-q", "-m", "Conflicting light change", at=1_700_000_300)
    conflict_oid = git(repo_root, "rev-parse", "HEAD")

    # Feature D (stopped in review): must NEVER be merged by Approve all
    git(repo_root, "checkout", "-q", "-b", "feat/stopped", "nightly")
    (repo_root / "stopped.txt").write_text("stopped\n", encoding="utf-8")
    git(repo_root, "add", "stopped.txt")
    git(repo_root, "commit", "-q", "-m", "Stopped change", at=1_700_000_400)

    # Check out main in the primary worktree so nightly is NOT checked out and main IS checked out.
    git(repo_root, "checkout", "-q", "main")

    project_id, repo_id = world.create_project_with_repo(repo_root, label="merge-demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, ref="nightly")

    pm_agent = PluginToolCaller(agent_id="a_pm_agent", name="Coordinator")
    world.live_agents.update({
        MAKER.agent_id: (MAKER.name, "seed-m"),
        REVIEWER.agent_id: (REVIEWER.name, "seed-r"),
        pm_agent.agent_id: (pm_agent.name, "seed-p"),
    })
    role_policies.set_policy(
        project_id,
        {
            "pm": pm_agent.agent_id,
            "members": {
                pm_agent.agent_id: {"roles": ["pm"]},
                MAKER.agent_id: {"roles": ["builder"]},
                REVIEWER.agent_id: {"roles": ["reviewer"]},
            },
        },
    )

    ck_alpha = f"{repo_id}:branch:feat/alpha"
    ck_beta = f"{repo_id}:branch:feat/beta"
    ck_conflict = f"{repo_id}:branch:feat/conflict"
    ck_stopped = f"{repo_id}:branch:feat/stopped"

    # Explain and pass alpha (critical), beta (normal), conflict (light); stop feat/stopped.
    for ck, br, title, imp, tags in (
        (ck_alpha, "feat/alpha", "Alpha critical fix", "critical", ["Storage"]),
        (ck_beta, "feat/beta", "Beta normal change", "normal", ["UI"]),
        (ck_conflict, "feat/conflict", "Conflicting light change", "light", ["Storage"]),
    ):
        explained = world.tool(
            "activity__change_explain",
            REVIEWER,
            projectId=project_id,
            changeKey=ck,
            repoId=repo_id,
            branch=br,
            title=title,
            summary=f"Summary for {title}",
            before="Old behavior",
            now="New behavior",
            importance=imp,
            tags=tags,
        )
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=ck,
            verdict="pass",
            reason="Checked",
            expectedPlanRevision=explained["note"]["planRevision"],
            checklist=_ALL_PASS_CHECKLIST,
        )

    world.run("activity.change_ready_for_review", projectId=project_id, changeKey=ck_stopped, ready=True)
    world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=ck_stopped, verdict="stop", reason="Needs fix")

    # 1. Queue for nightly lists alpha, beta, conflict in importance order (critical -> normal -> light); stopped is excluded.
    q_nightly = world.run("activity.changes_merge_queue", projectId=project_id, repoId=repo_id, targetBranch="nightly")
    assert q_nightly["targetBranch"] == "nightly"
    assert q_nightly["targetOid"] == base_oid
    assert [c["changeKey"] for c in q_nightly["ready"]] == [ck_alpha, ck_beta, ck_conflict]
    by_name = {b["name"]: b for b in q_nightly["targetBranches"]}
    assert by_name["nightly"]["readyCount"] == 3
    assert by_name["main"]["readyCount"] == 3

    # 2. Conflict on 3rd change aborts all-or-nothing with ZERO ref changes and returns exact conflicting change + file.
    conflict_res = world.run(
        "activity.changes_merge",
        projectId=project_id,
        repoId=repo_id,
        targetBranch="nightly",
        expectedTargetOid=base_oid,
        changeKeys=[ck_alpha, ck_beta, ck_conflict],
        expectedHeadOids={ck_alpha: alpha_oid, ck_beta: beta_oid, ck_conflict: conflict_oid},
        checkedKeys=[ck_alpha],
        mode="walkthrough",
    )
    assert conflict_res["status"] == "conflict"
    assert conflict_res["conflictingChangeKey"] == ck_conflict
    assert "shared.txt" in conflict_res["conflictingFiles"]
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == base_oid

    # 3. Leaving out the conflicting change merges alpha (Checked by you) + beta (Approved, no further review) into nightly.
    merge_res = world.run(
        "activity.changes_merge",
        projectId=project_id,
        repoId=repo_id,
        targetBranch="nightly",
        expectedTargetOid=base_oid,
        changeKeys=[ck_alpha, ck_beta],
        expectedHeadOids={ck_alpha: alpha_oid, ck_beta: beta_oid},
        checkedKeys=[ck_alpha],
        mode="walkthrough",
    )
    assert merge_res["status"] == "merged"
    assert merge_res["mergedCount"] == 2
    batch_id = merge_res["batch"]["batchId"]
    after_oid = merge_res["batch"]["afterOid"]
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == after_oid
    assert git(repo_root, "rev-parse", "refs/heads/main") == base_oid

    approvals_by_oid = {a["mergeOid"]: a for a in merge_res["approvals"]}
    alpha_merge_oid = merge_res["batch"]["mergeCommitOids"][ck_alpha]
    beta_merge_oid = merge_res["batch"]["mergeCommitOids"][ck_beta]
    assert approvals_by_oid[alpha_merge_oid]["label"] == "Checked by you"
    assert approvals_by_oid[beta_merge_oid]["label"] == "Approved, no further review"

    # Detail view exposes plain-grey mergeApproval on the merge commit.
    alpha_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=alpha_merge_oid)
    assert alpha_detail["mergeApproval"]["label"] == "Checked by you"

    # Target branches have independent queues: nightly now has only conflict (1), while main still has all 3 ready!
    q_nightly_after = world.run("activity.changes_merge_queue", projectId=project_id, repoId=repo_id, targetBranch="nightly")
    assert [c["changeKey"] for c in q_nightly_after["ready"]] == [ck_conflict]
    assert q_nightly_after["recentBatches"][0]["canUndo"] is True
    q_main = world.run("activity.changes_merge_queue", projectId=project_id, repoId=repo_id, targetBranch="main")
    assert [c["changeKey"] for c in q_main["ready"]] == [ck_alpha, ck_beta, ck_conflict]

    # 4. Branch-moved CAS refusal: stale expectedTargetOid is refused without touching nightly.
    moved_res = world.run(
        "activity.changes_merge",
        projectId=project_id,
        repoId=repo_id,
        targetBranch="nightly",
        expectedTargetOid=base_oid,
        changeKeys=[ck_conflict],
        expectedHeadOids={ck_conflict: conflict_oid},
        mode="walkthrough",
    )
    assert moved_res["status"] == "branch_moved"
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == after_oid

    # 5. Dirty checked-out worktree refusal: main is checked out; dirtying a file refuses merge before writing.
    (repo_root / "other.txt").write_text("uncommitted local edit\n", encoding="utf-8")
    dirty_res = world.run(
        "activity.changes_merge",
        projectId=project_id,
        repoId=repo_id,
        targetBranch="main",
        expectedTargetOid=base_oid,
        changeKeys=[ck_alpha],
        expectedHeadOids={ck_alpha: alpha_oid},
        mode="walkthrough",
    )
    assert dirty_res["status"] == "worktree_dirty"
    assert git(repo_root, "rev-parse", "refs/heads/main") == base_oid
    git(repo_root, "checkout", "--", "other.txt")

    # 6. Safe CAS undo restores nightly back to base_oid and returns alpha + beta to Merge.
    undo_res = world.run("activity.changes_merge_undo", projectId=project_id, batchId=batch_id)
    assert undo_res["status"] == "undone"
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == base_oid
    q_nightly_restored = world.run("activity.changes_merge_queue", projectId=project_id, repoId=repo_id, targetBranch="nightly")
    assert [c["changeKey"] for c in q_nightly_restored["ready"]] == [ck_alpha, ck_beta, ck_conflict]

    # 7. Undo refuses destructive reset if newer commits landed on top of after_oid.
    merge_again = world.run(
        "activity.changes_merge",
        projectId=project_id,
        repoId=repo_id,
        targetBranch="nightly",
        expectedTargetOid=base_oid,
        changeKeys=[ck_beta],
        expectedHeadOids={ck_beta: beta_oid},
        mode="walkthrough",
    )
    assert merge_again["status"] == "merged"
    second_batch_id = merge_again["batch"]["batchId"]
    second_after_oid = merge_again["batch"]["afterOid"]
    # Simulate an external commit landing on top of nightly.
    git(repo_root, "checkout", "-q", "nightly")
    (repo_root / "external.txt").write_text("external\n", encoding="utf-8")
    git(repo_root, "add", "external.txt")
    git(repo_root, "commit", "-q", "-m", "External commit on nightly", at=1_700_000_500)
    ext_oid = git(repo_root, "rev-parse", "HEAD")
    git(repo_root, "checkout", "-q", "main")

    undo_refused = world.run("activity.changes_merge_undo", projectId=project_id, batchId=second_batch_id)
    assert undo_refused["status"] == "branch_moved"
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == ext_oid
    assert second_after_oid != ext_oid

    # 8. PM approve-all requires PM role + verified human operator Nexus message proof; leaves stopped changes untouched.
    proof_now_ms = int(time.time() * 1000) + 60_000
    pinned_main_changes = [
        {"changeKey": ck_alpha, "expectedHeadOid": alpha_oid},
        {"changeKey": ck_beta, "expectedHeadOid": beta_oid},
    ]
    messages: dict[str, dict[str, Any]] = {
        "m_op_ok": {
            "id": "m_op_ok",
            "from": "operator-human",
            "scope": "dm",
            "projectId": project_id,
            "thread": f"dm:{pm_agent.agent_id}",
            "body": "approve everything for main",
            "createdAt": proof_now_ms,
        },
        "m_from_agent": {
            "id": "m_from_agent",
            "from": MAKER.name,
            "scope": "dm",
            "projectId": project_id,
            "thread": f"dm:{pm_agent.agent_id}",
            "body": "approve everything for main",
            "createdAt": proof_now_ms + 1_000,
        },
        "m_wrong_recipient": {
            "id": "m_wrong_recipient",
            "from": "operator-human",
            "scope": "dm",
            "projectId": project_id,
            "thread": f"dm:{REVIEWER.agent_id}",
            "body": "approve everything for main",
            "createdAt": proof_now_ms + 2_000,
        },
    }

    async def _stub_members(body: Any = None, app_handle: Any = None) -> dict[str, Any]:
        return {
            "members": [
                {"name": "operator-human", "kind": "human"},
                {"agentId": pm_agent.agent_id, "name": pm_agent.name, "kind": "agent"},
                {"agentId": MAKER.agent_id, "name": MAKER.name, "kind": "agent"},
                {"agentId": REVIEWER.agent_id, "name": REVIEWER.name, "kind": "agent"},
            ]
        }

    async def _stub_read_message(body: Any = None, app_handle: Any = None) -> dict[str, Any] | None:
        return messages.get(str(body.get("id") or "")) if isinstance(body, dict) else None

    monkeypatch.setitem(_REGISTRY, "nexus.members", _stub_members)
    monkeypatch.setitem(_REGISTRY, "nexus.read_message", _stub_read_message)

    # Non-PM agent refused.
    with pytest.raises(PluginToolError, match="Only the project PM"):
        world.tool(
            "activity__change_approve_all",
            MAKER,
            projectId=project_id,
            repoId=repo_id,
            targetBranch="main",
            expectedTargetOid=base_oid,
            changes=pinned_main_changes,
            proofMessageId="m_op_ok",
        )

    # Agent-sent message refused.
    with pytest.raises(PluginToolError, match="human operator"):
        world.tool(
            "activity__change_approve_all",
            pm_agent,
            projectId=project_id,
            repoId=repo_id,
            targetBranch="main",
            expectedTargetOid=base_oid,
            changes=pinned_main_changes,
            proofMessageId="m_from_agent",
        )

    # DM addressed to a different agent refused.
    with pytest.raises(PluginToolError, match="different recipient"):
        world.tool(
            "activity__change_approve_all",
            pm_agent,
            projectId=project_id,
            repoId=repo_id,
            targetBranch="main",
            expectedTargetOid=base_oid,
            changes=pinned_main_changes,
            proofMessageId="m_wrong_recipient",
        )

    # Missing message refused.
    with pytest.raises(PluginToolError, match="not found"):
        world.tool(
            "activity__change_approve_all",
            pm_agent,
            projectId=project_id,
            repoId=repo_id,
            targetBranch="main",
            expectedTargetOid=base_oid,
            changes=pinned_main_changes,
            proofMessageId="m_missing",
        )

    # Valid PM approve-all on main (explicitly pinned) succeeds, updates clean main worktree, and attaches verbatim proof.
    pm_res = world.tool(
        "activity__change_approve_all",
        pm_agent,
        projectId=project_id,
        repoId=repo_id,
        targetBranch="main",
        expectedTargetOid=base_oid,
        changes=pinned_main_changes,
        proofMessageId="m_op_ok",
    )
    assert pm_res["status"] == "merged"
    assert pm_res["mergedCount"] == 2
    assert (repo_root / "shared.txt").read_text(encoding="utf-8") == "alpha-line1\nline2\n"
    assert (repo_root / "other.txt").read_text(encoding="utf-8") == "beta-other\n"
    assert not (repo_root / "stopped.txt").exists()
    pm_approval = pm_res["approvals"][0]
    assert pm_approval["label"] == "Approved by you through Coordinator, no further review"
    assert pm_approval["proof"]["messageId"] == "m_op_ok"
    assert pm_approval["proof"]["text"] == "approve everything for main"


def test_merge_safety_guards_recovery_proof_verification_and_queue_ordering(
    world: ChangesWorld,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    """Covers fail-closed worktree inspection, branch switch / target checkout / concurrent edits during staging, write-ahead store failure recovery, pinning, strict proof checks, 21+ target branches, and readyAt ordering."""
    import subprocess

    from lens.domains.projects import role_policies
    from lens.plugin.tools import PluginToolError
    from lens.runtime.command import _REGISTRY
    from lens_activity import backend as activity_backend
    from lens_activity import git_merge

    repo_root = tmp_path / "merge-safety-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "a.txt").write_text("base-a\n", encoding="utf-8")
    (repo_root / "b.txt").write_text("base-b\n", encoding="utf-8")
    (repo_root / "untouched.txt").write_text("keep-me\n", encoding="utf-8")
    git(repo_root, "add", "a.txt", "b.txt", "untouched.txt")
    git(repo_root, "commit", "-q", "-m", "Base commit", at=1_700_000_000)
    base_oid = git(repo_root, "rev-parse", "HEAD")

    # Create nightly, side (at the EXACT same commit as nightly), and 22 extra target branches (total > 20).
    git(repo_root, "branch", "nightly", "main")
    git(repo_root, "branch", "side", "nightly")
    for idx in range(1, 23):
        git(repo_root, "branch", f"release-{idx:02d}", "main")

    # Change early_started: started FIRST (at=1_700_000_100), but will receive its passing verdict SECOND.
    git(repo_root, "checkout", "-q", "-b", "feat/early-started", "nightly")
    (repo_root / "a.txt").write_text("early-a\n", encoding="utf-8")
    git(repo_root, "add", "a.txt")
    git(repo_root, "commit", "-q", "-m", "Early started change", at=1_700_000_100)
    early_oid = git(repo_root, "rev-parse", "HEAD")

    # Change late_started: started LATER (at=1_700_000_200), but receives its passing verdict FIRST.
    git(repo_root, "checkout", "-q", "-b", "feat/late-started", "nightly")
    (repo_root / "b.txt").write_text("late-b\n", encoding="utf-8")
    git(repo_root, "add", "b.txt")
    git(repo_root, "commit", "-q", "-m", "Late started change", at=1_700_000_200)
    late_oid = git(repo_root, "rev-parse", "HEAD")

    # Park primary worktree on nightly.
    git(repo_root, "checkout", "-q", "nightly")

    project_id, repo_id = world.create_project_with_repo(repo_root, label="safety-demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)
    world.run("activity.change_line_set", projectId=project_id, repoId=repo_id, ref="nightly")

    pm_agent = PluginToolCaller(agent_id="a_pm_safety", name="Coordinator")
    world.live_agents.update({
        MAKER.agent_id: (MAKER.name, "seed-m"),
        REVIEWER.agent_id: (REVIEWER.name, "seed-r"),
        pm_agent.agent_id: (pm_agent.name, "seed-p"),
    })
    role_policies.set_policy(
        project_id,
        {
            "pm": pm_agent.agent_id,
            "members": {
                pm_agent.agent_id: {"roles": ["pm"]},
                MAKER.agent_id: {"roles": ["builder"]},
                REVIEWER.agent_id: {"roles": ["reviewer"]},
            },
        },
    )

    ck_early = f"{repo_id}:branch:feat/early-started"
    ck_late = f"{repo_id}:branch:feat/late-started"

    plan_revs: dict[str, int] = {}
    for ck, br, title in (
        (ck_early, "feat/early-started", "Early started change"),
        (ck_late, "feat/late-started", "Late started change"),
    ):
        explained = world.tool(
            "activity__change_explain",
            REVIEWER,
            projectId=project_id,
            changeKey=ck,
            repoId=repo_id,
            branch=br,
            title=title,
            summary=f"Summary for {title}",
            before="Old",
            now="New",
            importance="normal",
            tags=["Safety"],
        )
        plan_revs[ck] = explained["note"]["planRevision"]

    # Pass late_started BEFORE early_started so readyAt reverses startedAt!
    world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=ck_late,
        verdict="pass",
        reason="First ready",
        expectedPlanRevision=plan_revs[ck_late],
        checklist=_ALL_PASS_CHECKLIST,
    )
    time.sleep(0.02)
    world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=ck_early,
        verdict="pass",
        reason="Second ready",
        expectedPlanRevision=plan_revs[ck_early],
        checklist=_ALL_PASS_CHECKLIST,
    )

    # 1. Queue orders equal-importance items by readyAt (late_started first) and reports accurate readyCount on branch 21+.
    q_init = world.run("activity.changes_merge_queue", projectId=project_id, repoId=repo_id, targetBranch="nightly")
    assert [c["changeKey"] for c in q_init["ready"]] == [ck_late, ck_early]
    branches_by_name = {row["name"]: row for row in q_init["targetBranches"]}
    assert len(branches_by_name) >= 24
    assert branches_by_name["release-22"]["readyCount"] == 2
    assert branches_by_name["release-21"]["readyCount"] == 2

    # 2. Fail closed on worktree inspection error: zero ref writes.
    real_run_git_raw = git_merge._run_git_raw

    def _fail_worktree_list(exe: str, cwd: str, args: Any, **kwargs: Any) -> Any:
        if len(args) >= 2 and args[0] == "worktree" and args[1] == "list":
            return subprocess.CompletedProcess([exe, *args], 128, b"", b"fatal: worktree list failed")
        return real_run_git_raw(exe, cwd, args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(git_merge, "_run_git_raw", _fail_worktree_list)
        err_res = world.run(
            "activity.changes_merge",
            projectId=project_id,
            repoId=repo_id,
            targetBranch="nightly",
            expectedTargetOid=base_oid,
            changeKeys=[ck_late],
            expectedHeadOids={ck_late: late_oid},
            mode="walkthrough",
        )
    assert err_res["status"] == "error"
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == base_oid

    # 3. Switching nightly worktree to `side` at the SAME commit during staging refuses without advancing `side` or `nightly`.
    switched_during_stage = {"done": False}
    real_apply = git_merge._apply_guarded_ref_transition

    def _switch_to_side_before_apply(*args: Any, **kwargs: Any) -> Any:
        if not switched_during_stage["done"]:
            switched_during_stage["done"] = True
            git(repo_root, "checkout", "-q", "side")
        return real_apply(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(git_merge, "_apply_guarded_ref_transition", _switch_to_side_before_apply)
        sw_res = world.run(
            "activity.changes_merge",
            projectId=project_id,
            repoId=repo_id,
            targetBranch="nightly",
            expectedTargetOid=base_oid,
            changeKeys=[ck_late],
            expectedHeadOids={ck_late: late_oid},
            mode="walkthrough",
        )
    assert sw_res["status"] == "branch_moved"
    assert git(repo_root, "rev-parse", "refs/heads/side") == base_oid
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == base_oid
    assert git(repo_root, "symbolic-ref", "--quiet", "HEAD") == "refs/heads/side"

    # 4. Target checked out into a worktree during staging:
    #    (a) Dirty checkout during staging -> refused without discarding edits.
    extra_wt = tmp_path / "nightly-extra-wt"
    checkout_dirty = {"done": False}

    def _checkout_dirty_during_stage(*args: Any, **kwargs: Any) -> Any:
        if not checkout_dirty["done"]:
            checkout_dirty["done"] = True
            git(repo_root, "worktree", "add", "-q", str(extra_wt), "nightly")
            (extra_wt / "b.txt").write_text("my-local-edit\n", encoding="utf-8")
        return real_apply(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(git_merge, "_apply_guarded_ref_transition", _checkout_dirty_during_stage)
        dirty_wt_res = world.run(
            "activity.changes_merge",
            projectId=project_id,
            repoId=repo_id,
            targetBranch="nightly",
            expectedTargetOid=base_oid,
            changeKeys=[ck_late],
            expectedHeadOids={ck_late: late_oid},
            mode="walkthrough",
        )
    assert dirty_wt_res["status"] == "worktree_dirty"
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == base_oid
    assert (extra_wt / "b.txt").read_text(encoding="utf-8") == "my-local-edit\n"
    git(repo_root, "worktree", "remove", "--force", str(extra_wt))

    #    (b) Clean checkout during staging -> safely updates BOTH refs/heads/nightly and the new worktree.
    clean_wt = tmp_path / "nightly-clean-wt"
    checkout_clean = {"done": False}

    def _checkout_clean_during_stage(*args: Any, **kwargs: Any) -> Any:
        if not checkout_clean["done"]:
            checkout_clean["done"] = True
            git(repo_root, "worktree", "add", "-q", str(clean_wt), "nightly")
        return real_apply(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(git_merge, "_apply_guarded_ref_transition", _checkout_clean_during_stage)
        clean_wt_res = world.run(
            "activity.changes_merge",
            projectId=project_id,
            repoId=repo_id,
            targetBranch="nightly",
            expectedTargetOid=base_oid,
            changeKeys=[ck_late],
            expectedHeadOids={ck_late: late_oid},
            mode="walkthrough",
        )
    assert clean_wt_res["status"] == "merged"
    assert (clean_wt / "b.txt").read_text(encoding="utf-8") == "late-b\n"
    assert git(clean_wt, "status", "--porcelain") == ""

    # 5. Concurrent tracked edit during undo -> refused WITHOUT discarding the user's edit!
    clean_batch_id = clean_wt_res["batch"]["batchId"]
    edit_on_undo = {"done": False}

    def _edit_tracked_before_undo_apply(*args: Any, **kwargs: Any) -> Any:
        if not edit_on_undo["done"]:
            edit_on_undo["done"] = True
            (clean_wt / "untouched.txt").write_text("user-unsaved-work\n", encoding="utf-8")
        return real_apply(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(git_merge, "_apply_guarded_ref_transition", _edit_tracked_before_undo_apply)
        undo_dirty = world.run("activity.changes_merge_undo", projectId=project_id, batchId=clean_batch_id)
    assert undo_dirty["status"] == "worktree_dirty"
    assert (clean_wt / "untouched.txt").read_text(encoding="utf-8") == "user-unsaved-work\n"
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == clean_wt_res["batch"]["afterOid"]

    # Clean up the local edit and undo cleanly; remove clean_wt.
    (clean_wt / "untouched.txt").write_text("keep-me\n", encoding="utf-8")
    undo_ok = world.run("activity.changes_merge_undo", projectId=project_id, batchId=clean_batch_id)
    assert undo_ok["status"] == "undone"
    assert (clean_wt / "b.txt").read_text(encoding="utf-8") == "base-b\n"
    git(repo_root, "worktree", "remove", str(clean_wt))

    # 6. Write-ahead intent:
    #    (a) Store failure BEFORE Git move aborts cleanly with zero ref movement.
    svc = activity_backend._ACTIVE_CHANGES_SERVICE
    assert svc is not None

    def _fail_create_pending(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("disk full before write")

    with monkeypatch.context() as mp:
        mp.setattr(svc.store, "create_pending_merge_batch", _fail_create_pending)
        pre_fail = world.run(
            "activity.changes_merge",
            projectId=project_id,
            repoId=repo_id,
            targetBranch="nightly",
            expectedTargetOid=base_oid,
            changeKeys=[ck_late],
            expectedHeadOids={ck_late: late_oid},
            mode="walkthrough",
        )
    assert pre_fail["status"] == "error"
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == base_oid

    #    (b) Store finalize failure / crash AFTER Git move recovers both attribution AND undo on next read!
    real_finalize = svc.store.finalize_merge_batch
    fail_once = {"fired": False}

    def _fail_finalize_once(*args: Any, **kwargs: Any) -> Any:
        if not fail_once["fired"]:
            fail_once["fired"] = True
            raise RuntimeError("simulated crash after git ref update")
        return real_finalize(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(svc.store, "finalize_merge_batch", _fail_finalize_once)
        with pytest.raises(RuntimeError, match="simulated crash after git ref update"):
            world.run(
                "activity.changes_merge",
                projectId=project_id,
                repoId=repo_id,
                targetBranch="nightly",
                expectedTargetOid=base_oid,
                changeKeys=[ck_late],
                expectedHeadOids={ck_late: late_oid},
                checkedKeys=[ck_late],
                mode="walkthrough",
            )
    # Git moved, pending batch persisted in store.
    moved_oid = git(repo_root, "rev-parse", "refs/heads/nightly")
    assert moved_oid != base_oid
    assert len(svc.store.list_pending_merge_batches(project_id, repo_id=repo_id)) == 1

    # Next read reconciles the pending batch -> committed, attribution visible, and undo works!
    q_recovered = world.run("activity.changes_merge_queue", projectId=project_id, repoId=repo_id, targetBranch="nightly")
    assert svc.store.list_pending_merge_batches(project_id, repo_id=repo_id) == []
    assert len(q_recovered["recentBatches"]) == 1
    recovered_batch = q_recovered["recentBatches"][0]
    assert recovered_batch["canUndo"] is True
    assert recovered_batch["afterOid"] == moved_oid
    recovered_merge_oid = recovered_batch["mergeCommitOids"][ck_late]
    recovered_detail = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, oid=recovered_merge_oid)
    assert recovered_detail["mergeApproval"]["label"] == "Checked by you"

    undo_recovered = world.run("activity.changes_merge_undo", projectId=project_id, batchId=recovered_batch["batchId"])
    assert undo_recovered["status"] == "undone"
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == base_oid

    # 7. Missing pins refused; stopping a change right before ref update is caught by live revalidation.
    missing_pin = svc.execute_merge(
        project_id,
        repo_id=repo_id,
        target_branch="nightly",
        expected_target_oid=base_oid,
        change_keys=[ck_late],
        expected_head_oids={},
    )
    assert missing_pin["status"] == "pin_required"

    real_exec = git_merge.execute_branch_merges

    def _stop_change_during_stage(*args: Any, **kwargs: Any) -> Any:
        # Stop ck_late right before the inner before_ref_update revalidation runs.
        orig_cb = kwargs.get("before_ref_update")

        def _wrapped_cb(b_oid: str, a_oid: str, cmap: dict[str, str]) -> None:
            world.tool("activity__change_verdict", REVIEWER, projectId=project_id, changeKey=ck_late, verdict="stop", reason="Hold")
            if orig_cb is not None:
                orig_cb(b_oid, a_oid, cmap)

        kwargs["before_ref_update"] = _wrapped_cb
        return real_exec(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr("lens_activity.changes_service.execute_branch_merges", _stop_change_during_stage)
        stopped_res = world.run(
            "activity.changes_merge",
            projectId=project_id,
            repoId=repo_id,
            targetBranch="nightly",
            expectedTargetOid=base_oid,
            changeKeys=[ck_late],
            expectedHeadOids={ck_late: late_oid},
            mode="walkthrough",
        )
    assert stopped_res["status"] == "not_ready"
    assert ck_late in stopped_res["notReadyChangeKeys"]
    assert git(repo_root, "rev-parse", "refs/heads/nightly") == base_oid
    # Restore passing verdict on ck_late for proof tests below.
    world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=ck_late,
        verdict="pass",
        reason="Restored",
        expectedPlanRevision=plan_revs[ck_late],
        checklist=_ALL_PASS_CHECKLIST,
    )

    # 8. Strict PM proof verification: whole-command affirmative queue consent, exact-case target, negation/condition/single-item/question rejection, missing scope/recipient, wrong thread/branch/project, stale proof, oversize, reuse, and verbatim preservation.
    future_ms = int(time.time() * 1000) + 120_000
    exact_consent = "Please approve all ready changes for main now."
    long_verbatim = "Please approve all ready changes for main. " + ("detail " * 120)
    assert 600 < len(long_verbatim) <= 1200
    oversize_body = "Please approve all ready changes for main. " + ("x" * 1300)

    messages: dict[str, dict[str, Any]] = {
        "m_neg": {"id": "m_neg", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "do not merge everything for main", "createdAt": future_ms},
        "m_will_not": {"id": "m_will_not", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "I will not merge all into main", "createdAt": future_ms},
        "m_single_item": {"id": "m_single_item", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "Go ahead and merge PR 12 into main", "createdAt": future_ms},
        "m_single_branch": {"id": "m_single_branch", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "Go ahead and merge feat/alpha into main", "createdAt": future_ms},
        "m_if_ci": {"id": "m_if_ci", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "Merge all into main if CI passes", "createdAt": future_ms},
        "m_wrong_case": {"id": "m_wrong_case", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "Merge all into Main", "createdAt": future_ms},
        "m_multi_dest_dm": {"id": "m_multi_dest_dm", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "Merge all in main into release", "createdAt": future_ms},
        "m_multi_dest_thread": {"id": "m_multi_dest_thread", "from": "operator-human", "scope": "thread", "thread": "proj-thread-1", "projectId": project_id, "body": "Merge all in main into release", "createdAt": future_ms},
        "m_named_other_proj_dm": {"id": "m_named_other_proj_dm", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "Merge all into main for project Other", "createdAt": future_ms},
        "m_named_other_proj_thread": {"id": "m_named_other_proj_thread", "from": "operator-human", "scope": "thread", "thread": "proj-thread-1", "projectId": project_id, "body": "Merge all into main for project Other", "createdAt": future_ms},
        "m_tonight_dm": {"id": "m_tonight_dm", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "Merge all into main tonight", "createdAt": future_ms},
        "m_tonight_thread": {"id": "m_tonight_thread", "from": "operator-human", "scope": "thread", "thread": "proj-thread-1", "projectId": project_id, "body": "Merge all into main tonight", "createdAt": future_ms},
        "m_question": {"id": "m_question", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "Should I merge all for main?", "createdAt": future_ms},
        "m_except": {"id": "m_except", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "Merge all except X for main", "createdAt": future_ms},
        "m_no_branch": {"id": "m_no_branch", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "approve everything", "createdAt": future_ms},
        "m_no_proj": {"id": "m_no_proj", "from": "operator-human", "scope": "dm", "thread": f"dm:{pm_agent.agent_id}", "body": "approve everything for main", "createdAt": future_ms},
        "m_wrong_proj": {"id": "m_wrong_proj", "from": "operator-human", "scope": "dm", "projectId": "other-project", "thread": f"dm:{pm_agent.agent_id}", "body": "approve everything for main", "createdAt": future_ms},
        "m_unrel": {"id": "m_unrel", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "looks good, thanks", "createdAt": future_ms},
        "m_no_scope": {"id": "m_no_scope", "from": "operator-human", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "approve everything for main", "createdAt": future_ms},
        "m_no_recip": {"id": "m_no_recip", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": "", "body": "approve everything for main", "createdAt": future_ms},
        "m_bad_thread": {"id": "m_bad_thread", "from": "operator-human", "scope": "thread", "thread": "unlinked-thread-99", "body": "approve everything for main", "createdAt": future_ms},
        "m_wrong_branch": {"id": "m_wrong_branch", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "approve everything for nightly", "createdAt": future_ms},
        "m_stale": {"id": "m_stale", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": "approve everything for main", "createdAt": 1_700_000_001_000},
        "m_oversize": {"id": "m_oversize", "from": "operator-human", "scope": "dm", "projectId": project_id, "thread": f"dm:{pm_agent.agent_id}", "body": oversize_body, "createdAt": future_ms},
        "m_verbatim_ok": {"id": "m_verbatim_ok", "from": "operator-human", "scope": "thread", "thread": "proj-thread-1", "projectId": project_id, "body": exact_consent, "createdAt": future_ms},
        "m_reapprove_check": {"id": "m_reapprove_check", "from": "operator-human", "scope": "thread", "thread": "proj-thread-1", "projectId": project_id, "body": "approve all ready changes for main", "createdAt": int(time.time() * 1000) + 50},
    }

    async def _stub_members(body: Any = None, app_handle: Any = None) -> dict[str, Any]:
        return {
            "members": [
                {"name": "operator-human", "kind": "human"},
                {"agentId": pm_agent.agent_id, "name": pm_agent.name, "kind": "agent"},
            ]
        }

    async def _stub_read_message(body: Any = None, app_handle: Any = None) -> dict[str, Any] | None:
        return messages.get(str(body.get("id") or "")) if isinstance(body, dict) else None

    monkeypatch.setitem(_REGISTRY, "nexus.members", _stub_members)
    monkeypatch.setitem(_REGISTRY, "nexus.read_message", _stub_read_message)

    pinned_only_late = [{"changeKey": ck_late, "expectedHeadOid": late_oid}]
    for bad_id, pattern in (
        ("m_neg", "refusal, condition, exclusion, or deferred timing"),
        ("m_will_not", "refusal, condition, exclusion, or deferred timing"),
        ("m_single_item", "individual item"),
        ("m_single_branch", "whole-command approve-all"),
        ("m_if_ci", "refusal, condition, exclusion, or deferred timing"),
        ("m_wrong_case", "not exact branch 'main'"),
        ("m_multi_dest_dm", "exactly one destination branch"),
        ("m_multi_dest_thread", "exactly one destination branch"),
        ("m_named_other_proj_dm", "names project 'Other'"),
        ("m_named_other_proj_thread", "names project 'Other'"),
        ("m_tonight_dm", "deferred timing"),
        ("m_tonight_thread", "deferred timing"),
        ("m_question", "question"),
        ("m_except", "refusal, condition, exclusion, or deferred timing"),
        ("m_no_branch", "whole-command approve-all"),
        ("m_no_proj", "scoped to this project"),
        ("m_wrong_proj", "different project"),
        ("m_unrel", "whole-command approve-all"),
        ("m_no_scope", "verified 'dm' or 'thread' scope"),
        ("m_no_recip", "missing its verified recipient"),
        ("m_bad_thread", "not linked to this project"),
        ("m_wrong_branch", "targets 'nightly', not exact branch 'main'"),
        ("m_stale", "predates the readiness"),
        ("m_oversize", "exceeds maximum length"),
    ):
        with pytest.raises(PluginToolError, match=pattern):
            world.tool(
                "activity__change_approve_all",
                pm_agent,
                projectId=project_id,
                repoId=repo_id,
                targetBranch="main",
                expectedTargetOid=base_oid,
                changes=pinned_only_late,
                proofMessageId=bad_id,
            )
    assert git(repo_root, "rev-parse", "refs/heads/main") == base_oid

    # Store preserves exact verbatim proof text >600 chars up to MAX_PROOF_TEXT_CHARS without truncation and rejects oversize.
    long_pending = svc.store.create_pending_merge_batch(
        project_id,
        repo_id=repo_id,
        target_branch="main",
        before_oid=base_oid,
        after_oid=base_oid,
        mode="agent_approve_all",
        actor_id=pm_agent.agent_id,
        actor_name=pm_agent.name,
        change_keys=[ck_late],
        merge_commit_oids={ck_late: base_oid},
        proof_message_id="m_store_long_verbatim",
        proof_text=long_verbatim,
        proof_sender="operator-human",
        proof_recipient="proj-thread-1",
        proof_at=future_ms,
    )
    assert long_pending.proof_text == long_verbatim
    svc.store.abort_pending_merge_batch(project_id, long_pending.id)

    # Valid project-scoped thread whole-command approval succeeds (merges ONLY pinned ck_late, not ck_early) and preserves exact text.
    pm_ok = world.tool(
        "activity__change_approve_all",
        pm_agent,
        projectId=project_id,
        repoId=repo_id,
        targetBranch="main",
        expectedTargetOid=base_oid,
        changes=pinned_only_late,
        proofMessageId="m_verbatim_ok",
    )
    assert pm_ok["status"] == "merged"
    assert pm_ok["mergedCount"] == 1
    assert pm_ok["approvals"][0]["proof"]["text"] == exact_consent
    assert pm_ok["approvals"][0]["proof"]["recipient"] == "proj-thread-1"

    # Reusing the same proofMessageId for another merge is rejected.
    main_after_late = git(repo_root, "rev-parse", "refs/heads/main")
    with pytest.raises(PluginToolError, match="already used"):
        world.tool(
            "activity__change_approve_all",
            pm_agent,
            projectId=project_id,
            repoId=repo_id,
            targetBranch="main",
            expectedTargetOid=main_after_late,
            changes=[{"changeKey": ck_early, "expectedHeadOid": early_oid}],
            proofMessageId="m_verbatim_ok",
        )

    # Consumed proof MUST remain consumed across projects AND after undo!
    assert svc.store.has_used_proof_message("other-project-id", "m_verbatim_ok") is True
    with pytest.raises(ValueError, match="already used"):
        svc.store.create_pending_merge_batch(
            "other-project-id",
            repo_id=repo_id,
            target_branch="main",
            before_oid=base_oid,
            after_oid=main_after_late,
            mode="agent_approve_all",
            actor_id=pm_agent.agent_id,
            actor_name=pm_agent.name,
            change_keys=[ck_early],
            merge_commit_oids={ck_early: main_after_late},
            proof_message_id="m_verbatim_ok",
            proof_text=long_verbatim,
            proof_sender="operator-human",
            proof_recipient="proj-thread-1",
            proof_at=future_ms,
        )

    undo_pm = world.run(
        "activity.changes_merge_undo",
        projectId=project_id,
        batchId=pm_ok["batch"]["batchId"],
    )
    assert undo_pm["status"] == "undone"
    assert git(repo_root, "rev-parse", "refs/heads/main") == base_oid
    assert svc.store.has_used_proof_message(project_id, "m_verbatim_ok") is True
    with pytest.raises(PluginToolError, match="already used"):
        world.tool(
            "activity__change_approve_all",
            pm_agent,
            projectId=project_id,
            repoId=repo_id,
            targetBranch="main",
            expectedTargetOid=base_oid,
            changes=pinned_only_late,
            proofMessageId="m_verbatim_ok",
        )

    # 9. Same-head stop + reapproval during staging: recheck proof freshness & verdict revision before ref update.
    def _stop_and_reapprove_during_staging(*args: Any, **kwargs: Any) -> Any:
        orig_cb = kwargs.get("before_ref_update")

        def _wrapped_cb(b_oid: str, a_oid: str, cmap: dict[str, str]) -> None:
            world.tool(
                "activity__change_verdict",
                REVIEWER,
                projectId=project_id,
                changeKey=ck_early,
                verdict="stop",
                reason="Paused mid-stage",
            )
            time.sleep(0.01)
            world.tool(
                "activity__change_verdict",
                REVIEWER,
                projectId=project_id,
                changeKey=ck_early,
                verdict="pass",
                reason="Reapproved mid-stage at same head",
                expectedPlanRevision=plan_revs[ck_early],
                checklist=_ALL_PASS_CHECKLIST,
            )
            if orig_cb is not None:
                orig_cb(b_oid, a_oid, cmap)

        kwargs["before_ref_update"] = _wrapped_cb
        return real_exec(*args, **kwargs)

    # Set proof timestamp slightly AFTER initial readyAt so pre-staging passes, then post-staging reapproval invalidates it.
    initial_q = world.run("activity.changes_merge_queue", projectId=project_id, repoId=repo_id, targetBranch="main")
    early_item = next(item for item in initial_q["ready"] if item["changeKey"] == ck_early)
    messages["m_reapprove_check"]["createdAt"] = int(early_item["readyAt"]) + 1

    with monkeypatch.context() as mp_reapprove:
        mp_reapprove.setattr("lens_activity.changes_service.execute_branch_merges", _stop_and_reapprove_during_staging)
        with pytest.raises(PluginToolError, match="predates the readiness"):
            world.tool(
                "activity__change_approve_all",
                pm_agent,
                projectId=project_id,
                repoId=repo_id,
                targetBranch="main",
                expectedTargetOid=base_oid,
                changes=[{"changeKey": ck_early, "expectedHeadOid": early_oid}],
                proofMessageId="m_reapprove_check",
            )
    assert git(repo_root, "rev-parse", "refs/heads/main") == base_oid

    # Even with a walkthrough merge (no proof timestamp), same-head stop+reapproval during staging is rejected before moving Git.
    with monkeypatch.context() as mp_reapprove2:
        mp_reapprove2.setattr("lens_activity.changes_service.execute_branch_merges", _stop_and_reapprove_during_staging)
        walk_stale = world.run(
            "activity.changes_merge",
            projectId=project_id,
            repoId=repo_id,
            targetBranch="main",
            expectedTargetOid=base_oid,
            changeKeys=[ck_early],
            expectedHeadOids={ck_early: early_oid},
            checkedKeys=[ck_early],
            mode="walkthrough",
        )
    assert walk_stale["status"] == "not_ready"
    assert ck_early in walk_stale["notReadyChangeKeys"]
    assert git(repo_root, "rev-parse", "refs/heads/main") == base_oid

    # 9b. Stop written DURING the final _ready_changes_for_target scan (AFTER list_verdicts read)
    #     must be caught atomically inside create_pending_merge_batch's transaction before any Git move!
    real_ready_scan = svc._ready_changes_for_target
    in_final_scan = {"active": False, "fired": False}

    def _mark_final_revalidation(*args: Any, **kwargs: Any) -> Any:
        orig_cb = kwargs.get("before_ref_update")

        def _wrapped_cb(b_oid: str, a_oid: str, cmap: dict[str, str]) -> None:
            in_final_scan["active"] = True
            try:
                if orig_cb is not None:
                    orig_cb(b_oid, a_oid, cmap)
            finally:
                in_final_scan["active"] = False

        kwargs["before_ref_update"] = _wrapped_cb
        return real_exec(*args, **kwargs)

    def _stop_during_final_ready_scan(*args: Any, **kwargs: Any) -> list[dict[str, Any]]:
        result = real_ready_scan(*args, **kwargs)
        if in_final_scan["active"] and not in_final_scan["fired"]:
            in_final_scan["fired"] = True
            world.tool(
                "activity__change_verdict",
                REVIEWER,
                projectId=project_id,
                changeKey=ck_early,
                verdict="stop",
                reason="Stopped mid-final-scan",
            )
        return result

    with monkeypatch.context() as mp_mid_scan:
        mp_mid_scan.setattr("lens_activity.changes_service.execute_branch_merges", _mark_final_revalidation)
        mp_mid_scan.setattr(svc, "_ready_changes_for_target", _stop_during_final_ready_scan)
        mid_scan_res = world.run(
            "activity.changes_merge",
            projectId=project_id,
            repoId=repo_id,
            targetBranch="main",
            expectedTargetOid=base_oid,
            changeKeys=[ck_early],
            expectedHeadOids={ck_early: early_oid},
            checkedKeys=[ck_early],
            mode="walkthrough",
        )
    assert in_final_scan["fired"] is True
    assert mid_scan_res["status"] == "not_ready"
    assert ck_early in mid_scan_res["notReadyChangeKeys"]
    assert git(repo_root, "rev-parse", "refs/heads/main") == base_oid
    assert svc.store.list_pending_merge_batches(project_id, repo_id=repo_id) == []
    # Restore passing verdict on ck_early for concurrent CAS test below.
    world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=ck_early,
        verdict="pass",
        reason="Restored after mid-scan stop",
        expectedPlanRevision=plan_revs[ck_early],
        checklist=_ALL_PASS_CHECKLIST,
    )

    # 10. Concurrent target advance to to_oid right before CAS (both merge and undo):
    #     rollback MUST inspect actual HEAD & index and NEVER stage old files against the new HEAD.
    git(repo_root, "checkout", "-q", "main")
    orig_run_git_raw = git_merge._run_git_raw

    def _race_advance_ref_before_cas(
        exe: str, cwd: str, args: Any, *, env: dict[str, str] | None = None, **kwargs: Any
    ):
        if len(args) >= 6 and args[0] == "update-ref" and args[1] == "-m":
            ref_arg, to_arg, from_arg = args[3], args[4], args[5]
            # Simulate another actor advancing the target ref to to_arg right before our CAS.
            orig_run_git_raw(exe, cwd, ("update-ref", ref_arg, to_arg, from_arg), env=env, **kwargs)
        return orig_run_git_raw(exe, cwd, args, env=env, **kwargs)

    with monkeypatch.context() as mp_race_merge:
        mp_race_merge.setattr(git_merge, "_run_git_raw", _race_advance_ref_before_cas)
        race_merge_res = git_merge.execute_branch_merges(
            str(repo_root),
            target_branch="main",
            expected_target_oid=base_oid,
            candidates=[
                git_merge.MergeCandidate(
                    change_key=ck_early,
                    title="Early started change",
                    branch="feat/early-started",
                    expected_head_oid=early_oid,
                )
            ],
        )
    assert race_merge_res.status == "branch_moved"
    merged_to_oid = git(repo_root, "rev-parse", "refs/heads/main")
    assert merged_to_oid != base_oid
    assert git(repo_root, "status", "--porcelain") == ""
    assert (repo_root / "a.txt").read_text(encoding="utf-8") == "early-a\n"

    # Now test the exact same concurrent advance to to_oid (base_oid) right before undo CAS!
    with monkeypatch.context() as mp_race_undo:
        mp_race_undo.setattr(git_merge, "_run_git_raw", _race_advance_ref_before_cas)
        race_undo_res = git_merge.undo_branch_merge_batch(
            str(repo_root),
            target_branch="main",
            before_oid=base_oid,
            after_oid=merged_to_oid,
        )
    assert race_undo_res.status == "branch_moved"
    assert git(repo_root, "rev-parse", "refs/heads/main") == base_oid
    assert git(repo_root, "status", "--porcelain") == ""
    assert (repo_root / "a.txt").read_text(encoding="utf-8") == "base-a\n"
def test_template_code_search_document_additions_and_wrong_way_rule_holds(
    world: ChangesWorld,
    tmp_path: Path,
):
    from lens.cli import parser as build_parser
    from lens.plugin.tools import PluginToolError

    repo_root = tmp_path / "doc-additions-repo"
    repo_root.mkdir()
    git(repo_root, "init", "-q", "-b", "main")
    (repo_root / "src" / "ui").mkdir(parents=True)
    (repo_root / "src" / "ui" / "ThemePalette.tsx").write_text(
        "export function resolveThemeColor(name: string) { return name; }\n",
        encoding="utf-8",
    )
    (repo_root / "src" / "ui" / "ThemePalette.ts").write_text(
        "export const unrelatedSiblingTs = 1;\n",
        encoding="utf-8",
    )
    (repo_root / "src" / "ui" / "PaletteSchema.json").write_text(
        '{"name": "palette"}\n',
        encoding="utf-8",
    )
    (repo_root / "src" / "ui" / "PaletteSchema.js").write_text(
        "export const unrelatedSiblingJs = 1;\n",
        encoding="utf-8",
    )
    (repo_root / "src" / "ui" / "OtherWidget.tsx").write_text(
        "export const unrelated = 1;\n",
        encoding="utf-8",
    )
    (repo_root / "AGENTS.md").write_text("# Repository Guide\nUse resolveThemeColor.\n", encoding="utf-8")
    git(repo_root, "add", ".")
    git(repo_root, "commit", "-q", "-m", "Initial repo", at=1_700_000_000)

    project_id, repo_id = world.create_project_with_repo(repo_root, label="theme-app")
    ticket = world.create_ticket(
        project_id,
        title="Use resolveThemeColor helper",
        description="Update `ThemePalette.tsx` and `PaletteSchema.json` instead of hardcoding hex colors.",
    )

    # 1. Pre-build plan template searches tracked repo files for ticket terms BEFORE any branch exists,
    #    matches entire extensions (never matching ThemePalette.ts for .tsx or PaletteSchema.js for .json),
    #    and propagates matched UI paths into applicableRules and starter steps.
    tpl = world.tool(
        "activity__change_plan_template",
        MAKER,
        projectId=project_id,
        ticketRef=ticket.ref,
    )["template"]
    places_by_path = {entry["path"]: entry["reason"] for entry in tpl["suggestedPlaces"]}
    assert "src/ui/ThemePalette.tsx" in places_by_path
    assert "named in ticket (ThemePalette.tsx)" in places_by_path["src/ui/ThemePalette.tsx"]
    assert "src/ui/PaletteSchema.json" in places_by_path
    assert "named in ticket (PaletteSchema.json)" in places_by_path["src/ui/PaletteSchema.json"]
    assert "named in ticket" not in places_by_path.get("src/ui/ThemePalette.ts", "")
    assert "named in ticket" not in places_by_path.get("src/ui/PaletteSchema.js", "")
    assert "src/ui/ThemePalette.tsx" in tpl["starter"]["steps"][0]["files"]
    rule_links = {entry["link"] for entry in tpl["applicableRules"]}
    assert "AGENTS.md" in rule_links
    assert "src/ui/design/tokens" in rule_links

    # Create a change branch, explain plan, and assign a named reviewer.
    branch = "feat/theme-palette-cleanup"
    git(repo_root, "checkout", "-q", "-b", branch, "main")
    (repo_root / "src" / "ui" / "ThemePalette.tsx").write_text(
        "export function resolveThemeColor(name: string) { return name.trim(); }\n",
        encoding="utf-8",
    )
    git(repo_root, "add", "src/ui/ThemePalette.tsx")
    git(repo_root, "commit", "-q", "-m", "Clean up theme color helper", at=1_700_000_100)
    change_key = f"{repo_id}:branch:{branch}"
    world.live_agents.update({
        MAKER.agent_id: (MAKER.name, "seed-m"),
        REVIEWER.agent_id: (REVIEWER.name, "seed-r"),
    })
    world.run("activity.change_link_ticket", projectId=project_id, changeKey=change_key, ticketRef=ticket.ref)
    world.run("activity.change_assign", projectId=project_id, changeKey=change_key, role="builder", agentId=MAKER.agent_id)
    world.run("activity.change_assign", projectId=project_id, changeKey=change_key, role="reviewer", agentId=REVIEWER.agent_id)

    plan_note = world.tool(
        "activity__change_explain",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        repoId=repo_id,
        branch=branch,
        title="Trim theme color names",
        summary="Normalize theme names through resolveThemeColor.",
        before="Raw names returned.",
        now="Trimmed names returned.",
        diagram="flowchart LR\n  A[Input] --> B[resolveThemeColor]",
        existingUsed=["src/ui/ThemePalette.tsx#resolveThemeColor"],
        changesArchitecture=False,
        importance="normal",
        tags=["Theme"],
    )["note"]
    plan_rev = plan_note["planRevision"]

    # 2. Reviewer and builder can append attributed additions directly into the document;
    #    unrelated third-party agent is refused when a reviewer is named, and stale planRevision is refused.
    world.tool(
        "activity__change_document_add",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        kind="better_way",
        text="Also handle empty strings by falling back to the default token.",
        expectedPlanRevision=plan_rev,
    )
    world.tool(
        "activity__change_document_add",
        MAKER,
        projectId=project_id,
        changeKey=change_key,
        kind="reply",
        text="Agreed — added empty-string fallback to the plan.",
        expectedPlanRevision=plan_rev,
    )
    outsider = PluginToolCaller(agent_id="a_outsider", name="Outsider")
    world.live_agents[outsider.agent_id] = (outsider.name, "seed-out")
    with pytest.raises(PluginToolError, match="named to review"):
        world.tool(
            "activity__change_document_add",
            outsider,
            projectId=project_id,
            changeKey=change_key,
            kind="note",
            text="Unrelated comment",
        )
    with pytest.raises(PluginToolError, match="plan changed"):
        world.tool(
            "activity__change_document_add",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            kind="forgotten",
            text="Stale revision check",
            expectedPlanRevision=plan_rev + 99,
        )

    detail_with_adds = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    adds = detail_with_adds["documentAdditions"]
    assert len(adds) == 2
    assert adds[0]["kind"] == "better_way"
    assert adds[0]["role"] == "reviewer"
    assert adds[0]["byName"] == REVIEWER.name
    assert adds[1]["kind"] == "reply"
    assert adds[1]["role"] == "builder"
    assert adds[1]["byName"] == MAKER.name

    # Document addition cap refuses visibly at entry 51 instead of silently dropping entry 1.
    for idx in range(3, 51):
        world.tool(
            "activity__change_document_add",
            MAKER,
            projectId=project_id,
            changeKey=change_key,
            kind="note",
            text=f"Document note {idx}",
            expectedPlanRevision=plan_rev,
        )
    with pytest.raises(PluginToolError, match="maximum of 50 additions"):
        world.tool(
            "activity__change_document_add",
            MAKER,
            projectId=project_id,
            changeKey=change_key,
            kind="note",
            text="Overflow note 51",
            expectedPlanRevision=plan_rev,
        )
    detail_at_cap = world.run("activity.change_detail", projectId=project_id, repoId=repo_id, branch=branch)
    assert len(detail_at_cap["documentAdditions"]) == 50
    assert detail_at_cap["documentAdditions"][0]["text"] == "Also handle empty strings by falling back to the default token."

    # 3. Wrong-way hold (right_way=no) MUST name the broken rule in ruleRef OR suggest a guide rule in suggestedRule.
    wrong_way_checklist = [
        {"id": "right_way", "answer": "no", "detail": "src/ui/ThemePalette.tsx: hardcodes pink instead of theme utility"},
    ]
    with pytest.raises(PluginToolError, match="ruleRef"):
        world.tool(
            "activity__change_verdict",
            REVIEWER,
            projectId=project_id,
            changeKey=change_key,
            verdict="stop",
            reason="Do not bypass theme utility",
            checklist=wrong_way_checklist,
        )

    stopped_with_rule = world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        verdict="stop",
        reason="Use shared theme token utility instead of custom helper.",
        checklist=wrong_way_checklist,
        ruleRef="AGENTS.md — use resolveThemeColor",
        suggestedRule="Document empty-string fallback rule in UI style guide.",
    )["verdict"]
    assert stopped_with_rule["ruleRef"] == "AGENTS.md — use resolveThemeColor"
    assert stopped_with_rule["suggestedRule"] == "Document empty-string fallback rule in UI style guide."

    # Passing afterward archives the stop verdict with its ruleRef and suggestedRule into `earlier`.
    passed = world.tool(
        "activity__change_verdict",
        REVIEWER,
        projectId=project_id,
        changeKey=change_key,
        verdict="pass",
        expectedPlanRevision=plan_rev,
        checklist=_ALL_PASS_CHECKLIST,
    )["verdict"]
    assert passed.get("ruleRef") is None
    assert passed["earlier"][-1]["ruleRef"] == "AGENTS.md — use resolveThemeColor"
    assert passed["earlier"][-1]["suggestedRule"] == "Document empty-string fallback rule in UI style guide."

    # 4. CLI parser handles `add-note` and `verdict --rule-ref / --suggested-rule`.
    parser = build_parser()
    ns_add = parser.parse_args(
        [
            "activity",
            "change",
            "add-note",
            "--project",
            project_id,
            "--change",
            change_key,
            "--kind",
            "existing_code",
            "--text",
            "Use resolveThemeColor",
            "--plan-revision",
            str(plan_rev),
        ]
    )
    assert ns_add.kind == "existing_code"
    assert ns_add.text == "Use resolveThemeColor"
    assert ns_add.expected_plan_revision == plan_rev

    ns_stop = parser.parse_args(
        [
            "activity",
            "change",
            "verdict",
            "--project",
            project_id,
            "--change",
            change_key,
            "stop",
            "--reason",
            "Wrong way",
            "--rule-ref",
            "AGENTS.md",
            "--suggested-rule",
            "Add token rule",
        ]
    )
    assert ns_stop.rule_ref == "AGENTS.md"
    assert ns_stop.suggested_rule == "Add token rule"

def test_in_progress_change_shows_planned_reviewer_without_entering_review(
    world: ChangesWorld, tmp_path: Path
):
    from lens.domains.projects import action_items
    from lens.schemas import ActionItemUpdateArgs

    world.live_agents[REVIEWER.agent_id] = (REVIEWER.name, "seed")
    repo = init_sample_repo(tmp_path / "planned-reviewer-repo")
    project_id, repo_id = world.create_project_with_repo(repo["root"], label="demo")
    world.run("activity.change_config_set", projectId=project_id, enabledAt=1_699_000_000_000)

    ticket = world.create_ticket(project_id, title="Planned review display", status="in_progress")
    asyncio.run(
        action_items.action_item_update_impl(
            ActionItemUpdateArgs(
                id=ticket.id,
                patch={"reviewerId": REVIEWER.agent_id},
                update_author="Coordinator",
            ),
            world.app,
        )
    )
    world.link_commit_attribution(
        ticket.id,
        to_type="branch",
        to_ref=repo["wip_branch"],
        agent_id=MAKER.agent_id,
        agent_name=MAKER.name,
    )

    detail = world.run(
        "activity.change_detail",
        projectId=project_id,
        repoId=repo_id,
        branch=repo["wip_branch"],
    )
    assert detail["inProgress"] is True
    assert detail["reviewerId"] is None
    assert detail["plannedReviewerId"] == REVIEWER.agent_id
    assert detail["plannedReviewerName"] == REVIEWER.name
