"""T-1773: Mock-ups' "Save as new version" creates <stem>-edit-N.html and its edits.json beside the
reviewed page in a project's own mockups folder, through the copy door, and nothing else there.

Everything runs in a synthetic project in a private data home (the fixtures of the project-document
tests); nothing of Operator's.
"""

from __future__ import annotations

import base64
import hashlib
import os
from pathlib import Path

import pytest

from lens.runtime.command import dispatch

from .test_file_edit_project_documents import _project, _read, _run, home  # noqa: F401  (autouse fixture)


def _folder(project_id: str, data: Path) -> Path:
    folder = data / "projects" / project_id / "mockups" / "t1754-integrations-mockups"
    folder.mkdir(parents=True)
    (folder / "integrations-v2.html").write_text("<html><body><main id=app></main><script>render()</script></body></html>", "utf-8")
    (folder / ".mockup-owner").write_text("Maintainer\n", "utf-8")
    return folder.resolve()


def _copy(source: Path, copy_name: str, text: str, action: str, visit: str = "visit"):
    data = text.encode()
    return _run(dispatch("workspace.save_binary_file_copy", {
        "source_path": str(source), "copy_path": str(source.parent / copy_name), "action_id": action, "confirmed": True,
        "visit_id": visit, "cwd": None, "content_base64": base64.b64encode(data).decode(), "upload_id": None,
        "expected_sha256": hashlib.sha256(data).hexdigest(),
    }, object()))


def test_an_edit_version_and_its_change_set_are_created_beside_the_page_which_stays_untouched(home):
    folder = _folder(_project("Synthetic"), home)
    source = folder / "integrations-v2.html"
    before = source.read_bytes()
    _read(source)
    page = _copy(source, "integrations-v2-edit-1.html", "<html>edited</html>", "a")
    edits = _copy(source, "integrations-v2-edit-1.html.edits.json", '{"operations": []}', "b")
    assert (page.status, edits.status) == ("saved", "saved"), (page.message, edits.message)
    assert (folder / "integrations-v2-edit-1.html").read_text() == "<html>edited</html>"
    assert (folder / "integrations-v2-edit-1.html.edits.json").read_text() == '{"operations": []}'
    assert source.read_bytes() == before
    # Never over an existing file.
    again = _copy(source, "integrations-v2-edit-1.html", "<html>other</html>", "c")
    assert again.status == "refused"
    assert (folder / "integrations-v2-edit-1.html").read_text() == "<html>edited</html>"


@pytest.mark.parametrize("name", [
    "integrations-v2.html",                 # the reviewed file itself
    "integrations-v2-copy.html",            # any other name
    "other-edit-1.html",                    # another page's stem
    "integrations-v2-edit-1.js",            # not a page or its change set
    ".integrations-v2-edit-1.html",
])
def test_nothing_else_is_admitted_in_a_project_mockups_folder(home, name):
    folder = _folder(_project("Synthetic"), home)
    source = folder / "integrations-v2.html"
    _read(source)
    result = _copy(source, name, "x", f"n-{name}")
    assert result.status == "refused"
    assert not (folder / name).exists() or name == "integrations-v2.html"


def test_an_unread_page_or_a_linked_folder_is_refused(home):
    project = _project("Synthetic")
    folder = _folder(project, home)
    source = folder / "integrations-v2.html"
    # Not read in this visit: no admission.
    assert _copy(source, "integrations-v2-edit-1.html", "x", "u", visit="other").status == "refused"
    # A mockups folder that is a link is not the project's own.
    real = home / "elsewhere"
    real.mkdir()
    (real / "page.html").write_text("<html></html>", "utf-8")
    link = home / "projects" / project / "mockups" / "linked"
    os.symlink(real, link)
    _read(link / "page.html")
    assert _copy(link / "page.html", "page-edit-1.html", "x", "l").status == "refused"
    assert not (real / "page-edit-1.html").exists()
