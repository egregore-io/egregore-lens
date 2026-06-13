from lens.schemas import (
    Project,
    ProjectConciergeSessionArgs,
    ProjectDashboardLayoutResult,
    ProjectDoc,
    ProjectDocIndexResult,
    ProjectDocPromoteArgs,
    ProjectDocReadArgs,
    ProjectDocsListArgs,
    ProjectDocsListResult,
    ProjectDocSummary,
    ProjectDocWriteArgs,
    ProjectGitChange,
    ProjectGitChangesArgs,
    ProjectGitChangesResult,
    ProjectPlanComment,
    ProjectPlanCommentAddArgs,
    ProjectPlanCommentReply,
    ProjectPlanCommentReplyArgs,
    ProjectPlanCommentResolveArgs,
    ProjectPlanCommentsGetArgs,
    ProjectPlanCommentsResult,
    ProjectStatusDigestArgs,
    ProjectStatusDigestResult,
    ProjectWorkspaceArgs,
    ProjectWorkspaceResult,
    SessionMeta,
)
from lens.scaffold_cache import _connect_ui_cache_db, _validate_cache_session_id
from lens.session_manifest import ensure_manifest
from lens import appspace, bridge_stores, runtime_registry
from lens.log_bridge import install_frontend_log_handler
from lens.bridge_events import emit_change

_PROJECT_DOC_KINDS = {
    "plans",
    "docs",
    "reports",
    "inbox",
    "artifacts",
}

_PROJECT_DOC_INDEX_KINDS = {"plans", "docs", "reports"}
_PROJECT_COMMENT_KINDS = {"plans", "code"}
_PROJECT_SESSION_INTERNAL_SUBDIRS = ("plans", "reports", "scripts", "logs")
_PROJECT_DASHBOARD_LAYOUT_SCHEMA = "lens.projects.dashboard-layout.v1"
_PROJECT_PLAN_COMMENTS_SCHEMA = "lens.project_doc_comments.v1"
_PROJECT_PLAN_COMMENT_NOTIFICATIONS_SCHEMA = "lens.project_plan_comment_notifications.v1"
_IMPECCABLE_CRITIQUE_SLUG_PREFIX = "impeccable-critique-"
_PROJECT_GIT_DIFF_CHAR_LIMIT = 120_000
_PROJECT_GIT_UNTRACKED_DIFF_LINE_LIMIT = 500


def _slugify_project_doc_slug(value: str) -> str:
    raw = str(value or "").strip()
    if raw.endswith(".md"):
        raw = raw[:-3]
    slug = "".join(ch.lower() if ch.isalnum() else "-" for ch in raw)
    slug = "-".join(part for part in slug.split("-") if part)
    if not slug:
        raise RuntimeError("project document slug cannot be empty")
    if len(slug) > 120:
        slug = slug[:120].rstrip("-")
    return slug


def _validate_project_doc_kind(kind: str) -> str:
    cleaned = str(kind or "").strip().lower()
    if cleaned not in _PROJECT_DOC_KINDS:
        raise RuntimeError(f"unsupported project document kind: {kind}")
    return cleaned


def _validate_project_comment_kind(kind: str) -> str:
    cleaned = str(kind or "").strip().lower()
    if cleaned not in _PROJECT_COMMENT_KINDS:
        raise RuntimeError(f"unsupported project comment kind: {kind}")
    return cleaned


def _project_doc_dir(project_id: str, kind: str) -> Path:
    project_id = _validate_project_id(project_id)
    kind = _validate_project_doc_kind(kind)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    target = _project_internal_workspace_dir(project.id) / kind
    target.mkdir(parents=True, exist_ok=True)
    return target


def _project_doc_path(project_id: str, kind: str, slug: str) -> Path:
    return _project_doc_dir(project_id, kind) / f"{_slugify_project_doc_slug(slug)}.md"


def _available_project_doc_path(project_id: str, kind: str, slug: str) -> tuple[str, Path]:
    base_slug = _slugify_project_doc_slug(slug)
    candidate_slug = base_slug
    index = 2
    while True:
        path = _project_doc_path(project_id, kind, candidate_slug)
        if not path.exists():
            return candidate_slug, path
        candidate_slug = f"{base_slug}-{index}"
        index += 1


