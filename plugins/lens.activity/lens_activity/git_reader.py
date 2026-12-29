"""Read-only git reader for merges, unmerged branches, files, diffs, moved lines and word spans.

Uses fixed read-only git arguments, bounded subprocess output, and a repo-stamped
cache so a repository with 1,000+ branches serves its first page well under one
second. Never writes, fetches, locks, or invokes shell commands.
"""
from __future__ import annotations

import hashlib
import os
import re
import subprocess
import tempfile
import time
from collections import OrderedDict
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from threading import Lock, Timer
from typing import Any

from lens.domains.projects.repo_branches import (
    GIT_TIMEOUT_S,
    _GIT_OPTIONS,
    _Git,
    _GitFailed,
    RepoBranchesError,
    git_environment,
)

DEFAULT_PAGE_LIMIT = 30
MAX_PAGE_LIMIT = 100
MAX_CHILD_MERGES = 60
MAX_FILES = 200
MAX_DIFF_BYTES = 256 * 1024
MAX_HUNK_LINES = 600
MAX_LINE_CHARS = 400
MAX_CACHE_ENTRIES = 64

_OID_RE = re.compile(r"^[0-9a-f]{7,64}$")
_ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")
_HUNK_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
_SHORTSTAT_FILES_RE = re.compile(r"(\d+)\s+files?\s+changed")
_SHORTSTAT_INS_RE = re.compile(r"(\d+)\s+insertions?\(\+\)")
_SHORTSTAT_DEL_RE = re.compile(r"(\d+)\s+deletions?\(-\)")
_TEST_FILE_RE = re.compile(
    r"(?:^|/)(?:__tests__|tests?)(?:/|$)|(?:^|/)test_[^/]+$|(?:\.test\.|\.spec\.|_test\.|_spec\.)",
    re.IGNORECASE,
)
_MOVED_COLOR_ARGS = (
    "-c", "color.diff.oldMoved=blue",
    "-c", "color.diff.newMoved=cyan",
    "-c", "color.diff.oldMovedAlternative=blue",
    "-c", "color.diff.newMovedAlternative=cyan",
)
_OLD_MOVED_ANSI = ("\x1b[34m", "\x1b[0;34m", "\x1b[1;34m")
_NEW_MOVED_ANSI = ("\x1b[36m", "\x1b[0;36m", "\x1b[1;36m")
_RECORD_SEP = "\x1e"


@dataclass(frozen=True)
class RepoInfo:
    id: str
    label: str
    real: str
    git_dir: str
    common_dir: str
    default_branch: str


def validate_oid(value: str) -> str:
    clean = value.strip().lower()
    if not _OID_RE.fullmatch(clean):
        raise ValueError("commit identifier is not valid")
    return clean


def validate_branch(value: str) -> str:
    clean = value.strip()
    if not clean or clean.startswith("-") or ".." in clean or "\x00" in clean or not clean.isprintable():
        raise ValueError("branch name is not valid")
    return clean


def validate_rel_path(value: str) -> str:
    clean = value.strip()
    if not clean or clean.startswith("-") or clean.startswith("/") or "\x00" in clean:
        raise ValueError("file path is not valid")
    parts = clean.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError("file path is not valid")
    return clean


def is_test_path(path: str) -> bool:
    return bool(_TEST_FILE_RE.search(path))


def _stat_sig(path: str) -> tuple[int, int, int] | None:
    try:
        st = os.stat(path)
        return (st.st_ino, st.st_size, st.st_mtime_ns)
    except OSError:
        return None


def repo_stamp(git_dir: str, common_dir: str) -> tuple[Any, ...]:
    """Cheap stat signature of git's small ref files for cache freshness."""
    heads = os.path.join(common_dir, "refs", "heads")
    head_sigs: list[tuple[str, tuple[int, int, int] | None]] = [
        ("HEAD", _stat_sig(os.path.join(git_dir, "HEAD"))),
        ("packed-refs", _stat_sig(os.path.join(common_dir, "packed-refs"))),
        ("heads", _stat_sig(heads)),
    ]
    try:
        with os.scandir(heads) as entries:
            for entry in sorted(entries, key=lambda item: item.name):
                if entry.is_dir(follow_symlinks=False):
                    head_sigs.append((entry.name, _stat_sig(entry.path)))
    except OSError:
        pass
    return tuple(head_sigs)


def _stream_git(
    git: _Git,
    cwd: str,
    args: tuple[str, ...],
    *,
    limit: int = MAX_DIFF_BYTES,
    timeout: float = GIT_TIMEOUT_S,
) -> tuple[bytes, bool]:
    """Run read-only git with fixed args and cap stdout bytes without OOM."""
    remaining = min(timeout, git.deadline - time.monotonic())
    if remaining <= 0:
        raise RepoBranchesError("git timed out")
    with subprocess.Popen(
        [git.exe, *_GIT_OPTIONS, *args],
        cwd=cwd,
        env=git_environment(cwd),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        shell=False,
    ) as proc:
        timer = Timer(remaining, proc.kill)
        timer.start()
        try:
            assert proc.stdout is not None
            data = proc.stdout.read(limit + 1)
            if len(data) > limit:
                proc.kill()
                proc.wait()
                return data[:limit], True
            code = proc.wait()
            if code != 0:
                stderr = proc.stderr.read(4096) if proc.stderr else b""
                raise _GitFailed(code, stderr)
            return data, False
        finally:
            timer.cancel()


def inspect_repo(git: _Git, repo_id: str, label: str, real: str) -> RepoInfo:
    """Validate repository top-level, git dirs, and default branch in two fast calls."""
    _, raw = git.run(
        real,
        "--no-replace-objects",
        "rev-parse",
        "--show-toplevel",
        "--absolute-git-dir",
        "--git-common-dir",
    )
    lines = [line.strip() for line in raw.decode("utf-8", "replace").splitlines() if line.strip()]
    if len(lines) < 3:
        raise ValueError("Linked repository unavailable")
    top = os.path.realpath(lines[0])
    if top != os.path.realpath(real):
        raise ValueError("Linked repository unavailable")
    git_dir = os.path.realpath(lines[1])
    common_dir = os.path.realpath(lines[2] if os.path.isabs(lines[2]) else os.path.join(top, lines[2]))

    default_branch = _detect_default_branch(git, top)
    return RepoInfo(
        id=repo_id,
        label=label or os.path.basename(top),
        real=top,
        git_dir=git_dir,
        common_dir=common_dir,
        default_branch=default_branch,
    )


