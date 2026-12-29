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
user; agent access rules remain separate and unchanged. When several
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

Whole text. The opened text crosses the Electron bridge whole or not
at all; a save whose text carries more of the bridge's truncation notes than
the opened file did is a shortened preview coming back, and is refused
(``incomplete``) before anything is staged.

Receipts. Each action id keeps the receipt of the request that published (or
found its bytes already on disk). The same request again returns that
receipt; any other request with the same id is refused.
"""

from __future__ import annotations

import atexit
import base64
import binascii
import contextlib
import errno
import hashlib
import os
import re
import shutil
import socket
import sqlite3
import stat
import tempfile
import threading
import time
from collections import OrderedDict
from collections.abc import Iterator
from dataclasses import dataclass, field
from contextlib import closing
from pathlib import Path

from . import windows_file_edit
from lens.appspace import resolve_lens_data_home
from lens.json_safety import count_transport_truncation_markers
from lens.schemas import (
    WorkspaceBinaryChunkResult,
    WorkspaceBinaryFileCopyResult,
    WorkspaceBinaryFileEditBeginResult,
    WorkspaceStagedBinaryFileEditBeginResult,
    WorkspaceBinaryStageResult,
    WorkspaceBinaryFileEditDiscardResult,
    WorkspaceFileEditBeginResult,
    WorkspaceFileEditSaveResult,
)

# Same bound as the Files preview: a larger file never reaches the editor whole.
# It bounds the opened file, the current file at save, and the bytes written.
MAX_EDIT_BYTES = 2 * 1024 * 1024
# Binary workspace editor cap: staged privately on disk so
# multi-megabyte binary packages never cross the Electron JSON stdio bridge.
MAX_BINARY_EDIT_BYTES = 50 * 1024 * 1024
MAX_BINARY_CHUNK_BYTES = 1024 * 1024
_SAFE_SUFFIX_RE = re.compile(r"^\.[A-Za-z0-9_-]{1,16}$")
_UTF8_BOM = b"\xef\xbb\xbf"
_STAGING_PREFIX = ".lens-save-"  # short: a 240-byte file name must still save
_UPLOAD_PREFIX = ".lens-binup-"
_MAX_UPLOADS = 16
_MAX_GRANTS = 256
_MAX_LEDGER = 1024
_MAX_VISITS = 64
_MAX_VISIT_PATHS = 512
_WINDOWS = os.name == "nt"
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
    binary: bool = False


@dataclass
class _BinaryGrant:
    grant_id: str
    host_id: str
    selected_path: str
    path: str
    device: int
    inode: int
    sha256: str
    visit_id: str | None
    staging_dir: str
    staged_path: str
    admitted: bool = False
    baseline_generation: int = 0
    published: tuple[int, int, str] | None = None
    tainted_reason: str | None = None
    stage_lock: threading.Lock = field(default_factory=threading.Lock)
    stage_owner_active: bool = False
    discard_requested: bool = False


@dataclass
class _Upload:
    upload_id: str
    grant_id: str
    path: str
    total_bytes: int
    received_bytes: int = 0


@dataclass(frozen=True)
class _Receipt:
    request_key: str
    result: WorkspaceFileEditSaveResult | WorkspaceBinaryFileCopyResult
    kind: str = "text_save"
    owner: str | None = None
    payload_sha256: str | None = None
    upload_id: str | None = None


@dataclass
class _State:
    grants: "OrderedDict[str, _Grant]" = field(default_factory=OrderedDict)
    ledger: "OrderedDict[str, _Receipt]" = field(default_factory=OrderedDict)
    binary_grants: "OrderedDict[str, _BinaryGrant]" = field(default_factory=OrderedDict)
    uploads: "OrderedDict[str, _Upload]" = field(default_factory=OrderedDict)
    file_generations: dict[str, int] = field(default_factory=dict)
    # visit id -> {selected path as the user spelled it: the target Files showed for it}
    visits: "OrderedDict[str, dict[str, str]]" = field(default_factory=OrderedDict)


# Re-entrant: the admission re-check at publication runs under the save's lock.
_lock = threading.RLock()
_state = _State()


class _MetadataNotKept(Exception):
    """The target's mode, owner, group or extended attributes cannot be read or kept."""


def _remove_staging_dir(staging_dir: str | None) -> None:
    if not staging_dir:
        return
    try:
        shutil.rmtree(staging_dir, ignore_errors=True)
    except OSError:
        pass


def _cleanup_all_binary_staging() -> None:
    with _lock:
        dirs = [grant.staging_dir for grant in _state.binary_grants.values()]
        for upload in _state.uploads.values():
            _discard(upload.path)
        _state.uploads.clear()
        _state.binary_grants.clear()
    for staging_dir in dirs:
        _remove_staging_dir(staging_dir)


atexit.register(_cleanup_all_binary_staging)


def reset_for_tests() -> None:
    with _lock:
        dirs = [grant.staging_dir for grant in _state.binary_grants.values()]
        for upload in _state.uploads.values():
            _discard(upload.path)
        _state.uploads.clear()
        _state.grants.clear()
        _state.ledger.clear()
        _state.binary_grants.clear()
        _state.file_generations.clear()
        _state.visits.clear()
    for staging_dir in dirs:
        _remove_staging_dir(staging_dir)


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
    from lens.plugin.data import DataLayerError, open_relational_handle
    from lens.stores import scaffold_cache

    try:
        query = "SELECT kind, role, path, trust_level, metadata_json FROM project_resources WHERE path IS NOT NULL"
        if project_id is None:
            with closing(scaffold_cache._connect_ui_cache_db()) as conn:
                rows = conn.execute(query).fetchall()
        else:
            # Hover only reads existing C44 state. It must not initialise or migrate the store.
            handle = open_relational_handle(
                owner_plugin="core",
                slug="ui-cache",
                tables=("project_resources",),
                durability="product",
                storage_class="durable",
                retention="keep",
                path_override=Path(scaffold_cache.UI_CACHE_DB_PATH),
            )
            with closing(handle.open(mode="ro", isolation_level="")) as conn:
                rows = conn.execute(query + " AND project_id = ?", (project_id,)).fetchall()
    except (sqlite3.Error, DataLayerError) as error:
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
    folder are editable by the user. Inside C44 linked folders, the most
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


_MOCKUP_EDIT_RE = re.compile(r"^(?P<base>.+?)-edit-(?P<n>\d{1,6})(?P<ext>\.html?)(?P<sidecar>\.edits\.json)?$", re.IGNORECASE)


def _mockup_edit_copy(canonical: str, dest: str | None) -> bool:
    """Mock-ups' "Save as new version" may create one new file beside a reviewed page in a
    project's own ``mockups/`` folder: ``<stem>-edit-N.html`` or its ``<stem>-edit-N.html.edits.json``.

    Only that. The source is an existing HTML page directly in ``<projects>/<id>/mockups/`` or one folder
    below it; the new file is in the same real folder, named after the source's stem (an edit of an edit
    keeps the base stem); no part of the path is a link. Everything else in a project home stays
    refused (project pages are still edited only through their own door), and the copy door still
    creates exclusively, never over an existing file.
    """
    if not dest:
        return False
    from lens.domains.workspace.project_documents import projects_root

    root = projects_root().rstrip(os.sep) + os.sep
    if not canonical.startswith(root) or not canonical.lower().endswith((".html", ".htm")):
        return False
    parts = canonical[len(root):].split(os.sep)
    if len(parts) not in (3, 4) or parts[1] != "mockups" or any(p in ("", ".", "..") or p.startswith(".") for p in parts):
        return False
    folder = os.path.dirname(canonical)
    if os.path.dirname(dest) != folder or os.path.realpath(folder) != folder:
        return False
    for depth in range(1, len(parts)):
        if os.path.islink(os.path.join(root, *parts[:depth])):
            return False
    match = _MOCKUP_EDIT_RE.match(os.path.basename(dest))
    if not match:
        return False
    stem = os.path.splitext(os.path.basename(canonical))[0]
    base = re.sub(r"-edit-\d+$", "", stem, flags=re.IGNORECASE)
    return match.group("base") == base and match.group("ext").lower() == os.path.splitext(canonical)[1].lower()


def _copy_link_reason(canonical: str, selected: str | None, dest: str | None) -> str | None:
    """`_link_reason` for a new sibling copy: a Mock-ups edit version is admitted in a project's mockups
    folder; a read-only link covering the folder still refuses it."""
    if _mockup_edit_copy(canonical, dest):
        covering = [
            trust.strip().lower()
            for root, trust in linked_workspace_roots()
            if canonical == root or canonical.startswith(root.rstrip(os.sep) + os.sep)
        ]
        return "Its linked folder is read-only." if any(t in _READ_ONLY_TRUST for t in covering) else None
    return _link_reason(canonical, selected=selected)


