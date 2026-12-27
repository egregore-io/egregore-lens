"""a plain mock-up folder opens in the Mock-ups design, derived at read time, never written."""

import json
import os
from pathlib import Path

import pytest

from lens.domains.design_runs import fixtures, folder
from lens.domains.design_runs import manifest as runs


def _page(path: Path, title: str | None, body: str = "") -> None:
    head = f"<title>{title}</title>" if title is not None else ""
    path.write_text(f"<!doctype html><html><head>{head}</head><body>{body}</body></html>", "utf-8")


def _snapshot(root: Path) -> dict[str, tuple[int, int]]:
    return {str(p.relative_to(root)): (p.stat().st_mtime_ns, p.stat().st_size) for p in sorted(root.rglob("*"))}


def _revs(read: dict) -> dict[str, dict]:
    return {r["id"]: r for r in read["manifest"]["revisions"]}


@pytest.fixture
def versions(tmp_path):
    root = tmp_path / "peek-mockups"
    root.mkdir()
    _page(root / "peek.html", "Shared peeks · v1")
    _page(root / "peek-v2.html", "Shared peeks · v2")
    _page(root / "peek-v3.html", "Shared peeks · Quiet rail")
    _page(root / "peek-v2-edit-1.html", "Shared peeks · v2")
    _page(root / "board-v1.html", None)
    (root / "notes.md").write_text("notes", "utf-8")
    (root / ".mockup-owner").write_text("orator\n", "utf-8")
    return root


def test_versions_and_an_edit_derive_from_filenames(versions):
    read = runs.open_run(versions / "peek-v2.html")
    m = read["manifest"]
    assert read["derived"] is True and read["root"] == str(versions)
    # Pages in filename order: board before peek; letters follow.
    assert [(d["letter"], d["name"]) for d in m["directions"]] == [("A", "Board"), ("B", "Shared peeks")]
    assert m["order"] == ["board-v1", "peek", "peek-v2", "peek-v2-edit-1", "peek-v3"]
    revs = _revs(read)
    # an edit sits under the version it came from ("edit 1", B2e1); revision 3 keeps its number.
    assert [revs[r]["label"] for r in m["order"]] == ["A1", "B1", "B2", "B2e1", "B3"]
    assert revs["peek-v2-edit-1"]["title"] == "edit 1"
    assert revs["peek-v2-edit-1"]["edit"] == {"of": "peek-v2", "number": 1}
    assert "edit" not in revs["peek-v3"]
    # Lineage only from suffixes: revision 2 after the plain page, the edit from revision 2, revision 3 after revision 2 (not the edit).
    assert {r: revs[r]["parent"] for r in m["order"]} == {
        "board-v1": None, "peek": None, "peek-v2": "peek", "peek-v2-edit-1": "peek-v2", "peek-v3": "peek-v2"}
    # Titles: the page's <title>, else its version.
    assert revs["peek-v3"]["title"] == "Shared peeks · Quiet rail"
    assert revs["peek-v2"]["title"] == "v2"
    # Each board is the folder's own file (review and approval keys are the file path), at both sizes.
    assert {b["entry"] for b in revs["peek-v2"]["boards"]} == {"peek-v2.html"}
    assert {b["viewport"] for b in revs["peek-v2"]["boards"]} == {"desktop", "phone"}
    # Hashes are computed as a manifest's are; the opened page is the selection and the default.
    assert revs["peek-v2"]["files"] == {"peek-v2.html": runs.sha256_file(versions / "peek-v2.html")}
    assert read["board"] == {"revision": "peek-v2", "screen": "page", "state": "default", "viewport": "desktop"}
    assert m["default"]["revision"] == "peek-v2"
    assert read["broken"] == {}
    runs.validate(m, versions, folder=True)


def test_the_folder_itself_opens_at_its_first_pages_newest_version(versions):
    read = runs.open_run(versions)
    assert read["board"] is None and read["manifest"]["default"]["revision"] == "board-v1"
    # A link to the folder's manifest path (the list's entry) opens the same read, writing nothing.
    by_link = runs.open_run(versions / runs.MANIFEST)
    assert by_link["manifest"] == read["manifest"]


def test_the_generation_changes_only_when_a_page_does(versions):
    one = runs.open_run(versions)["manifest"]["generation"]
    assert runs.open_run(versions)["manifest"]["generation"] == one
    _page(versions / "peek-v4.html", "Shared peeks · v4")
    assert runs.open_run(versions)["manifest"]["generation"] != one


