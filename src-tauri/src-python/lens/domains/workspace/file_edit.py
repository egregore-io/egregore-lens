"""Session-independent edit of one existing regular workspace file.

The workspace route of the C30 file editor. It needs no native session, agent
or scaffold, and it is not a PACT edit, version, restore point or context sync.

Admission. Files has no path authority of its own (its path bar opens any
absolute path), so the host admits a file for editing only when the Files
pane read that exact selected path in this visit (``record_visit_read``) and
its target lies inside a folder linked to a project (a C44 workspace resource)
whose trust is not read-only. The selected path stays distinct from the
resolved preview, so a link is still declined.

Begin. ``begin_file_edit`` opens the exact bytes of an existing, singly
linked regular file whose owner, mode and extended attributes the door can
keep, and mints a grant bound to this host, the selected and canonical path,
the file identity (device, inode), the SHA-256 of the full bytes, its BOM and
its line-ending kind.

Save. ``save_file_edit`` is the only writer. It checks the request against the
grant and the promised text policy, re-reads the whole current file (never a
bounded prefix), stages the complete new bytes in a private file in the same
folder (same filesystem), copies mode, owner and extended attributes, syncs
it, re-checks the target and version, then publishes with one rename and syncs
the folder. A failure before the rename leaves the original byte-identical
and says so. A failure after it is reported as uncertain and never retried.
The rename is not compare-and-set: a write by another program between the
final check and the rename is replaced (stated in C30).

Receipts. Each action id keeps the receipt of the request that published (or
found its bytes already on disk). The same request again returns that
receipt; any other request with the same id is refused.
"""

from __future__ import annotations

import hashlib
import os
import socket
import sqlite3
import stat
import tempfile
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path

from lens.schemas import (
    WorkspaceFileEditBeginResult,
    WorkspaceFileEditSaveResult,
)

# Same bound as the Files preview: a larger file never reaches the editor whole.
# It bounds the opened file, the current file at save, and the bytes written.
MAX_EDIT_BYTES = 2 * 1024 * 1024
_UTF8_BOM = b"\xef\xbb\xbf"
_MAX_GRANTS = 256
_MAX_LEDGER = 1024
_MAX_VISITS = 64
_MAX_VISIT_PATHS = 512
_O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)
_O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
_READ_ONLY_TRUST = {"read-only", "readonly", "untrusted"}
# Extended attributes the door can copy onto the staged file as the owner.
_KEEPABLE_XATTR_PREFIXES = ("user.",)
_KEEPABLE_XATTR_NAMES = {"system.posix_acl_access"}
_KEEP = "Your text is still here."


@dataclass
class _Grant:
    grant_id: str
    host_id: str
    selected_path: str
    path: str
    device: int
    inode: int
    sha256: str
    bom: bool
    line_ending: str
    visit_id: str | None
    # The identity and bytes this grant published, once it has.
    published: tuple[int, int, str] | None = None


@dataclass(frozen=True)
class _Receipt:
    request_key: str
    result: WorkspaceFileEditSaveResult


@dataclass
class _State:
    grants: "OrderedDict[str, _Grant]" = field(default_factory=OrderedDict)
    ledger: "OrderedDict[str, _Receipt]" = field(default_factory=OrderedDict)
    visits: "OrderedDict[str, set[str]]" = field(default_factory=OrderedDict)


_lock = threading.Lock()
_state = _State()


def reset_for_tests() -> None:
    with _lock:
        _state.grants.clear()
        _state.ledger.clear()
        _state.visits.clear()


def current_host_id() -> str:
    """This machine: hostname plus machine-id where the OS has one."""
    try:
        machine = Path("/etc/machine-id").read_text(encoding="ascii").strip()
    except OSError:
        machine = ""
    return f"{socket.gethostname()}:{machine}"


def _absolute(raw_path: str, cwd: str | None = None, default_cwd: str | None = None) -> str:
    path = Path(raw_path).expanduser()
    if not path.is_absolute():
        path = Path(cwd or default_cwd or os.getcwd()).expanduser() / path
    return os.path.abspath(str(path))


def _name(path: str) -> str:
    return os.path.basename(path) or path


# --- admission -----------------------------------------------------------------


