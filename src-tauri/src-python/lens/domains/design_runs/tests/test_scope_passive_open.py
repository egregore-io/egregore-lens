# Timber's T-1561 gate probe (HOLD 4872b1821), kept as a regression test: opening a board without
# editing must not change its approval scope; an actual edit changes it at once.
from lens.domains.design_runs.tests.test_approval import *  # noqa: F401,F403
from lens.domains.design_runs.tests.test_approval import approval, call, fixtures, runs, store  # noqa: F401


def test_open_passive(store):  # noqa: F811
    root = store["tmp"] / "nexus-mockups"
    fixtures.publish_fixture(root)
    manifest = str(root / runs.MANIFEST)
    first = approval.scope(manifest, 'c3', write=True)
    from lens.domains.comments.review import open_review
    from lens.schemas.reviews import ReviewOpenArgs
    open_review(ReviewOpenArgs(path=str(root / "revisions/c3/agents.html")))
    second = approval.scope(manifest, 'c3', write=False)
    print(first, second)
    assert first['sourceHash'] == second['sourceHash']


def test_edit_after_passive_open_changes_scope_at_once(store):  # noqa: F811
    root = store["tmp"] / "nexus-mockups"
    fixtures.publish_fixture(root)
    manifest = str(root / runs.MANIFEST)
    agents = str(root / "revisions/c3/agents.html")
    call("open", path=agents)
    opened = approval.scope(manifest, "c3", write=False)
    edit = {"key": "html:0.0", "page": 1, "before": "Agents", "after": "Team",
            "anchor": {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.1, "page": 1}}
    call("edit", path=agents, version=1, edits=[edit], author={"id": "user", "label": "Owner"})
    assert approval.scope(manifest, "c3", write=False)["sourceHash"] != opened["sourceHash"]
