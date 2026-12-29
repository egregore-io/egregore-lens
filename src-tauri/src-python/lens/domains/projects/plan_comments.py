"""Project plan comment helpers and command implementations."""
from __future__ import annotations

import hashlib
import json
import logging
import re
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.appspace import SESSIONS_ROOT
from lens.bridge_events import emit_change
from lens.domains.projects._helpers import (
    _ensure_project_internal_workspace,
    _read_project,
    _validate_project_id,
)
from lens.json_document_store import read_object, write_object
from lens.schemas import (
    ProjectPlanComment,
    ProjectPlanCommentAddArgs,
    ProjectPlanCommentReply,
    ProjectPlanCommentReplyArgs,
    ProjectPlanCommentResolveArgs,
    ProjectPlanCommentsGetArgs,
    ProjectPlanCommentsResult,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

_PROJECT_PLAN_COMMENTS_SCHEMA = "lens.project_doc_comments.v1"
_PROJECT_PLAN_COMMENT_NOTIFICATIONS_SCHEMA = "lens.project_plan_comment_notifications.v1"
_PROJECT_COMMENT_KINDS = {"plans", "code"}


# --- Pure helpers copied directly to avoid circular import ---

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


def _validate_project_comment_kind(kind: str) -> str:
    cleaned = str(kind or "").strip().lower()
    if cleaned not in _PROJECT_COMMENT_KINDS:
        raise RuntimeError(f"unsupported project comment kind: {kind}")
    return cleaned


def _frontmatter_values(content: str) -> dict[str, str]:
    """Parse all frontmatter key-value pairs (copied from docs to avoid circular import)."""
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


# --- Path helpers ---

def _project_doc_dir(project_id: str, kind: str) -> Path:
    """Get the directory for a project doc kind (lazy import to avoid circular)."""
    from lens.domains.projects.docs import _project_doc_dir as _impl
    return _impl(project_id, kind)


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
        from lens.domains.projects._helpers import _project_internal_workspace_dir
        comments_dir = _project_internal_workspace_dir(project.id) / "code-comments"
    comments_dir.mkdir(parents=True, exist_ok=True)
    return comments_dir / f"{_slugify_project_doc_slug(slug)}.json"


def _project_plan_comment_notifications_path(project_id: str) -> Path:
    comments_dir = _project_doc_dir(project_id, "plans") / ".comments"
    comments_dir.mkdir(parents=True, exist_ok=True)
    return comments_dir / ".pending-notifications.json"


# --- Payload read/write ---

def _project_plan_comments_payload(
    project_id: str,
    kind: str,
    slug: str,
) -> ProjectPlanCommentsResult:
    project_id = _validate_project_id(project_id)
    kind = _validate_project_comment_kind(kind)
    slug = _slugify_project_doc_slug(slug)
    path = _project_plan_comments_path(project_id, kind, slug)
    payload = read_object(
        path,
        default={},
        malformed_policy="default",
        log_context="projects.comments",
    )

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
    content = {
        "schema": _PROJECT_PLAN_COMMENTS_SCHEMA,
        "project_id": result.project_id,
        "kind": result.kind,
        "slug": result.slug,
        "round": result.round,
        "comments": [comment.model_dump() for comment in result.comments],
        "updated_at": int(time.time() * 1000),
    }
    write_object(path, content)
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


def _project_plan_open_comment_count(project_id: str, slug: str) -> int:
    return _project_plan_comments_payload(project_id, "plans", slug).open_count


def _normalize_comment_owner_identity(value: str | None) -> str:
    cleaned = str(value or "").strip().lower()
    for prefix in ("profile:", "agent:", "user:"):
        if cleaned.startswith(prefix):
            return cleaned[len(prefix):].strip()
    return cleaned


def _project_plan_comment_notification_message(
    *,
    event: str,
    kind: str,
    project_id: str,
    slug: str,
    owner: str,
    comment: ProjectPlanComment,
    reply_id: str | None = None,
) -> str:
    body_label = "Comment"
    body_text = comment.body
    reply_meta = ""
    if event == "reply" and reply_id:
        reply = next((item for item in comment.replies if item.id == reply_id), None)
        if reply is None:
            raise ValueError(f"reply {reply_id!r} not found on comment {comment.id!r}")
        body_label = "Reply"
        body_text = reply.body
        reply_meta = f" Reply id: {reply_id}."
    if kind == "code":
        try:
            details = json.loads(comment.anchor or "{}") if comment.anchor else {}
        except Exception:
            details = {}
        file_path = str(details.get("file") or slug)
        line = details.get("line")
        line_text = f":{line}" if line else ""
        verb = "New code comment" if event == "created" else "Code comment reply"
        quote = f"\nQuote: {comment.quote}" if comment.quote else ""
        return (
            f"{verb} for {file_path}{line_text}. Project: {project_id}. "
            f"Comment id: {comment.id}.{reply_meta} Session: {owner}.{quote}\n"
            f"{body_label}: {body_text}"
        )
    verb = "New plan comment" if event == "created" else "Plan comment reply"
    quote = f"\nQuote: {comment.quote}" if comment.quote else ""
    return (
        f"{verb} for {slug}. Project: {project_id}. "
        f"Comment id: {comment.id}.{reply_meta} Owner: {owner}.{quote}\n"
        f"{body_label}: {body_text}"
    )


def _read_project_plan_comment_notifications(project_id: str) -> list[dict[str, Any]]:
    path = _project_plan_comment_notifications_path(project_id)
    decoded = read_object(
        path,
        default={},
        malformed_policy="default",
        log_context="projects.comment-notifications",
    )
    raw_items = decoded.get("notifications") if isinstance(decoded, dict) else []
    # The queue file is absent until the first deferred delivery.
    if not isinstance(raw_items, list):
        return []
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
    write_object(path, payload)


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
    reply_id: str | None = None,
    app_handle: "AppHandle | None" = None,
) -> bool:
    """Deliver a live runtime notification, or persist it for later delivery."""
    message = _project_plan_comment_notification_message(
        event=event,
        kind=kind,
        project_id=project_id,
        slug=slug,
        owner=owner,
        comment=comment,
        reply_id=reply_id,
    )
    try:
        from lens.runtime.egregore_adapter import agent_factory
        delivered = agent_factory.notify_runtime_session(
            owner,
            message,
            source="lens.project_code_comments" if kind == "code" else "lens.project_plan_comments",
            level="info",
            app_handle=app_handle,
        )
    except Exception:
        logger.exception(
            "[projects.plan-comments] runtime notification failed project_id=%s kind=%s slug=%s owner=%s event=%s",
            project_id,
            kind,
            slug,
            owner,
            event,
        )
        delivered = False
    if delivered:
        return True
    try:
        _enqueue_project_plan_comment_notification(
            project_id=project_id,
            kind=kind,
            slug=slug,
            owner=owner,
            event=event,
            comment=comment,
            message=message,
        )
    except Exception:
        # The comment is already durable. Rejecting the command would invite
        # a duplicate submission and suppress the normal change event.
        logger.exception(
            "[projects.plan-comments] could not queue notification project_id=%s comment_id=%s event=%s",
            project_id, comment.id, event,
        )
    return False


