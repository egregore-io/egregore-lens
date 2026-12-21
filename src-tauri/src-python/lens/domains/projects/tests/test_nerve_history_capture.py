"""C45 third implementation pin: the writer (docs/contracts/nerve-center.md, section 5).

save_base, capture_save and capture_pending, domain only, on disposable
homes that the second pin set up or enrolled. Reviewer's gate, after he passed
CP2 at d14372fc:

1. Save identity and order: the host takes save_base BEFORE it publishes
   the page and hands capture the exact published bytes, saved_at_ms, an
   action id and a bounded writer claim. No order from callback arrival,
   wall time or re-reading the page. A queued predecessor is proved by
   action, sequence and digest, the sequence kept in the closed ledger.
   Reverse arrival, unproved ancestry or a rewind, an outside same-page
   commit, a real merge and a failing traversal never put an older save on
   top; a linear unrelated commit becomes the parent. A save made on an
   ineligible checkout is held, never promoted.
2. One page, one receipt, witnessed by plain git: the parent, only that
   path's bytes and mode, the writer label; other staged work survives and
   stays out. An identical retry returns the original receipt; a reused
   action id for another path or payload writes nothing; copied trailers
   prove nothing; same-page staging (mode-only too) defers with the real
   index and ref unchanged; a newly ignored page stays out.
3. Publication: built privately; the real index lock taken exclusively;
   everything re-checked under it; index and evidence prepared and synced
   before the compare-and-swap; only the owned index published; the ledger
   synced before the queue entry and the evidence go. A real second
   process paused on either side of the ref update excludes others. At most
   three rebuilds after a proved mismatch; a lost reply is not a mismatch.
4. What survives an interruption, inspected (page, HEAD, ref, real index,
   lock, queue, evidence, ledger), never only the status: before evidence
   pending or busy; evidence and an unproved move unknown; a proved move
   with an incomplete close partial; a retry finishes neither. A recorded
   close and a queue-write failure are pinned too.

Non-success stops without further publication or repair: Lens never undoes
the page, resets the ref, tidies another process's lock, or replays a
partial or unknown capture. The independent witness is ordinary read-only
git. Every folder is made under tmp_path.
"""
from __future__ import annotations

import errno
import hashlib
import json
import os
import shutil
import signal
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest

from lens.domains.projects import nerve_history as nh
from lens.domains.projects.tests import nerve_history_fixtures as fx

SAVED_AT = 1_795_500_000_000
PAGE = "plans/a.md"


def enrolled_home(tmp_path: Path, pages: dict[str, str] | None = None) -> tuple[Path, Any]:
    home = fx.make_home(tmp_path, pages=pages)
    runner = nh.GitRunner(home)
    result = nh.enroll(home, digest=nh.inventory(home, runner=runner).digest, confirmed=True, runner=runner)
    assert result.status == "enrolled", result.reason
    return home, runner


def host_save(
    home: Path, rel: str, content: str | bytes | None, action: str, runner: Any, *,
    writer: Any = None, base: Any = None, saved_at: int = SAVED_AT,
) -> Any:
    """The disposable host: the base BEFORE it publishes, then the publish, then capture with those exact bytes."""
    base = nh.save_base(home, rel, runner=runner) if base is None else base
    data = content.encode("utf-8") if isinstance(content, str) else content
    if data is None:
        (home / rel).unlink(missing_ok=True)
    else:
        (home / rel).parent.mkdir(parents=True, exist_ok=True)
        (home / rel).write_bytes(data)
    return nh.capture_save(
        home, rel, data, action_id=action, saved_at_ms=saved_at, writer=writer or nh.Writer("local_user"),
        base=base, runner=runner,
    )


def sha(text: str | bytes) -> str:
    return hashlib.sha256(text.encode("utf-8") if isinstance(text, str) else text).hexdigest()


def names(home: Path, folder: str) -> list[str]:
    path = home / fx.GIT_DIR / "lens" / folder
    return sorted(p.name for p in path.iterdir()) if path.is_dir() else []


def save_lines(home: Path) -> list[dict[str, Any]]:
    """Whole ledger lines that parse, as a careful reader takes them: a torn tail is not a line."""
    path = home / fx.GIT_DIR / "lens" / "ledger.jsonl"
    lines = []
    for raw in (path.read_bytes().split(b"\n")[:-1] if path.exists() else []):
        try:
            lines.append(json.loads(raw))
        except ValueError:
            continue
    return [line for line in lines if isinstance(line, dict) and line.get("kind") == "save"]


def survivors(home: Path, rel: str = PAGE) -> dict[str, Any]:
    """Everything an interruption can leave, read independently of the door."""
    lock = home / fx.GIT_DIR / "index.lock"
    return {
        "page": (home / rel).read_bytes() if (home / rel).exists() else None,
        "head": (home / fx.GIT_DIR / "HEAD").read_text(),
        "main": fx.branch_tip(home),
        "index": fx.index_rows(home, rel),
        "lock": fx.lock_fingerprint(lock) if lock.exists() else None,
        "queue": names(home, "queue"),
        "held": names(home, "held"),
        "evidence": [n for n in names(home, "ops") if n.endswith(".json")],
        "saves": [(line["action_id"], line["seq"], line["commit"]) for line in save_lines(home)],
    }


def identity(home: Path, commit: str, what: str) -> str:
    return fx.home_git(home, "log", "-1", f"--format=%{what}n <%{what}e>", commit)


# --- fixture self-tests ------------------------------------------------------------------------


def test_fixture_paused_publisher_can_stop_at_a_named_step(home: Path, tmp_path: Path) -> None:
    child = fx.start_paused_publisher(home, tmp_path / "child", mode="dummy", pause_at="before:_append_ledger")
    child.wait_paused()
    assert child.process.poll() is None
    assert fx.kill_process(child) == -signal.SIGKILL


@pytest.fixture()
def home(tmp_path: Path) -> Path:
    return fx.make_home(tmp_path)


# --- gate 1: save identity and order --------------------------------------------------------------