def test_index_and_menu_are_not_boards_but_can_label_pages(tmp_path):
    root = tmp_path / "jira-mockups"
    root.mkdir()
    _page(root / "index.html", "T-1733 Jira mock-ups",
          "<a href='connect-v1.html'>Connect Jira</a><a href='jira-v1.html#x'>Section</a><a href='jira-v1.html'>jira-v1.html</a>")
    _page(root / "menu.html", "Menu")
    _page(root / "connect-v1.html", None)
    _page(root / "jira-v1.html", "T-1733 Jira connect v1")
    read = runs.open_run(root / "index.html")
    m = read["manifest"]
    assert m["title"] == "T-1733 Jira mock-ups"
    assert m["order"] == ["connect-v1", "jira-v1"]
    # A page with no <title> takes the index's link text; a <title> wins, minus its version.
    assert [d["name"] for d in m["directions"]] == ["Connect Jira", "T-1733 Jira connect"]
    assert read["board"] is None


def test_a_folder_of_only_an_index_shows_it(tmp_path):
    root = tmp_path / "solo-mockups"
    root.mkdir()
    _page(root / "index.html", "Solo")
    assert runs.open_run(root / "index.html")["manifest"]["order"] == ["index"]


def test_a_single_loose_file_opens_as_one_board(tmp_path):
    root = tmp_path / "mockups"
    root.mkdir()
    _page(root / "settings.html", "Settings · Lens")
    read = runs.open_run(root / "settings.html")
    assert [r["label"] for r in read["manifest"]["revisions"]] == ["A1"]
    assert read["manifest"]["directions"][0]["name"] == "Settings · Lens"
    assert read["board"]["revision"] == "settings"


def test_an_explicit_manifest_wins(tmp_path):
    root = tmp_path / "nexus-mockups"
    fixtures.publish_fixture(root)
    _page(root / "extra-v1.html", "Extra")
    read = runs.open_run(root / "extra-v1.html")
    assert "derived" not in read and read["manifest"]["generation"] == 2
    assert [r["label"] for r in read["manifest"]["revisions"]] == ["A1", "B1", "C1", "C2", "C3"]


def test_nothing_is_written(versions, tmp_path):
    before = _snapshot(versions)
    for target in (versions, versions / "peek-v3.html", versions / runs.MANIFEST, versions / "peek-v2-edit-1.html"):
        runs.open_run(target)
    assert _snapshot(versions) == before
    assert not (versions / runs.MANIFEST).exists() and not (versions / runs.STATE_DIR).exists()
    # Approval scopes and branches need a published manifest: they refuse rather than write.
    from lens.domains.design_runs import branch
    with pytest.raises(runs.RunError):
        branch.branch(str(versions / runs.MANIFEST), "peek-v2", "Quiet", 1)
    assert _snapshot(versions) == before


def test_what_is_not_a_folder_of_pages_stays_unopened(tmp_path):
    empty = tmp_path / "empty-mockups"
    empty.mkdir()
    (empty / "notes.md").write_text("x", "utf-8")
    for target in (empty, empty / "notes.md", tmp_path / "missing" / "page.html"):
        with pytest.raises(runs.RunError) as error:
            runs.open_run(target)
        assert error.value.code == "not_a_run"
    assert folder.derive(empty / runs.MANIFEST) is None


def test_a_page_link_escaping_the_folder_is_skipped(tmp_path):
    outside = tmp_path / "outside.html"
    _page(outside, "Outside")
    root = tmp_path / "x-mockups"
    root.mkdir()
    _page(root / "page-v1.html", "Page")
    os.symlink(outside, root / "linked.html")
    assert runs.open_run(root)["manifest"]["order"] == ["page-v1"]


def test_a_saved_edit_reads_its_change_set_and_sits_under_its_version(tmp_path):
    """Lens's Save as new version writes <stem>-edit-N.html and <stem>-edit-N.html.edits.json."""
    root = tmp_path / "t1754-integrations-mockups"
    root.mkdir()
    _page(root / "integrations-v1.html", "Integrations · v1")
    _page(root / "integrations-v2.html", "Integrations · v2")
    _page(root / "integrations-v2-edit-1.html", "Integrations · v2")
    _page(root / "integrations-v2-edit-2.html", "Integrations · v2")
    (root / "integrations-v2-edit-1.html.edits.json").write_text(
        '{"schema": "lens.mockup-edits.v1", "saved_by": "Director", "instructions": ["1. a", "2. b", "3. c"],'
        ' "operations": [{"kind": "text"}, {"kind": "style"}, {"kind": "remove"}]}', "utf-8")
    (root / "integrations-v2-edit-2.html.edits.json").write_text("not json", "utf-8")
    before = _snapshot(root)
    read = runs.open_run(root / "integrations-v2-edit-1.html")
    m = read["manifest"]
    revs = _revs(read)
    assert m["order"] == ["integrations-v1", "integrations-v2", "integrations-v2-edit-1", "integrations-v2-edit-2"]
    assert [revs[r]["label"] for r in m["order"]] == ["A1", "A2", "A2e1", "A2e2"]
    assert revs["integrations-v2-edit-1"]["edit"] == {"of": "integrations-v2", "number": 1, "changes": 3, "by": "Director"}
    # A change set Lens cannot read still leaves the edit listed, with no count.
    assert revs["integrations-v2-edit-2"]["edit"] == {"of": "integrations-v2", "number": 2}
    assert [revs[r]["parent"] for r in m["order"]] == [None, "integrations-v1", "integrations-v2", "integrations-v2"]
    assert read["board"]["revision"] == "integrations-v2-edit-1"
    runs.validate(m, root, folder=True)
    # Reading writes nothing.
    assert _snapshot(root) == before


