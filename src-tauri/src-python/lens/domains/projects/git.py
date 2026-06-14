"""Project git change helpers and command implementation."""
from __future__ import annotations

import hashlib
import json
import logging
import subprocess
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.appspace import SESSIONS_ROOT
from lens.log_bridge import install_frontend_log_handler
from lens.schemas import (
    ProjectGitChange,
    ProjectGitChangesArgs,
    ProjectGitChangesResult,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

_PROJECT_GIT_DIFF_CHAR_LIMIT = 120_000
_PROJECT_GIT_UNTRACKED_DIFF_LINE_LIMIT = 500
_PROJECT_GIT_SESSION_REFS_FILE = "coding_git_refs.json"


def _run_project_git(repo_path: Path, *args: str) -> str:
    completed = subprocess.run(
        ["git", "-C", str(repo_path), *args],
        check=True,
        capture_output=True,
        text=False,
        timeout=5,
    )
    return completed.stdout.decode("utf-8", errors="surrogateescape")


def _project_git_root(repo_path: Path) -> Path:
    if not repo_path.exists() or not repo_path.is_dir():
        raise RuntimeError(f"repo path not found: {repo_path}")
    root = _run_project_git(repo_path, "rev-parse", "--show-toplevel").strip()
    if not root:
        raise RuntimeError(f"not a git repository: {repo_path}")
    return Path(root).resolve()


def _parse_project_git_status_z(output: str) -> dict[str, str]:
    statuses: dict[str, str] = {}
    entries = output.split("\0")
    index = 0
    while index < len(entries):
        entry = entries[index]
        index += 1
        if not entry:
            continue
        if len(entry) < 4:
            continue
        raw_status = entry[:2]
        path = entry[3:]
        if not path:
            continue
        status = "?"
        if raw_status == "??":
            status = "?"
        else:
            status = next((char for char in raw_status if char.strip()), "?")
        statuses[path] = status
        if any(char in raw_status for char in ("R", "C")) and index < len(entries):
            index += 1
    return statuses


def _parse_project_git_numstat(output: str) -> dict[str, tuple[int, int, bool]]:
    counts: dict[str, tuple[int, int, bool]] = {}
    for line in output.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        additions_raw, deletions_raw = parts[0], parts[1]
        path = parts[-1]
        binary = additions_raw == "-" or deletions_raw == "-"
        additions = 0 if binary else _safe_int(additions_raw)
        deletions = 0 if binary else _safe_int(deletions_raw)
        if path:
            counts[path] = (additions, deletions, binary)
    return counts


def _safe_int(value: str) -> int:
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


def _project_git_relative_path(root: Path, path: str | None) -> str | None:
    if not path:
        return None
    candidate = Path(path)
    if not candidate.is_absolute():
        candidate = root / candidate
    resolved = candidate.resolve(strict=False)
    try:
        return resolved.relative_to(root).as_posix()
    except ValueError as exc:
        raise RuntimeError(f"file is outside repo: {path}") from exc


def _project_git_branch(root: Path) -> str:
    try:
        branch = _run_project_git(root, "branch", "--show-current").strip()
        if branch:
            return branch
    except Exception:
        pass
    try:
        return _run_project_git(root, "rev-parse", "--short", "HEAD").strip()
    except Exception:
        return ""


def _project_git_untracked_line_count(path: Path) -> tuple[int, bool]:
    try:
        raw = path.read_bytes()
    except OSError:
        return 0, False
    if b"\0" in raw:
        return 0, True
    text = raw.decode("utf-8", errors="replace")
    if not text:
        return 0, False
    return len(text.splitlines()), False


def _project_git_untracked_diff(root: Path, rel_path: str) -> tuple[str, bool]:
    path = root / rel_path
    try:
        raw = path.read_bytes()
    except OSError:
        return "", False
    if b"\0" in raw:
        return (
            f"diff --git a/{rel_path} b/{rel_path}\n"
            "new file mode 100644\n"
            "--- /dev/null\n"
            f"+++ b/{rel_path}\n"
            "@@ binary file @@\n",
            False,
        )
    text = raw.decode("utf-8", errors="replace")
    lines = text.splitlines()
    visible_lines = lines[:_PROJECT_GIT_UNTRACKED_DIFF_LINE_LIMIT]
    truncated = len(lines) > len(visible_lines)
    diff_lines = [
        f"diff --git a/{rel_path} b/{rel_path}",
        "new file mode 100644",
        "--- /dev/null",
        f"+++ b/{rel_path}",
        f"@@ -0,0 +1,{len(lines)} @@",
    ]
    diff_lines.extend(f"+{line}" for line in visible_lines)
    if truncated:
        diff_lines.append("+[diff truncated]")
    diff = "\n".join(diff_lines) + "\n"
    return _truncate_project_git_diff(diff)


def _truncate_project_git_diff(diff: str) -> tuple[str, bool]:
    if len(diff) <= _PROJECT_GIT_DIFF_CHAR_LIMIT:
        return diff, False
    return (
        diff[:_PROJECT_GIT_DIFF_CHAR_LIMIT]
        + "\n[diff truncated]\n",
        True,
    )


def _project_git_file_fingerprint(path: Path) -> dict[str, Any]:
    try:
        if not path.exists() or not path.is_file():
            return {"exists": False}
        stat = path.stat()
        digest = hashlib.sha256()
        binary = False
        with path.open("rb") as handle:
            while True:
                chunk = handle.read(1024 * 1024)
                if not chunk:
                    break
                if b"\0" in chunk:
                    binary = True
                digest.update(chunk)
        return {
            "exists": True,
            "sha256": digest.hexdigest(),
            "size": stat.st_size,
            "binary": binary,
        }
    except OSError:
        return {"exists": False}


def _project_git_baseline_snapshot_path(
    session_dir: Path,
    root: Path,
    rel_path: str,
) -> Path:
    root_key = hashlib.sha256(str(root).encode("utf-8")).hexdigest()[:24]
    clean_parts = [
        part
        for part in rel_path.replace("\\", "/").split("/")
        if part and part not in {".", ".."}
    ]
    return session_dir.joinpath("coding_git_baselines", root_key, *clean_parts)


def _session_git_baseline(
    session_id: str | None,
    root: Path,
    status_by_path: dict[str, str],
) -> dict[str, Any] | None:
    """The repo state recorded the first time this session inspects the repo.

    HEAD scopes committed-in-session work. Dirty-file snapshots keep pre-existing
    uncommitted work from masquerading as session work, while still letting later
    edits to those files show up against the session baseline.
    """
    session_id = str(session_id or "").strip()
    if not session_id:
        return None
    session_dir = SESSIONS_ROOT / session_id
    if not session_dir.is_dir():
        return None
    refs_path = session_dir / _PROJECT_GIT_SESSION_REFS_FILE
    key = str(root)
    refs: dict[str, Any] = {}
    try:
        loaded = json.loads(refs_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            refs = loaded
    except Exception:
        refs = {}
    ref = refs.get(key)
    if isinstance(ref, str) and ref:
        return {"version": 1, "head": ref, "dirty": {}}
    if isinstance(ref, dict) and isinstance(ref.get("head"), str) and ref.get("head"):
        return ref
    try:
        head = _run_project_git(root, "rev-parse", "HEAD").strip()
    except Exception:
        return None
    if not head:
        return None
    dirty: dict[str, Any] = {}
    for rel_path, status in status_by_path.items():
        absolute = root / rel_path
        fingerprint = _project_git_file_fingerprint(absolute)
        snapshot_rel: str | None = None
        if fingerprint.get("exists"):
            snapshot_path = _project_git_baseline_snapshot_path(
                session_dir, root, rel_path
            )
            try:
                snapshot_path.parent.mkdir(parents=True, exist_ok=True)
                snapshot_path.write_bytes(absolute.read_bytes())
                snapshot_rel = str(snapshot_path.relative_to(session_dir))
            except OSError:
                logger.debug(
                    "[projects] could not snapshot git baseline file %s",
                    absolute,
                    exc_info=True,
                )
        dirty[rel_path] = {
            "status": status,
            "fingerprint": fingerprint,
            "snapshot": snapshot_rel,
        }
    ref = {"version": 2, "head": head, "dirty": dirty}
    refs[key] = ref
    try:
        refs_path.write_text(json.dumps(refs), encoding="utf-8")
    except OSError:
        logger.debug("[projects] could not persist session git baseline", exc_info=True)
    return ref


def _session_git_start_ref(session_id: str | None, root: Path) -> str | None:
    baseline = _session_git_baseline(session_id, root, {})
    head = baseline.get("head") if isinstance(baseline, dict) else None
    return head if isinstance(head, str) and head else None


def _project_git_baseline_entry_changed(root: Path, rel_path: str, entry: Any) -> bool:
    if not isinstance(entry, dict):
        return True
    baseline = entry.get("fingerprint")
    if not isinstance(baseline, dict):
        return True
    return _project_git_file_fingerprint(root / rel_path) != baseline


def _project_git_baseline_snapshot(
    session_id: str | None,
    entry: Any,
) -> Path | None:
    session_id = str(session_id or "").strip()
    if not session_id or not isinstance(entry, dict):
        return None
    snapshot = entry.get("snapshot")
    if not isinstance(snapshot, str) or not snapshot:
        return None
    session_dir = SESSIONS_ROOT / session_id
    candidate = (session_dir / snapshot).resolve(strict=False)
    try:
        candidate.relative_to(session_dir.resolve(strict=False))
    except ValueError:
        return None
    return candidate if candidate.is_file() else None


def _run_project_git_diff(root: Path, *args: str) -> str:
    completed = subprocess.run(
        ["git", "-C", str(root), *args],
        check=False,
        capture_output=True,
        text=False,
        timeout=5,
    )
    if completed.returncode not in (0, 1):
        raise subprocess.CalledProcessError(
            completed.returncode,
            completed.args,
            output=completed.stdout,
            stderr=completed.stderr,
        )
    return completed.stdout.decode("utf-8", errors="surrogateescape")


def _rewrite_project_git_no_index_headers(
    diff: str,
    rel_path: str,
    current_exists: bool,
) -> str:
    rewritten: list[str] = []
    for line in diff.splitlines():
        if line.startswith("diff --git "):
            rewritten.append(f"diff --git a/{rel_path} b/{rel_path}")
        elif line.startswith("--- "):
            rewritten.append(f"--- a/{rel_path}")
        elif line.startswith("+++ "):
            rewritten.append(f"+++ {'b/' + rel_path if current_exists else '/dev/null'}")
        else:
            rewritten.append(line)
    return "\n".join(rewritten) + ("\n" if diff.endswith("\n") else "")


def _project_git_baseline_numstat(
    root: Path,
    rel_path: str,
    snapshot: Path | None,
) -> tuple[int, int, bool]:
    current = root / rel_path
    if snapshot is None:
        if current.exists():
            additions, binary = _project_git_untracked_line_count(current)
            return additions, 0, binary
        return 0, 0, False
    right = str(current) if current.exists() else "/dev/null"
    output = _run_project_git_diff(
        root,
        "diff",
        "--no-index",
        "--numstat",
        "--",
        str(snapshot),
        right,
    )
    parsed = _parse_project_git_numstat(output)
    return next(iter(parsed.values()), (0, 0, False))


def _project_git_baseline_diff(
    root: Path,
    rel_path: str,
    snapshot: Path | None,
) -> tuple[str, bool]:
    current = root / rel_path
    if snapshot is None:
        if current.exists():
            return _project_git_untracked_diff(root, rel_path)
        return "", False
    right = str(current) if current.exists() else "/dev/null"
    diff = _run_project_git_diff(
        root,
        "diff",
        "--no-index",
        "--",
        str(snapshot),
        right,
    )
    return _truncate_project_git_diff(
        _rewrite_project_git_no_index_headers(diff, rel_path, current.exists())
    )


def _parse_project_git_name_status(output: str) -> dict[str, str]:
    statuses: dict[str, str] = {}
    for line in output.splitlines():
        parts = line.split("\t")
        if len(parts) < 2:
            continue
        raw_status = parts[0].strip()
        path = parts[-1]
        if not raw_status or not path:
            continue
        statuses[path] = raw_status[0]
    return statuses


def _project_git_changes_payload(
    repo_path: str,
    file_path: str | None = None,
    session_id: str | None = None,
) -> ProjectGitChangesResult:
    root = _project_git_root(Path(repo_path).expanduser().resolve(strict=False))
    status_by_path = _parse_project_git_status_z(
        _run_project_git(root, "status", "--porcelain=v1", "-z"),
    )
    # Session scoping: diff against the session's first-seen HEAD, then filter
    # any dirty files that were already present and unchanged at session start.
    baseline = _session_git_baseline(session_id, root, status_by_path) or {}
    base_ref = str(baseline.get("head") or "HEAD")
    baseline_dirty = (
        baseline.get("dirty") if isinstance(baseline.get("dirty"), dict) else {}
    )
    baseline_changed = {
        path
        for path, entry in baseline_dirty.items()
        if isinstance(path, str)
        and _project_git_baseline_entry_changed(root, path, entry)
    }
    try:
        counts_by_path = _parse_project_git_numstat(
            _run_project_git(root, "diff", "--numstat", base_ref, "--"),
        )
        committed_by_path = _parse_project_git_name_status(
            _run_project_git(root, "diff", "--name-status", base_ref, "--"),
        )
    except Exception:
        base_ref = "HEAD"
        counts_by_path = _parse_project_git_numstat(
            _run_project_git(root, "diff", "--numstat", base_ref, "--"),
        )
        committed_by_path = _parse_project_git_name_status(
            _run_project_git(root, "diff", "--name-status", base_ref, "--"),
        )
    merged_status: dict[str, str] = {}
    for path, status in committed_by_path.items():
        if path in baseline_dirty and path not in baseline_changed:
            continue
        merged_status[path] = status
    for path, status in status_by_path.items():
        if path in baseline_dirty and path not in baseline_changed:
            continue
        if status == "?" or path not in merged_status:
            merged_status[path] = status
    for path in baseline_changed:
        if path in merged_status:
            continue
        if (root / path).exists():
            merged_status[path] = (
                status_by_path.get(path)
                or committed_by_path.get(path)
                or str(baseline_dirty.get(path, {}).get("status") or "M")
            )
        else:
            merged_status[path] = "D"
    changes: list[ProjectGitChange] = []
    for path, status in merged_status.items():
        absolute_path = root / path
        if path in baseline_changed:
            additions, deletions, binary = _project_git_baseline_numstat(
                root,
                path,
                _project_git_baseline_snapshot(session_id, baseline_dirty.get(path)),
            )
        else:
            additions, deletions, binary = counts_by_path.get(path, (0, 0, False))
        if status == "?" and path not in counts_by_path and path not in baseline_changed:
            additions, binary = _project_git_untracked_line_count(absolute_path)
        changes.append(
            ProjectGitChange(
                path=path,
                absolute_path=str(absolute_path.resolve(strict=False)),
                status=status,
                additions=additions,
                deletions=deletions,
                binary=binary,
            )
        )
    changes.sort(key=lambda item: item.path.lower())

    selected_path = _project_git_relative_path(root, file_path)
    diff: str | None = None
    diff_truncated = False
    if selected_path:
        if selected_path in baseline_dirty:
            if selected_path in baseline_changed:
                diff, diff_truncated = _project_git_baseline_diff(
                    root,
                    selected_path,
                    _project_git_baseline_snapshot(
                        session_id, baseline_dirty.get(selected_path)
                    ),
                )
            else:
                diff = ""
                diff_truncated = False
        elif status_by_path.get(selected_path) == "?":
            diff, diff_truncated = _project_git_untracked_diff(root, selected_path)
        else:
            diff_raw = _run_project_git(
                root, "diff", "--no-ext-diff", base_ref, "--", selected_path
            )
            diff, diff_truncated = _truncate_project_git_diff(diff_raw)
    return ProjectGitChangesResult(
        repo_path=str(root),
        branch=_project_git_branch(root),
        base_ref=base_ref,
        changes=changes,
        selected_path=selected_path,
        diff=diff,
        diff_truncated=diff_truncated,
        updated_at=int(time.time() * 1000),
    )


async def project_git_changes_impl(
    body: ProjectGitChangesArgs,
    app_handle: "AppHandle",
) -> ProjectGitChangesResult:
    install_frontend_log_handler(app_handle)
    try:
        return _project_git_changes_payload(
            body.repo_path,
            body.file_path,
            session_id=body.session_id,
        )
    except Exception as exc:
        logger.warning("[projects] failed to inspect git changes for %s: %s", body.repo_path, exc)
        return ProjectGitChangesResult(
            repo_path=body.repo_path,
            branch="",
            changes=[],
            selected_path=body.file_path,
            diff=None,
            error=str(exc),
            updated_at=int(time.time() * 1000),
        )