def _admission_reason(selected: str, visit_id: str | None, copy_path: str | None = None) -> str | None:
    with _lock:
        shown = _state.visits.get(str(visit_id), {}).get(selected) if visit_id else None
    if shown is None:
        return "Open it in Files first, then press Edit."
    canonical = os.path.realpath(selected)
    if canonical != shown:
        return "It is not the file Files showed for this path. Open it again, then press Edit."
    if copy_path:
        return _copy_link_reason(canonical, selected, os.path.normpath(os.path.join(os.path.dirname(canonical), copy_path)))
    return _link_reason(canonical, selected=selected)


_POLICY_UNAVAILABLE = (
    "Lens could not read the project settings just now, so it cannot confirm this file "
    "may be edited. Try again in a moment."
)


def has_visit_read(
    visit_id: str | None,
    raw_path: str,
    cwd: str | None = None,
    default_cwd: str | None = None,
) -> bool:
    """Whether ``visit_id`` recorded a Files read for ``raw_path`` matching its current canonical target."""
    if not visit_id:
        return False
    selected = _absolute(raw_path, cwd, default_cwd)
    with _lock:
        shown = _state.visits.get(str(visit_id), {}).get(selected)
    if shown is None:
        return False
    return os.path.realpath(selected) == shown


def admit_file_edit(
    raw_path: str,
    visit_id: str | None,
    *,
    cwd: str | None = None,
    default_cwd: str | None = None,
    copy_path: str | None = None,
) -> str | None:
    """Why the host does not admit this selected path for editing, or None.

    ``copy_path``: the admission is for a new sibling copy at that path (save_binary_file_copy)."""
    from lens.domains.workspace.project_documents import PolicyUnavailable

    try:
        return _admission_reason(_absolute(raw_path, cwd, default_cwd), visit_id, copy_path)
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
    if _WINDOWS:
        return []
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
    if _WINDOWS:
        if st.st_file_attributes & stat.FILE_ATTRIBUTE_READONLY:
            return "The file is read-only."
        return None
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
    if _WINDOWS:
        # Windows flushes the staged file. There is no directory fsync.
        return
    fd = os.open(folder, os.O_RDONLY | _O_DIRECTORY | _O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _confirm_durable(path: str) -> bool:
    """Positively confirm that a file already in place is durable: sync it and its folder."""
    try:
        fd = windows_file_edit.open_source(path, writable=True) if _WINDOWS else _open_source(path)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        _sync_directory(os.path.dirname(path))
    except OSError:
        return False
    return True


def _after_staging(_grant: _Grant | _BinaryGrant) -> None:
    """Test seam: runs after the staged file is synced, before the final re-check."""


_EDIT_UNAVAILABLE = "Lens cannot preserve file permissions on this system. Open the file in another editor."


def _can_preserve_metadata() -> bool:
    return _WINDOWS or all(hasattr(os, name) for name in (
        "geteuid", "getegid", "getgroups", "fchown", "fchmod", "listxattr", "getxattr", "setxattr", "removexattr",
    ))


def _open_source(path: str) -> int:
    if _WINDOWS:
        return windows_file_edit.open_source(path)
    return os.open(path, os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC)


def _publish(staged: str, path: str, identity: os.stat_result, expected: os.stat_result) -> None:
    if _WINDOWS:
        windows_file_edit.replace(staged, path, identity, expected)
    else:
        os.replace(staged, path)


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
    if not _can_preserve_metadata():
        return _declined(requested, _EDIT_UNAVAILABLE)
    try:
        link = os.lstat(requested)
    except FileNotFoundError:
        return _declined(requested, "It does not exist.")
    except PermissionError:
        return _declined(requested, "Permission denied.")
    except OSError as error:
        return _declined(requested, f"It could not be accessed ({error.strerror or error}).")
    if stat.S_ISLNK(link.st_mode) or (_WINDOWS and link.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        return _declined(requested, "It is a link. Open the file it points to and edit that.")
    if not stat.S_ISREG(link.st_mode):
        return _declined(requested, "It is not a regular file.")
    if link.st_nlink > 1:
        return _declined(requested, "It has other hard links; saving here would separate them.")
    canonical = os.path.realpath(requested)
    try:
        fd = _open_source(canonical)
    except OSError as error:
        if _WINDOWS or isinstance(error, PermissionError):
            return _declined(canonical, _os_error_reason(error) + ".")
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
        if not _WINDOWS and os.geteuid() != 0 and opened.st_uid != os.geteuid():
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
    if getattr(error, "winerror", None) in (32, 33, 1224):
        return "Another program has locked the file. Close it there and try again"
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


def _current_state(
    grant: _Grant | _BinaryGrant,
    new_bytes: bytes,
    *,
    max_bytes: int = MAX_EDIT_BYTES,
) -> tuple[str, os.stat_result | None]:
    """Where the target stands against this grant: ok, already, stale, replaced, linked or missing.

    Reads the whole current file under the byte ceiling; a larger file is stale,
    never judged by its prefix. An I/O error propagates (the caller fails closed).
    """
    try:
        fd = _open_source(grant.path)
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
        current = _read_all(fd, max_bytes + 1)
    finally:
        os.close(fd)
    whole = len(current) <= max_bytes
    if identity == (grant.device, grant.inode):
        if whole and hashlib.sha256(current).hexdigest() == grant.sha256:
            return "ok", st
        return ("already" if whole and current == new_bytes else "stale"), st
    if grant.published is not None and identity == grant.published[:2]:
        return ("already" if whole and current == new_bytes else "stale"), st
    return "replaced", st


def _state_refusal(state: str, grant: _Grant | _BinaryGrant, name: str) -> WorkspaceFileEditSaveResult:
    if state == "missing":
        return _refused(grant.path, "target_missing", f"{name} no longer exists. {_KEEP}")
    if state == "linked":
        return _refused(grant.path, "linked", f"{name} gained another hard link; saving would separate them. {_unchanged(name)}")
    if state == "replaced":
        return _refused(grant.path, "replaced", f"{name} was replaced since you started editing. {_unchanged(name)}")
    return _refused(grant.path, "stale", f"{name} changed on disk since you started editing. {_unchanged(name)}")


def _named_target_refusal(grant: _Grant | _BinaryGrant, requested: str, name: str) -> WorkspaceFileEditSaveResult | None:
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
    grant: _Grant | _BinaryGrant,
    requested: str,
    new_bytes: bytes,
    name: str,
    staged_from: os.stat_result | None,
    *,
    max_bytes: int = MAX_EDIT_BYTES,
) -> tuple[WorkspaceFileEditSaveResult | None, str, os.stat_result | None]:
    """Every Begin condition, against current state. Returns (refusal, state, stat).

    1. the host; 2. the admission (an exact Files read in this visit, not
    restricted by internal project-home rules or a read-only covering link);
    3. the named path: the selected
    path, not a link, resolving to the granted target; 4. a regular file with one
    link and the granted identity; 5. the whole file at most ``max_bytes`` with the
    granted bytes; 6. the file writable; 7. its owner, group and extended
    attributes readable and keepable, its folder writable; and, after staging,
    8. its metadata unchanged since the bytes were staged.
    """
    refusal = _named_target_refusal(grant, requested, name)
    if refusal is not None:
        return refusal, "refused", None
    state, st = _current_state(grant, new_bytes, max_bytes=max_bytes)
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
            or (_WINDOWS and st.st_file_attributes != staged_from.st_file_attributes)
            or (st.st_mode, st.st_uid, st.st_gid) != (staged_from.st_mode, staged_from.st_uid, staged_from.st_gid)
        ):
            return _refused(
                grant.path, "stale",
                f"{name}'s permissions or attributes changed while saving. {_unchanged(name)}",
            ), "refused", st
        return None, state, st
    return _state_refusal(state, grant, name), state, st


def _stage(grant: _Grant | _BinaryGrant, source_stat: os.stat_result, new_bytes: bytes) -> tuple[str, int]:
    """Write the complete new bytes to a private, short-named file beside the target,
    with the target's current metadata, synced.

    Returns (staged path, open fd); the caller owns both from here. On any
    failure inside, the file is removed before the error propagates: OSError
    for I/O, _MetadataNotKept when metadata cannot be read or kept.
    """
    folder = os.path.dirname(grant.path)
    if _WINDOWS:
        fd, staged = windows_file_edit.sibling(grant.path, _STAGING_PREFIX, source_stat)
    else:
        fd, staged = tempfile.mkstemp(prefix=_STAGING_PREFIX, dir=folder)
    try:
        _write_all(fd, new_bytes)
        if _WINDOWS:
            os.fsync(fd)
            return staged, fd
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