def _project_dashboard_layout_path(project_id: str) -> Path:
    project_id = _validate_project_id(project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    ui_dir = _project_internal_workspace_dir(project.id) / "ui"
    ui_dir.mkdir(parents=True, exist_ok=True)
    return ui_dir / "dashboard.json"


def _project_dashboard_layout_payload(project_id: str) -> ProjectDashboardLayoutResult:
    path = _project_dashboard_layout_path(project_id)
    content: dict[str, Any] = {}
    updated_at: int | None = None
    if path.exists():
        try:
            decoded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(decoded, dict):
                content = decoded
            updated_at = int(path.stat().st_mtime * 1000)
        except Exception:
            logger.exception("[projects] failed to read dashboard layout %s", path)
            content = {}
            updated_at = int(path.stat().st_mtime * 1000)
    return ProjectDashboardLayoutResult(
        project_id=_validate_project_id(project_id),
        path=str(path.resolve(strict=False)),
        content=content,
        updated_at=updated_at,
    )


def _normalize_dashboard_layout_content(value: Any) -> dict[str, Any]:
    content = dict(value or {}) if isinstance(value, dict) else {}
    content.setdefault("schema", _PROJECT_DASHBOARD_LAYOUT_SCHEMA)
    if "layout" not in content or not isinstance(content.get("layout"), list):
        content["layout"] = []
    return content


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


_PROJECT_GIT_SESSION_REFS_FILE = "coding_git_refs.json"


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
    session_dir = appspace.SESSIONS_ROOT / session_id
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
    session_dir = appspace.SESSIONS_ROOT / session_id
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


def _project_plan_comments_path(project_id: str, kind: str, slug: str) -> Path:
    kind = _validate_project_comment_kind(kind)
    if kind == "plans":
        comments_dir = _project_doc_dir(project_id, "plans") / ".comments"
    else:
        project_id = _validate_project_id(project_id)
        project = _read_project(project_id)
        if project is None:
            raise RuntimeError(f"project not found: {project_id}")
        _ensure_project_internal_workspace(project.id, project.name)
        comments_dir = _project_internal_workspace_dir(project.id) / "code-comments"
    comments_dir.mkdir(parents=True, exist_ok=True)
    return comments_dir / f"{_slugify_project_doc_slug(slug)}.json"


def _project_plan_comment_notifications_path(project_id: str) -> Path:
    comments_dir = _project_doc_dir(project_id, "plans") / ".comments"
    comments_dir.mkdir(parents=True, exist_ok=True)
    return comments_dir / ".pending-notifications.json"


def _project_plan_comments_payload(
    project_id: str,
    kind: str,
    slug: str,
) -> ProjectPlanCommentsResult:
    project_id = _validate_project_id(project_id)
    kind = _validate_project_comment_kind(kind)
    slug = _slugify_project_doc_slug(slug)
    path = _project_plan_comments_path(project_id, kind, slug)
    payload: dict[str, Any] = {}
    if path.exists():
        try:
            decoded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(decoded, dict):
                payload = decoded
        except Exception:
            logger.warning("[projects] ignoring malformed comments file %s", path)

    comments: list[ProjectPlanComment] = []
    for raw in payload.get("comments", []):
        if not isinstance(raw, dict):
            continue
        try:
            comments.append(ProjectPlanComment.model_validate(raw))
        except Exception:
            logger.warning("[projects] dropping malformed comment in %s", path)
    raw_round = payload.get("round")
    try:
        current_round = max(1, int(raw_round))
    except Exception:
        current_round = max([1, *[comment.round for comment in comments]])
    return ProjectPlanCommentsResult(
        project_id=project_id,
        kind=kind,
        slug=slug,
        path=str(path.resolve(strict=False)),
        round=current_round,
        comments=comments,
        open_count=sum(1 for comment in comments if not comment.resolved),
    )


def _write_project_plan_comments_payload(
    result: ProjectPlanCommentsResult,
) -> ProjectPlanCommentsResult:
    path = Path(result.path)
    path.parent.mkdir(parents=True, exist_ok=True)
    content = {
        "schema": _PROJECT_PLAN_COMMENTS_SCHEMA,
        "project_id": result.project_id,
        "kind": result.kind,
        "slug": result.slug,
        "round": result.round,
        "comments": [comment.model_dump() for comment in result.comments],
        "updated_at": int(time.time() * 1000),
    }
    path.write_text(json.dumps(content, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return _project_plan_comments_payload(result.project_id, result.kind, result.slug)


def _comment_round(body_round: int | None, fallback: int) -> int:
    try:
        value = int(body_round) if body_round is not None else int(fallback)
    except Exception:
        value = fallback
    return max(1, value)


def _find_project_plan_comment(
    comments: list[ProjectPlanComment],
    comment_id: str,
) -> ProjectPlanComment:
    for comment in comments:
        if comment.id == comment_id:
            return comment
    raise RuntimeError(f"plan comment not found: {comment_id}")


def _runtime_session(runtime: Any) -> Any | None:
    runner = getattr(runtime, "runner", None)
    session = getattr(runner, "_session", None)
    if session is not None and callable(getattr(session, "notify", None)):
        return session
    wrapper = getattr(runtime, "agent", None)
    agent = getattr(wrapper, "_agent", wrapper)
    session = getattr(agent, "_session", None)
    if session is not None and callable(getattr(session, "notify", None)):
        return session
    return None


def _resolve_project_plan_comment_owner_session(
    project_id: str,
    owner: str,
) -> tuple[str, Any, Any] | None:
    target = _normalize_comment_owner_identity(owner)
    if not target:
        return None
    registry = runtime_registry._runtime_registry
    items = getattr(registry, "items", None)
    if not callable(items):
        return None
    for session_id, runtime in list(items()):
        if _session_project_id(str(session_id)) != project_id:
            continue
        runtime_profile = _normalize_comment_owner_identity(
            getattr(runtime, "profile_id", None)
        )
        if target not in {runtime_profile, _normalize_comment_owner_identity(session_id)}:
            continue
        session = _runtime_session(runtime)
        if session is not None:
            return str(session_id), runtime, session
    return None


def _resolve_project_comment_session(
    project_id: str,
    session_id: str | None,
) -> tuple[str, Any, Any] | None:
    target_session_id = str(session_id or "").strip()
    if not target_session_id:
        return None
    if _session_project_id(target_session_id) != project_id:
        return None
    registry = runtime_registry._runtime_registry
    runtime = registry.get(target_session_id) if hasattr(registry, "get") else None
    if runtime is None:
        return None
    session = _runtime_session(runtime)
    if session is None:
        return None
    return target_session_id, runtime, session


def _code_comment_anchor_details(anchor: str) -> dict[str, Any]:
    try:
        decoded = json.loads(anchor or "{}")
    except Exception:
        return {}
    return decoded if isinstance(decoded, dict) else {}


def _project_plan_comment_notification_message(
    *,
    event: str,
    kind: str,
    project_id: str,
    slug: str,
    owner: str,
    comment: ProjectPlanComment,
) -> str:
    if kind == "code":
        details = _code_comment_anchor_details(comment.anchor)
        file_path = str(details.get("file") or slug)
        line = details.get("line")
        line_text = f":{line}" if line else ""
        verb = "New code comment" if event == "created" else "Code comment reply"
        quote = f"\nQuote: {comment.quote}" if comment.quote else ""
        return (
            f"{verb} for {file_path}{line_text}. Project: {project_id}. "
            f"Comment id: {comment.id}. Session: {owner}.{quote}\n"
            f"Comment: {comment.body}\n"
            "Reply with the plan_comment_reply tool when ready."
        )
    verb = "New plan comment" if event == "created" else "Plan comment reply"
    quote = f"\nQuote: {comment.quote}" if comment.quote else ""
    return (
        f"{verb} for {slug}. Project: {project_id}. "
        f"Comment id: {comment.id}. Owner: {owner}.{quote}\n"
        f"Comment: {comment.body}\n"
        "Reply with the plan_comment_reply tool when ready."
    )


def _read_project_plan_comment_notifications(project_id: str) -> list[dict[str, Any]]:
    path = _project_plan_comment_notifications_path(project_id)
    if not path.exists():
        return []
    try:
        decoded = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        logger.warning("[projects] ignoring malformed pending comment notifications %s", path)
        return []
    raw_items = decoded.get("notifications") if isinstance(decoded, dict) else []
    return [item for item in raw_items if isinstance(item, dict)]


def _write_project_plan_comment_notifications(
    project_id: str,
    notifications: list[dict[str, Any]],
) -> None:
    path = _project_plan_comment_notifications_path(project_id)
    if not notifications:
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        return
    payload = {
        "schema": _PROJECT_PLAN_COMMENT_NOTIFICATIONS_SCHEMA,
        "project_id": project_id,
        "notifications": notifications,
        "updated_at": int(time.time() * 1000),
    }
    path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _enqueue_project_plan_comment_notification(
    *,
    project_id: str,
    kind: str = "plans",
    slug: str,
    owner: str,
    event: str,
    comment: ProjectPlanComment,
    message: str,
) -> None:
    notifications = _read_project_plan_comment_notifications(project_id)
    notifications.append({
        "id": uuid.uuid4().hex,
        "project_id": project_id,
        "kind": kind,
        "slug": slug,
        "owner": owner,
        "event": event,
        "comment_id": comment.id,
        "message": message,
        "created_at": int(time.time() * 1000),
    })
    _write_project_plan_comment_notifications(project_id, notifications)


def _deliver_project_plan_comment_notification(
    *,
    project_id: str,
    kind: str = "plans",
    slug: str,
    owner: str,
    event: str,
    comment: ProjectPlanComment,
) -> bool:
    message = _project_plan_comment_notification_message(
        event=event,
        kind=kind,
        project_id=project_id,
        slug=slug,
        owner=owner,
        comment=comment,
    )
    resolved = _resolve_project_plan_comment_owner_session(project_id, owner)
    if resolved is None:
        _enqueue_project_plan_comment_notification(
            project_id=project_id,
            kind=kind,
            slug=slug,
            owner=owner,
            event=event,
            comment=comment,
            message=message,
        )
        return False
    target_session_id, _runtime, session = resolved
    session.notify(
        message,
        source="plan_comments",
        level="info",
        priority="later",
    )
    logger.info(
        "[projects] notified plan comment owner=%s session=%s comment=%s",
        owner,
        target_session_id,
        comment.id,
    )
    return True


def _flush_project_plan_comment_notifications(
    project_id: str,
    owner: str | None = None,
) -> int:
    notifications = _read_project_plan_comment_notifications(project_id)
    if not notifications:
        return 0
    delivered = 0
    remaining: list[dict[str, Any]] = []
    owner_filter = _normalize_comment_owner_identity(owner)
    for item in notifications:
        item_owner = str(item.get("owner") or "")
        if owner_filter and _normalize_comment_owner_identity(item_owner) != owner_filter:
            remaining.append(item)
            continue
        resolved = _resolve_project_plan_comment_owner_session(project_id, item_owner)
        if resolved is None:
            remaining.append(item)
            continue
        _target_session_id, _runtime, session = resolved
        session.notify(
            str(item.get("message") or ""),
            source="plan_comments",
            level="info",
            priority="later",
        )
        delivered += 1
    _write_project_plan_comment_notifications(project_id, remaining)
    return delivered


def _route_project_plan_comment_notification(
    result: ProjectPlanCommentsResult,
    comment: ProjectPlanComment,
    event: str,
    session_id: str | None = None,
) -> None:
    if result.kind == "code":
        resolved = _resolve_project_comment_session(result.project_id, session_id)
        if resolved is None:
            _enqueue_project_plan_comment_notification(
                project_id=result.project_id,
                kind=result.kind,
                slug=result.slug,
                owner=str(session_id or ""),
                event=event,
                comment=comment,
                message=_project_plan_comment_notification_message(
                    event=event,
                    kind=result.kind,
                    project_id=result.project_id,
                    slug=result.slug,
                    owner=str(session_id or ""),
                    comment=comment,
                ),
            )
            return
        target_session_id, _runtime, session = resolved
        session.notify(
            _project_plan_comment_notification_message(
                event=event,
                kind=result.kind,
                project_id=result.project_id,
                slug=result.slug,
                owner=target_session_id,
                comment=comment,
            ),
            source="plan_comments",
            level="info",
            priority="later",
        )
        return
    if result.kind != "plans":
        return
    try:
        doc = _project_doc_from_path(
            result.project_id,
            "plans",
            _project_doc_path(result.project_id, "plans", result.slug),
        )
    except Exception:
        logger.debug("[projects] cannot route comment for missing plan %s", result.slug)
        return
    owner = str(doc.owner or "").strip()
    if not owner:
        return
    _deliver_project_plan_comment_notification(
        project_id=result.project_id,
        kind=result.kind,
        slug=result.slug,
        owner=owner,
        event=event,
        comment=comment,
    )


def _find_quote_offset(content: str, quote: str, previous_offset: int | None) -> int | None:
    if not quote:
        return None
    if previous_offset is not None:
        start = max(0, int(previous_offset) - 800)
        end = min(len(content), int(previous_offset) + len(quote) + 800)
        local = content.find(quote, start, end)
        if local >= 0:
            return local
    exact = content.find(quote)
    if exact >= 0:
        return exact
    pattern = r"\s+".join(re.escape(part) for part in quote.split())
    if not pattern:
        return None
    match = re.search(pattern, content)
    return match.start() if match else None


def _reanchor_project_plan_comments(
    project_id: str,
    kind: str,
    slug: str,
    content: str,
) -> ProjectPlanCommentsResult:
    result = _project_plan_comments_payload(project_id, kind, slug)
    changed = False
    for comment in result.comments:
        if comment.resolved or not comment.quote:
            continue
        next_offset = _find_quote_offset(content, comment.quote, comment.quote_offset)
        if next_offset is None:
            if not comment.drifted:
                comment.drifted = True
                comment.drifted_on_round = result.round
                comment.updated_at = int(time.time() * 1000)
                changed = True
            continue
        if comment.quote_offset != next_offset or comment.drifted or comment.drifted_on_round is not None:
            comment.quote_offset = next_offset
            comment.drifted = False
            comment.drifted_on_round = None
            comment.updated_at = int(time.time() * 1000)
            changed = True
    if changed:
        return _write_project_plan_comments_payload(result)
    return result


def _normalize_comment_owner_identity(value: str | None) -> str:
    cleaned = str(value or "").strip().lower()
    for prefix in ("profile:", "agent:", "user:"):
        if cleaned.startswith(prefix):
            return cleaned[len(prefix):].strip()
    return cleaned


def _project_doc_owner_matches(
    *,
    content: str,
    author: str | None = None,
    profile_id: str | None = None,
) -> bool:
    owner = _normalize_comment_owner_identity(_frontmatter_values(content).get("owner"))
    if not owner:
        return False
    candidates = {
        _normalize_comment_owner_identity(author),
        _normalize_comment_owner_identity(profile_id),
    }
    return owner in {candidate for candidate in candidates if candidate}


def _stamp_project_plan_comment_round(
    *,
    project_id: str,
    kind: str,
    slug: str,
    content: str,
    author: str | None = None,
    profile_id: str | None = None,
) -> ProjectPlanCommentsResult:
    result = _project_plan_comments_payload(project_id, kind, slug)
    if kind != "plans" or not result.comments:
        return result
    if not _project_doc_owner_matches(
        content=content,
        author=author,
        profile_id=profile_id,
    ):
        return result
    result.round = max(result.round + 1, 1)
    return _write_project_plan_comments_payload(result)


def _project_plan_open_comment_count(project_id: str, slug: str) -> int:
    return _project_plan_comments_payload(project_id, "plans", slug).open_count


def _project_plan_draft_gate_reason(
    *,
    project_id: str,
    slug: str,
    next_content: str,
    previous_content: str | None = None,
    block_without_previous: bool = False,
) -> str | None:
    next_status = str(_frontmatter_values(next_content).get("status") or "active").lower()
    if next_status == "draft":
        return None
    if previous_content is None:
        if not block_without_previous:
            return None
    else:
        previous_status = str(
            _frontmatter_values(previous_content).get("status") or "active"
        ).lower()
        if previous_status != "draft":
            return None
    open_count = _project_plan_open_comment_count(project_id, slug)
    if open_count <= 0:
        return None
    plural = "" if open_count == 1 else "s"
    return (
        f"Cannot promote draft plan with {open_count} open comment{plural}. "
        "Resolve comments before setting status active."
    )


def _split_frontmatter(content: str) -> tuple[dict[str, str], str]:
    text = str(content or "")
    if not text.startswith("---"):
        return {}, text
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return {}, text
    end_index: int | None = None
    for index in range(1, len(lines)):
        if lines[index].strip() == "---":
            end_index = index
            break
    if end_index is None:
        return {}, text
    metadata: dict[str, str] = {}
    for line in lines[1:end_index]:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            continue
        key, value = stripped.split(":", 1)
        key = key.strip().lower().replace("-", "_")
        if key not in {"status", "importance", "category", "repo", "owner"}:
            continue
        value = value.strip().strip("\"'")
        metadata[key] = value
    return metadata, "".join(lines[end_index + 1:])


def _project_doc_title(body: str, slug: str) -> str:
    for line in str(body or "").splitlines():
        stripped = line.strip()
        if stripped.startswith("# "):
            title = stripped[2:].strip()
            if title:
                return title
    return " ".join(part.capitalize() for part in slug.split("-")) or slug


def _project_doc_wikilinks(content: str) -> list[str]:
    links: list[str] = []
    seen: set[str] = set()
    for match in re.finditer(r"\[\[([^\]\|#]+)(?:[|#][^\]]*)?\]\]", str(content or "")):
        slug = _slugify_project_doc_slug(match.group(1))
        if slug not in seen:
            seen.add(slug)
            links.append(slug)
    return links


def _frontmatter_values(content: str) -> dict[str, str]:
    text = str(content or "")
    if not text.startswith("---"):
        return {}
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}
    metadata: dict[str, str] = {}
    for line in lines[1:]:
        if line.strip() == "---":
            break
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            continue
        key, value = stripped.split(":", 1)
        metadata[key.strip().lower().replace("-", "_")] = value.strip().strip("\"'")
    return metadata


def _project_doc_summary(project_id: str, kind: str, path: Path) -> ProjectDocSummary:
    content = path.read_text(encoding="utf-8")
    metadata, body = _split_frontmatter(content)
    slug = path.stem
    if kind == "plans":
        metadata = dict(metadata)
        metadata["open_comments"] = _project_plan_open_comment_count(project_id, slug)
    stat = path.stat()
    return ProjectDocSummary(
        project_id=project_id,
        kind=kind,
        slug=slug,
        title=_project_doc_title(body, slug),
        status=metadata.get("status") or "active",
        importance=metadata.get("importance") or "normal",
        category=metadata.get("category") or None,
        repo=metadata.get("repo") or None,
        owner=metadata.get("owner") or None,
        updated_at=int(stat.st_mtime * 1000),
        path=str(path.resolve(strict=False)),
        wikilinks=_project_doc_wikilinks(content),
        metadata=metadata,
    )


def _project_doc_from_path(project_id: str, kind: str, path: Path) -> ProjectDoc:
    summary = _project_doc_summary(project_id, kind, path)
    content = path.read_text(encoding="utf-8")
    _metadata, body = _split_frontmatter(content)
    return ProjectDoc(
        **summary.model_dump(),
        content=content,
        body=body,
    )


def _project_attached_repo_paths(project_id: str) -> list[Path]:
    project_id = _validate_project_id(project_id)
    paths: list[Path] = []
    seen: set[str] = set()
    with _connect_ui_cache_db() as conn:
        rows = conn.execute(
            """
            SELECT kind, path, role, metadata_json
            FROM project_resources
            WHERE project_id = ?
              AND path IS NOT NULL
            ORDER BY created_at ASC
            """,
            (project_id,),
        ).fetchall()
    for kind, raw_path, role, metadata_json in rows:
        if str(role or "") in {"internal", "session_internal"}:
            continue
        metadata = _json_object(metadata_json)
        if metadata.get("lens_internal") is True:
            continue
        if str(kind or "") not in {"repo", "folder"}:
            continue
        path = Path(str(raw_path or "")).expanduser().resolve(strict=False)
        marker = str(path)
        if marker in seen:
            continue
        seen.add(marker)
        paths.append(path)
    return paths


def _impeccable_critique_slug(path: Path) -> str:
    base = _slugify_project_doc_slug(path.stem)
    max_base = 120 - len(_IMPECCABLE_CRITIQUE_SLUG_PREFIX)
    return f"{_IMPECCABLE_CRITIQUE_SLUG_PREFIX}{base[:max_base]}".rstrip("-")


def _impeccable_critique_paths(project_id: str) -> list[Path]:
    paths: list[Path] = []
    seen: set[str] = set()
    for repo_path in _project_attached_repo_paths(project_id):
        critique_dir = repo_path / ".impeccable" / "critique"
        if not critique_dir.is_dir():
            continue
        for path in sorted(critique_dir.glob("*.md")):
            marker = str(path.resolve(strict=False))
            if marker in seen:
                continue
            seen.add(marker)
            paths.append(path)
    return paths


def _metadata_int(metadata: dict[str, str], key: str) -> int:
    try:
        return int(str(metadata.get(key) or "0") or "0")
    except ValueError:
        return 0


def _impeccable_critique_summary(project_id: str, path: Path) -> ProjectDocSummary:
    content = path.read_text(encoding="utf-8")
    metadata = _frontmatter_values(content)
    _allowed_metadata, body = _split_frontmatter(content)
    stat = path.stat()
    p1_count = _metadata_int(metadata, "p1_count")
    return ProjectDocSummary(
        project_id=project_id,
        kind="reports",
        slug=_impeccable_critique_slug(path),
        title=_project_doc_title(body, path.stem),
        status="critique",
        importance="high" if p1_count > 0 else "normal",
        category="impeccable",
        repo=metadata.get("target") or None,
        owner="impeccable",
        updated_at=int(stat.st_mtime * 1000),
        path=str(path.resolve(strict=False)),
        wikilinks=_project_doc_wikilinks(content),
        metadata={
            "source": "impeccable",
            "target": metadata.get("target") or "",
            "timestamp": metadata.get("timestamp") or "",
            "total_score": metadata.get("total_score") or "",
            "p0_count": metadata.get("p0_count") or "",
            "p1_count": metadata.get("p1_count") or "",
            "original_slug": metadata.get("slug") or path.stem,
        },
    )


def _impeccable_critique_doc(project_id: str, path: Path) -> ProjectDoc:
    summary = _impeccable_critique_summary(project_id, path)
    content = path.read_text(encoding="utf-8")
    _metadata, body = _split_frontmatter(content)
    return ProjectDoc(
        **summary.model_dump(),
        content=content,
        body=body,
    )


def _impeccable_critique_path_for_slug(project_id: str, slug: str) -> Path | None:
    requested = _slugify_project_doc_slug(slug)
    if not requested.startswith(_IMPECCABLE_CRITIQUE_SLUG_PREFIX):
        return None
    for path in _impeccable_critique_paths(project_id):
        if _impeccable_critique_slug(path) == requested:
            return path
    return None


def _project_doc_summaries(project_id: str, kind: str) -> list[ProjectDocSummary]:
    folder = _project_doc_dir(project_id, kind)
    docs: list[ProjectDocSummary] = []
    for path in sorted(folder.glob("*.md")):
        if path.name.startswith(".") or path.name == "index.md":
            continue
        try:
            docs.append(_project_doc_summary(project_id, kind, path))
        except Exception:
            logger.exception("[projects] failed to read project doc %s", path)
    if kind == "reports":
        for path in _impeccable_critique_paths(project_id):
            try:
                docs.append(_impeccable_critique_summary(project_id, path))
            except Exception:
                logger.exception("[projects] failed to read impeccable critique %s", path)
    docs.sort(key=lambda item: item.updated_at, reverse=True)
    return docs


def _importance_rank(value: str) -> int:
    order = {"critical": 0, "high": 1, "normal": 2, "low": 3}
    return order.get(str(value or "normal").lower(), 2)


def _render_plans_index_markdown(project_id: str, plans: list[ProjectDocSummary]) -> str:
    generated = datetime.now(timezone.utc).isoformat()
    lines = [
        "# Plans Index",
        "",
        f"Generated: {generated}",
        "",
        "## Recent",
        "",
    ]
    if not plans:
        lines.append("- No plans yet.")
    for plan in plans:
        lines.append(f"- [{plan.status}] [[{plan.slug}]] {plan.title} ({plan.updated_at})")

    by_category: dict[str, list[ProjectDocSummary]] = {}
    by_repo: dict[str, list[ProjectDocSummary]] = {}
    for plan in plans:
        by_category.setdefault(plan.category or "uncategorized", []).append(plan)
        by_repo.setdefault(plan.repo or "unassigned", []).append(plan)

    lines.extend(["", "## By Category", ""])
    for category in sorted(by_category):
        lines.extend([f"### {category}", ""])
        for plan in by_category[category]:
            lines.append(f"- [{plan.status}] [[{plan.slug}]] {plan.title}")
        lines.append("")

    lines.extend(["## By Repo", ""])
    for repo in sorted(by_repo):
        lines.extend([f"### {repo}", ""])
        for plan in by_repo[repo]:
            lines.append(f"- [{plan.status}] [[{plan.slug}]] {plan.title}")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def _project_doc_index_payload(project_id: str) -> ProjectDocIndexResult:
    plans = _project_doc_summaries(project_id, "plans")
    plans.sort(key=lambda item: item.updated_at, reverse=True)
    by_category: dict[str, list[ProjectDocSummary]] = {}
    by_repo: dict[str, list[ProjectDocSummary]] = {}
    for plan in plans:
        by_category.setdefault(plan.category or "uncategorized", []).append(plan)
        by_repo.setdefault(plan.repo or "unassigned", []).append(plan)

    links: list[dict[str, str]] = []
    for kind in sorted(_PROJECT_DOC_INDEX_KINDS):
        for doc in _project_doc_summaries(project_id, kind):
            for target in doc.wikilinks:
                links.append({
                    "from_kind": kind,
                    "from_slug": doc.slug,
                    "to_slug": target,
                })

    return ProjectDocIndexResult(
        project_id=project_id,
        generated_at=int(time.time() * 1000),
        plans=plans,
        by_category=by_category,
        by_repo=by_repo,
        links=links,
    )


def _write_project_doc_indexes(project_id: str) -> ProjectDocIndexResult:
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    payload = _project_doc_index_payload(project.id)
    project_dir = _project_internal_workspace_dir(project.id)
    plans_dir = project_dir / "plans"
    plans_dir.mkdir(parents=True, exist_ok=True)
    plans_dir.joinpath("index.md").write_text(
        _render_plans_index_markdown(project.id, payload.plans),
        encoding="utf-8",
    )
    plans_dir.joinpath(".index.json").write_text(
        json.dumps(payload.model_dump(), indent=2, sort_keys=True),
        encoding="utf-8",
    )
    project_dir.joinpath(".links.json").write_text(
        json.dumps({
            "schema": "lens.project_doc_links.v1",
            "project_id": project.id,
            "generated_at": payload.generated_at,
            "links": payload.links,
        }, indent=2, sort_keys=True),
        encoding="utf-8",
    )
    return payload


def _path_is_relative_to(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _resolve_project_doc_write_path(raw_path: str, cwd: str | None = None) -> Path:
    path = Path(str(raw_path or "")).expanduser()
    if not path.is_absolute():
        base = Path(str(cwd or os.getcwd())).expanduser()
        path = base / path
    return path.resolve(strict=False)


def _project_doc_write_kind_for_path(project_id: str, path: Path) -> tuple[str, str] | None:
    project_home = _project_internal_workspace_dir(project_id).resolve(strict=False)
    if not _path_is_relative_to(path, project_home):
        return None
    rel = path.relative_to(project_home)
    if len(rel.parts) < 2:
        return None
    kind = rel.parts[0]
    if kind not in _PROJECT_DOC_KINDS:
        return None
    if path.suffix.lower() != ".md":
        return None
    if kind == "plans" and path.name == "index.md":
        return None
    return kind, path.stem


def _maybe_index_project_doc_file_write(
    *,
    session_id: str,
    raw_path: str | None,
    operation: str,
    cwd: str | None = None,
    author: str | None = None,
    profile_id: str | None = None,
) -> bool:
    if operation not in {"write", "edit"} or not raw_path:
        return False
    project_id = _session_project_id(session_id)
    if not project_id:
        return False
    path = _resolve_project_doc_write_path(str(raw_path), cwd)
    resolved = _project_doc_write_kind_for_path(project_id, path)
    if resolved is None:
        return False
    kind, slug = resolved
    try:
        content = path.read_text(encoding="utf-8")
    except Exception:
        content = ""
    if kind == "plans":
        block_reason = _project_plan_draft_gate_reason(
            project_id=project_id,
            slug=slug,
            next_content=content,
            block_without_previous=True,
        )
        if block_reason:
            _emit_project_doc_bus_fact(
                kind="plan.promote_blocked",
                project_id=project_id,
                doc_kind=kind,
                slug=slug,
                author=author,
                profile_id=profile_id,
                reason=block_reason,
                open_count=_project_plan_open_comment_count(project_id, slug),
            )
            logger.info("[projects] blocked plan promotion for %s/%s: %s", project_id, slug, block_reason)
            return False
    _stamp_project_plan_comment_round(
        project_id=project_id,
        kind=kind,
        slug=slug,
        content=content,
        author=author,
        profile_id=profile_id,
    )
    if content:
        _reanchor_project_plan_comments(project_id, kind, slug, content)
    if kind in _PROJECT_DOC_INDEX_KINDS:
        _write_project_doc_indexes(project_id)
    event_kind = "artifact.created" if kind in {"inbox", "artifacts"} else (
        "plan.updated" if kind == "plans" else "doc.updated"
    )
    _emit_project_doc_bus_fact(
        kind=event_kind,
        project_id=project_id,
        doc_kind=kind,
        slug=slug,
        author=author,
        session_id=session_id,
        profile_id=profile_id,
    )
    return True


def _emit_project_doc_bus_fact(
    *,
    kind: str,
    project_id: str,
    doc_kind: str,
    slug: str,
    author: str | None = None,
    session_id: str | None = None,
    profile_id: str | None = None,
    **metadata: Any,
) -> None:
    payload = {
        "project_id": project_id,
        "kind": doc_kind,
        "slug": slug,
        "author": author,
        "session_id": session_id,
        "profile_id": profile_id,
        "updated_at": int(time.time() * 1000),
    }
    payload.update(metadata)
    try:
        from egregore.core.bus import emit

        emit(
            "recorded",
            payload,
            kind=kind,
            source="lens.projects",
            session_id=session_id,
            meta={"project_id": project_id, "doc_kind": doc_kind, "slug": slug},
        )
    except Exception:
        logger.debug("[projects] project doc bus fact dropped: %s", kind, exc_info=True)


def _ensure_session_internal_workspace(session_id: str, project_id: str) -> None:
    session_id = _validate_cache_session_id(session_id)
    project_id = _validate_project_id(project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    session_dir = appspace.SESSIONS_ROOT / session_id
    internal_dir = session_dir / ".internal"
    internal_dir.mkdir(parents=True, exist_ok=True)
    for child in _PROJECT_SESSION_INTERNAL_SUBDIRS:
        (internal_dir / child).mkdir(exist_ok=True)

    now = time.time()
    path_text = str(internal_dir.resolve(strict=False))
    metadata = {
        "lens_internal": True,
        "purpose": "session_project_workspace",
        "project_id": project_id,
        "session_id": session_id,
        "subdirs": list(_PROJECT_SESSION_INTERNAL_SUBDIRS),
    }
    with _connect_ui_cache_db() as conn:
        existing = conn.execute(
            """
            SELECT id
            FROM project_resources
            WHERE project_id = ?
              AND path = ?
            LIMIT 1
            """,
            (project_id, path_text),
        ).fetchone()
        if existing is None:
            conn.execute(
                """
                INSERT INTO project_resources (
                    id,
                    project_id,
                    kind,
                    label,
                    uri,
                    path,
                    role,
                    trust_level,
                    metadata_json,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    uuid.uuid4().hex,
                    project_id,
                    "folder",
                    f"{session_id} session internal",
                    internal_dir.resolve(strict=False).as_uri(),
                    path_text,
                    "session_internal",
                    "trusted",
                    _json_object_text(metadata),
                    now,
                    now,
                ),
            )
        else:
            conn.execute(
                """
                UPDATE project_resources
                SET
                    uri = ?,
                    role = 'session_internal',
                    trust_level = 'trusted',
                    metadata_json = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    internal_dir.resolve(strict=False).as_uri(),
                    _json_object_text(metadata),
                    now,
                    str(existing[0]),
                ),
            )


async def project_docs_list(
    body: ProjectDocsListArgs,
    app_handle: AppHandle,
) -> ProjectDocsListResult:
    install_frontend_log_handler(app_handle)
    kind = _validate_project_doc_kind(body.kind)
    if kind == "plans":
        _write_project_doc_indexes(body.project_id)
    return ProjectDocsListResult(
        project_id=_validate_project_id(body.project_id),
        kind=kind,
        docs=_project_doc_summaries(body.project_id, kind),
    )


async def project_doc_read(
    body: ProjectDocReadArgs,
    app_handle: AppHandle,
) -> ProjectDoc:
    install_frontend_log_handler(app_handle)
    kind = _validate_project_doc_kind(body.kind)
    if kind == "reports":
        critique_path = _impeccable_critique_path_for_slug(body.project_id, body.slug)
        if critique_path is not None:
            return _impeccable_critique_doc(_validate_project_id(body.project_id), critique_path)
    path = _project_doc_path(body.project_id, kind, body.slug)
    if not path.exists():
        raise RuntimeError(f"project document not found: {kind}/{_slugify_project_doc_slug(body.slug)}")
    return _project_doc_from_path(_validate_project_id(body.project_id), kind, path)


async def project_doc_write(
    body: ProjectDocWriteArgs,
    app_handle: AppHandle,
) -> ProjectDoc:
    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    kind = _validate_project_doc_kind(body.kind)
    slug = _slugify_project_doc_slug(body.slug)
    path = _project_doc_path(project_id, kind, slug)
    next_content = str(body.content or "")
    previous_content = path.read_text(encoding="utf-8") if path.exists() else None
    if kind == "plans":
        block_reason = _project_plan_draft_gate_reason(
            project_id=project_id,
            slug=slug,
            next_content=next_content,
            previous_content=previous_content,
        )
        if block_reason:
            _emit_project_doc_bus_fact(
                kind="plan.promote_blocked",
                project_id=project_id,
                doc_kind=kind,
                slug=slug,
                author=body.author,
                session_id=body.session_id,
                profile_id=body.profile_id,
                reason=block_reason,
                open_count=_project_plan_open_comment_count(project_id, slug),
            )
            raise RuntimeError(block_reason)
    path.write_text(next_content, encoding="utf-8")
    _stamp_project_plan_comment_round(
        project_id=project_id,
        kind=kind,
        slug=slug,
        content=next_content,
        author=body.author,
        profile_id=body.profile_id,
    )
    _reanchor_project_plan_comments(project_id, kind, slug, next_content)
    if kind in _PROJECT_DOC_INDEX_KINDS:
        _write_project_doc_indexes(project_id)
    event_kind = "artifact.created" if kind in {"inbox", "artifacts"} else (
        "plan.updated" if kind == "plans" else "doc.updated"
    )
    _emit_project_doc_bus_fact(
        kind=event_kind,
        project_id=project_id,
        doc_kind=kind,
        slug=slug,
        author=body.author,
        session_id=body.session_id,
        profile_id=body.profile_id,
    )
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "doc_kind": kind,
        "slug": slug,
    })
    return _project_doc_from_path(project_id, kind, path)


async def project_doc_promote(
    body: ProjectDocPromoteArgs,
    app_handle: AppHandle,
) -> ProjectDoc:
    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    target_kind = _validate_project_doc_kind(body.target_kind)
    if target_kind not in {"reports", "artifacts"}:
        raise RuntimeError(f"unsupported promotion target: {body.target_kind}")
    source_slug = _slugify_project_doc_slug(body.slug)
    source_path = _project_doc_path(project_id, "inbox", source_slug)
    if not source_path.exists():
        raise RuntimeError(f"project inbox document not found: {source_slug}")
    target_slug, target_path = _available_project_doc_path(project_id, target_kind, source_slug)
    source_path.replace(target_path)
    if target_kind in _PROJECT_DOC_INDEX_KINDS:
        _write_project_doc_indexes(project_id)
    _emit_project_doc_bus_fact(
        kind="report.promoted" if target_kind == "reports" else "artifact.promoted",
        project_id=project_id,
        doc_kind=target_kind,
        slug=target_slug,
        source_kind="inbox",
        source_slug=source_slug,
    )
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "doc_kind": target_kind,
        "slug": target_slug,
        "source_kind": "inbox",
        "source_slug": source_slug,
        "promoted": True,
    })
    return _project_doc_from_path(project_id, target_kind, target_path)


