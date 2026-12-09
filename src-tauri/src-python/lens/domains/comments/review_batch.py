"""Build the immutable wire body for one PDF or HTML review batch."""
from __future__ import annotations

import hashlib
import io
import os
import stat
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import urlsplit

from lens import appspace
from lens.domains.comments.lens_thread import commands
from lens.domains.comments.subjects import absolute_path

REVIEW_BATCH_KEY_PREFIX = "lens-comment-review-batch:"
_MAX_PNG_BYTES = 2 * 1024 * 1024
_MAX_PNG_EDGE = 1600
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_IMAGE_NOT_DELIVERED = "Image not delivered. The owner cannot open a file from this machine."


@dataclass(frozen=True)
class ReviewBatchNote:
    mark: int
    ref: int
    body: str
    open: bool
    current_link: bool
    nexus_link: bool


def review_document_kind(path: str) -> str | None:
    """Document formats with marked-page snapshot delivery."""
    suffix = Path(path).suffix.lower()
    if suffix == ".pdf":
        return "PDF"
    if suffix in (".html", ".htm"):
        return "HTML"
    return None


def review_batch_key(snapshot_ids: list[str]) -> str:
    digest = hashlib.sha256("\n".join(sorted(snapshot_ids)).encode("utf-8")).hexdigest()
    return REVIEW_BATCH_KEY_PREFIX + digest


def read_review_batch_note(
    conn: Any, path: str, snapshot_id: str, thread_id: str, entry_id: str,
) -> ReviewBatchNote:
    """Read the saved pin number, note text and exact link proof, not renderer copy."""
    row = conn.execute(
        """
        SELECT m.number, t.ref_number, e.body, t.state, m.hidden,
               l.id, l.provider_id, l.integration_id
        FROM comment_entry_recipients r
        JOIN comment_entries e ON e.id = r.entry_id
        JOIN comment_threads t ON t.id = e.thread_id
        JOIN comment_entry_admissions a ON a.entry_id = e.id AND a.thread_id = t.id
        JOIN review_marks m ON m.thread_id = t.id AND m.path = t.subject_key
        LEFT JOIN project_runtime_links l ON l.id = r.link_id AND l.project_id = r.project_id
             AND l.kind = r.kind AND l.source = r.source AND l.target_id = r.target_id
        WHERE r.id = ? AND t.id = ? AND e.id = ? AND m.path = ?
          AND t.subject_kind = 'file_mark' AND COALESCE(t.project_id, '') = r.project_id
          AND e.author_type = 'user' AND e.source = 'local_user' AND e.kind IN ('note', 'ask')
        """,
        (snapshot_id, thread_id, entry_id, path),
    ).fetchone()
    if row is None:
        raise RuntimeError("A review batch can only contain admitted notes on this document.")
    mark, ref, body, state, hidden, link_id, provider, integration = row
    if type(mark) is not int or mark < 1 or type(ref) is not int or ref < 1 or not isinstance(body, str):
        raise RuntimeError("A stored review mark or note is invalid.")
    return ReviewBatchNote(
        mark=mark, ref=ref, body=body, open=state == "open" and hidden == 0,
        current_link=link_id is not None,
        nexus_link=link_id is not None and (provider, integration) in ((None, None), ("lens.nexus", "nexus")),
    )


def is_loopback_gateway(source: str) -> bool:
    """An explicit HTTP(S) loopback endpoint, independent of DNS lookups."""
    try:
        url = urlsplit(source)
        if (
            url.scheme not in ("http", "https") or not url.hostname
            or url.username is not None or url.password is not None or url.port == 0
            or "?" in source or "#" in source or "\\" in source or any(c.isspace() for c in source)
        ):
            return False
        return url.hostname in ("localhost", "127.0.0.1", "::1")
    except ValueError:
        return False


