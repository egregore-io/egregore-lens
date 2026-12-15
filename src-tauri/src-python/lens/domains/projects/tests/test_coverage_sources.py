"""On-demand Board receipts against genuine, disposable Git histories."""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
from pathlib import Path

import pytest

from lens.domains.projects.coverage_sources import discover_coverage_sources, verify_source
from lens.stores.board_schema import _DDL_STATEMENTS


def _git(root: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=root, check=True, text=True, capture_output=True,
        env={"PATH": os.environ["PATH"], "HOME": str(root.parent), "GIT_CONFIG_NOSYSTEM": "1",
             "GIT_AUTHOR_NAME": "Fixture", "GIT_COMMITTER_NAME": "Fixture",
             "GIT_AUTHOR_EMAIL": "fixture@example.test", "GIT_COMMITTER_EMAIL": "fixture@example.test"},
    ).stdout.strip()


def _commit(root: Path, filename: str, message: str) -> str:
    (root / filename).write_text(message)
    _git(root, "add", filename)
    _git(root, "commit", "-qm", message)
    return _git(root, "rev-parse", "HEAD")


def _link(db, key, kind, target, ref, *, source="ticket", version=None, meta=None, state="active"):
    db.execute(
        """INSERT INTO board_links
           (id, from_id, kind, to_type, to_ref, to_version, metadata_json, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)""",
        (key, source, kind, target, ref, version, json.dumps(meta or {}), state),
    )