def _discard(staged: str | None, identity: os.stat_result | None = None) -> None:
    """Remove a staging file. Best effort: cleanup never raises over a result."""
    if staged is None:
        return
    try:
        if identity is not None and not os.path.samestat(identity, os.lstat(staged)):
            return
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
            if prior.kind != "text_save" or prior.request_key != request_key:
                return _refused(requested, "action_reused", f"This save id was already used for a different edit. {_unchanged(name)}")
            return prior.result.model_copy(update={"replayed": True})
        grant = _state.grants.get(grant_id)
        if grant is None or grant.binary:
            return _refused(requested, "retired", f"This edit is no longer linked to {name}. {_KEEP} Copy it, then edit the file again.")
        if grant.visit_id is not None and visit_id != grant.visit_id:
            return _refused(requested, "retired", f"This edit belongs to an earlier visit of {name}. {_KEEP} Copy it, then edit the file again.")
        if count_transport_truncation_markers(content) > grant.transport_markers:
            # Defence in depth: the baseline crosses to the editor whole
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
            _publish(staged, grant.path, identity, source_stat)
            published = True
            _state.file_generations[grant.path] = _state.file_generations.get(grant.path, 0) + 1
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


# --- binary workspace edit (C30 binary-safe door, 50 MiB cap) ------------------


def _binary_staging_root() -> Path:
    candidates = [
        resolve_lens_data_home() / "tmp" / "binary-edit-staging",
    ]
    if not _WINDOWS:
        candidates.append(Path(tempfile.gettempdir()) / f"lens-binary-edit-{os.geteuid()}")
    for root in candidates:
        try:
            root.mkdir(parents=True, exist_ok=True)
            os.chmod(root, 0o700)
            return root
        except OSError:
            continue
    raise OSError("Could not create private binary edit staging directory")


def _safe_staging_suffix(path: str) -> str:
    suffix = Path(path).suffix
    return suffix if _SAFE_SUFFIX_RE.match(suffix) else ".bin"


def _binary_declined(
    path: str, reason: str, *, size_bytes: int | None = None
) -> WorkspaceStagedBinaryFileEditBeginResult:
    return WorkspaceStagedBinaryFileEditBeginResult(
        path=path, editable=False, reason=reason, size_bytes=size_bytes
    )


def _binary_request_key(grant_id: str, path: str, staged_path: str) -> str:
    digest = hashlib.sha256()
    for part in (grant_id, path, staged_path):
        digest.update(part.encode("utf-8", "surrogatepass"))
        digest.update(b"\x00")
    return digest.hexdigest()


def _record_binary(
    action_id: str, request_key: str, result: WorkspaceFileEditSaveResult
) -> WorkspaceFileEditSaveResult:
    _state.ledger[action_id] = _Receipt(request_key=request_key, result=result, kind="staged_save")
    while len(_state.ledger) > _MAX_LEDGER:
        _state.ledger.popitem(last=False)
    return result


class BinaryStageBusyError(PermissionError):
    """Raised when a staged binary file already has an operation in progress."""


def verify_binary_staged_path(grant_id: str, staged_path: str) -> Path:
    """Verify ``staged_path`` is the authentic host-owned active staging file for ``grant_id``.

    Used by binary editor plugins (e.g. ``lens.slides``) before mutating any file.
    Raises ``PermissionError`` on missing/retired grant, mismatched path, symlink,
    or non-regular file.
    """
    if not grant_id or not staged_path:
        raise PermissionError("Binary edit grant and staged path are required.")
    with _lock:
        grant = _state.binary_grants.get(grant_id)
        if grant is None or grant.discard_requested:
            raise PermissionError("Binary edit grant is unknown or retired.")
        expected_staged = grant.staged_path
        expected_dir = grant.staging_dir
    if os.path.islink(staged_path):
        raise PermissionError("Staged path must not be a symbolic link.")
    resolved = os.path.realpath(staged_path)
    if resolved != expected_staged or os.path.abspath(staged_path) != expected_staged:
        raise PermissionError("Staged path does not match the active binary edit grant.")
    if not Path(resolved).is_relative_to(Path(expected_dir)):
        raise PermissionError("Staged path escapes the grant staging directory.")
    try:
        st = os.lstat(resolved)
    except OSError as error:
        raise PermissionError("Staged file does not exist.") from error
    if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
        raise PermissionError("Staged file must be a singly linked regular file.")
    return Path(resolved)


def _release_binary_stage_lock(grant_id: str, grant: _BinaryGrant) -> None:
    """Release ``grant.stage_lock`` after coordinating owner exit and deferred discard cleanup."""
    staging_dir_to_clean: str | None = None
    try:
        with _lock:
            grant.stage_owner_active = False
            if grant.discard_requested:
                staging_dir_to_clean = grant.staging_dir
                if _state.binary_grants.get(grant_id) is grant:
                    _state.binary_grants.pop(grant_id, None)
        if staging_dir_to_clean:
            _remove_staging_dir(staging_dir_to_clean)
    finally:
        grant.stage_lock.release()


@contextlib.contextmanager
def hold_binary_stage_lock(
    grant_id: str,
    staged_path: str,
    *,
    blocking: bool = True,
) -> Iterator[Path]:
    """Acquire the host per-grant stage lock and yield the verified staged Path.

    Lock hierarchy is strictly:
      grant.stage_lock -> plugin locks (e.g. _HISTORY_LOCK) -> file_edit._lock
    If ``discard_binary_file_edit`` is called while the lock is held, the staging
    directory is cleaned up deterministically before ``stage_lock`` is released.
    """
    if not grant_id or not staged_path:
        raise PermissionError("Binary edit grant and staged path are required.")
    with _lock:
        grant = _state.binary_grants.get(grant_id)
        if grant is None or grant.discard_requested:
            raise PermissionError("Binary edit grant is unknown or retired.")
        stage_lock = grant.stage_lock

    acquired = stage_lock.acquire(blocking=blocking)
    if not acquired:
        raise BinaryStageBusyError("Staged file is currently being modified.")

    try:
        with _lock:
            current_grant = _state.binary_grants.get(grant_id)
            if (
                current_grant is None
                or current_grant is not grant
                or grant.discard_requested
                or grant.published is not None
            ):
                raise PermissionError(
                    "Binary edit grant is unknown, discarded, or already published."
                )
            grant.stage_owner_active = True
        staged = verify_binary_staged_path(grant_id, staged_path)
        yield staged
    finally:
        _release_binary_stage_lock(grant_id, grant)


def atomic_replace_binary_staged_file(
    grant_id: str,
    staged_path: str,
    data: bytes,
) -> Path:
    """Atomically replace a verified staged binary file without ``O_TRUNC``.

    Writes ``data`` to a private ``0o600`` temporary file in ``staging_dir``,
    fsyncs and closes it, atomically ``os.replace``s ``staged_path``, and fsyncs
    ``staging_dir``. Caller must already hold ``grant.stage_lock``.
    """
    staged = verify_binary_staged_path(grant_id, staged_path)
    if len(data) > MAX_BINARY_EDIT_BYTES:
        raise ValueError("Staged file exceeds the 50 MiB editing limit.")

    fd, tmp_name = tempfile.mkstemp(
        prefix=".staged-tmp-",
        suffix=staged.suffix or ".bin",
        dir=str(staged.parent),
    )
    closed = False
    replaced = False
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise OSError("Short write while updating staged file.")
            view = view[written:]
        if not _WINDOWS:
            os.fchmod(fd, 0o600)
        os.fsync(fd)
        closed = True
        os.close(fd)
        os.replace(tmp_name, str(staged))
        replaced = True
        _sync_directory(str(staged.parent))
    finally:
        if not closed:
            try:
                os.close(fd)
            except OSError:
                pass
        if not replaced:
            _discard(tmp_name)
    return staged


def binary_staging_dir(grant_id: str, staged_path: str) -> Path:
    """Return the verified private staging directory for an active binary grant."""
    verify_binary_staged_path(grant_id, staged_path)
    with _lock:
        grant = _state.binary_grants.get(grant_id)
        if grant is None:
            raise PermissionError("Binary edit grant is unknown or retired.")
        return Path(grant.staging_dir)


def taint_binary_edit_grant(grant_id: str, reason: str) -> None:
    """Mark a binary edit grant as tainted so it can never be published."""
    cleaned = reason.strip() or "Staged file is in an unknown state."
    with _lock:
        grant = _state.binary_grants.get(grant_id)
        if grant is not None and grant.tainted_reason is None:
            grant.tainted_reason = cleaned


def get_binary_edit_grant_taint(grant_id: str) -> str | None:
    """Return the taint reason for ``grant_id`` if tainted, else ``None``."""
    with _lock:
        grant = _state.binary_grants.get(grant_id)
        return grant.tainted_reason if grant is not None else None