@contextmanager
def _directory_without_symlinks(path: Path) -> Iterator[int]:
    """Walk the Appspace directory by descriptors so no component can redirect the read."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(path.anchor, flags)
    try:
        for name in path.parts[1:]:
            child = os.open(name, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def _validate_png(data: bytes) -> None:
    from PIL import Image

    if (
        len(data) < 45 or data[:16] != _PNG_SIGNATURE + b"\x00\x00\x00\x0dIHDR"
        or data[-12:] != b"\x00\x00\x00\x00IEND\xaeB`\x82"
    ):
        raise ValueError("The review snapshot is not a PNG.")
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    if not (1 <= width <= _MAX_PNG_EDGE and 1 <= height <= _MAX_PNG_EDGE):
        raise ValueError("The review snapshot dimensions exceed 1600 pixels.")
    try:
        with Image.open(io.BytesIO(data), formats=["PNG"]) as image:
            if image.size != (width, height) or image.n_frames != 1:
                raise ValueError("The review snapshot must be a single PNG image.")
            image.verify()
        with Image.open(io.BytesIO(data), formats=["PNG"]) as image:
            image.load()
    except (EOFError, OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise ValueError("The review snapshot is not a valid PNG.") from exc


def verified_review_snapshot(sha256: str) -> Path:
    """Use only an unredirected, bounded, content-addressed Appspace PNG."""
    # Enforce containment independently of the caller's schema or call path.
    if len(sha256) != 64 or any(c not in "0123456789abcdef" for c in sha256):
        raise ValueError("Invalid review snapshot hash.")
    try:
        # Match the native capture writer's trusted configured data-home root.
        # Redirects beneath that root, including review-snapshots itself, are refused.
        home = appspace.LENS_DATA_HOME.resolve(strict=True)
        directory = Path(absolute_path(str(home / "review-snapshots")))
        path = directory / f"{sha256}.png"
        with _directory_without_symlinks(directory) as folder:
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0)
            with os.fdopen(os.open(path.name, flags, dir_fd=folder), "rb") as image:
                original = os.fstat(image.fileno())
                if not stat.S_ISREG(original.st_mode):
                    raise ValueError("The review snapshot must be a regular PNG file.")
                if not 0 < original.st_size <= _MAX_PNG_BYTES:
                    raise ValueError("The review snapshot exceeds the 2 MiB size limit.")
                data = image.read(_MAX_PNG_BYTES + 1)
                latest = os.fstat(image.fileno())
                if (
                    len(data) != original.st_size or len(data) > _MAX_PNG_BYTES
                    or latest.st_size != original.st_size or latest.st_mtime_ns != original.st_mtime_ns
                    or latest.st_ctime_ns != original.st_ctime_ns
                    or hashlib.sha256(data).hexdigest() != sha256
                ):
                    raise ValueError("The review snapshot did not match its SHA-256.")
                _validate_png(data)
                final_path = os.stat(path, follow_symlinks=False)
                if (
                    not os.path.samestat(final_path, latest) or not stat.S_ISREG(final_path.st_mode)
                    or final_path.st_size != latest.st_size or final_path.st_mtime_ns != latest.st_mtime_ns
                    or final_path.st_ctime_ns != latest.st_ctime_ns
                ):
                    raise ValueError("The review snapshot changed before preparation.")
    except (AttributeError, NotImplementedError, OSError) as exc:
        raise ValueError("The review snapshot was missing, unreadable or redirected.") from exc
    return path


def build_review_batch_message(
    path: str, notes: list[ReviewBatchNote], snapshot: Path | None, *, image_withheld: bool,
) -> str:
    """The operator opts in to a screenshot (T-1128). Without one the message just
    ends; the owner hears of a missing image only when one was asked for and this
    owner cannot open a file from this machine."""
    kind = review_document_kind(path)
    if kind is None:
        raise ValueError("Only reviewed PDF and HTML documents can be batched.")
    response = "a suggestion" if kind == "PDF" else "a revised HTML file"
    lines = [
        f"{kind} review comments on {path}:",
        f"Use each note's history command for its location and instructions to return {response}.",
    ]
    for note in sorted(notes, key=lambda item: (item.mark, item.ref)):
        discussion = f"TH-{note.ref}"
        first, *rest = note.body.split("\n")
        lines.extend(("", f"{note.mark}. {first}"))
        # Subsequent authored lines cannot supply an attachment trailer.
        lines.extend(f"> {line}" for line in rest)
        lines.append(f"History ({discussion}): {commands(discussion, appspace.LENS_DATA_HOME)['history']}")
    if snapshot is not None:
        lines.extend(("", "Attachments:", f"- Review snapshot: {snapshot}", f"  thumbnail: {snapshot}"))
    elif image_withheld:
        lines.extend(("", _IMAGE_NOT_DELIVERED))
    return "\n".join(lines)
