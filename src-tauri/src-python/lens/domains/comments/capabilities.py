"""Reply capabilities: minting, credential files, reconciliation, local reply
admission and revocation. Nothing here sends anything.

A capability is minted per admitted comment-recipient: 32 random bytes whose
digest only is stored, bound to the store identity and the host-derived
profile binding (``sha256("lens.comment-reply.v2\\0" + profile_binding +
"\\0" + store_identity_id + "\\0" + secret)``), with a fixed 24 h expiry and
single use. The raw token exists only in a private credential file:
``<data home>/comment-reply/credentials/<request_id>`` (mode 0600 inside
0700 directories owned by this user, created with ``O_EXCL|O_NOFOLLOW``; the
configured data home itself must not be a symlink), written and fsynced
inside the issuing transaction before commit: each newly created directory
into its parent, then each file, then the credential directory. A crash
before commit leaves orphan files that carry no authority; reconciliation,
which holds the same writer lock as issuance, removes them. A committed
capability whose file is missing, corrupt or unsafe is reported unavailable
and never reminted. Removing a file is tidying, never a guarantee: no
authority depends on a file's absence.

Reply admission (``admit_local_reply``) accepts a body for one capability, in
one transaction: verify the token digest, state, expiry and bindings, append
the reply (``source = 'local_reply_door'``, authored by the capability's
captured recipient), consume the capability. An identical resubmission of an
accepted reply recovers the same receipt even after expiry or close, with no
append, no content and no event. Refusals carry only a code.

No production code path mints a capability: issuance (``mint_capabilities``,
``admission_result``) waited for bundled-consumer admission (C34), and since the prior implementation
 Lens admits no comment at all (a Send is ``comments.entry_address``). The
reply door still honours capability rows a store already holds; tests seed such legacy
rows with these two functions.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import os
import re
import secrets
import sqlite3
import stat
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.comments.authority import (
    _data_home,
    peer_problem,
    profile_binding,
    profile_binding_or_unavailable,
    read_store_identity,
)
from lens.domains.comments.metadata import canonical_json
from lens.domains.comments.metadata import validate_metadata_payload as validate_metadata
from lens.domains.comments.threads import _CHANGE_CHANNEL, _comment_write, _event, _export_review_thread, _read_thread
from lens.domains.projects import board_lane
from lens.domains.projects.action_board_rules import entity_id, multiline_text
from lens.schemas import CommentAdmissionResult, CommentAdmittedRecipient, CommentReplyReceipt
from lens.schemas import CommentRecipientIdentity

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

CAPABILITY_LIFETIME_MS = 86_400_000
TOKEN_BYTES = 32
REPLY_BODY_MAX = 8000
ENVELOPE_MAX_BYTES = 64 * 1024
RECONCILE_MAX_ENTRIES = 10_000
_FILE_HEADER = "lens-comment-reply-v1"
_REQUEST_ID = re.compile(r"[0-9a-f]{32}")
_AUTHORITY_REF_MAX = 256


class ReplyRefused(RuntimeError):
    """A local reply was refused. The message carries only the code."""

    def __init__(self, code: str) -> None:
        super().__init__(f"reply refused: {code}")
        self.code = code


def _now_ms() -> int:
    return int(time.time() * 1000)


def capability_digest(binding: str, store_identity_id: str, secret: bytes) -> str:
    raw = (
        b"lens.comment-reply.v2\0" + binding.encode() + b"\0" + store_identity_id.encode()
        + b"\0" + bytes(secret)
    )
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def submission_digest(body: str, metadata_json: str) -> str:
    encoded = body.encode("utf-8")
    raw = (
        b"lens.comment-reply.submission.v1\0" + len(encoded).to_bytes(8, "big") + encoded
        + metadata_json.encode("utf-8")
    )
    return "sha256:" + hashlib.sha256(raw).hexdigest()


# ---------------------------------------------------------------------------
# Credential files
# ---------------------------------------------------------------------------


def _private_directory(path: Path, label: str) -> None:
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) & 0o077:
        raise RuntimeError(f"the {label} must be a private directory owned by this user")


def credentials_folder() -> Path:
    """Where the credential files live: under the CONFIGURED data home (the
    canonical realpath is used only for the profile binding)."""
    return Path(os.path.abspath(_data_home())) / "comment-reply" / "credentials"


def credentials_dir_fd(*, create: bool) -> int | None:
    """Open the credential directory, or None when it does not exist and
    ``create`` is false.

    Every level is checked without following symlinks: the CONFIGURED data
    home itself (``lstat``, then opened with ``O_NOFOLLOW`` and re-checked
    with ``fstat``, so a symlinked home is refused, never adopted), then
    ``comment-reply`` and ``credentials`` relative to their parent's
    descriptor. Each must be a real directory owned by this user with no
    group or other bits; nothing is ever chmodded or adopted.

    With ``create`` (issuance only), each level's parent is fsynced on EVERY
    call, after its directory is created or found: the data home for
    ``comment-reply`` and ``comment-reply`` for ``credentials``. A directory
    that already exists may come from an attempt whose parent fsync failed,
    or from before a crash, so its entry is never assumed durable and no
    in-memory "already synced" state exists to lose on restart. Both entries
    are therefore durable before the issuer writes its files, fsyncs the
    credential directory and commits. The cost is two directory fsyncs per
    issuance (one per admitted comment, beside one fsync per credential
    file); reads (``create`` false) sync nothing.
    """
    # A Windows profile binding can identify a cache, but cannot prove
    # ownership or privacy of a legacy Unix reply key.
    if not all(hasattr(os, name) for name in ("geteuid", "fchmod", "O_DIRECTORY", "O_NOFOLLOW")):
        if create:
            raise RuntimeError("Local reply keys require private Unix files.")
        return None
    home = Path(os.path.abspath(_data_home()))
    try:
        _private_directory(home, "data home")
    except FileNotFoundError as exc:
        raise RuntimeError("the data home is missing") from exc

    def private(fd: int, label: str) -> None:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) & 0o077:
            raise RuntimeError(f"the {label} must be a private directory owned by this user")

    try:
        fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError as exc:
        raise RuntimeError("the data home must be a private directory owned by this user") from exc
    try:
        private(fd, "data home")
        for part in ("comment-reply", "credentials"):
            try:
                os.stat(part, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                if not create:
                    return None
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            st = os.stat(part, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) & 0o077:
                raise RuntimeError("the credential directory must be a private directory owned by this user")
            if create:
                os.fsync(fd)  # this level's entry is durable in its parent, new or not
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
            private(fd, "credential directory")
        opened, fd = fd, -1
        return opened
    finally:
        if fd >= 0:
            os.close(fd)


def _write_credential_file(dir_fd: int, request_id: str, secret: bytes) -> None:
    fd = os.open(request_id, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
    try:
        os.fchmod(fd, 0o600)
        encoded = base64.urlsafe_b64encode(bytes(secret)).decode("ascii").rstrip("=")
        data = f"{_FILE_HEADER}\n{encoded}\n".encode("ascii")
        while data:
            written = os.write(fd, data)
            data = data[written:]
        os.fsync(fd)
    finally:
        os.close(fd)


def write_credentials(entries: list[tuple[str, bytes]], sink: list[str]) -> list[str]:
    """Write and fsync each credential file, then fsync the directory.

    Every name written is appended to ``sink`` so the caller can discard the
    files if its transaction rolls back.
    """
    dir_fd = credentials_dir_fd(create=True)
    assert dir_fd is not None
    try:
        for request_id, secret in entries:
            _write_credential_file(dir_fd, request_id, secret)
            sink.append(request_id)
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)
    return list(sink)


def _unlink_names(names: list[str]) -> None:
    if not names:
        return
    try:
        dir_fd = credentials_dir_fd(create=False)
    except (OSError, RuntimeError) as exc:
        # Bounded: a count and the error class only, never a request id,
        # path or credential. Reconciliation removes the files later.
        logger.warning(
            "[comments] could not tidy %d credential file(s): the credential directory"
            " could not be opened (%s)",
            len(names),
            type(exc).__name__,
        )
        return
    if dir_fd is None:
        return
    try:
        for name in names:
            try:
                os.unlink(name, dir_fd=dir_fd)
            except FileNotFoundError:
                pass
        os.fsync(dir_fd)
    except OSError as exc:
        logger.warning(
            "[comments] could not tidy %d credential file(s) (%s)", len(names), type(exc).__name__
        )
    finally:
        os.close(dir_fd)


def _discard_files_after_rollback(names: list[str]) -> None:
    """Best effort after an in-process rollback; reconciliation is the guarantee."""
    _unlink_names(list(names))


def _credential_matches(dir_fd: int | None, request_id: str, digest: str, binding: str, store_id: str) -> bool:
    if dir_fd is None:
        return False
    try:
        st = os.stat(request_id, dir_fd=dir_fd, follow_symlinks=False)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o600:
            return False
        fd = os.open(request_id, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
        try:
            raw = os.read(fd, 4096).decode("ascii")
        finally:
            os.close(fd)
        lines = raw.splitlines()
        if len(lines) != 2 or lines[0] != _FILE_HEADER:
            return False
        secret = base64.urlsafe_b64decode(lines[1] + "=" * (-len(lines[1]) % 4))
        if len(secret) != TOKEN_BYTES:
            return False
        return hmac.compare_digest(capability_digest(binding, store_id, secret), digest)
    except (OSError, ValueError, UnicodeDecodeError):
        return False


# ---------------------------------------------------------------------------
# Minting and the admission result
# ---------------------------------------------------------------------------


def mint_capabilities(
    conn: Any,
    thread_id: str,
    entry_id: str,
    authority: Any,
    issued: list[tuple[str, tuple[str, ...], dict[str, Any]]],
    now_ms: int,
    sink: list[str],
) -> list[str]:
    """Insert one issued capability per snapshot row and write its credential
    file, inside the caller's transaction (files are durable before commit)."""
    entries: list[tuple[str, bytes]] = []
    for snapshot_id, identity, part in issued:
        secret = secrets.token_bytes(TOKEN_BYTES)
        request_id = secrets.token_hex(16)
        conn.execute(
            """
            INSERT INTO comment_reply_capabilities (id, request_id, entry_recipient_id, entry_id,
                thread_id, store_identity_id, profile_binding, authority_kind, authority_account_uid,
                authority_ref, project_id, kind, source, target_id, link_id, label, digest,
                issued_at_ms, expires_at_ms, state)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued')
            """,
            (
                uuid.uuid4().hex, request_id, snapshot_id, entry_id, thread_id,
                authority.store_identity_id, authority.profile_binding, authority.kind,
                authority.account_uid, authority.ref, *identity, part["link_id"], part["label"],
                capability_digest(authority.profile_binding, authority.store_identity_id, secret),
                now_ms, now_ms + CAPABILITY_LIFETIME_MS,
            ),
        )
        entries.append((request_id, secret))
    return write_credentials(entries, sink)