async def _deliver_project_plan_comment_notification_async(
    *,
    project_id: str,
    kind: str = "plans",
    slug: str,
    owner: str,
    event: str,
    comment: ProjectPlanComment,
    reply_id: str | None = None,
    app_handle: "AppHandle | None" = None,
) -> bool:
    """Deliver a comment notice through Nexus by durable agent ID.

    Only falls back to the pending file (with a loud warning) when Nexus
    delivery itself fails or the owner cannot be resolved to a live agent ID.
    """
    message = _project_plan_comment_notification_message(
        event=event,
        kind=kind,
        project_id=project_id,
        slug=slug,
        owner=owner,
        comment=comment,
        reply_id=reply_id,
    )
    if app_handle is not None and owner.strip():
        key_parts = f"plan-comment|{project_id}|{kind}|{slug}|{comment.id}|{event}"
        if reply_id:
            key_parts += f"|{reply_id}"
        idempotency_key = hashlib.sha256(key_parts.encode("utf-8")).hexdigest()[:32]
        try:
            from lens.domains.board import delivery as board_delivery

            await board_delivery.deliver_via_lens_nexus_async(
                app_handle,
                owner,
                message,
                priority="normal",
                idempotency_key=idempotency_key,
            )
            return True
        except Exception as exc:
            logger.warning(
                "[projects.plan-comments] Nexus delivery failed project_id=%s kind=%s slug=%s owner=%s event=%s: %s",
                project_id,
                kind,
                slug,
                owner,
                event,
                exc,
            )
    try:
        from lens.runtime.egregore_adapter import agent_factory

        delivered = agent_factory.notify_runtime_session(
            owner,
            message,
            source="lens.project_code_comments" if kind == "code" else "lens.project_plan_comments",
            level="info",
            app_handle=app_handle,
        )
    except Exception:
        logger.exception(
            "[projects.plan-comments] runtime notification failed project_id=%s kind=%s slug=%s owner=%s event=%s",
            project_id,
            kind,
            slug,
            owner,
            event,
        )
        delivered = False
    if delivered:
        return True
    logger.warning(
        "[projects.plan-comments] queued undelivered notification project_id=%s kind=%s slug=%s owner=%s event=%s",
        project_id,
        kind,
        slug,
        owner,
        event,
    )
    try:
        _enqueue_project_plan_comment_notification(
            project_id=project_id,
            kind=kind,
            slug=slug,
            owner=owner,
            event=event,
            comment=comment,
            message=message,
        )
    except Exception:
        logger.exception(
            "[projects.plan-comments] could not queue notification project_id=%s comment_id=%s event=%s",
            project_id, comment.id, event,
        )
    return False


