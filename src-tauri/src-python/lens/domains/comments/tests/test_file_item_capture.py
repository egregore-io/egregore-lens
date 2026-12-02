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


def test_item_stays_placed_when_unrelated_footer_is_added_or_reverted(doc, store):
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
    assert anchor_of(doc, old_thread.id).state == "placed"
    assert (anchor_of(doc, old_thread.id).start_line, anchor_of(doc, old_thread.id).end_line) == (1, 2)
    fresh = next(t for t in list_file_threads(doc) if t.id == new_thread.id)
    assert fresh.subject == fresh_subject
    assert (fresh.file_anchor.start_line, fresh.file_anchor.end_line, fresh.file_anchor.state,
            fresh.file_anchor.change_ref) == (1, 2, "placed", None)

    write(doc, old_text, 6_000_000_000)
    assert observe(doc).change is not None
    with sqlite3.connect(store["db"]) as db:
        rows = db.execute("SELECT thread_id, start_line, end_line, state FROM file_comment_anchors").fetchall()
    assert set(rows) == {(t.id, 1, 2, "placed") for t in (old_thread, new_thread)}


@pytest.mark.parametrize("known", [True, False], ids=["captured-before-edit", "unknown-revision"])
def test_item_reanchors_on_insertion_deletion_and_ordered_renumbering(doc, known):
    original = "1. Prep\n2. Verify\n   Release\n3. Ship"
    write(doc, original, 4_000_000_000)
    subject = file_subject(
        doc, 2, 3, "2. Verify\n   Release", "list_item",
        **({"contentHash": digest(original.encode())} if known else {}),
    )
    thread = open_file_thread(subject)
    assert anchor_of(doc, thread.id).state == "placed"

    # Line insertion above moves the item down without losing placement.
    inserted = "# Header\n\n" + original
    write(doc, inserted, 5_000_000_000)
    assert observe(doc).changed
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.end_line, anchor.state) == (4, 5, "placed")

    # Line deletion above (removing item 1 and renumbering 2. -> 1.) still follows the text.
    deleted_above = "1. Verify\n   Release\n2. Ship"
    write(doc, deleted_above, 6_000_000_000)
    assert observe(doc).changed
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.end_line, anchor.state) == (1, 2, "placed")

    # Anchor text completely removed marks it drifted (outdated) without dropping it.
    write(doc, "# Only heading left\n", 7_000_000_000)
    assert observe(doc).changed
    anchor = anchor_of(doc, thread.id)
    assert anchor.state == "drifted"
    (stored,) = list_file_threads(doc)
    assert stored.state == "open"
    assert stored.subject["anchor"] == "2. Verify\n   Release"


@pytest.mark.parametrize("invalid", ["sha256:xyz", "sha1:" + "a" * 40, "sha256:" + "A" * 64, None])
def test_rejects_malformed_capture_revisions(doc, invalid):
    with pytest.raises(RuntimeError, match="invalid file contentHash"):
        open_file_thread(file_subject(doc, 1, 1, "- Verify", "list_item", contentHash=invalid))


def test_new_unversioned_item_starts_placed_and_relocates_by_anchor_text(doc):
    current = "- Verify\n  Release"
    write(doc, current, 4_000_000_000)
    existing = open_file_thread(captured(doc, current))
    assert not observe(doc).changed

    unknown = open_file_thread(file_subject(doc, 1, 2, current, "list_item"))
    observe(doc)
    assert anchor_of(doc, existing.id).state == "placed"
    assert anchor_of(doc, unknown.id).state == "placed"