async def project_doc_index(
    body: ProjectDocIndexArgs,
    app_handle: AppHandle,
) -> ProjectDocIndexResult:
    install_frontend_log_handler(app_handle)
    return _write_project_doc_indexes(body.project_id)


async def project_dashboard_layout_read(
    body: ProjectDashboardLayoutArgs,
    app_handle: AppHandle,
) -> ProjectDashboardLayoutResult:
    install_frontend_log_handler(app_handle)
    return _project_dashboard_layout_payload(body.project_id)


async def project_dashboard_layout_write(
    body: ProjectDashboardLayoutWriteArgs,
    app_handle: AppHandle,
) -> ProjectDashboardLayoutResult:
    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    path = _project_dashboard_layout_path(project_id)
    content = _normalize_dashboard_layout_content(body.content)
    content["project_id"] = project_id
    content["updated_at"] = int(time.time() * 1000)
    path.write_text(json.dumps(content, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    _emit_project_doc_bus_fact(
        kind="dashboard.updated",
        project_id=project_id,
        doc_kind="ui",
        slug="dashboard",
    )
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "dashboard_layout": True,
    })
    return _project_dashboard_layout_payload(project_id)


async def open_project_workspace(
    body: ProjectWorkspaceArgs,
    app_handle: AppHandle,
) -> ProjectWorkspaceResult:
    """Reveal the project nerve-center workspace in the OS file manager."""
    import sys

    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    root = _project_internal_workspace_dir(project.id)
    if sys.platform == "darwin":
        opener = ["open", str(root)]
    elif sys.platform.startswith("win"):
        opener = ["explorer", str(root)]
    else:
        opener = ["xdg-open", str(root)]
    try:
        subprocess.Popen(opener)
    except Exception:
        logger.exception("[projects] failed to open nerve center folder %s", root)
    return ProjectWorkspaceResult(
        project_id=project_id,
        path=str(root.resolve(strict=False)),
    )


