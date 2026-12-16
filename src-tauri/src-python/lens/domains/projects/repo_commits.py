"""C44 read-only commit citations in C45 pages, independent of page history."""
from __future__ import annotations

import logging
import os
import re
import subprocess
import time
from collections import OrderedDict
from threading import Lock, Timer

from lens.schemas.projects import (
    ProjectChangedFile, ProjectCommit, ProjectCommitPreview, ProjectCommitsResult,
    ProjectReadCommitArgs, ProjectResolveCommitsArgs,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

from ._helpers import _read_project, _validate_project_id
from .repo_branches import (
    GIT_TIMEOUT_S, _GIT_OPTIONS, _Git, _GitFailed, LinkedWorkspace, RepoBranchesError,
    git_environment, linked_workspaces,
)

_OID = re.compile(r"(?:[a-f0-9]{40}|[a-f0-9]{64})")
_METADATA: OrderedDict[tuple[str, str], tuple[str, str]] = OrderedDict()
_LOCK = Lock()
_FILE_LIMIT = 60
_DIFF_BYTES = 12 * 1024
logger = logging.getLogger(__name__)


def _repos(project_id: str, repo_filter: str | None = None) -> list[LinkedWorkspace]:
    if _read_project(_validate_project_id(project_id)) is None:
        raise ValueError("Project unavailable")
    with _connect_ui_cache_db() as conn:
        repos = [
            repo for repo in linked_workspaces(conn, project_id)
            if repo.kind == "repo" and os.path.isabs(repo.path)
            and os.path.lexists(os.path.join(repo.real, ".git"))
        ]
    if not repo_filter:
        return repos
    needle = repo_filter.strip().lower()
    return [
        repo for repo in repos
        if repo.id == repo_filter
        or (repo.label or "").strip().lower() == needle
        or os.path.basename(repo.real).lower() == needle
    ]


def _objects(git: _Git, repo: LinkedWorkspace, prefixes: list[str]) -> set[str]:
    # Ask Git about all object types, before excluding blobs, trees and tags.
    # A blob colliding with a commit must also leave the prefix unresolved.
    _, raw = git.run(repo.real, "--no-replace-objects", "rev-parse", "--show-toplevel",
                     *("--disambiguate=" + prefix for prefix in prefixes))
    top, _, output = raw.partition(b"\n")
    if not top or os.path.realpath(os.fsdecode(top)) != repo.real:
        raise ValueError("Linked repository unavailable")
    oids = set(output.decode("ascii").splitlines())
    if not all(_OID.fullmatch(oid) for oid in oids):
        raise ValueError("Invalid repository response")
    return oids


def _metadata(git: _Git, repo: LinkedWorkspace, oids: set[str]) -> dict[str, tuple[str, str]]:
    with _LOCK:
        result = {oid: _METADATA[repo.real, oid] for oid in oids if (repo.real, oid) in _METADATA}
    missing = oids.difference(result)
    if not missing:
        return result
    # rev-list outputs commits only. An annotated tag may peel to a commit,
    # so require the emitted ID itself to match the originally resolved object.
    _, raw = git.run(repo.real, "--no-replace-objects", "rev-list", "--no-walk=unsorted",
                     "--no-commit-header", "--format=%H%x00%as%x00%s", *sorted(missing), "--")
    for line in raw.split(b"\n"):
        if not line:
            continue
        oid, date, subject = line.decode("utf-8", "replace").split("\x00", 2)
        if oid in missing and re.fullmatch(r"\d{4}-\d\d-\d\d", date):
            result[oid] = (date, "".join(c for c in subject[:400] if c.isprintable()))
    with _LOCK:
        for oid, value in result.items():
            _METADATA[repo.real, oid] = value
            _METADATA.move_to_end((repo.real, oid))
        while len(_METADATA) > 1024:
            _METADATA.popitem(last=False)
    return result


def _row(repo: LinkedWorkspace, prefix: str, oid: str, meta: tuple[str, str]) -> ProjectCommit:
    return ProjectCommit(prefix=prefix, oid=oid, repo=(repo.label or os.path.basename(repo.real))[:160],
                         resource_id=repo.id, date=meta[0], subject=meta[1])


def resolve_commits(body: ProjectResolveCommitsArgs) -> ProjectCommitsResult:
    prefixes = list(dict.fromkeys(prefix.lower() for prefix in body.prefixes))
    empty = ProjectCommitsResult(project_id=body.project_id, commits=[])
    if not prefixes:
        return empty
    try:
        git = _Git()
        locations: dict[str, LinkedWorkspace] = {}
        for repo in _repos(body.project_id, body.repo):
            for oid in _objects(git, repo, prefixes):
                locations.setdefault(oid, repo)
        unique = {}
        for prefix in prefixes:
            matches = [oid for oid in locations if oid.startswith(prefix)]
            if len(matches) == 1:
                unique[prefix] = matches[0]
        metadata = {}
        for repo in {locations[oid].id: locations[oid] for oid in unique.values()}.values():
            metadata.update(_metadata(git, repo, {o for o in unique.values() if locations[o].id == repo.id}))
    except (OSError, ValueError, _GitFailed, RepoBranchesError) as exc:
        # An incomplete probe cannot establish uniqueness.
        logger.warning(
            "[projects.repo_commits.resolve_failed] commit resolution failed project=%s prefixes=%d: %s",
            body.project_id,
            len(prefixes),
            exc,
        )
        return empty
    return ProjectCommitsResult(project_id=body.project_id, commits=[
        _row(locations[oid], prefix, oid, metadata[oid])
        for prefix, oid in unique.items() if oid in metadata
    ])


def _excerpt(git: _Git, repo: LinkedWorkspace, args: list[str], limit: int) -> tuple[bytes, bool]:
    """Read only a prefix of large diffs. Never buffer an entire patch."""
    timeout = min(GIT_TIMEOUT_S, git.deadline - time.monotonic())
    if timeout <= 0:
        raise ValueError("Repository read timed out")
    with subprocess.Popen(
        [git.exe, *_GIT_OPTIONS, "--no-replace-objects", "diff-tree", "--root", "-r",
         "--diff-merges=first-parent", "--no-commit-id", "--no-renames", "--no-color",
         "--no-textconv", "--no-ext-diff", *args, "--"],
        cwd=repo.real, env=git_environment(repo.real), stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as proc:
        timer = Timer(timeout, proc.kill)
        timer.start()
        try:
            assert proc.stdout is not None
            data = proc.stdout.read(limit + 1)
            if len(data) > limit:
                proc.kill()
                return data[:limit], True
            if proc.wait() != 0:
                raise ValueError("Commit changes unavailable")
            return data, False
        finally:
            timer.cancel()


def resolve_commit_exists(project_id: str, sha: str, repo: str | None = None) -> bool:
    """Return True iff `sha` uniquely resolves to a commit in `project_id`'s linked repos."""
    clean_sha = str(sha or "").strip().lower()
    if not re.fullmatch(r"[a-f0-9]{7,40}", clean_sha):
        return False
    clean_repo = str(repo).strip() if repo else None
    result = resolve_commits(
        ProjectResolveCommitsArgs(project_id=project_id, prefixes=[clean_sha], repo=clean_repo)
    )
    return any(row.prefix == clean_sha for row in result.commits)


def read_commit(body: ProjectReadCommitArgs) -> ProjectCommitPreview:
    try:
        git = _Git()
        repo = next((r for r in _repos(body.project_id) if r.id == body.resource_id), None)
        oid = body.oid
        if repo is None or _objects(git, repo, [oid]) != {oid}:
            raise ValueError("Commit unavailable")
        meta = _metadata(git, repo, {oid}).get(oid)
        if meta is None:
            raise ValueError("Commit unavailable")
        stats, truncated = _excerpt(git, repo, ["--numstat", "-z", oid], 65536)
        records = stats.split(b"\0")[:-1]  # drop a partial last entry or trailing empty entry
        files = []
        for record in records[:_FILE_LIMIT]:
            added, removed, path = record.split(b"\t", 2)
            files.append(ProjectChangedFile(path=path.decode("utf-8", "replace"),
                                           additions=None if added == b"-" else int(added),
                                           deletions=None if removed == b"-" else int(removed)))
        patch, cut = _excerpt(git, repo, ["-p", "-U1", oid], _DIFF_BYTES)
        return ProjectCommitPreview(
            project_id=body.project_id, **_row(repo, oid, oid, meta).model_dump(),
            files=files, diff=patch.decode("utf-8", "replace"),
            truncated=truncated or cut or len(records) > _FILE_LIMIT,
        )
    except (OSError, _GitFailed, RepoBranchesError) as exc:
        raise ValueError("Commit unavailable") from exc
