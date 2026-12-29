"""Comprehensive isolated tests for automatic git work attribution, PACT reader, and 7-day backfill."""
from __future__ import annotations

import asyncio
import json
import os
import time
from pathlib import Path
from typing import Any

import pytest

from lens.context_artifact_reader import pact_projection as pp
from lens.domains.board import attribution as attr
from lens.domains.board import pact_git_reader as pgr
from lens.domains.board import store as board_store
from lens.domains.board.service import BoardService, _AnyArgs
from lens.stores import scaffold_cache as sc


@pytest.fixture
def isolated_board_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    return db_path


class _FakePactHandle:
    """In-memory stand-in for a read-only pactree handle in isolated unit tests."""

    def __init__(self, traces: list[dict[str, Any]], *, fail_on_traces: Exception | None = None) -> None:
        self._traces = traces
        self._fail = fail_on_traces
        self.closed = False

    def info(self) -> dict[str, Any]:
        return {"capabilities": ["traces", "component", "content_payload"]}

    def traces(self) -> list[dict[str, Any]]:
        if self._fail is not None:
            raise self._fail
        return list(self._traces)

    def close(self) -> None:
        self.closed = True


def _make_hook_trace(
    *,
    rev: int,
    tool_id: str,
    tool: str | None,
    status: str,
    raw_input: Any = None,
    raw_output: Any = None,
    raw_content: Any = None,
    agent_id: str = "a_s_engineer_001",
    session_id: str = "s_engineer_001",
    harness: str | None = "agy",
    model: str | None = "gemini-2.5-pro",
    ts_ms: int | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {"id": tool_id, "status": status}
    if tool is not None:
        data["tool"] = tool
    if raw_input is not None:
        data["input"] = raw_input
    if raw_output is not None:
        data["output"] = raw_output
    if raw_content is not None:
        data["content"] = raw_content
    if ts_ms is not None:
        data["timestampMs"] = ts_ms
    binding: dict[str, Any] = {"agentId": agent_id, "sessionId": session_id}
    if harness:
        binding["harness"] = harness
    if model:
        binding["model"] = model
    return {
        "commit": {"commit_id": f"commit_main_{rev}", "pact_ref": {"revision": rev}},
        "aux": {
            "events": [],
            "pact.extensions": [
                {
                    "schema": "nexus.recording.hook.v1",
                    "kind": "nexus.recording.hook.v1",
                    "record_id": f"hook_{rev}_{tool_id}_{status}",
                    "payload": {
                        "binding": binding,
                        "event": {
                            "protocol": "nexus.agent-hook/v1",
                            "binding": binding,
                            "document": {"kind": "tool_call", "data": data},
                        },
                    },
                }
            ],
        },
    }


def test_parse_chained_git_commands_push_heredoc_and_worktree_remove() -> None:
    cmd = (
        "cd /work/repo && "
        "git worktree add ../lens-t41-engineer -b feat/t41-auto-git-engineer main && "
        "cd /work/lens-t41-engineer && "
        "GIT_AUTHOR_NAME=engineer git commit -m \"$(cat <<'EOF'\n"
        "feat(board): automatic git attribution\n\n"
        "Details here.\n"
        "EOF\n"
        ")\" && "
        "git push -u origin feat/t41-auto-git-engineer"
    )
    stdout = (
        "[feat/t41-auto-git-engineer a1b2c3d4e] feat(board): automatic git attribution\n"
        " 3 files changed, 42 insertions(+)\n"
        "To github.com:example/repo.git\n"
        "   1111111..a1b2c3d4e  feat/t41-auto-git-engineer -> feat/t41-auto-git-engineer\n"
    )
    parsed = attr.parse_git_commands(cmd, stdout=stdout, cwd="/work")
    assert [p["kind"] for p in parsed] == ["git.worktree", "git.commit", "git.push"]
    assert parsed[0]["worktree"] == "/work/lens-t41-engineer"
    assert parsed[0]["branch"] == "feat/t41-auto-git-engineer"
    assert parsed[1]["commitSha"] == "a1b2c3d4e"
    assert parsed[1]["branch"] == "feat/t41-auto-git-engineer"
    assert parsed[1]["worktree"] == "/work/lens-t41-engineer"
    assert parsed[2]["remote"] == "origin"
    assert parsed[2]["branch"] == "feat/t41-auto-git-engineer"
    assert parsed[2]["commitSha"] == "a1b2c3d4e"

    # Dry-run push is ignored; git -C tracks effective cwd; worktree remove parses cleanly
    assert attr.parse_git_commands("git push --dry-run origin main") == []
    rem = attr.parse_git_commands("git -C /work/repo worktree remove ../lens-t41-engineer")
    assert rem == [{"kind": "git.worktree_remove", "worktree": "/work/lens-t41-engineer"}]


def test_provenance_worktree_remove_branch_continuity_and_auto_promotion(
    isolated_board_db: Path,
) -> None:
    t1 = board_store.create_item(title="Auto git attribution", owner="a_s_engineer_001", actor="triager")
    t2 = board_store.create_item(title="Unrelated follow-up", owner="a_s_engineer_001", actor="triager")
    num1 = t1["ref"].split("-")[1]

    # 1. Unattributed commit on a non-ticket branch while agent has NO active ticket
    u_res = attr.ingest_event(
        {
            "idempotencyKey": "pact:rec1:c0",
            "timestampMs": 1_000_000,
            "source": "pact.recording",
            "agentId": "a_s_engineer_001",
            "agentName": "engineer",
            "harness": "agy",
            "model": "gemini-2.5-pro",
            "sessionId": "s_engineer_001",
            "cwd": "/work/unprefixed-wt",
            "kind": "cmd.exec",
            "exitCode": 0,
            "payload": {
                "command": "git commit -m 'wip: initial draft'",
                "stdout": "[wip-scratch 1111111] wip: initial draft",
            },
        }
    )
    assert u_res["attributed"] is False
    assert len(attr.list_unattributed(include_within_grace=True)) == 1

    # PM links that unattributed entry to t1 -> subsequent commits on wip-scratch follow via branch_continuity
    unattr_id = attr.list_unattributed(include_within_grace=True)[0]["id"]
    resolved = attr.resolve_unattributed(entry_id=unattr_id, action="link", item_id=t1["id"], actor="triager")
    assert resolved["resolved"] is True
    # Also attach the branch link so continuity knows wip-scratch belongs to t1
    board_store.add_link(
        from_id=t1["id"],
        kind="implemented_in",
        to_type="branch",
        to_ref="wip-scratch",
        origin="manual",
        actor="triager",
    )

    # Start t2 for the same agent; a commit on wip-scratch STILL attributes to t1 via branch_continuity!
    board_store.start_item(item_id=t2["id"], agent_id="a_s_engineer_001", actor="triager", actor_role="pm")
    cont_res = attr.ingest_event(
        {
            "idempotencyKey": "pact:rec1:c1",
            "timestampMs": 1_010_000,
            "source": "pact.recording",
            "agentId": "a_s_engineer_001",
            "agentName": "engineer",
            "harness": "claude",
            "model": "claude-sonnet-4-6",
            "sessionId": "s_engineer_002",
            "kind": "cmd.exec",
            "exitCode": 0,
            "payload": {
                "command": "git commit -m 'polish wip' && git push origin wip-scratch",
                "stdout": "[wip-scratch 2222222] polish wip\n   1111111..2222222  wip-scratch -> wip-scratch\n",
            },
        }
    )
    assert cont_res["attributed"] is True
    assert cont_res["rule"] == "branch_continuity"
    assert cont_res["targets"][0]["itemId"] == t1["id"]
    t1_links = board_store.list_links(t1["id"])
    pin_link = next(l for l in t1_links if l["toType"] == "pin" and l["toRef"] == "2222222")
    assert pin_link["metadata"]["agentId"] == "a_s_engineer_001"
    assert pin_link["metadata"]["agentName"] == "engineer"
    assert pin_link["metadata"]["harness"] == "claude"
    assert pin_link["metadata"]["model"] == "claude-sonnet-4-6"
    assert pin_link["metadata"]["sessionId"] == "s_engineer_002"
    push_link = next(l for l in t1_links if l["toType"] == "push" and l["toRef"] == "origin/wip-scratch")
    assert push_link["toVersion"] == "2222222"

    # Activity preserves provenance metadata too
    act = attr.list_activity(t1["id"])
    assert any(ev.get("metadata", {}).get("harness") == "claude" for ev in act["events"])

    # Worktree add then worktree remove prunes only the worktree link (retains branch/pin/push)
    wt_path = f"/work/lens-t{num1}-engineer"
    br_name = f"feat/t{num1}-auto-git-engineer"
    wt_add = attr.ingest_event(
        {
            "idempotencyKey": "pact:rec1:wt-add",
            "timestampMs": 1_020_000,
            "source": "pact.recording",
            "agentId": "a_s_engineer_001",
            "agentName": "engineer",
            "kind": "cmd.exec",
            "exitCode": 0,
            "payload": {"command": f"git worktree add {wt_path} -b {br_name} main"},
        }
    )
    assert wt_add["attributed"] is True
    assert wt_add["reminders"] == []  # conforming name -> zero R1 notices
    assert any(l["toType"] == "worktree" and l["toRef"] == wt_path for l in board_store.list_links(t1["id"]))

    wt_rem = attr.ingest_event(
        {
            "idempotencyKey": "pact:rec1:wt-rem",
            "timestampMs": 1_030_000,
            "source": "pact.recording",
            "agentId": "a_s_engineer_001",
            "kind": "cmd.exec",
            "exitCode": 0,
            "payload": {"command": f"git worktree remove {wt_path}"},
        }
    )
    assert wt_rem["attributed"] is True
    assert wt_rem.get("prunedWorktrees") == 1
    remaining_links = board_store.list_links(t1["id"])
    assert not any(l["toType"] == "worktree" and l["toRef"] == wt_path for l in remaining_links)
    assert any(l["toType"] == "branch" and l["toRef"] == br_name for l in remaining_links)
    assert any(l["toType"] == "pin" and l["toRef"] == "2222222" for l in remaining_links)


def test_non_blocking_notice_and_simple_commit_reattribution(
    isolated_board_db: Path,
) -> None:
    t_main = board_store.create_item(title="Main ticket", owner="engineer", actor="triager")
    t_found = board_store.create_item(title="Related found bug", owner="engineer", actor="triager")
    board_store.start_item(item_id=t_main["id"], agent_id="engineer", actor="triager", actor_role="pm")
    num_main = t_main["ref"].split("-")[1]

    # 1. Non-conforming branch creation emits non-blocking R1 notice with suggested name + inbox entry
    r_bad = attr.ingest_event(
        {
            "idempotencyKey": "pact:rec2:bad-br",
            "timestampMs": 2_000_000,
            "source": "pact.recording",
            "agentId": "engineer",
            "agentName": "engineer",
            "sessionId": "s_engineer_r1",
            "kind": "cmd.exec",
            "exitCode": 0,
            "payload": {"command": "git checkout -b quick-hotfix"},
        }
    )
    assert r_bad["attributed"] is True
    assert len(r_bad["reminders"]) == 1
    assert r_bad["reminders"][0]["trigger"] == "R1"
    assert r_bad["reminders"][0]["suggested"] == f"feat/t{num_main}-quick-hotfix"
    assert "<type>/t<id>-<slug>" in r_bad["reminders"][0]["text"]
    assert "<agent>" not in r_bad["reminders"][0]["text"]
    from lens.domains.board import inbox as board_inbox

    msgs = board_inbox.list_inbox("engineer", unread_only=True)
    assert any(m["topic"] == "branch_naming" and f"feat/t{num_main}-quick-hotfix" in m["body"] for m in msgs)

    # 1b. Both <type>/t<id>-<slug> and <type>/t<id>-<slug>-<agent> are valid without firing R1.
    for valid_branch in (f"fix/t{num_main}-quick-hotfix", f"fix/t{num_main}-quick-hotfix-engineer"):
        r_ok = attr.ingest_event(
            {
                "idempotencyKey": f"pact:rec2:ok:{valid_branch}",
                "timestampMs": 2_001_000,
                "source": "pact.recording",
                "agentId": "engineer",
                "agentName": "engineer",
                "sessionId": "s_engineer_r1_ok",
                "kind": "cmd.exec",
                "exitCode": 0,
                "payload": {"command": f"git checkout -b {valid_branch}"},
            }
        )
        assert r_ok["reminders"] == []

    # 1c. Documentation placeholders like '<type>/t<number>-<slug>' never trigger a naming tip.
    r_placeholder = attr.ingest_event(
        {
            "idempotencyKey": "pact:rec2:placeholder",
            "timestampMs": 2_002_000,
            "source": "pact.recording",
            "agentId": "engineer",
            "agentName": "engineer",
            "sessionId": "s_engineer_r1_placeholder",
            "kind": "cmd.exec",
            "exitCode": 0,
            "payload": {"command": "git checkout -b <type>/t<number>-<slug>"},
        }
    )
    assert r_placeholder["reminders"] == []
    assert attr.parse_git_command("git checkout -b <type>/t<number>-<slug>") is None
    assert attr.evaluate_branch_naming_conn(
        attr._connect_ui_cache_db(),
        branch="<type>/t<number>-<slug>",
        session_id="s_direct_placeholder",
        ticket_id=t_main["id"],
        ticket_ref=t_main["ref"],
        agent_id="engineer",
        now_ms=2_003_000,
    ) is None

    # 1d. When a non-conforming branch event omits agentId/agentName, fall back to the worktree agent or ticket owner.
    wt_owner_path = "/tmp/worktree-unnamed-branch"
    board_store.add_link(
        from_id=t_main["id"],
        kind="implemented_in",
        to_type="worktree",
        to_ref=wt_owner_path,
        metadata={"agentId": "worktree_builder", "agentName": "worktree_builder"},
        actor="worktree_builder",
    )
    r_wt_fallback = attr.ingest_event(
        {
            "idempotencyKey": "pact:rec2:wt-fallback",
            "timestampMs": 2_004_000,
            "source": "pact.recording",
            "sessionId": "s_wt_fallback",
            "kind": "git.branch",
            "exitCode": 0,
            "cwd": wt_owner_path,
            "payload": {"branch": "scratch-untagged", "worktree": wt_owner_path},
        }
    )
    assert len(r_wt_fallback["reminders"]) == 1
    assert any(
        m["topic"] == "branch_naming" and "scratch-untagged" in m["body"]
        for m in board_inbox.list_inbox("worktree_builder", unread_only=True)
    )

    # 2. Commit made inside t_main's worktree defaults to t_main, then is re-attributed to t_found
    commit_env = {
        "idempotencyKey": "pact:rec2:commit-related",
        "timestampMs": 2_010_000,
        "source": "pact.recording",
        "agentId": "a_s_engineer_001",
        "agentName": "engineer",
        "harness": "codex",
        "model": "o3",
        "sessionId": "s_engineer_codex",
        "kind": "cmd.exec",
        "exitCode": 0,
        "payload": {
            "command": "git commit -m 'fix: related edge case'",
            "stdout": f"[feat/t{num_main}-main-engineer deadbeef9] fix: related edge case",
        },
    }
    res_c = attr.ingest_event(commit_env)
    assert res_c["targets"][0]["itemId"] == t_main["id"]
    assert any(l["toRef"] == "deadbeef9" for l in board_store.list_links(t_main["id"]))

    # Move commit deadbeef9 -> t_found via BoardService.link_reattribute
    svc = BoardService()
    moved = asyncio.run(
        svc.link_reattribute(_AnyArgs(commitSha="deadbeef9", toItemRef=t_found["ref"]), None)
    )
    assert moved["ok"] is True
    assert moved["moved"] is True
    assert moved["fromItemId"] == t_main["id"]
    assert moved["toItemId"] == t_found["id"]
    assert moved["metadata"]["harness"] == "codex"
    assert moved["metadata"]["model"] == "o3"
    assert not any(l["toRef"] == "deadbeef9" for l in board_store.list_links(t_main["id"]))
    assert any(l["toRef"] == "deadbeef9" and l["origin"] == "manual" for l in board_store.list_links(t_found["id"]))

    # Re-ingesting the exact same PACT event must NEVER bounce deadbeef9 back to t_main (tombstoned!)
    re_env = dict(commit_env, idempotencyKey="pact:rec2:commit-related-replay")
    attr.ingest_event(re_env)
    assert not any(l["toRef"] == "deadbeef9" for l in board_store.list_links(t_main["id"]))
    assert any(l["toRef"] == "deadbeef9" for l in board_store.list_links(t_found["id"]))


def test_pact_incremental_reader_cursors_cpu_caps_and_backfill_7d(
    isolated_board_db: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    t1 = board_store.create_item(title="PACT live capture", owner="a_s_engineer_001", actor="triager")
    t_old = board_store.create_item(title="Old historical ticket", owner="a_s_engineer_001", actor="triager")
    num1 = t1["ref"].split("-")[1]
    num_old = t_old["ref"].split("-")[1]

    now_ms = int(time.time() * 1000)
    two_days_ago_ms = now_ms - 2 * 86400 * 1000
    twelve_days_ago_ms = now_ms - 12 * 86400 * 1000

    hooks_root = tmp_path / "hooks"
    rec_recent = hooks_root / "nexus_agent_recent"
    (rec_recent / "pact").mkdir(parents=True)
    recent_pact = rec_recent / "pact" / "agent.pact"
    recent_pact.write_bytes(b"PACT-RECENT-V5")
    (rec_recent / "manifest.json").write_text(
        json.dumps(
            {
                "version": 5,
                "recording_id": "nexus_agent_recent",
                "agent_id": "a_s_engineer_001",
                "agent_name": "engineer",
                "harness": "agy",
                "model": "gemini-2.5-pro",
            }
        ),
        encoding="utf-8",
    )

    rec_old = hooks_root / "nexus_agent_old"
    (rec_old / "pact").mkdir(parents=True)
    old_pact = rec_old / "pact" / "agent.pact"
    old_pact.write_bytes(b"PACT-OLD-V5")
    os.utime(old_pact, (twelve_days_ago_ms / 1000.0, twelve_days_ago_ms / 1000.0))
    (rec_old / "manifest.json").write_text(
        json.dumps({"version": 5, "recording_id": "nexus_agent_old", "agent_id": "a_s_engineer_001"}),
        encoding="utf-8",
    )

    # Symlink .pact must be skipped safely
    sym_dir = hooks_root / "nexus_agent_sym"
    (sym_dir / "pact").mkdir(parents=True)
    (sym_dir / "pact" / "agent.pact").symlink_to(recent_pact)

    # Traces: split in_progress (input only) + completed (output only), failed git cmd, secret leak, unmatched cmd
    recent_traces = [
        _make_hook_trace(
            rev=1,
            tool_id="call_wt",
            tool="run_command",
            status="in_progress",
            raw_input={"CommandLine": f"git worktree add /wt/t{num1} -b feat/t{num1}-pact-engineer main"},
            ts_ms=two_days_ago_ms,
        ),
        _make_hook_trace(
            rev=2,
            tool_id="call_wt",
            tool=None,
            status="completed",
            raw_output={"exit_code": 0, "output": "Preparing worktree"},
            ts_ms=two_days_ago_ms + 500,
        ),
        _make_hook_trace(
            rev=3,
            tool_id="call_commit_ok",
            tool="shell",
            status="completed",
            raw_input={"CommandLine": "git commit -m 'feat: pact reader' --token sk-secret123456789"},
            raw_output={"exit_code": 0, "output": f"[feat/t{num1}-pact-engineer abcdef123] feat: pact reader"},
            ts_ms=two_days_ago_ms + 1000,
        ),
        _make_hook_trace(
            rev=4,
            tool_id="call_commit_fail",
            tool="shell",
            status="failed",
            raw_input={"CommandLine": "git commit -m 'broken'"},
            raw_output={"exit_code": 1, "output": "nothing to commit"},
            ts_ms=two_days_ago_ms + 2000,
        ),
        _make_hook_trace(
            rev=5,
            tool_id="call_unmatched",
            tool="Bash",
            status="completed",
            raw_input={"command": "git branch orphan-history-branch"},
            raw_output="Command exited with code 0.",
            ts_ms=two_days_ago_ms + 3000,
        ),
    ]
    old_traces = [
        _make_hook_trace(
            rev=1,
            tool_id="call_old",
            tool="Bash",
            status="completed",
            raw_input={"command": f"git checkout -b fix/t{num_old}-old-engineer"},
            raw_output={"exit_code": 0, "output": ""},
            ts_ms=twelve_days_ago_ms,
        )
    ]

    open_counts: dict[str, int] = {}

    def _fake_open_handle(path: Path | str, *, require: str | None = None, branch_id: str | None = None):
        p = Path(path)
        open_counts[str(p)] = open_counts.get(str(p), 0) + 1
        if p == recent_pact:
            return _FakePactHandle(recent_traces)
        if p == old_pact:
            return _FakePactHandle(old_traces)
        return None

    monkeypatch.setattr(pp, "_open_read_handle", _fake_open_handle)

    # 1. Dry-run 7-day backfill: sees recent matched ticket only, writes ZERO rows to DB
    dry = pgr.backfill_git_work_from_pact(since="7d", roots=[hooks_root], dry_run=True, now_ms=now_ms)
    assert dry["dryRun"] is True
    assert dry["filesDiscovered"] == 1  # old_pact skipped by 7d mtime cutoff, symlink skipped
    assert dry["tickets"] == [t1["ref"]]
    assert dry["skippedUnmatched"] >= 1
    assert board_store.list_links(t1["id"]) == []
    assert attr.list_unattributed(include_within_grace=True) == []

    # 2. Live 7-day backfill via BoardService: populates t1, skips old_pact & unmatched noise, redacts secret
    svc = BoardService()
    run1 = asyncio.run(
        svc.backfill_git_work(_AnyArgs(since="7d", recordingsDirs=[str(hooks_root)], dryRun=False), None)
    )
    assert run1["ok"] is True
    assert run1["tickets"] == [t1["ref"]]
    assert board_store.list_links(t_old["id"]) == []
    assert attr.list_unattributed(include_within_grace=True) == []  # matched tickets only!
    t1_links = board_store.list_links(t1["id"])
    assert any(l["toType"] == "worktree" and l["toRef"] == f"/wt/t{num1}" for l in t1_links)
    assert any(l["toType"] == "branch" and l["toRef"] == f"feat/t{num1}-pact-engineer" for l in t1_links)
    assert any(l["toType"] == "pin" and l["toRef"] == "abcdef123" for l in t1_links)
    # Secret must NEVER leak anywhere in activity or links
    for ev in attr.list_activity(t1["id"])["events"]:
        assert "sk-secret123456789" not in json.dumps(ev)
    for lnk in t1_links:
        assert "sk-secret123456789" not in json.dumps(lnk)

    # 3. Re-running backfill is 100% idempotent (zero duplicate links!)
    run2 = pgr.backfill_git_work_from_pact(since="7d", roots=[hooks_root], dry_run=False, now_ms=now_ms)
    assert len(board_store.list_links(t1["id"])) == len(t1_links)
    assert run2["matchedEvents"] == run1["matchedEvents"]

    # 4. Incremental live scan with CPU cap (max_traces_per_file=2) chunks across ticks & then fast-skips
    open_counts.clear()
    inc1 = pgr.scan_pact_git_incremental(
        roots=[hooks_root],
        max_files=1,
        max_traces_per_file=3,
        now_ms=now_ms,
    )
    assert inc1["filesOpened"] == 1
    # Finish remaining traces on next tick
    inc2 = pgr.scan_pact_git_incremental(
        roots=[hooks_root],
        max_files=10,
        max_traces_per_file=50,
        now_ms=now_ms + 5000,
    )
    assert inc2["filesOpened"] >= 1
    # Next tick with unchanged files opens ZERO pact files (stat watermark fast-skip!)
    open_counts.clear()
    inc3 = pgr.scan_pact_git_incremental(roots=[hooks_root], now_ms=now_ms + 10000)
    assert inc3["filesOpened"] == 0
    assert open_counts == {}


def test_pact_incremental_cross_chunk_pairing_and_envelope_cap_progress(
    isolated_board_db: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    t1 = board_store.create_item(title="Cross chunk pairing", owner="a_s_engineer_001", actor="triager")
    num1 = t1["ref"].split("-")[1]
    now_ms = int(time.time() * 1000)

    hooks_root = tmp_path / "hooks"
    rec = hooks_root / "nexus_agent_chunk"
    (rec / "pact").mkdir(parents=True)
    pact_file = rec / "pact" / "agent.pact"
    pact_file.write_bytes(b"PACT-CHUNK-V5")
    (rec / "manifest.json").write_text(
        json.dumps({"version": 5, "recording_id": "nexus_agent_chunk", "agent_id": "a_s_engineer_001"}),
        encoding="utf-8",
    )

    # Trace 0: in_progress (has input); Trace 1: completed (output only) -> split across max_traces_per_file=1!
    # Trace 2 & 3: two completed commits -> split across max_envelopes=1!
    traces = [
        _make_hook_trace(
            rev=1,
            tool_id="call_split",
            tool="shell",
            status="in_progress",
            raw_input={"CommandLine": f"git checkout -b feat/t{num1}-chunk-engineer"},
            ts_ms=now_ms - 5000,
        ),
        _make_hook_trace(
            rev=2,
            tool_id="call_split",
            tool=None,
            status="completed",
            raw_output={"exit_code": 0, "output": "Switched to a new branch"},
            ts_ms=now_ms - 4000,
        ),
        _make_hook_trace(
            rev=3,
            tool_id="call_c1",
            tool="shell",
            status="completed",
            raw_input={"CommandLine": "git commit -m 'first'"},
            raw_output={"exit_code": 0, "output": f"[feat/t{num1}-chunk-engineer 1111aaa] first"},
            ts_ms=now_ms - 3000,
        ),
        _make_hook_trace(
            rev=4,
            tool_id="call_c2",
            tool="shell",
            status="completed",
            raw_input={"CommandLine": "git commit -m 'second'"},
            raw_output={"exit_code": 0, "output": f"[feat/t{num1}-chunk-engineer 2222bbb] second"},
            ts_ms=now_ms - 2000,
        ),
    ]

    monkeypatch.setattr(pp, "_open_read_handle", lambda path, **kw: _FakePactHandle(traces))

    # Tick 1: reads trace 0 (in_progress only)
    first_scan = pgr.scan_pact_git_incremental(roots=[hooks_root], max_traces_per_file=1, now_ms=now_ms)
    assert first_scan["envelopesIngested"] == 0
    # Tick 2: reads trace 1 (completed) -> lookback pairs with trace 0's input!
    second_scan = pgr.scan_pact_git_incremental(roots=[hooks_root], max_traces_per_file=1, now_ms=now_ms + 100)
    assert second_scan["attributed"] == 1
    assert any(l["toType"] == "branch" and l["toRef"] == f"feat/t{num1}-chunk-engineer" for l in board_store.list_links(t1["id"]))
    # Tick 3: reads traces 2..3 with max_envelopes=1 -> ingests trace 2 and advances cursor past trace 2
    third_scan = pgr.scan_pact_git_incremental(roots=[hooks_root], max_traces_per_file=10, max_envelopes=1, now_ms=now_ms + 200)
    assert third_scan["envelopesIngested"] == 1
    assert third_scan["budgetExceeded"] is True
    assert any(l["toRef"] == "1111aaa" for l in board_store.list_links(t1["id"]))
    # Tick 4: resumes at trace 3 -> ingests trace 3 and reaches EOF!
    fourth_scan = pgr.scan_pact_git_incremental(roots=[hooks_root], max_traces_per_file=10, max_envelopes=1, now_ms=now_ms + 300)
    assert fourth_scan["envelopesIngested"] == 1
    assert any(l["toRef"] == "2222bbb" for l in board_store.list_links(t1["id"]))


def test_real_pactree_extension_writer_paging_chunked_and_empty_output_in_progress(
    isolated_board_db: Path,
    tmp_path: Path,
) -> None:
    """Real end-to-end test against pactree_engine.ExtensionWriter + pactree.open_handle (no fake handle)."""
    import hashlib
    from pactree import pactree_engine as pe

    t1 = board_store.create_item(title="Real pactree E2E", owner="a_s_engineer_real", actor="triager")
    num1 = t1["ref"].split("-")[1]
    now_ms = int(time.time() * 1000)

    hooks_root = tmp_path / "real_hooks"
    rec_dir = hooks_root / "nexus_agent_real_e2e"
    (rec_dir / "pact").mkdir(parents=True)
    pact_path = rec_dir / "pact" / "agent.pact"
    (rec_dir / "manifest.json").write_text(
        json.dumps(
            {
                "version": 5,
                "recording_id": "nexus_agent_real_e2e",
                "agent_id": "a_s_engineer_real",
                "agent_name": "engineer",
                "harness": "codex",
                "model": "o3",
            }
        ),
        encoding="utf-8",
    )

    pe.ContextTree().save_file(str(pact_path))
    binding = {"agentId": "a_s_engineer_real", "sessionId": "s_real_e2e", "harness": "codex", "model": "o3"}

    # (a) Split in_progress WITH output="" (must NOT emit prematurely!) -> completed with commit SHA
    rec_in_progress_ok = {
        "schema": "nexus.recording.hook.v1",
        "kind": "nexus.recording.hook.v1",
        "record_id": "hook_01_ip_ok",
        "payload": {
            "version": 1,
            "binding": binding,
            "event": {
                "protocol": "nexus.agent-hook/v1",
                "binding": binding,
                "document": {
                    "kind": "tool_call",
                    "data": {
                        "id": "call_split_ok",
                        "tool": "shell",
                        "status": "in_progress",
                        "input": {"CommandLine": f"git checkout -b feat/t{num1}-real-e2e-engineer && git commit -m 'feat: real pact'"},
                        "output": "",
                        "timestampMs": now_ms - 6000,
                    },
                },
            },
        },
    }
    rec_completed_ok = {
        "schema": "nexus.recording.hook.v1",
        "kind": "nexus.recording.hook.v1",
        "record_id": "hook_02_done_ok",
        "payload": {
            "version": 1,
            "binding": binding,
            "event": {
                "protocol": "nexus.agent-hook/v1",
                "binding": binding,
                "document": {
                    "kind": "tool_call",
                    "data": {
                        "id": "call_split_ok",
                        "status": "completed",
                        "output": {
                            "exit_code": 0,
                            "output": f"Switched to a new branch 'feat/t{num1}-real-e2e-engineer'\n[feat/t{num1}-real-e2e-engineer 7777abc12] feat: real pact",
                        },
                        "timestampMs": now_ms - 5000,
                    },
                },
            },
        },
    }

    # (b) Split in_progress WITH output="" -> failed (must NOT create any link!)
    rec_in_progress_fail = {
        "schema": "nexus.recording.hook.v1",
        "kind": "nexus.recording.hook.v1",
        "record_id": "hook_03_ip_fail",
        "payload": {
            "version": 1,
            "binding": binding,
            "event": {
                "protocol": "nexus.agent-hook/v1",
                "binding": binding,
                "document": {
                    "kind": "tool_call",
                    "data": {
                        "id": "call_split_fail",
                        "tool": "shell",
                        "status": "in_progress",
                        "input": {"CommandLine": f"git checkout -b fix/t{num1}-should-not-link-engineer"},
                        "output": "",
                        "timestampMs": now_ms - 4500,
                    },
                },
            },
        },
    }
    rec_failed = {
        "schema": "nexus.recording.hook.v1",
        "kind": "nexus.recording.hook.v1",
        "record_id": "hook_04_failed",
        "payload": {
            "version": 1,
            "binding": binding,
            "event": {
                "protocol": "nexus.agent-hook/v1",
                "binding": binding,
                "document": {
                    "kind": "tool_call",
                    "data": {
                        "id": "call_split_fail",
                        "status": "failed",
                        "output": {"exit_code": 128, "output": "fatal: a branch named already exists"},
                        "timestampMs": now_ms - 4000,
                    },
                },
            },
        },
    }

    # (c) Chunked nexus.recording.hook.chunk.v1 record (multiline heredoc commit + push across 3 chunks)
    chunked_event = {
        "protocol": "nexus.agent-hook/v1",
        "binding": binding,
        "document": {
            "kind": "tool_call",
            "data": {
                "id": "call_chunked_push",
                "tool": "Bash",
                "status": "completed",
                "input": {
                    "command": (
                        "git commit -m \"$(cat <<'EOF'\n"
                        "feat: large chunked commit\n\n"
                        + ("padding-line\n" * 40)
                        + "EOF\n)\" && git push origin feat/t"
                        + num1
                        + "-real-e2e-engineer"
                    ),
                },
                "output": (
                    f"[feat/t{num1}-real-e2e-engineer 8888def34] feat: large chunked commit\n"
                    f"   7777abc12..8888def34  feat/t{num1}-real-e2e-engineer -> feat/t{num1}-real-e2e-engineer\n"
                ),
                "timestampMs": now_ms - 3000,
            },
        },
    }
    raw_chunked = json.dumps(chunked_event).encode("utf-8")
    chunked_sha = hashlib.sha256(raw_chunked).hexdigest()
    step = max(1, len(raw_chunked) // 3)
    chunk_slices = [raw_chunked[:step], raw_chunked[step : 2 * step], raw_chunked[2 * step :]]
    chunk_records = [
        {
            "schema": "nexus.recording.hook.chunk.v1",
            "kind": "nexus.recording.hook.chunk.v1",
            "record_id": f"chk_real_{idx}",
            "payload": {"index": idx, "data": part.decode("utf-8")},
        }
        for idx, part in enumerate(chunk_slices)
    ]
    rec_chunked_manifest = {
        "schema": "nexus.recording.hook.v1",
        "kind": "nexus.recording.hook.v1",
        "record_id": "hook_05_chunked",
        "payload": {
            "version": 1,
            "binding": binding,
            "generation": 1,
            "encoding": "json-text",
            "byteLength": len(raw_chunked),
            "sha256": chunked_sha,
            "chunkIds": [f"chk_real_{idx}" for idx in range(len(chunk_slices))],
        },
    }

    # (d) Corrupted chunked manifest (bad sha256) must be ignored cleanly without crashing
    rec_corrupt_manifest = {
        "schema": "nexus.recording.hook.v1",
        "kind": "nexus.recording.hook.v1",
        "record_id": "hook_06_corrupt",
        "payload": {
            "version": 1,
            "binding": binding,
            "generation": 1,
            "encoding": "json-text",
            "byteLength": len(raw_chunked),
            "sha256": "0" * 64,
            "chunkIds": [f"chk_real_{idx}" for idx in range(len(chunk_slices))],
        },
    }

    writer = pe.ExtensionWriter.open(str(pact_path))
    writer.append(
        [
            rec_in_progress_ok,
            rec_completed_ok,
            rec_in_progress_fail,
            rec_failed,
            *chunk_records,
            rec_chunked_manifest,
            rec_corrupt_manifest,
        ]
    )
    del writer

    # 1. Incremental O(batch) paging with max_traces_per_file=1 so in_progress & completed cross page boundaries!
    # Page 1: hook_01_ip_ok (in_progress with output="") -> MUST NOT emit!
    p1 = pgr.scan_pact_git_incremental(roots=[hooks_root], max_traces_per_file=1, now_ms=now_ms)
    assert p1["filesOpened"] == 1
    assert p1["envelopesIngested"] == 0
    assert board_store.list_links(t1["id"]) == []

    # Page 2: hook_02_done_ok (completed) -> pairs with persisted pending_inputs from Page 1!
    p2 = pgr.scan_pact_git_incremental(roots=[hooks_root], max_traces_per_file=1, now_ms=now_ms + 100)
    assert p2["envelopesIngested"] == 1
    assert p2["attributed"] == 1
    links_after_p2 = board_store.list_links(t1["id"])
    assert any(l["toType"] == "branch" and l["toRef"] == f"feat/t{num1}-real-e2e-engineer" for l in links_after_p2)
    assert any(l["toType"] == "pin" and l["toRef"] == "7777abc12" for l in links_after_p2)

    # Drain remaining pages (hook_03..hook_06) in batches of 2
    for step_i in range(4):
        pgr.scan_pact_git_incremental(roots=[hooks_root], max_traces_per_file=2, now_ms=now_ms + 200 + step_i * 100)

    links_all = board_store.list_links(t1["id"])
    # Failed split command MUST NOT have created a branch link
    assert not any("should-not-link" in l["toRef"] for l in links_all)
    # Chunked heredoc commit + push MUST both be linked with full provenance!
    chunk_pin = next(l for l in links_all if l["toType"] == "pin" and l["toRef"] == "8888def34")
    assert chunk_pin["metadata"]["harness"] == "codex"
    assert chunk_pin["metadata"]["model"] == "o3"
    assert any(
        l["toType"] == "push" and l["toRef"] == f"origin/feat/t{num1}-real-e2e-engineer" and l["toVersion"] == "8888def34"
        for l in links_all
    )

    # Next tick with unchanged file opens ZERO files (stat watermark)
    idle = pgr.scan_pact_git_incremental(roots=[hooks_root], now_ms=now_ms + 1000)
    assert idle["filesOpened"] == 0

    # 2. Append one new commit to the real .pact file -> incremental scan reads ONLY the new extension record!
    writer2 = pe.ExtensionWriter.open(str(pact_path))
    writer2.append(
        [
            {
                "schema": "nexus.recording.hook.v1",
                "kind": "nexus.recording.hook.v1",
                "record_id": "hook_07_appended",
                "payload": {
                    "version": 1,
                    "binding": binding,
                    "event": {
                        "protocol": "nexus.agent-hook/v1",
                        "binding": binding,
                        "document": {
                            "kind": "tool_call",
                            "data": {
                                "id": "call_appended_commit",
                                "tool": "shell",
                                "status": "completed",
                                "input": {"CommandLine": "git commit -m 'fix: follow-up'"},
                                "output": {"exit_code": 0, "output": f"[feat/t{num1}-real-e2e-engineer 9999fed56] fix: follow-up"},
                                "timestampMs": now_ms + 1500,
                            },
                        },
                    },
                },
            }
        ]
    )
    del writer2
    inc_new = pgr.scan_pact_git_incremental(roots=[hooks_root], now_ms=now_ms + 2000)
    assert inc_new["filesOpened"] == 1
    assert inc_new["envelopesIngested"] == 1
    assert any(l["toType"] == "pin" and l["toRef"] == "9999fed56" for l in board_store.list_links(t1["id"]))

    # 3. Real backfill dry-run + live + idempotent re-run through real pactree.open_handle
    bf_dry = pgr.backfill_git_work_from_pact(since="7d", roots=[hooks_root], dry_run=True, now_ms=now_ms + 3000)
    assert bf_dry["tickets"] == [t1["ref"]]
    assert bf_dry["matchedEvents"] >= 4

    before_count = len(board_store.list_links(t1["id"]))
    bf_live = pgr.backfill_git_work_from_pact(since="7d", roots=[hooks_root], dry_run=False, now_ms=now_ms + 3000)
    assert bf_live["tickets"] == [t1["ref"]]
    assert len(board_store.list_links(t1["id"])) == before_count  # zero duplicates!


def test_cli_parser_accepts_reattribute_and_backfill_git_work() -> None:
    from lens import cli

    p = cli.parser()
    a1 = p.parse_args(["projects", "ticket", "reattribute", "deadbeef9", "T-54", "--from", "T-43", "--who", "engineer"])
    assert a1.verb == "reattribute"
    assert a1.subject == "deadbeef9"
    assert a1.target == "T-54"
    assert a1.from_ticket == "T-43"

    a2 = p.parse_args(["projects", "ticket", "backfill-git-work", "--since", "7d", "--dry-run"])
    assert a2.verb == "backfill-git-work"
    assert a2.since == "7d"
    assert a2.dry_run is True


def test_extensions_fallback_logs_rate_limited_warning(caplog: pytest.LogCaptureFixture) -> None:
    import logging
    from lens.domains.board import pact_git_reader as pgr

    class _CorruptHandle:
        def extensions(self, **_kwargs):
            raise RuntimeError("invalid Pact extension index value: expected value at line 1 column 1")

    with pgr._ext_fallback_warn_lock:
        pgr._ext_fallback_warn_state.clear()

    fake_clock = [1000.0]
    orig_monotonic = pgr.time.monotonic
    pgr.time.monotonic = lambda: fake_clock[0]
    try:
        with caplog.at_level(logging.WARNING, logger=pgr.logger.name):
            # First failure on path A emits WARNING
            ok, rows, has_after, after_cursor = pgr._try_read_hook_extensions_page(
                _CorruptHandle(),
                cursor=None,
                limit=50,
                pact_path="/tmp/a/agent.pact",
            )
            assert (ok, rows, has_after, after_cursor) == (False, [], False, None)
            assert len(caplog.records) == 1
            assert caplog.records[0].levelno == logging.WARNING
            assert "/tmp/a/agent.pact" in caplog.records[0].getMessage()
            assert "falling back to traces()" in caplog.records[0].getMessage()

            # Repeated failures within interval on path A are suppressed at WARNING
            fake_clock[0] += 10.0
            pgr._try_read_hook_extensions_page(_CorruptHandle(), cursor=None, limit=50, pact_path="/tmp/a/agent.pact")
            fake_clock[0] += 10.0
            pgr._try_read_hook_extensions_page(_CorruptHandle(), cursor=None, limit=50, pact_path="/tmp/a/agent.pact")
            assert len(caplog.records) == 1

            # Distinct path B warns immediately without being suppressed by path A
            pgr._try_read_hook_extensions_page(_CorruptHandle(), cursor=None, limit=50, pact_path="/tmp/b/agent.pact")
            assert len(caplog.records) == 2
            assert "/tmp/b/agent.pact" in caplog.records[1].getMessage()

            # After the rate-limit interval elapses, path A warns again with suppressed count
            fake_clock[0] += pgr._EXT_FALLBACK_WARN_INTERVAL_S
            pgr._try_read_hook_extensions_page(_CorruptHandle(), cursor=None, limit=50, pact_path="/tmp/a/agent.pact")
            assert len(caplog.records) == 3
            assert "(2 suppressed)" in caplog.records[2].getMessage()
    finally:
        pgr.time.monotonic = orig_monotonic
        with pgr._ext_fallback_warn_lock:
            pgr._ext_fallback_warn_state.clear()


@pytest.mark.parametrize(
    "command",
    [
        "git branch --contains 01c88f626",
        "git branch --contains=01c88f626",
        "git branch --points-at 01c88f626",
        "git branch --merged main",
        "git branch --list 'feat/*'",
        "git branch -u origin/main feat/x",
        "git branch -D feat/x",
        "git branch $name",
        "git switch -c $name",
    ],
)
def test_git_branch_that_makes_no_known_branch_is_not_reported(command: str) -> None:
    assert attr.parse_git_command(command, cwd="/repo") is None


@pytest.mark.parametrize(
    ("command", "branch"),
    [
        ("git branch feat/new main", "feat/new"),
        ("git branch -f feat/new main", "feat/new"),
        ("git branch --track feat/new origin/main", "feat/new"),
        ("git branch -m feat/old feat/new", "feat/new"),
        ("git branch --copy feat/old feat/new", "feat/new"),
        ("git worktree add -b feat/new /tmp/tree 01c88f626", "feat/new"),
    ],
)
def test_git_command_that_makes_a_branch_reports_its_name(command: str, branch: str) -> None:
    parsed = attr.parse_git_command(command, cwd="/repo")
    assert parsed is not None and parsed["branch"] == branch