def test_save_base_is_read_only_and_capture_records_the_handed_bytes(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    before = fx.tree_snapshot(home)
    base = nh.save_base(home, PAGE, runner=runner)
    assert fx.tree_snapshot(home) == before, "save_base writes nothing"
    assert (base.source, base.eligible, base.tip, base.queued) == ("git", True, fx.branch_tip(home), [])
    assert base.entry == (fx.tree_entry(home, base.tip, PAGE)[0], fx.tree_entry(home, base.tip, PAGE)[2])
    (home / PAGE).write_bytes(b"published\n")
    fx.write_outside(home / PAGE, "changed again on disk\n")  # after the publish: never what capture records
    outcome = nh.capture_save(home, PAGE, b"published\n", action_id="act-pub", saved_at_ms=SAVED_AT,
                              writer=nh.Writer("local_user"), base=base, runner=runner)
    assert outcome.state == "recorded", outcome.reason
    assert fx.blob_at(home, outcome.commit, PAGE) == b"published\n"
    assert fx.home_git(home, "log", "-1", "--format=%at", outcome.commit) == str(SAVED_AT // 1000)
    line = save_lines(home)[-1]
    assert (line["sha256"], line["saved_at"], line["action_id"]) == (sha("published\n"), SAVED_AT, "act-pub")
    assert (home / PAGE).read_text() == "changed again on disk\n", "the page is never touched"


def test_reverse_arrival_with_a_later_clock_never_puts_the_older_save_on_top(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    base_a = nh.save_base(home, PAGE, runner=runner)
    (home / PAGE).write_bytes(b"older A\n")  # A published; its capture call has not arrived
    newer = host_save(home, PAGE, "newer B\n", "act-b", runner, saved_at=SAVED_AT)
    assert newer.state == "recorded"
    older = nh.capture_save(home, PAGE, b"older A\n", action_id="act-a", saved_at_ms=SAVED_AT + 60_000,
                            writer=nh.Writer("local_user"), base=base_a, runner=runner)
    assert older.state == "pending" and "order unproved" in older.reason
    assert all(o.state == "pending" for o in nh.capture_pending(home, runner=runner))
    assert fx.branch_tip(home) == newer.commit and fx.blob_at(home, newer.commit, PAGE) == b"newer B\n"


def _a_recorded_b_queued(tmp_path: Path) -> tuple[Path, Any, Any, int]:
    """A and B queued behind a person's lock; A recorded and closed; B failed once and is still queued."""
    home, runner = enrolled_home(tmp_path)
    lock = fx.hold_index_lock(home)
    assert host_save(home, PAGE, "first A\n", "act-a", runner).state == "pending"
    base_b = nh.save_base(home, PAGE, runner=runner)
    [(action, seq_a, digest)] = base_b.queued
    assert (action, digest) == ("act-a", sha("first A\n"))
    assert host_save(home, PAGE, "then B\n", "act-b", runner, base=base_b).state == "pending"
    lock.unlink()
    second_fails = fx.failing_at_call(runner, "commit-tree", 2, lambda: nh.GitFailed("B fails this time"))
    assert [o.state for o in nh.capture_pending(home, runner=second_fails)] == ["recorded", "failed"]
    return home, runner, base_b, seq_a


def test_a_queued_predecessor_is_proved_by_action_sequence_and_digest_from_the_closed_ledger(tmp_path: Path) -> None:
    home, runner, _base_b, seq_a = _a_recorded_b_queued(tmp_path)
    [a_line] = save_lines(home)
    assert (a_line["action_id"], a_line["seq"]) == ("act-a", seq_a), "the ledger keeps A's allocated sequence"
    assert len(names(home, "queue")) == 1, "A's queue entry is gone; B's is left"
    [b] = nh.capture_pending(home, runner=runner)
    assert b.state == "recorded", b.reason
    assert fx.parent_of(home, b.commit) == a_line["commit"]
    assert fx.blobs_for(home, PAGE)[:2] == [b"then B\n", b"first A\n"]


@pytest.mark.parametrize("field", ["seq", "sha256", "action_id"])
def test_a_predecessor_whose_ledger_line_differs_proves_nothing(tmp_path: Path, field: str) -> None:
    home, runner, _base_b, _seq_a = _a_recorded_b_queued(tmp_path)
    ledger = home / fx.GIT_DIR / "lens" / "ledger.jsonl"
    lines = [json.loads(line) for line in ledger.read_text().splitlines()]
    for line in lines:
        if line.get("kind") == "save":
            line[field] = {"seq": line["seq"] + 100, "sha256": "0" * 64, "action_id": "act-other"}[field]
    ledger.write_text("".join(json.dumps(line) + "\n" for line in lines))
    tip = fx.branch_tip(home)
    [b] = nh.capture_pending(home, runner=runner)
    assert b.state == "pending" and "order unproved" in b.reason
    assert fx.branch_tip(home) == tip


def _real_merge(home: Path) -> None:
    fx.home_git(home, "switch", "-q", "-c", "side")
    fx.stage(home, "docs/b.md", "# Doc B\n\nchanged on a side branch\n")
    fx.home_git(home, "commit", "-q", "-m", "side change")
    fx.home_git(home, "switch", "-q", fx.BRANCH)
    fx.stage(home, "reports/c.md", "# Report C\n\nchanged on main\n")
    fx.home_git(home, "commit", "-q", "-m", "main change")
    fx.home_git(home, "merge", "-q", "--no-ff", "-m", "a real merge", "side")


def _replace_main(home: Path) -> None:
    """main is pointed at an unrelated root commit holding the same page."""
    blob = fx.home_git(home, "hash-object", "-w", "--stdin", input=b"# Plan A\n\nfirst\n")
    plans = fx.home_git(home, "mktree", input=f"100644 blob {blob}\ta.md\n".encode())
    tree = fx.home_git(home, "mktree", input=f"040000 tree {plans}\tplans\n".encode())
    root = fx.home_git(home, "commit-tree", tree, "-m", "other history")
    fx.home_git(home, "update-ref", fx.BRANCH_REF, root)


UNPROVED = ["rewound", "replaced", "outside_same_page", "real_merge", "plumbing_merge",
            "failing_merge_base", "failing_rev_list", "failing_log"]


@pytest.mark.parametrize("case", UNPROVED)
def test_unproved_order_publishes_nothing(tmp_path: Path, case: str) -> None:
    home, runner = enrolled_home(tmp_path)
    older = fx.branch_tip(home)
    if case == "rewound":
        fx.outside_commit(home, "docs/b.md", "# Doc B\n\nanother page\n")
    base = nh.save_base(home, PAGE, runner=runner)
    capture_runner = runner
    if case == "rewound":
        fx.rewind_main(home, older)
    elif case == "replaced":
        _replace_main(home)
    elif case == "outside_same_page":
        fx.outside_commit(home, PAGE, "# Plan A\n\ncommitted by hand after the save began\n")
    elif case == "real_merge":
        _real_merge(home)
    elif case == "plumbing_merge":
        fx.merge_hiding_a_change(home)
    else:
        fx.outside_commit(home, "docs/b.md", "# Doc B\n\nan unrelated linear commit\n")
        step = {"failing_merge_base": "merge-base", "failing_rev_list": "rev-list", "failing_log": "log"}[case]
        capture_runner = fx.failing_at(runner, step, lambda: nh.GitFailed("the traversal failed"))
    tip, index = fx.branch_tip(home), fx.index_digest(home)
    outcome = host_save(home, PAGE, "# Plan A\n\nsaved on the version the base saw\n", f"act-{case}", capture_runner,
                        base=base)
    assert outcome.state == "pending" and "order unproved" in outcome.reason, outcome.reason
    after = survivors(home)
    assert (after["main"], fx.index_digest(home), after["lock"], after["evidence"]) == (tip, index, None, [])
    assert len(after["queue"]) == 1 and after["saves"] == [], "kept queued; nothing claimed"


def test_a_linear_unrelated_commit_after_the_base_becomes_the_parent(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    base = nh.save_base(home, PAGE, runner=runner)
    outside = fx.outside_commit(home, "docs/b.md", "# Doc B\n\nunrelated, linear\n")
    outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", "act-linear", runner, base=base)
    assert outcome.state == "recorded", outcome.reason
    assert fx.parent_of(home, outcome.commit) == outside
    assert fx.blob_at(home, outcome.commit, "docs/b.md") == b"# Doc B\n\nunrelated, linear\n"


@pytest.mark.parametrize("state", ["switch", "detach", "merge"])
def test_a_save_on_an_ineligible_checkout_is_held_and_never_promoted(tmp_path: Path, state: str) -> None:
    home, runner = enrolled_home(tmp_path)
    if state == "switch":
        fx.switch_branch(home, "other")
    elif state == "detach":
        fx.detach_head(home)
    else:
        fx.start_conflicting_merge(home, "docs/b.md")
    base = nh.save_base(home, PAGE, runner=runner)
    assert base.eligible is False
    tip = fx.branch_tip(home)
    outcome = host_save(home, PAGE, "# Plan A\n\nsaved off main\n", f"act-{state}", runner, base=base)
    assert outcome.state == "held"
    assert {"switch": "other", "detach": "detached", "merge": "merge is in progress"}[state] in outcome.reason
    assert (len(names(home, "held")), names(home, "queue")) == (1, [])
    if state == "merge":
        fx.home_git(home, "merge", "--abort")
    else:
        fx.switch_to(home, fx.BRANCH)
    assert nh.capture_pending(home, runner=runner) == [], "a held save never crosses to main"
    again = host_save(home, PAGE, "# Plan A\n\nsaved off main\n", f"act-{state}", runner, base=base)
    assert again.state == "held", "a repeat is not a promotion"
    assert (fx.branch_tip(home), save_lines(home)) == (tip, [])


# --- gate 2: one page, one receipt ------------------------------------------------------------------


WRITERS = {
    "local_user": (lambda: nh.Writer("local_user"), "Local user <local-user@lens.invalid>"),
    "claimed": (lambda: nh.Writer("claimed", claim="moderator"), "moderator (claimed) <claimed@lens.invalid>"),
    "unknown": (lambda: nh.Writer("unknown"), "Unknown writer <unknown@lens.invalid>"),
}


@pytest.mark.parametrize("writer", sorted(WRITERS))
@pytest.mark.parametrize("executable", [False, True])
def test_one_save_makes_one_commit_of_that_page_witnessed_by_plain_git(tmp_path: Path, writer: str, executable: bool) -> None:
    home, runner = enrolled_home(tmp_path)
    if executable:
        fx.commit_executable_page(home, PAGE)
    parent = fx.branch_tip(home)
    fx.stage(home, "docs/b.md", "# Doc B\n\nstaged by a person, not saved\n")
    rows = fx.index_listing(home)
    make, label = WRITERS[writer]
    outcome = host_save(home, PAGE, "# Plan A\n\nsaved in Lens\n", f"act-{writer}", runner, writer=make())
    assert outcome.state == "recorded", outcome.reason
    assert fx.parent_of(home, outcome.commit) == parent
    assert fx.changed_paths(home, outcome.commit) == [PAGE], "just that path"
    assert fx.blob_at(home, outcome.commit, PAGE) == b"# Plan A\n\nsaved in Lens\n"
    mode = "100755" if executable else "100644"
    assert fx.tree_entry(home, outcome.commit, PAGE)[0] == mode
    assert identity(home, outcome.commit, "a") == label
    assert identity(home, outcome.commit, "c") == "Lens <lens@lens.invalid>"
    assert fx.blob_at(home, outcome.commit, "docs/b.md") == fx.blob_at(home, parent, "docs/b.md"), "staged work out"
    after = fx.index_listing(home)
    assert after.pop(f"{PAGE}:0") == fx.blob_id_at(home, outcome.commit, PAGE)
    rows.pop(f"{PAGE}:0")
    assert after == rows and fx.staged_names(home) == ["docs/b.md"], "the person's staging survives"
    assert fx.index_rows(home, PAGE)[0][1] == mode
    [line] = save_lines(home)
    assert (line["commit"], line["parent"], line["path"], line["mode"], line["writer"]) == (
        outcome.commit, parent, PAGE, mode, writer,
    )


def test_the_first_capture_on_an_unborn_main(home: Path) -> None:
    runner = nh.GitRunner(home)
    assert nh.set_up_new(home, runner=runner).status == "set_up"
    outcome = host_save(home, PAGE, "# Plan A\n\nthe first version\n", "act-first", runner)
    assert outcome.state == "recorded", outcome.reason
    assert fx.parent_of(home, outcome.commit) is None and fx.tree_paths(home, outcome.commit) == [PAGE]
    assert list(fx.index_listing(home)) == [f"{PAGE}:0"]
    assert save_lines(home)[0]["parent"] is None


def test_an_identical_retry_returns_the_original_receipt_after_unrelated_history(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    first = host_save(home, PAGE, "# Plan A\n\nonce\n", "act-once", runner)
    assert first.state == "recorded"
    for n in range(12):
        fx.outside_commit(home, "docs/b.md", f"# Doc B\n\nunrelated {n}\n")
    count, lines = fx.commit_count(home), save_lines(home)
    again = host_save(home, PAGE, "# Plan A\n\nonce\n", "act-once", runner)
    assert again == first, "the original receipt, from the ledger"
    assert (fx.commit_count(home), save_lines(home), names(home, "queue")) == (count, lines, [])


@pytest.mark.parametrize("first_state", ["recorded", "queued"])
@pytest.mark.parametrize("differs", ["path", "payload"])
def test_a_reused_action_id_for_another_path_or_payload_writes_nothing(tmp_path: Path, first_state: str, differs: str) -> None:
    home, runner = enrolled_home(tmp_path)
    if first_state == "queued":
        fx.hold_index_lock(home)
    first = host_save(home, PAGE, "# Plan A\n\nthe real save\n", "act-reused", runner)
    assert first.state == ("recorded" if first_state == "recorded" else "pending")
    git_before = fx.tree_snapshot(home / fx.GIT_DIR)
    if differs == "path":
        reused = host_save(home, "docs/b.md", "# Plan A\n\nthe real save\n", "act-reused", runner)
    else:
        reused = host_save(home, PAGE, "# Plan A\n\nanother save\n", "act-reused", runner)
    assert (reused.state, reused.reason) == ("not_queued", "this action id already names a different save")
    assert fx.tree_snapshot(home / fx.GIT_DIR) == git_before, "nothing written"


def test_a_copied_trailer_after_the_base_is_an_outside_commit_not_a_receipt(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    base = nh.save_base(home, PAGE, runner=runner)
    copied = fx.copied_trailer_commit(home, PAGE, "copied Lens trailers and author\n", "act-copied")
    outcome = host_save(home, PAGE, "# Plan A\n\nthe real save\n", "act-copied", runner, base=base)
    assert outcome.state == "pending" and "order unproved" in outcome.reason
    assert fx.branch_tip(home) == copied and save_lines(home) == []


@pytest.mark.parametrize("staging", ["content", "mode_only", "added_page"])
def test_same_page_staging_defers_with_the_real_index_and_ref_unchanged(tmp_path: Path, staging: str) -> None:
    home, runner = enrolled_home(tmp_path)
    rel = "docs/new-page.md" if staging == "added_page" else PAGE
    if staging == "content":
        fx.stage(home, rel, "# Plan A\n\nstaged by a person\n")
    elif staging == "mode_only":
        fx.stage_mode_only(home, rel)
    else:
        fx.stage(home, rel, "# New\n\nadded and staged by a person\n")
    tip, index, head = fx.branch_tip(home), fx.index_digest(home), fx.head_ref(home)
    outcome = host_save(home, rel, "# saved in Lens\n", f"act-{staging}", runner)
    assert outcome.state == "pending" and "staged" in outcome.reason
    assert (fx.branch_tip(home), fx.index_digest(home), fx.head_ref(home)) == (tip, index, head)
    after = survivors(home, rel)
    assert (after["page"], after["lock"], after["evidence"]) == (b"# saved in Lens\n", None, [])


def test_a_page_ignored_while_queued_stays_out_on_retry(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    lock = fx.hold_index_lock(home)
    assert host_save(home, PAGE, "# Plan A\n\nqueued, then ignored\n", "act-ignored", runner).state == "pending"
    fx.write_outside(home / "plans" / ".gitignore", "a.md\n")
    lock.unlink()
    [outcome] = nh.capture_pending(home, runner=runner)
    assert (outcome.state, outcome.reason) == ("not_tracked", nh.IGNORED_BY_GIT)
    assert names(home, "queue") == [] and len([n for n in names(home, "held") if n.endswith(".entry")]) == 1
    assert b"queued, then ignored" not in fx.git_bytes(home, "log", "--all", "-p")
    assert nh.capture_pending(home, runner=runner) == []


def test_a_deletion_is_one_commit_removing_that_page(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    parent = fx.branch_tip(home)
    outcome = host_save(home, "docs/b.md", None, "act-delete", runner)
    assert outcome.state == "recorded", outcome.reason
    assert fx.changed_paths(home, outcome.commit) == ["docs/b.md"] and fx.parent_of(home, outcome.commit) == parent
    assert "docs/b.md" not in fx.tree_paths(home, outcome.commit) and fx.index_entry(home, "docs/b.md") is None
    assert save_lines(home)[0]["sha256"] == "deletion"


@pytest.mark.parametrize("claim", ["", "x" * 65, "two\nlines", "a <b@c>"])
def test_a_writer_claim_is_bounded(tmp_path: Path, claim: str) -> None:
    home, runner = enrolled_home(tmp_path)
    git_before = fx.tree_snapshot(home / fx.GIT_DIR)
    outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", "act-claim", runner, writer=nh.Writer("claimed", claim=claim))
    assert outcome.state == "not_queued" and "writer" in outcome.reason
    assert fx.tree_snapshot(home / fx.GIT_DIR) == git_before


def test_unenrolled_and_untracked_saves_write_nothing(tmp_path: Path) -> None:
    plain = fx.make_home(tmp_path / "plain")
    runner = nh.GitRunner(plain)
    assert host_save(plain, PAGE, "x\n", "act-plain", runner).state == "not_enrolled"
    assert not (plain / fx.GIT_DIR).exists()
    home, runner = enrolled_home(tmp_path / "enrolled")
    git_before = fx.tree_snapshot(home / fx.GIT_DIR)
    outcome = host_save(home, "logs/run.md", "x\n", "act-logs", runner)
    assert (outcome.state, outcome.reason) == ("not_tracked", "outside_tracked_folders")
    assert fx.tree_snapshot(home / fx.GIT_DIR) == git_before


# --- gate 3: publication and contention ---------------------------------------------------------


def test_index_and_evidence_are_prepared_before_the_cas_and_the_ledger_before_the_close(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, runner = enrolled_home(tmp_path)
    baseline, index_before = fx.branch_tip(home), fx.index_digest(home)
    ops = home / fx.GIT_DIR / "lens" / "ops"
    seen: dict[str, Any] = {}

    def before(sub: str, _args: tuple[str, ...]) -> None:
        if sub == "update-ref" and "cas" not in seen:
            [evidence] = [p for p in ops.iterdir() if p.suffix == ".json"]
            seen["cas"] = {
                "evidence": json.loads(evidence.read_text()),
                "lock": (home / fx.GIT_DIR / "index.lock").read_bytes(),
                "copy": evidence.with_suffix(".index").read_bytes(),
                "index": fx.index_digest(home), "main": fx.branch_tip(home),
            }

    def after(sub: str, _args: tuple[str, ...]) -> None:
        if sub == "update-ref" and "moved" not in seen:
            seen["moved"] = {"main": fx.branch_tip(home), "index": fx.index_digest(home),
                             "lock": (home / fx.GIT_DIR / "index.lock").exists()}

    original = nh._append_ledger

    def watching(*args: Any, **kwargs: Any) -> Any:
        seen["close"] = survivors(home)
        return original(*args, **kwargs)

    monkeypatch.setattr(nh, "_append_ledger", watching)
    outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", "act-order", fx.InterceptingRunner(runner, before, after))
    assert outcome.state == "recorded", outcome.reason
    cas = seen["cas"]
    assert (cas["evidence"]["phase"], cas["evidence"]["old"], cas["evidence"]["new"]) == ("prepared", baseline, outcome.commit)
    assert (cas["evidence"]["path"], cas["evidence"]["action_id"]) == (PAGE, "act-order")
    assert cas["lock"] == cas["copy"], "the held lock holds the prepared index"
    assert (cas["index"], cas["main"]) == (index_before, baseline), "nothing published before the CAS"
    assert seen["moved"] == {"main": outcome.commit, "index": index_before, "lock": True}
    close = seen["close"]
    assert close["index"] == [("0", "100644", fx.blob_id_at(home, outcome.commit, PAGE))], "only the owned index published"
    assert (close["lock"], len(close["queue"]), len(close["evidence"]), close["saves"]) == (None, 1, 1, []), (
        "the ledger is written while the queue entry and the evidence still stand"
    )
    final = survivors(home)
    assert (final["queue"], final["evidence"], final["lock"]) == ([], [], None)
    assert final["saves"] == [("act-order", cas["evidence"]["seq"], outcome.commit)]


def _commit_on(home: Path, rel: str, text: str) -> str:
    return fx.plumbing_commit(home, rel, text, f"changed {rel} meanwhile")


DURING_BUILD = {
    "staged": (lambda home: fx.stage(home, PAGE, "# staged meanwhile\n"), "pending", "staged"),
    "mode_only": (lambda home: fx.stage_mode_only(home, PAGE), "pending", "staged"),
    "same_page_commit": (lambda home: _commit_on(home, PAGE, "# committed meanwhile\n"), "pending", "order unproved"),
    "other_page_commit": (lambda home: _commit_on(home, "docs/b.md", "# Doc B, meanwhile\n"), "recorded", None),
    "switch": (lambda home: fx.switch_branch(home, "other"), "pending", "another branch is checked out: other"),
    "merge_head": (lambda home: (home / fx.GIT_DIR / "MERGE_HEAD").write_text((fx.branch_tip(home) or "") + "\n"),
                   "pending", "merge is in progress"),
    "ignored": (lambda home: fx.write_outside(home / "plans" / ".gitignore", "a.md\n"), "not_tracked", "ignored_by_git"),
    "ref_lock": (lambda home: fx.hold_ref_lock(home), "pending", "refs/heads/main.lock"),
}


@pytest.mark.parametrize("change", sorted(DURING_BUILD))
def test_everything_is_checked_again_under_the_lock_before_the_cas(tmp_path: Path, change: str) -> None:
    home, runner = enrolled_home(tmp_path)
    act, state, reason = DURING_BUILD[change]
    seen: dict[str, Any] = {}

    def after(sub: str, _args: tuple[str, ...]) -> None:
        if sub == "commit-tree" and not seen:
            act(home)
            seen["tip"] = fx.branch_tip(home)

    outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", f"act-{change}", fx.InterceptingRunner(runner, after=after))
    assert outcome.state == state, outcome.reason
    if reason:
        assert reason in outcome.reason
    after_state = survivors(home)
    assert (after_state["lock"], after_state["evidence"]) == (None, []), "Lens removed only its own lock"
    if state == "recorded":
        assert fx.parent_of(home, outcome.commit) == seen["tip"], "rebuilt on the new tip"
    else:
        assert after_state["main"] == seen["tip"] and after_state["saves"] == []


@pytest.mark.parametrize("side", ["before", "after"])
def test_a_real_second_process_paused_on_either_side_of_the_ref_update_excludes_others(
    tmp_path: Path, side: str
) -> None:
    home, runner = enrolled_home(tmp_path)
    publisher = fx.start_paused_publisher(home, tmp_path / "a", pause_at=f"{side}:update-ref", action_id="act-a")
    try:
        publisher.wait_paused()
        lock = home / fx.GIT_DIR / "index.lock"
        held = (fx.lock_fingerprint(lock), fx.branch_tip(home), fx.index_digest(home))
        other = host_save(home, "docs/b.md", "# Doc B\n\nprocess B\n", "act-b", runner)
        assert other.state == "pending" and "another Lens process" in other.reason
        assert all(o.state == "pending" and "another Lens process" in o.reason
                   for o in nh.capture_pending(home, runner=runner))
        assert (fx.lock_fingerprint(lock), fx.branch_tip(home), fx.index_digest(home)) == held, "A's work untouched"
        moved = fx.branch_tip(home)
        finished = publisher.resume()
    finally:
        if publisher.process.poll() is None:
            publisher.process.kill()
            publisher.process.communicate(timeout=30)
    assert finished["state"] == "recorded" and finished["commit"] == fx.branch_tip(home)
    if side == "after":
        assert finished["commit"] == moved
    assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["recorded"]
    assert [line["action_id"] for line in save_lines(home)] == ["act-a", "act-b"]


def test_a_proved_cas_mismatch_rebuilds_at_most_three_times(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    moves: list[str] = []

    def competitor(sub: str, _args: tuple[str, ...]) -> None:
        if sub == "update-ref":
            moves.append(_commit_on(home, "docs/b.md", f"# competitor {len(moves)}\n"))

    outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", "act-moving", fx.InterceptingRunner(runner, before=competitor))
    assert outcome.state == "pending" and "kept moving" in outcome.reason
    assert len(moves) == 4, "the first attempt and three rebuilds, each with fresh checks"
    after = survivors(home)
    assert (after["main"], after["lock"], after["evidence"], len(after["queue"])) == (moves[-1], None, [], 1)
    [later] = nh.capture_pending(home, runner=runner)
    assert later.state == "recorded" and fx.parent_of(home, later.commit) == moves[-1]


@pytest.mark.parametrize("reply", ["lost_after_moving", "lost_after_a_reset", "error_before_git_ran"])
def test_a_lost_reply_is_not_a_mismatch(tmp_path: Path, reply: str) -> None:
    home, runner = enrolled_home(tmp_path)
    tip, index = fx.branch_tip(home), fx.index_digest(home)
    if reply == "lost_after_moving":
        wrapped = fx.lost_result_after(runner, "update-ref", lambda: nh.GitFailed("reply lost"))
    elif reply == "lost_after_a_reset":
        wrapped = fx.lost_result_after_reset(runner, home, lambda: nh.GitFailed("reply lost"))
    else:
        wrapped = fx.failing_at(runner, "update-ref", lambda: nh.GitFailed("the transport failed"))
    outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", f"act-{reply}", wrapped)
    assert [sub for sub, _args in wrapped.calls].count("update-ref") == 1, "no rebuild after a lost reply"
    after = survivors(home)
    if reply == "lost_after_moving":
        assert outcome.state == "recorded" and outcome.commit == after["main"], "read back from the branch"
        assert (after["lock"], after["evidence"]) == (None, [])
        return
    assert outcome.state == "unknown", outcome.reason
    assert (after["main"], fx.index_digest(home), after["lock"]) == (tip, index, None), "only its own lock removed"
    assert len(after["evidence"]) == 1 and len(after["queue"]) == 1 and after["saves"] == [], "evidence kept"
    assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["unknown"], "never retried"
    assert fx.branch_tip(home) == tip


# --- gate 4: what survives an interruption ---------------------------------------------------------


def _crash_before_nth(runner: Any, subcommand: str, nth: int) -> Any:
    seen = [0]

    def before(sub: str, _args: tuple[str, ...]) -> None:
        if sub == subcommand:
            seen[0] += 1
            if seen[0] == nth:
                raise fx.SimulatedCrash(f"died before {subcommand} #{nth}")

    return fx.InterceptingRunner(runner, before=before)


POINTS = ["after_build", "lock_before_evidence", "after_evidence", "after_ref_move", "after_index_publication"]


@pytest.mark.parametrize("point", POINTS)
def test_what_survives_a_death_at_each_point_and_a_retry_finishes_neither(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, point: str
) -> None:
    home, runner = enrolled_home(tmp_path)
    baseline, index_before = fx.branch_tip(home), fx.index_digest(home)
    text = "# Plan A\n\nsaved, then the process died\n"
    dying: Any = runner
    if point == "after_build":
        dying = fx.crash_after(runner, "commit-tree")
    elif point == "lock_before_evidence":
        dying = _crash_before_nth(runner, "update-index", 2)  # the second: the copy of git's index
    elif point == "after_evidence":
        dying = fx.crash_before(runner, "update-ref")
    elif point == "after_ref_move":
        dying = fx.crash_after(runner, "update-ref")
    else:
        def die(*_args: Any, **_kwargs: Any) -> None:
            raise fx.SimulatedCrash("died before the ledger close")

        monkeypatch.setattr(nh, "_append_ledger", die)
    with pytest.raises(fx.SimulatedCrash):
        host_save(home, PAGE, text, "act-died", dying)
    monkeypatch.undo()
    left = survivors(home)
    assert left["page"] == text.encode() and left["head"] == f"ref: {fx.BRANCH_REF}\n", "the page and HEAD stand"
    assert len(left["queue"]) == 1 and left["saves"] == [], "queued, never claimed"
    restarted = nh.GitRunner(home)
    if point == "after_build":
        assert (left["main"], left["lock"], left["evidence"], fx.index_digest(home)) == (baseline, None, [], index_before)
        assert [o.state for o in nh.capture_pending(home, runner=restarted)] == ["recorded"]
        return
    if point == "lock_before_evidence":
        assert (left["main"], left["evidence"], fx.index_digest(home)) == (baseline, [], index_before)
        assert left["lock"] is not None
        [busy] = nh.capture_pending(home, runner=restarted)
        assert busy.state == "pending" and "index.lock" in busy.reason
        assert fx.lock_fingerprint(home / fx.GIT_DIR / "index.lock") == left["lock"], "never removed by Lens"
        (home / fx.GIT_DIR / "index.lock").unlink()  # a person removes it
        assert [o.state for o in nh.capture_pending(home, runner=restarted)] == ["recorded"]
        return
    assert len(left["evidence"]) == 1
    if point == "after_evidence":
        assert (left["main"], fx.index_digest(home)) == (baseline, index_before) and left["lock"] is not None
        expected = "unknown"
    elif point == "after_ref_move":
        assert left["main"] != baseline and left["lock"] is not None
        assert fx.index_digest(home) == index_before, "git's index still holds the earlier version"
        expected = "partial"
    else:
        assert left["main"] != baseline and left["lock"] is None
        assert fx.index_rows(home, PAGE) == [("0", "100644", fx.blob_id_at(home, left["main"], PAGE))]
        expected = "partial"
    count = fx.commit_count(home)
    for attempt in range(2):
        outcomes = nh.capture_pending(home, runner=restarted)
        assert [o.state for o in outcomes] == [expected], outcomes
        if expected == "partial":
            assert outcomes[0].commit == left["main"]
        retry = host_save(home, PAGE, text, "act-died", restarted)
        assert retry.state == expected, "a retry of the same save does not finish it"
        if attempt == 0 and left["lock"] is not None:
            (home / fx.GIT_DIR / "index.lock").unlink()  # even once a person removes the lock
    final = survivors(home)
    assert (final["main"], fx.commit_count(home), final["saves"], final["evidence"]) == (
        left["main"], count, [], left["evidence"],
    ), "no further publication or repair"


@pytest.mark.parametrize("pause_at,expected", [
    ("before:update-ref", "unknown"), ("after:update-ref", "partial"), ("before:_append_ledger", "partial"),
])
def test_what_survives_a_real_process_killed_at_each_point(tmp_path: Path, pause_at: str, expected: str) -> None:
    home, runner = enrolled_home(tmp_path)
    baseline = fx.branch_tip(home)
    child = fx.start_paused_publisher(home, tmp_path / "a", pause_at=pause_at, action_id="act-killed",
                                      text="# saved by a process that is killed\n")
    child.wait_paused()
    assert fx.kill_process(child) == -signal.SIGKILL
    left = survivors(home)
    assert left["page"] == b"# saved by a process that is killed\n" and len(left["queue"]) == 1
    assert len(left["evidence"]) == 1 and left["saves"] == []
    assert (left["main"] == baseline) == (expected == "unknown")
    assert (left["lock"] is None) == (pause_at == "before:_append_ledger")
    outcomes = nh.capture_pending(home, runner=runner)
    assert [o.state for o in outcomes] == [expected]
    assert survivors(home) == left, "reported, nothing changed"


def test_a_recorded_close_leaves_only_its_receipt(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    parent = fx.branch_tip(home)
    outcome = host_save(home, PAGE, "# Plan A\n\nrecorded\n", "act-closed", runner,
                        writer=nh.Writer("claimed", claim="moderator"))
    assert outcome == nh.CaptureOutcome("recorded", outcome.commit, None)
    after = survivors(home)
    assert (after["queue"], after["held"], after["evidence"], after["lock"]) == ([], [], [], None)
    assert names(home, "tmp") == [] and [n for n in names(home, "ops") if not n.startswith(".")] == []
    [line] = save_lines(home)
    format_id = (home / fx.GIT_DIR / "lens" / "format").read_text().split()[1]
    assert line == {
        "kind": "save", "repository": format_id, "ref": fx.BRANCH_REF, "commit": outcome.commit, "parent": parent,
        "path": PAGE, "action_id": "act-closed", "seq": line["seq"], "sha256": sha("# Plan A\n\nrecorded\n"),
        "mode": "100644", "blob": fx.blob_id_at(home, outcome.commit, PAGE), "writer": "claimed", "claim": "moderator",
        "saved_at": SAVED_AT,
    }
    assert nh.save_base(home, PAGE, runner=runner).queued == []


def test_a_queue_write_failure_is_not_queued_and_the_page_stands(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    tip = fx.branch_tip(home)
    (home / fx.GIT_DIR / "lens" / "queue").write_text("not a folder\n")
    outcome = host_save(home, PAGE, "# Plan A\n\nsaved, not queued\n", "act-no-queue", runner)
    assert outcome.state == "not_queued" and "could not be queued" in outcome.reason
    assert (home / PAGE).read_text() == "# Plan A\n\nsaved, not queued\n"
    assert nh.capture_pending(home, runner=runner) == []
    after = survivors(home)
    assert (after["main"], after["lock"], after["saves"]) == (tip, None, [])


# --- Reviewer's hold at bab92b80 -----------------------------------------------------------------------


def _offline(home: Path) -> Any:
    return nh.GitRunner(home, path_env="")


# group 1: the base names this repository, and an offline base is one proved page receipt


@pytest.mark.parametrize("replacement", ["copy", "copy_then_drain"])
def test_a_base_from_a_repository_that_was_replaced_by_a_copy_proves_nothing(tmp_path: Path, replacement: str) -> None:
    home, runner = enrolled_home(tmp_path)
    base = nh.save_base(home, PAGE, runner=runner)
    (home / fx.GIT_DIR).rename(tmp_path / "original-git")
    shutil.copytree(tmp_path / "original-git", home / fx.GIT_DIR, symlinks=True)
    assert nh.save_base(home, PAGE, runner=runner).repository != base.repository, "another folder: another identity"
    tip = fx.branch_tip(home)
    if replacement == "copy":
        outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", "act-copy", runner, base=base)
    else:
        lock = fx.hold_index_lock(home)
        outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", "act-copy", runner, base=base)
        lock.unlink()
        [outcome] = nh.capture_pending(home, runner=runner)
    assert outcome.state == "pending" and "order unproved" in outcome.reason, outcome
    assert fx.branch_tip(home) == tip and save_lines(home) == []


def test_an_offline_base_is_one_proved_receipt_of_that_page(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    baseline = fx.branch_tip(home)
    fx.outside_commit(home, PAGE, "# Plan A\n\ncommitted outside Lens\n")
    assert host_save(home, "docs/b.md", "# Doc B\n\nsaved in Lens\n", "act-b", runner).state == "recorded"
    offline = nh.save_base(home, PAGE, runner=_offline(home))
    assert (offline.source, offline.tip) == ("ledger", baseline), "the page's own last receipt, not the newest commit"
    assert offline.entry == ("100644", fx.blob_id_at(home, baseline, PAGE)), "the entry at that very tip"
    b_base = nh.save_base(home, "docs/b.md", runner=_offline(home))
    assert b_base.tip == save_lines(home)[-1]["commit"] and b_base.entry[1] == save_lines(home)[-1]["blob"]
    # the start of the traversal never moves past the unaccounted same-page commit
    outcome = host_save(home, PAGE, "# Plan A\n\nsaved offline\n", "act-offline", runner, base=offline)
    assert outcome.state == "pending" and "order unproved" in outcome.reason


def test_an_offline_base_for_a_page_lens_never_recorded(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    baseline = fx.branch_tip(home)
    offline = nh.save_base(home, "docs/new-page.md", runner=_offline(home))
    assert (offline.source, offline.tip, offline.entry) == ("ledger", baseline, None), "absent at the baseline"
    outcome = host_save(home, "docs/new-page.md", "# New\n", "act-new", runner, base=offline)
    assert outcome.state == "recorded" and fx.parent_of(home, outcome.commit) == baseline
    fresh = fx.make_home(tmp_path / "fresh")
    assert nh.set_up_new(fresh, runner=nh.GitRunner(fresh)).status == "set_up"
    assert nh.save_base(fresh, PAGE, runner=_offline(fresh)).source == "none", "no receipt, no proof"


# group 2: admission is atomic; the queue is bounded; durability is reported as it is


def _together(monkeypatch: pytest.MonkeyPatch, parties: int) -> None:
    """Every caller passes its own checks, then they all queue at once."""
    barrier = threading.Barrier(parties)
    original = nh._admit

    def together(*args: Any, **kwargs: Any) -> Any:
        try:
            barrier.wait(timeout=5)
        except threading.BrokenBarrierError:
            pass
        return original(*args, **kwargs)

    monkeypatch.setattr(nh, "_admit", together)


@pytest.mark.parametrize("same", ["page_and_payload", "payload_only_differs", "page_differs"])
def test_one_action_id_is_admitted_once_whoever_arrives_together(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, same: str
) -> None:
    home, runner = enrolled_home(tmp_path)
    plan = {
        "page_and_payload": [(PAGE, "# one save\n"), (PAGE, "# one save\n")],
        "payload_only_differs": [(PAGE, "# first\n"), (PAGE, "# second\n")],
        "page_differs": [(PAGE, "# one save\n"), ("docs/b.md", "# one save\n")],
    }[same]
    bases = [nh.save_base(home, rel, runner=runner) for rel, _text in plan]
    _together(monkeypatch, 2)
    with ThreadPoolExecutor(2) as pool:
        outcomes = list(pool.map(
            lambda job: nh.capture_save(home, job[0][0], job[0][1].encode(), action_id="act-shared",
                                        saved_at_ms=SAVED_AT, writer=nh.Writer("local_user"), base=job[1],
                                        runner=nh.GitRunner(home)),
            zip(plan, bases),
        ))
    nh.capture_pending(home, runner=runner)
    claims = [line for line in save_lines(home) if line["action_id"] == "act-shared"]
    assert len(claims) == 1, (outcomes, claims)
    states = sorted(o.state for o in outcomes)
    if same == "page_and_payload":
        assert "not_queued" not in states, "an identical retry is the same save"
    else:
        assert states.count("not_queued") == 1 and "different save" in next(
            o.reason for o in outcomes if o.state == "not_queued")
    assert len(names(home, "queue")) == 0


def _fill_queue(home: Path, count: int, body: bytes = b"x\n") -> None:
    """Valid entries written straight into the queue, as if earlier saves were waiting."""
    queue = home / fx.GIT_DIR / "lens" / "queue"
    queue.mkdir(exist_ok=True)
    base = nh.save_base(home, PAGE, runner=nh.GitRunner(home))
    for n in range(1, count + 1):
        header = {"action_id": f"act-fill-{n}", "path": PAGE, "sha256": sha(body), "saved_at_ms": SAVED_AT,
                  "writer": {"kind": "local_user", "claim": None}, "source": "save", "seq": n,
                  "base": {"repository": base.repository, "checkout": base.checkout, "eligible": True,
                           "tip": base.tip, "entry": list(base.entry), "queued": [], "source": "git", "reason": None}}
        (queue / f"{n:08d}.entry").write_bytes(json.dumps(header).encode() + b"\n" + body)


def test_the_queue_admits_the_256th_entry_and_refuses_the_257th(tmp_path: Path) -> None:
    home, _runner = enrolled_home(tmp_path)
    offline = _offline(home)
    _fill_queue(home, 255)
    assert host_save(home, PAGE, "# number 256\n", "act-256", offline).state == "pending"
    refused = host_save(home, PAGE, "# number 257\n", "act-257", offline)
    assert refused.state == "not_queued" and "full" in refused.reason
    assert len(names(home, "queue")) == 256


def test_concurrent_arrivals_at_the_last_place_admit_exactly_one(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home, _runner = enrolled_home(tmp_path)
    _fill_queue(home, 255)
    pages = [f"docs/late-{n}.md" for n in range(4)]
    bases = {rel: nh.save_base(home, rel, runner=_offline(home)) for rel in pages}
    _together(monkeypatch, len(pages))
    with ThreadPoolExecutor(len(pages)) as pool:
        outcomes = list(pool.map(lambda rel: host_save(home, rel, f"# {rel}\n", "act-" + rel.replace("/", "-"),
                                                       _offline(home), base=bases[rel]), pages))
    assert sorted(o.state for o in outcomes) == ["not_queued"] * 3 + ["pending"], outcomes
    assert len(names(home, "queue")) == 256


def test_the_queue_admits_up_to_64_mib_and_refuses_one_byte_more(tmp_path: Path) -> None:
    home, _runner = enrolled_home(tmp_path)
    offline = _offline(home)
    big = b"a" * (2 * 1024 * 1024 - 4096)
    _fill_queue(home, 32, big)  # leaves less than one page of room
    queue = home / fx.GIT_DIR / "lens" / "queue"
    used = sum(p.stat().st_size for p in queue.iterdir())
    probe = host_save(home, PAGE, "", "act-probe", offline)  # measures one entry's header
    assert probe.state == "pending"
    header_size = (queue / max(names(home, "queue"))).stat().st_size
    (queue / max(names(home, "queue"))).unlink()
    room = nh.MAX_QUEUE_BYTES - used - header_size
    assert 0 < room < nh.MAX_PAGE_BYTES
    exact = host_save(home, PAGE, b"b" * room, "act-exact", offline)
    assert exact.state == "pending", exact.reason
    assert sum(p.stat().st_size for p in queue.iterdir()) == nh.MAX_QUEUE_BYTES
    over = host_save(home, PAGE, b"c", "act-over", offline)
    assert over.state == "not_queued" and "full" in over.reason


def test_save_base_reads_only_bounded_queue_metadata(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home, _runner = enrolled_home(tmp_path)
    offline = _offline(home)
    assert host_save(home, PAGE, "# queued\n", "act-q", offline).state == "pending"

    def no_bodies(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("save_base read whole queue entries")

    monkeypatch.setattr(nh, "_read_entries", no_bodies)
    base = nh.save_base(home, PAGE, runner=nh.GitRunner(home))
    assert [(a, d) for a, _s, d in base.queued] == [("act-q", sha("# queued\n"))]


def _failing_fsync(monkeypatch: pytest.MonkeyPatch, suffix: str) -> None:
    sync = os.fsync

    def fail(fd: int) -> None:
        if os.readlink(f"/proc/self/fd/{fd}").endswith(suffix):
            raise OSError(errno.EIO, "injected sync failure")
        sync(fd)

    monkeypatch.setattr(os, "fsync", fail)


def test_a_visible_entry_whose_sync_failed_is_reported_as_queued_not_lost(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home, runner = enrolled_home(tmp_path)
    with monkeypatch.context() as m:
        _failing_fsync(m, "/lens/queue")
        first = host_save(home, PAGE, "# Plan A\n\nqueued, not synced\n", "act-sync", _offline(home))
    assert first.state == "pending" and "could not be synced" in first.reason, first
    assert len(names(home, "queue")) == 1, "the entry is visible"
    [later] = nh.capture_pending(home, runner=runner)
    assert later.state == "recorded"


def test_a_failure_before_the_entry_is_visible_is_not_queued(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home, runner = enrolled_home(tmp_path)
    with monkeypatch.context() as m:
        _failing_fsync(m, ".tmp")
        refused = host_save(home, PAGE, "# Plan A\n\nnever queued\n", "act-tmp", runner)
    assert refused.state == "not_queued" and "could not be queued" in refused.reason
    assert names(home, "queue") == [] and names(home, "tmp") == []
    assert nh.capture_pending(home, runner=runner) == []


# group 3: a receipt is the whole line, synced; partial and unknown stay report-only


def _torn_ledger_write(monkeypatch: pytest.MonkeyPatch, keep: int) -> None:
    write = os.write

    def torn(fd: int, data: Any) -> int:
        if os.readlink(f"/proc/self/fd/{fd}").endswith("/lens/ledger.jsonl"):
            write(fd, bytes(data)[:keep])
            raise OSError(errno.EIO, "the disk failed mid-write")
        return write(fd, data)

    monkeypatch.setattr(os, "write", torn)


@pytest.mark.parametrize("keep", [1, 40, "all_but_newline"])
def test_a_torn_receipt_is_partial_and_never_swallows_the_next_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, keep: Any
) -> None:
    home, runner = enrolled_home(tmp_path)
    ledger = home / fx.GIT_DIR / "lens" / "ledger.jsonl"
    with monkeypatch.context() as m:
        if keep == "all_but_newline":
            write = os.write

            def no_newline(fd: int, data: Any) -> int:
                if os.readlink(f"/proc/self/fd/{fd}").endswith("/lens/ledger.jsonl"):
                    write(fd, bytes(data).rstrip(b"\n"))
                    raise OSError(errno.EIO, "the disk failed before the newline")
                return write(fd, data)

            m.setattr(os, "write", no_newline)
        else:
            _torn_ledger_write(m, keep)
        first = host_save(home, PAGE, "# Plan A\n\ntorn receipt\n", "act-torn", runner)
    assert first.state == "partial", first
    left = survivors(home)
    assert len(left["evidence"]) == 1 and len(left["queue"]) == 1 and left["saves"] == []
    assert not ledger.read_bytes().endswith(b"\n"), "the torn line is still there"
    second = host_save(home, "docs/b.md", "# Doc B\n\nthe next receipt\n", "act-next", runner)
    assert second.state == "recorded", second
    assert [line["action_id"] for line in save_lines(home)] == (
        ["act-torn", "act-next"] if keep == "all_but_newline" else ["act-next"]
    ), "the next receipt is its own whole line"
    assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["partial"], "report-only"
    assert host_save(home, PAGE, "# Plan A\n\ntorn receipt\n", "act-torn", runner).state == "partial"
    assert host_save(home, "docs/b.md", "# Doc B\n\nthe next receipt\n", "act-next", runner) == second
    assert len(survivors(home)["evidence"]) == 1, "the evidence of the torn close is kept"


def test_a_receipt_whose_sync_failed_stays_partial_after_the_disk_recovers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, runner = enrolled_home(tmp_path)
    lock = fx.hold_index_lock(home)
    assert host_save(home, PAGE, "# Plan A\n\nunsynced receipt\n", "act-unsynced", runner).state == "pending"
    base_b = nh.save_base(home, PAGE, runner=runner)
    assert [a for a, _s, _d in base_b.queued] == ["act-unsynced"]
    assert host_save(home, PAGE, "# Plan A\n\nthe newer save\n", "act-newer", runner, base=base_b).state == "pending"
    lock.unlink()
    with monkeypatch.context() as m:
        _failing_fsync(m, "/lens/ledger.jsonl")
        first, newer = nh.capture_pending(home, runner=runner)
    assert first.state == "partial", first
    assert newer.state == "pending" and "order unproved" in newer.reason, "an unconfirmed receipt proves no predecessor"
    for _again in range(2):  # the disk works again: still report-only, never upgraded
        assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["partial", "pending"]
        assert host_save(home, PAGE, "# Plan A\n\nunsynced receipt\n", "act-unsynced", runner).state == "partial"
    left = survivors(home)
    assert len(left["evidence"]) == 1 and len(left["queue"]) == 2
    assert [line["action_id"] for line in save_lines(home)] == ["act-unsynced"], "readable, yet not a confirmed close"


# --- Reviewer's hold at 04a7ad03 -----------------------------------------------------------------------


def _competitor_first(monkeypatch: pytest.MonkeyPatch, home: Path, runner: Any) -> list[Any]:
    """Another publisher drains the queue just before this caller takes the publication exclusion."""
    original = nh._exclusion
    competing: list[Any] = []

    def late(repo: Any) -> Any:
        monkeypatch.setattr(nh, "_exclusion", original)
        competing.extend(nh.capture_pending(home, runner=runner))
        return original(repo)

    monkeypatch.setattr(nh, "_exclusion", late)
    return competing


def test_a_changed_byte_save_closed_by_another_publisher_returns_the_original_receipt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, runner = enrolled_home(tmp_path)
    competing = _competitor_first(monkeypatch, home, runner)
    first = host_save(home, PAGE, "# Plan A\n\nchanged bytes\n", "act-changed", runner)
    assert [o.state for o in competing] == ["recorded"]
    assert first == competing[0], "the original receipt, never a second publication"
    assert len(save_lines(home)) == 1 and fx.commit_count(home) == 2


def test_a_stale_drain_snapshot_never_publishes_twice(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home, runner = enrolled_home(tmp_path)
    lock = fx.hold_index_lock(home)
    assert host_save(home, PAGE, "# Plan A\n\nqueued\n", "act-stale", runner).state == "pending"
    lock.unlink()
    competing = _competitor_first(monkeypatch, home, runner)
    mine = nh.capture_pending(home, runner=runner)
    assert [o.state for o in competing] == ["recorded"]
    assert all(o.state == "recorded" and o.commit == competing[0].commit for o in mine), mine
    assert len(save_lines(home)) == 1 and fx.commit_count(home) == 2


@pytest.mark.parametrize("when", ["after_build", "at_the_ledger_close"])
def test_a_home_replaced_by_a_copy_never_receives_the_publication(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, when: str
) -> None:
    home, runner = enrolled_home(tmp_path)
    parked = tmp_path / "parked-original"
    baseline = fx.branch_tip(home)

    def replace() -> None:
        home.rename(parked)
        shutil.copytree(parked, home, symlinks=True)

    if when == "after_build":
        done: list[bool] = []

        def after(sub: str, _args: tuple[str, ...]) -> None:
            if sub == "commit-tree" and not done:
                done.append(True)
                replace()

        outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", "act-home", fx.InterceptingRunner(runner, after=after))
        assert outcome.state == "pending" and "replaced" in outcome.reason, outcome
        assert (fx.branch_tip(parked), save_lines(parked), fx.branch_tip(home)) == (baseline, [], baseline)
        return
    original = nh._append_ledger
    copied: dict[str, Any] = {}

    def late(*args: Any, **kwargs: Any) -> Any:
        replace()  # after the ref moved: the copy holds that state, and nothing of Lens's reaches it after
        copied.update(tip=fx.branch_tip(home), snapshot=fx.tree_snapshot(home / fx.GIT_DIR))
        return original(*args, **kwargs)

    monkeypatch.setattr(nh, "_append_ledger", late)
    outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", "act-home", runner)
    assert fx.branch_tip(home) == copied["tip"] and save_lines(home) == [], "the copy is never written"
    assert fx.tree_snapshot(home / fx.GIT_DIR) == copied["snapshot"]
    [line] = save_lines(parked)
    assert line["commit"] == fx.branch_tip(parked) == outcome.commit, "the receipt closes where the ref moved"
    assert fx.index_rows(parked, PAGE)[0][2] == fx.blob_id_at(parked, outcome.commit, PAGE)


def test_an_offline_base_never_adopts_an_unconfirmed_receipt_among_closed_ones(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, runner = enrolled_home(tmp_path)
    baseline = fx.branch_tip(home)
    with monkeypatch.context() as m:
        _failing_fsync(m, "/lens/ledger.jsonl")
        assert host_save(home, PAGE, "# Plan A\n\nunconfirmed\n", "act-a", runner).state == "partial"
    for n in range(2):
        assert host_save(home, "docs/b.md", f"# Doc B {n}\n", f"act-b{n}", runner).state == "recorded"
    for _parse in range(3):  # whatever Python does with the objects of earlier parses
        offline = nh.save_base(home, PAGE, runner=_offline(home))
        assert (offline.tip, offline.entry) == (baseline, ("100644", fx.blob_id_at(home, baseline, PAGE)))


@pytest.mark.parametrize("case", ["deletion_published", "index_unreadable"])
def test_a_partial_report_claims_only_what_the_index_proves(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    home, runner = enrolled_home(tmp_path)

    def die(*_args: Any, **_kwargs: Any) -> None:
        raise fx.SimulatedCrash("died before the ledger close")

    with monkeypatch.context() as m:
        m.setattr(nh, "_append_ledger", die)
        with pytest.raises(fx.SimulatedCrash):
            if case == "deletion_published":
                host_save(home, "docs/b.md", None, "act-gone", runner)
            else:
                host_save(home, PAGE, "# Plan A\n\nsaved\n", "act-gone", runner)
    reporter: Any = runner
    if case == "index_unreadable":
        reporter = fx.failing_at(runner, "ls-files", lambda: nh.GitFailed("the index cannot be read"))
    [report] = nh.capture_pending(home, runner=reporter)
    assert report.state == "partial" and report.commit == fx.branch_tip(home)
    assert "earlier version" not in report.reason, report.reason
    assert report.commit in report.reason and "not confirmed" in report.reason


# --- Reviewer's hold at a6166f33 -----------------------------------------------------------------------


def _drain_right_after_admission(monkeypatch: pytest.MonkeyPatch, home: Path, then: Any = None) -> list[Any]:
    """Another publisher closes the entry the moment it is admitted, before its caller takes the exclusion."""
    admit = nh._admit
    closed: list[Any] = []

    def drained(*args: Any, **kwargs: Any) -> Any:
        result = admit(*args, **kwargs)
        closed.extend(nh.capture_pending(home, runner=nh.GitRunner(home)))
        if then is not None:
            then()
        return result

    monkeypatch.setattr(nh, "_admit", drained)
    return closed


@pytest.mark.parametrize("after", ["nothing", "rewound", "git_unavailable"])
def test_an_admitted_save_closed_by_another_publisher_is_resolved_by_one_rule(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, after: str
) -> None:
    home, _runner = enrolled_home(tmp_path)
    baseline = fx.branch_tip(home)
    origin = nh.GitRunner(home)
    then = {
        "nothing": None,
        "rewound": lambda: fx.rewind_main(home, baseline),
        "git_unavailable": lambda: setattr(origin, "git", None),
    }[after]
    closed = _drain_right_after_admission(monkeypatch, home, then)
    result = host_save(home, PAGE, "# Plan A\n\nsaved once\n", "act-once", origin)
    assert [o.state for o in closed] == ["recorded"]
    if after == "nothing":
        assert result == closed[0], "the original receipt"
    elif after == "rewound":
        assert result.state == "unknown" and "no longer on main" in result.reason, result
    else:
        assert result.state == "pending" and "cannot be checked" in result.reason, result
    assert len(save_lines(home)) == 1 and names(home, "queue") == []


def test_a_save_closed_before_the_exclusion_and_then_rewound_is_not_recorded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, runner = enrolled_home(tmp_path)
    baseline = fx.branch_tip(home)
    original = nh._exclusion

    def late(repo: Any) -> Any:
        monkeypatch.setattr(nh, "_exclusion", original)
        nh.capture_pending(home, runner=runner)
        fx.rewind_main(home, baseline)
        return original(repo)

    monkeypatch.setattr(nh, "_exclusion", late)
    result = host_save(home, PAGE, "# Plan A\n\nchanged\n", "act-rewound", runner)
    assert result.state == "unknown" and "no longer on main" in result.reason, result


def test_the_private_index_is_changed_and_read_in_the_same_folder(tmp_path: Path) -> None:
    home, runner = enrolled_home(tmp_path)
    ops = home / fx.GIT_DIR / "lens" / "ops"
    seen = [0]

    def swap_ops(sub: str, _args: tuple[str, ...]) -> None:
        if sub == "update-index":
            seen[0] += 1
            if seen[0] == 2:  # the copy of git's index is about to get the page's row
                ops.rename(ops.with_name("ops-moved"))
                ops.mkdir()

    outcome = host_save(home, PAGE, "# Plan A\n\nsaved\n", "act-ops", fx.InterceptingRunner(runner, before=swap_ops))
    assert seen[0] >= 2
    assert outcome.state == "recorded", outcome
    assert fx.index_rows(home, PAGE) == [("0", "100644", fx.blob_id_at(home, outcome.commit, PAGE))], (
        "the published index carries the page's new row"
    )