def admission_result(conn: Any, entry_id: str, *, replayed: bool) -> CommentAdmissionResult:
    """The frozen admission: snapshot rows, capability states and credential
    availability. Never the secret or its digest."""
    admitted = conn.execute(
        "SELECT admitted_at_ms FROM comment_entry_admissions WHERE entry_id = ?", (entry_id,)
    ).fetchone()
    rows = conn.execute(
        """
        SELECT s.id, s.origin, s.project_id, s.kind, s.source, s.target_id, s.label, s.link_id,
               s.mention_ordinal, c.request_id, c.state, c.expires_at_ms, c.digest,
               c.profile_binding, c.store_identity_id
        FROM comment_entry_recipients s
        JOIN comment_reply_capabilities c ON c.entry_recipient_id = s.id
        WHERE s.entry_id = ?
        ORDER BY s.admitted_at, s.rowid
        """,
        (entry_id,),
    ).fetchall()
    binding = profile_binding_or_unavailable()
    folder = credentials_folder()
    try:
        dir_fd = credentials_dir_fd(create=False)
    except (OSError, RuntimeError):
        dir_fd = None
    try:
        recipients = []
        for row in rows:
            (snapshot_id, origin, project_id, kind, source, target_id, label, link_id, ordinal,
             request_id, state, expires_at_ms, digest, row_binding, store_id) = row
            present = row_binding == binding and _credential_matches(
                dir_fd, str(request_id), str(digest), binding, str(store_id)
            )
            recipients.append(CommentAdmittedRecipient(
                snapshot_id=str(snapshot_id),
                origin=str(origin),
                recipient=CommentRecipientIdentity(
                    project_id=str(project_id), kind=str(kind), source=str(source), target_id=str(target_id)
                ),
                label=str(label),
                link_id=None if link_id is None else str(link_id),
                mention_ordinal=None if ordinal is None else int(ordinal),
                request_id=str(request_id),
                capability_state=str(state),
                expires_at_ms=int(expires_at_ms),
                credential_path=str(folder / str(request_id)),
                credential="present" if present else "unavailable",
            ))
    finally:
        if dir_fd is not None:
            os.close(dir_fd)
    return CommentAdmissionResult(
        entry_id=entry_id,
        admitted_at_ms=int(admitted[0]) if admitted else 0,
        replayed=replayed,
        recipients=recipients,
    )


