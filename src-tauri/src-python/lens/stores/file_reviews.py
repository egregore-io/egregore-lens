"""Versioned file reviews, shared by the bridge and the stdlib-only TH reply CLI.

The database owns the version index and comments. Original bytes live in
immutable, content-addressed files in the same Lens data home. A version is
those bytes plus its text replacements and geometry; a new source file resets
the replacement list. Published sidecars are derived from committed records.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import sqlite3
import stat
import tempfile
import threading
import time
import uuid
from pathlib import Path

from lens.file_stamp import file_stamp, same_file_state

MEDIA = {
    ".pdf": "application/pdf",
    ".html": "text/html",
    ".htm": "text/html",
    ".png": "image/png",
    ".apng": "image/apng",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".svg": "image/svg+xml",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
}
# The bridge transports base64 in a 32 MB JSON message.
MAX_BYTES = 16 * 1024 * 1024
# History save receipts match C30's 50 MiB binary PDF cap via streaming hash + blob storage.
MAX_HISTORY_BLOB_BYTES = 50 * 1024 * 1024

VERSION_KINDS = frozenset({"initial", "manual", "ai_accepted", "auto_before_send", "restore", "return"})
SUGGESTION_KINDS = frozenset(
    {"text_replace", "text_insert", "highlight", "whiteout", "form_value", "note", "pdf_patch"}
)
SUGGESTION_STATUSES = frozenset({"pending", "accepted", "rejected"})


_REVIEW_SCHEMA_LOCK = threading.Lock()
_REVIEW_SCHEMA_INITIALIZED: dict[tuple[str, int, int], int] = {}


def _review_db_key(conn: sqlite3.Connection) -> tuple[str, int, int] | None:
    try:
        row = conn.execute("PRAGMA database_list").fetchone()
    except sqlite3.Error:
        return None
    if not row or len(row) < 3 or not row[2]:
        return None
    db_path = Path(str(row[2]))
    try:
        st = os.stat(db_path)
    except OSError:
        return None
    return (str(db_path.resolve()), int(st.st_dev), int(st.st_ino))


def ensure(conn: sqlite3.Connection) -> None:
    db_key = _review_db_key(conn)
    if db_key is not None:
        with _REVIEW_SCHEMA_LOCK:
            expected_sv = _REVIEW_SCHEMA_INITIALIZED.get(db_key)
        if expected_sv is not None:
            try:
                sv_row = conn.execute("PRAGMA schema_version").fetchone()
                if sv_row is not None and int(sv_row[0]) == expected_sv:
                    return
            except sqlite3.Error:
                pass
    conn.execute("""CREATE TABLE IF NOT EXISTS review_documents (
        path TEXT PRIMARY KEY, disk_hash TEXT NOT NULL, disk_stamp TEXT NOT NULL, sidecar_hash TEXT)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS review_versions (
        path TEXT NOT NULL, number INTEGER NOT NULL, hash TEXT NOT NULL, blob TEXT NOT NULL,
        author TEXT NOT NULL, created_at REAL NOT NULL, edits TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'manual', summary TEXT NOT NULL DEFAULT '',
        merged_count INTEGER NOT NULL DEFAULT 1, updated_at REAL,
        PRIMARY KEY(path,number))""")
    cols = {row[1] for row in conn.execute("PRAGMA table_info(review_versions)").fetchall()}
    if "kind" not in cols:
        conn.execute("ALTER TABLE review_versions ADD COLUMN kind TEXT NOT NULL DEFAULT 'manual'")
    if "summary" not in cols:
        conn.execute("ALTER TABLE review_versions ADD COLUMN summary TEXT NOT NULL DEFAULT ''")
    if "merged_count" not in cols:
        conn.execute("ALTER TABLE review_versions ADD COLUMN merged_count INTEGER NOT NULL DEFAULT 1")
    if "updated_at" not in cols:
        conn.execute("ALTER TABLE review_versions ADD COLUMN updated_at REAL")
    conn.execute("""CREATE TABLE IF NOT EXISTS review_marks (
        thread_id TEXT PRIMARY KEY REFERENCES comment_threads(id) ON DELETE CASCADE,
        path TEXT NOT NULL, number INTEGER NOT NULL, kept_version INTEGER, addressed_version INTEGER,
        addressed_entry INTEGER, hidden INTEGER NOT NULL DEFAULT 0, UNIQUE(path,number))""")
    conn.execute("""CREATE TABLE IF NOT EXISTS review_repeat (thread_id TEXT PRIMARY KEY REFERENCES
        comment_threads(id) ON DELETE CASCADE, through_entry INTEGER NOT NULL)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS review_returns (
        path TEXT NOT NULL, version INTEGER NOT NULL, base INTEGER NOT NULL, author TEXT NOT NULL,
        PRIMARY KEY(path,version))""")
    conn.execute("""CREATE TABLE IF NOT EXISTS review_send_versions (
        thread_id TEXT NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
        entry_number INTEGER NOT NULL,
        version INTEGER NOT NULL,
        source_hash TEXT,
        PRIMARY KEY(thread_id, entry_number))""")
    sv_cols = {row[1] for row in conn.execute("PRAGMA table_info(review_send_versions)").fetchall()}
    if "source_hash" not in sv_cols:
        conn.execute("ALTER TABLE review_send_versions ADD COLUMN source_hash TEXT")
    conn.execute("""CREATE TABLE IF NOT EXISTS review_suggestions (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        thread_id TEXT,
        author TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        base_hash TEXT NOT NULL,
        kind TEXT NOT NULL,
        page INTEGER NOT NULL,
        rect_json TEXT,
        before_text TEXT NOT NULL DEFAULT '',
        after_text TEXT NOT NULL DEFAULT '',
        anchor_key TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL)""")
    conn.execute("""CREATE INDEX IF NOT EXISTS idx_review_suggestions_path_status_created
        ON review_suggestions (path, status, created_at)""")
    if db_key is not None:
        try:
            sv_row = conn.execute("PRAGMA schema_version").fetchone()
            if sv_row is not None:
                with _REVIEW_SCHEMA_LOCK:
                    _REVIEW_SCHEMA_INITIALIZED[db_key] = int(sv_row[0])
        except sqlite3.Error:
            pass


def reset_request(conn, thread_id, keep_version):
    # The threshold marks an old audience/admission as historical. A fresh
    # entry is created only on the next explicit Send, never on Reopen.
    conn.execute(
        """UPDATE review_marks SET kept_version=?, addressed_version=NULL,
        addressed_entry=NULL WHERE thread_id=?""",
        (keep_version, thread_id),
    )
    conn.execute(
        """INSERT INTO review_repeat(thread_id,through_entry)
        SELECT ?, COALESCE(MAX(number),0) FROM comment_entries e WHERE e.thread_id=?
        AND EXISTS (SELECT 1 FROM comment_entry_recipients r WHERE r.entry_id=e.id)
        ON CONFLICT(thread_id) DO UPDATE SET through_entry=excluded.through_entry""",
        (thread_id, thread_id),
    )


def canonical(path: str) -> str:
    p = Path(path)
    if not p.is_absolute() or p.suffix.lower() not in MEDIA:
        raise ValueError("Select an absolute PDF, image or HTML file")
    resolved = p.resolve()
    if resolved.suffix.lower() not in MEDIA:
        raise ValueError("Unsupported review target")
    return str(resolved)


def _stamp_of_whole_read(path: str, fd: int, opened: os.stat_result) -> str:
    """The stamp of the path, when nothing changed while the open file was read."""
    named = os.stat(path)
    if file_stamp(os.fstat(fd)) != file_stamp(opened) or not same_file_state(named, opened):
        raise ValueError("File changed while reading its review")
    return file_stamp(named)


def _hash_and_maybe_read(
    path: str, max_blob_bytes: int = MAX_HISTORY_BLOB_BYTES
) -> tuple[str, str, bytes | None]:
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > max_blob_bytes:
            raise ValueError("Review history requires a regular file up to 50 MiB")
        digest = hashlib.sha256()
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = stream.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_blob_bytes:
                raise ValueError("Review history requires a regular file up to 50 MiB")
            digest.update(chunk)
            chunks.append(chunk)
        if total != info.st_size:
            raise ValueError("File changed while reading its review")
        stamp = _stamp_of_whole_read(path, fd, info)
    return digest.hexdigest(), stamp, b"".join(chunks)


def read_bytes(path: str) -> tuple[bytes, str]:
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
            raise ValueError("Review requires a regular file up to 16 MiB")
        data = stream.read(MAX_BYTES + 1)
        if len(data) != info.st_size:
            raise ValueError("File changed while reading its review")
        stamp = _stamp_of_whole_read(path, fd, info)
    return data, stamp


def blob_path(home: Path, path: str, digest: str) -> Path:
    return home / "review-files" / "blobs" / (digest + Path(path).suffix.lower())


def publish_blob(home: Path, path: str, data: bytes) -> str:
    digest = hashlib.sha256(data).hexdigest()
    dest = blob_path(home, path, digest)
    if dest.is_file():
        return digest
    dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Other bridges may publish identical content. Both temp files hold the
    # same bytes and replacement is atomic.
    _atomic_write(dest, data, read_only=True)
    return digest


def _atomic_write(dest: Path, data: bytes, *, read_only: bool = False) -> None:
    fd, name = tempfile.mkstemp(dir=dest.parent, prefix=".lens-review-")
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
            out.flush()
            if read_only:
                if hasattr(os, "fchmod"):
                    os.fchmod(out.fileno(), 0o400)
                elif os.name == "nt":
                    os.chmod(name, stat.S_IREAD)
                else:
                    raise OSError("Read-only review copies are unavailable on this platform.")
            os.fsync(out.fileno())
        os.replace(name, dest)
    finally:
        if read_only and os.name == "nt" and os.path.exists(name):
            os.chmod(name, stat.S_IWRITE)
        Path(name).unlink(missing_ok=True)


def revision(
    conn,
    path,
    blob,
    author,
    edits,
    *,
    kind: str = "manual",
    summary: str = "",
    merged_count: int = 1,
    now: float | None = None,
    updated_at: float | None = None,
) -> int:
    if kind not in VERSION_KINDS:
        raise ValueError(f"Unsupported review version kind: {kind!r}")
    serial = json.dumps(edits, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    fingerprint = hashlib.sha256(blob.encode() + b"\0" + serial.encode()).hexdigest() if edits else blob
    last = conn.execute(
        "SELECT COALESCE(MAX(number),0) FROM review_versions WHERE path=?", (path,)
    ).fetchone()[0]
    ts = time.time() if now is None else float(now)
    conn.execute(
        """INSERT INTO review_versions
           (path, number, hash, blob, author, created_at, edits, kind, summary, merged_count, updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
        (
            path,
            last + 1,
            fingerprint,
            blob,
            author,
            ts,
            serial,
            kind,
            summary,
            merged_count,
            ts if updated_at is None else updated_at,
        ),
    )
    return last + 1


