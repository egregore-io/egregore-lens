"""Session-independent edit of one existing regular workspace file.

The workspace route of the C30 file editor. It needs no native session, agent
or scaffold, and it is not a PACT edit, version, restore point or context sync.

The rule. Every condition ``begin_file_edit`` (and the host's admission before
it) checks is evaluated again against current state at publication, under the
same lock as the rename, or the save is refused. Nothing checked once at Begin
is trusted later. The conditions are listed in C30 and in
``_publication_refusal``.

Admission. Files has no path authority of its own (its path bar opens any
absolute path), so the host admits a file for editing when the Files pane read
that exact selected path in this visit (``record_visit_read``), its target is
not restricted by Lens's internal project-home rules (``<data home>/projects/``)
and no covering most-specific C44 workspace link marks its folder read-only.
Any ordinary file the user opens outside linked folders is editable by the
user (T-578); agent access rules remain separate and unchanged. When several
projects link the same folder and any of them is read-only, editing is denied,
in any row order: no project is distinguished in Files. The selected path stays
distinct from the resolved preview, so a link is still declined.

Begin. ``begin_file_edit`` opens the exact bytes of an existing, singly
linked, writable regular file whose owner, group and extended attributes the
door can read and keep, and mints a grant bound to this host, the selected and
canonical path, the file identity (device, inode), the SHA-256 of the full
bytes, its BOM and its line-ending kind.

Save. ``save_file_edit`` is the only writer. It checks the request against the
grant and the promised text policy, re-evaluates the conditions, stages the
complete new bytes in a private file with a short name in the same folder
(same filesystem), copies the current mode, owner and group and extended
attributes, syncs it, re-evaluates the conditions again (including that the
file's metadata did not change since staging), then publishes with one rename
and syncs the folder. The staging file is owned until the rename or its
removal on every exit. A failure before the rename leaves the original
byte-identical and says so. After the rename, a failed folder sync is
reported as uncertain; a later request finding the same bytes reports saved
only if a new file and folder sync succeeds, never by a matching read alone,
and never renames again. The rename is not compare-and-set: a write by another
program between the final check and the rename is replaced (stated in C30).

Whole text (T-517). The opened text crosses the Electron bridge whole or not
at all; a save whose text carries more of the bridge's truncation notes than
the opened file did is a shortened preview coming back, and is refused
(``incomplete``) before anything is staged.

Receipts. Each action id keeps the receipt of the request that published (or
found its bytes already on disk). The same request again returns that
receipt; any other request with the same id is refused.
"""

from __future__ import annotations

import errno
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
from contextlib import closing
from pathlib import Path

from lens.json_safety import count_transport_truncation_markers
from lens.schemas import (
    WorkspaceFileEditBeginResult,
    WorkspaceFileEditSaveResult,
)

# Same bound as the Files preview: a larger file never reaches the editor whole.
# It bounds the opened file, the current file at save, and the bytes written.
MAX_EDIT_BYTES = 2 * 1024 * 1024
_UTF8_BOM = b"\xef\xbb\xbf"
_STAGING_PREFIX = ".lens-save-"  # short: a 240-byte file name must still save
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
_NO_XATTR_SUPPORT = {errno.ENOTSUP, getattr(errno, "EOPNOTSUPP", errno.ENOTSUP)}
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
    # The host admitted this file before Begin; admission is re-checked at publication.
    admitted: bool = False
    # Electron transport truncation notes the opened text itself carries: a
    # save that adds one is a shortened preview coming back, never the file.
    transport_markers: int = 0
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
    # visit id -> {selected path as the user spelled it: the target Files showed for it}
    visits: "OrderedDict[str, dict[str, str]]" = field(default_factory=OrderedDict)


# Re-entrant: the admission re-check at publication runs under the save's lock.
_lock = threading.RLock()
_state = _State()


class _MetadataNotKept(Exception):
    """The target's mode, owner, group or extended attributes cannot be read or kept."""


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
    """The selected path made absolute WITHOUT collapsing "..": the filesystem,
    not string arithmetic, decides what "a/link/../b" names (as the reader does)."""
    path = Path(raw_path).expanduser()
    if not path.is_absolute():
        path = Path(cwd or default_cwd or os.getcwd()).expanduser() / path
    return str(path)


