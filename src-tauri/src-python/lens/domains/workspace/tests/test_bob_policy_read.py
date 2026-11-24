import sqlite3
from lens.domains.workspace.tests.test_file_edit_project_documents import home, _project, _page, _begin, _save
from lens.stores import scaffold_cache

def test_unavailable_link_policy_is_not_an_empty_link_set(home, monkeypatch):
    page = _page(_project("Only synthetic"), "docs", "sample", "original")
    grant = _begin(page)
    assert grant["editable"]
    connect = scaffold_cache._connect_ui_cache_db
    attempts = 0
    def intermittent(*args, **kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise sqlite3.OperationalError("temporary link-policy read failure")
        return connect(*args, **kwargs)
    monkeypatch.setattr(scaffold_cache, "_connect_ui_cache_db", intermittent)
    opened = _begin(page)
    assert not opened["editable"]