# ---------------------------------------------------------------------------
# Revocation
# ---------------------------------------------------------------------------


def revoke_issued(conn: Any, where: str, params: tuple[Any, ...], reason: str) -> list[str]:
    """Move matching issued capabilities to revoked, in the caller's
    transaction; returns their request ids (whose files the caller tidies
    after commit with ``tidy_credentials``)."""
    request_ids = [str(row[0]) for row in conn.execute(
        f"SELECT request_id FROM comment_reply_capabilities WHERE state = 'issued' AND ({where})", params
    ).fetchall()]
    if request_ids:
        conn.execute(
            f"UPDATE comment_reply_capabilities SET state = 'revoked', state_at_ms = ?, revoked_reason = ?"
            f" WHERE state = 'issued' AND ({where})",
            (_now_ms(), reason, *params),
        )
    return request_ids


#: The definite refusal of a runtime-link delete whose reply capabilities
#: cannot be proven: raised before the delete transaction wrote anything.
RUNTIME_LINK_PROOF_REFUSAL = (
    "comment store unavailable: reply capabilities cannot be proven, so the runtime link was not removed"
)


def runtime_link_revocation_proof(conn: Any) -> bool:
    """Prove, in the caller's runtime-link delete transaction and before it
    writes anything, whether reply capabilities can exist.

    False when ``comment_reply_capabilities`` is absent (no capability can
    exist), True when it is exactly the revision 2 table. Any other state refuses
    with ``CommentStoreUnavailable`` (``RUNTIME_LINK_PROOF_REFUSAL``). Database
    errors (I/O, a full disk, corruption) propagate unchanged. No
    availability gate: this holds while comments are degraded.
    """
    from lens.domains.comments.availability import CommentStoreUnavailable
    from lens.stores import comment_threads_migration as migration

    state = migration.table_state(conn, "comment_reply_capabilities")
    if state == "absent":
        return False
    if state == "exact":
        return True
    raise CommentStoreUnavailable(RUNTIME_LINK_PROOF_REFUSAL)


