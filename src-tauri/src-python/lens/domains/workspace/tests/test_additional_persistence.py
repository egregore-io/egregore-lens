import errno
import os
import subprocess
from lens.domains.workspace import file_edit as edit

def save(p,g,action="once"):
    return edit.save_file_edit(raw_path=str(p), grant_id=g.grant_id, content="second", action_id=action, confirmed=True)

def test_preserve_exact_metadata_in_folder_with_new_defaults(tmp_path):
    edit.reset_for_tests()
    p=tmp_path/"notes"
    p.write_text("first")
    # A project introduces a restrictive default on newly created files only.
    subprocess.run(["setfacl","-m","d:u::rw-,d:g::---,d:m::---,d:o::---",str(tmp_path)],check=True)
    before=set(os.listxattr(p))
    g=edit.begin_file_edit(str(p))
    assert g.editable
    result=save(p,g)
    assert result.status!="saved" or set(os.listxattr(p))==before

def test_late_close_error_does_not_escape_after_publication(tmp_path,monkeypatch):
    edit.reset_for_tests()
    p=tmp_path/"notes"
    p.write_text("first")
    g=edit.begin_file_edit(str(p))
    original=edit._stage
    staged=[]
    def stage(*args):
        name,fd=original(*args)
        staged.append(fd)
        return name,fd
    monkeypatch.setattr(edit,"_stage",stage)
    close=os.close
    def late_close_error(fd):
        close(fd)
        if fd in staged:
            staged.remove(fd)
            raise OSError(errno.EIO,"late writeback error")
    monkeypatch.setattr(edit.os,"close",late_close_error)
    try:
        result=save(p,g)
    except OSError:
        result=None
    # ORACLE CHANGED (Reviewer, fifth review): the staging file is now closed before the
    # rename, so its close error is known first: discard, fail, zero renames.
    assert p.read_text()=="first"
    assert result is not None and (result.status, result.written)==("failed", False), result
    assert [e.name for e in tmp_path.iterdir()]==["notes"]
