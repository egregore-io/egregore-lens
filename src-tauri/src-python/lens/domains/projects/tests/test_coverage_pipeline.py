"""A real Board merge, two C45 guides, and immutable release evidence."""
from __future__ import annotations

from hashlib import sha256
import json

import pytest

from lens.domains.board import store
from lens.domains.projects.page_coverage import record_assessment
from lens.domains.projects.tests.test_coverage_sources import _commit, _git
from lens.domains.projects.tests.test_nerve_pages import _ok, project  # noqa: F401
from lens.domains.projects.tests.test_page_coverage import _read, guides  # noqa: F401


def test_merge_to_paragraph_and_revert_preserves_the_old_release(project, guides, tmp_path):
    root = tmp_path / "source"
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    _commit(root, "base", "base")
    _git(root, "checkout", "-qb", "identity")
    _commit(root, "identity", "Preserve author identity")
    _git(root, "checkout", "-q", "main")
    _git(root, "merge", "-q", "--no-ff", "identity", "-m", "Land author identity")
    merged = _git(root, "rev-parse", "HEAD")
    later = _commit(root, "unrelated", "Unrelated main work")
    detail = _ok("projects.add_project_resource", {
        "project_id": project, "kind": "repo", "label": "Source",
        "path": str(root), "uri": root.as_uri(),
    })
    repository = next(r["id"] for r in detail["resources"] if r["label"] == "Source")
    ticket = store.create_item(title="Preserve author identity", project_id=project)
    receipt = store.add_link(from_id=ticket["id"], kind="implemented_in", to_type="merge_commit",
                             to_ref=merged, expected_project_id=project)
    mock = tmp_path / "identity-v1.html"
    mock.write_text("<p>Track the author.</p>")
    digest = sha256(mock.read_bytes()).hexdigest()
    design = store.add_link(
        from_id=ticket["id"], kind="documented_by", to_type="document", to_ref=str(mock),
        to_version="v1", metadata={"docKind": "mockup", "approved": True, "sourceHash": digest},
        expected_project_id=project,
    )
    design_proof = {"kind": "approved_mockup", "ref": f"link:{design['id']}",
                    "version": "v1", "sha256": digest}
    for guide in guides:
        assert guide["commit"] != merged
        guide["blocks"][0]["evidence"] = [{"kind": "commit", "ref": merged}]
    user, developer = guides
    user["blocks"][0]["evidence"].append(design_proof)
    source = dict(project_id=project, ticket_id=ticket["id"], repository_id=repository,
                  feature="Identity", operation_id="publish", release="1", commit=merged)
    # A real main commit with no Board receipt cannot replace the linked one.
    with pytest.raises(ValueError):
        record_assessment(**{**source, "commit": later}, guides=guides)
    assert not _read(project)["rows"]

    assert record_assessment(**source, guides=guides) == "publish"
    assert record_assessment(**source, guides=guides) == "publish"
    report = _read(project, release="1")
    assert report["counts"]["covered"] == report["counts"]["merged"] == 1
    row, = report["rows"]
    assert row["ticket_id"] == ticket["id"] and row["ticket_ref"] == ticket["ref"]
    assert row["repository_id"] == repository and row["commit"] == merged
    assert design_proof in row["evidence"]
    assert str(mock) not in json.dumps(report)
    assert {g["audience"] for g in row["guides"]} == {"user", "developer"}
    for guide in (user, developer):
        result, = _read(project, kind="docs", slug=guide["slug"], commit=guide["commit"],
                        sha256=guide["sha256"])["rows"]
        pinned = next(g for g in result["guides"] if g["slug"] == guide["slug"])
        block, = pinned["blocks"]
        assert block["sha256"] == guide["blocks"][0]["sha256"]
        assert block["start_line"] == block["end_line"] == 3
        assert any(e["kind"] == "commit" and e["ref"] == merged for e in block["evidence"])
        assert (design_proof in block["evidence"]) == (guide is user)

    _git(root, "revert", "--no-edit", "-m", "1", merged)
    reverted = _git(root, "rev-parse", "HEAD")
    next_release = {**source, "operation_id": "withdraw", "release": "2"}
    with pytest.raises(ValueError, match="reverted merge"):
        record_assessment(**next_release, guides=guides)
    record_assessment(**next_release, guides=[], exemption_reason="Reverted on main.")
    withdrawn, = _read(project, release="2")["rows"]
    assert withdrawn["state"] == "exempt"
    assert any(e["kind"] == "reverted_by" and e["ref"] == reverted for e in withdrawn["evidence"])

    store.remove_link(item_id=ticket["id"], link_id=receipt["id"])
    with pytest.raises(ValueError, match="active Board merge"):
        record_assessment(**{**source, "operation_id": "missing", "release": "3"}, guides=[])
    assert _read(project, release="1")["rows"] == report["rows"]
    assert _read(project, release="2")["rows"] == [withdrawn]