async def _route_project_plan_comment_notification_async(
    result: ProjectPlanCommentsResult,
    comment: ProjectPlanComment,
    event: str,
    session_id: str | None = None,
    reply_id: str | None = None,
    app_handle: "AppHandle | None" = None,
) -> None:
    """Async router: delivers plan/code comment notices through Nexus by agent ID."""
    if result.kind == "code":
        await _deliver_project_plan_comment_notification_async(
            project_id=result.project_id,
            kind=result.kind,
            slug=result.slug,
            owner=str(session_id or ""),
            event=event,
            comment=comment,
            reply_id=reply_id,
            app_handle=app_handle,
        )
        return
    if result.kind != "plans":
        return
    try:
        from lens.domains.projects.docs import _project_doc_path, _project_doc_from_path
        path = _project_doc_path(result.project_id, "plans", result.slug)
        doc = _project_doc_from_path(result.project_id, "plans", path)
    except Exception:
        logger.debug("[projects] cannot route comment for missing plan %s", result.slug)
        return
    owner = str(doc.owner or "").strip()
    if not owner:
        return
    await _deliver_project_plan_comment_notification_async(
        project_id=result.project_id,
        kind=result.kind,
        slug=result.slug,
        owner=owner,
        event=event,
        comment=comment,
        reply_id=reply_id,
        app_handle=app_handle,
    )


def _route_project_plan_comment_notification(
    result: ProjectPlanCommentsResult,
    comment: ProjectPlanComment,
    event: str,
    session_id: str | None = None,
    app_handle: "AppHandle | None" = None,
) -> None:
    """Route notification to the comment owner when a runtime session is live."""
    if result.kind == "code":
        _deliver_project_plan_comment_notification(
            project_id=result.project_id,
            kind=result.kind,
            slug=result.slug,
            owner=str(session_id or ""),
            event=event,
            comment=comment,
            app_handle=app_handle,
        )
        return
    if result.kind != "plans":
        return
    try:
        from lens.domains.projects.docs import _project_doc_path, _project_doc_from_path, _validate_project_doc_kind
        path = _project_doc_path(result.project_id, "plans", result.slug)
        doc = _project_doc_from_path(result.project_id, "plans", path)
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
        app_handle=app_handle,
    )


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


