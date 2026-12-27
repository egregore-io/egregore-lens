"""New files and new names, typed by the operator in the Files list.

Neither writes a byte of content and neither ever replaces an existing file:
creation is exclusive, and a rename publishes the new name with a hard link
(or, where the filesystem has none, after a last look). The folder rules are
those of an edit: a read-only linked folder refuses, and Lens's own project
pages keep their names, because their history and links are kept by name.
"""

from __future__ import annotations

import errno
import os
import stat

from lens.domains.workspace import file_edit
from lens.schemas import WorkspaceFileNameResult, WorkspaceFileRecordsResult

_NO_HARD_LINKS = {errno.EPERM, errno.EACCES, errno.EMLINK, errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EXDEV}
_WINDOWS_FORBIDDEN = set('<>:"|?*')
_WINDOWS_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"{port}{n}" for port in ("COM", "LPT") for n in range(1, 10))}
_TAKEN = "That name is already taken in this folder."


def _name_reason(name: str) -> str | None:
    if not name.strip():
        return "Type a name for the file."
    if name in {".", ".."} or "/" in name or "\\" in name or any(ord(char) < 32 or ord(char) == 127 for char in name):
        return "A file name cannot contain a slash or a control character."
    if os.name == "nt" and (
        _WINDOWS_FORBIDDEN & set(name)
        or name[-1] in " ."
        or name.split(".", 1)[0].rstrip(" ").upper() in _WINDOWS_RESERVED
    ):
        return "Windows does not allow this file name."
    try:
        too_long = len(os.fsencode(name)) > 255
    except UnicodeError:
        return "This file name cannot be written to disk."
    return "This file name is too long." if too_long else None


def _place_reason(path: str, selected: str) -> str | None:
    """Why no file may have this name in its folder, or None.

    ``path`` is where the file really is. ``selected`` is the same file as it was
    named to Lens, links unresolved: a link out of a project's home is still in it."""
    from lens.domains.workspace.project_documents import PolicyUnavailable, project_document_reason

    try:
        inside_projects, _ = project_document_reason(path, selected=selected)
        if inside_projects:
            return "Lens keeps the names of project pages itself."
        return file_edit._link_reason(path, selected=selected)
    except PolicyUnavailable:
        return "Lens could not read the project settings just now. Try again in a moment."


def _refused(path: str, message: str) -> WorkspaceFileNameResult:
    return WorkspaceFileNameResult(status="refused", path=path, message=message)


def _failed(path: str, error: OSError) -> WorkspaceFileNameResult:
    if isinstance(error, FileExistsError):
        return WorkspaceFileNameResult(status="exists", path=path, message=_TAKEN)
    return WorkspaceFileNameResult(status="failed", path=path, message=file_edit._os_error_reason(error))


def create_workspace_file(folder: str, name: str) -> WorkspaceFileNameResult:
    """Create one empty file in an existing folder. Never opens or empties an existing one."""
    if not os.path.isabs(folder):
        return _refused(folder, "Choose a folder first.")
    real = os.path.realpath(folder)
    path = os.path.join(real, name)
    if not os.path.isdir(real):
        return _refused(path, "This folder no longer exists.")
    reason = _name_reason(name) or _place_reason(path, os.path.join(folder, name))
    if reason:
        return _refused(path, reason)
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | file_edit._O_CLOEXEC | file_edit._O_NOFOLLOW
    try:
        os.close(os.open(path, flags, 0o666))
    except OSError as error:
        return _failed(path, error)
    return WorkspaceFileNameResult(status="created", path=path)


def read_file_records(path: str) -> WorkspaceFileRecordsResult:
    """What Lens keeps under this file's name. It only reads: asking makes no record."""
    from lens.domains.comments.threads import _comment_read

    known = os.path.realpath(path)
    with _comment_read() as conn:
        tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        (comments,) = conn.execute(
            "SELECT count(*) FROM comment_threads WHERE subject_kind = 'file' AND subject_key = ?", (known,)
        ).fetchone()
        versions = 0
        if "review_marks" in tables:
            (notes,) = conn.execute(
                "SELECT count(*) FROM review_marks WHERE path = ? AND hidden = 0", (known,)
            ).fetchone()
            comments += notes
        if "review_versions" in tables:
            (versions,) = conn.execute("SELECT count(*) FROM review_versions WHERE path = ?", (known,)).fetchone()
    # The first version is the file as it is; only what came before it can be left behind.
    return WorkspaceFileRecordsResult(comments=comments, earlier_versions=versions > 1)


def _publish_name(source: str, target: str) -> None:
    """Give ``source`` the name ``target``, never over another file."""
    if os.path.lexists(target):
        # "notes.md" to "Notes.md" on a disk that ignores case names the same file.
        # Where the disk tells them apart, both names stand in the folder: two files' names.
        folder, wanted = os.path.split(target)
        respelled = (
            os.path.basename(source).casefold() == wanted.casefold()
            and wanted not in os.listdir(folder)
            and os.path.samestat(os.lstat(source), os.lstat(target))
        )
        if not respelled:
            raise FileExistsError(errno.EEXIST, _TAKEN, target)
        os.rename(source, target)
        return
    if os.name == "nt":
        os.rename(source, target)  # refuses an existing target itself
        return
    try:
        os.link(source, target, follow_symlinks=False)
    except OSError as error:
        if error.errno not in _NO_HARD_LINKS:
            raise
        if os.path.lexists(target):
            raise FileExistsError(errno.EEXIST, _TAKEN, target) from error
        os.rename(source, target)
        return
    try:
        os.unlink(source)
    except OSError:
        os.unlink(target)  # the old name stays; never leave the file with two
        raise


def rename_workspace_file(path: str, name: str) -> WorkspaceFileNameResult:
    """Give one regular file a new name in the same folder."""
    if not os.path.isabs(path):
        return _refused(path, "Choose a file first.")
    # The folder may be reached through a link; the file itself may not be one.
    source = os.path.join(os.path.realpath(os.path.dirname(path)), os.path.basename(path))
    target = os.path.join(os.path.dirname(source), name)
    reason = _name_reason(name)
    if reason:
        return _refused(source, reason)
    try:
        # A save publishes with a rename under the same lock.
        with file_edit._lock:
            try:
                found = os.lstat(source)
            except FileNotFoundError:
                return _refused(source, "This file no longer exists.")
            if not stat.S_ISREG(found.st_mode):
                return _refused(source, "Only an ordinary file can be renamed here.")
            if target == source:
                return WorkspaceFileNameResult(status="renamed", path=source)
            reason = _place_reason(source, path) or _place_reason(
                target, os.path.join(os.path.dirname(path), name)
            )
            if reason:
                return _refused(source, reason)
            _publish_name(source, target)
    except OSError as error:
        return _failed(source, error)
    return WorkspaceFileNameResult(status="renamed", path=target)