def _name(path: str) -> str:
    return os.path.basename(path) or path


# --- admission -----------------------------------------------------------------


def record_visit_read(
    visit_id: str,
    raw_path: str,
    cwd: str | None = None,
    default_cwd: str | None = None,
    *,
    shown: str,
) -> None:
    """The Files pane read this selected path in this visit and showed ``shown``
    (the resolved target the reader returned). Called by the reader door."""
    selected = _absolute(raw_path, cwd, default_cwd)
    with _lock:
        paths = _state.visits.pop(visit_id, {})
        paths.pop(selected, None)
        paths[selected] = os.path.realpath(shown)
        while len(paths) > _MAX_VISIT_PATHS:
            paths.pop(next(iter(paths)))
        _state.visits[visit_id] = paths
        while len(_state.visits) > _MAX_VISITS:
            _state.visits.popitem(last=False)


def workspace_folder_links(project_id: str | None = None) -> list[tuple[str, str]]:
    """Stored spelling and trust of currently linked C44 folders and repositories.

    Fails closed: an unreadable link policy raises PolicyUnavailable. It is
    never taken as "no links" (which could hide a read-only restriction).
    """
    from lens.domains.projects.folders import _is_workspace_row
    from lens.domains.workspace.project_documents import PolicyUnavailable
    from lens.stores import scaffold_cache

    try:
        query = "SELECT kind, role, path, trust_level, metadata_json FROM project_resources WHERE path IS NOT NULL"
        if project_id is None:
            with closing(scaffold_cache._connect_ui_cache_db()) as conn:
                rows = conn.execute(query).fetchall()
        else:
            # Hover only reads existing C44 state. It must not initialise or migrate the store.
            uri = scaffold_cache.UI_CACHE_DB_PATH.absolute().as_uri() + "?mode=ro"
            with closing(sqlite3.connect(uri, uri=True)) as conn:
                rows = conn.execute(query + " AND project_id = ?", (project_id,)).fetchall()
    except sqlite3.Error as error:
        raise PolicyUnavailable(str(error)) from error
    return [
        (str(path), str(trust or "ask"))
        for kind, role, path, trust, metadata in rows
        if _is_workspace_row(str(kind), str(role or ""), metadata)
    ]


def linked_workspace_roots() -> list[tuple[str, str]]:
    return [(os.path.realpath(path), trust) for path, trust in workspace_folder_links()]


def _link_reason(canonical: str, selected: str | None = None) -> str | None:
    """Why current project or link restrictions do not let this file be edited, or None.

    Files outside Lens's internal projects home and outside any read-only linked
    folder are editable by the user (T-578). Inside C44 linked folders, the most
    specific covering links decide; when several (one folder linked by several
    projects) disagree and any is read-only, editing is denied: Files names no
    project.
    """
    from lens.domains.workspace.project_documents import project_document_reason

    covering = [
        (root, trust.strip().lower())
        for root, trust in linked_workspace_roots()
        if canonical == root or canonical.startswith(root.rstrip(os.sep) + os.sep)
    ]
    in_projects, project_reason = project_document_reason(canonical, selected=selected)
    if in_projects:
        # A project's own page. A workspace link here can only restrict, never grant.
        if project_reason:
            return project_reason
        if any(trust in _READ_ONLY_TRUST for _root, trust in covering):
            return "A read-only link covers it, so it cannot be edited here."
        return None
    if not covering:
        return None
    deepest = max(len(root) for root, _ in covering)
    trusts = {trust for root, trust in covering if len(root) == deepest}
    if trusts & _READ_ONLY_TRUST:
        if len(trusts) > 1:
            return "Its folder is linked by more than one project, and one of those links is read-only."
        return "Its linked folder is read-only."
    return None


def _admission_reason(selected: str, visit_id: str | None) -> str | None:
    with _lock:
        shown = _state.visits.get(str(visit_id), {}).get(selected) if visit_id else None
    if shown is None:
        return "Open it in Files first, then press Edit."
    canonical = os.path.realpath(selected)
    if canonical != shown:
        return "It is not the file Files showed for this path. Open it again, then press Edit."
    return _link_reason(canonical, selected=selected)