def revoke_capabilities_for_runtime_link(
    conn: Any,
    *,
    link_id: str,
    project_id: str,
    kind: str,
    source: str | None,
    target_id: str,
) -> list[str]:
    """Revoke (``target_deleted``) every ISSUED capability for a runtime link
    that is being deleted, in the caller's transaction (after a True proof).

    ``project_id`` scopes both branches: a row recorded against this link
    (``link_id``), or a row with no recorded link whose exact identity
    ``(project_id, kind, source, target_id)`` is the link's. A link with no
    source (legacy) matches by id only. Consumed and revoked rows are never
    touched. Returns the revoked request ids, whose files the caller tidies
    after commit.
    """
    if source is None:
        return revoke_issued(conn, "project_id = ? AND link_id = ?", (project_id, link_id), "target_deleted")
    return revoke_issued(
        conn,
        "project_id = ? AND (link_id = ? OR (link_id IS NULL AND kind = ? AND source = ? AND target_id = ?))",
        (project_id, link_id, kind, source, target_id),
        "target_deleted",
    )


def tidy_credentials(request_ids: list[str]) -> None:
    """After commit: unlink the files of capabilities that became terminal.
    Tidying only; authority never depends on a file's absence."""
    _unlink_names(list(request_ids))


async def cancel_reply_capability(request_id: str, _app_handle: "AppHandle") -> str:
    """Explicitly cancel an unused capability; returns its (terminal) state.
    Emits no change event (C39 adds only ``reply``)."""
    rid = entity_id(request_id, "request id")
    with _comment_write(after_move="unaffected") as conn:
        row = conn.execute("SELECT state FROM comment_reply_capabilities WHERE request_id = ?", (rid,)).fetchone()
        if row is None:
            raise RuntimeError("reply capability not found")
        revoked = revoke_issued(conn, "request_id = ?", (rid,), "cancelled")
        (state,) = conn.execute(
            "SELECT state FROM comment_reply_capabilities WHERE request_id = ?", (rid,)
        ).fetchone()
    tidy_credentials(revoked)
    return str(state)