@pytest.fixture
def receipt(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    _commit(root, "base", "base")
    _git(root, "checkout", "-qb", "work")
    _commit(root, "feature", "feature")
    _git(root, "checkout", "-q", "main")
    _git(root, "merge", "-q", "--no-ff", "work", "-m", "land change")
    oid = _git(root, "rev-parse", "HEAD")
    _commit(root, "unrelated", "later main work")
    db = sqlite3.connect(":memory:")
    for ddl in _DDL_STATEMENTS:
        if any(f"CREATE TABLE IF NOT EXISTS {table} (" in ddl
               for table in ("board_items", "board_links", "board_aliases")):
            db.execute(ddl)
    db.execute("CREATE TABLE project_resources(id, project_id, kind, path, role, metadata_json)")
    db.execute("INSERT INTO project_resources VALUES ('r','p','repo',?,'workspace','{}')", (str(root),))
    for item, project, kind, alias in [("ticket", "p", "ticket", "T-42"), ("decision", "p", "decision", "D-9"),
                                      ("foreign", "other", "decision", "D-3")]:
        db.execute(
            "INSERT INTO board_items(id, type, title, project_id, created_at, updated_at) VALUES (?,?,?, ?,0,0)",
            (item, kind, "Real title", project),
        )
        db.execute("INSERT INTO board_aliases VALUES (?,?,?,1,?,0)",
                   ("lens.project:" + project, alias, item, "legacy_" + kind))
    _link(db, "merge", "implemented_in", "merge_commit", oid)
    try:
        yield db, root, oid
    finally:
        db.close()


def _verify(db, oid, **overrides):
    return verify_source(db, **({"project_id": "p", "repository_id": "r", "ticket_id": "ticket",
                                 "commit": oid} | overrides))


def _discover(db):
    return discover_coverage_sources(db, project_id="p", ticket_id="ticket")[0]


def test_real_merge_receipt_is_read_only_scoped_and_redacted(receipt):
    db, root, oid = receipt
    _link(db, "design", "documented_by", "document", "/private/mock.html", version="v8",
          meta={"docKind": "mockup", "approved": True, "sourceHash": "a" * 64, "note": "private body"})
    _link(db, "old", "documented_by", "document", "stale", state="superseded")
    _link(db, "approval", "decides", "item", "ticket", source="decision")
    _link(db, "foreign", "decides", "item", "ticket", source="foreign")
    _link(db, "guide", "documented_by", "document", "guide", version="v2")
    _link(db, "build", "built_by", "build_run", "B-2")
    db.execute("PRAGMA query_only = ON")
    before = db.total_changes
    _git(root, "checkout", "-q", "work")
    (root / "dirty").write_text("never touched")
    _git(root, "add", "dirty")
    index = (root / ".git/index").read_bytes()
    refs = _git(root, "show-ref")
    proof = _verify(db, oid)
    assert proof["ticket_ref"] == "T-42" and proof["title"] == "Real title"
    assert proof["reverted_by"] is None
    assert {(e["kind"], e["ref"]) for e in proof["evidence"]} == {
        ("commit", oid), ("approved_mockup", "link:design"), ("decision", "D-9"),
        ("document", "guide"), ("build_run", "B-2"),
    }
    design = next(e for e in proof["evidence"] if e["kind"] == "approved_mockup")
    assert design["sha256"] == "a" * 64 and design["version"] == "v8"
    assert "private" not in json.dumps(proof)
    assert _discover(db)["state"] == "verified"
    assert db.total_changes == before
    assert (root / ".git/index").read_bytes() == index
    assert _git(root, "show-ref") == refs


def test_exact_active_link_required(receipt):
    db, _, oid = receipt
    for override in ({"ticket_id": "decision"}, {"project_id": "other"}, {"repository_id": "absent"},
                     {"commit": oid[:8]}, {"commit": oid.upper()}, {"commit": "main"}):
        with pytest.raises(ValueError):
            _verify(db, oid, **override)
    for state in ("pruned", "superseded"):
        db.execute("UPDATE board_links SET state=?", (state,))
        assert _discover(db)["state"] == "removed_link"
        with pytest.raises(ValueError):
            _verify(db, oid)
    db.execute("UPDATE board_links SET state='active',to_type='commit'")
    assert _discover(db)["state"] == "missing_evidence"
    with pytest.raises(ValueError):
        _verify(db, oid)


@pytest.mark.parametrize("change", ["project_id='other'", "role='internal'", "kind='folder'",
                                     "metadata_json='{\"lens_internal\":true}'", "path=path||'/missing'"])
def test_reject_unlinked_or_internal_repository(receipt, change):
    db, _, oid = receipt
    db.execute("UPDATE project_resources SET " + change)
    with pytest.raises(ValueError):
        _verify(db, oid)


def test_never_infer_main_from_head_or_board_label(receipt):
    db, root, _ = receipt
    _git(root, "checkout", "-qb", "unmerged")
    side = _commit(root, "side", "side work")
    tree = _git(root, "rev-parse", "HEAD^{tree}")
    for oid in (side, tree, "b" * 40):
        db.execute("UPDATE board_links SET to_ref=?", (oid,))
        with pytest.raises(ValueError):
            _verify(db, oid)
        assert _discover(db)["state"] == "missing_evidence"


def test_discovery_requires_disambiguation_for_two_matching_repositories(receipt):
    db, root, oid = receipt
    clone = root.parent / "clone"
    _git(root, "clone", "-q", "--no-local", str(root), str(clone))
    db.execute("INSERT INTO project_resources VALUES ('clone','p','repo',?,'workspace','{}')", (str(clone),))
    assert _discover(db)["state"] == "ambiguous_repository"
    result = discover_coverage_sources(db, project_id="p", repository_id="clone")
    assert result[0]["repository_id"] == "clone" and result[0]["commit"] == oid


def test_canonical_revert_requires_inverse_tree_delta_and_can_be_undone(receipt):
    db, root, oid = receipt
    _commit(root, "unrelated", f"Revert feature\n\nThis reverts commit {oid}.")
    assert _verify(db, oid)["reverted_by"] is None
    _git(root, "revert", "--no-edit", "-m", "1", oid)
    undo = _git(root, "rev-parse", "HEAD")
    assert _verify(db, oid)["reverted_by"] == undo
    assert _discover(db)["state"] == "reverted"
    _git(root, "revert", "--no-edit", undo)
    assert _verify(db, oid)["reverted_by"] is None
    assert _discover(db)["state"] == "verified"