_POLICY_UNAVAILABLE = (
    "Lens could not read the project settings just now, so it cannot confirm this file "
    "may be edited. Try again in a moment."
)


def admit_file_edit(
    raw_path: str,
    visit_id: str | None,
    *,
    cwd: str | None = None,
    default_cwd: str | None = None,
) -> str | None:
    """Why the host does not admit this selected path for editing, or None."""
    from lens.domains.workspace.project_documents import PolicyUnavailable

    try:
        return _admission_reason(_absolute(raw_path, cwd, default_cwd), visit_id)
    except PolicyUnavailable:
        return _POLICY_UNAVAILABLE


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
    """The target's extended attribute names. Fails closed: only a filesystem
    without attribute support counts as none."""
    try:
        # A path here is always the canonical target, already checked not to be a link.
        return list(os.listxattr(target))
    except OSError as error:
        if error.errno in _NO_XATTR_SUPPORT:
            return []
        raise _MetadataNotKept(f"its extended attributes could not be read ({error.strerror or error})") from error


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


def _confirm_durable(path: str) -> bool:
    """Positively confirm that a file already in place is durable: sync it and its folder."""
    try:
        fd = os.open(path, os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        _sync_directory(os.path.dirname(path))
    except OSError:
        return False
    return True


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
    admitted: bool = False,
) -> WorkspaceFileEditBeginResult:
    requested = _absolute(raw_path, cwd, default_cwd)
    try:
        link = os.lstat(requested)
    except FileNotFoundError:
        return _declined(requested, "It does not exist.")
    except PermissionError:
        return _declined(requested, "Permission denied.")
    except OSError as error:
        return _declined(requested, f"It could not be accessed ({error.strerror or error}).")
    if stat.S_ISLNK(link.st_mode):
        return _declined(requested, "It is a link. Open the file it points to and edit that.")
    if not stat.S_ISREG(link.st_mode):
        return _declined(requested, "It is not a regular file.")
    if link.st_nlink > 1:
        return _declined(requested, "It has other hard links; saving here would separate them.")
    canonical = os.path.realpath(requested)
    try:
        fd = os.open(canonical, os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC)
    except PermissionError:
        return _declined(canonical, "Permission denied.")
    except OSError:
        return _declined(canonical, "It could not be opened.")
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (link.st_dev, link.st_ino):
            return _declined(canonical, "It changed while opening; open it again.")
        try:
            xattrs = _xattr_names(fd)
        except _MetadataNotKept:
            return _declined(canonical, "Lens could not read its extended attributes, so it cannot keep them.")
        try:
            data = _read_all(fd, MAX_EDIT_BYTES + 1)
        except PermissionError:
            return _declined(canonical, "Permission denied.")
        except OSError:
            return _declined(canonical, "It could not be read.")
    finally:
        os.close(fd)
    if len(data) > MAX_EDIT_BYTES:
        return _declined(canonical, "It is too large to edit here.")
    if not os.access(canonical, os.W_OK):
        if os.geteuid() != 0 and opened.st_uid != os.geteuid():
            return _declined(canonical, "Permission denied: it belongs to another user and is not writable.")
        return _declined(canonical, "Permission denied: it is read-only.")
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
        admitted=admitted,
        transport_markers=count_transport_truncation_markers(text),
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


def _os_error_reason(error: OSError) -> str:
    if error.errno == errno.EACCES:
        return "Permission denied"
    if error.errno == errno.EPERM:
        return "Permission denied (operation not permitted)"
    if error.errno == errno.EROFS:
        return "Read-only file system"
    return error.strerror or str(error)