def is_observed_unchanged(conn: sqlite3.Connection, path: str) -> bool:
    """Return True when ``path`` is already recorded with its current on-disk stamp."""
    try:
        row = conn.execute(
            "SELECT disk_hash, disk_stamp FROM review_documents WHERE path=?",
            (path,),
        ).fetchone()
    except sqlite3.Error:
        return False
    if not row:
        return False
    try:
        info = os.stat(path)
    except FileNotFoundError:
        return True
    return row[1] == file_stamp(info)


def sidecar_readonly_status(conn: sqlite3.Connection, path: str) -> tuple[bool, str | None]:
    """Check whether ``export_sidecar`` can be satisfied without any DB or file write.

    Returns ``(can_skip_write, sidecar_error)``. When ``can_skip_write`` is True,
    neither the sidecar file nor ``review_documents.sidecar_hash`` needs updating.
    """
    try:
        rows = conn.execute(
            """SELECT m.number,t.id,t.ref_number,t.subject_json,t.state,m.kept_version,
            m.addressed_version,m.addressed_entry,m.hidden FROM review_marks m JOIN comment_threads t ON t.id=m.thread_id
            WHERE m.path=? ORDER BY m.number""",
            (path,),
        ).fetchall()
        vs = versions(conn, path)
        sugs = suggestions(conn, path)
        prev_row = conn.execute(
            "SELECT sidecar_hash FROM review_documents WHERE path=?", (path,)
        ).fetchone()
    except sqlite3.Error:
        return False, None
    if prev_row is None:
        return False, None
    previous = prev_row[0]
    if not previous and not rows and not sugs and all(v["author"] == "File" and not v["edits"] for v in vs):
        return True, None
    marks = []
    try:
        for number, tid, ref, subject, state, kept, addressed, addressed_entry, hidden in rows:
            if hidden:
                continue
            entries = [
                dict(id=i, number=n, kind=k, author_id=a, author=b, body=body, created_at=int(at * 1000))
                for i, n, k, a, b, body, at in conn.execute(
                    """SELECT id,number,kind,author_id,author_label,body,created_at
                           FROM comment_entries WHERE thread_id=? ORDER BY number""",
                    (tid,),
                )
            ]
            if addressed_entry and any(
                e["number"] > addressed_entry and e["kind"] in ("ask", "note") for e in entries
            ):
                addressed = None
            marks.append(
                dict(
                    number=number,
                    thread_id=tid,
                    ref=f"TH-{ref}",
                    subject=json.loads(subject),
                    state=state,
                    kept_version=kept,
                    addressed_version=addressed,
                    entries=entries,
                )
            )
    except sqlite3.Error:
        return False, None
    payload = {"schema": "lens.file-review.v1", "file": Path(path).name, "versions": vs, "marks": marks}
    if sugs:
        payload["suggestions"] = sugs
    data = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode()
    desired = hashlib.sha256(data).hexdigest()
    dest = Path(path + ".review.json")
    try:
        try:
            info = dest.lstat()
            if not stat.S_ISREG(info.st_mode):
                return True, "Sidecar path belongs to another file"
            with dest.open("rb") as stream:
                digest = hashlib.sha256()
                for chunk in iter(lambda: stream.read(65536), b""):
                    digest.update(chunk)
                existing = digest.hexdigest()
        except FileNotFoundError:
            existing = None
        if existing == desired and previous == desired:
            return True, None
        if existing != desired and existing != previous:
            return True, "Sidecar changed outside Lens"
    except OSError as exc:
        return True, f"Sidecar pending: {exc.strerror or str(exc)}"
    return False, None