def record_visit_read(visit_id: str, raw_path: str, cwd: str | None = None, default_cwd: str | None = None) -> None:
    """The Files pane read this selected path in this visit (called by the reader door)."""
    selected = _absolute(raw_path, cwd, default_cwd)
    with _lock:
        paths = _state.visits.pop(visit_id, set())
        paths.add(selected)
        while len(paths) > _MAX_VISIT_PATHS:
            paths.pop()
        _state.visits[visit_id] = paths
        while len(_state.visits) > _MAX_VISITS:
            _state.visits.popitem(last=False)


def linked_workspace_roots() -> list[tuple[str, str]]:
    """(canonical folder, trust) for every folder or repo linked to a project (C44)."""
    from lens.domains.projects.folders import _is_workspace_row
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                "SELECT kind, role, path, trust_level, metadata_json FROM project_resources WHERE path IS NOT NULL"
            ).fetchall()
    except sqlite3.Error:
        return []
    return [
        (os.path.realpath(str(path)), str(trust or "ask"))
        for kind, role, path, trust, metadata in rows
        if _is_workspace_row(str(kind), str(role or ""), metadata)
    ]


def admit_file_edit(
    raw_path: str,
    visit_id: str | None,
    *,
    cwd: str | None = None,
    default_cwd: str | None = None,
) -> str | None:
    """Why the host does not admit this selected path for editing, or None."""
    selected = _absolute(raw_path, cwd, default_cwd)
    with _lock:
        seen = bool(visit_id) and selected in _state.visits.get(str(visit_id), ())
    if not seen:
        return "Open it in Files first, then press Edit."
    canonical = os.path.realpath(selected)
    covering: tuple[str, str] | None = None
    for root, trust in linked_workspace_roots():
        inside = canonical == root or canonical.startswith(root.rstrip(os.sep) + os.sep)
        if inside and (covering is None or len(root) > len(covering[0])):
            covering = (root, trust)
    if covering is None:
        return "It is not inside a folder linked to a project. Link its folder to a project to edit it here."
    if covering[1].strip().lower() in _READ_ONLY_TRUST:
        return "Its linked folder is read-only."
    return None


# --- bytes, text and metadata --------------------------------------------------


def _read_all(fd: int, limit: int) -> bytes:
    chunks: list[bytes] = []
    remaining = limit
    while remaining > 0:
        chunk = os.read(fd, min(remaining, 1024 * 1024))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        view = view[written:]


def _line_ending(text: str) -> str:
    crlf = text.count("\r\n")
    lone_lf = text.count("\n") - crlf
    lone_cr = text.count("\r") - crlf
    kinds = [kind for kind, count in (("crlf", crlf), ("lf", lone_lf), ("cr", lone_cr)) if count]
    if not kinds:
        return "none"
    return kinds[0] if len(kinds) == 1 else "mixed"


def _xattr_names(target: int | str) -> list[str]:
    try:
        return list(os.listxattr(target)) if isinstance(target, int) else list(os.listxattr(target, follow_symlinks=False))
    except OSError:
        return []  # no extended attributes on this filesystem


def _unkeepable_xattrs(names: list[str]) -> list[str]:
    return [
        name
        for name in names
        if name not in _KEEPABLE_XATTR_NAMES and not name.startswith(_KEEPABLE_XATTR_PREFIXES)
    ]


def _metadata_reason(st: os.stat_result, folder: str, xattrs: list[str]) -> str | None:
    euid = os.geteuid()
    if euid != 0 and st.st_uid != euid:
        return "It belongs to another user; Lens could not keep its owner."
    if euid != 0 and st.st_gid not in {os.getegid(), *os.getgroups()}:
        return "Its group is not one of yours; Lens could not keep it."
    if not os.access(folder, os.W_OK | os.X_OK):
        return "Its folder is not writable, so Lens cannot replace it safely."
    if _unkeepable_xattrs(xattrs):
        return "It has extended attributes Lens cannot keep."
    return None


def _text_policy_reason(grant: _Grant, content: str) -> str | None:
    if "\x00" in content:
        return "The text contains a NUL character; this file is text."
    if grant.bom and content.startswith("\ufeff"):
        return "The text starts with a second byte-order mark."
    kind = _line_ending(content)
    if kind == "mixed":
        return "The text mixes line endings."
    allowed = {grant.line_ending, "none"} if grant.line_ending != "none" else {"lf", "none"}
    if kind not in allowed:
        return "The text uses different line endings from the file."
    return None


