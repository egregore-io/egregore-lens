from lens.domains.workspace.tests.test_file_edit_admission import store, _link, _run, _begin
from lens.runtime.command import dispatch


def test_reader_and_editor_agree_which_of_two_project_notes_is_open(tmp_path):
    root = tmp_path / "project"
    sub = root / "chapter"
    (sub / "drafts").mkdir(parents=True)
    (root / "notes.md").write_text("project notes")
    (sub / "notes.md").write_text("chapter notes")
    (root / "drafts").symlink_to(sub / "drafts", target_is_directory=True)
    _link(root)
    path = root / "drafts" / ".." / "notes.md"
    preview = _run(dispatch("workspace.read_workspace_file", {"path": str(path), "visit_id": "v"}, object()))
    opened = _begin(path, "v")
    assert preview.path == str(sub / "notes.md")
    assert not opened["editable"] or (opened["path"], opened["text"]) == (preview.path, preview.contents)
