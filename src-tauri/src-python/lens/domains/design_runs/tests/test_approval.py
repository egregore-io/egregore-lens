"""T-1561 6.1: an approval names one immutable scope that a later edit or a fork cannot borrow."""

import json
import os

from lens.domains.comments.tests.test_comment_admission import _FakeHandle, run, store  # noqa: F401
from lens.domains.comments.tests.test_file_reviews import call
from lens.domains.design_runs import approval, branch, fixtures
from lens.domains.design_runs import manifest as runs


def test_scope_is_exact_immutable_and_not_borrowable(store):  # noqa: F811
    root = store["tmp"] / "nexus-mockups"
    fixtures.publish_fixture(root)
    manifest = str(root / runs.MANIFEST)
    first = approval.scope(manifest, "c3", write=True)
    body = json.loads(open(first["path"]).read())
    assert body["revision"] == "c3" and first["boards"] == 14 and body["boards"][0]["reviewVersion"] == 1
    assert not os.stat(first["path"]).st_mode & 0o222
    # Same state, same scope; nothing new is written.
    assert approval.scope(manifest, "c3", write=False) == {**first, "written": False}
    assert approval.revision_of(first["path"]) == "c3"
    # A later text edit makes a new review version and therefore a different scope.
    agents = str(root / "revisions/c3/agents.html")
    call("open", path=agents)
    edit = {"key": "html:0.0", "page": 1, "before": "Agents", "after": "Team",
            "anchor": {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.1, "page": 1}}
    call("edit", path=agents, version=1, edits=[edit], author={"id": "user", "label": "Owner"})
    assert approval.scope(manifest, "c3", write=False)["sourceHash"] != first["sourceHash"]
    # A fork is another revision: its scope never names c3.
    made = branch.branch(manifest, "c3", "Quiet rail", runs.read(root)["generation"])
    fork = approval.scope(manifest, made["revision"], write=False)
    assert fork["revision"] != "c3" and fork["sourceHash"] != first["sourceHash"]