def _failed(path: str, name: str, error: OSError) -> WorkspaceFileEditSaveResult:
    reason = _os_error_reason(error)
    return WorkspaceFileEditSaveResult(
        path=path,
        status="failed",
        message=f"Could not save {name}: {reason}. {_unchanged(name)}",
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
    never judged by its prefix. An I/O error propagates (the caller fails closed).
    """
    try:
        fd = os.open(grant.path, os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC)
    except FileNotFoundError:
        return "missing", None
    except OSError as error:
        if error.errno == errno.ELOOP:
            return "replaced", None
        raise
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


def _named_target_refusal(grant: _Grant, requested: str, name: str) -> WorkspaceFileEditSaveResult | None:
    """The host, the admission and the named file: as Begin required them, now."""
    if grant.host_id != current_host_id():
        return _refused(requested, "other_host", f"This edit was opened on another machine. {_KEEP}")
    if (
        requested != grant.selected_path
        or os.path.islink(requested)
        or os.path.realpath(requested) != grant.path
    ):
        return _refused(requested, "target_changed", f"{name} is not the file you opened for editing. {_unchanged(name)}")
    if grant.admitted:
        from lens.domains.workspace.project_documents import PolicyUnavailable

        try:
            reason = _admission_reason(grant.selected_path, grant.visit_id)
        except PolicyUnavailable:
            return _refused(grant.path, "policy_unavailable", f"{_POLICY_UNAVAILABLE} {_unchanged(name)}")
        if reason:
            return _refused(grant.path, "not_admitted", f"{reason} {_unchanged(name)}")
    return None


def _publication_refusal(
    grant: _Grant,
    requested: str,
    new_bytes: bytes,
    name: str,
    staged_from: os.stat_result | None,
) -> tuple[WorkspaceFileEditSaveResult | None, str, os.stat_result | None]:
    """Every Begin condition, against current state. Returns (refusal, state, stat).

    1. the host; 2. the admission (an exact Files read in this visit, not
    restricted by internal project-home rules or a read-only covering link);
    3. the named path: the selected
    path, not a link, resolving to the granted target; 4. a regular file with one
    link and the granted identity; 5. the whole file at most 2 MiB with the
    granted bytes; 6. the file writable; 7. its owner, group and extended
    attributes readable and keepable, its folder writable; and, after staging,
    8. its metadata unchanged since the bytes were staged.
    """
    refusal = _named_target_refusal(grant, requested, name)
    if refusal is not None:
        return refusal, "refused", None
    state, st = _current_state(grant, new_bytes)
    if state in ("ok", "already") and st is not None:
        if state == "already":
            return None, state, st
        if not os.access(grant.path, os.W_OK):
            return _refused(grant.path, "read_only", f"Permission denied: {name} became read-only. {_unchanged(name)}"), "refused", st
        reason = _metadata_reason(st, os.path.dirname(grant.path), _xattr_names(grant.path))
        if reason:
            return _refused(grant.path, "metadata", f"{reason} {_unchanged(name)}"), "refused", st
        if staged_from is not None and (
            st.st_ctime_ns != staged_from.st_ctime_ns
            or (st.st_mode, st.st_uid, st.st_gid) != (staged_from.st_mode, staged_from.st_uid, staged_from.st_gid)
        ):
            return _refused(
                grant.path, "stale",
                f"{name}'s permissions or attributes changed while saving. {_unchanged(name)}",
            ), "refused", st
        return None, state, st
    return _state_refusal(state, grant, name), state, st


def _stage(grant: _Grant, source_stat: os.stat_result, new_bytes: bytes) -> tuple[str, int]:
    """Write the complete new bytes to a private, short-named file beside the target,
    with the target's current metadata, synced.

    Returns (staged path, open fd); the caller owns both from here. On any
    failure inside, the file is removed before the error propagates: OSError
    for I/O, _MetadataNotKept when metadata cannot be read or kept.
    """
    folder = os.path.dirname(grant.path)
    fd, staged = tempfile.mkstemp(prefix=_STAGING_PREFIX, dir=folder)
    try:
        _write_all(fd, new_bytes)
        try:
            # The staged file may have inherited attributes the target does not
            # have (a folder's default ACL becomes its access ACL): reconcile to
            # exactly the target's set, then its owner and mode, then verify.
            source = os.open(grant.path, os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC)
            try:
                wanted = {name: os.getxattr(source, name) for name in _xattr_names(source)}
            finally:
                os.close(source)
            for name in _xattr_names(fd):
                if name not in wanted:
                    os.removexattr(fd, name)
            for name, value in wanted.items():
                os.setxattr(fd, name, value)
            own = os.fstat(fd)
            if (own.st_uid, own.st_gid) != (source_stat.st_uid, source_stat.st_gid):
                os.fchown(fd, source_stat.st_uid, source_stat.st_gid)
            os.fchmod(fd, stat.S_IMODE(source_stat.st_mode))
            staged_stat = os.fstat(fd)
            staged_attrs = {name: os.getxattr(fd, name) for name in _xattr_names(fd)}
        except OSError as error:
            raise _MetadataNotKept(str(error)) from error
        if (
            stat.S_IMODE(staged_stat.st_mode) != stat.S_IMODE(source_stat.st_mode)
            or (staged_stat.st_uid, staged_stat.st_gid) != (source_stat.st_uid, source_stat.st_gid)
            or staged_attrs != wanted
        ):
            raise _MetadataNotKept("the staged file's access metadata does not match the target")
        # Keep the access time; the modification time is the save.
        os.utime(fd, ns=(source_stat.st_atime_ns, time.time_ns()))
        os.fsync(fd)
    except BaseException:
        os.close(fd)
        _discard(staged)
        raise
    return staged, fd


def _discard(staged: str | None) -> None:
    """Remove a staging file. Best effort: cleanup never raises over a result."""
    if staged is None:
        return
    try:
        os.unlink(staged)
    except OSError:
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
        if count_transport_truncation_markers(content) > grant.transport_markers:
            # Defence in depth (T-517): the baseline crosses to the editor whole
            # or not at all, but a text carrying the bridge's truncation note is
            # a shortened copy, and saving it would cut the file's tail.
            return _refused(
                grant.path, "incomplete",
                f"This text is a shortened preview of {name}, not the whole file, so it was not saved. "
                f"{_unchanged(name)}",
            )
        policy = _text_policy_reason(grant, content)
        if policy:
            return _refused(grant.path, "text_policy", f"{policy} {_unchanged(name)}")
        try:
            new_bytes = (_UTF8_BOM if grant.bom else b"") + content.encode("utf-8")
        except UnicodeEncodeError:
            return _refused(grant.path, "unencodable", f"This text cannot be written as UTF-8. {_unchanged(name)}")
        if len(new_bytes) > MAX_EDIT_BYTES:
            return _refused(grant.path, "too_large", f"The saved file would be too large to edit here. {_unchanged(name)}")

        staged: str | None = None
        staged_fd: int | None = None
        published = False
        try:
            refusal, state, source_stat = _publication_refusal(grant, requested, new_bytes, name, None)
            if refusal is not None:
                return refusal
            if state == "already":
                # The bytes are already in place (a retry after a lost reply).
                # Presence is not durability: confirm it with a sync, never a rename.
                durable = _confirm_durable(grant.path)
                return _record(action_id, request_key, WorkspaceFileEditSaveResult(
                    path=grant.path,
                    status="saved" if durable else "uncertain",
                    written=False,
                    size_bytes=len(new_bytes),
                    message=None if durable else (
                        f"{name} already holds your text, but the system could not confirm it "
                        "reached the disk. Check the file before you edit it again."
                    ),
                ))
            assert source_stat is not None
            staged, staged_fd = _stage(grant, source_stat, new_bytes)
            _after_staging(grant)
            # The rule: every Begin condition again, now, and the metadata unchanged since staging.
            refusal, _state_name, _ = _publication_refusal(grant, requested, new_bytes, name, source_stat)
            if refusal is not None:
                return refusal
            if _state_name != "ok":
                return _state_refusal("stale", grant, name)
            identity = os.fstat(staged_fd)
            # Close the synced staging file before publishing it. A close error
            # (a deferred write-back report) is known before the rename, so the
            # save stops here: the stage is discarded and nothing is published.
            closing, staged_fd = staged_fd, None
            os.close(closing)
            os.replace(staged, grant.path)
            published = True
        except _MetadataNotKept:
            return _refused(grant.path, "metadata", f"Lens could not read or keep {name}'s mode, owner or attributes. {_unchanged(name)}")
        except OSError as error:
            return _failed(grant.path, name, error)
        finally:
            # Owned until the rename or its removal, on every exit: a failing
            # close during an earlier refusal must not skip the cleanup.
            if staged_fd is not None:
                try:
                    os.close(staged_fd)
                except OSError:
                    pass
            if not published:
                _discard(staged)
        grant.published = (identity.st_dev, identity.st_ino, hashlib.sha256(new_bytes).hexdigest())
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