async def revoke_for_authority(authority_ref: str, _app_handle: "AppHandle") -> int:
    """Revoke every unused capability issued under an originating grant.

    Wired when verifiable grants exist (C34); host_local_user capabilities
    carry no ref and are never matched. Emits no change event.
    """
    ref = str(authority_ref or "")
    if not ref or len(ref) > _AUTHORITY_REF_MAX:
        raise RuntimeError("invalid authority ref")
    with _comment_write(after_move="unaffected") as conn:
        revoked = revoke_issued(conn, "authority_ref = ?", (ref,), "access_revoked")
    tidy_credentials(revoked)
    return len(revoked)


# ---------------------------------------------------------------------------
# Reconciliation (same writer lock as issuance)
# ---------------------------------------------------------------------------


@dataclass
class ReconcileResult:
    kept: int = 0
    removed: int = 0
    skipped: int = 0


_RECONCILED: set[tuple[str, str]] = set()
_RECONCILED_LOCK = threading.Lock()


def reconcile_reply_credentials(*, max_entries: int = RECONCILE_MAX_ENTRIES) -> ReconcileResult:
    """Remove credential files that carry no live authority here.

    Holds ``BEGIN IMMEDIATE`` (the issuers' writer lock) through every row
    check, unlink and the directory fsync, so an issuer is never caught
    between its file fsync and its commit. Keeps a file only when its row is
    issued and bound to this data home's profile; leaves anything that is not
    a regular, private file owned by this user in place (logged). Never
    changes or mints a row.
    """
    result = ReconcileResult()
    with _comment_write(after_move="unaffected") as conn:
        dir_fd = credentials_dir_fd(create=False)
        if dir_fd is None:
            return result
        try:
            binding = profile_binding()
            removed = False
            for name in sorted(os.listdir(dir_fd))[:max_entries]:
                try:
                    st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if (
                    not stat.S_ISREG(st.st_mode)
                    or st.st_uid != os.geteuid()
                    or stat.S_IMODE(st.st_mode) != 0o600
                    or not _REQUEST_ID.fullmatch(name)
                ):
                    result.skipped += 1
                    logger.warning("[comments] left an unexpected entry in the credential directory")
                    continue
                row = conn.execute(
                    "SELECT state, profile_binding FROM comment_reply_capabilities WHERE request_id = ?",
                    (name,),
                ).fetchone()
                if row is not None and row[0] == "issued" and row[1] == binding:
                    result.kept += 1
                    continue
                os.unlink(name, dir_fd=dir_fd)
                result.removed += 1
                removed = True
            if removed:
                os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    return result