def _find_quote_offset(content: str, quote: str) -> int | None:
    """Only one matching passage proves a legacy selection, regardless of distance."""
    words = quote.split()
    if not words:
        return None
    # Allow reflow within a paragraph. Count exact and reflowed copies together,
    # including overlapping matches. The old offset cannot disambiguate them.
    gap = r"(?:[^\S\n]+|[^\S\n]*\n[^\S\n]*)"
    pattern = re.compile(gap.join(re.escape(part) for part in words))
    match = pattern.search(content)
    if not match or pattern.search(content, match.start() + 1):
        return None
    # The reader captures offsets with JavaScript String.indexOf (UTF-16).
    return len(content[:match.start()].encode("utf-16-le")) // 2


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
        next_offset = _find_quote_offset(content, comment.quote)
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


def _page_write_lock():
    from lens.domains.projects.docs import _PAGE_WRITE_LOCK

    return _PAGE_WRITE_LOCK


def _stamp_project_plan_comment_round(
    *,
    project_id: str,
    kind: str,
    slug: str,
    content: str,
    author: str | None = None,
    profile_id: str | None = None,
) -> ProjectPlanCommentsResult:
    with _page_write_lock():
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


# --- command implementations ---

async def plan_comments_get_impl(
    body: ProjectPlanCommentsGetArgs,
    app_handle: "AppHandle",
) -> ProjectPlanCommentsResult:
    return _project_plan_comments_payload(body.project_id, body.kind, body.slug)


async def plan_comments_add_impl(
    body: ProjectPlanCommentAddArgs,
    app_handle: "AppHandle",
) -> ProjectPlanCommentsResult:
    with _page_write_lock():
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
    await _route_project_plan_comment_notification_async(
        written,
        written.comments[-1],
        "created",
        session_id=body.session_id,
        app_handle=app_handle,
    )
    from lens.domains.projects.docs import _emit_project_doc_bus_fact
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


async def plan_comments_reply_impl(
    body: ProjectPlanCommentReplyArgs,
    app_handle: "AppHandle",
) -> ProjectPlanCommentsResult:
    with _page_write_lock():
        result = _project_plan_comments_payload(body.project_id, body.kind, body.slug)
        comment = _find_project_plan_comment(result.comments, body.comment_id)
        now = int(time.time() * 1000)
        round_value = _comment_round(body.round, result.round)
        new_reply_id = uuid.uuid4().hex
        comment.replies.append(
            ProjectPlanCommentReply(
                id=new_reply_id,
                author=body.author,
                body=str(body.body or ""),
                round=round_value,
                created_at=now,
            )
        )
        comment.updated_at = now
        result.round = max(result.round, round_value)
        written = _write_project_plan_comments_payload(result)
    await _route_project_plan_comment_notification_async(
        written,
        _find_project_plan_comment(written.comments, body.comment_id),
        "reply",
        session_id=body.session_id,
        reply_id=new_reply_id,
        app_handle=app_handle,
    )
    from lens.domains.projects.docs import _emit_project_doc_bus_fact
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


async def plan_comments_resolve_impl(
    body: ProjectPlanCommentResolveArgs,
    app_handle: "AppHandle",
) -> ProjectPlanCommentsResult:
    with _page_write_lock():
        result = _project_plan_comments_payload(body.project_id, body.kind, body.slug)
        comment = _find_project_plan_comment(result.comments, body.comment_id)
        now = int(time.time() * 1000)
        round_value = _comment_round(body.round, result.round)
        comment.resolved = bool(body.resolved)
        comment.resolved_round = round_value if comment.resolved else None
        comment.updated_at = now
        result.round = max(result.round, round_value)
        written = _write_project_plan_comments_payload(result)
    from lens.domains.projects.docs import _emit_project_doc_bus_fact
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
