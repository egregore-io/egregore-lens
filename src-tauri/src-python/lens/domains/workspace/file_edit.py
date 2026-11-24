"""Session-independent edit of one existing regular workspace file.

The workspace route of the C30 file editor. It needs no native session, agent
or scaffold, and it is not a PACT edit, version, restore point or context sync.

``begin_file_edit`` opens the exact bytes of an existing regular file and mints
a grant bound to this host, the file's canonical path, its identity (device and
inode) and the SHA-256 of the full bytes. ``save_file_edit`` is the only writer:
it re-checks every one of those against the disk on the same descriptor it
writes through, and refuses rather than guesses. One action id writes at most
once; a retry whose bytes are already on disk writes nothing.

The ``read_workspace_file`` preview follows links and decodes with
``errors="replace"``; it is neither a write grant nor an exact baseline.
"""

from __future__ import annotations

import hashlib
import os
import socket
import stat
import threading
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path

from lens.schemas import (
    WorkspaceFileEditBeginResult,
    WorkspaceFileEditSaveResult,
)

# Same bound as the Files preview: a larger file never reaches the editor whole.
MAX_EDIT_BYTES = 2 * 1024 * 1024
_UTF8_BOM = b"\xef\xbb\xbf"
_MAX_GRANTS = 256
_MAX_LEDGER = 1024
_O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)
_O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)


@dataclass(frozen=True)
class _Grant:
    grant_id: str
    host_id: str
    path: str
    device: int
    inode: int
    sha256: str
    bom: bool


@dataclass(frozen=True)
class _Outcome:
    grant_id: str
    path: str
    size_bytes: int


_lock = threading.Lock()
_grants: "OrderedDict[str, _Grant]" = OrderedDict()
_ledger: "OrderedDict[str, _Outcome]" = OrderedDict()


def reset_for_tests() -> None:
    with _lock:
        _grants.clear()
        _ledger.clear()


def current_host_id() -> str:
    """This machine: hostname plus machine-id where the OS has one."""
    try:
        machine = Path("/etc/machine-id").read_text(encoding="ascii").strip()
    except OSError:
        machine = ""
    return f"{socket.gethostname()}:{machine}"


def _absolute(raw_path: str, cwd: str | None, default_cwd: str | None) -> str:
    path = Path(raw_path).expanduser()
    if not path.is_absolute():
        path = Path(cwd or default_cwd or os.getcwd()).expanduser() / path
    return os.path.abspath(str(path))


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


def _declined(path: str, reason: str) -> WorkspaceFileEditBeginResult:
    return WorkspaceFileEditBeginResult(path=path, editable=False, reason=reason)


def begin_file_edit(
    raw_path: str,
    *,
    cwd: str | None = None,
    default_cwd: str | None = None,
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
    canonical = os.path.realpath(requested)
    try:
        fd = os.open(canonical, os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC)
    except OSError:
        return _declined(canonical, "It could not be opened.")
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode):
            return _declined(canonical, "It is not a regular file.")
        data = _read_all(fd, MAX_EDIT_BYTES + 1)
    finally:
        os.close(fd)
    if len(data) > MAX_EDIT_BYTES:
        return _declined(canonical, "It is too large to edit here.")
    if not os.access(canonical, os.W_OK):
        return _declined(canonical, "It is read-only.")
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
        return _declined(
            canonical,
            "It mixes line endings; editing it here could change them.",
        )
    digest = hashlib.sha256(data).hexdigest()
    grant = _Grant(
        grant_id=os.urandom(16).hex(),
        host_id=current_host_id(),
        path=canonical,
        device=opened.st_dev,
        inode=opened.st_ino,
        sha256=digest,
        bom=bom,
    )
    with _lock:
        _grants[grant.grant_id] = grant
        while len(_grants) > _MAX_GRANTS:
            _grants.popitem(last=False)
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


def _refused(path: str, refusal: str, message: str) -> WorkspaceFileEditSaveResult:
    return WorkspaceFileEditSaveResult(
        path=path,
        status="refused",
        refusal=refusal,  # type: ignore[arg-type]
        message=message,
    )


def save_file_edit(
    *,
    grant_id: str,
    raw_path: str,
    content: str,
    action_id: str,
    confirmed: bool,
    cwd: str | None = None,
    default_cwd: str | None = None,
) -> WorkspaceFileEditSaveResult:
    if not confirmed:
        raise ValueError("a workspace file save requires explicit confirmation")
    if not action_id:
        raise ValueError("a workspace file save requires an action id")
    requested = _absolute(raw_path, cwd, default_cwd)
    name = os.path.basename(requested) or requested
    keep = "Your text is still here."
    with _lock:
        prior = _ledger.get(action_id)
        if prior is not None:
            if prior.grant_id != grant_id:
                return _refused(requested, "action_reused", f"This save was already used for another edit. {keep}")
            return WorkspaceFileEditSaveResult(
                path=prior.path,
                status="saved",
                written=False,
                replayed=True,
                size_bytes=prior.size_bytes,
            )
        grant = _grants.get(grant_id)
        if grant is None:
            return _refused(
                requested,
                "retired",
                f"This edit is no longer linked to {name}. {keep} Copy it, then edit the file again.",
            )
        if grant.host_id != current_host_id():
            return _refused(requested, "other_host", f"This edit was opened on another machine. {keep}")
        if os.path.islink(requested) or os.path.realpath(requested) != grant.path:
            return _refused(requested, "target_changed", f"{name} is not the file you opened for editing. {keep}")
        try:
            new_bytes = (_UTF8_BOM if grant.bom else b"") + content.encode("utf-8")
        except UnicodeEncodeError:
            return _refused(grant.path, "unencodable", f"This text cannot be written as UTF-8. {keep}")
        try:
            fd = os.open(grant.path, os.O_RDWR | _O_NOFOLLOW | _O_CLOEXEC)
        except FileNotFoundError:
            return _refused(grant.path, "target_missing", f"{name} no longer exists. {keep}")
        except OSError:
            return _refused(grant.path, "replaced", f"{name} was replaced since you started editing. {keep}")
        written = False
        try:
            current_stat = os.fstat(fd)
            if (
                not stat.S_ISREG(current_stat.st_mode)
                or current_stat.st_dev != grant.device
                or current_stat.st_ino != grant.inode
            ):
                return _refused(grant.path, "replaced", f"{name} was replaced since you started editing. {keep}")
            current = _read_all(fd, MAX_EDIT_BYTES + 1)
            if hashlib.sha256(current).hexdigest() != grant.sha256:
                if current != new_bytes:
                    return _refused(
                        grant.path,
                        "stale",
                        f"{name} changed on disk since you started editing. {keep}",
                    )
                # The file already holds exactly this edit (a retry after a lost
                # reply): nothing to write.
            else:
                os.lseek(fd, 0, os.SEEK_SET)
                _write_all(fd, new_bytes)
                os.ftruncate(fd, len(new_bytes))
                os.fsync(fd)
                written = True
        finally:
            os.close(fd)
        _ledger[action_id] = _Outcome(grant_id=grant_id, path=grant.path, size_bytes=len(new_bytes))
        while len(_ledger) > _MAX_LEDGER:
            _ledger.popitem(last=False)
    return WorkspaceFileEditSaveResult(
        path=grant.path,
        status="saved",
        written=written,
        replayed=False,
        size_bytes=len(new_bytes),
    )
