"""File ownership storage (YAML front matter for Markdown, Lens SQLite record for other files)."""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.file_ownership import (
    comment_file_owner_get_impl,
    comment_file_owner_set_impl,
    read_frontmatter_owner,
    write_frontmatter_owner,
)
from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixtures
    _FakeHandle,
    project,
    run,
    store,
)
from lens.domains.comments.tests.test_file_threads import _record, link_folder, write
from lens.schemas import (
    CommentFileOwner,
    CommentFileOwnerGetArgs,
    CommentFileOwnerSetArgs,
    CommentRecipientIdentity,
)


def get_owner(path: Path) -> Any:
    return run(comment_file_owner_get_impl(CommentFileOwnerGetArgs(path=str(path)), _FakeHandle()))


def set_owner(
    path: Path,
    owner: CommentFileOwner | None,
    *,
    expected_content_hash: str | None = None,
) -> Any:
    return run(
        comment_file_owner_set_impl(
            CommentFileOwnerSetArgs(
                path=str(path),
                owner=owner,
                expected_content_hash=expected_content_hash,
            ),
            _FakeHandle(),
        )
    )


def test_frontmatter_owner_read_write_preserves_other_keys_and_crlf():
    text = "---\r\nticket: T-660\r\nowner: trisha\r\nstatus: review\r\n---\r\n\r\n# Brief\r\n"
    assert read_frontmatter_owner(text) == "trisha"
    updated = write_frontmatter_owner(text, "nel")
    assert updated == "---\r\nticket: T-660\r\nowner: nel\r\nstatus: review\r\n---\r\n\r\n# Brief\r\n"
    cleared = write_frontmatter_owner(updated, None)
    assert cleared == "---\r\nticket: T-660\r\nstatus: review\r\n---\r\n\r\n# Brief\r\n"
    assert read_frontmatter_owner(cleared) is None


def test_frontmatter_owner_prepends_when_missing_and_removes_empty_wrapper():
    plain = "# Plain doc\n\nBody.\n"
    assert read_frontmatter_owner(plain) is None
    with_owner = write_frontmatter_owner(plain, "trisha")
    assert with_owner == "---\nowner: trisha\n---\n\n# Plain doc\n\nBody.\n"
    assert read_frontmatter_owner(with_owner) == "trisha"
    assert write_frontmatter_owner(with_owner, None) == plain


def test_markdown_file_ownership_syncs_frontmatter_and_rejects_stale_hash(store, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))
    monkeypatch.setattr("lens.domains.projects.folders.emit_change", lambda *_args: None)
    folder = store["tmp"] / "repo"
    folder.mkdir()
    p = project("Lens")
    link_folder(p.id, folder)
    md = folder / "brief.md"
    write(md, "---\nticket: T-660\nowner: trisha\n---\n\n# Brief\n", 1_000_000_000)

    initial = get_owner(md)
    assert initial.storage_kind == "frontmatter"
    assert initial.source == "frontmatter"
    assert initial.project_id == p.id
    assert initial.owner is not None and (initial.owner.kind, initial.owner.id) == ("agent", "trisha")
    assert initial.content_hash == "sha256:" + hashlib.sha256(md.read_bytes()).hexdigest()

    # Change to linked agent @nel with exact recipient identity
    rec = CommentRecipientIdentity(project_id=p.id, kind="nexus", source="nexus", target_id="a_nel")
    changed = set_owner(
        md,
        CommentFileOwner(kind="agent", id="nel", label="nel", recipient=rec),
        expected_content_hash=initial.content_hash,
    )
    assert changed.source == "frontmatter"
    assert changed.owner is not None and changed.owner.recipient == rec
    assert "owner: nel\n" in md.read_text(encoding="utf-8")
    assert "ticket: T-660\n" in md.read_text(encoding="utf-8")
    assert store["events"][-1] == (
        "comment_threads_changed",
        {"threadId": None, "subjectKind": "file", "subjectKey": str(md), "change": "file_owner_changed"},
    )

    # Re-reading preserves the exact linked recipient while front matter matches.
    reread = get_owner(md)
    assert reread.owner is not None and reread.owner.recipient == rec

    # Stale content hash refuses write instead of clobbering external edit.
    with pytest.raises(ValueError, match="File changed on disk"):
        set_owner(
            md,
            CommentFileOwner(kind="human", id="earl", label="Earl"),
            expected_content_hash=initial.content_hash,
        )

    # Assigning human Earl writes owner: earl and clears recipient.
    human = set_owner(
        md,
        CommentFileOwner(kind="human", id="earl", label="Earl"),
        expected_content_hash=changed.content_hash,
    )
    assert human.owner is not None and (human.owner.kind, human.owner.id, human.owner.label) == ("human", "earl", "Earl")
    assert "owner: earl\n" in md.read_text(encoding="utf-8")

    # Clearing removes owner: from front matter.
    cleared = set_owner(md, None, expected_content_hash=human.content_hash)
    assert cleared.owner is None and cleared.source == "none"
    assert "owner:" not in md.read_text(encoding="utf-8")


def test_non_markdown_ownership_uses_sqlite_record_and_reads_mockup_owner_fallback(store, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))
    folder = store["tmp"] / "mockups"
    folder.mkdir()
    html = folder / "roles-v2.html"
    html.write_text("<html><body>Mockup</body></html>", encoding="utf-8")
    (folder / ".mockup-owner").write_text("@nel\n", encoding="utf-8")

    # Without a SQLite record, falls back to adjacent .mockup-owner (read-only).
    migrated = get_owner(html)
    assert migrated.storage_kind == "record"
    assert migrated.source == "mockup_owner"
    assert migrated.owner is not None and (migrated.owner.kind, migrated.owner.id) == ("agent", "nel")

    # Setting an owner stores in SQLite without touching the HTML file bytes.
    before_bytes = html.read_bytes()
    updated = set_owner(html, CommentFileOwner(kind="agent", id="trisha", label="trisha"))
    assert updated.storage_kind == "record" and updated.source == "record"
    assert html.read_bytes() == before_bytes
    assert get_owner(html).owner.id == "trisha"
    assert get_owner(html).source == "record"

    # PDF file with no owner starts unassigned ("none").
    pdf = folder / "spec.pdf"
    pdf.write_bytes(b"%PDF-1.4\n%%EOF\n")
    (folder / ".mockup-owner").unlink()
    unowned = get_owner(pdf)
    assert unowned.storage_kind == "record" and unowned.source == "none" and unowned.owner is None

    # Assigning and clearing PDF owner works cleanly.
    assigned = set_owner(pdf, CommentFileOwner(kind="human", id="earl", label="Earl"))
    assert assigned.owner is not None and assigned.owner.kind == "human"
    assert set_owner(pdf, None).owner is None