async def project_git_changes(
    body: ProjectGitChangesArgs,
    app_handle: AppHandle,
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


def _project_status_action_rows(project_id: str) -> list[dict[str, Any]]:
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT item_json
                FROM action_items
                WHERE project_id = ?
                ORDER BY updated_at DESC, created_at DESC
                LIMIT 12
                """,
                (project_id,),
            ).fetchall()
    except Exception:
        return []

    out: list[dict[str, Any]] = []
    for row in rows:
        try:
            item = json.loads(str(row[0] or "{}"))
        except Exception:
            continue
        if isinstance(item, dict):
            out.append(item)
    return out


def _project_status_digest_payload(project_id: str) -> ProjectStatusDigestResult:
    project_id = _validate_project_id(project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")

    sessions = [
        session
        for session in _read_project_sessions(project_id)
        if session.terminal_chat_kind != "concierge"
        and session.terminal_chat_role != "concierge"
        and not str(session.profile_id or "").startswith("project-concierge:")
    ]
    actions = _project_status_action_rows(project_id)
    open_actions = [
        item for item in actions
        if str(item.get("status") or "") not in {"done", "cancelled"}
    ]
    in_progress_actions = [
        item for item in open_actions
        if str(item.get("status") or "") == "in_progress"
    ]
    waiting_on_user = [
        item for item in open_actions
        if str((item.get("metadata") or {}).get("waiting_on") or "") == "user"
    ]

    try:
        plans = _project_doc_summaries(project_id, "plans")
    except Exception:
        plans = []
    draft_plans = [plan for plan in plans if plan.status == "draft"]
    open_comments = sum(
        int(plan.metadata.get("open_comments") or 0)
        for plan in plans
        if isinstance(plan.metadata, dict)
    )
    running_sessions = [session for session in sessions if session.is_running]
    idle_sessions = [session for session in sessions if not session.is_running]
    summary_parts = [
        f"{len(running_sessions)} running",
        f"{len(open_actions)} open actions",
        f"{len(draft_plans)} draft plans",
    ]
    if waiting_on_user:
        summary_parts.append(f"{len(waiting_on_user)} waiting on you")
    if open_comments:
        summary_parts.append(f"{open_comments} open comments")

    return ProjectStatusDigestResult(
        project_id=project_id,
        project_name=project.name,
        summary=" · ".join(summary_parts),
        running_sessions=len(running_sessions),
        idle_sessions=len(idle_sessions),
        open_actions=len(open_actions),
        in_progress_actions=len(in_progress_actions),
        waiting_on_user=len(waiting_on_user),
        draft_plans=len(draft_plans),
        open_plan_comments=open_comments,
        updated_at=int(time.time() * 1000),
        sessions=[
            {
                "id": session.id,
                "title": session.title,
                "status": "running" if session.is_running else "idle",
                "profile": session.profile_name or session.profile_id or "",
                "updated_at": session.updated_at,
            }
            for session in sessions[:8]
        ],
        actions=[
            {
                "id": item.get("id"),
                "title": item.get("title"),
                "status": item.get("status"),
                "priority": item.get("priority"),
                "waiting_on": (item.get("metadata") or {}).get("waiting_on"),
            }
            for item in open_actions[:8]
        ],
        docs=[
            {
                "kind": "plans",
                "slug": plan.slug,
                "title": plan.title,
                "status": plan.status,
                "open_comments": int(plan.metadata.get("open_comments") or 0)
                if isinstance(plan.metadata, dict)
                else 0,
            }
            for plan in plans[:8]
        ],
    )


def _project_concierge_profile_bundle(
    project: Project,
    digest: ProjectStatusDigestResult,
) -> tuple[str, dict[str, Any]]:
    base_profile_id, base_profile = _new_chat_profile_bundle()
    profile = dict(base_profile)
    profile_id = f"project-concierge:{project.id}"
    internal_dir = _project_internal_workspace_dir(project.id)
    scaffolds = list(profile.get("scaffolds") or [])
    if "file_manager" not in scaffolds:
        scaffolds.append("file_manager")
    configs = dict(profile.get("scaffold_configs") or {})
    file_manager_config = dict(configs.get("file_manager") or {})
    file_manager_config["working_dir"] = str(internal_dir)
    configs["file_manager"] = file_manager_config
    base_instructions = str(profile.get("instructions") or "").strip()
    concierge_instructions = f"""
You are the project concierge for {project.name}.

Answer project status questions tersely. Use project_status_digest(project_id="{project.id}") for "where are we", "what needs me", "what is blocked", and similar status questions.
Use the file_manager scaffold only to read the project nerve center rooted at {internal_dir}. Do not write, edit, move, or delete files from this concierge session.
When referencing project plans, docs, or reports, use [[wikilinks]] with their slug or title so Lens can open the Project Wiki.
Prefer concise bullets and name the next user decision when one exists.
""".strip()
    profile.update(
        {
            "id": profile_id,
            "source_profile_id": base_profile_id,
            "name": f"{project.name} concierge",
            "instructions": (
                f"{base_instructions}\n\n{concierge_instructions}"
                if base_instructions
                else concierge_instructions
            ),
            "scaffolds": scaffolds,
            "scaffold_configs": configs,
            "agent_settings": dict(profile.get("agent_settings") or {}),
        }
    )
    profile["metadata"] = {
        **(profile.get("metadata") if isinstance(profile.get("metadata"), dict) else {}),
        "project_id": project.id,
        "concierge": True,
        "status_digest": digest.summary,
    }
    return profile_id, profile


def _find_project_concierge_session(project_id: str) -> SessionMeta | None:
    for session in _read_project_sessions(project_id):
        if session.terminal_chat_kind == "concierge":
            return session
        if session.terminal_chat_role == "concierge":
            return session
        if str(session.profile_id or "").startswith("project-concierge:"):
            return session
    return None


async def project_status_digest(
    body: ProjectStatusDigestArgs,
    app_handle: AppHandle,
) -> ProjectStatusDigestResult:
    install_frontend_log_handler(app_handle)
    return _project_status_digest_payload(body.project_id)


async def ensure_project_concierge_session(
    body: ProjectConciergeSessionArgs,
    app_handle: AppHandle,
) -> SessionMeta:
    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    existing = _find_project_concierge_session(project.id)
    if existing is not None:
        return existing

    digest = _project_status_digest_payload(project.id)
    profile_id, profile_data = _project_concierge_profile_bundle(project, digest)
    session_id = uuid.uuid4().hex
    session_dir = appspace.SESSIONS_ROOT / session_id
    session_dir.mkdir(parents=True, exist_ok=True)
    now = int(time.time() * 1000)
    title = f"{project.name} concierge"
    meta = {
        "version": 1,
        "title": title,
        "provider": profile_data.get("provider", ""),
        "scaffolds": list(profile_data.get("scaffolds") or []),
        "instructions": profile_data.get("instructions", ""),
        "history_path": "history.jsonl",
        "created_at": now,
        "updated_at": now,
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
        "outbound_ai_request_count": 0,
        "outbound_ai_request_counts_by_turn": {},
        "outbound_ai_request_log": [],
        "terminal_chat_state": {
            "awaiting_assistant": False,
            "kind": "concierge",
            "role": "concierge",
            "source": "lens.projects",
        },
    }
    (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))
    _write_session_profile_snapshot(session_id, profile_id, profile_data)
    _set_session_project(session_id, project.id, title)
    _write_session_ui_title(session_id, title, "placeholder")
    ensure_manifest(
        appspace.SESSIONS_ROOT,
        session_id,
        profile_id=profile_id,
        scaffold_storage_root=str(session_dir / "scaffolds"),
    )
    bridge_stores.SESSION_UI_CACHE.upsert_state(
        session_id,
        active_surface="chat",
        layout={},
        counters={"current_cycle": 0},
        selection={
            "profile_id": profile_id,
            "provider": profile_data.get("provider", ""),
        },
        payload={"title": title, "project_id": project.id, "concierge": True},
    )
    emit_change(app_handle, "sessions_changed", {"id": session_id, "concierge": True})
    return _meta_to_model(session_id, _read_session_meta(session_dir) or meta, _read_session_ui_map())


async def plan_comments_get(
    body: ProjectPlanCommentsGetArgs,
    app_handle: AppHandle,
) -> ProjectPlanCommentsResult:
    install_frontend_log_handler(app_handle)
    return _project_plan_comments_payload(body.project_id, body.kind, body.slug)


async def plan_comments_add(
    body: ProjectPlanCommentAddArgs,
    app_handle: AppHandle,
) -> ProjectPlanCommentsResult:
    install_frontend_log_handler(app_handle)
    result = _project_plan_comments_payload(body.project_id, body.kind, body.slug)
    now = int(time.time() * 1000)
    round_value = _comment_round(body.round, result.round)
    result.comments.append(
        ProjectPlanComment(
            id=uuid.uuid4().hex,
            quote=str(body.quote or ""),
            quote_offset=body.quote_offset,
            anchor=str(body.anchor or ""),
            body=str(body.body or ""),
            author=body.author,
            created_at=now,
            updated_at=now,
            round=round_value,
        )
    )
    result.round = max(result.round, round_value)
    written = _write_project_plan_comments_payload(result)
    _route_project_plan_comment_notification(
        written,
        written.comments[-1],
        "created",
        session_id=body.session_id,
    )
    _emit_project_doc_bus_fact(
        kind="code.comment.created" if written.kind == "code" else "plan.comment.created",
        project_id=written.project_id,
        doc_kind=written.kind,
        slug=written.slug,
        comment_count=written.open_count,
    )
    emit_change(app_handle, "projects_changed", {
        "id": written.project_id,
        "doc_kind": written.kind,
        "slug": written.slug,
        "comments": True,
    })
    return written


async def plan_comments_reply(
    body: ProjectPlanCommentReplyArgs,
    app_handle: AppHandle,
) -> ProjectPlanCommentsResult:
    install_frontend_log_handler(app_handle)
    result = _project_plan_comments_payload(body.project_id, body.kind, body.slug)
    comment = _find_project_plan_comment(result.comments, body.comment_id)
    now = int(time.time() * 1000)
    round_value = _comment_round(body.round, result.round)
    comment.replies.append(
        ProjectPlanCommentReply(
            id=uuid.uuid4().hex,
            author=body.author,
            body=str(body.body or ""),
            round=round_value,
            created_at=now,
        )
    )
    comment.updated_at = now
    result.round = max(result.round, round_value)
    written = _write_project_plan_comments_payload(result)
    _route_project_plan_comment_notification(
        written,
        _find_project_plan_comment(written.comments, body.comment_id),
        "reply",
        session_id=body.session_id,
    )
    _emit_project_doc_bus_fact(
        kind="code.comment.replied" if written.kind == "code" else "plan.comment.replied",
        project_id=written.project_id,
        doc_kind=written.kind,
        slug=written.slug,
        comment_id=body.comment_id,
        comment_count=written.open_count,
    )
    emit_change(app_handle, "projects_changed", {
        "id": written.project_id,
        "doc_kind": written.kind,
        "slug": written.slug,
        "comments": True,
    })
    return written


async def plan_comments_resolve(
    body: ProjectPlanCommentResolveArgs,
    app_handle: AppHandle,
) -> ProjectPlanCommentsResult:
    install_frontend_log_handler(app_handle)
    result = _project_plan_comments_payload(body.project_id, body.kind, body.slug)
    comment = _find_project_plan_comment(result.comments, body.comment_id)
    now = int(time.time() * 1000)
    round_value = _comment_round(body.round, result.round)
    comment.resolved = bool(body.resolved)
    comment.resolved_round = round_value if comment.resolved else None
    comment.updated_at = now
    result.round = max(result.round, round_value)
    written = _write_project_plan_comments_payload(result)
    _emit_project_doc_bus_fact(
        kind=(
            ("code.comment.resolved" if comment.resolved else "code.comment.reopened")
            if written.kind == "code"
            else ("plan.comment.resolved" if comment.resolved else "plan.comment.reopened")
        ),
        project_id=written.project_id,
        doc_kind=written.kind,
        slug=written.slug,
        comment_id=body.comment_id,
        comment_count=written.open_count,
    )
    emit_change(app_handle, "projects_changed", {
        "id": written.project_id,
        "doc_kind": written.kind,
        "slug": written.slug,
        "comments": True,
    })
    return written