def observe(conn, home: Path, path: str) -> None:
    row = conn.execute(
        "SELECT disk_hash,disk_stamp FROM review_documents WHERE path=?", (path,)
    ).fetchone()
    try:
        info = os.stat(path)
    except FileNotFoundError:
        if row:
            return  # Historic renditions remain readable after a file is moved.
        raise
    if row and row[1] == file_stamp(info):
        return
    if Path(path).suffix.lower() == ".pdf":
        blob, stamp, data = _hash_and_maybe_read(path, max_blob_bytes=MAX_HISTORY_BLOB_BYTES)
        if data is not None:
            publish_blob(home, path, data)
    else:
        data, stamp = read_bytes(path)
        blob = publish_blob(home, path, data)
    if not row or row[0] != blob:
        revision(conn, path, blob, "File", [], kind="initial" if not row else "manual")
    conn.execute(
        """INSERT INTO review_documents(path,disk_hash,disk_stamp) VALUES(?,?,?)
        ON CONFLICT(path) DO UPDATE SET disk_hash=excluded.disk_hash,disk_stamp=excluded.disk_stamp""",
        (path, blob, stamp),
    )


def version(conn, path, number=None):
    row = conn.execute(
        """SELECT number,hash,blob,edits FROM review_versions
        WHERE path=? AND (? IS NULL OR number=?) ORDER BY number DESC LIMIT 1""",
        (path, number, number),
    ).fetchone()
    if not row:
        raise ValueError("Unknown file review version")
    return row


def versions(conn, path):
    rows = conn.execute(
        """SELECT number,hash,author,created_at,edits,blob,kind,summary,merged_count,updated_at
           FROM review_versions
           WHERE path=? ORDER BY number""",
        (path,),
    )
    result = []
    for number, digest, author, created, raw, blob, kind, summary, merged_count, updated_at in rows:
        edits = json.loads(raw)
        result.append(
            dict(
                number=number,
                hash=digest,
                author=author,
                created_at=int(created * 1000),
                edits=edits,
                source_hash=blob,
                texts={e["key"]: e["after"] for e in edits},
                kind=kind or "manual",
                summary=summary or "",
                merged_count=int(merged_count if merged_count is not None else 1),
                updated_at=int((updated_at if updated_at is not None else created) * 1000),
            )
        )
    return result


