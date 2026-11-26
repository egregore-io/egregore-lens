"""An item's captured content revision belongs to the individual thread."""
import hashlib
import sqlite3

import pytest

from lens.domains.comments.tests.test_file_threads import (
    anchor_of, doc, file_subject, list_file_threads, observe, open_file_thread, store, write,
)
from lens.domains.workspace.files import read_workspace_file


def digest(contents: bytes) -> str:
    return "sha256:" + hashlib.sha256(contents).hexdigest()


def captured(path, text):
    return file_subject(path, 1, 2, "- Verify\n  Release", "list_item", contentHash=digest(text.encode()))


def test_full_workspace_read_returns_the_capture_digest_of_bytes_before_decoding(doc):
    raw = b"- Verify\r\n  Release\r\n\r\n\xff"
    doc.write_bytes(raw)
    result = read_workspace_file(str(doc))
    assert result.contents == raw.decode("utf-8", "replace")
    assert result.content_hash == digest(raw)
    assert read_workspace_file(str(doc), max_bytes=8).content_hash is None
    assert read_workspace_file(str(doc), max_bytes=0).content_hash is None
    doc.write_bytes(b"\0binary")
    assert read_workspace_file(str(doc)).content_hash is None


def test_new_item_can_be_captured_after_an_edit_before_the_next_observation(doc, store):
    old_text = "- Verify\n  Release"
    new_text = old_text + "\n\nUnrelated footer."
    write(doc, old_text, 4_000_000_000)
    old_thread = open_file_thread(captured(doc, old_text))
    assert not observe(doc).changed

    write(doc, new_text, 5_000_000_000)
    fresh_subject = captured(doc, new_text)
    new_thread = open_file_thread(fresh_subject)
    change = observe(doc).change
    assert change is not None
    assert anchor_of(doc, old_thread.id).state == "drifted"
    assert anchor_of(doc, old_thread.id).change_ref == change.ref
    fresh = next(t for t in list_file_threads(doc) if t.id == new_thread.id)
    assert fresh.subject == fresh_subject
    assert (fresh.file_anchor.start_line, fresh.file_anchor.end_line, fresh.file_anchor.state,
            fresh.file_anchor.change_ref) == (1, 2, "placed", None)

    write(doc, old_text, 6_000_000_000)
    assert observe(doc).change is not None
    # Each bridge call and this independent read open a fresh store connection.
    with sqlite3.connect(store["db"]) as db:
        rows = db.execute("SELECT thread_id, start_line, end_line, state FROM file_comment_anchors").fetchall()
    assert set(rows) == {(t.id, 1, 2, "drifted") for t in (old_thread, new_thread)}


@pytest.mark.parametrize("known", [True, False], ids=["captured-before-edit", "unknown-revision"])
def test_first_observation_cannot_prove_placement_from_equal_item_text(doc, known):
    original = "- Verify\n  Release"
    write(doc, original, 4_000_000_000)
    subject = captured(doc, original)
    if not known:
        del subject["contentHash"]
    thread = open_file_thread(subject)
    write(doc, original + "\n\nOther content.", 5_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"
    write(doc, original, 6_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"


@pytest.mark.parametrize("invalid", ["sha256:xyz", "sha1:" + "a" * 40, "sha256:" + "A" * 64, None])
def test_rejects_malformed_capture_revisions(doc, invalid):
    with pytest.raises(RuntimeError, match="invalid file contentHash"):
        open_file_thread(file_subject(doc, 1, 1, "- Verify", "list_item", contentHash=invalid))


def test_new_unversioned_item_cannot_borrow_an_existing_files_baseline(doc):
    current = "- Verify\n  Release"
    write(doc, current, 4_000_000_000)
    existing = open_file_thread(captured(doc, current))
    assert not observe(doc).changed

    unknown = open_file_thread(file_subject(doc, 1, 2, current, "list_item"))
    observe(doc)
    assert anchor_of(doc, existing.id).state == "placed"
    assert anchor_of(doc, unknown.id).state == "drifted"