def _detect_default_branch(git: _Git, root: str) -> str:
    code, raw = git.run(root, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD", ok=(0, 1))
    if code == 0:
        text = raw.decode("utf-8", "replace").strip()
        if text.startswith("origin/"):
            candidate = text[len("origin/"):]
            ok_code, _ = git.run(root, "show-ref", "--verify", "--quiet", f"refs/heads/{candidate}", ok=(0, 1))
            if ok_code == 0:
                return candidate
    for candidate in ("main", "master"):
        ok_code, _ = git.run(root, "show-ref", "--verify", "--quiet", f"refs/heads/{candidate}", ok=(0, 1))
        if ok_code == 0:
            return candidate
    code, raw = git.run(root, "symbolic-ref", "--quiet", "--short", "HEAD", ok=(0, 1))
    if code == 0:
        current = raw.decode("utf-8", "replace").strip()
        if current:
            return current
    return "HEAD"


def _parse_shortstat(text: str) -> tuple[int, int, int]:
    files = int(m.group(1)) if (m := _SHORTSTAT_FILES_RE.search(text)) else 0
    ins = int(m.group(1)) if (m := _SHORTSTAT_INS_RE.search(text)) else 0
    dels = int(m.group(1)) if (m := _SHORTSTAT_DEL_RE.search(text)) else 0
    return files, ins, dels


def _clean_text(text: str, limit: int = 400) -> str:
    cleaned = "".join(ch if ch.isprintable() or ch == "\n" else " " for ch in text).strip()
    return cleaned[:limit]


def resolve_line_target(
    git: _Git,
    info: RepoInfo,
    *,
    line_ref: str | None = None,
    line_oid: str | None = None,
    strict: bool = False,
) -> tuple[str, str | None, str]:
    """Resolve the commit/ref a project follows. Returns (git_rev, branch_name_or_none, resolved_oid).

    When ``strict=True`` and an explicit ``line_ref`` or ``line_oid`` is configured, a missing
    target fails closed (returns empty rev and OID) instead of falling back to the default branch.
    """
    if line_oid:
        clean_oid = validate_oid(line_oid)
        code, raw = git.run(info.real, "rev-parse", "--verify", "--quiet", f"{clean_oid}^{{commit}}", ok=(0, 1, 128))
        if code == 0 and raw.strip():
            return clean_oid, None, raw.decode("ascii").strip()
        if strict:
            return "", None, ""
    if line_ref:
        clean_ref = validate_branch(line_ref)
        for prefix in ("refs/heads/", "refs/remotes/"):
            code, raw = git.run(info.real, "rev-parse", "--verify", "--quiet", f"{prefix}{clean_ref}^{{commit}}", ok=(0, 1, 128))
            if code == 0 and raw.strip():
                return f"{prefix}{clean_ref}", clean_ref, raw.decode("ascii").strip()
        if strict:
            return "", clean_ref, ""
    default_rev = f"refs/heads/{info.default_branch}" if info.default_branch != "HEAD" else "HEAD"
    code, raw = git.run(info.real, "rev-parse", "--verify", "--quiet", f"{default_rev}^{{commit}}", ok=(0, 1, 128))
    resolved = raw.decode("ascii").strip() if code == 0 and raw.strip() else ""
    return default_rev, (info.default_branch if info.default_branch != "HEAD" else None), resolved


def resolve_former_lines(
    git: _Git,
    info: RepoInfo,
    former_refs: Iterable[str] = (),
) -> tuple[str, ...]:
    """Resolve optional per-repo former main line refs/tags/commits to unique 40-char commit OIDs.

    Missing or unresolvable refs are ignored so configuring a tag on one machine never breaks another.
    """
    resolved: list[str] = []
    seen: set[str] = set()
    for raw in former_refs:
        cand = str(raw or "").strip()
        if not cand or cand.startswith("-") or any(ch.isspace() for ch in cand):
            continue
        oid = ""
        if _OID_RE.fullmatch(cand):
            code, out = git.run(info.real, "rev-parse", "--verify", "--quiet", f"{cand}^{{commit}}", ok=(0, 1, 128))
            if code == 0 and out.strip():
                oid = out.decode("ascii", "replace").strip()
        else:
            try:
                clean_ref = validate_branch(cand)
            except ValueError:
                continue
            candidates = (
                (clean_ref,)
                if clean_ref.startswith("refs/")
                else (f"refs/tags/{clean_ref}", f"refs/heads/{clean_ref}", f"refs/remotes/{clean_ref}", clean_ref)
            )
            for ref_expr in candidates:
                code, out = git.run(
                    info.real, "rev-parse", "--verify", "--quiet", f"{ref_expr}^{{commit}}", ok=(0, 1, 128)
                )
                if code == 0 and out.strip():
                    oid = out.decode("ascii", "replace").strip()
                    break
        if _OID_RE.fullmatch(oid) and oid not in seen:
            seen.add(oid)
            resolved.append(oid)
    return tuple(resolved)


def _count_merges(git: _Git, info: RepoInfo, *, line_rev: str) -> int:
    """Count total first-parent merges on ``line_rev`` in one fast git call."""
    code, raw = git.run(
        info.real,
        "--no-replace-objects",
        "rev-list",
        "--first-parent",
        "--merges",
        "--count",
        line_rev,
        "--",
        ok=(0, 128),
    )
    if code == 0 and raw.strip().isdigit():
        return int(raw.strip())
    return 0


def _parse_merge_records(info: RepoInfo, raw: bytes) -> list[dict[str, Any]]:
    records = raw.decode("utf-8", "replace").split(_RECORD_SEP)
    merges: list[dict[str, Any]] = []
    for chunk in records:
        if not chunk:
            continue
        fields = chunk.split("\x00", 6)
        if len(fields) < 6:
            continue
        oid = fields[0].strip()
        if not _OID_RE.fullmatch(oid):
            continue
        parents = [p for p in fields[1].strip().split() if _OID_RE.fullmatch(p)]
        if len(parents) < 2:
            continue
        authored_at = int(fields[2]) * 1000 if fields[2].strip().isdigit() else 0
        committed_at = int(fields[3]) * 1000 if fields[3].strip().isdigit() else authored_at
        subject = _clean_text(fields[4], 300)
        body = _clean_text(fields[5], 2000)
        stat_tail = fields[6] if len(fields) > 6 else ""
        files, adds, dels = _parse_shortstat(stat_tail)
        merges.append({
            "kind": "merge",
            "changeKey": f"{info.id}:merge:{oid}",
            "repoId": info.id,
            "repoLabel": info.label,
            "oid": oid,
            "shortOid": oid[:9],
            "baseOid": parents[0],
            "headOid": oid,
            "branchTipOid": parents[1],
            "branch": None,
            "merged": True,
            "subject": subject,
            "body": body,
            "startedAt": authored_at,
            "endedAt": committed_at,
            "filesCount": files,
            "additions": adds,
            "deletions": dels,
        })
    return merges


def _batch_merge_commits(
    git: _Git,
    info: RepoInfo,
    merges: list[dict[str, Any]],
    *,
    max_count: int = 32,
) -> dict[str, list[str]]:
    """Resolve branch commits for a page of merges in one rev-list --parents call when possible."""
    if not merges:
        return {}
    newest = merges[0]["oid"]
    oldest_base = merges[-1].get("baseOid")
    parents_by_oid: dict[str, list[str]] = {}
    if newest and oldest_base:
        code, raw = git.run(
            info.real,
            "--no-replace-objects",
            "rev-list",
            "--parents",
            "--max-count=1500",
            f"{oldest_base}..{newest}",
            ok=(0, 128),
        )
        if code == 0 and raw:
            for line in raw.decode("ascii", "replace").splitlines():
                parts = line.split()
                if parts and _OID_RE.fullmatch(parts[0]):
                    parents_by_oid[parts[0]] = [p for p in parts[1:] if _OID_RE.fullmatch(p)]

    resolved: dict[str, list[str]] = {}
    for merge in merges:
        base_oid = merge.get("baseOid")
        tip_oid = merge.get("branchTipOid")
        if not base_oid or not tip_oid:
            resolved[merge["oid"]] = []
            continue
        if tip_oid not in parents_by_oid:
            resolved[merge["oid"]] = _read_branch_commits(git, info, base_oid, tip_oid, max_count=max_count)
            continue
        # Walk parents from tip_oid excluding anything reachable from base_oid.
        # Compute ancestors of base_oid within parents_by_oid first.
        base_anc: set[str] = {base_oid}
        b_stack = [base_oid]
        while b_stack:
            cur = b_stack.pop()
            for p in parents_by_oid.get(cur, ()):
                if p not in base_anc:
                    base_anc.add(p)
                    b_stack.append(p)
        out: list[str] = []
        seen: set[str] = set()
        queue: list[str] = [tip_oid]
        incomplete = False
        while queue and len(out) < max_count:
            cur = queue.pop(0)
            if cur in seen or cur in base_anc:
                continue
            if cur not in parents_by_oid:
                incomplete = True
                break
            seen.add(cur)
            out.append(cur)
            for p in parents_by_oid[cur]:
                if p not in seen and p not in base_anc:
                    queue.append(p)
        if incomplete:
            resolved[merge["oid"]] = _read_branch_commits(git, info, base_oid, tip_oid, max_count=max_count)
        else:
            resolved[merge["oid"]] = out
    return resolved


_MAX_MERGE_TIE_FETCH = 2048


def _read_merges(
    git: _Git,
    info: RepoInfo,
    *,
    line_rev: str,
    limit: int,
    before_ts: int | None = None,
    commits_cache: dict[tuple[str, str], list[str]] | None = None,
) -> tuple[list[dict[str, Any]], bool]:
    """Read one page of first-parent merges on the project's line with complete timestamp tie groups."""
    fetch_limit = max(1, int(limit))
    before_ms = before_ts * 1000 if before_ts is not None else None
    merges: list[dict[str, Any]] = []
    has_more = False
    page: list[dict[str, Any]] = []

    while True:
        args: list[str] = [
            "--no-replace-objects",
            "log",
            "--first-parent",
            "--merges",
            "-m",
            "--shortstat",
            "--no-color",
            "--no-renames",
            f"--max-count={fetch_limit + 1}",
            "--format=" + _RECORD_SEP + "%H%x00%P%x00%at%x00%ct%x00%s%x00%b%x00",
        ]
        if before_ts is not None:
            args.append(f"--before={before_ts}")
        args.extend((line_rev, "--"))
        code, raw = git.run(info.real, *args, ok=(0, 128))
        if code != 0 or not raw:
            return [], False

        merges = _parse_merge_records(info, raw)
        has_more = len(merges) > fetch_limit
        page = merges[:fetch_limit]
        if not has_more or not page or fetch_limit >= _MAX_MERGE_TIE_FETCH:
            break

        next_ts = int(merges[fetch_limit].get("endedAt") or merges[fetch_limit].get("startedAt") or 0)
        tail_ts = int(page[-1].get("endedAt") or page[-1].get("startedAt") or 0)
        tail_tie_split = next_ts >= tail_ts
        cursor_tie_split = before_ms is not None and next_ts >= before_ms
        strictly_older_short = (
            before_ms is not None
            and sum(1 for item in page if int(item.get("endedAt") or item.get("startedAt") or 0) < before_ms) < limit
        )
        if not (tail_tie_split or cursor_tie_split or strictly_older_short):
            break
        fetch_limit = min(_MAX_MERGE_TIE_FETCH, max(fetch_limit * 2, fetch_limit + 32))

    uncached: list[dict[str, Any]] = []
    for merge in page:
        cached = commits_cache.get((info.real, merge["oid"])) if commits_cache is not None else None
        if cached is not None:
            merge["commitOids"] = list(cached)
        else:
            uncached.append(merge)
    if uncached:
        batched = _batch_merge_commits(git, info, uncached)
        for merge in uncached:
            oids = batched.get(merge["oid"], [])
            merge["commitOids"] = oids
            if commits_cache is not None:
                commits_cache[(info.real, merge["oid"])] = list(oids)
    return page, has_more


def _read_one_merge(git: _Git, info: RepoInfo, oid: str) -> dict[str, Any] | None:
    code, raw = git.run(
        info.real,
        "--no-replace-objects",
        "log",
        "-1",
        "--merges",
        "-m",
        "--first-parent",
        "--shortstat",
        "--no-color",
        "--no-renames",
        "--format=" + _RECORD_SEP + "%H%x00%P%x00%at%x00%ct%x00%s%x00%b%x00",
        oid,
        "--",
        ok=(0, 128),
    )
    if code != 0 or not raw:
        return None
    parsed = _parse_merge_records(info, raw)
    return parsed[0] if parsed else None


def _read_branch_commits(git: _Git, info: RepoInfo, base_oid: str | None, tip_oid: str | None, max_count: int = 32) -> list[str]:
    if not base_oid or not tip_oid:
        return []
    code, raw = git.run(
        info.real,
        "--no-replace-objects",
        "rev-list",
        f"--max-count={max_count}",
        f"{base_oid}..{tip_oid}",
        ok=(0, 128),
    )
    if code != 0 or not raw:
        return []
    return [line.strip() for line in raw.decode("ascii", "replace").splitlines() if _OID_RE.fullmatch(line.strip())]


def _read_branch_commits_summary(
    git: _Git,
    info: RepoInfo,
    base_oid: str | None,
    tip_oid: str | None,
    *,
    fallback_ms: int = 0,
    max_count: int = 128,
) -> tuple[list[str], list[str], int, int]:
    """Read (commit_oids, own_commit_oids, began_ms, commit_count) in one git call when <= max_count."""
    if not base_oid or not tip_oid:
        single = [tip_oid] if tip_oid and _OID_RE.fullmatch(tip_oid) else []
        return single, single, fallback_ms, len(single)
    code, raw = git.run(
        info.real,
        "--no-replace-objects",
        "rev-list",
        f"--max-count={max_count + 1}",
        "--format=%H%x00%P%x00%at",
        f"{base_oid}..{tip_oid}",
        ok=(0, 128),
    )
    if code != 0 or not raw:
        single = [tip_oid] if _OID_RE.fullmatch(tip_oid) else []
        return single, [], fallback_ms, 0
    oids: list[str] = []
    parents_map: dict[str, list[str]] = {}
    first_ms: int | None = None
    for line in raw.decode("ascii", "replace").splitlines():
        if "\x00" not in line:
            continue
        parts = line.split("\x00", 2)
        if len(parts) < 3:
            continue
        oid_s = parts[0].strip()
        if not _OID_RE.fullmatch(oid_s):
            continue
        oids.append(oid_s)
        parents_map[oid_s] = [p for p in parts[1].strip().split() if _OID_RE.fullmatch(p)]
        if parts[2].strip().isdigit():
            ts_ms = int(parts[2].strip()) * 1000
            if first_ms is None or ts_ms < first_ms:
                first_ms = ts_ms

    truncated = len(oids) > max_count
    trimmed_oids = oids[:max_count]
    if first_ms is not None and fallback_ms > 0:
        began = min(first_ms, fallback_ms)
    else:
        began = first_ms if first_ms is not None else fallback_ms

    if truncated:
        cnt_code, cnt_raw = git.run(info.real, "rev-list", "--count", f"{base_oid}..{tip_oid}", ok=(0, 128))
        commit_count = int(cnt_raw.strip()) if cnt_code == 0 and cnt_raw.strip().isdigit() else len(trimmed_oids)
        own_oids = _read_own_commits(git, info, base_oid, tip_oid)
    else:
        commit_count = len(trimmed_oids)
        oid_set = set(trimmed_oids)
        own_oids = []
        seen_fp: set[str] = set()
        cur: str | None = tip_oid
        while cur and cur in oid_set and cur not in seen_fp:
            seen_fp.add(cur)
            ps = parents_map.get(cur, [])
            if len(ps) < 2:
                own_oids.append(cur)
            cur = ps[0] if ps else None
    return trimmed_oids, own_oids, began, commit_count


def _read_branch_commits_with_began_at(
    git: _Git,
    info: RepoInfo,
    base_oid: str | None,
    tip_oid: str | None,
    *,
    fallback_ms: int = 0,
    max_count: int = 128,
) -> tuple[list[str], int]:
    if not base_oid or not tip_oid:
        return ([tip_oid] if tip_oid and _OID_RE.fullmatch(tip_oid) else []), fallback_ms
    code, raw = git.run(
        info.real,
        "--no-replace-objects",
        "rev-list",
        f"--max-count={max_count}",
        "--format=%H%x00%at",
        f"{base_oid}..{tip_oid}",
        ok=(0, 128),
    )
    if code != 0 or not raw:
        return ([tip_oid] if _OID_RE.fullmatch(tip_oid) else []), fallback_ms
    oids: list[str] = []
    first_ms: int | None = None
    for line in raw.decode("ascii", "replace").splitlines():
        if "\x00" not in line:
            continue
        oid_s, at_s = line.split("\x00", 1)
        oid_s = oid_s.strip()
        if _OID_RE.fullmatch(oid_s):
            oids.append(oid_s)
        if at_s.strip().isdigit():
            ts_ms = int(at_s.strip()) * 1000
            if first_ms is None or ts_ms < first_ms:
                first_ms = ts_ms
    if first_ms is not None and fallback_ms > 0:
        began = min(first_ms, fallback_ms)
    else:
        began = first_ms if first_ms is not None else fallback_ms
    return oids, began


def _read_unmerged_branches(
    git: _Git,
    info: RepoInfo,
    *,
    line_rev: str | None,
    line_branch: str | None,
    former_line_oids: Iterable[str] = (),
) -> list[dict[str, Any]]:
    """Read all local branches not contained in ``line_rev`` (or any configured former main line)."""
    args: list[str] = ["--no-replace-objects", "for-each-ref"]
    if line_rev:
        args.append(f"--no-merged={line_rev}")
    args.extend((
        "--sort=-committerdate",
        "--format=%(refname:lstrip=2)%00%(objectname)%00%(committerdate:unix)%00%(subject)%00%(HEAD)",
        "refs/heads",
    ))
    code, raw = git.run(info.real, *args, ok=(0, 128))
    if code != 0:
        head_code, _ = git.run(info.real, "rev-parse", "--verify", "--quiet", "HEAD^{commit}", ok=(0, 1, 128))
        if head_code != 0:
            return []
        raise RuntimeError(f"git for-each-ref failed while reading unmerged branches in {info.label}")

    merged_in_former: set[str] = set()
    for f_oid in former_line_oids:
        if not _OID_RE.fullmatch(f_oid):
            continue
        f_code, f_raw = git.run(
            info.real,
            "--no-replace-objects",
            "for-each-ref",
            f"--merged={f_oid}",
            "--format=%(refname:lstrip=2)",
            "refs/heads",
            ok=(0, 128),
        )
        if f_code == 0 and f_raw:
            for line in f_raw.decode("utf-8", "replace").splitlines():
                name_f = line.strip()
                if name_f:
                    merged_in_former.add(name_f)

    branches: list[dict[str, Any]] = []
    for line in raw.decode("utf-8", "replace").split("\n"):
        if not line:
            continue
        parts = line.split("\x00", 4)
        if len(parts) != 5:
            continue
        name, oid, when_s, subject, head_flag = parts
        if not name or (line_branch and name == line_branch) or not _OID_RE.fullmatch(oid):
            continue
        if name in merged_in_former:
            continue
        when_ms = int(when_s) * 1000 if when_s.isdigit() else 0
        branches.append({
            "kind": "branch",
            "changeKey": f"{info.id}:branch:{name}",
            "repoId": info.id,
            "repoLabel": info.label,
            "oid": oid,
            "shortOid": oid[:9],
            "baseOid": None,
            "headOid": oid,
            "branchTipOid": oid,
            "branch": name,
            "isHead": head_flag == "*",
            "merged": False,
            "subject": _clean_text(subject, 300) or name,
            "body": "",
            "startedAt": when_ms,
            "endedAt": None,
            "filesCount": None,
            "additions": None,
            "deletions": None,
        })
    return branches


def read_child_merges(git: _Git, info: RepoInfo, base_oid: str, tip_oid: str) -> list[dict[str, Any]]:
    """Read smaller merges contained inside one larger merge or branch."""
    clean_base = validate_oid(base_oid)
    clean_tip = validate_oid(tip_oid)
    code, raw = git.run(
        info.real,
        "--no-replace-objects",
        "log",
        "--first-parent",
        "--merges",
        "-m",
        "--shortstat",
        "--no-color",
        "--no-renames",
        f"--max-count={MAX_CHILD_MERGES}",
        "--format=" + _RECORD_SEP + "%H%x00%P%x00%at%x00%ct%x00%s%x00",
        f"{clean_base}..{clean_tip}",
        "--",
        ok=(0, 128),
    )
    if code != 0 or not raw:
        return []
    out: list[dict[str, Any]] = []
    for chunk in raw.decode("utf-8", "replace").split(_RECORD_SEP):
        if not chunk:
            continue
        parts = chunk.split("\x00", 5)
        if len(parts) < 5:
            continue
        oid = parts[0].strip()
        if not _OID_RE.fullmatch(oid):
            continue
        parents = [p for p in parts[1].strip().split() if _OID_RE.fullmatch(p)]
        if len(parents) < 2:
            continue
        started = int(parts[2]) * 1000 if parts[2].strip().isdigit() else 0
        ended = int(parts[3]) * 1000 if parts[3].strip().isdigit() else started
        files, adds, dels = _parse_shortstat(parts[5] if len(parts) > 5 else "")
        out.append({
            "kind": "merge",
            "changeKey": f"{info.id}:merge:{oid}",
            "repoId": info.id,
            "oid": oid,
            "shortOid": oid[:9],
            "baseOid": parents[0],
            "headOid": oid,
            "subject": _clean_text(parts[4], 300),
            "startedAt": started,
            "endedAt": ended,
            "filesCount": files,
            "additions": adds,
            "deletions": dels,
        })
    return out


def _merge_base(git: _Git, info: RepoInfo, rev: str, tip_oid: str) -> str:
    code, raw = git.run(info.real, "merge-base", rev, tip_oid, ok=(0, 1, 128))
    text = raw.decode("ascii", "replace").strip() if code == 0 else ""
    return text if _OID_RE.fullmatch(text) else ""


def _joined_from(git: _Git, info: RepoInfo, rev: str, tip_oid: str) -> str:
    """Where a branch that ``rev`` already contains began: before the merge that brought it in."""
    code, raw = git.run(
        info.real, "--no-replace-objects", "rev-list", "--first-parent", "--ancestry-path", "--parents",
        "--reverse", f"{tip_oid}..{rev}", ok=(0, 128),
    )
    first = raw.decode("ascii", "replace").split("\n", 1)[0].split() if code == 0 else []
    if len(first) > 2 and first[1] != tip_oid:
        base = _merge_base(git, info, first[1], tip_oid)
        if base and base != tip_oid:
            return base
    code, raw = git.run(info.real, "rev-parse", "--verify", "--quiet", f"{tip_oid}^1", ok=(0, 1, 128))
    return raw.decode("ascii", "replace").strip() if code == 0 else ""


def resolve_branch_base(git: _Git, info: RepoInfo, tip_oid: str, *, line_rev: str, near: Iterable[str] = ()) -> str:
    """The commit a branch started from.

    The line a project follows can lie far behind what the branch was made
    from; everything in between would then pass for a part of the branch. So
    the checkout and the commits in ``near`` (what runs now) count as places
    it may have started from as well, and the nearest one wins.
    """
    bases = {base for rev in (line_rev, "HEAD") if (base := _merge_base(git, info, rev, tip_oid)) and base != tip_oid}
    for rev in near:
        base = _merge_base(git, info, rev, tip_oid)
        if base == tip_oid:
            base = _joined_from(git, info, rev, tip_oid)
        if base and base != tip_oid:
            bases.add(base)
    if len(bases) < 2:
        return next(iter(bases), "")
    distances: list[tuple[int, str]] = []
    for base in sorted(bases):
        code, raw = git.run(info.real, "rev-list", "--count", f"{base}..{tip_oid}", ok=(0, 128))
        if code == 0 and raw.strip().isdigit():
            distances.append((int(raw.strip()), base))
    return min(distances)[1] if distances else ""


def _read_own_commits(git: _Git, info: RepoInfo, base_oid: str | None, tip_oid: str | None) -> list[str]:
    """The commits made for a change itself, without those that came in with merges."""
    if not base_oid or not tip_oid:
        return []
    code, raw = git.run(
        info.real, "--no-replace-objects", "rev-list", "--first-parent", "--no-merges", "--max-count=128",
        f"{base_oid}..{tip_oid}", ok=(0, 128),
    )
    return [oid for line in raw.decode("ascii", "replace").splitlines() if code == 0 and _OID_RE.fullmatch(oid := line.strip())]


def _is_ancestor(git: _Git, real: str, commit_oid: str, target_rev: str) -> bool:
    """True when ``commit_oid`` is reachable from ``target_rev``."""
    if not commit_oid or not target_rev:
        return False
    code, _ = git.run(
        real,
        "--no-replace-objects",
        "merge-base",
        "--is-ancestor",
        commit_oid,
        target_rev,
        ok=(0, 1, 128),
    )
    return code == 0


def resolve_change_range(
    git: _Git,
    info: RepoInfo,
    *,
    oid: str | None = None,
    branch: str | None = None,
    line_rev: str | None = None,
    merge_line_missing: bool = False,
    near: Iterable[str] = (),
) -> dict[str, Any]:
    """Resolve the exact (base_oid, head_oid, metadata) for a merge commit or branch."""
    target_line = line_rev or (f"refs/heads/{info.default_branch}" if info.default_branch != "HEAD" else "HEAD")
    if branch is not None:
        clean_branch = validate_branch(branch)
        if oid is not None:
            clean_oid = validate_oid(oid)
            code, tip_raw = git.run(
                info.real, "rev-parse", "--verify", "--quiet", f"{clean_oid}^{{commit}}", ok=(0, 1, 128)
            )
            if code != 0 or not tip_raw.strip():
                raise ValueError("Commit unavailable")
            head_oid = tip_raw.decode("ascii").strip()
        else:
            code, tip_raw = git.run(
                info.real, "rev-parse", "--verify", "--quiet", f"refs/heads/{clean_branch}^{{commit}}", ok=(0, 1, 128)
            )
            if code != 0:
                raise ValueError(f"Branch {clean_branch} is not available")
            head_oid = tip_raw.decode("ascii").strip()
        is_merged = False if merge_line_missing else _is_ancestor(git, info.real, head_oid, target_line)
        base_oid = resolve_branch_base(git, info, head_oid, line_rev=target_line, near=near)
        if is_merged and (not base_oid or base_oid == head_oid):
            base_oid = _joined_from(git, info, target_line, head_oid)
        _, meta_raw = git.run(
            info.real, "--no-replace-objects", "log", "-1",
            "--format=%at%x00%ct%x00%s%x00%b", head_oid, "--",
        )
        m = meta_raw.decode("utf-8", "replace").split("\x00", 3)
        started_ms = int(m[0]) * 1000 if m and m[0].strip().isdigit() else 0
        commit_oids, own_oids, began_ms, commit_count = _read_branch_commits_summary(
            git, info, base_oid or None, head_oid, fallback_ms=started_ms
        )
        return {
            "kind": "branch",
            "changeKey": f"{info.id}:branch:{clean_branch}",
            "repoId": info.id,
            "repoLabel": info.label,
            "oid": head_oid,
            "shortOid": head_oid[:9],
            "baseOid": base_oid or None,
            "headOid": head_oid,
            "branchTipOid": head_oid,
            "branch": clean_branch,
            "merged": is_merged,
            "subject": _clean_text(m[2] if len(m) > 2 else clean_branch, 300),
            "body": _clean_text(m[3] if len(m) > 3 else "", 4000),
            "startedAt": started_ms,
            "beganAt": began_ms,
            "endedAt": None,
            "commitsCount": commit_count,
            "commitOids": commit_oids,
            "ownCommitOids": own_oids,
        }

    if oid is None:
        raise ValueError("oid or branch is required")
    clean_oid = validate_oid(oid)
    code, meta_raw = git.run(
        info.real,
        "--no-replace-objects",
        "log",
        "-1",
        "--format=%H%x00%P%x00%at%x00%ct%x00%s%x00%b",
        clean_oid,
        "--",
        ok=(0, 128),
    )
    if code != 0 or not meta_raw:
        raise ValueError("Commit unavailable")
    parts = meta_raw.decode("utf-8", "replace").split("\x00", 5)
    full_oid = parts[0].strip()
    parents = [p for p in (parts[1].strip().split() if len(parts) > 1 else []) if _OID_RE.fullmatch(p)]
    base_oid = parents[0] if parents else None
    branch_tip = parents[1] if len(parents) > 1 else full_oid
    is_merged = False if merge_line_missing else _is_ancestor(git, info.real, full_oid, target_line)
    started_ms = int(parts[2]) * 1000 if len(parts) > 2 and parts[2].strip().isdigit() else 0
    if len(parents) >= 2:
        commit_oids, own_oids, began_ms, commit_count = _read_branch_commits_summary(
            git, info, base_oid, branch_tip, fallback_ms=started_ms
        )
        # Merge commit itself is included in base..full_oid count.
        commit_count += 1
    else:
        commit_oids, own_oids, began_ms, commit_count = [full_oid], [full_oid], started_ms, 1
    return {
        "kind": "merge" if len(parents) >= 2 else "commit",
        "changeKey": f"{info.id}:merge:{full_oid}" if len(parents) >= 2 else f"{info.id}:commit:{full_oid}",
        "repoId": info.id,
        "repoLabel": info.label,
        "oid": full_oid,
        "shortOid": full_oid[:9],
        "baseOid": base_oid,
        "headOid": full_oid,
        "branchTipOid": branch_tip,
        "branch": None,
        "merged": is_merged,
        "subject": _clean_text(parts[4] if len(parts) > 4 else "", 300),
        "body": _clean_text(parts[5] if len(parts) > 5 else "", 4000),
        "startedAt": started_ms,
        "beganAt": began_ms,
        "endedAt": int(parts[3]) * 1000 if len(parts) > 3 and parts[3].strip().isdigit() else 0,
        "commitsCount": commit_count,
        "commitOids": commit_oids,
        "ownCommitOids": own_oids,
    }


def read_change_files_all(
    git: _Git,
    info: RepoInfo,
    *,
    base_oid: str | None,
    head_oid: str,
) -> tuple[list[dict[str, Any]], bool]:
    """Read and sort all changed files (within the bounded numstat buffer) with additions, deletions, and renames."""
    clean_head = validate_oid(head_oid)
    if base_oid:
        clean_base = validate_oid(base_oid)
        args = ("--no-replace-objects", "diff", "--numstat", "--find-renames", "-z", clean_base, clean_head, "--")
    else:
        args = ("--no-replace-objects", "diff-tree", "--root", "-r", "--numstat", "--find-renames", "-z", "--no-commit-id", clean_head, "--")
    raw, cut = _stream_git(git, info.real, args, limit=MAX_DIFF_BYTES)
    tokens = raw.split(b"\x00")
    files: list[dict[str, Any]] = []
    idx = 0
    total = len(tokens)
    while idx < total:
        token = tokens[idx]
        idx += 1
        if not token:
            continue
        parts = token.split(b"\t", 2)
        if len(parts) != 3:
            continue
        add_b, del_b, path_b = parts
        old_path: str | None = None
        if not path_b:
            # Rename entry in -z --numstat emits empty path followed by old\0new\0
            if idx + 1 >= total:
                break
            old_path = tokens[idx].decode("utf-8", "replace")
            path = tokens[idx + 1].decode("utf-8", "replace")
            idx += 2
        else:
            path = path_b.decode("utf-8", "replace")
        binary = add_b == b"-" or del_b == b"-"
        additions = None if binary else int(add_b)
        deletions = None if binary else int(del_b)
        files.append({
            "path": path,
            "name": path.rsplit("/", 1)[-1],
            "directory": path.rsplit("/", 1)[0] if "/" in path else "",
            "oldPath": old_path,
            "additions": additions,
            "deletions": deletions,
            "binary": binary,
            "isTest": is_test_path(path),
        })
    files.sort(key=lambda item: (item["isTest"], -((item["additions"] or 0) + (item["deletions"] or 0)), item["path"]))
    return files, cut


def read_change_files(
    git: _Git,
    info: RepoInfo,
    *,
    base_oid: str | None,
    head_oid: str,
) -> tuple[list[dict[str, Any]], bool]:
    """Read changed files (up to MAX_FILES) with additions, deletions, renames and test-file flag."""
    all_files, cut = read_change_files_all(git, info, base_oid=base_oid, head_oid=head_oid)
    truncated = cut or len(all_files) > MAX_FILES
    return all_files[:MAX_FILES], truncated


def _is_word_char(ch: str) -> bool:
    return ch.isalnum() or ch == "_"


def _changed_spans(old_text: str, new_text: str) -> tuple[list[int] | None, list[int] | None]:
    """Compute the changed substring [start, end] on paired removed/added lines, snapped to whole words."""
    min_len = min(len(old_text), len(new_text))
    prefix = 0
    while prefix < min_len and old_text[prefix] == new_text[prefix]:
        prefix += 1

    # Snap prefix backward out of the middle of an identifier/word in either line.
    while prefix > 0 and (
        (prefix < len(old_text) and _is_word_char(old_text[prefix - 1]) and _is_word_char(old_text[prefix]))
        or (prefix < len(new_text) and _is_word_char(new_text[prefix - 1]) and _is_word_char(new_text[prefix]))
    ):
        prefix -= 1

    suffix = 0
    while suffix < min_len - prefix and old_text[-1 - suffix] == new_text[-1 - suffix]:
        suffix += 1

    # Snap suffix forward out of the middle of an identifier/word in either line.
    while suffix > 0 and (
        (
            len(old_text) - suffix > prefix
            and _is_word_char(old_text[len(old_text) - suffix - 1])
            and _is_word_char(old_text[len(old_text) - suffix])
        )
        or (
            len(new_text) - suffix > prefix
            and _is_word_char(new_text[len(new_text) - suffix - 1])
            and _is_word_char(new_text[len(new_text) - suffix])
        )
    ):
        suffix -= 1

    same = len(old_text[:prefix].strip()) + suffix
    longest = max(len(old_text.strip()), len(new_text.strip()))
    if longest == 0 or same < longest * 0.45:
        return None, None
    old_end = len(old_text) - suffix
    new_end = len(new_text) - suffix
    old_span = [prefix, old_end] if old_end > prefix else None
    new_span = [prefix, new_end] if new_end > prefix else None
    return old_span, new_span


def parse_moved_and_intraline_diff(raw_patch: str) -> list[dict[str, Any]]:
    """Parse ANSI-colored git diff (--color-moved=blocks) into structured hunks.

    - Consecutive moved blocks of 3+ lines become quiet moved_from / moved_to entries.
    - Paired removed/added lines get changedSpan [start, end] marking only what changed.
    """
    raw_hunks: list[tuple[int, int, list[tuple[str, int | None, int | None, str, bool]]]] = []
    old_line = 0
    new_line = 0
    for raw_line in raw_patch.splitlines():
        plain = _ANSI_RE.sub("", raw_line)
        header = _HUNK_RE.match(plain)
        if header:
            old_line = int(header.group(1))
            new_line = int(header.group(3))
            raw_hunks.append((old_line, new_line, []))
            continue
        if not raw_hunks or plain.startswith("\\"):
            continue
        if not plain:
            continue
        marker = plain[0]
        if marker not in (" ", "+", "-"):
            continue
        prefix_ansi = raw_line[:16]
        moved = (
            any(code in prefix_ansi for code in _OLD_MOVED_ANSI)
            if marker == "-"
            else any(code in prefix_ansi for code in _NEW_MOVED_ANSI)
            if marker == "+"
            else False
        )
        text = plain[1:].replace("\t", "    ")[:MAX_LINE_CHARS]
        if marker == "-":
            raw_hunks[-1][2].append(("-", old_line, None, text, moved))
            old_line += 1
        elif marker == "+":
            raw_hunks[-1][2].append(("+", None, new_line, text, moved))
            new_line += 1
        else:
            raw_hunks[-1][2].append((" ", old_line, new_line, text, False))
            old_line += 1
            new_line += 1

    # Map moved destination lines by trimmed content for cross-references.
    new_moved_lines: dict[str, list[int]] = {}
    for _, _, lines in raw_hunks:
        for marker, _, n_line, text, moved in lines:
            if marker == "+" and moved and n_line is not None and text.strip():
                new_moved_lines.setdefault(text.strip(), []).append(n_line)

    structured_hunks: list[dict[str, Any]] = []
    emitted_lines = 0
    for h_old, h_new, lines in raw_hunks:
        if emitted_lines >= MAX_HUNK_LINES:
            break
        out_lines: list[dict[str, Any]] = []
        idx = 0
        while idx < len(lines):
            marker, _, _, _, moved = lines[idx]
            end = idx
            while end < len(lines) and lines[end][0] == marker and lines[end][4] == moved:
                end += 1
            run = lines[idx:end]
            if moved and marker in ("-", "+") and len(run) >= 3:
                if marker == "-":
                    dest = next(
                        (
                            new_moved_lines[item[3].strip()][0]
                            for item in run
                            if len(new_moved_lines.get(item[3].strip(), [])) == 1
                        ),
                        None,
                    )
                    label = f"{len(run)} lines moved to line {dest}" if dest is not None else f"{len(run)} lines moved"
                    out_lines.append({
                        "kind": "moved_from",
                        "oldLine": run[0][1],
                        "newLine": None,
                        "text": label,
                        "movedCount": len(run),
                        "movedToLine": dest,
                    })
                else:
                    for _, o_ln, n_ln, text, _ in run:
                        out_lines.append({
                            "kind": "moved_to",
                            "oldLine": o_ln,
                            "newLine": n_ln,
                            "text": text,
                        })
            else:
                kind = "add" if marker == "+" else "del" if marker == "-" else "context"
                for _, o_ln, n_ln, text, _ in run:
                    out_lines.append({
                        "kind": kind,
                        "oldLine": o_ln,
                        "newLine": n_ln,
                        "text": text,
                    })
            idx = end

        # Mark changed part of paired removed/added lines.
        pos = 0
        while pos < len(out_lines):
            del_end = pos
            while del_end < len(out_lines) and out_lines[del_end]["kind"] == "del":
                del_end += 1
            add_end = del_end
            while add_end < len(out_lines) and out_lines[add_end]["kind"] == "add":
                add_end += 1
            if del_end > pos and (del_end - pos) == (add_end - del_end):
                for old_entry, new_entry in zip(out_lines[pos:del_end], out_lines[del_end:add_end]):
                    old_span, new_span = _changed_spans(old_entry["text"], new_entry["text"])
                    if old_span is not None:
                        old_entry["changedSpan"] = old_span
                    if new_span is not None:
                        new_entry["changedSpan"] = new_span
            pos = max(add_end, pos + 1)

        room = MAX_HUNK_LINES - emitted_lines
        clipped = out_lines[:room]
        emitted_lines += len(clipped)
        structured_hunks.append({
            "oldStart": h_old,
            "newStart": h_new,
            "lines": clipped,
            "truncated": len(clipped) < len(out_lines),
        })
    return structured_hunks


def read_file_diff(
    git: _Git,
    info: RepoInfo,
    *,
    base_oid: str | None,
    head_oid: str,
    path: str,
) -> dict[str, Any]:
    """Read one file's diff with moved-line detection and intra-line changed spans."""
    clean_path = validate_rel_path(path)
    clean_head = validate_oid(head_oid)
    if base_oid:
        clean_base = validate_oid(base_oid)
        args = (
            *_MOVED_COLOR_ARGS,
            "--no-replace-objects",
            "diff",
            "--color=always",
            "--color-moved=blocks",
            "--color-moved-ws=allow-indentation-change",
            "--no-ext-diff",
            "--no-textconv",
            "-U3",
            clean_base,
            clean_head,
            "--",
            clean_path,
        )
    else:
        args = (
            *_MOVED_COLOR_ARGS,
            "--no-replace-objects",
            "diff-tree",
            "--root",
            "-p",
            "--color=always",
            "--color-moved=blocks",
            "--color-moved-ws=allow-indentation-change",
            "--no-commit-id",
            "--no-ext-diff",
            "--no-textconv",
            "-U3",
            clean_head,
            "--",
            clean_path,
        )
    raw, cut = _stream_git(git, info.real, args, limit=MAX_DIFF_BYTES)
    hunks = parse_moved_and_intraline_diff(raw.decode("utf-8", "replace"))
    moved_lines = sum(
        line.get("movedCount", 0) if line["kind"] == "moved_from" else (1 if line["kind"] == "moved_to" else 0)
        for hunk in hunks
        for line in hunk["lines"]
    )
    return {
        "path": clean_path,
        "name": clean_path.rsplit("/", 1)[-1],
        "directory": clean_path.rsplit("/", 1)[0] if "/" in clean_path else "",
        "isTest": is_test_path(clean_path),
        "hunks": hunks,
        "movedLines": moved_lines,
        "truncated": cut or any(hunk["truncated"] for hunk in hunks),
    }


def read_release(git: _Git, info: RepoInfo, installed: str, head_oid: str) -> dict[str, Any] | None:
    """What of a change the running program has: ``all``, ``part`` (it runs up to an earlier commit) or ``none``.

    None where the running program does not come from this repository.
    """
    if not _OID_RE.fullmatch(installed) or not _OID_RE.fullmatch(head_oid):
        return None
    code, _ = git.run(info.real, "--no-replace-objects", "cat-file", "-e", f"{installed}^{{commit}}", ok=(0, 1, 128))
    if code != 0:
        return None
    code, raw = git.run(info.real, "--no-replace-objects", "rev-list", "--count", "--no-merges", f"{installed}..{head_oid}", ok=(0, 128))
    if code != 0:
        return None
    newer = int(raw.decode("ascii", "replace").strip() or 0)
    if newer == 0:
        return {"state": "all", "newer": 0}
    code, _ = git.run(info.real, "--no-replace-objects", "merge-base", "--is-ancestor", installed, head_oid, ok=(0, 1, 128))
    return {"state": "part" if code == 0 else "none", "newer": newer}


_MAX_MERGE_COMMIT_CACHE = 512
_MAX_BRANCH_MERGE_CACHE = 512
_MAX_VERBATIM_PATCH_CACHE = 1024
_MAIN_PATCH_ID_WINDOW = 400


def _verbatim_commit_patch_signature(
    git: _Git,
    info: RepoInfo,
    commit_oid: str,
) -> str | None:
    """Compute a byte-exact, whitespace- and context-sensitive patch signature for one non-merge commit.

    Ignores only hunk line numbers and commit metadata; preserves every context, added, and removed
    byte (including spaces, tabs, function headers, quotes, and EOF-newline markers), file paths,
    file modes, and post-image blob OIDs for binary files. Returns None for empty or truncated diffs.
    """
    clean_oid = validate_oid(commit_oid)
    try:
        raw, cut = _stream_git(
            git,
            info.real,
            (
                "--no-replace-objects",
                "diff-tree",
                "--root",
                "--no-commit-id",
                "-p",
                "--full-index",
                "--no-renames",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--unified=3",
                clean_oid,
                "--",
            ),
            limit=MAX_DIFF_BYTES,
        )
    except (_GitFailed, RepoBranchesError):
        return None
    if cut or not raw:
        return None

    file_hashes: list[bytes] = []
    cur_header: bytes | None = None
    cur_modes: list[bytes] = []
    cur_body: list[bytes] = []
    cur_post_blob: bytes = b""
    cur_binary = False
    in_hunk = False

    def _flush() -> None:
        if cur_header is None:
            return
        h = hashlib.sha256()
        h.update(cur_header)
        h.update(b"\x00")
        for mline in cur_modes:
            h.update(mline)
            h.update(b"\x00")
        if cur_binary:
            h.update(b"BINARY\x00")
            h.update(cur_post_blob)
        else:
            for bline in cur_body:
                h.update(bline)
                h.update(b"\x00")
        file_hashes.append(h.digest())

    for line in raw.splitlines(keepends=False):
        if line.startswith(b"diff --git "):
            _flush()
            cur_header = line
            cur_modes = []
            cur_body = []
            cur_post_blob = b""
            cur_binary = False
            in_hunk = False
            continue
        if cur_header is None:
            continue
        if not in_hunk:
            if line.startswith((
                b"old mode ",
                b"new mode ",
                b"deleted file mode ",
                b"new file mode ",
                b"copy from ",
                b"copy to ",
                b"rename from ",
                b"rename to ",
            )):
                cur_modes.append(line)
                continue
            if line.startswith(b"index "):
                idx_parts = line.split()
                if len(idx_parts) >= 2 and b".." in idx_parts[1]:
                    cur_post_blob = idx_parts[1].split(b"..", 1)[1]
                continue
            if line.startswith(b"Binary files ") or line.startswith(b"GIT binary patch"):
                cur_binary = True
                continue
            if line.startswith((b"--- ", b"+++ ")):
                cur_body.append(line)
                continue
            if line.startswith(b"@@"):
                in_hunk = True
                # Strip only line numbers; keep trailing hunk function context verbatim.
                after_at = line.split(b"@@", 2)
                hunk_ctx = after_at[2] if len(after_at) >= 3 else b""
                cur_body.append(b"@@" + hunk_ctx)
                continue
        else:
            if line.startswith(b"@@"):
                after_at = line.split(b"@@", 2)
                hunk_ctx = after_at[2] if len(after_at) >= 3 else b""
                cur_body.append(b"@@" + hunk_ctx)
            elif line.startswith((b" ", b"+", b"-", b"\\")):
                cur_body.append(line)

    _flush()
    if not file_hashes:
        return None
    file_hashes.sort()
    combined = hashlib.sha256()
    for digest in file_hashes:
        combined.update(digest)
    return combined.hexdigest()


def _compute_patch_ids(
    git: _Git,
    info: RepoInfo,
    rev_range: str,
    *,
    max_count: int = 128,
) -> list[tuple[str, str]]:
    """Return [(commit_oid, patch_id), ...] for non-merge commits in ``rev_range``, newest first."""
    remaining = min(GIT_TIMEOUT_S, git.deadline - time.monotonic())
    if remaining <= 0:
        raise RepoBranchesError("git timed out")
    env = git_environment(info.real)
    log_proc = subprocess.Popen(
        [
            git.exe,
            *_GIT_OPTIONS,
            "--no-replace-objects",
            "log",
            "--no-merges",
            "-p",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            f"--max-count={max_count}",
            rev_range,
            "--",
        ],
        cwd=info.real,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        shell=False,
    )
    pid_proc = subprocess.Popen(
        [git.exe, *_GIT_OPTIONS, "patch-id", "--stable"],
        cwd=info.real,
        env=env,
        stdin=log_proc.stdout,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        shell=False,
    )
    assert log_proc.stdout is not None
    log_proc.stdout.close()
    timer = Timer(remaining, lambda: (log_proc.kill(), pid_proc.kill()))
    timer.start()
    try:
        out_b, _ = pid_proc.communicate()
        log_proc.wait()
    finally:
        timer.cancel()
        if log_proc.stderr is not None:
            log_proc.stderr.close()
        if pid_proc.stderr is not None:
            pid_proc.stderr.close()
    if pid_proc.returncode != 0:
        return []
    pairs: list[tuple[str, str]] = []
    for line in out_b.decode("ascii", "replace").splitlines():
        parts = line.split()
        if len(parts) >= 2 and _OID_RE.fullmatch(parts[0]) and _OID_RE.fullmatch(parts[1]):
            pairs.append((parts[1], parts[0]))
    return pairs


def _read_commit_subject(git: _Git, info: RepoInfo, oid: str) -> str | None:
    if not oid or not _OID_RE.fullmatch(oid):
        return None
    code, raw = git.run(info.real, "--no-replace-objects", "log", "-1", "--format=%s", oid, "--", ok=(0, 128))
    if code != 0 or not raw:
        return None
    return _clean_text(raw.decode("utf-8", "replace"), 300) or None


def _three_way_merge_state(
    git: _Git,
    info: RepoInfo,
    *,
    base_oid: str,
    line_oid: str,
    tip_oid: str,
    line_tree: str,
) -> str:
    """Classify a read-only 3-way merge of ``tip_oid`` into ``line_oid``: ``noop``, ``conflict``, or ``changed``."""
    remaining = min(GIT_TIMEOUT_S, git.deadline - time.monotonic())
    if remaining <= 0:
        return "changed"
    if line_tree:
        with tempfile.TemporaryDirectory(prefix="lens-mt-") as tmp_obj:
            env = git_environment(info.real)
            env["GIT_OBJECT_DIRECTORY"] = tmp_obj
            env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = os.path.join(info.common_dir, "objects")
            proc = subprocess.run(
                [
                    git.exe,
                    *_GIT_OPTIONS,
                    "--no-replace-objects",
                    "merge-tree",
                    "--write-tree",
                    "--no-messages",
                    line_oid,
                    tip_oid,
                ],
                cwd=info.real,
                env=env,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=remaining,
                shell=False,
            )
            if proc.returncode != 129:
                if proc.returncode == 0 and proc.stdout:
                    mt_tree = proc.stdout.decode("ascii", "replace").splitlines()[0].strip()
                    return "noop" if mt_tree == line_tree else "changed"
                if proc.returncode == 1:
                    return "conflict"
                return "changed"

    try:
        raw, cut = _stream_git(
            git,
            info.real,
            ("--no-replace-objects", "merge-tree", base_oid, line_oid, tip_oid),
            limit=MAX_DIFF_BYTES,
        )
    except (_GitFailed, RepoBranchesError):
        return "changed"
    if cut:
        return "changed"
    text = raw.decode("utf-8", "replace")
    if not text.strip():
        return "noop"

    has_conflict = "<<<<<<< " in text and "=======" in text and ">>>>>>> " in text
    lines = text.splitlines()
    changed_in_both_paths: list[tuple[str, str, str, str, str]] = []
    idx = 0
    while idx < len(lines):
        header = lines[idx]
        idx += 1
        if not header.strip():
            continue
        if header != "changed in both":
            return "conflict" if has_conflict else "changed"
        entries: dict[str, tuple[str, str, str]] = {}
        while idx < len(lines) and lines[idx].startswith("  "):
            parts = lines[idx].strip().split(None, 3)
            if len(parts) == 4:
                entries[parts[0]] = (parts[1], parts[2], parts[3])
            idx += 1
        if idx < len(lines) and lines[idx].startswith("@@"):
            return "conflict" if has_conflict else "changed"
        our = entries.get("our")
        their = entries.get("their")
        if our is None or their is None:
            return "conflict" if has_conflict else "changed"
        if our[0] != their[0]:
            return "conflict" if has_conflict else "changed"
        changed_in_both_paths.append((our[2], our[0], our[1], their[0], their[1]))

    if not changed_in_both_paths:
        return "noop"

    differing_paths = [p for p, _om, ooid, _tm, toid in changed_in_both_paths if ooid != toid]
    if not differing_paths:
        return "noop"
    ns_code, ns_raw = git.run(
        info.real,
        "--no-replace-objects",
        "diff",
        "--numstat",
        "-z",
        base_oid,
        tip_oid,
        "--",
        *differing_paths,
        ok=(0, 128),
    )
    if ns_code != 0:
        return "changed"
    for tok in ns_raw.split(b"\x00"):
        if not tok:
            continue
        cols = tok.split(b"\t", 2)
        if len(cols) == 3 and (cols[0] == b"-" or cols[1] == b"-"):
            return "conflict"
    return "noop"


def _three_way_merge_is_noop(
    git: _Git,
    info: RepoInfo,
    *,
    base_oid: str,
    line_oid: str,
    tip_oid: str,
    line_tree: str,
) -> bool:
    """True when merging ``tip_oid`` into ``line_oid`` produces ``line_oid``'s exact tree (100% read-only)."""
    return (
        _three_way_merge_state(
            git,
            info,
            base_oid=base_oid,
            line_oid=line_oid,
            tip_oid=tip_oid,
            line_tree=line_tree,
        )
        == "noop"
    )


def _latest_touching_commit(
    git: _Git,
    info: RepoInfo,
    base_oid: str,
    line_oid: str,
    tip_oid: str,
) -> tuple[str | None, str | None]:
    """Find the newest commit on ``base_oid..line_oid`` that touched files changed by ``base_oid..tip_oid``."""
    code, raw = git.run(
        info.real,
        "--no-replace-objects",
        "diff",
        "--name-only",
        "-z",
        base_oid,
        tip_oid,
        "--",
        ok=(0, 128),
    )
    if code != 0 or not raw:
        return None, None
    paths = [p.decode("utf-8", "replace") for p in raw.split(b"\x00") if p][:25]
    if not paths:
        return None, None
    l_code, l_raw = git.run(
        info.real,
        "--no-replace-objects",
        "log",
        "-1",
        "--no-merges",
        "--format=%H%x00%s",
        f"{base_oid}..{line_oid}",
        "--",
        *paths,
        ok=(0, 128),
    )
    if l_code != 0 or not l_raw:
        return None, None
    parts = l_raw.decode("utf-8", "replace").strip().split("\x00", 1)
    oid = parts[0].strip() if parts else ""
    if not _OID_RE.fullmatch(oid):
        return None, None
    subj = _clean_text(parts[1], 300) if len(parts) > 1 else None
    return oid, subj or None


class GitChangesReader:
    """Cached read-only git reader for linked project repositories."""

    def __init__(self, near: Callable[[], Iterable[str]] = tuple) -> None:
        self._near = near
        self._lock = Lock()
        self._repo_info: OrderedDict[tuple[str, str], RepoInfo] = OrderedDict()
        self._list_cache: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
        self._range_cache: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
        self._files_cache: OrderedDict[tuple[str, str | None, str], tuple[list[dict[str, Any]], bool]] = OrderedDict()
        self._diff_cache: OrderedDict[tuple[str, str | None, str, str], dict[str, Any]] = OrderedDict()
        # Immutable per (repo_real, line_oid): (enclosing_merge_by_oid, oids_by_prefix7)
        self._line_graph_cache: OrderedDict[
            tuple[str, str], tuple[dict[str, str | None], dict[str, list[str]]]
        ] = OrderedDict()
        # Immutable per (repo_real, merge_oid): merge summary record including commitOids
        self._merge_record_cache: OrderedDict[tuple[str, str], dict[str, Any]] = OrderedDict()
        # Immutable per (repo_real, merge_oid): commitOids list
        self._merge_commits_cache: OrderedDict[tuple[str, str], list[str]] = OrderedDict()
        # Immutable per (repo_real, line_oid): (patch_id -> [commit_oid, ...], commit_oids_in_window, line_tree_oid)
        self._line_patch_cache: OrderedDict[tuple[str, str], tuple[dict[str, list[str]], set[str], str]] = OrderedDict()
        # Immutable per (repo_real, tip_oid, line_oid): automatic merged-another-way result
        self._branch_merge_cache: OrderedDict[tuple[str, str, str], dict[str, Any]] = OrderedDict()
        # Immutable per (repo_real, commit_oid): byte-exact verbatim patch signature
        self._verbatim_patch_cache: OrderedDict[tuple[str, str], str | None] = OrderedDict()
        # Per repo_real: branch name -> worktree folder basename
        self._worktree_cache: OrderedDict[str, dict[str, str]] = OrderedDict()
        # Per repo_real: branch name -> full worktree path
        self._worktree_paths_cache: OrderedDict[str, dict[str, str]] = OrderedDict()

    def invalidate(self, repo_real: str) -> None:
        real = os.path.realpath(repo_real)
        with self._lock:
            for key in [k for k in self._repo_info if k[1] == real]:
                self._repo_info.pop(key, None)
            for key in [k for k in self._list_cache if k[0] == real]:
                self._list_cache.pop(key, None)
            for key in [k for k in self._range_cache if k[0] == real]:
                self._range_cache.pop(key, None)
            self._worktree_cache.pop(real, None)
            self._worktree_paths_cache.pop(real, None)

    def clear(self) -> None:
        with self._lock:
            self._repo_info.clear()
            self._list_cache.clear()
            self._range_cache.clear()
            self._files_cache.clear()
            self._diff_cache.clear()
            self._line_graph_cache.clear()
            self._merge_record_cache.clear()
            self._merge_commits_cache.clear()
            self._line_patch_cache.clear()
            self._branch_merge_cache.clear()
            self._verbatim_patch_cache.clear()
            self._worktree_cache.clear()
            self._worktree_paths_cache.clear()

    def _put_lru(self, cache: OrderedDict[Any, Any], key: Any, value: Any, *, max_entries: int = MAX_CACHE_ENTRIES) -> None:
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > max_entries:
            cache.popitem(last=False)

    def repo_info(self, repo_id: str, label: str, real: str, *, git: _Git | None = None) -> RepoInfo:
        canon = os.path.realpath(real)
        cache_key = (repo_id, canon)
        with self._lock:
            cached = self._repo_info.get(cache_key)
            if cached is not None:
                self._repo_info.move_to_end(cache_key)
                return cached
        runner = git or _Git()
        info = inspect_repo(runner, repo_id, label, canon)
        with self._lock:
            self._put_lru(self._repo_info, cache_key, info)
        return info

    def branch_worktree_paths(
        self, real: str, *, git: _Git | None = None, strict: bool = False
    ) -> dict[str, str]:
        """Return ``branch_name -> full worktree path`` for all checked-out worktrees."""
        canon = os.path.realpath(real)
        if not strict:
            with self._lock:
                cached = self._worktree_paths_cache.get(canon)
                if cached is not None:
                    self._worktree_paths_cache.move_to_end(canon)
                    return dict(cached)
        runner = git or _Git()
        try:
            code, raw = runner.run(canon, "worktree", "list", "--porcelain", ok=(0, 1, 128))
        except (ValueError, OSError, _GitFailed) as exc:
            if strict:
                raise RuntimeError(f"git worktree list failed in {canon}: {exc}") from exc
            return {}
        if code != 0:
            if strict:
                raise RuntimeError(f"git worktree list exited {code} in {canon}")
            return {}
        paths_map: dict[str, str] = {}
        basenames_map: dict[str, str] = {}
        if raw:
            cur_path: str | None = None
            for line in raw.decode("utf-8", "replace").splitlines():
                if line.startswith("worktree "):
                    cur_path = line[len("worktree "):].strip()
                elif line.startswith("branch refs/heads/") and cur_path:
                    branch_name = line[len("branch refs/heads/"):].strip()
                    clean_path = os.path.normpath(cur_path)
                    base = os.path.basename(clean_path.rstrip("/\\"))
                    if branch_name and clean_path:
                        paths_map[branch_name] = clean_path
                    if branch_name and base:
                        basenames_map[branch_name] = base
                elif not line.strip():
                    cur_path = None
        with self._lock:
            self._put_lru(self._worktree_paths_cache, canon, paths_map)
            self._put_lru(self._worktree_cache, canon, basenames_map)
        return dict(paths_map)

    def branch_worktree_map(
        self, real: str, *, git: _Git | None = None, strict: bool = False
    ) -> dict[str, str]:
        """Return ``branch_name -> worktree_folder_basename`` for all checked-out worktrees."""
        canon = os.path.realpath(real)
        if not strict:
            with self._lock:
                cached = self._worktree_cache.get(canon)
                if cached is not None:
                    self._worktree_cache.move_to_end(canon)
                    return dict(cached)
        paths_map = self.branch_worktree_paths(real, git=git, strict=strict)
        return {
            branch_name: os.path.basename(wt_path.rstrip("/\\"))
            for branch_name, wt_path in paths_map.items()
            if os.path.basename(wt_path.rstrip("/\\"))
        }

    def branch_contains_any_sha(
        self,
        real: str,
        *,
        tip_oid: str,
        line_oid: str | None,
        shas: Iterable[str],
    ) -> bool:
        """Return True if any unmerged commit on ``tip_oid`` (not in ``line_oid``) matches ``shas``."""
        clean_shas = {s.strip().lower() for s in shas if isinstance(s, str) and len(s.strip()) >= 7}
        if not clean_shas:
            return False
        clean_tip = validate_oid(tip_oid)
        if any(clean_tip == sha or clean_tip.startswith(sha) or sha.startswith(clean_tip) for sha in clean_shas):
            return True
        spec = f"{validate_oid(line_oid)}..{clean_tip}" if line_oid else clean_tip
        runner = _Git()
        code, raw = runner.run(os.path.realpath(real), "--no-replace-objects", "rev-list", spec, ok=(0, 128))
        if code != 0:
            raise RuntimeError(f"git rev-list failed while checking linked commits for {clean_tip}")
        for line in raw.decode("ascii", "replace").splitlines():
            oid = line.strip().lower()
            if not oid:
                continue
            if any(oid == sha or oid.startswith(sha) or sha.startswith(oid) for sha in clean_shas):
                return True
        return False

    def list_repo_changes(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        limit: int = DEFAULT_PAGE_LIMIT,
        before_ts: int | None = None,
        include_unmerged: bool = True,
        line_ref: str | None = None,
        line_oid: str | None = None,
        former_refs: Iterable[str] = (),
    ) -> dict[str, Any]:
        bounded_limit = max(1, min(MAX_PAGE_LIMIT, int(limit)))
        clean_former_refs = tuple(str(r).strip() for r in former_refs if str(r).strip())
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        stamp = repo_stamp(info.git_dir, info.common_dir)
        # Resolve formerRefs before cache lookup because repo_stamp tracks heads/packed-refs
        # and does not see loose tag or remote ref moves/deletions.
        former_oids = resolve_former_lines(git, info, clean_former_refs) if clean_former_refs else ()
        cache_key = (
            info.real,
            stamp,
            bounded_limit,
            before_ts,
            include_unmerged,
            line_ref or "",
            line_oid or "",
            clean_former_refs,
            former_oids,
        )
        with self._lock:
            cached = self._list_cache.get(cache_key)
            if cached is not None:
                self._list_cache.move_to_end(cache_key)
                return cached

        line_rev, line_branch, resolved_line_oid = resolve_line_target(
            git, info, line_ref=line_ref, line_oid=line_oid, strict=True
        )
        line_missing = bool((line_ref or line_oid) and not resolved_line_oid)
        if line_missing:
            merges, has_more_merges = [], False
            total_merges = 0 if before_ts is None else None
            unmerged = (
                _read_unmerged_branches(
                    git,
                    info,
                    line_rev=None,
                    line_branch=line_branch or info.default_branch,
                    former_line_oids=former_oids,
                )
                if include_unmerged
                else []
            )
        else:
            with self._lock:
                commits_snapshot = dict(self._merge_commits_cache)
            merges, has_more_merges = _read_merges(
                git, info, line_rev=line_rev, limit=bounded_limit, before_ts=before_ts, commits_cache=commits_snapshot
            )
            with self._lock:
                for k, v in commits_snapshot.items():
                    if k not in self._merge_commits_cache:
                        self._put_lru(self._merge_commits_cache, k, v, max_entries=_MAX_MERGE_COMMIT_CACHE)
            total_merges = _count_merges(git, info, line_rev=line_rev) if before_ts is None else None
            unmerged = []
            if include_unmerged:
                unmerged = _read_unmerged_branches(
                    git,
                    info,
                    line_rev=line_rev,
                    line_branch=line_branch,
                    former_line_oids=former_oids,
                )

        payload = {
            "repo": {
                "id": info.id,
                "label": info.label,
                "real": info.real,
                "gitDir": info.git_dir,
                "commonDir": info.common_dir,
                "defaultBranch": info.default_branch,
                "lineRef": line_branch,
                "lineOid": resolved_line_oid or None,
                "formerLineRefs": list(clean_former_refs),
                "formerLineOids": list(former_oids),
            },
            "merges": merges,
            "totalMerges": total_merges,
            "unmerged": unmerged,
            "totalUnmerged": len(unmerged),
            "hasMoreMerges": has_more_merges,
        }
        with self._lock:
            self._put_lru(self._list_cache, cache_key, payload)
        return payload

    def resolve_line_and_former_oids(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        line_ref: str | None = None,
        line_oid: str | None = None,
        former_refs: Iterable[str] = (),
    ) -> tuple[str, tuple[str, ...]]:
        """Resolve the active line OID and any valid former line OIDs consistently."""
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        _, _, resolved_line_oid = resolve_line_target(
            git, info, line_ref=line_ref, line_oid=line_oid, strict=True
        )
        clean_former = tuple(str(r).strip() for r in former_refs if str(r).strip())
        former_oids = resolve_former_lines(git, info, clean_former) if clean_former else ()
        return resolved_line_oid, former_oids

    def resolve_merge_line_tip(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        line_ref: str | None = None,
        line_oid: str | None = None,
    ) -> tuple[str, str]:
        """Resolve ``(line_key, tip_oid)`` strictly; returns empty ``tip_oid`` if a configured target is missing."""
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        if line_oid:
            line_key = f"oid:{validate_oid(line_oid)}"
        elif line_ref:
            line_key = f"ref:{validate_branch(line_ref)}"
        else:
            line_key = f"default:{info.default_branch}"
        _line_rev, _line_branch, resolved_oid = resolve_line_target(
            git, info, line_ref=line_ref, line_oid=line_oid, strict=True
        )
        return line_key, resolved_oid

    def list_first_parent_arrivals(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        prev_tip: str,
        current_tip: str,
    ) -> tuple[list[dict[str, Any]], set[str]]:
        """Read ALL first-parent merges and direct commits arriving strictly between ``prev_tip`` and ``current_tip``.

        Never caps at 200 and never filters by commit timestamp, so same-second merges and large
        offline arrival batches are always captured while preexisting commits are never revisited.
        """
        clean_prev = validate_oid(prev_tip)
        clean_cur = validate_oid(current_tip)
        if clean_prev == clean_cur:
            return [], set()

        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        anc_code, _ = git.run(
            info.real,
            "--no-replace-objects",
            "merge-base",
            "--is-ancestor",
            clean_prev,
            clean_cur,
            ok=(0, 1, 128),
        )
        if anc_code == 0:
            base_tip = clean_prev
        elif anc_code == 1:
            # Handle rewritten/reset line safely: only walk commits after the divergence point,
            # and fail closed if prev_tip no longer exists or has no common history.
            prev_code, _ = git.run(
                info.real, "rev-parse", "--verify", "--quiet", f"{clean_prev}^{{commit}}", ok=(0, 1, 128)
            )
            if prev_code == 128:
                raise RuntimeError("git rev-parse failed while checking previous merge tip")
            if prev_code != 0:
                return [], set()
            mb_code, mb_raw = git.run(info.real, "merge-base", clean_prev, clean_cur, ok=(0, 1, 128))
            if mb_code == 128:
                raise RuntimeError("git merge-base failed while checking previous merge tip")
            mb = mb_raw.decode("ascii", "replace").strip() if mb_code == 0 else ""
            if not _OID_RE.fullmatch(mb) or mb == clean_cur:
                return [], set()
            base_tip = mb
        else:
            raise RuntimeError("git merge-base failed while checking merge line ancestry")

        code, raw = git.run(
            info.real,
            "--no-replace-objects",
            "rev-list",
            "--first-parent",
            "--parents",
            "--reverse",
            f"{base_tip}..{clean_cur}",
            ok=(0, 128),
        )
        if code != 0:
            raise RuntimeError("git rev-list failed while reading arriving merges")
        if not raw:
            return [], set()

        merge_oids: list[str] = []
        direct_oids: set[str] = set()
        for line in raw.decode("ascii", "replace").splitlines():
            parts = [p for p in line.split() if _OID_RE.fullmatch(p)]
            if not parts:
                continue
            if len(parts) >= 3:
                merge_oids.append(parts[0])
            else:
                direct_oids.add(parts[0])

        merges_by_oid: dict[str, dict[str, Any]] = {}
        chunk_size = 100
        for start in range(0, len(merge_oids), chunk_size):
            chunk = merge_oids[start : start + chunk_size]
            m_code, m_raw = git.run(
                info.real,
                "--no-replace-objects",
                "log",
                "--no-walk=unsorted",
                "--merges",
                "-m",
                "--first-parent",
                "--shortstat",
                "--no-color",
                "--no-renames",
                "--format=" + _RECORD_SEP + "%H%x00%P%x00%at%x00%ct%x00%s%x00%b%x00",
                *chunk,
                "--",
                ok=(0, 128),
            )
            if m_code != 0:
                raise RuntimeError("git log failed while reading arriving merges")
            for merge in _parse_merge_records(info, m_raw):
                merge["commitOids"] = _read_branch_commits(git, info, merge["baseOid"], merge["branchTipOid"])
                merge["ownCommitOids"] = _read_own_commits(git, info, merge["baseOid"], merge["branchTipOid"])
                merges_by_oid[merge["oid"]] = merge

        if len(merges_by_oid) != len(set(merge_oids)):
            raise RuntimeError("incomplete git log read while reading arriving merges")

        ordered_merges = [merges_by_oid[oid] for oid in merge_oids if oid in merges_by_oid]
        return ordered_merges, direct_oids

    def first_parent_direct_oid(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        oid: str,
        line_ref: str | None = None,
        line_oid: str | None = None,
    ) -> bool:
        """True only when ``oid`` sits directly on the line's first-parent spine (not inside a merge commit)."""
        clean_oid = validate_oid(oid)
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        _line_rev, _, resolved_line_oid = resolve_line_target(
            git, info, line_ref=line_ref, line_oid=line_oid, strict=True
        )
        if not resolved_line_oid:
            return False
        enclosing, _ = self._line_merge_map(git, info.real, resolved_line_oid)
        return clean_oid in enclosing and enclosing[clean_oid] is None

    def is_oid_in_line(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        oid: str,
        line_ref: str | None = None,
        line_oid: str | None = None,
    ) -> bool:
        """True when ``oid`` is an ancestor of the repository's configured or default merge line."""
        clean_oid = validate_oid(oid)
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        line_rev, _, resolved_line_oid = resolve_line_target(
            git, info, line_ref=line_ref, line_oid=line_oid, strict=True
        )
        if not resolved_line_oid or not line_rev:
            return False
        return _is_ancestor(git, info.real, clean_oid, line_rev)

    def _line_merge_map(
        self,
        git: _Git,
        real: str,
        line_oid: str,
    ) -> tuple[dict[str, str | None], dict[str, list[str]]]:
        """Map every commit reachable from line_oid to its enclosing first-parent merge (or None if direct)."""
        cache_key = (real, line_oid)
        with self._lock:
            cached = self._line_graph_cache.get(cache_key)
            if cached is not None:
                self._line_graph_cache.move_to_end(cache_key)
                return cached

        _, raw = git.run(real, "--no-replace-objects", "rev-list", "--parents", line_oid)
        parents_by_oid: dict[str, list[str]] = {}
        for line in raw.decode("ascii", "replace").splitlines():
            parts = line.split()
            if parts and _OID_RE.fullmatch(parts[0]):
                parents_by_oid[parts[0]] = [p for p in parts[1:] if _OID_RE.fullmatch(p)]

        fp_chain: list[str] = []
        seen_fp: set[str] = set()
        cur: str | None = line_oid
        while cur and cur not in seen_fp and cur in parents_by_oid:
            seen_fp.add(cur)
            fp_chain.append(cur)
            ps = parents_by_oid[cur]
            cur = ps[0] if ps else None

        enclosing: dict[str, str | None] = {}
        for fp in fp_chain:
            enclosing[fp] = fp if len(parents_by_oid.get(fp, ())) >= 2 else None

        # Walk oldest-to-newest so the first merge bringing a commit onto the line claims it.
        for merge_oid in reversed(fp_chain):
            ps = parents_by_oid.get(merge_oid, ())
            if len(ps) < 2:
                continue
            stack = list(ps[1:])
            while stack:
                node = stack.pop()
                if node in enclosing:
                    continue
                enclosing[node] = merge_oid
                node_parents = parents_by_oid.get(node)
                if node_parents:
                    stack.extend(node_parents)

        by_prefix7: dict[str, list[str]] = {}
        for oid in enclosing:
            by_prefix7.setdefault(oid[:7], []).append(oid)

        result = (enclosing, by_prefix7)
        with self._lock:
            self._line_graph_cache[cache_key] = result
            self._line_graph_cache.move_to_end(cache_key)
            while len(self._line_graph_cache) > 16:
                self._line_graph_cache.popitem(last=False)
        return result

    def _read_merge_cached(self, git: _Git, info: RepoInfo, merge_oid: str) -> dict[str, Any] | None:
        cache_key = (info.real, merge_oid)
        with self._lock:
            cached = self._merge_record_cache.get(cache_key)
            if cached is not None:
                self._merge_record_cache.move_to_end(cache_key)
                return dict(cached)
        one = _read_one_merge(git, info, merge_oid)
        if one is None:
            return None
        one["commitOids"] = _read_branch_commits(
            git, info, one["baseOid"], one["branchTipOid"], max_count=128
        )
        one["ownCommitOids"] = _read_own_commits(git, info, one["baseOid"], one["branchTipOid"])
        with self._lock:
            self._put_lru(self._merge_record_cache, cache_key, one)
        return dict(one)

    def find_ticket_changes(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        ref_number: int,
        linked_shas: set[str],
        linked_branches: set[str],
        line_ref: str | None = None,
        line_oid: str | None = None,
        former_refs: Iterable[str] = (),
    ) -> dict[str, Any]:
        """Find all merges and unmerged branches for one ticket across the repo's active and former line history."""
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        clean_former_refs = tuple(str(r).strip() for r in former_refs if str(r).strip())
        former_oids = resolve_former_lines(git, info, clean_former_refs) if clean_former_refs else ()
        line_rev, line_branch, resolved_line_oid = resolve_line_target(
            git, info, line_ref=line_ref, line_oid=line_oid, strict=True
        )
        line_missing = bool((line_ref or line_oid) and not resolved_line_oid)
        if not line_missing:
            # Resolve line_rev to its concrete commit OID; empty only on an unborn repository with no commits.
            rev_code, rev_raw = git.run(
                info.real, "rev-parse", "--verify", "--quiet", f"{line_rev}^{{commit}}", ok=(0, 1, 128)
            )
            if rev_code != 0 or not rev_raw.strip():
                head_code, _ = git.run(info.real, "rev-parse", "--verify", "--quiet", "HEAD", ok=(0, 1, 128))
                if head_code != 0:
                    return {"merges": [], "branches": []}
                raise RuntimeError(f"Could not resolve line {line_rev} in repository {label}")
            resolved_line_oid = rev_raw.decode("ascii").strip()

        ticket_re = re.compile(rf"(^|[^A-Za-z0-9])[Tt]-?{int(ref_number)}([^A-Za-z0-9]|$)")
        linked_low = {sha.strip().lower() for sha in linked_shas if len(sha.strip()) >= 7}

        def matches_linked_sha(oid: str) -> bool:
            low = oid.lower()
            return any(low == sha or low.startswith(sha) or sha.startswith(low) for sha in linked_low)

        default_rev = f"refs/heads/{info.default_branch}" if info.default_branch != "HEAD" else "HEAD"

        # 1. Unmerged branches naming or linked to this ticket (excluding branches merged in former main lines).
        all_unmerged = _read_unmerged_branches(
            git,
            info,
            line_rev=None if line_missing else resolved_line_oid,
            line_branch=(line_branch or info.default_branch) if line_missing else line_branch,
            former_line_oids=former_oids,
        )
        matched_branches: list[dict[str, Any]] = []
        base_line_rev = default_rev if line_missing else resolved_line_oid
        for item in all_unmerged:
            name = str(item.get("branch") or "")
            tip = str(item.get("oid") or "")
            if name in linked_branches or ticket_re.search(name) or (tip and matches_linked_sha(tip)):
                base_oid = resolve_branch_base(git, info, tip, line_rev=base_line_rev, near=self._near())
                item["baseOid"] = base_oid or None
                item["commitOids"] = _read_branch_commits(git, info, base_oid or None, tip, max_count=128)
                item["ownCommitOids"] = _read_own_commits(git, info, base_oid or None, tip)
                matched_branches.append(item)

        # 2. Merges on the active line (when present) and valid configured former main lines.
        merges_by_oid: dict[str, dict[str, Any]] = {}
        grep_pat = rf"(^|[^A-Za-z0-9])[Tt]-?{int(ref_number)}([^A-Za-z0-9]|$)"
        scan_lines = (
            list(former_oids)
            if line_missing
            else [resolved_line_oid, *(f_oid for f_oid in former_oids if f_oid != resolved_line_oid)]
        )
        for scan_oid in scan_lines:
            _, raw = git.run(
                info.real,
                "--no-replace-objects",
                "log",
                "--first-parent",
                "--merges",
                "-m",
                "--shortstat",
                "--no-color",
                "--no-renames",
                "--extended-regexp",
                f"--grep={grep_pat}",
                "--format=" + _RECORD_SEP + "%H%x00%P%x00%at%x00%ct%x00%s%x00%b%x00",
                scan_oid,
                "--",
            )
            if raw:
                for merge in _parse_merge_records(info, raw):
                    if merge["oid"] in merges_by_oid:
                        continue
                    merge["commitOids"] = _read_branch_commits(
                        git, info, merge["baseOid"], merge["branchTipOid"], max_count=128
                    )
                    merge["ownCommitOids"] = _read_own_commits(git, info, merge["baseOid"], merge["branchTipOid"])
                    merges_by_oid[merge["oid"]] = merge

        # 3. Merges on the active or former lines containing any commit linked to this ticket in Action Board.
        if linked_low:
            for scan_oid in scan_lines:
                enclosing, by_prefix7 = self._line_merge_map(git, info.real, scan_oid)
                target_merges: set[str] = set()
                for sha in linked_low:
                    if not _OID_RE.fullmatch(sha):
                        continue
                    if len(sha) == 40:
                        target = enclosing.get(sha)
                        if target:
                            target_merges.add(target)
                        continue
                    for candidate in by_prefix7.get(sha[:7], ()):
                        if candidate.startswith(sha):
                            target = enclosing.get(candidate)
                            if target:
                                target_merges.add(target)
                for merge_oid in sorted(target_merges):
                    if merge_oid in merges_by_oid:
                        continue
                    one = self._read_merge_cached(git, info, merge_oid)
                    if one is not None:
                        merges_by_oid[one["oid"]] = one

        return {"merges": list(merges_by_oid.values()), "branches": matched_branches}

    def _line_patch_index(
        self,
        git: _Git,
        info: RepoInfo,
        line_oid: str,
    ) -> tuple[dict[str, list[str]], set[str], str]:
        """Return (patch_id -> [commit_oid, ...], seen_commits, line_tree_oid) for the latest commits on ``line_oid``."""
        cache_key = (info.real, line_oid)
        with self._lock:
            cached = self._line_patch_cache.get(cache_key)
            if cached is not None:
                self._line_patch_cache.move_to_end(cache_key)
                return cached
        tree_code, tree_raw = git.run(
            info.real, "--no-replace-objects", "rev-parse", "--verify", "--quiet", f"{line_oid}^{{tree}}", ok=(0, 1, 128)
        )
        line_tree = tree_raw.decode("ascii", "replace").strip() if tree_code == 0 else ""
        # Collect recent commits in the window so we know whether a branch's merge-base falls inside it.
        rl_code, rl_raw = git.run(
            info.real,
            "--no-replace-objects",
            "rev-list",
            f"--max-count={_MAIN_PATCH_ID_WINDOW}",
            line_oid,
            ok=(0, 128),
        )
        seen_commits = (
            {line.strip() for line in rl_raw.decode("ascii", "replace").splitlines() if _OID_RE.fullmatch(line.strip())}
            if rl_code == 0 and rl_raw
            else set()
        )
        patch_pairs = _compute_patch_ids(git, info, line_oid, max_count=_MAIN_PATCH_ID_WINDOW)
        patch_map: dict[str, list[str]] = {}
        for commit_oid, pid in patch_pairs:
            # Keep matching main commits newest-first so verbatim verification checks all candidates.
            patch_map.setdefault(pid, []).append(commit_oid)
        result = (patch_map, seen_commits, line_tree)
        with self._lock:
            self._put_lru(self._line_patch_cache, cache_key, result, max_entries=8)
        return result

    def _verbatim_patch_cached(self, git: _Git, info: RepoInfo, commit_oid: str) -> str | None:
        cache_key = (info.real, commit_oid)
        with self._lock:
            if cache_key in self._verbatim_patch_cache:
                self._verbatim_patch_cache.move_to_end(cache_key)
                return self._verbatim_patch_cache[cache_key]
        sig = _verbatim_commit_patch_signature(git, info, commit_oid)
        with self._lock:
            self._put_lru(
                self._verbatim_patch_cache,
                cache_key,
                sig,
                max_entries=_MAX_VERBATIM_PATCH_CACHE,
            )
        return sig

    def is_commit_ancestor(self, real: str, commit_oid: str, target_oid: str) -> bool:
        """True when ``commit_oid`` is an ancestor of ``target_oid``."""
        if not commit_oid or not target_oid:
            return False
        if commit_oid == target_oid:
            return True
        git = _Git()
        return _is_ancestor(git, os.path.realpath(real), validate_oid(commit_oid), validate_oid(target_oid))

    def _find_verbatim_match_on_line(
        self,
        git: _Git,
        info: RepoInfo,
        *,
        br_oid: str,
        br_sig: str,
        base_oid: str,
        line_oid: str,
    ) -> str | None:
        """Find a non-merge commit on ``base_oid..line_oid`` whose verbatim patch equals ``br_sig``."""
        f_code, f_raw = git.run(
            info.real,
            "--no-replace-objects",
            "diff-tree",
            "--root",
            "--no-commit-id",
            "--name-only",
            "-r",
            "-z",
            br_oid,
            "--",
            ok=(0, 128),
        )
        if f_code != 0 or not f_raw:
            return None
        paths = [p.decode("utf-8", "replace") for p in f_raw.split(b"\x00") if p]
        if not paths:
            return None
        # Any commit with an identical verbatim patch must touch every file in ``paths``;
        # narrowing by the first path (or up to 4 paths via intersection) keeps history lookup tiny.
        anchor = paths[0]
        l_code, l_raw = git.run(
            info.real,
            "--no-replace-objects",
            "log",
            "--no-merges",
            "--format=%H",
            "--max-count=128",
            f"{base_oid}..{line_oid}",
            "--",
            anchor,
            ok=(0, 128),
        )
        if l_code != 0 or not l_raw:
            return None
        for ln in l_raw.decode("ascii", "replace").splitlines():
            cand = ln.strip()
            if not _OID_RE.fullmatch(cand):
                continue
            if self._verbatim_patch_cached(git, info, cand) == br_sig:
                return cand
        return None

    def check_branch_merged_another_way(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        tip_oid: str,
        line_oid: str,
    ) -> dict[str, Any]:
        """Detect read-only whether ``tip_oid``'s work already landed on ``line_oid`` another way.

        Checks:
        1. When ``base..tip`` has no merge commits, every commit on the branch matches a commit on
           ``line_oid`` by both git patch-id and byte-exact whitespace-sensitive patch content.
        2. Otherwise (or as fallback), a 3-way merge of ``tip_oid`` into ``line_oid`` produces
           ``line_oid``'s exact tree (100% read-only; captures merge-only files/edits too).
        """
        clean_tip = validate_oid(tip_oid)
        clean_line = validate_oid(line_oid)
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        cache_key = (info.real, clean_tip, clean_line)
        with self._lock:
            cached = self._branch_merge_cache.get(cache_key)
            if cached is not None:
                self._branch_merge_cache.move_to_end(cache_key)
                return dict(cached)

        result: dict[str, Any] = {"status": "open", "viaOid": None, "viaSubject": None}
        base_oid = _merge_base(git, info, clean_line, clean_tip)
        if not base_oid or base_oid == clean_tip:
            with self._lock:
                self._put_lru(self._branch_merge_cache, cache_key, result, max_entries=_MAX_BRANCH_MERGE_CACHE)
            return dict(result)

        # Merge commits on base..tip can carry merge-only files or conflict resolutions invisible
        # to --no-merges patch checks; require full 3-way merge tree equivalence whenever any exist.
        mg_code, mg_raw = git.run(
            info.real,
            "--no-replace-objects",
            "rev-list",
            "--merges",
            "--max-count=1",
            f"{base_oid}..{clean_tip}",
            ok=(0, 128),
        )
        has_merges = mg_code == 0 and bool(mg_raw.strip())

        patch_map, seen_window, line_tree = self._line_patch_index(git, info, clean_line)
        matched_cherry = False
        via_oid: str | None = None
        via_subject: str | None = None

        # 1. Byte-exact patch-equivalent commit check (only when base..tip has no merge commits).
        if not has_merges:
            br_code, br_raw = git.run(
                info.real,
                "--no-replace-objects",
                "rev-list",
                "--no-merges",
                "--max-count=129",
                f"{base_oid}..{clean_tip}",
                ok=(0, 128),
            )
            branch_commits = (
                [ln.strip() for ln in br_raw.decode("ascii", "replace").splitlines() if _OID_RE.fullmatch(ln.strip())]
                if br_code == 0 and br_raw
                else []
            )
            if branch_commits and len(branch_commits) <= 128 and base_oid in seen_window:
                branch_pids = _compute_patch_ids(git, info, f"{base_oid}..{clean_tip}", max_count=128)
                if branch_pids and len(branch_pids) == len(branch_commits):
                    matched_main_oids: list[str] = []
                    all_in_line = True
                    for br_oid, pid in branch_pids:
                        candidates = patch_map.get(pid)
                        if not candidates:
                            all_in_line = False
                            break
                        br_sig = self._verbatim_patch_cached(git, info, br_oid)
                        if not br_sig:
                            all_in_line = False
                            break
                        exact_cand: str | None = None
                        for cand in candidates:
                            if _is_ancestor(git, info.real, cand, base_oid):
                                continue
                            cand_sig = self._verbatim_patch_cached(git, info, cand)
                            if cand_sig == br_sig:
                                exact_cand = cand
                                break
                        if not exact_cand:
                            all_in_line = False
                            break
                        matched_main_oids.append(exact_cand)
                    if all_in_line and matched_main_oids:
                        matched_cherry = True
                        via_oid = matched_main_oids[0]
                        via_subject = _read_commit_subject(git, info, via_oid)
            elif branch_commits and len(branch_commits) <= 128:
                # Older base outside the recent patch-id window: use `git cherry` only as a fast
                # pre-filter, then verify EVERY branch commit byte-for-byte against base..line.
                ch_code, ch_raw = git.run(
                    info.real, "--no-replace-objects", "cherry", clean_line, clean_tip, ok=(0, 1, 128)
                )
                if ch_code == 0 and ch_raw:
                    ch_lines = [ln.strip() for ln in ch_raw.decode("ascii", "replace").splitlines() if ln.strip()]
                    if ch_lines and len(ch_lines) == len(branch_commits) and all(ln.startswith("- ") for ln in ch_lines):
                        matched_main_oids = []
                        all_exact = True
                        for br_oid in branch_commits:
                            br_sig = self._verbatim_patch_cached(git, info, br_oid)
                            if not br_sig:
                                all_exact = False
                                break
                            exact_cand = self._find_verbatim_match_on_line(
                                git,
                                info,
                                br_oid=br_oid,
                                br_sig=br_sig,
                                base_oid=base_oid,
                                line_oid=clean_line,
                            )
                            if not exact_cand:
                                all_exact = False
                                break
                            matched_main_oids.append(exact_cand)
                        if all_exact and matched_main_oids:
                            matched_cherry = True
                            via_oid = matched_main_oids[0]
                            via_subject = _read_commit_subject(git, info, via_oid)

        mt_state: str | None = None
        if matched_cherry:
            # Guard against ambiguous patch hits (e.g. identical JSON blocks or identical lines
            # in different functions): require a clean no-op 3-way merge of base..tip into
            # line_oid. If the merge either adds changes or conflicts, keep the branch open.
            mt_state = _three_way_merge_state(
                git,
                info,
                base_oid=base_oid,
                line_oid=clean_line,
                tip_oid=clean_tip,
                line_tree=line_tree,
            )
            if mt_state != "noop":
                matched_cherry = False

        if matched_cherry:
            result = {"status": "cherry", "viaOid": via_oid, "viaSubject": via_subject}
        else:
            # 2. Zero-diff 3-way merge check: only when branch itself has a real net diff from its base.
            has_diff_code, _ = git.run(
                info.real, "--no-replace-objects", "diff", "--quiet", base_oid, clean_tip, "--", ok=(0, 1, 128)
            )
            if has_diff_code == 1 and (
                mt_state == "noop"
                if mt_state is not None
                else _three_way_merge_is_noop(
                    git,
                    info,
                    base_oid=base_oid,
                    line_oid=clean_line,
                    tip_oid=clean_tip,
                    line_tree=line_tree,
                )
            ):
                via_oid, via_subject = _latest_touching_commit(git, info, base_oid, clean_line, clean_tip)
                result = {"status": "noop_merge", "viaOid": via_oid, "viaSubject": via_subject}

        with self._lock:
            self._put_lru(self._branch_merge_cache, cache_key, result, max_entries=_MAX_BRANCH_MERGE_CACHE)
        return dict(result)

    def _resolve_range_cached(
        self,
        git: _Git,
        info: RepoInfo,
        *,
        oid: str | None = None,
        branch: str | None = None,
        line_ref: str | None = None,
        line_oid: str | None = None,
    ) -> tuple[dict[str, Any], str]:
        """Resolve change range with repo-stamped caching; returns (change_copy, resolved_line_oid)."""
        stamp = repo_stamp(info.git_dir, info.common_dir)
        near = tuple(self._near())
        cache_key = (info.real, stamp, line_ref or "", line_oid or "", oid or "", branch or "", near)
        with self._lock:
            cached = self._range_cache.get(cache_key)
            if cached is not None:
                self._range_cache.move_to_end(cache_key)
                return dict(cached["change"]), str(cached["lineOid"])
        line_rev, _, resolved_line_oid = resolve_line_target(
            git, info, line_ref=line_ref, line_oid=line_oid, strict=True
        )
        line_missing = bool((line_ref or line_oid) and not resolved_line_oid)
        change = resolve_change_range(
            git,
            info,
            oid=oid,
            branch=branch,
            line_rev=line_rev or None,
            merge_line_missing=line_missing,
            near=near,
        )
        with self._lock:
            self._put_lru(self._range_cache, cache_key, {"change": dict(change), "lineOid": resolved_line_oid})
        return dict(change), resolved_line_oid

    def _read_all_files_cached(
        self,
        git: _Git,
        info: RepoInfo,
        *,
        base_oid: str | None,
        head_oid: str,
    ) -> tuple[list[dict[str, Any]], bool]:
        files_key = (info.real, base_oid, head_oid)
        with self._lock:
            cached_files = self._files_cache.get(files_key)
            if cached_files is not None:
                self._files_cache.move_to_end(files_key)
                return cached_files
        all_files, cut = read_change_files_all(git, info, base_oid=base_oid, head_oid=head_oid)
        with self._lock:
            self._put_lru(self._files_cache, files_key, (all_files, cut))
        return all_files, cut

    def read_change_detail(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        oid: str | None = None,
        branch: str | None = None,
        line_ref: str | None = None,
        line_oid: str | None = None,
        former_refs: Iterable[str] = (),
        include_files: bool = True,
    ) -> dict[str, Any]:
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        change, resolved_line_oid = self._resolve_range_cached(
            git,
            info,
            oid=oid,
            branch=branch,
            line_ref=line_ref,
            line_oid=line_oid,
        )
        change["_resolvedLineOid"] = resolved_line_oid
        former_oids = resolve_former_lines(git, info, former_refs) if former_refs else ()
        change["_resolvedFormerLineOids"] = list(former_oids)
        base_oid = change["baseOid"]
        head_oid = change["headOid"]
        if change["kind"] == "branch" and not change.get("merged") and head_oid and former_oids:
            for f_oid in former_oids:
                if _is_ancestor(git, info.real, head_oid, f_oid):
                    change["merged"] = True
                    break

        if include_files:
            all_files, cut = self._read_all_files_cached(git, info, base_oid=base_oid, head_oid=head_oid)
            page_files = all_files[:MAX_FILES]
            has_more = len(all_files) > MAX_FILES
            files_truncated = cut or has_more
            children: list[dict[str, Any]] = []
            if change["kind"] == "merge" and base_oid and change.get("branchTipOid"):
                children = read_child_merges(git, info, base_oid, change["branchTipOid"])
            elif change["kind"] == "branch" and base_oid:
                children = read_child_merges(git, info, base_oid, head_oid)

            change["filesLoaded"] = True
            change["files"] = page_files
            change["filesCount"] = len(all_files)
            change["filesTruncated"] = files_truncated
            change["filesNextCursor"] = str(MAX_FILES) if has_more else None
            change["additions"] = sum(item["additions"] or 0 for item in all_files)
            change["deletions"] = sum(item["deletions"] or 0 for item in all_files)
            change["children"] = children
        else:
            change["filesLoaded"] = False
            change["files"] = []
            change["filesCount"] = None
            change["filesTruncated"] = False
            change["filesNextCursor"] = None
            change["additions"] = None
            change["deletions"] = None
            change["children"] = []

        near = self._near()
        change["release"] = read_release(git, info, near[0], head_oid) if near else None
        return change

    def read_change_files_bundle(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        oid: str | None = None,
        branch: str | None = None,
        base_oid: str | None = None,
        head_oid: str | None = None,
        has_base_oid: bool = False,
        line_ref: str | None = None,
        line_oid: str | None = None,
        cursor: str | None = None,
    ) -> dict[str, Any]:
        """Read files, counts, child merges, and change range for the second phase of ChangeDetail."""
        offset = 0
        if cursor is not None:
            clean_c = cursor.strip()
            if not clean_c.isdigit():
                raise ValueError("cursor is not valid")
            offset = int(clean_c)
        expected_head = validate_oid(head_oid) if head_oid is not None else None
        expected_base = validate_oid(base_oid) if base_oid else None
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        change, resolved_line_oid = self._resolve_range_cached(
            git,
            info,
            oid=oid,
            branch=branch,
            line_ref=line_ref,
            line_oid=line_oid,
        )
        change["_resolvedLineOid"] = resolved_line_oid
        live_base_oid = change["baseOid"]
        live_head_oid = change["headOid"]

        head_mismatch = expected_head is not None and live_head_oid != expected_head
        base_mismatch = has_base_oid and (live_base_oid or None) != expected_base
        if head_mismatch or base_mismatch:
            return {
                "changeKey": change["changeKey"],
                "headOid": live_head_oid,
                "baseOid": live_base_oid,
                "filesLoaded": False,
                "files": [],
                "filesCount": 0,
                "filesTruncated": False,
                "nextCursor": None,
                "additions": 0,
                "deletions": 0,
                "children": [],
                "_rawChange": change,
                "_stale": True,
            }

        all_files, cut = self._read_all_files_cached(
            git, info, base_oid=live_base_oid, head_oid=live_head_oid
        )
        page_files = all_files[offset : offset + MAX_FILES]
        has_more = len(all_files) > offset + MAX_FILES
        children: list[dict[str, Any]] = []
        if offset == 0:
            if change["kind"] == "merge" and live_base_oid and change.get("branchTipOid"):
                children = read_child_merges(git, info, live_base_oid, change["branchTipOid"])
            elif change["kind"] == "branch" and live_base_oid:
                children = read_child_merges(git, info, live_base_oid, live_head_oid)
        return {
            "changeKey": change["changeKey"],
            "headOid": live_head_oid,
            "baseOid": live_base_oid,
            "filesLoaded": True,
            "files": page_files,
            "filesCount": len(all_files),
            "filesTruncated": cut or has_more,
            "nextCursor": str(offset + MAX_FILES) if has_more else None,
            "additions": sum(item["additions"] or 0 for item in all_files),
            "deletions": sum(item["deletions"] or 0 for item in all_files),
            "children": children,
            "_rawChange": change,
        }

    def head_of(self, real: str, target: str, *, branch: bool) -> str | None:
        rev = f"refs/heads/{target}" if branch else target
        code, raw = _Git().run(real, "rev-parse", "--verify", "--quiet", f"{rev}^{{commit}}", ok=(0, 1, 128))
        head = raw.decode("ascii", "replace").strip()
        return head if code == 0 and _OID_RE.fullmatch(head) else None

    def newer_commits(self, real: str, head_oid: str, *, than: str, or_since_ms: int) -> int:
        """How many commits came after ``than``; where that is not known, after a moment."""
        if not _OID_RE.fullmatch(head_oid) or than == head_oid:
            return 0
        if _OID_RE.fullmatch(than):
            span = [f"{than}..{head_oid}"]
        elif or_since_ms > 0:
            span = [f"--since={or_since_ms // 1000}", "--max-count=500", head_oid]
        else:
            return 0
        code, raw = _Git().run(real, "--no-replace-objects", "rev-list", "--count", "--no-merges", *span, ok=(0, 128))
        return int(raw.decode("ascii", "replace").strip() or 0) if code == 0 else 0

    def read_change_diff(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        oid: str | None = None,
        branch: str | None = None,
        base_oid: str | None = None,
        head_oid: str | None = None,
        has_base_oid: bool = False,
        path: str | None = None,
        line_ref: str | None = None,
        line_oid: str | None = None,
    ) -> dict[str, Any]:
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        pinned_head: str | None = None
        pinned_base: str | None = None
        if head_oid is not None:
            clean_h = validate_oid(head_oid)
            h_code, h_raw = git.run(
                info.real, "rev-parse", "--verify", "--quiet", f"{clean_h}^{{commit}}", ok=(0, 1, 128)
            )
            if h_code != 0 or not h_raw.strip():
                raise ValueError("Commit unavailable")
            pinned_head = h_raw.decode("ascii").strip()
        if has_base_oid:
            if base_oid:
                clean_b = validate_oid(base_oid)
                b_code, b_raw = git.run(
                    info.real, "rev-parse", "--verify", "--quiet", f"{clean_b}^{{commit}}", ok=(0, 1, 128)
                )
                if b_code != 0 or not b_raw.strip():
                    raise ValueError("Base commit unavailable")
                pinned_base = b_raw.decode("ascii").strip()
            else:
                pinned_base = None

        if pinned_head is not None and has_base_oid:
            if branch is not None:
                change_key = f"{info.id}:branch:{validate_branch(branch)}"
            else:
                change, _ = self._resolve_range_cached(
                    git,
                    info,
                    oid=oid or pinned_head,
                    branch=None,
                    line_ref=line_ref,
                    line_oid=line_oid,
                )
                change_key = change["changeKey"]
            eff_base_oid = pinned_base
            eff_head_oid = pinned_head
        else:
            change, _ = self._resolve_range_cached(
                git,
                info,
                oid=pinned_head or oid,
                branch=branch,
                line_ref=line_ref,
                line_oid=line_oid,
            )
            change_key = change["changeKey"]
            eff_base_oid = pinned_base if has_base_oid else change["baseOid"]
            eff_head_oid = pinned_head or change["headOid"]

        if path is not None:
            clean_path = validate_rel_path(path)
            diff_key = (info.real, eff_base_oid, eff_head_oid, clean_path)
            with self._lock:
                cached = self._diff_cache.get(diff_key)
            if cached is not None:
                return {
                    "changeKey": change_key,
                    "baseOid": eff_base_oid,
                    "headOid": eff_head_oid,
                    "files": [cached],
                    "truncated": cached["truncated"],
                }
            parsed = read_file_diff(git, info, base_oid=eff_base_oid, head_oid=eff_head_oid, path=clean_path)
            with self._lock:
                self._put_lru(self._diff_cache, diff_key, parsed)
            return {
                "changeKey": change_key,
                "baseOid": eff_base_oid,
                "headOid": eff_head_oid,
                "files": [parsed],
                "truncated": parsed["truncated"],
            }

        all_files, cut = self._read_all_files_cached(git, info, base_oid=eff_base_oid, head_oid=eff_head_oid)
        files = all_files[:MAX_FILES]
        files_truncated = cut or len(all_files) > MAX_FILES
        rendered: list[dict[str, Any]] = []
        any_cut = files_truncated
        for entry in files[:12]:
            if entry["binary"]:
                rendered.append({
                    "path": entry["path"],
                    "name": entry["name"],
                    "directory": entry["directory"],
                    "isTest": entry["isTest"],
                    "binary": True,
                    "hunks": [],
                    "movedLines": 0,
                    "truncated": False,
                })
                continue
            diff_key = (info.real, eff_base_oid, eff_head_oid, entry["path"])
            with self._lock:
                cached = self._diff_cache.get(diff_key)
            if cached is None:
                cached = read_file_diff(git, info, base_oid=eff_base_oid, head_oid=eff_head_oid, path=entry["path"])
                with self._lock:
                    self._put_lru(self._diff_cache, diff_key, cached)
            rendered.append(cached)
            any_cut = any_cut or cached["truncated"]
        return {
            "changeKey": change_key,
            "baseOid": eff_base_oid,
            "headOid": eff_head_oid,
            "files": rendered,
            "truncated": any_cut or len(files) > 12,
        }

    def read_commit_window_detail(
        self,
        repo_id: str,
        label: str,
        real: str,
        *,
        oid: str,
        line_ref: str | None = None,
        line_oid: str | None = None,
        installed_commit: str | None = None,
        eager_files: int = 24,
    ) -> dict[str, Any] | None:
        """Read one commit's metadata, sorted files/diffs, and containing change (if any)."""
        clean_oid = validate_oid(oid)
        git = _Git()
        info = self.repo_info(repo_id, label, real, git=git)
        rev_code, rev_raw = git.run(
            info.real, "rev-parse", "--verify", "--quiet", f"{clean_oid}^{{commit}}", ok=(0, 1, 128)
        )
        if rev_code != 0 or not rev_raw.strip():
            return None
        full_oid = rev_raw.decode("ascii").strip()

        _, meta_raw = git.run(
            info.real,
            "--no-replace-objects",
            "log",
            "-1",
            "--format=%H%x00%P%x00%at%x00%ct%x00%s%x00%b",
            full_oid,
            "--",
        )
        parts = meta_raw.decode("utf-8", "replace").split("\x00", 5)
        parents = [p for p in (parts[1].strip().split() if len(parts) > 1 else []) if _OID_RE.fullmatch(p)]
        base_oid = parents[0] if parents else None
        author_ms = int(parts[2]) * 1000 if len(parts) > 2 and parts[2].strip().isdigit() else 0
        commit_ms = int(parts[3]) * 1000 if len(parts) > 3 and parts[3].strip().isdigit() else author_ms
        subject = _clean_text(parts[4] if len(parts) > 4 else "", 300)
        body = _clean_text(parts[5] if len(parts) > 5 else "", 4000)

        all_files, cut = self._read_all_files_cached(git, info, base_oid=base_oid, head_oid=full_oid)
        raw_files = all_files[:MAX_FILES]
        files_truncated = cut or len(all_files) > MAX_FILES

        # Non-test files first, test files last (matching the commit window layout).
        files = sorted(raw_files, key=lambda f: (bool(f["isTest"]), str(f["name"]).lower(), str(f["path"]).lower()))
        diffs: list[dict[str, Any]] = []
        any_cut = files_truncated
        for entry in files[:eager_files]:
            if entry["binary"]:
                diffs.append({
                    "path": entry["path"],
                    "name": entry["name"],
                    "directory": entry["directory"],
                    "isTest": entry["isTest"],
                    "binary": True,
                    "hunks": [],
                    "movedLines": 0,
                    "truncated": False,
                })
                continue
            diff_key = (info.real, base_oid, full_oid, entry["path"])
            with self._lock:
                cached = self._diff_cache.get(diff_key)
            if cached is None:
                cached = read_file_diff(git, info, base_oid=base_oid, head_oid=full_oid, path=entry["path"])
                with self._lock:
                    self._put_lru(self._diff_cache, diff_key, cached)
            diffs.append(cached)
            any_cut = any_cut or bool(cached.get("truncated"))

        # Check whether the running Lens build's own commit exists in this repository.
        # Only then can we honestly state "Released" / "Not released yet".
        verified_installed: str | None = None
        if installed_commit and _OID_RE.fullmatch(installed_commit):
            inst_code, inst_raw = git.run(
                info.real,
                "rev-parse",
                "--verify",
                "--quiet",
                f"{installed_commit}^{{commit}}",
                ok=(0, 1, 128),
            )
            if inst_code == 0 and inst_raw.strip():
                verified_installed = inst_raw.decode("ascii").strip()

        # Locate the containing Change (first-parent merge on the line, or an unmerged branch).
        part_of: dict[str, Any] | None = None
        effective_line_oid = line_oid or (verified_installed if not line_ref else None)
        line_rev, line_branch, resolved_line_oid = resolve_line_target(
            git, info, line_ref=line_ref, line_oid=effective_line_oid
        )
        enclosing: dict[str, str | None] = {}
        if resolved_line_oid:
            enclosing, _ = self._line_merge_map(git, info.real, resolved_line_oid)

        in_your_lens: bool | None = None
        if verified_installed is not None:
            if verified_installed == resolved_line_oid:
                in_your_lens = full_oid in enclosing
            else:
                anc_code, _ = git.run(
                    info.real,
                    "merge-base",
                    "--is-ancestor",
                    full_oid,
                    verified_installed,
                    ok=(0, 1),
                )
                in_your_lens = anc_code == 0

        enclosing_merge = enclosing.get(full_oid)
        if enclosing_merge:
            merge_rec = self._read_merge_cached(git, info, enclosing_merge)
            if merge_rec is not None:
                part_of = {
                    "kind": "merge",
                    "changeKey": f"{info.id}:merge:{enclosing_merge}",
                    "repoId": info.id,
                    "oid": enclosing_merge,
                    "branch": None,
                    "merged": True,
                    "subject": merge_rec["subject"],
                    "body": merge_rec.get("body") or "",
                    "inYourLens": in_your_lens,
                }
        elif full_oid not in enclosing:
            b_code, b_raw = git.run(
                info.real,
                "for-each-ref",
                f"--contains={full_oid}",
                "--format=%(refname:short)%00%(objectname)%00%(subject)",
                "refs/heads",
                ok=(0, 1, 128),
            )
            if b_code == 0 and b_raw:
                skip_branches = {b for b in (line_branch, info.default_branch) if b}
                for row in b_raw.decode("utf-8", "replace").splitlines():
                    cols = row.split("\x00", 2)
                    if len(cols) < 3:
                        continue
                    b_name, b_tip, b_subj = cols[0].strip(), cols[1].strip(), _clean_text(cols[2], 300)
                    if not b_name or b_name in skip_branches or not _OID_RE.fullmatch(b_tip):
                        continue
                    part_of = {
                        "kind": "branch",
                        "changeKey": f"{info.id}:branch:{b_name}",
                        "repoId": info.id,
                        "oid": b_tip,
                        "branch": b_name,
                        "merged": False,
                        "subject": b_subj or b_name,
                        "inYourLens": in_your_lens,
                    }
                    break

        return {
            "repoId": info.id,
            "repoLabel": info.label,
            "repoPath": info.real,
            "oid": full_oid,
            "shortOid": full_oid[:8],
            "baseOid": base_oid,
            "subject": subject,
            "body": body,
            "committedAt": author_ms or commit_ms,
            "files": files,
            "diffs": diffs,
            "filesCount": len(files),
            "filesTruncated": files_truncated,
            "truncated": any_cut or len(files) > eager_files,
            "additions": sum(item["additions"] or 0 for item in files),
            "deletions": sum(item["deletions"] or 0 for item in files),
            "partOf": part_of,
        }