def reconcile_once() -> None:
    """Reconcile once per store and profile per process, before the first
    issuance or reply.

    Only a verified busy or locked store (``SQLITE_BUSY`` or
    ``SQLITE_LOCKED``, any extended code, e.g. the connector's busy timeout)
    is skipped: logged, and not retried until the next process start. Every
    other failure (I/O, a full disk, corruption, an unsafe credential
    directory, an unavailable store) propagates to the caller, so issuance
    and reply admission stop, and it is never recorded as a pass: the next
    call reconciles again.
    """
    import lens.stores.scaffold_cache as sc

    key = (profile_binding_or_unavailable(), os.path.realpath(sc.UI_CACHE_DB_PATH))
    with _RECONCILED_LOCK:
        if key in _RECONCILED:
            return
    try:
        reconcile_reply_credentials()
    except sqlite3.OperationalError as exc:
        code = getattr(exc, "sqlite_errorcode", None)
        name = getattr(exc, "sqlite_errorname", None)
        busy = isinstance(code, int) and (code & 0xFF) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
        if not busy or (name is not None and not str(name).startswith(("SQLITE_BUSY", "SQLITE_LOCKED"))):
            raise
        logger.warning("[comments] credential reconciliation skipped: the store is busy")
    with _RECONCILED_LOCK:
        _RECONCILED.add(key)


def reset_for_tests() -> None:
    with _RECONCILED_LOCK:
        _RECONCILED.clear()


# ---------------------------------------------------------------------------
# Local reply admission
# ---------------------------------------------------------------------------

_CAPABILITY_COLUMNS = (
    "id, entry_recipient_id, entry_id, thread_id, store_identity_id, profile_binding, target_id, "
    "label, link_id, digest, expires_at_ms, state, reply_entry_id, submission_digest, state_at_ms"
)


def _receipt(conn: Any, request_id: str, reply_entry_id: str, accepted_at_ms: int) -> CommentReplyReceipt:
    row = conn.execute("SELECT thread_id, number FROM comment_entries WHERE id = ?", (reply_entry_id,)).fetchone()
    thread = None if row is None else _read_thread(conn, str(row[0]))
    if row is None or thread is None:
        raise ReplyRefused("invalid_capability")
    return CommentReplyReceipt(
        request_id=request_id,
        reply_entry_id=reply_entry_id,
        reply_ref=f"{thread.ref}#{int(row[1])}",
        accepted_at_ms=int(accepted_at_ms),
    )