def _validate_rect(raw) -> dict[str, float] | None:
    if raw is None:
        return None
    if isinstance(raw, (list, tuple)) and len(raw) == 4:
        x, y, width, height = raw
    elif isinstance(raw, dict):
        allowed = {"x", "y", "width", "height"}
        if set(raw.keys()) != allowed:
            raise ValueError("Suggestion rect must contain exactly x, y, width, height")
        x, y, width, height = raw["x"], raw["y"], raw["width"], raw["height"]
    else:
        raise ValueError("Suggestion rect must be an object {x, y, width, height}")
    coords = []
    for val in (x, y, width, height):
        if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(float(val)):
            raise ValueError("Suggestion rect coordinates must be finite numbers")
        coords.append(float(val))
    fx, fy, fw, fh = coords
    if fx < 0 or fx > 1 or fy < 0 or fy > 1 or fw <= 0 or fw > 1 or fh <= 0 or fh > 1:
        raise ValueError("Suggestion rect coordinates must be normalized in 0..1")
    if fx + fw > 1.0000001 or fy + fh > 1.0000001:
        raise ValueError("Suggestion region falls outside the page")
    return {"x": fx, "y": fy, "width": fw, "height": fh}


def validate_suggestion_spec(raw: object) -> dict[str, object]:
    if not isinstance(raw, dict):
        raise ValueError("Each suggestion must be a JSON object")
    kind = raw.get("kind")
    if not isinstance(kind, str) or kind not in SUGGESTION_KINDS:
        raise ValueError(f"Unsupported suggestion kind: {kind!r}")
    page = raw.get("page")
    if isinstance(page, bool) or not isinstance(page, int) or page < 1 or page > 100_000:
        raise ValueError("Suggestion page must be an integer between 1 and 100000")
    rect = _validate_rect(raw.get("rect"))
    before_raw = raw.get("before_text") if "before_text" in raw else raw.get("before", "")
    after_raw = raw.get("after_text") if "after_text" in raw else raw.get("after", "")
    summary_raw = raw.get("summary", "")
    anchor_raw = raw.get("anchor_key") if "anchor_key" in raw else raw.get("anchorKey", raw.get("key", ""))
    if before_raw is None:
        before_raw = ""
    if after_raw is None:
        after_raw = ""
    if summary_raw is None:
        summary_raw = ""
    if anchor_raw is None:
        anchor_raw = ""
    for field_name, value, limit in (
        ("before", before_raw, 16000),
        ("after", after_raw, 16000),
        ("summary", summary_raw, 1000),
        ("anchor_key", anchor_raw, 2048),
    ):
        if not isinstance(value, str) or len(value) > limit:
            raise ValueError(f"Suggestion {field_name} must be a string up to {limit} characters")
    payload = raw.get("payload")
    if payload is None:
        payload = {}
    elif not isinstance(payload, dict):
        raise ValueError("Suggestion payload must be a JSON object")
    return {
        "kind": kind,
        "page": page,
        "rect": rect,
        "before_text": before_raw,
        "after_text": after_raw,
        "summary": summary_raw,
        "anchor_key": anchor_raw,
        "payload": payload,
    }


def suggestions(conn: sqlite3.Connection, path: str) -> list[dict[str, object]]:
    rows = conn.execute(
        """SELECT id, path, thread_id, author, summary, base_hash, kind, page, rect_json,
                  before_text, after_text, anchor_key, payload_json, status, created_at, updated_at
           FROM review_suggestions
           WHERE path = ?
           ORDER BY created_at ASC, id ASC""",
        (path,),
    ).fetchall()
    result: list[dict[str, object]] = []
    for (
        sid,
        spath,
        thread_id,
        author,
        summary,
        base_hash,
        kind,
        page,
        rect_json,
        before_text,
        after_text,
        anchor_key,
        payload_json,
        status,
        created_at,
        updated_at,
    ) in rows:
        result.append(
            dict(
                id=sid,
                path=spath,
                thread_id=thread_id,
                author=author,
                summary=summary,
                base_hash=base_hash,
                kind=kind,
                page=page,
                rect=json.loads(rect_json) if rect_json else None,
                before_text=before_text,
                after_text=after_text,
                anchor_key=anchor_key,
                payload=json.loads(payload_json) if payload_json else {},
                status=status,
                created_at=int(created_at * 1000),
                updated_at=int(updated_at * 1000),
            )
        )
    return result