def begin_binary_file_edit(
    raw_path: str,
    *,
    cwd: str | None = None,
    default_cwd: str | None = None,
    visit_id: str | None = None,
    admitted: bool = False,
) -> WorkspaceStagedBinaryFileEditBeginResult:
    """Validate all C30 invariants on a binary regular file (<= 50 MiB) and copy
    its exact bytes into a private host-owned staging file (0o600)."""
    requested = _absolute(raw_path, cwd, default_cwd)
    if not _can_preserve_metadata():
        return _binary_declined(requested, _EDIT_UNAVAILABLE)
    try:
        link = os.lstat(requested)
    except FileNotFoundError:
        return _binary_declined(requested, "It does not exist.")
    except PermissionError:
        return _binary_declined(requested, "Permission denied.")
    except OSError as error:
        return _binary_declined(requested, f"It could not be accessed ({error.strerror or error}).")
    if stat.S_ISLNK(link.st_mode) or (_WINDOWS and link.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        return _binary_declined(requested, "It is a link. Open the file it points to and edit that.")
    if not stat.S_ISREG(link.st_mode):
        return _binary_declined(requested, "It is not a regular file.")
    if link.st_nlink > 1:
        return _binary_declined(requested, "It has other hard links; saving here would separate them.")
    canonical = os.path.realpath(requested)
    with _lock:
        gen_before = _state.file_generations.get(canonical, 0)
    try:
        fd = _open_source(canonical)
    except OSError as error:
        if _WINDOWS or isinstance(error, PermissionError):
            return _binary_declined(canonical, _os_error_reason(error) + ".")
        return _binary_declined(canonical, "It could not be opened.")
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (link.st_dev, link.st_ino):
            return _binary_declined(canonical, "It changed while opening; open it again.")
        if opened.st_size > MAX_BINARY_EDIT_BYTES:
            return _binary_declined(
                canonical,
                "It is too large to edit here (maximum 50 MiB).",
                size_bytes=opened.st_size,
            )
        try:
            xattrs = _xattr_names(fd)
        except _MetadataNotKept:
            return _binary_declined(
                canonical,
                "Lens could not read its extended attributes, so it cannot keep them.",
                size_bytes=opened.st_size,
            )
        try:
            data = _read_all(fd, MAX_BINARY_EDIT_BYTES + 1)
        except PermissionError:
            return _binary_declined(canonical, "Permission denied.", size_bytes=opened.st_size)
        except OSError:
            return _binary_declined(canonical, "It could not be read.", size_bytes=opened.st_size)
    finally:
        os.close(fd)
    if len(data) > MAX_BINARY_EDIT_BYTES:
        return _binary_declined(
            canonical,
            "It is too large to edit here (maximum 50 MiB).",
            size_bytes=len(data),
        )
    if not os.access(canonical, os.W_OK):
        if not _WINDOWS and os.geteuid() != 0 and opened.st_uid != os.geteuid():
            return _binary_declined(
                canonical,
                "Permission denied: it belongs to another user and is not writable.",
                size_bytes=len(data),
            )
        return _binary_declined(
            canonical, "Permission denied: it is read-only.", size_bytes=len(data)
        )
    metadata = _metadata_reason(opened, os.path.dirname(canonical), xattrs)
    if metadata:
        return _binary_declined(canonical, metadata, size_bytes=len(data))

    digest = hashlib.sha256(data).hexdigest()
    grant_id = os.urandom(16).hex()
    staging_dir: str | None = None
    try:
        root = _binary_staging_root()
        staging_dir = os.path.realpath(
            tempfile.mkdtemp(prefix=f"g-{grant_id[:12]}-", dir=str(root))
        )
        os.chmod(staging_dir, 0o700)
        staged_name = f"staged{_safe_staging_suffix(canonical)}"
        staged_candidate = os.path.join(staging_dir, staged_name)
        sfd = os.open(
            staged_candidate,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | _O_NOFOLLOW | _O_CLOEXEC | getattr(os, "O_BINARY", 0),
            0o600,
        )
        try:
            _write_all(sfd, data)
            if not _WINDOWS:
                os.fchmod(sfd, 0o600)
            os.fsync(sfd)
        finally:
            os.close(sfd)
        staged_real = os.path.realpath(staged_candidate)
    except OSError as error:
        _remove_staging_dir(staging_dir)
        return _binary_declined(
            canonical,
            f"Could not create private staging copy ({error.strerror or error}).",
            size_bytes=len(data),
        )

    grant = _BinaryGrant(
        grant_id=grant_id,
        host_id=current_host_id(),
        selected_path=requested,
        path=canonical,
        device=opened.st_dev,
        inode=opened.st_ino,
        sha256=digest,
        visit_id=visit_id,
        staging_dir=staging_dir,
        staged_path=staged_real,
        admitted=admitted,
        baseline_generation=gen_before,
    )
    evicted_dirs: list[str] = []
    stale_during_begin = False
    with _lock:
        if _state.file_generations.get(canonical, 0) != gen_before:
            stale_during_begin = True
        else:
            _state.binary_grants[grant.grant_id] = grant
            while len(_state.binary_grants) > _MAX_GRANTS:
                _, old = _state.binary_grants.popitem(last=False)
                evicted_dirs.append(old.staging_dir)
    if stale_during_begin:
        _remove_staging_dir(staging_dir)
        return _binary_declined(canonical, "It changed while opening; open it again.")
    for old_dir in evicted_dirs:
        _remove_staging_dir(old_dir)

    return WorkspaceStagedBinaryFileEditBeginResult(
        path=canonical,
        editable=True,
        grant_id=grant.grant_id,
        staged_path=grant.staged_path,
        size_bytes=len(data),
        sha256=digest,
    )


def _binary_ledger_replay_locked(
    action_id: str,
    request_key: str,
    requested: str,
    name: str,
) -> WorkspaceFileEditSaveResult | None:
    """Return a replayed receipt or ``action_reused`` refusal when ``action_id`` exists."""
    prior = _state.ledger.get(action_id)
    if prior is None:
        return None
    if prior.kind != "staged_save" or prior.request_key != request_key:
        return _refused(
            requested,
            "action_reused",
            f"This save id was already used for a different edit. {_unchanged(name)}",
        )
    return prior.result.model_copy(update={"replayed": True})


def _active_binary_grant_refusal_locked(
    grant_id: str,
    grant: _BinaryGrant,
    requested: str,
    name: str,
    visit_id: str | None,
) -> WorkspaceFileEditSaveResult | None:
    """Refuse when ``grant`` was retired, discarded, published, mismatched, or tainted."""
    current_grant = _state.binary_grants.get(grant_id)
    if (
        current_grant is None
        or current_grant is not grant
        or grant.discard_requested
        or grant.published is not None
    ):
        return _refused(
            requested,
            "retired",
            f"This edit is no longer linked to {name}. Reopen the file and try again.",
        )
    if grant.visit_id is not None and visit_id != grant.visit_id:
        return _refused(
            requested,
            "retired",
            f"This edit belongs to an earlier visit of {name}. Reopen the file and try again.",
        )
    if grant.tainted_reason:
        return _refused(
            grant.path,
            "stage_invalid",
            grant.tainted_reason,
        )
    if _state.file_generations.get(grant.path, 0) != grant.baseline_generation:
        return _state_refusal("stale", grant, name)
    return None


def save_binary_file_edit(
    *,
    grant_id: str,
    raw_path: str,
    staged_path: str,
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
    request_key = _binary_request_key(grant_id, requested, staged_path)
    with _lock:
        replay = _binary_ledger_replay_locked(action_id, request_key, requested, name)
        if replay is not None:
            return replay

        grant = _state.binary_grants.get(grant_id)
        if grant is None or grant.discard_requested:
            return _refused(
                requested,
                "retired",
                f"This edit is no longer linked to {name}. Reopen the file and try again.",
            )
        stage_lock = grant.stage_lock
        grant_path = grant.path

    # Acquire per-grant stage_lock outside _lock so an in-progress staged op
    # (mutation, undo/redo, validation) never deadlocks and can never be published mid-flight.
    if not stage_lock.acquire(blocking=False):
        return _refused(
            grant_path,
            "stage_invalid",
            "Cannot save while a staged edit is in progress. Wait for the operation to finish and try again.",
        )

    try:
        with _lock:
            replay = _binary_ledger_replay_locked(action_id, request_key, requested, name)
            if replay is not None:
                return replay

            grant_refusal = _active_binary_grant_refusal_locked(
                grant_id, grant, requested, name, visit_id
            )
            if grant_refusal is not None:
                return grant_refusal
            grant.stage_owner_active = True
            expected_staged = grant.staged_path
            expected_dir = grant.staging_dir

        # Strictly verify staged_path matches the grant's exact host-owned staging file.
        if (
            not staged_path
            or os.path.islink(staged_path)
            or os.path.abspath(staged_path) != expected_staged
            or os.path.realpath(staged_path) != expected_staged
            or not Path(expected_staged).is_relative_to(Path(expected_dir))
        ):
            return _refused(
                grant.path,
                "stage_invalid",
                f"The staged file does not belong to this edit session. {_unchanged(name)}",
            )
        try:
            sfd = _open_source(expected_staged)
        except OSError:
            return _refused(
                grant.path,
                "stage_invalid",
                f"The staged file is missing or cannot be opened safely. {_unchanged(name)}",
            )
        try:
            sst = os.fstat(sfd)
            if not stat.S_ISREG(sst.st_mode) or sst.st_nlink > 1:
                return _refused(
                    grant.path,
                    "stage_invalid",
                    f"The staged file is not a singly linked regular file. {_unchanged(name)}",
                )
            if sst.st_size > MAX_BINARY_EDIT_BYTES:
                return _refused(
                    grant.path,
                    "too_large",
                    f"The saved file exceeds the 50 MiB editing limit. {_unchanged(name)}",
                )
            new_bytes = _read_all(sfd, MAX_BINARY_EDIT_BYTES + 1)
        except OSError as error:
            return _failed(grant.path, name, error)
        finally:
            os.close(sfd)

        if len(new_bytes) > MAX_BINARY_EDIT_BYTES:
            return _refused(
                grant.path,
                "too_large",
                f"The saved file exceeds the 50 MiB editing limit. {_unchanged(name)}",
            )

        new_sha256 = hashlib.sha256(new_bytes).hexdigest()
        staged_tmp: str | None = None
        staged_fd: int | None = None
        published = False
        result: WorkspaceFileEditSaveResult
        try:
            refusal, state, source_stat = _publication_refusal(
                grant,
                requested,
                new_bytes,
                name,
                None,
                max_bytes=MAX_BINARY_EDIT_BYTES,
            )
            if refusal is not None:
                return refusal
            if state == "already":
                with _lock:
                    replay = _binary_ledger_replay_locked(
                        action_id, request_key, requested, name
                    )
                    if replay is not None:
                        return replay
                    grant_refusal = _active_binary_grant_refusal_locked(
                        grant_id, grant, requested, name, visit_id
                    )
                    if grant_refusal is not None:
                        return grant_refusal
                    refusal, state, _ = _publication_refusal(
                        grant,
                        requested,
                        new_bytes,
                        name,
                        None,
                        max_bytes=MAX_BINARY_EDIT_BYTES,
                    )
                    if refusal is not None:
                        return refusal
                    if state != "already":
                        return _state_refusal("stale", grant, name)
                    durable = _confirm_durable(grant.path)
                    _state.binary_grants.pop(grant_id, None)
                    result = _record_binary(
                        action_id,
                        request_key,
                        WorkspaceFileEditSaveResult(
                            path=grant.path,
                            status="saved" if durable else "uncertain",
                            written=False,
                            size_bytes=len(new_bytes),
                            sha256=new_sha256,
                            message=None if durable else (
                                f"{name} already holds your changes, but the system could not confirm it "
                                "reached the disk. Check the file before you edit it again."
                            ),
                        ),
                    )
                _remove_staging_dir(grant.staging_dir)
                return result

            assert source_stat is not None
            staged_tmp, staged_fd = _stage(grant, source_stat, new_bytes)
            _after_staging(grant)
            with _lock:
                replay = _binary_ledger_replay_locked(
                    action_id, request_key, requested, name
                )
                if replay is not None:
                    return replay
                grant_refusal = _active_binary_grant_refusal_locked(
                    grant_id, grant, requested, name, visit_id
                )
                if grant_refusal is not None:
                    return grant_refusal
                refusal, _state_name, _ = _publication_refusal(
                    grant,
                    requested,
                    new_bytes,
                    name,
                    source_stat,
                    max_bytes=MAX_BINARY_EDIT_BYTES,
                )
                if refusal is not None:
                    return refusal
                if _state_name != "ok":
                    return _state_refusal("stale", grant, name)
                identity = os.fstat(staged_fd)
                closing, staged_fd = staged_fd, None
                os.close(closing)
                _publish(staged_tmp, grant.path, identity, source_stat)
                published = True
                _state.file_generations[grant.path] = (
                    _state.file_generations.get(grant.path, 0) + 1
                )
                grant.published = (identity.st_dev, identity.st_ino, new_sha256)
                _state.binary_grants.pop(grant_id, None)
                try:
                    _sync_directory(os.path.dirname(grant.path))
                except OSError:
                    result = _record_binary(
                        action_id,
                        request_key,
                        WorkspaceFileEditSaveResult(
                            path=grant.path,
                            status="uncertain",
                            written=True,
                            size_bytes=len(new_bytes),
                            sha256=new_sha256,
                            message=(
                                f"{name} was replaced with your changes, but the system could not confirm it "
                                "reached the disk. Check the file before you edit it again."
                            ),
                        ),
                    )
                else:
                    result = _record_binary(
                        action_id,
                        request_key,
                        WorkspaceFileEditSaveResult(
                            path=grant.path,
                            status="saved",
                            written=True,
                            size_bytes=len(new_bytes),
                            sha256=new_sha256,
                        ),
                    )
        except _MetadataNotKept:
            return _refused(
                grant.path,
                "metadata",
                f"Lens could not read or keep {name}'s mode, owner or attributes. {_unchanged(name)}",
            )
        except OSError as error:
            return _failed(grant.path, name, error)
        finally:
            if staged_fd is not None:
                try:
                    os.close(staged_fd)
                except OSError:
                    pass
            if not published:
                _discard(staged_tmp)

        _remove_staging_dir(grant.staging_dir)
        return result
    finally:
        _release_binary_stage_lock(grant_id, grant)


def discard_binary_file_edit(
    *,
    grant_id: str,
    visit_id: str | None = None,
) -> WorkspaceBinaryFileEditDiscardResult:
    """Deterministically remove the private staging directory and revoke a binary edit grant."""
    if not grant_id:
        return WorkspaceBinaryFileEditDiscardResult(
            discarded=False, grant_id="", reason="Grant id is required."
        )
    with _lock:
        grant = _state.binary_grants.get(grant_id)
        if grant is None:
            return WorkspaceBinaryFileEditDiscardResult(
                discarded=False, grant_id=grant_id, reason="Grant not found or already closed."
            )
        if visit_id is not None and grant.visit_id is not None and visit_id != grant.visit_id:
            return WorkspaceBinaryFileEditDiscardResult(
                discarded=False, grant_id=grant_id, reason="Grant belongs to another visit."
            )
        grant.discard_requested = True
        grant.tainted_reason = grant.tainted_reason or "Edit session was discarded."
        _state.binary_grants.pop(grant_id, None)
        owner_active = grant.stage_owner_active
        stage_lock = grant.stage_lock
        staging_dir = grant.staging_dir

    if not owner_active:
        # Either no owner holds stage_lock, or an owner already cleared stage_owner_active
        # (or just acquired stage_lock before entering _lock) and is nanoseconds from releasing it.
        # Waiting on stage_lock guarantees we never unlink during active I/O AND never leak staging_dir.
        with stage_lock:
            _remove_staging_dir(staging_dir)
    return WorkspaceBinaryFileEditDiscardResult(discarded=True, grant_id=grant_id, reason=None)


# --- binary workspace byte uploads and copies -------------------------------


def _record_save(
    action_id: str,
    request_key: str,
    result: WorkspaceFileEditSaveResult,
    *,
    kind: str,
    owner: str | None,
    payload_sha256: str | None = None,
    upload_id: str | None = None,
) -> WorkspaceFileEditSaveResult:
    _state.ledger[action_id] = _Receipt(
        kind=kind,
        owner=owner,
        request_key=request_key,
        result=result,
        payload_sha256=payload_sha256,
        upload_id=upload_id,
    )
    while len(_state.ledger) > _MAX_LEDGER:
        _state.ledger.popitem(last=False)
    return result


def _record_copy(
    action_id: str,
    request_key: str,
    result: WorkspaceBinaryFileCopyResult,
    *,
    owner: str | None,
    payload_sha256: str,
    upload_id: str | None = None,
) -> WorkspaceBinaryFileCopyResult:
    _state.ledger[action_id] = _Receipt(
        kind="binary_copy",
        owner=owner,
        request_key=request_key,
        result=result,
        payload_sha256=payload_sha256,
        upload_id=upload_id,
    )
    while len(_state.ledger) > _MAX_LEDGER:
        _state.ledger.popitem(last=False)
    return result


# --- binary edit (C30 binary-safe seam, 50 MiB cap) -------------


def _uploaded_binary_declined(path: str, reason: str) -> WorkspaceBinaryFileEditBeginResult:
    return WorkspaceBinaryFileEditBeginResult(
        path=path, editable=False, reason=reason, max_bytes=MAX_BINARY_EDIT_BYTES
    )


def _hash_fd(fd: int, limit: int) -> tuple[str | None, int]:
    """Stream-hash up to ``limit`` bytes from ``fd``. Returns (None, size) if larger."""
    hasher = hashlib.sha256()
    total = 0
    while True:
        chunk = os.read(fd, 1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            return None, total
        hasher.update(chunk)
    return hasher.hexdigest(), total


def begin_uploaded_binary_file_edit(
    raw_path: str,
    *,
    cwd: str | None = None,
    default_cwd: str | None = None,
    visit_id: str | None = None,
    admitted: bool = False,
) -> WorkspaceBinaryFileEditBeginResult:
    """Open an existing regular binary file (<= 50 MiB) under the exact C30 checks."""
    requested = _absolute(raw_path, cwd, default_cwd)
    if not _can_preserve_metadata():
        return _uploaded_binary_declined(requested, _EDIT_UNAVAILABLE)
    try:
        link = os.lstat(requested)
    except FileNotFoundError:
        return _uploaded_binary_declined(requested, "It does not exist.")
    except PermissionError:
        return _uploaded_binary_declined(requested, "Permission denied.")
    except OSError as error:
        return _uploaded_binary_declined(requested, f"It could not be accessed ({error.strerror or error}).")
    if stat.S_ISLNK(link.st_mode) or (_WINDOWS and link.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        return _uploaded_binary_declined(requested, "It is a link. Open the file it points to and edit that.")
    if not stat.S_ISREG(link.st_mode):
        return _uploaded_binary_declined(requested, "It is not a regular file.")
    if link.st_nlink > 1:
        return _uploaded_binary_declined(requested, "It has other hard links; saving here would separate them.")
    canonical = os.path.realpath(requested)
    try:
        fd = _open_source(canonical)
    except OSError as error:
        if _WINDOWS or isinstance(error, PermissionError):
            return _uploaded_binary_declined(canonical, _os_error_reason(error) + ".")
        return _uploaded_binary_declined(canonical, "It could not be opened.")
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (link.st_dev, link.st_ino):
            return _uploaded_binary_declined(canonical, "It changed while opening; open it again.")
        if opened.st_size > MAX_BINARY_EDIT_BYTES:
            return _uploaded_binary_declined(canonical, "File exceeds the 50 MiB binary edit limit.")
        try:
            xattrs = _xattr_names(fd)
        except _MetadataNotKept:
            return _uploaded_binary_declined(canonical, "Lens could not read its extended attributes, so it cannot keep them.")
        try:
            digest, size_bytes = _hash_fd(fd, MAX_BINARY_EDIT_BYTES)
        except PermissionError:
            return _uploaded_binary_declined(canonical, "Permission denied.")
        except OSError:
            return _uploaded_binary_declined(canonical, "It could not be read.")
    finally:
        os.close(fd)
    if digest is None:
        return _uploaded_binary_declined(canonical, "File exceeds the 50 MiB binary edit limit.")
    if not os.access(canonical, os.W_OK):
        if not _WINDOWS and os.geteuid() != 0 and opened.st_uid != os.geteuid():
            return _uploaded_binary_declined(canonical, "Permission denied: it belongs to another user and is not writable.")
        return _uploaded_binary_declined(canonical, "Permission denied: it is read-only.")
    metadata = _metadata_reason(opened, os.path.dirname(canonical), xattrs)
    if metadata:
        return _uploaded_binary_declined(canonical, metadata)
    grant = _Grant(
        grant_id=os.urandom(16).hex(),
        host_id=current_host_id(),
        selected_path=requested,
        path=canonical,
        device=opened.st_dev,
        inode=opened.st_ino,
        sha256=digest,
        bom=False,
        line_ending="none",
        visit_id=visit_id,
        admitted=admitted,
        binary=True,
    )
    with _lock:
        _state.grants[grant.grant_id] = grant
        while len(_state.grants) > _MAX_GRANTS:
            _state.grants.popitem(last=False)
    return WorkspaceBinaryFileEditBeginResult(
        path=canonical,
        editable=True,
        grant_id=grant.grant_id,
        size_bytes=size_bytes,
        sha256=digest,
        max_bytes=MAX_BINARY_EDIT_BYTES,
    )


def read_binary_file_chunk(
    raw_path: str,
    *,
    offset: int = 0,
    length: int = MAX_BINARY_CHUNK_BYTES,
    cwd: str | None = None,
    default_cwd: str | None = None,
) -> WorkspaceBinaryChunkResult:
    """Read one bounded chunk (<= 1 MiB raw) of a workspace binary file (<= 50 MiB)."""
    if offset < 0:
        raise ValueError("offset must be non-negative")
    read_len = max(1, min(int(length), MAX_BINARY_CHUNK_BYTES))
    requested = _absolute(raw_path, cwd, default_cwd)
    canonical = os.path.realpath(requested)
    fd = _open_source(canonical)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("Not a regular file")
        total = int(st.st_size)
        if total > MAX_BINARY_EDIT_BYTES:
            raise ValueError("File exceeds the 50 MiB binary preview/edit limit")
        if offset >= total:
            chunk = b""
        else:
            os.lseek(fd, offset, os.SEEK_SET)
            chunk = _read_all(fd, read_len)
    finally:
        os.close(fd)
    return WorkspaceBinaryChunkResult(
        path=canonical,
        offset=offset,
        size_bytes=len(chunk),
        total_bytes=total,
        eof=(offset + len(chunk)) >= total,
        data_base64=base64.b64encode(chunk).decode("ascii"),
    )


def _decode_base64(payload: str) -> bytes | None:
    try:
        return base64.b64decode(payload.encode("ascii"), validate=True)
    except (UnicodeEncodeError, binascii.Error, ValueError):
        return None


def stage_binary_edit_chunk(
    *,
    grant_id: str,
    upload_id: str | None,
    offset: int,
    data_base64: str,
    total_bytes: int,
    visit_id: str | None = None,
) -> WorkspaceBinaryStageResult:
    """Stream one bounded chunk of edited binary bytes into a private upload buffer."""
    if total_bytes < 0 or total_bytes > MAX_BINARY_EDIT_BYTES:
        raise ValueError("Binary edit payload exceeds the 50 MiB cap")
    if offset < 0 or offset > total_bytes:
        raise ValueError("Invalid chunk offset")
    chunk = _decode_base64(data_base64)
    if chunk is None:
        raise ValueError("Invalid base64 chunk")
    if len(chunk) > MAX_BINARY_CHUNK_BYTES * 4:
        raise ValueError("Chunk exceeds per-request bound")
    with _lock:
        grant = _state.grants.get(grant_id)
        if grant is None or not grant.binary:
            raise ValueError("Binary edit grant is retired or invalid")
        if grant.visit_id is not None and visit_id != grant.visit_id:
            raise ValueError("Binary edit grant belongs to an earlier visit")
        if upload_id is None:
            if offset != 0:
                raise ValueError("First chunk must start at offset 0")
            uid = os.urandom(12).hex()
            fd, tmp_path = tempfile.mkstemp(prefix=_UPLOAD_PREFIX)
            try:
                _write_all(fd, chunk)
            except BaseException:
                os.close(fd)
                _discard(tmp_path)
                raise
            os.close(fd)
            upload = _Upload(
                upload_id=uid,
                grant_id=grant_id,
                path=tmp_path,
                total_bytes=total_bytes,
                received_bytes=len(chunk),
            )
            _state.uploads[uid] = upload
            while len(_state.uploads) > _MAX_UPLOADS:
                _, oldest = _state.uploads.popitem(last=False)
                _discard(oldest.path)
            return WorkspaceBinaryStageResult(upload_id=uid, received_bytes=upload.received_bytes)
        upload = _state.uploads.get(upload_id)
        if upload is None or upload.grant_id != grant_id:
            raise ValueError("Unknown or mismatched upload id")
        if offset != upload.received_bytes:
            raise ValueError("Chunks must be uploaded sequentially")
        if upload.received_bytes + len(chunk) > upload.total_bytes:
            raise ValueError("Uploaded bytes exceed declared total_bytes")
        fd = os.open(upload.path, os.O_WRONLY | _O_NOFOLLOW | _O_CLOEXEC)
        try:
            os.lseek(fd, offset, os.SEEK_SET)
            _write_all(fd, chunk)
        finally:
            os.close(fd)
        upload.received_bytes += len(chunk)
        return WorkspaceBinaryStageResult(upload_id=upload.upload_id, received_bytes=upload.received_bytes)


def _process_umask() -> int:
    """Read current process umask without mutating global umask on Linux."""
    try:
        with open("/proc/self/status", "r", encoding="ascii", errors="ignore") as status_file:
            for line in status_file:
                if line.startswith("Umask:"):
                    return int(line.split(":", 1)[1].strip(), 8)
    except (OSError, ValueError):
        pass
    current = os.umask(0o077)
    os.umask(current)
    return current


def _consume_binary_payload(
    *,
    grant_id: str | None,
    visit_id: str | None,
    content_base64: str | None,
    upload_id: str | None,
    expected_sha256: str | None,
) -> tuple[bytes | None, str | None, str | None]:
    """Decode/load binary bytes and check size + optional SHA-256. Returns (bytes, refusal, message)."""
    raw_bytes: bytes | None = None
    if upload_id is not None:
        upload = _state.uploads.get(upload_id)
        if upload is None or (grant_id is not None and upload.grant_id != grant_id):
            return None, "incomplete", "The staged binary upload could not be found."
        upload_grant = _state.grants.get(upload.grant_id)
        if upload_grant is not None and upload_grant.visit_id is not None and visit_id != upload_grant.visit_id:
            return None, "retired", "The staged binary upload belongs to an earlier visit."
        _state.uploads.pop(upload_id, None)
        try:
            with open(upload.path, "rb") as f:
                raw_bytes = f.read(MAX_BINARY_EDIT_BYTES + 1)
        finally:
            _discard(upload.path)
        if len(raw_bytes) != upload.total_bytes:
            return None, "incomplete", "The binary upload was incomplete."
    elif content_base64 is not None:
        raw_bytes = _decode_base64(content_base64)
        if raw_bytes is None:
            return None, "unencodable", "The binary payload could not be decoded."
    else:
        return None, "incomplete", "No binary payload was provided."

    if len(raw_bytes) > MAX_BINARY_EDIT_BYTES:
        return None, "too_large", "The saved file would exceed the 50 MiB binary edit limit."
    if expected_sha256:
        actual = hashlib.sha256(raw_bytes).hexdigest()
        if actual != expected_sha256.lower():
            return None, "incomplete", "The binary payload checksum did not match; refusing save."
    return raw_bytes, None, None


def _binary_save_meta_key(grant_id: str, path: str) -> str:
    h = hashlib.sha256()
    for part in ("binary_save", grant_id, path):
        h.update(part.encode("utf-8", "surrogatepass"))
        h.update(b"\x00")
    return h.hexdigest()


def _binary_copy_meta_key(requested_src: str, src_canonical: str, dest_spec: str) -> str:
    h = hashlib.sha256()
    for part in ("binary_copy", requested_src, src_canonical, dest_spec):
        h.update(part.encode("utf-8", "surrogatepass"))
        h.update(b"\x00")
    return h.hexdigest()


def _binary_payload_matches_receipt(
    prior: _Receipt,
    *,
    content_base64: str | None,
    upload_id: str | None,
    expected_sha256: str | None,
) -> bool:
    """Verify whether a repeated binary request matches a committed receipt without consuming any upload."""
    if prior.payload_sha256 is None:
        return False
    if content_base64 is not None:
        raw = _decode_base64(content_base64)
        if raw is None:
            return False
        digest = hashlib.sha256(raw).hexdigest()
        if expected_sha256 is not None and expected_sha256.lower() != digest:
            return False
        return digest == prior.payload_sha256
    if upload_id is not None:
        if prior.upload_id is None or upload_id != prior.upload_id:
            return False
        if expected_sha256 is not None and expected_sha256.lower() != prior.payload_sha256:
            return False
        return True
    return False


def save_uploaded_binary_file_edit(
    *,
    grant_id: str,
    raw_path: str,
    action_id: str,
    confirmed: bool,
    visit_id: str | None = None,
    content_base64: str | None = None,
    upload_id: str | None = None,
    expected_sha256: str | None = None,
    cwd: str | None = None,
    default_cwd: str | None = None,
) -> WorkspaceFileEditSaveResult:
    """Atomic C30 save for one binary file grant (<= 50 MiB)."""
    if not confirmed:
        raise ValueError("a workspace file save requires explicit confirmation")
    if not action_id:
        raise ValueError("a workspace file save requires an action id")
    requested = _absolute(raw_path, cwd, default_cwd)
    name = _name(requested)
    meta_key = _binary_save_meta_key(grant_id, requested)
    with _lock:
        # Check idempotency ledger BEFORE consuming any staged upload or mutating disk.
        prior = _state.ledger.get(action_id)
        if prior is not None:
            if (
                prior.kind == "binary_save"
                and prior.owner == visit_id
                and prior.request_key == meta_key
                and isinstance(prior.result, WorkspaceFileEditSaveResult)
                and _binary_payload_matches_receipt(
                    prior,
                    content_base64=content_base64,
                    upload_id=upload_id,
                    expected_sha256=expected_sha256,
                )
            ):
                return prior.result.model_copy(update={"replayed": True})
            return _refused(requested, "action_reused", f"This save id was already used for a different edit. {_unchanged(name)}")

        grant = _state.grants.get(grant_id)
        if grant is None or not grant.binary:
            return _refused(requested, "retired", f"This edit is no longer linked to {name}. Re-open Edit mode and try again.")
        if grant.visit_id is not None and visit_id != grant.visit_id:
            return _refused(requested, "retired", f"This edit belongs to an earlier visit of {name}. Re-open Edit mode and try again.")

        new_bytes, pay_refusal, pay_msg = _consume_binary_payload(
            grant_id=grant_id,
            visit_id=visit_id,
            content_base64=content_base64,
            upload_id=upload_id,
            expected_sha256=expected_sha256,
        )
        if pay_refusal is not None or new_bytes is None:
            return _refused(requested, pay_refusal or "incomplete", f"{pay_msg} {_unchanged(name)}")
        new_digest = hashlib.sha256(new_bytes).hexdigest()

        staged: str | None = None
        staged_fd: int | None = None
        published = False
        try:
            refusal, state, source_stat = _publication_refusal(grant, requested, new_bytes, name, None, max_bytes=MAX_BINARY_EDIT_BYTES)
            if refusal is not None:
                return refusal
            if state == "already":
                durable = _confirm_durable(grant.path)
                return _record_save(
                    action_id,
                    meta_key,
                    WorkspaceFileEditSaveResult(
                        path=grant.path,
                        status="saved" if durable else "uncertain",
                        written=False,
                        size_bytes=len(new_bytes),
                        message=None if durable else (
                            f"{name} already holds your changes, but the system could not confirm it reached disk."
                        ),
                    ),
                    kind="binary_save",
                    owner=visit_id,
                    payload_sha256=new_digest,
                    upload_id=upload_id,
                )
            assert source_stat is not None
            staged, staged_fd = _stage(grant, source_stat, new_bytes)
            _after_staging(grant)
            refusal, _state_name, _ = _publication_refusal(grant, requested, new_bytes, name, source_stat, max_bytes=MAX_BINARY_EDIT_BYTES)
            if refusal is not None:
                return refusal
            if _state_name != "ok":
                return _state_refusal("stale", grant, name)
            identity = os.fstat(staged_fd)
            closing, staged_fd = staged_fd, None
            os.close(closing)
            _publish(staged, grant.path, identity, source_stat)
            published = True
            _state.file_generations[grant.path] = _state.file_generations.get(grant.path, 0) + 1
        except _MetadataNotKept:
            return _refused(grant.path, "metadata", f"Lens could not read or keep {name}'s mode, owner or attributes. {_unchanged(name)}")
        except OSError as error:
            return _failed(grant.path, name, error)
        finally:
            if staged_fd is not None:
                try:
                    os.close(staged_fd)
                except OSError:
                    pass
            if not published:
                _discard(staged)
        grant.published = (identity.st_dev, identity.st_ino, new_digest)
        try:
            _sync_directory(os.path.dirname(grant.path))
        except OSError:
            return _record_save(
                action_id,
                meta_key,
                WorkspaceFileEditSaveResult(
                    path=grant.path, status="uncertain", written=True, size_bytes=len(new_bytes),
                    message=f"{name} was replaced, but the system could not confirm it reached disk.",
                ),
                kind="binary_save",
                owner=visit_id,
                payload_sha256=new_digest,
                upload_id=upload_id,
            )
        return _record_save(
            action_id,
            meta_key,
            WorkspaceFileEditSaveResult(
                path=grant.path, status="saved", written=True, size_bytes=len(new_bytes),
            ),
            kind="binary_save",
            owner=visit_id,
            payload_sha256=new_digest,
            upload_id=upload_id,
        )


def _next_copy_path(source_canonical: str) -> str:
    folder = os.path.dirname(source_canonical)
    base = os.path.basename(source_canonical)
    stem, ext = os.path.splitext(base)
    candidate = os.path.join(folder, f"{stem}-copy{ext}")
    if not os.path.lexists(candidate):
        return candidate
    for idx in range(2, 1000):
        candidate = os.path.join(folder, f"{stem}-copy-{idx}{ext}")
        if not os.path.lexists(candidate):
            return candidate
    raise OSError(errno.EEXIST, "Too many copy files already exist in this folder")


def _publish_private_copy(folder: str, dest: str, new_bytes: bytes, target_mode: int) -> None:
    """Create ``dest`` exclusively with ``target_mode`` (never wider than source, never world-readable mid-write)."""
    staged_fd, staged = tempfile.mkstemp(prefix=_STAGING_PREFIX, dir=folder)
    linked = False
    try:
        try:
            _write_all(staged_fd, new_bytes)
            os.fchmod(staged_fd, target_mode)
            os.fsync(staged_fd)
        finally:
            os.close(staged_fd)
        try:
            os.link(staged, dest)
            linked = True
        except OSError as error:
            if error.errno not in {errno.EPERM, errno.ENOTSUP, getattr(errno, "EOPNOTSUPP", errno.ENOTSUP), errno.EXDEV}:
                raise
            # Filesystem without hard-link support: create destination exclusively at 0o600, then fchmod to target_mode.
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | _O_NOFOLLOW | _O_CLOEXEC
            fd = os.open(dest, flags, 0o600)
            try:
                _write_all(fd, new_bytes)
                os.fchmod(fd, target_mode)
                os.fsync(fd)
            except BaseException:
                os.close(fd)
                _discard(dest)
                raise
            os.close(fd)
            linked = True
    finally:
        _discard(staged)
        if not linked:
            pass


def save_binary_file_copy(
    *,
    source_path: str,
    copy_path: str | None = None,
    action_id: str,
    confirmed: bool,
    visit_id: str | None = None,
    cwd: str | None = None,
    default_cwd: str | None = None,
    content_base64: str | None = None,
    upload_id: str | None = None,
    expected_sha256: str | None = None,
) -> WorkspaceBinaryFileCopyResult:
    """Create a brand-new sibling copy (never overwrites existing files; original stays byte-identical)."""
    if not confirmed:
        raise ValueError("saving a copy requires explicit confirmation")
    if not action_id:
        raise ValueError("saving a copy requires an action id")
    requested_src = _absolute(source_path, cwd, default_cwd)
    src_canonical = os.path.realpath(requested_src)
    if not _WINDOWS and not hasattr(os, "fchmod"):
        return WorkspaceBinaryFileCopyResult(
            path=src_canonical, status="refused", refusal="read_only", message=_EDIT_UNAVAILABLE,
        )
    folder = os.path.dirname(src_canonical)
    dest_spec = _absolute(copy_path, folder, default_cwd) if copy_path else ""
    meta_key = _binary_copy_meta_key(requested_src, src_canonical, dest_spec)

    from lens.domains.workspace.project_documents import PolicyUnavailable

    with _lock:
        # Check idempotency ledger BEFORE consuming any upload or creating any sibling file.
        prior = _state.ledger.get(action_id)
        if prior is not None:
            if (
                prior.kind == "binary_copy"
                and prior.owner == visit_id
                and prior.request_key == meta_key
                and isinstance(prior.result, WorkspaceBinaryFileCopyResult)
                and _binary_payload_matches_receipt(
                    prior,
                    content_base64=content_base64,
                    upload_id=upload_id,
                    expected_sha256=expected_sha256,
                )
            ):
                return prior.result.model_copy(update={"replayed": True})
            return WorkspaceBinaryFileCopyResult(
                path=src_canonical,
                status="refused",
                refusal="action_reused",
                message="This save id was already used for a different copy.",
            )

        try:
            reason = _copy_link_reason(src_canonical, requested_src, dest_spec or None)
        except PolicyUnavailable:
            return WorkspaceBinaryFileCopyResult(
                path=src_canonical, status="refused", refusal="policy_unavailable", message=_POLICY_UNAVAILABLE
            )
        if reason:
            return WorkspaceBinaryFileCopyResult(
                path=src_canonical, status="refused", refusal="not_admitted", message=reason
            )
        if not os.access(folder, os.W_OK | os.X_OK):
            return WorkspaceBinaryFileCopyResult(
                path=src_canonical, status="refused", refusal="read_only",
                message="The folder is not writable, so Lens cannot create a copy here.",
            )
        try:
            src_stat = os.lstat(src_canonical)
            if _WINDOWS:
                selected = os.lstat(requested_src)
        except FileNotFoundError:
            return WorkspaceBinaryFileCopyResult(
                path=src_canonical, status="refused", refusal="target_missing",
                message=f"{_name(src_canonical)} no longer exists.",
            )
        except OSError as error:
            return WorkspaceBinaryFileCopyResult(
                path=src_canonical, status="failed",
                message=f"Could not inspect {_name(src_canonical)}: {_os_error_reason(error)}.",
            )
        if not stat.S_ISREG(src_stat.st_mode) or (_WINDOWS and (
            selected.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT or src_stat.st_nlink != 1
            or not os.path.samestat(selected, src_stat)
        )):
            return WorkspaceBinaryFileCopyResult(
                path=src_canonical, status="refused", refusal="target_changed",
                message=f"{_name(src_canonical)} is not a regular file.",
            )

        if copy_path:
            dest = dest_spec
            if os.path.realpath(os.path.dirname(dest)) != folder:
                return WorkspaceBinaryFileCopyResult(
                    path=dest, status="refused", refusal="target_changed",
                    message="Save a copy can only write into the same folder as the original file.",
                )
        else:
            dest = ""

        new_bytes, pay_refusal, pay_msg = _consume_binary_payload(
            grant_id=None,
            visit_id=visit_id,
            content_base64=content_base64,
            upload_id=upload_id,
            expected_sha256=expected_sha256,
        )
        if pay_refusal is not None or new_bytes is None:
            return WorkspaceBinaryFileCopyResult(
                path=src_canonical, status="refused", refusal=pay_refusal or "incomplete", message=pay_msg  # type: ignore[arg-type]
            )
        new_digest = hashlib.sha256(new_bytes).hexdigest()

        if not dest:
            try:
                dest = _next_copy_path(src_canonical)
            except OSError as error:
                return WorkspaceBinaryFileCopyResult(
                    path=src_canonical, status="failed", message=str(error)
                )

        # Never widen permissions beyond the source file or process umask (and never add execute/special bits).
        try:
            if _WINDOWS:
                fd, staged = windows_file_edit.sibling(src_canonical, _STAGING_PREFIX, src_stat)
                identity = None
                try:
                    try:
                        identity = os.fstat(fd)
                        _write_all(fd, new_bytes)
                        os.fsync(fd)
                    finally:
                        os.close(fd)
                    windows_file_edit.publish_copy(staged, dest, identity, requested_src, src_stat)
                except BaseException:
                    # Never unlink somebody else's replacement on a failed check.
                    if identity is not None:
                        _discard(staged, identity)
                    raise
            else:
                target_mode = (stat.S_IMODE(src_stat.st_mode) & 0o666) & ~_process_umask()
                _publish_private_copy(folder, dest, new_bytes, target_mode)
        except FileExistsError:
            return WorkspaceBinaryFileCopyResult(
                path=dest, status="refused", refusal="target_changed",
                message=f"{_name(dest)} already exists; refusing to overwrite.",
            )
        except OSError as error:
            return WorkspaceBinaryFileCopyResult(
                path=dest, status="failed", message=f"Could not create {_name(dest)}: {_os_error_reason(error)}."
            )
        try:
            _sync_directory(folder)
        except OSError:
            return _record_copy(
                action_id,
                meta_key,
                WorkspaceBinaryFileCopyResult(
                    path=dest, status="uncertain", size_bytes=len(new_bytes),
                    message=f"Created {_name(dest)}, but could not confirm directory sync.",
                ),
                owner=visit_id,
                payload_sha256=new_digest,
                upload_id=upload_id,
            )
        if visit_id:
            record_visit_read(visit_id, dest, shown=dest)
        return _record_copy(
            action_id,
            meta_key,
            WorkspaceBinaryFileCopyResult(
                path=dest, status="saved", size_bytes=len(new_bytes),
            ),
            owner=visit_id,
            payload_sha256=new_digest,
            upload_id=upload_id,
        )