async def admit_local_reply(
    request_id: str,
    token: bytes,
    body: str,
    metadata: Any,
    peer: Any,
    app_handle: "AppHandle",
) -> CommentReplyReceipt:
    """Accept one reply for one capability (see the module docstring)."""
    if not isinstance(request_id, str) or not _REQUEST_ID.fullmatch(request_id):
        raise ReplyRefused("invalid_capability")
    if not isinstance(token, (bytes, bytearray)) or len(token) != TOKEN_BYTES:
        raise ReplyRefused("invalid_capability")
    if peer_problem(peer) is not None:
        raise ReplyRefused("invalid_capability")
    text = multiline_text(body, "reply body", max_len=REPLY_BODY_MAX)
    if not text.strip():
        raise RuntimeError("reply body cannot be empty")
    metadata_json = canonical_json(validate_metadata(metadata))
    size = len(request_id) + len(token) + len(text.encode("utf-8")) + len(metadata_json.encode("utf-8"))
    if size > ENVELOPE_MAX_BYTES:
        raise RuntimeError(f"the reply exceeds {ENVELOPE_MAX_BYTES} bytes")
    submission = submission_digest(text, metadata_json)
    binding = profile_binding()
    reconcile_once()
    recovered = False
    event: dict[str, Any] | None = None
    bus_event: dict[str, Any] | None = None
    with _comment_write(after_move="refused") as conn:
        store_id = read_store_identity(conn)
        cap = conn.execute(
            f"SELECT {_CAPABILITY_COLUMNS} FROM comment_reply_capabilities WHERE request_id = ?",
            (request_id,),
        ).fetchone()
        expected = capability_digest(binding, store_id, bytes(token))
        if (
            cap is None
            or not hmac.compare_digest(str(cap[9]), expected)
            or str(cap[4]) != store_id
            or str(cap[5]) != binding
            or peer.store_identity_id != store_id
        ):
            raise ReplyRefused("invalid_capability")
        (cap_id, snapshot_id, entry_id, thread_id, _store, _binding, target_id, label, link_id,
         _digest, expires_at_ms, state, reply_entry_id, stored_submission, state_at_ms) = cap
        if state == "consumed":
            if not hmac.compare_digest(str(stored_submission), submission):
                raise ReplyRefused("conflict")
            receipt = _receipt(conn, request_id, str(reply_entry_id), int(state_at_ms))
            recovered = True
        elif state == "revoked":
            raise ReplyRefused("revoked")
        elif _now_ms() >= int(expires_at_ms):
            raise ReplyRefused("expired")
        else:
            snapshot = conn.execute(
                "SELECT entry_id FROM comment_entry_recipients WHERE id = ?", (snapshot_id,)
            ).fetchone()
            comment = conn.execute("SELECT 1 FROM comment_entries WHERE id = ?", (entry_id,)).fetchone()
            thread = _read_thread(conn, str(thread_id))
            if snapshot is None or str(snapshot[0]) != str(entry_id) or comment is None or thread is None:
                raise ReplyRefused("invalid_capability")
            if thread.state != "open":
                raise ReplyRefused("thread_closed")
            if link_id is not None and conn.execute(
                "SELECT 1 FROM project_runtime_links WHERE id = ?", (link_id,)
            ).fetchone() is None:
                raise ReplyRefused("revoked")
            reply_id = uuid.uuid4().hex
            now_ms = _now_ms()
            conn.execute(
                """
                INSERT INTO comment_entries (id, thread_id, number, kind, author_type, author_id,
                    author_label, source, relay_provider_id, relay_message_id, body, created_at,
                    metadata_json, reply_to_entry_id, reply_capability_id)
                VALUES (?, ?, ?, 'reply', 'agent', ?, ?, 'local_reply_door', NULL, NULL, ?, ?, ?, ?, ?)
                """,
                (reply_id, thread.id, thread.entry_count + 1, str(target_id), str(label), text,
                 now_ms / 1000, metadata_json, str(entry_id), str(cap_id)),
            )
            conn.execute(
                "UPDATE comment_reply_capabilities SET state = 'consumed', state_at_ms = ?,"
                " reply_entry_id = ?, submission_digest = ? WHERE id = ? AND state = 'issued'",
                (now_ms, reply_id, submission, cap_id),
            )
            receipt = CommentReplyReceipt(
                request_id=request_id,
                reply_entry_id=reply_id,
                reply_ref=f"{thread.ref}#{thread.entry_count + 1}",
                accepted_at_ms=now_ms,
            )
            # B3: a ticket or decision discussion's reply rides the
            # board lane, committed with it; any other subject keeps its notice.
            # also publish comment.added on lens.core/comments for every subject.
            bus_event = _event(thread, "reply", entryId=receipt.reply_entry_id)
            event = None if board_lane.stage_thread(conn, bus_event) else bus_event
    if not recovered:
        _export_review_thread(thread)
        if bus_event is not None:
            from lens.bus.core_events import publish_core

            publish_core("lens.core/comments", "comment.added", bus_event, by="lens.comments")
        if event is not None:
            emit_change(app_handle, _CHANGE_CHANNEL, event)
        _unlink_names([request_id])
    return receipt