def _listed(root: Path, value) -> None:
    (root / "versions.json").write_text(value if isinstance(value, str) else json.dumps(value), "utf-8")


@pytest.fixture
def openings(tmp_path):
    root = tmp_path / "opening-mockups"
    root.mkdir()
    for name in ("opening-lines", "opening-lines-v2", "opening-camera", "opening-camera-v2", "opening-camera-light"):
        _page(root / f"{name}.html", "Start without a terminal")
    return root


def _read(root: Path):
    m = folder.derive(root)["manifest"]
    return {d["name"] for d in m["directions"]}, {r["id"]: r for r in m["revisions"]}


def test_directions_that_share_a_title_are_named_by_their_files(openings):
    names, revs = _read(openings)
    assert names == {"Opening camera", "Opening camera light", "Opening lines"}
    assert (revs["opening-lines"]["title"], revs["opening-lines-v2"]["title"]) == ("v1", "v2")
    assert revs["opening-camera-light"]["title"] == "Opening camera light"


def test_the_folders_list_says_names_changes_and_origins(openings):
    before = folder.derive(openings)["manifest"]["generation"]
    _listed(openings, {
        "directions": {"opening-camera": "Camera"},
        "versions": {
            "opening-camera.html": {"says": "A snap <b>like</b> a camera.", "from": "opening-lines-v2.html"},
            "opening-camera-light.html": {"from": "opening-camera-v2.html"},
        },
    })
    names, revs = _read(openings)
    assert names == {"Camera", "Opening camera light", "Opening lines"}
    assert revs["opening-camera"]["title"] == "A snap like a camera."
    assert revs["opening-camera"]["parent"] == "opening-lines-v2"
    assert revs["opening-camera-v2"]["parent"] == "opening-camera"
    assert revs["opening-camera-light"]["parent"] == "opening-camera-v2"
    assert folder.derive(openings)["manifest"]["generation"] != before


def test_letters_follow_what_grew_from_what(openings):
    _page(openings / "a-later-idea.html", "Start without a terminal")
    _listed(openings, {"versions": {
        "a-later-idea.html": {"from": "opening-camera-v2.html"},
        "opening-camera.html": {"from": "opening-lines-v2.html"},
    }})
    m = folder.derive(openings)["manifest"]
    assert [(d["letter"], d["name"]) for d in m["directions"]] == [
        ("A", "Opening camera light"), ("B", "Opening lines"), ("C", "Opening camera"), ("D", "A later idea"),
    ]


def test_an_origin_that_is_missing_or_a_loop_is_left_out(openings):
    _listed(openings, {"versions": {
        "opening-lines.html": {"from": "opening-camera-v2.html"},
        "opening-camera.html": {"from": "opening-lines-v2.html"},
        "opening-camera-light.html": {"from": "../elsewhere.html", "says": 7},
        "gone.html": {"from": "opening-lines.html"},
    }})
    _, revs = _read(openings)
    assert revs["opening-lines"]["parent"] == "opening-camera-v2"
    assert revs["opening-camera"]["parent"] is None
    assert revs["opening-camera-light"]["parent"] is None


@pytest.mark.parametrize("value", ["{", "[]", '{"directions": 3, "versions": ["x"]}', '{"versions": {"opening-lines.html": "x"}}', "[" * 100_000])
def test_a_list_that_cannot_be_read_changes_nothing(openings, value):
    plain = _read(openings)
    _listed(openings, value)
    assert _read(openings) == plain


def test_a_linked_list_is_not_followed(openings, tmp_path):
    outside = tmp_path / "other.json"
    outside.write_text(json.dumps({"directions": {"opening-camera": "Elsewhere"}}), "utf-8")
    (openings / "versions.json").symlink_to(outside)
    assert "Elsewhere" not in _read(openings)[0]
