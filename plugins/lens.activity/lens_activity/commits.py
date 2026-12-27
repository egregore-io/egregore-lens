"""The commits of a project's repositories that belong to a ticket. Read only.

A commit belongs to it when its message names the ticket, or when it stands only
on branches named after the ticket. Every read is one bounded git process
of the reader Lens has for linked repositories: no fetch, no lock, no hook.
"""
from __future__ import annotations

import os
import re
from typing import Any

LIMIT = 200
TIMEOUT_S = 3.0
_PREFIX = re.compile(r"^[a-z]+(?:\([^)]*\))?!?:\s+")
_FORMAT = "--format=%H%x00%at%x00%ct%x00%s"


def _named(number: int) -> str:
    return rf"(^|[^A-Za-z0-9])[Tt]-?{number}([^A-Za-z0-9]|$)"


def plain(subject: str, number: int) -> str:
    """The words of the message, without what the ticket's page says already."""
    text = re.sub(rf"\s*\(T-?{number}\)\s*$", "", subject, flags=re.IGNORECASE)
    text = _PREFIX.sub("", text).strip() or subject.strip()
    text = "".join(ch if ch.isprintable() else " " for ch in text)[:400]
    return text[:1].upper() + text[1:]


def _log(git: Any, root: str, *args: str) -> list[list[str]]:
    _, raw = git.run(root, "--no-replace-objects", "log", "--no-merges", "--no-color", f"--max-count={LIMIT}",
                     _FORMAT, *args, timeout=TIMEOUT_S)
    return [row for line in raw.decode("utf-8", "replace").split("\n") if len(row := line.split("\0", 3)) == 4]


def of_repository(git: Any, root: str, number: int) -> dict[tuple[str, str], list[str]]:
    """Newest copy of each change: the same author time and message on several branches is one change."""
    rows = _log(git, root, "--branches", "--extended-regexp", f"--grep={_named(number)}", "--")
    _, raw = git.run(root, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads", timeout=TIMEOUT_S)
    own = [name for name in raw.decode("utf-8", "replace").split("\n") if re.search(_named(number), name)]
    # A branch name with a glob character would hide other branches: git does not allow one.
    if own:
        rows += _log(git, root, *(f"refs/heads/{name}" for name in own), "--not",
                     *(f"--exclude={name}" for name in own), "--branches", "--")
    found: dict[tuple[str, str], list[str]] = {}
    for row in rows:
        key = (row[1], row[3])
        if key not in found or int(row[2]) > int(found[key][2]):
            found[key] = row
    return found


def of_ticket(project_id: str, number: int) -> dict[str, Any]:
    """``commits`` is None for a project without a repository."""
    from lens.domains.projects.repo_commits import _repos
    from lens.domains.projects.repo_branches import RepoBranchesError, _Git, _GitFailed

    try:
        repos = _repos(project_id) if project_id else []
    except ValueError:
        repos = []
    if not repos:
        return {"commits": None, "more": False}
    found: dict[tuple[str, str], dict[str, Any]] = {}
    failed = 0
    git = _Git()
    for repo in repos:
        try:
            rows = of_repository(git, repo.real, number)
        except (_GitFailed, RepoBranchesError, OSError):
            failed += 1
            continue
        for key, (oid, at, _, subject) in rows.items():
            found.setdefault(key, {"oid": oid, "at": int(at) * 1000, "text": plain(subject, number),
                                   "repo": repo.label or os.path.basename(repo.real)})
    if failed == len(repos):
        raise RuntimeError("Lens could not read the repository")
    rows = sorted(found.values(), key=lambda row: (-row["at"], row["oid"]))
    return {"commits": rows[:LIMIT], "more": len(rows) > LIMIT, "incomplete": failed > 0}
