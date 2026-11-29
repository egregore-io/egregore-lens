import pytest
from lens.domains.workspace.tests.test_file_edit_admission import store, _link, _read, _begin, _run
from lens.runtime.command import dispatch
from lens.stores.scaffold_cache import _connect_ui_cache_db

def test_readonly_project_permission_still_applies_at_save(tmp_path):
    folder = tmp_path / "work"
    folder.mkdir()
    notes = folder / "notes.md"
    notes.write_bytes(b"original")
    _link(folder)
    _read(notes, "visit")
    grant = _begin(notes, "visit")
    assert grant["editable"]
    with _connect_ui_cache_db() as c:
        c.execute("UPDATE project_resources SET trust_level = 'readonly' WHERE path = ?", (str(folder),))
    assert not _begin(notes, "visit")["editable"]
    receipt = _run(dispatch("workspace.save_file_edit", dict(grant_id=grant["grant_id"], path=str(notes), content="edit", action_id="review", confirmed=True, visit_id="visit"), object()))
    assert (receipt.status, notes.read_bytes()) == ("refused", b"original")


def test_unlinking_folder_keeps_user_file_editable_and_saveable(tmp_path):
    folder = tmp_path / "work"
    folder.mkdir()
    notes = folder / "notes.md"
    notes.write_bytes(b"original")
    _link(folder)
    _read(notes, "visit")
    grant = _begin(notes, "visit")
    assert grant["editable"]
    with _connect_ui_cache_db() as c:
        c.execute("DELETE FROM project_resources WHERE path = ?", (str(folder),))
    assert _begin(notes, "visit")["editable"]
    receipt = _run(dispatch("workspace.save_file_edit", dict(grant_id=grant["grant_id"], path=str(notes), content="edit", action_id="review-unlinked", confirmed=True, visit_id="visit"), object()))
    assert (receipt.status, receipt.written, notes.read_bytes()) == ("saved", True, b"edit")

@pytest.mark.parametrize("first,last", [("trusted", "readonly"), ("readonly", "trusted")])
def test_equal_specificity_does_not_depend_on_row_order(tmp_path, first, last):
    folder = tmp_path / "shared"
    folder.mkdir()
    notes = folder / "notes.md"
    notes.write_bytes(b"original")
    _link(folder, trust=first)
    with _connect_ui_cache_db() as c:
        prior, = c.execute("SELECT id FROM project_resources WHERE path=?", (str(folder),)).fetchone()
        c.execute("UPDATE projects SET name='First project'")
    _link(folder)
    with _connect_ui_cache_db() as c:
        c.execute("UPDATE project_resources SET trust_level=? WHERE path=? AND id != ?", (last,str(folder),prior))
        assert {r[0] for r in c.execute("SELECT trust_level FROM project_resources WHERE path=?", (str(folder),))} == {"trusted","readonly"}
    _read(notes, "visit")
    assert not _begin(notes, "visit")["editable"]
