"""4.1: branch from a historical revision (C47 R4)."""

import json

from lens.domains.comments.tests.test_comment_admission import _FakeHandle, run, store  # noqa: F401
from lens.domains.comments.tests.test_file_reviews import call, note
from lens.domains.design_runs import fixtures
from lens.domains.design_runs import manifest as runs


def _hashes(root, rid):
    return {p.relative_to(root).as_posix(): runs.sha256_file(p) for p in sorted((root / "revisions" / rid).iterdir())
            if p.is_file() and not p.name.endswith(".review.json")}


def test_fork_c2_after_c3_keeps_originals_feedback_and_current_text(store):  # noqa: F811
    from lens.domains.comments.service import CommentsService
    from lens.schemas.reviews import DesignRunBranchArgs

    root = store["tmp"] / "nexus-mockups"
    fixtures.publish_fixture(root)
    agents = str(root / "revisions/c2/agents.html")
    call("open", path=agents)
    edit = {"key": "html:0.0", "page": 1, "before": "Agents", "after": "Your agents",
            "anchor": {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.1, "page": 1}}
    call("edit", path=agents, version=1, edits=[edit], author={"id": "user", "label": "Director"})
    note(agents, body="Keep the agent name prominent")
    before_c2, before_c3 = _hashes(root, "c2"), _hashes(root, "c3")

    out = run(CommentsService().design_run_branch(
        DesignRunBranchArgs(path=str(root / runs.MANIFEST), from_revision="c2", name="Quiet rail", expected_generation=2),
        _FakeHandle()))

    m = runs.read(root)
    d1 = next(r for r in m["revisions"] if r["id"] == out.created)
    direction = next(d for d in m["directions"] if d["id"] == d1["direction"])
    # Ancestry: a fresh direction D whose first revision's parent is exactly C2, at review revision 2.
    assert (d1["label"], d1["parent"], d1["title"], direction["letter"]) == ("D1", "c2", "From C2", "D")
    assert direction["from"] == {"revision": "c2", "reviewVersions": {"revisions/c2/agents.html": 2}}
    # Originals unchanged; same bytes copied, review sidecars never copied.
    assert _hashes(root, "c2") == before_c2 and _hashes(root, "c3") == before_c3
    assert sorted(h for h in _hashes(root, out.created).values()) == sorted(before_c2.values())
    assert not list((root / "revisions" / out.created).glob("*.review.json"))
    # Independent feedback: the branch starts from the current text and carries no notes.
    branched = call("open", path=str(root / f"revisions/{out.created}/agents.html"))
    assert branched.versions[-1].texts.get("html:0.0") == "Your agents"
    assert branched.marks == []
    assert len(call("open", path=agents).marks) == 1
    # Reload: the run reads back from disk with the branch and its lineage.
    assert runs.open_run(root)["manifest"]["generation"] == 3
    assert json.loads((root / runs.MANIFEST).read_text())["order"][-1] == out.created
