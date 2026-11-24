import errno
import os
import pytest
from lens.domains.workspace import file_edit as edit

def save(p, g):
    return edit.save_file_edit(raw_path=str(p), grant_id=g.grant_id, content="revision B", action_id="change", confirmed=True)

def test_long_valid_basename(tmp_path):
    edit.reset_for_tests()
    p=tmp_path/("n"*240)
    p.write_text("revision A")
    g=edit.begin_file_edit(str(p))
    assert g.editable
    result=save(p,g)
    assert result.status=="saved", result.message

def test_final_read_error(tmp_path,monkeypatch):
    edit.reset_for_tests()
    p=tmp_path/"notes.txt"
    p.write_text("revision A")
    g=edit.begin_file_edit(str(p))
    def after_stage(_grant):
        def fail(*args):
            raise OSError(errno.EIO, "read error")
        monkeypatch.setattr(edit,"_read_all",fail)
    monkeypatch.setattr(edit,"_after_staging",after_stage)
    try:
        result=save(p,g)
    except OSError:
        result=None
    assert result is not None and result.status=="failed", [entry.name for entry in tmp_path.iterdir()]

def test_keep_ordinary_tag_when_attribute_service_fails(tmp_path,monkeypatch):
    edit.reset_for_tests()
    p=tmp_path/"notes.txt"
    p.write_text("revision A")
    os.setxattr(p,"user.project",b"notes")
    g=edit.begin_file_edit(str(p))
    assert g.editable
    def fail(*args):
        raise OSError(errno.EIO, "attribute service error")
    monkeypatch.setattr(edit.os,"listxattr",fail)
    result=save(p,g)
    assert result.status!="saved" or os.getxattr(p,"user.project")==b"notes"

def test_prior_sync_failure_is_not_confirmed_by_read(tmp_path,monkeypatch):
    edit.reset_for_tests()
    p=tmp_path/"notes.txt"
    p.write_text("revision A")
    g=edit.begin_file_edit(str(p))
    def fail(_folder):
        raise OSError(errno.EIO, "directory sync error")
    monkeypatch.setattr(edit,"_sync_directory",fail)
    assert save(p,g).status=="uncertain"
    result=edit.save_file_edit(raw_path=str(p), grant_id=g.grant_id, content="revision B", action_id="user-retry", confirmed=True)
    assert (result.status,result.written)==("uncertain",False)
