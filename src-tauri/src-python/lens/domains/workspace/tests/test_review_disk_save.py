"""Storage contract checks on disposable UTF-8 text."""
import errno

import pytest

from lens.domains.workspace import file_edit


def save(grant, path, text, action="edit-1"):
    return file_edit.save_file_edit(grant_id=grant.grant_id, raw_path=str(path), content=text, action_id=action, confirmed=True)


def test_local_write_failure_preserves_original(tmp_path, monkeypatch):
    path = tmp_path / "notes.txt"
    path.write_bytes(b"old notes\n")
    grant = file_edit.begin_file_edit(str(path))
    write = file_edit.os.write
    def short_then_full(fd, data):
        if not getattr(short_then_full, "started", False):
            short_then_full.started = True
            return write(fd, data[:2])
        raise OSError(errno.ENOSPC, "test disk is full")
    monkeypatch.setattr(file_edit.os, "write", short_then_full)
    try:
        save(grant, path, "new notes\n")
    except OSError:
        pass
    assert path.read_bytes() == b"old notes\n"


def test_receipt_binds_exact_content(tmp_path):
    path = tmp_path / "notes.txt"
    path.write_text("one")
    grant = file_edit.begin_file_edit(str(path))
    assert save(grant, path, "two").status == "saved"
    receipt = save(grant, path, "three")
    assert (receipt.status, receipt.refusal) == ("refused", "action_reused")
