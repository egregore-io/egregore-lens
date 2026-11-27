"""Versioned file reviews, shared by the bridge and the stdlib-only TH reply CLI.

The database owns the version index and comments. Original bytes live in
immutable, content-addressed files in the same Lens data home. A version is
those bytes plus its text replacements and geometry; a new source file resets
the replacement list. Published sidecars are derived from committed records.
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import stat
import tempfile
import time
from pathlib import Path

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


def ensure(conn: sqlite3.Connection) -> None:
    conn.execute("""CREATE TABLE IF NOT EXISTS review_documents (
        path TEXT PRIMARY KEY, disk_hash TEXT NOT NULL, disk_stamp TEXT NOT NULL, sidecar_hash TEXT)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS review_versions (
        path TEXT NOT NULL, number INTEGER NOT NULL, hash TEXT NOT NULL, blob TEXT NOT NULL,
        author TEXT NOT NULL, created_at REAL NOT NULL, edits TEXT NOT NULL,
        PRIMARY KEY(path,number))""")
    conn.execute("""CREATE TABLE IF NOT EXISTS review_marks (
        thread_id TEXT PRIMARY KEY REFERENCES comment_threads(id) ON DELETE CASCADE,
        path TEXT NOT NULL, number INTEGER NOT NULL, kept_version INTEGER, addressed_version INTEGER,
        addressed_entry INTEGER, hidden INTEGER NOT NULL DEFAULT 0, UNIQUE(path,number))""")
    conn.execute("""CREATE TABLE IF NOT EXISTS review_repeat (thread_id TEXT PRIMARY KEY REFERENCES
        comment_threads(id) ON DELETE CASCADE, through_entry INTEGER NOT NULL)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS review_returns (
        path TEXT NOT NULL, version INTEGER NOT NULL, base INTEGER NOT NULL, author TEXT NOT NULL,
        PRIMARY KEY(path,version))""")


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


def _stamp(info: os.stat_result) -> str:
    return f"{info.st_dev}:{info.st_ino}:{info.st_size}:{info.st_mtime_ns}:{info.st_ctime_ns}"


def read_bytes(path: str) -> tuple[bytes, str]:
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
            raise ValueError("Review requires a regular file up to 16 MiB")
        data = stream.read(MAX_BYTES + 1)
        if (
            len(data) != info.st_size
            or _stamp(info) != _stamp(os.fstat(fd))
            or _stamp(info) != _stamp(os.stat(path))
        ):
            raise ValueError("File changed while reading its review")
    return data, _stamp(info)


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
                os.fchmod(out.fileno(), 0o400)
            os.fsync(out.fileno())
        os.replace(name, dest)
    finally:
        Path(name).unlink(missing_ok=True)


def revision(conn, path, blob, author, edits) -> int:
    serial = json.dumps(edits, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    fingerprint = hashlib.sha256(blob.encode() + b"\0" + serial.encode()).hexdigest() if edits else blob
    last = conn.execute(
        "SELECT COALESCE(MAX(number),0) FROM review_versions WHERE path=?", (path,)
    ).fetchone()[0]
    conn.execute(
        "INSERT INTO review_versions VALUES(?,?,?,?,?,?,?)",
        (path, last + 1, fingerprint, blob, author, time.time(), serial),
    )
    return last + 1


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
    if row and row[1] == _stamp(info):
        return
    data, stamp = read_bytes(path)
    blob = publish_blob(home, path, data)
    if not row or row[0] != blob:
        revision(conn, path, blob, "File", [])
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
        """SELECT number,hash,author,created_at,edits,blob FROM review_versions
        WHERE path=? ORDER BY number""",
        (path,),
    )
    result = []
    for number, digest, author, created, raw, blob in rows:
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
            )
        )
    return result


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
    if blob == last_blob and previous_return:
        returned = latest
    elif latest != base:
        raise ValueError("Review version changed; fetch history and rebase the change")
    elif blob == last_blob:
        raise ValueError("The returned file contains no change")
    else:
        returned = revision(conn, path, blob, author, [])
        conn.execute("INSERT INTO review_returns VALUES(?,?,?,?)", (path, returned, base, author))
    conn.execute(
        "UPDATE review_marks SET addressed_version=?,addressed_entry=? WHERE thread_id=?",
        (returned, delivered_entry, thread_id),
    )


def export_sidecar(conn, path) -> str | None:
    rows = conn.execute(
        """SELECT m.number,t.id,t.ref_number,t.subject_json,t.state,m.kept_version,
        m.addressed_version,m.addressed_entry,m.hidden FROM review_marks m JOIN comment_threads t ON t.id=m.thread_id
        WHERE m.path=? ORDER BY m.number""",
        (path,),
    ).fetchall()
    vs = versions(conn, path)
    previous = conn.execute(
        "SELECT sidecar_hash FROM review_documents WHERE path=?", (path,)
    ).fetchone()[0]
    if not previous and not rows and all(v["author"] == "File" and not v["edits"] for v in vs):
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