def _sync_directory(folder: str) -> None:
    fd = os.open(folder, os.O_RDONLY | _O_DIRECTORY | _O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _after_staging(_grant: _Grant) -> None:
    """Test seam: runs after the staged file is synced, before the final re-check."""


# --- begin ---------------------------------------------------------------------


def _declined(path: str, reason: str) -> WorkspaceFileEditBeginResult:
    return WorkspaceFileEditBeginResult(path=path, editable=False, reason=reason)


def begin_file_edit(
    raw_path: str,
    *,
    cwd: str | None = None,
    default_cwd: str | None = None,
    visit_id: str | None = None,
) -> WorkspaceFileEditBeginResult:
    requested = _absolute(raw_path, cwd, default_cwd)
    try:
        link = os.lstat(requested)
    except FileNotFoundError:
        return _declined(requested, "It does not exist.")
    if stat.S_ISLNK(link.st_mode):
        return _declined(requested, "It is a link. Open the file it points to and edit that.")
    if not stat.S_ISREG(link.st_mode):
        return _declined(requested, "It is not a regular file.")
    if link.st_nlink > 1:
        return _declined(requested, "It has other hard links; saving here would separate them.")
    canonical = os.path.realpath(requested)
    try:
        fd = os.open(canonical, os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC)
    except OSError:
        return _declined(canonical, "It could not be opened.")
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (link.st_dev, link.st_ino):
            return _declined(canonical, "It changed while opening; open it again.")
        xattrs = _xattr_names(fd)
        data = _read_all(fd, MAX_EDIT_BYTES + 1)
    finally:
        os.close(fd)
    if len(data) > MAX_EDIT_BYTES:
        return _declined(canonical, "It is too large to edit here.")
    if not os.access(canonical, os.W_OK):
        return _declined(canonical, "It is read-only.")
    metadata = _metadata_reason(opened, os.path.dirname(canonical), xattrs)
    if metadata:
        return _declined(canonical, metadata)
    bom = data.startswith(_UTF8_BOM)
    body = data[len(_UTF8_BOM):] if bom else data
    if b"\x00" in body:
        return _declined(canonical, "It looks binary; only text files can be edited here.")
    try:
        text = body.decode("utf-8")
    except UnicodeDecodeError:
        return _declined(canonical, "It is not UTF-8 text; only UTF-8 files can be edited here.")
    line_ending = _line_ending(text)
    if line_ending == "mixed":
        return _declined(canonical, "It mixes line endings; editing it here could change them.")
    digest = hashlib.sha256(data).hexdigest()
    grant = _Grant(
        grant_id=os.urandom(16).hex(),
        host_id=current_host_id(),
        selected_path=requested,
        path=canonical,
        device=opened.st_dev,
        inode=opened.st_ino,
        sha256=digest,
        bom=bom,
        line_ending=line_ending,
        visit_id=visit_id,
    )
    with _lock:
        _state.grants[grant.grant_id] = grant
        while len(_state.grants) > _MAX_GRANTS:
            _state.grants.popitem(last=False)
    return WorkspaceFileEditBeginResult(
        path=canonical,
        editable=True,
        grant_id=grant.grant_id,
        text=text,
        size_bytes=len(data),
        sha256=digest,
        line_ending=line_ending,  # type: ignore[arg-type]
        bom=bom,
    )


# --- save ----------------------------------------------------------------------


def _refused(path: str, refusal: str, message: str) -> WorkspaceFileEditSaveResult:
    return WorkspaceFileEditSaveResult(
        path=path,
        status="refused",
        refusal=refusal,  # type: ignore[arg-type]
        message=message,
    )


def _unchanged(name: str) -> str:
    return f"{name} on disk is unchanged. {_KEEP}"


def _request_key(grant_id: str, path: str, content: str) -> str:
    digest = hashlib.sha256()
    for part in (grant_id, path):
        digest.update(part.encode("utf-8", "surrogatepass"))
        digest.update(b"\x00")
    digest.update(content.encode("utf-8", "surrogatepass"))
    return digest.hexdigest()


def _current_state(grant: _Grant, new_bytes: bytes) -> tuple[str, os.stat_result | None]:
    """Where the target stands against this grant: ok, already, stale, replaced, linked or missing.

    Reads the whole current file under the byte ceiling; a larger file is stale,
    never judged by its prefix.
    """
    try:
        fd = os.open(grant.path, os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC)
    except FileNotFoundError:
        return "missing", None
    except OSError:
        return "replaced", None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return "replaced", st
        if st.st_nlink > 1:
            return "linked", st
        identity = (st.st_dev, st.st_ino)
        current = _read_all(fd, MAX_EDIT_BYTES + 1)
    finally:
        os.close(fd)
    whole = len(current) <= MAX_EDIT_BYTES
    if identity == (grant.device, grant.inode):
        if whole and hashlib.sha256(current).hexdigest() == grant.sha256:
            return "ok", st
        return ("already" if whole and current == new_bytes else "stale"), st
    if grant.published is not None and identity == grant.published[:2]:
        return ("already" if whole and current == new_bytes else "stale"), st
    return "replaced", st


def _state_refusal(state: str, grant: _Grant, name: str) -> WorkspaceFileEditSaveResult:
    if state == "missing":
        return _refused(grant.path, "target_missing", f"{name} no longer exists. {_KEEP}")
    if state == "linked":
        return _refused(grant.path, "linked", f"{name} gained another hard link; saving would separate them. {_unchanged(name)}")
    if state == "replaced":
        return _refused(grant.path, "replaced", f"{name} was replaced since you started editing. {_unchanged(name)}")
    return _refused(grant.path, "stale", f"{name} changed on disk since you started editing. {_unchanged(name)}")


class _MetadataNotKept(Exception):
    """The staged file could not take the target's mode, owner or attributes."""


def _stage(grant: _Grant, source_stat: os.stat_result, new_bytes: bytes) -> tuple[str, int]:
    """Write the complete new bytes to a private file beside the target, with its metadata, synced.

    Returns (staged path, open staged fd). On any failure the private file is
    removed before the error propagates: OSError for I/O, _MetadataNotKept when
    the mode, owner or extended attributes cannot be kept.
    """
    folder = os.path.dirname(grant.path)
    fd, staged = tempfile.mkstemp(prefix=f".{_name(grant.path)}.lens-save-", dir=folder)
    try:
        _write_all(fd, new_bytes)
        try:
            os.fchmod(fd, stat.S_IMODE(source_stat.st_mode))
            own = os.fstat(fd)
            if (own.st_uid, own.st_gid) != (source_stat.st_uid, source_stat.st_gid):
                os.fchown(fd, source_stat.st_uid, source_stat.st_gid)
            source = os.open(grant.path, os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC)
            try:
                for name in _xattr_names(source):
                    os.setxattr(fd, name, os.getxattr(source, name))
            finally:
                os.close(source)
        except OSError as error:
            raise _MetadataNotKept(str(error)) from error
        # Keep the access time; the modification time is the save.
        os.utime(fd, ns=(source_stat.st_atime_ns, time.time_ns()))
        os.fsync(fd)
    except BaseException:
        os.close(fd)
        _discard(staged)
        raise
    return staged, fd


def _discard(staged: str | None) -> None:
    if staged is None:
        return
    try:
        os.unlink(staged)
    except FileNotFoundError:
        pass


def save_file_edit(
    *,
    grant_id: str,
    raw_path: str,
    content: str,
    action_id: str,
    confirmed: bool,
    visit_id: str | None = None,
    cwd: str | None = None,
    default_cwd: str | None = None,
) -> WorkspaceFileEditSaveResult:
    if not confirmed:
        raise ValueError("a workspace file save requires explicit confirmation")
    if not action_id:
        raise ValueError("a workspace file save requires an action id")
    requested = _absolute(raw_path, cwd, default_cwd)
    name = _name(requested)
    request_key = _request_key(grant_id, requested, content)
    with _lock:
        prior = _state.ledger.get(action_id)
        if prior is not None:
            if prior.request_key != request_key:
                return _refused(requested, "action_reused", f"This save id was already used for a different edit. {_unchanged(name)}")
            return prior.result.model_copy(update={"replayed": True})
        grant = _state.grants.get(grant_id)
        if grant is None:
            return _refused(requested, "retired", f"This edit is no longer linked to {name}. {_KEEP} Copy it, then edit the file again.")
        if grant.visit_id is not None and visit_id != grant.visit_id:
            return _refused(requested, "retired", f"This edit belongs to an earlier visit of {name}. {_KEEP} Copy it, then edit the file again.")
        if grant.host_id != current_host_id():
            return _refused(requested, "other_host", f"This edit was opened on another machine. {_KEEP}")
        if (
            requested != grant.selected_path
            or os.path.islink(requested)
            or os.path.realpath(requested) != grant.path
        ):
            return _refused(requested, "target_changed", f"{name} is not the file you opened for editing. {_unchanged(name)}")
        policy = _text_policy_reason(grant, content)
        if policy:
            return _refused(grant.path, "text_policy", f"{policy} {_unchanged(name)}")
        try:
            new_bytes = (_UTF8_BOM if grant.bom else b"") + content.encode("utf-8")
        except UnicodeEncodeError:
            return _refused(grant.path, "unencodable", f"This text cannot be written as UTF-8. {_unchanged(name)}")
        if len(new_bytes) > MAX_EDIT_BYTES:
            return _refused(grant.path, "too_large", f"The saved file would be too large to edit here. {_unchanged(name)}")

        state, source_stat = _current_state(grant, new_bytes)
        if state == "already":
            # A retry after a lost reply: the bytes are already there. Nothing is written.
            return _record(action_id, request_key, WorkspaceFileEditSaveResult(
                path=grant.path, status="saved", written=False, size_bytes=len(new_bytes),
            ))
        if state != "ok" or source_stat is None:
            return _state_refusal(state, grant, name)

        try:
            staged, staged_fd = _stage(grant, source_stat, new_bytes)
        except _MetadataNotKept:
            return _refused(grant.path, "metadata", f"Lens could not keep {name}'s mode, owner or attributes. {_unchanged(name)}")
        except OSError as error:
            reason = error.strerror or str(error)
            return WorkspaceFileEditSaveResult(
                path=grant.path, status="failed",
                message=f"Could not save {name}: {reason}. {_unchanged(name)}",
            )
        try:
            _after_staging(grant)
            # The final check: the same named file, the same identity, the same bytes.
            if os.path.islink(requested) or os.path.realpath(requested) != grant.path:
                _discard(staged)
                return _refused(grant.path, "target_changed", f"{name} is not the file you opened for editing. {_unchanged(name)}")
            state, _ = _current_state(grant, new_bytes)
            if state != "ok":
                _discard(staged)
                if state == "already":
                    state = "stale"
                return _state_refusal(state, grant, name)
            published = os.fstat(staged_fd)
            try:
                os.replace(staged, grant.path)
            except OSError as error:
                _discard(staged)
                reason = error.strerror or str(error)
                return WorkspaceFileEditSaveResult(
                    path=grant.path, status="failed",
                    message=f"Could not save {name}: {reason}. {_unchanged(name)}",
                )
        finally:
            os.close(staged_fd)
        grant.published = (published.st_dev, published.st_ino, hashlib.sha256(new_bytes).hexdigest())
        try:
            _sync_directory(os.path.dirname(grant.path))
        except OSError:
            return _record(action_id, request_key, WorkspaceFileEditSaveResult(
                path=grant.path, status="uncertain", written=True, size_bytes=len(new_bytes),
                message=(
                    f"{name} was replaced with your text, but the system could not confirm it "
                    "reached the disk. Check the file before you edit it again."
                ),
            ))
        return _record(action_id, request_key, WorkspaceFileEditSaveResult(
            path=grant.path, status="saved", written=True, size_bytes=len(new_bytes),
        ))


def _record(action_id: str, request_key: str, result: WorkspaceFileEditSaveResult) -> WorkspaceFileEditSaveResult:
    _state.ledger[action_id] = _Receipt(request_key=request_key, result=result)
    while len(_state.ledger) > _MAX_LEDGER:
        _state.ledger.popitem(last=False)
    return result