def create_suggestion(
    conn: sqlite3.Connection,
    path: str,
    *,
    author: str,
    kind: str,
    page: int,
    base_hash: str,
    thread_id: str | None = None,
    summary: str = "",
    rect: dict[str, float] | list[float] | tuple[float, ...] | None = None,
    before_text: str = "",
    after_text: str = "",
    anchor_key: str = "",
    payload: dict[str, object] | None = None,
    status: str = "pending",
    now: float | None = None,
) -> str:
    if kind not in SUGGESTION_KINDS:
        raise ValueError(f"Unsupported suggestion kind: {kind!r}")
    if status not in SUGGESTION_STATUSES:
        raise ValueError(f"Unsupported suggestion status: {status!r}")
    if isinstance(page, bool) or not isinstance(page, int) or page < 1 or page > 100_000:
        raise ValueError("Suggestion page must be an integer between 1 and 100000")
    normalized_rect = _validate_rect(rect)
    if payload is not None and not isinstance(payload, dict):
        raise ValueError("Suggestion payload must be a JSON object")
    ts = time.time() if now is None else float(now)
    sid = f"SUG-{uuid.uuid4().hex[:8]}"
    while conn.execute("SELECT 1 FROM review_suggestions WHERE id=?", (sid,)).fetchone() is not None:
        sid = f"SUG-{uuid.uuid4().hex[:8]}"
    conn.execute(
        """INSERT INTO review_suggestions (
               id, path, thread_id, author, summary, base_hash, kind, page, rect_json,
               before_text, after_text, anchor_key, payload_json, status, created_at, updated_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (
            sid,
            path,
            thread_id,
            author,
            summary,
            base_hash,
            kind,
            page,
            json.dumps(normalized_rect, separators=(",", ":"), sort_keys=True)
            if normalized_rect is not None
            else None,
            before_text,
            after_text,
            anchor_key,
            json.dumps(payload or {}, ensure_ascii=False, separators=(",", ":"), sort_keys=True),
            status,
            ts,
            ts,
        ),
    )
    return sid


def set_suggestion_status(
    conn: sqlite3.Connection,
    path: str,
    suggestion_id: str,
    status: str,
    *,
    now: float | None = None,
) -> None:
    if status not in SUGGESTION_STATUSES:
        raise ValueError(f"Unsupported suggestion status: {status!r}")
    ts = time.time() if now is None else float(now)
    changed = conn.execute(
        "UPDATE review_suggestions SET status=?, updated_at=? WHERE id=? AND path=?",
        (status, ts, suggestion_id, path),
    ).rowcount
    if not changed:
        raise ValueError("Unknown review suggestion on this file")


def _mark_references_version(conn: sqlite3.Connection, path: str, version_number: int) -> bool:
    rows = conn.execute(
        """SELECT m.kept_version, m.addressed_version, t.subject_json
           FROM review_marks m
           JOIN comment_threads t ON t.id = m.thread_id
           WHERE m.path = ? AND m.hidden = 0""",
        (path,),
    ).fetchall()
    for kept, addressed, raw_subject in rows:
        if kept == version_number or addressed == version_number:
            return True
        try:
            subject = json.loads(raw_subject)
        except ValueError:
            subject = None
        if isinstance(subject, dict) and subject.get("version") == version_number:
            return True
    send_ref = conn.execute(
        """SELECT 1
           FROM review_send_versions sv
           JOIN review_marks m ON m.thread_id = sv.thread_id
           WHERE m.path = ? AND sv.version = ?
           LIMIT 1""",
        (path, int(version_number)),
    ).fetchone()
    return send_ref is not None


def record_save_with_conflicts(
    conn: sqlite3.Connection,
    home: Path,
    path: str,
    *,
    author: str = "You",
    summary: str = "Manual edit",
    kind: str = "manual",
    merge_window_sec: float = 120.0,
    expected_sha256: str | None = None,
    accepted_suggestion_ids: list[str] | tuple[str, ...] | None = None,
    mark_rebinds: list[tuple[str, int, str | None]] | tuple[tuple[str, int, str | None], ...] | None = None,
    now: float | None = None,
) -> tuple[int, list[str]]:
    if kind not in VERSION_KINDS:
        raise ValueError(f"Unsupported review version kind: {kind!r}")
    if isinstance(merge_window_sec, bool) or not math.isfinite(float(merge_window_sec)) or merge_window_sec < 0:
        raise ValueError("merge_window_sec must be a non-negative finite number")
    ensure(conn)
    blob, stamp, data = _hash_and_maybe_read(path, max_blob_bytes=MAX_HISTORY_BLOB_BYTES)
    if expected_sha256 is not None:
        normalized_expected = expected_sha256.strip().lower()
        if blob != normalized_expected:
            raise ValueError(
                "Saved file changed on disk before history could record the save receipt."
            )
    if data is not None:
        publish_blob(home, path, data)
    ts = time.time() if now is None else float(now)
    latest = conn.execute(
        """SELECT number, blob, author, created_at, edits, kind, updated_at
           FROM review_versions
           WHERE path = ?
           ORDER BY number DESC LIMIT 1""",
        (path,),
    ).fetchone()
    can_merge = False
    if kind == "manual" and not accepted_suggestion_ids and latest is not None:
        latest_number, latest_blob, latest_author, latest_created, latest_edits, latest_kind, latest_updated = latest
        last_ts = float(latest_updated if latest_updated is not None else latest_created)
        within_window = (ts - last_ts) <= float(merge_window_sec)
        has_mark = _mark_references_version(conn, path, int(latest_number))
        has_suggestion = (
            conn.execute(
                "SELECT 1 FROM review_suggestions WHERE path=? AND base_hash=? LIMIT 1",
                (path, latest_blob),
            ).fetchone()
            is not None
        )
        has_send_hash = (
            conn.execute(
                """SELECT 1
                   FROM review_send_versions sv
                   JOIN review_marks m ON m.thread_id = sv.thread_id
                   WHERE m.path = ? AND sv.source_hash = ?
                   LIMIT 1""",
                (path, latest_blob),
            ).fetchone()
            is not None
        )
        can_merge = (
            latest_kind == "manual"
            and latest_author == author
            and latest_edits == "[]"
            and within_window
            and not has_mark
            and not has_suggestion
            and not has_send_hash
        )
    if can_merge:
        assert latest is not None
        version_number = int(latest[0])
        conn.execute(
            """UPDATE review_versions
               SET hash=?, blob=?, updated_at=?, merged_count=COALESCE(merged_count, 1) + 1, summary=?
               WHERE path=? AND number=?""",
            (blob, blob, ts, summary, path, version_number),
        )
    else:
        version_number = revision(
            conn,
            path,
            blob,
            author,
            [],
            kind=kind,
            summary=summary,
            merged_count=1,
            now=ts,
            updated_at=ts,
        )
    conn.execute(
        """INSERT INTO review_documents(path,disk_hash,disk_stamp) VALUES(?,?,?)
        ON CONFLICT(path) DO UPDATE SET disk_hash=excluded.disk_hash,disk_stamp=excluded.disk_stamp""",
        (path, blob, stamp),
    )
    conflict_ids: list[str] = []
    if accepted_suggestion_ids:
        seen_ids: set[str] = set()
        for raw_sid in accepted_suggestion_ids:
            sid = str(raw_sid).strip()
            if not sid or sid in seen_ids:
                continue
            seen_ids.add(sid)
            changed = conn.execute(
                """UPDATE review_suggestions
                   SET status='accepted', updated_at=?
                   WHERE id=? AND path=? AND status='pending'""",
                (ts, sid, path),
            ).rowcount
            if not changed:
                existing = conn.execute(
                    "SELECT status FROM review_suggestions WHERE id=? AND path=?",
                    (sid, path),
                ).fetchone()
                if existing is None or existing[0] != "accepted":
                    conflict_ids.append(sid)
    if mark_rebinds:
        for thread_id, new_page, new_key in mark_rebinds:
            row = conn.execute(
                """SELECT t.subject_json
                   FROM review_marks m
                   JOIN comment_threads t ON t.id = m.thread_id
                   WHERE m.thread_id = ? AND m.path = ?""",
                (thread_id, path),
            ).fetchone()
            if row is None:
                continue
            subject = json.loads(row[0])
            subject["page"] = int(new_page)
            subject["key"] = new_key
            conn.execute(
                "UPDATE comment_threads SET subject_json = ? WHERE id = ?",
                (json.dumps(subject, ensure_ascii=False), thread_id),
            )
    return version_number, conflict_ids


def record_save(
    conn: sqlite3.Connection,
    home: Path,
    path: str,
    *,
    author: str = "You",
    summary: str = "Manual edit",
    kind: str = "manual",
    merge_window_sec: float = 120.0,
    expected_sha256: str | None = None,
    accepted_suggestion_ids: list[str] | tuple[str, ...] | None = None,
    mark_rebinds: list[tuple[str, int, str | None]] | tuple[tuple[str, int, str | None], ...] | None = None,
    now: float | None = None,
) -> int:
    version_number, _ = record_save_with_conflicts(
        conn,
        home,
        path,
        author=author,
        summary=summary,
        kind=kind,
        merge_window_sec=merge_window_sec,
        expected_sha256=expected_sha256,
        accepted_suggestion_ids=accepted_suggestion_ids,
        mark_rebinds=mark_rebinds,
        now=now,
    )
    return version_number


def _outstanding_sends(
    conn,
    thread_id: str,
    repeat: int,
    addressed_version: int | None,
    addressed_entry: int | None,
) -> tuple[int | None, bool, list[tuple[int, list[tuple[str | None, str | None, str | None]]]]]:
    if addressed_version is not None and addressed_entry is None:
        return None, False, []
    threshold = max(repeat, addressed_entry or 0)
    rows = conn.execute(
        """SELECT id, number FROM comment_entries
           WHERE thread_id=? AND author_type='user' AND kind IN ('note','ask') AND number>?
           ORDER BY number ASC""",
        (thread_id, threshold),
    ).fetchall()
    if not rows:
        return None, False, []
    latest_user = int(rows[-1][1])
    latest_fully_delivered = False
    delivered: list[tuple[int, list[tuple[str | None, str | None, str | None]]]] = []
    for entry_id, entry_number in rows:
        snaps = conn.execute(
            "SELECT id, label, target_id, agent_id FROM comment_entry_recipients WHERE entry_id=?",
            (entry_id,),
        ).fetchall()
        if not snaps:
            continue
        accepted: list[tuple[str | None, str | None, str | None]] = []
        for snap_id, label, target_id, agent_id in snaps:
            receipt = conn.execute(
                """SELECT state FROM comment_entry_receipts
                   WHERE entry_recipient_id=? ORDER BY number DESC LIMIT 1""",
                (snap_id,),
            ).fetchone()
            if receipt and receipt[0] == "accepted_by_bus":
                accepted.append((label, target_id, agent_id))
        if accepted:
            delivered.append((int(entry_number), accepted))
        if int(entry_number) == latest_user:
            latest_fully_delivered = len(accepted) == len(snaps)
    return latest_user, latest_fully_delivered, delivered


def latest_pending_send_entry(conn, thread_id: str) -> int | None:
    row = conn.execute(
        """SELECT m.hidden, m.addressed_version, m.addressed_entry, COALESCE(r.through_entry, 0)
           FROM review_marks m
           LEFT JOIN review_repeat r ON r.thread_id = m.thread_id
           WHERE m.thread_id = ?""",
        (thread_id,),
    ).fetchone()
    if not row or row[0]:
        return None
    _, addressed_version, addressed_entry, repeat = row
    latest_user, latest_fully_delivered, delivered = _outstanding_sends(
        conn, thread_id, repeat, addressed_version, addressed_entry
    )
    if latest_user is None or not latest_fully_delivered or not delivered or delivered[-1][0] != latest_user:
        return None
    return latest_user


def _author_matches_recipients(
    author: str, recipients: list[tuple[str | None, str | None, str | None]]
) -> bool:
    needle = author.strip().casefold()
    if not needle:
        return False
    return any(
        bool(value) and str(value).strip().casefold() == needle
        for triplet in recipients
        for value in triplet
    )


def _pending_send_entry(
    conn,
    thread_id: str,
    repeat: int,
    addressed_version: int | None,
    addressed_entry: int | None,
    author: str,
    for_entry: int | None = None,
) -> int:
    latest_user, latest_fully_delivered, delivered = _outstanding_sends(
        conn, thread_id, repeat, addressed_version, addressed_entry
    )
    if latest_user is None or not delivered:
        raise ValueError("This review note has no pending send to answer")
    if not latest_fully_delivered or delivered[-1][0] != latest_user:
        raise ValueError("This review note has a newer unsent instruction")
    latest_recipients = delivered[-1][1]
    if for_entry is not None:
        if for_entry not in {num for num, _ in delivered}:
            raise ValueError("This review note has no matching pending send for that entry")
        if for_entry != latest_user:
            raise ValueError("A newer review instruction is pending; fetch history and answer the latest send")
        if not _author_matches_recipients(author, latest_recipients):
            raise ValueError("This review send was addressed to a different recipient")
        return for_entry
    if len(delivered) == 1:
        if not _author_matches_recipients(author, latest_recipients):
            raise ValueError("This review send was addressed to a different recipient")
        return delivered[0][0]
    matched = [num for num, recips in delivered if _author_matches_recipients(author, recips)]
    if len(matched) == 1 and matched[0] == latest_user:
        return latest_user
    if matched and latest_user not in matched:
        raise ValueError("A newer review instruction is pending; fetch history and answer the latest send")
    if not matched:
        raise ValueError("This review send was addressed to a different recipient")
    raise ValueError("Multiple pending sends are open on this note; fetch history and specify --for-entry")


def record_send_version(
    conn: sqlite3.Connection, thread_id: str, entry_number: int, version_number: int
) -> None:
    ensure(conn)
    mark_row = conn.execute(
        "SELECT path FROM review_marks WHERE thread_id=?",
        (thread_id,),
    ).fetchone()
    source_hash: str | None = None
    if mark_row and mark_row[0]:
        source_hash = str(version(conn, str(mark_row[0]), int(version_number))[2])
    existing = conn.execute(
        "SELECT version, source_hash FROM review_send_versions WHERE thread_id=? AND entry_number=?",
        (thread_id, int(entry_number)),
    ).fetchone()
    if existing is not None:
        existing_version = int(existing[0])
        existing_hash = existing[1]
        if existing_version != int(version_number) or (
            existing_hash is not None
            and source_hash is not None
            and str(existing_hash) != source_hash
        ):
            raise ValueError(
                f"Send entry {int(entry_number)} is already bound to v{existing_version}"
            )
        if existing_hash is None and source_hash is not None:
            conn.execute(
                "UPDATE review_send_versions SET source_hash=? WHERE thread_id=? AND entry_number=?",
                (source_hash, thread_id, int(entry_number)),
            )
        return
    conn.execute(
        """INSERT INTO review_send_versions(thread_id, entry_number, version, source_hash)
           VALUES(?, ?, ?, ?)""",
        (thread_id, int(entry_number), int(version_number), source_hash),
    )


def addressed_witness_for_entry(
    conn: sqlite3.Connection,
    thread_id: str,
    entry_number: int | None,
    fallback_version: int | None,
) -> tuple[int | None, str | None]:
    if entry_number is not None:
        ensure(conn)
        row = conn.execute(
            "SELECT version, source_hash FROM review_send_versions WHERE thread_id=? AND entry_number=?",
            (thread_id, int(entry_number)),
        ).fetchone()
        if row and isinstance(row[0], int) and not isinstance(row[0], bool):
            frozen_hash = str(row[1]) if isinstance(row[1], str) and row[1] else None
            return int(row[0]), frozen_hash
    if isinstance(fallback_version, int) and not isinstance(fallback_version, bool):
        return int(fallback_version), None
    return None, None


def addressed_version_for_entry(
    conn: sqlite3.Connection,
    thread_id: str,
    entry_number: int | None,
    fallback_version: int | None,
) -> int | None:
    resolved_version, _ = addressed_witness_for_entry(
        conn, thread_id, entry_number, fallback_version
    )
    return resolved_version


def resolve_suggestion_base(
    conn: sqlite3.Connection,
    home: Path,
    thread_id: str,
    kind: str,
    raw_subject: str,
    path: str,
    author: str,
    *,
    base_version: int | None = None,
    for_entry: int | None = None,
) -> str:
    ensure(conn)
    observe(conn, home, path)
    if kind == "file_mark":
        row = conn.execute(
            """SELECT m.hidden, m.kept_version, m.addressed_version, m.addressed_entry, COALESCE(r.through_entry, 0)
               FROM review_marks m
               LEFT JOIN review_repeat r ON r.thread_id = m.thread_id
               WHERE m.thread_id = ?""",
            (thread_id,),
        ).fetchone()
        if not row or row[0]:
            raise ValueError("This discussion has no active review mark")
        _, kept_version, addressed_version, addressed_entry, repeat = row
        subject_obj = json.loads(raw_subject) if raw_subject else {}
        fallback_anchored = kept_version or addressed_version or (
            subject_obj.get("version") if isinstance(subject_obj, dict) else None
        )
        _, _, delivered = _outstanding_sends(
            conn, thread_id, repeat, addressed_version, addressed_entry
        )
        if base_version is not None or for_entry is not None or delivered:
            delivered_entry = _pending_send_entry(
                conn,
                thread_id,
                repeat,
                addressed_version,
                addressed_entry,
                author,
                for_entry=for_entry,
            )
            anchored_version, frozen_hash = addressed_witness_for_entry(
                conn, thread_id, delivered_entry, fallback_anchored
            )
            if base_version is not None:
                if (
                    for_entry is not None
                    and anchored_version is not None
                    and base_version != anchored_version
                ):
                    raise ValueError(
                        f"Addressed send entry {for_entry} targets v{anchored_version}, not v{base_version}"
                    )
                resolved_hash = str(version(conn, path, base_version)[2])
                if (
                    frozen_hash is not None
                    and anchored_version == base_version
                    and resolved_hash != frozen_hash
                ):
                    raise ValueError(
                        f"Addressed rendition v{base_version} no longer matches frozen send hash"
                    )
                return frozen_hash if (frozen_hash is not None and anchored_version == base_version) else resolved_hash
            if anchored_version is not None:
                resolved_hash = str(version(conn, path, anchored_version)[2])
                if frozen_hash is not None and resolved_hash != frozen_hash:
                    raise ValueError(
                        f"Addressed rendition v{anchored_version} no longer matches frozen send hash"
                    )
                return frozen_hash or resolved_hash
        anchored_version = addressed_version_for_entry(conn, thread_id, None, fallback_anchored)
        if anchored_version is not None:
            return str(version(conn, path, anchored_version)[2])
        return str(version(conn, path)[2])
    if for_entry is not None:
        raise ValueError("--for-entry requires a file review mark")
    if base_version is not None:
        return str(version(conn, path, base_version)[2])
    return str(version(conn, path)[2])


def return_file(conn, home, thread_id, reply_id, candidate, base, author, for_entry=None):
    row = conn.execute(
        """SELECT m.path, m.hidden, m.addressed_version, m.addressed_entry, COALESCE(r.through_entry, 0)
           FROM review_marks m
           LEFT JOIN review_repeat r ON r.thread_id = m.thread_id
           WHERE m.thread_id = ?""",
        (thread_id,),
    ).fetchone()
    if not row or row[1]:
        raise ValueError("This discussion has no active review mark")
    path, _, addressed_version, addressed_entry, repeat = row
    delivered_entry = _pending_send_entry(
        conn, thread_id, repeat, addressed_version, addressed_entry, author, for_entry=for_entry
    )
    candidate = canonical(str(Path(candidate).absolute()))
    if MEDIA[Path(candidate).suffix.lower()] != MEDIA[Path(path).suffix.lower()]:
        raise ValueError("Returned file must have the same media type")
    observe(conn, home, path)
    latest, _, last_blob, _ = version(conn, path)
    data, _ = read_bytes(candidate)
    blob = publish_blob(home, path, data)
    # Multiple addressed pins may refer to one returned version. A stale
    # distinct result must be rebased before it can supersede the latest one.
    previous_return = conn.execute(
        "SELECT 1 FROM review_returns WHERE path=? AND version=? AND base=? AND author=?",
        (path, latest, base, author),
    ).fetchone()
    replayed = bool(blob == last_blob and previous_return)
    if replayed:
        returned = latest
    elif latest != base:
        raise ValueError("Review version changed; fetch history and rebase the change")
    elif blob == last_blob:
        raise ValueError("The returned file contains no change")
    else:
        returned = revision(conn, path, blob, author, [], kind="return", summary=f"Returned by {author}")
        conn.execute("INSERT INTO review_returns VALUES(?,?,?,?)", (path, returned, base, author))
    conn.execute(
        "UPDATE review_marks SET addressed_version=?,addressed_entry=? WHERE thread_id=?",
        (returned, delivered_entry, thread_id),
    )
    base_blob = version(conn, path, base)[2]
    return returned, blob, base_blob, replayed


def export_sidecar(conn, path) -> str | None:
    rows = conn.execute(
        """SELECT m.number,t.id,t.ref_number,t.subject_json,t.state,m.kept_version,
        m.addressed_version,m.addressed_entry,m.hidden FROM review_marks m JOIN comment_threads t ON t.id=m.thread_id
        WHERE m.path=? ORDER BY m.number""",
        (path,),
    ).fetchall()
    vs = versions(conn, path)
    sugs = suggestions(conn, path)
    previous = conn.execute(
        "SELECT sidecar_hash FROM review_documents WHERE path=?", (path,)
    ).fetchone()[0]
    if not previous and not rows and not sugs and all(v["author"] == "File" and not v["edits"] for v in vs):
        return None
    marks = []
    for number, tid, ref, subject, state, kept, addressed, addressed_entry, hidden in rows:
        if hidden:
            continue
        entries = [
            dict(id=i, number=n, kind=k, author_id=a, author=b, body=body, created_at=int(at * 1000))
            for i, n, k, a, b, body, at in conn.execute(
                """SELECT id,number,kind,author_id,author_label,body,created_at
                       FROM comment_entries WHERE thread_id=? ORDER BY number""",
                (tid,),
            )
        ]
        if addressed_entry and any(
            e["number"] > addressed_entry and e["kind"] in ("ask", "note") for e in entries
        ):
            addressed = None
        marks.append(
            dict(
                number=number,
                thread_id=tid,
                ref=f"TH-{ref}",
                subject=json.loads(subject),
                state=state,
                kept_version=kept,
                addressed_version=addressed,
                entries=entries,
            )
        )
    payload = {"schema": "lens.file-review.v1", "file": Path(path).name, "versions": vs, "marks": marks}
    if sugs:
        payload["suggestions"] = sugs
    data = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode()
    desired = hashlib.sha256(data).hexdigest()
    dest = Path(path + ".review.json")
    try:
        try:
            info = dest.lstat()
            if not stat.S_ISREG(info.st_mode):
                return "Sidecar path belongs to another file"
            with dest.open("rb") as stream:
                digest = hashlib.sha256()
                for chunk in iter(lambda: stream.read(65536), b""):
                    digest.update(chunk)
                existing = digest.hexdigest()
        except FileNotFoundError:
            existing = None
        if existing == desired:
            pass
        elif existing != previous:
            return "Sidecar changed outside Lens"
        else:
            _atomic_write(dest, data)
        if previous != desired:
            conn.execute("UPDATE review_documents SET sidecar_hash=? WHERE path=?", (desired, path))
    except OSError as exc:
        return f"Sidecar pending: {exc.strerror or str(exc)}"
    return None
