"""Cross-project Needs-you attention queue, agent request tool backend, auto-clear, and notification hooks.

Unifies everything waiting on the operator into a single oldest-first cross-project feed:
- ``decision``: projected live from open ``action_decisions`` rows (never duplicated),
  plus any standalone decision attention items that do not reference an existing decision row.
- ``conversation``: an agent asking the operator in a chat/session, carrying
  ``agent_id``, ``session_id``, ``message_id``, and ``link``. Auto-clears when the operator
  replies after the item was created.
- ``action``: a command for the operator to run (``command``, ``cwd``) or a sign-in
  request (``sign_in_url``). Clears via explicit resolve/done (idempotent by ``id`` or ``dedupe_key``).

Design invariants:
- Single writer lock via ``_write_transaction()`` in ``ui-cache.sqlite3`` (non-rebuildable tables).
- Dedupe on open rows via partial unique index ``idx_needs_you_open_dedupe``.
  Idempotent refreshes keep original ``created_at`` (stable oldest-first order), do not burn
  the new-item rate limit, and do not re-fire notifications unless ``version_key`` or
  ``command`` supersedes the existing open item.
- Sliding-window per-agent rate limits + max open items per agent fail closed with
  ``NeedsYouRateLimitError``.
- Notification hooks (``lens.core/needs_you`` bus lane, optional host ``needs_you_notify``
  bridge event, and registered Python notifiers) run strictly post-commit and never break writes.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
import threading
import time
import uuid
from collections.abc import Callable
from datetime import datetime
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from lens.bridge_events import emit_change
from lens.bus.core_events import publish_core
from lens.domains.projects._helpers import _project_ms, _validate_project_id
from lens.domains.projects.action_board_rules import (
    has_control_character,
    multiline_text,
    single_line_text,
)
from lens.domains.projects.action_decisions import (
    _SELECT_DECISIONS,
    _decision_from_row,
)
from lens.domains.projects.action_items import _read_connection, _write_transaction
from lens.domains.projects.action_tracks import _require_project
from lens.schemas import (
    ActionDecision,
    NeedsYouActionKind,
    NeedsYouActionPayload,
    NeedsYouAskUserOption,
    NeedsYouAskUserQuestion,
    NeedsYouAskUserSet,
    NeedsYouNoteMessageArgs,
    NeedsYouNoteMessageResult,
    NeedsYouConversationPayload,
    NeedsYouCounts,
    NeedsYouDecisionPayload,
    NeedsYouItem,
    NeedsYouItemStatus,
    NeedsYouItemType,
    NeedsYouListArgs,
    NeedsYouListResult,
    NeedsYouRequestArgs,
    NeedsYouRequestResult,
    NeedsYouResolveArgs,
    NeedsYouResolveResult,
    NeedsYouVerificationResult,
    NeedsYouVerificationStatus,
)
from lens.stores.needs_you_schema import ensure_needs_you_schema

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Bounds & Rate Limits
# ---------------------------------------------------------------------------

REASON_MAX = 300
DETAIL_MAX = 4000
LINK_MAX = 2048
DEDUPE_KEY_MAX = 200
VERSION_KEY_MAX = 128
COMMAND_MAX = 4000
CWD_MAX = 1024
SIGN_IN_URL_MAX = 2048
AGENT_ID_MAX = 128
AGENT_NAME_MAX = 128
SESSION_ID_MAX = 128
MESSAGE_ID_MAX = 128
GATEWAY_URL_MAX = 512
ASK_USER_SET_ID_MAX = 64
ASK_USER_MAX_BYTES = 16 * 1024
RESOLUTION_REASON_MAX = 500
METADATA_MAX_BYTES = 8 * 1024
# In an open question: when the person last wrote to the one who asked, in ms.
PERSON_WROTE_AT = "personWroteAt"

LIST_LIMIT_DEFAULT = 100
LIST_LIMIT_MAX = 500

# Rate limits (per agent_id)
MAX_OPEN_PER_AGENT = 10
RATE_WINDOW_SEC = 600.0
MAX_NEW_PER_WINDOW = 6
MAX_CALLS_PER_WINDOW = 60

NEEDS_YOU_LANE = "lens.core/needs-you"
NEEDS_YOU_NOTIFY_EVENT = "needs_you_notify"

_VALID_TYPES: frozenset[str] = frozenset(("decision", "conversation", "action"))
_VALID_ACTION_KINDS: frozenset[str] = frozenset(("command", "sign_in", "general"))
_TYPE_SORT_ORDER: dict[str, int] = {"decision": 0, "conversation": 1, "action": 2}
_DECISION_REF_RE = re.compile(r"(?:^|[^A-Za-z0-9])D-([1-9][0-9]*)(?:$|[^A-Za-z0-9])")
_ASK_USER_SET_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_DECISION_ID_PREFIX = "decision:"

_ITEM_COLUMNS = (
    "id",
    "type",
    "status",
    "project_id",
    "agent_id",
    "agent_name",
    "reason",
    "detail",
    "link",
    "dedupe_key",
    "version_key",
    "action_kind",
    "command",
    "cwd",
    "sign_in_url",
    "session_id",
    "message_id",
    "metadata_json",
    "revision",
    "request_count",
    "created_at",
    "updated_at",
    "last_notified_at",
    "resolved_at",
    "resolved_by",
    "resolution_reason",
    "gateway_url",
    "ask_user_json",
)
_SELECT_ITEMS = "SELECT " + ", ".join(_ITEM_COLUMNS) + " FROM needs_you_items"


def _select_items_sql(conn: Any) -> str:
    cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(needs_you_items)").fetchall()}
    exprs = [col if col in cols else f"NULL AS {col}" for col in _ITEM_COLUMNS]
    return "SELECT " + ", ".join(exprs) + " FROM needs_you_items"


class NeedsYouRateLimitError(RuntimeError):
    """Raised when an agent hits the open-item cap or sliding-window rate limit."""

    def __init__(self, message: str, *, code: str = "rate_limited", retry_after_sec: int = 0) -> None:
        self.code = code
        self.retry_after_sec = max(0, int(retry_after_sec))
        super().__init__(message)


# ---------------------------------------------------------------------------
# Notification hook registry (desktop / future phone push)
# ---------------------------------------------------------------------------

NeedsYouNotifier = Callable[[dict[str, Any]], None]
_NOTIFIERS_LOCK = threading.RLock()
_NOTIFIERS: list[NeedsYouNotifier] = []


def register_needs_you_notifier(callback: NeedsYouNotifier) -> Callable[[], None]:
    """Register a post-commit hook invoked when a new/superseded Needs-you item fires."""
    with _NOTIFIERS_LOCK:
        if callback not in _NOTIFIERS:
            _NOTIFIERS.append(callback)

    def _unregister() -> None:
        unregister_needs_you_notifier(callback)

    return _unregister


def unregister_needs_you_notifier(callback: NeedsYouNotifier) -> None:
    with _NOTIFIERS_LOCK:
        try:
            _NOTIFIERS.remove(callback)
        except ValueError:
            pass


# ---------------------------------------------------------------------------
# Action-item verification hook registry
# ---------------------------------------------------------------------------

NeedsYouActionVerifier = Callable[[NeedsYouItem], NeedsYouVerificationResult | None]
_VERIFIERS_LOCK = threading.RLock()
_ACTION_VERIFIERS: list[NeedsYouActionVerifier] = []

_OPERATOR_ACTORS: frozenset[str] = frozenset(("user", "operator", "human"))
_NON_AGENT_RECIPIENTS: frozenset[str] = frozenset(("user", "operator", "human", "local", "you", "system"))
_NON_AGENT_PREFIXES: tuple[str, ...] = ("job:", "system:", "cron:")
_VALID_VERIFICATION_STATUSES: frozenset[str] = frozenset(("verified", "failed", "unverified", "skipped"))


def register_needs_you_action_verifier(verifier: NeedsYouActionVerifier) -> Callable[[], None]:
    """Register a read-only verifier called when the operator marks an action item Done."""
    with _VERIFIERS_LOCK:
        if verifier not in _ACTION_VERIFIERS:
            _ACTION_VERIFIERS.append(verifier)

    def _unregister() -> None:
        unregister_needs_you_action_verifier(verifier)

    return _unregister


def unregister_needs_you_action_verifier(verifier: NeedsYouActionVerifier) -> None:
    with _VERIFIERS_LOCK:
        try:
            _ACTION_VERIFIERS.remove(verifier)
        except ValueError:
            pass


def _verify_action_item(item: NeedsYouItem, *, now_ms: int) -> NeedsYouVerificationResult:
    with _VERIFIERS_LOCK:
        verifiers = list(_ACTION_VERIFIERS)
    for verifier in verifiers:
        try:
            result = verifier(item)
        except Exception as exc:
            logger.warning("needs_you action verifier failed for %s: %s", item.id, exc)
            return NeedsYouVerificationResult(
                status="unverified",
                detail=f"Verification check could not run ({type(exc).__name__}).",
                checker=getattr(verifier, "__name__", "verifier"),
                checked_at=now_ms,
            )
        if result is not None:
            return result
    return NeedsYouVerificationResult(
        status="unverified",
        detail="No automatic verification check available for this action.",
        checker="",
        checked_at=now_ms,
    )


def _is_notifiable_agent(agent_id: str | None, agent_name: str | None) -> str | None:
    for candidate in (agent_id, agent_name):
        cleaned = str(candidate or "").strip()
        if not cleaned:
            continue
        low = cleaned.lower()
        if low in _NON_AGENT_RECIPIENTS or any(low.startswith(p) for p in _NON_AGENT_PREFIXES):
            return None
        return cleaned
    return None


def _format_action_done_notice(
    item: NeedsYouItem,
    verification: NeedsYouVerificationResult | None,
) -> str:
    if verification is None or verification.status == "skipped":
        status_note = "marked done"
    elif verification.status == "verified":
        status_note = f"verified: {verification.detail}" if verification.detail else "verified"
    else:
        status_note = f"unverified: {verification.detail}" if verification.detail else "unverified"
    return f'The operator marked Needs-you action "{item.reason}" done ({status_note}).'


async def _notify_agent_action_done(
    app_handle: Any,
    item: NeedsYouItem,
    verification: NeedsYouVerificationResult | None,
) -> tuple[bool, str | None]:
    """Best-effort post-commit Nexus notification telling the requesting agent Operator marked it Done."""
    return await _notify_asker(
        app_handle, item, _format_action_done_notice(item, verification), key=f"needs-you-done-{item.id}-r{item.revision}"
    )


async def _notify_asker(app_handle: Any, item: NeedsYouItem, message: str, *, key: str) -> tuple[bool, str | None]:
    """Best-effort Nexus notification to the agent that asked."""
    recipient = _is_notifiable_agent(item.agent_id, item.agent_name)
    if not recipient:
        return False, None
    try:
        from lens.domains.board import delivery as board_delivery

        gateway_url = None
        if item.conversation is not None and item.conversation.gateway_url:
            gateway_url = item.conversation.gateway_url
        elif item.action is not None and item.action.gateway_url:
            gateway_url = item.action.gateway_url
        elif isinstance(item.metadata.get("gatewayUrl"), str) and item.metadata["gatewayUrl"].strip():
            gateway_url = item.metadata["gatewayUrl"].strip()
        await board_delivery.deliver_via_lens_nexus_async(
            app_handle,
            recipient,
            message,
            priority="normal",
            idempotency_key=key,
            gateway_url=gateway_url,
        )
        return True, None
    except Exception as exc:
        logger.debug("needs_you notification skipped for %s (%s): %s", item.id, recipient, exc)
        return False, str(exc)[:200]


def _notify_payload(item: NeedsYouItem, *, event_type: str, superseded: bool = False) -> dict[str, Any]:
    return {
        "id": item.id,
        "ref": item.ref,
        "type": item.type,
        "status": item.status,
        "event": event_type,
        "superseded": superseded,
        "projectId": item.project_id,
        "projectName": item.project_name,
        "agentId": item.agent_id,
        "agentName": item.agent_name,
        "reason": item.reason,
        "link": item.link,
        "dedupeKey": item.dedupe_key,
        "versionKey": item.version_key,
        "revision": item.revision,
        "createdAt": item.created_at,
        "updatedAt": item.updated_at,
    }


def _emit_post_commit(
    app_handle: Any,
    item: NeedsYouItem,
    *,
    event_type: str,
    notify: bool,
    superseded: bool = False,
) -> None:
    payload = _notify_payload(item, event_type=event_type, superseded=superseded)
    publish_core(NEEDS_YOU_LANE, event_type, payload, by="lens.needs_you")
    if notify:
        if app_handle is not None and hasattr(app_handle, "emit"):
            try:
                emit_change(app_handle, NEEDS_YOU_NOTIFY_EVENT, payload)
            except Exception:
                logger.exception("needs_you bridge notification failed for %s", item.id)
        with _NOTIFIERS_LOCK:
            callbacks = list(_NOTIFIERS)
        for callback in callbacks:
            try:
                callback(dict(payload))
            except Exception:
                logger.exception("needs_you notifier hook failed for %s", item.id)


# ---------------------------------------------------------------------------
# Validation helpers
# ---------------------------------------------------------------------------

def _validate_type(value: Any) -> NeedsYouItemType:
    if not isinstance(value, str) or value not in _VALID_TYPES:
        raise ValueError("type must be 'decision', 'conversation', or 'action'")
    return value  # type: ignore[return-value]


def _validate_optional_single_line(value: Any, label: str, *, max_len: int) -> str | None:
    if value is None:
        return None
    cleaned = single_line_text(value, label, max_len=max_len, required=False)
    return cleaned or None


def _validate_sign_in_url(value: Any) -> str | None:
    if value is None:
        return None
    cleaned = single_line_text(value, "sign_in_url", max_len=SIGN_IN_URL_MAX, required=False)
    if not cleaned:
        return None
    if re.fullmatch(
        r"lens://settings/accounts\?action=sign_in&harness=(?:agy|claude|codex|opencode|hermes)"
        r"&accountId=acc_[0-7][0-9A-HJKMNP-TV-Z]{25}",
        cleaned,
    ):
        return cleaned
    parsed = urlsplit(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Expected an HTTP(S) sign-in URL or a Lens Accounts sign-in link")
    return cleaned


def _validate_gateway_url(value: Any) -> str | None:
    if value is None:
        return None
    cleaned = single_line_text(value, "gateway_url", max_len=GATEWAY_URL_MAX, required=False)
    if not cleaned:
        return None
    parsed = urlsplit(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("gateway_url must be a valid http:// or https:// URL")
    return cleaned.rstrip("/")


def _validate_ask_user_set_id(value: Any) -> str | None:
    if value is None:
        return None
    cleaned = single_line_text(value, "ask_user_set_id", max_len=ASK_USER_SET_ID_MAX, required=False)
    if not cleaned:
        return None
    if not _ASK_USER_SET_ID_RE.fullmatch(cleaned):
        raise ValueError("ask_user_set_id must be 1-64 letters, digits, '_' or '-'")
    return cleaned


def _parse_ask_user_expires_at(raw_expires_at: Any) -> int | None:
    if raw_expires_at is None:
        return None
    if isinstance(raw_expires_at, bool):
        raise ValueError("ask_user.expires_at must be an epoch-ms integer or ISO-8601 timestamp")
    if isinstance(raw_expires_at, int):
        if raw_expires_at <= 0:
            raise ValueError("ask_user.expires_at must be positive")
        return raw_expires_at
    if isinstance(raw_expires_at, str):
        cleaned = raw_expires_at.strip()
        if not cleaned:
            return None
        try:
            iso = cleaned[:-1] + "+00:00" if cleaned.endswith("Z") else cleaned
            dt = datetime.fromisoformat(iso)
            return int(dt.timestamp() * 1000)
        except ValueError as exc:
            raise ValueError("ask_user.expires_at must be a valid ISO-8601 timestamp") from exc
    raise ValueError("ask_user.expires_at must be an epoch-ms integer or ISO-8601 timestamp")


def _validate_ask_user_payload(
    *,
    item_type: NeedsYouItemType,
    raw_ask_user: Any,
    raw_set_id: Any,
    now_sec: float,
) -> str | None:
    """Validate optional AskUser question set or set-id reference for conversation items."""
    explicit_set_id = _validate_ask_user_set_id(raw_set_id)
    if raw_ask_user is None and explicit_set_id is None:
        return None
    if item_type != "conversation":
        raise ValueError("ask_user and ask_user_set_id are only valid for conversation items")
    if raw_ask_user is None:
        return json.dumps({"set_id": explicit_set_id}, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    if not isinstance(raw_ask_user, dict):
        raise ValueError("ask_user must be a JSON object")

    from lens.mcp.ask_user import AskUserInputError, validate_ask_user

    raw_embedded_set_id = raw_ask_user.get("set_id")
    if raw_embedded_set_id is None:
        raw_embedded_set_id = raw_ask_user.get("setId")
    embedded_set_id = _validate_ask_user_set_id(raw_embedded_set_id)
    if explicit_set_id and embedded_set_id and explicit_set_id != embedded_set_id:
        raise ValueError("ask_user_set_id does not match ask_user.set_id")
    set_id = embedded_set_id or explicit_set_id or f"ask_{secrets.token_hex(6)}"

    # Normalize accepted camelCase/snake_case input into the single canonical lens.mcp.ask_user shape.
    raw_questions = raw_ask_user.get("questions")
    if not isinstance(raw_questions, list):
        raise ValueError("ask_user.questions must be a list of 1-4 questions")
    normalized_questions: list[dict[str, Any]] = []
    for raw_q in raw_questions:
        if not isinstance(raw_q, dict):
            raise ValueError("ask_user.questions entries must be objects")
        q_dict: dict[str, Any] = {}
        if raw_q.get("id") is not None:
            q_dict["id"] = raw_q["id"]
        q_dict["header"] = raw_q.get("header")
        q_dict["question"] = raw_q.get("question")
        if "multiSelect" in raw_q:
            q_dict["multiSelect"] = raw_q["multiSelect"]
        elif "multi_select" in raw_q:
            q_dict["multiSelect"] = raw_q["multi_select"]
        raw_opts = raw_q.get("options")
        if not isinstance(raw_opts, list):
            raise ValueError("ask_user question options must be a list")
        norm_opts: list[dict[str, Any]] = []
        for raw_opt in raw_opts:
            if not isinstance(raw_opt, dict):
                raise ValueError("ask_user question option must be an object")
            label = raw_opt.get("label")
            rec = raw_opt.get("recommended")
            if rec is not None and not isinstance(rec, bool):
                raise ValueError("ask_user option.recommended must be a boolean")
            if rec is True and isinstance(label, str) and not label.lower().rstrip().endswith("(recommended)"):
                label = f"{label.rstrip()} (Recommended)"
            opt_dict: dict[str, Any] = {"label": label}
            if raw_opt.get("description") is not None:
                opt_dict["description"] = raw_opt["description"]
            norm_opts.append(opt_dict)
        q_dict["options"] = norm_opts
        normalized_questions.append(q_dict)

    ask_args: dict[str, Any] = {"questions": normalized_questions}
    if raw_ask_user.get("mode") is not None:
        ask_args["mode"] = raw_ask_user["mode"]
    raw_exp_sec = raw_ask_user.get("expires_in_seconds")
    if raw_exp_sec is None:
        raw_exp_sec = raw_ask_user.get("expiresInSeconds")
    if raw_exp_sec is not None:
        ask_args["expires_in_seconds"] = raw_exp_sec

    try:
        validated = validate_ask_user(ask_args)
    except AskUserInputError as exc:
        raise ValueError(f"ask_user: {exc}") from exc

    raw_exp_at = raw_ask_user.get("expires_at")
    if raw_exp_at is None:
        raw_exp_at = raw_ask_user.get("expiresAt")
    expires_at_ms = _parse_ask_user_expires_at(raw_exp_at)
    if expires_at_ms is None and validated.expires_in_seconds is not None:
        expires_at_ms = int((now_sec + validated.expires_in_seconds) * 1000)

    stored = {
        "set_id": set_id,
        "mode": validated.mode,
        "expires_at": expires_at_ms,
        "questions": [
            {
                "id": q.id,
                "header": q.header,
                "question": q.question,
                "multi_select": q.multi_select,
                "options": [
                    {
                        "label": opt.label,
                        "description": opt.description,
                        "recommended": opt.recommended,
                    }
                    for opt in q.options
                ],
            }
            for q in validated.questions
        ],
    }
    encoded = json.dumps(stored, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    if len(encoded.encode("utf-8")) > ASK_USER_MAX_BYTES:
        raise ValueError(f"ask_user exceeds {ASK_USER_MAX_BYTES} bytes")
    return encoded


def _parse_stored_ask_user(raw_json: Any) -> tuple[NeedsYouAskUserSet | None, str | None]:
    if not isinstance(raw_json, str) or not raw_json.strip():
        return None, None
    try:
        parsed = json.loads(raw_json)
    except ValueError:
        return None, None
    if not isinstance(parsed, dict):
        return None, None
    set_id = parsed.get("set_id")
    if not isinstance(set_id, str) or not set_id.strip():
        return None, None
    raw_questions = parsed.get("questions")
    if not isinstance(raw_questions, list) or not raw_questions:
        return None, set_id
    try:
        ask_set = NeedsYouAskUserSet(
            set_id=set_id,
            mode="sterile" if parsed.get("mode") == "sterile" else "interactive",
            expires_at=parsed.get("expires_at") if isinstance(parsed.get("expires_at"), int) else None,
            questions=[
                NeedsYouAskUserQuestion(
                    id=str(q["id"]),
                    header=str(q["header"]),
                    question=str(q["question"]),
                    multi_select=bool(q.get("multi_select", False)),
                    options=[
                        NeedsYouAskUserOption(
                            label=str(opt["label"]),
                            description=None if opt.get("description") is None else str(opt["description"]),
                            recommended=bool(opt.get("recommended", False)),
                        )
                        for opt in q.get("options", [])
                    ],
                )
                for q in raw_questions
            ],
        )
    except Exception:
        return None, set_id
    return ask_set, set_id


def _validate_metadata(value: Any) -> str:
    if value is None:
        return "{}"
    if not isinstance(value, dict):
        raise ValueError("metadata must be a JSON object")
    try:
        encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise ValueError("metadata must be JSON-serializable") from exc
    if len(encoded.encode("utf-8")) > METADATA_MAX_BYTES:
        raise ValueError(f"metadata exceeds {METADATA_MAX_BYTES} bytes")
    return encoded


def _resolve_action_kind(
    item_type: NeedsYouItemType,
    explicit: str | None,
    command: str | None,
    sign_in_url: str | None,
) -> str:
    if item_type != "action":
        return ""
    if explicit is not None:
        if explicit not in _VALID_ACTION_KINDS:
            raise ValueError("action_kind must be 'command', 'sign_in', or 'general'")
        return explicit
    if command:
        return "command"
    if sign_in_url:
        return "sign_in"
    return "general"


def _normalize_dedupe_key(
    explicit: str | None,
    *,
    item_type: NeedsYouItemType,
    agent_id: str,
    link: str,
    reason: str,
    command: str | None,
    sign_in_url: str | None,
    session_id: str | None,
) -> str:
    if explicit is not None and explicit.strip():
        return single_line_text(explicit, "dedupe_key", max_len=DEDUPE_KEY_MAX, required=True)
    if item_type == "conversation":
        target = (session_id or link or reason).strip().lower()
    elif item_type == "action":
        target = (command or sign_in_url or link or reason).strip().lower()
    else:
        target = (link or reason).strip().lower()
    base = f"{item_type}:{agent_id.strip().lower()}:{target}"
    return base[:DEDUPE_KEY_MAX]


def _project_names_map(conn: Any) -> dict[str, str]:
    try:
        rows = conn.execute("SELECT id, name FROM projects").fetchall()
    except Exception:
        return {}
    return {str(row[0]): str(row[1]) for row in rows if row[0]}


# ---------------------------------------------------------------------------
# Row -> NeedsYouItem projection
# ---------------------------------------------------------------------------

def _decision_to_needs_you(decision: ActionDecision, project_names: dict[str, str]) -> NeedsYouItem:
    status: NeedsYouItemStatus = (
        "open"
        if decision.state == "open"
        else ("resolved" if decision.state == "decided" else "dismissed")
    )
    if decision.asker is not None:
        agent_id = decision.asker.id
        agent_name = decision.asker.id
    else:
        agent_id = decision.asked_by.id
        agent_name = decision.asked_by.label or decision.asked_by.id
    project_name = project_names.get(decision.project_id) if decision.project_id else None
    resolved_by: str | None = None
    resolution_reason = ""
    if decision.answer is not None:
        resolved_by = decision.answer.by.label or decision.answer.by.id
        resolution_reason = decision.answer.option_label or decision.answer.text or decision.answer.note or ""
    return NeedsYouItem(
        id=f"{_DECISION_ID_PREFIX}{decision.id}",
        ref=decision.ref,
        type="decision",
        status=status,
        project_id=decision.project_id,
        project_name=project_name,
        agent_id=agent_id,
        agent_name=agent_name,
        reason=decision.title,
        detail=decision.context,
        link=decision.ref,
        dedupe_key=f"decision:{decision.id}",
        version_key="",
        created_at=decision.created_at,
        updated_at=decision.updated_at,
        revision=decision.revision,
        request_count=1,
        resolved_at=decision.decided_at,
        resolved_by=resolved_by,
        resolution_reason=resolution_reason,
        decision=NeedsYouDecisionPayload(
            id=decision.id,
            ref=decision.ref,
            context=decision.context,
            area=decision.area,
            options=decision.options,
            recommended_key=decision.recommended_key,
            recommendation=decision.recommendation,
            revision=decision.revision,
        ),
        metadata={},
    )


def _row_to_item(row: tuple[Any, ...], project_names: dict[str, str]) -> NeedsYouItem:
    (
        item_id,
        item_type,
        status,
        project_id,
        agent_id,
        agent_name,
        reason,
        detail,
        link,
        dedupe_key,
        version_key,
        action_kind,
        command,
        cwd,
        sign_in_url,
        session_id,
        message_id,
        metadata_json,
        revision,
        request_count,
        created_at,
        updated_at,
        _last_notified_at,
        resolved_at,
        resolved_by,
        resolution_reason,
        gateway_url,
        ask_user_json,
    ) = row
    project_id_str = None if project_id is None else str(project_id)
    project_name = project_names.get(project_id_str) if project_id_str else None
    try:
        parsed_meta = json.loads(str(metadata_json or "{}"))
        metadata = parsed_meta if isinstance(parsed_meta, dict) else {}
    except ValueError:
        metadata = {}
    conv_payload: NeedsYouConversationPayload | None = None
    action_payload: NeedsYouActionPayload | None = None
    if item_type == "conversation":
        ask_user_set, ask_user_set_id = _parse_stored_ask_user(ask_user_json)
        conv_payload = NeedsYouConversationPayload(
            agent_id=str(agent_id),
            agent_name=str(agent_name or agent_id),
            session_id=None if session_id is None else str(session_id),
            message_id=None if message_id is None else str(message_id),
            gateway_url=None if gateway_url is None else str(gateway_url),
            link=str(link or ""),
            ask_user=ask_user_set,
            ask_user_set_id=ask_user_set_id,
        )
    elif item_type == "action":
        ak: NeedsYouActionKind = (
            action_kind if action_kind in _VALID_ACTION_KINDS else "general"
        )  # type: ignore[assignment]
        raw_ver = metadata.get("verification") if isinstance(metadata.get("verification"), dict) else None
        ver_status: NeedsYouVerificationStatus | None = None
        ver_detail = ""
        if isinstance(raw_ver, dict):
            raw_st = raw_ver.get("status")
            if isinstance(raw_st, str) and raw_st in _VALID_VERIFICATION_STATUSES:
                ver_status = raw_st  # type: ignore[assignment]
            raw_dt = raw_ver.get("detail")
            if isinstance(raw_dt, str):
                ver_detail = raw_dt
        action_payload = NeedsYouActionPayload(
            action_kind=ak,
            command=None if command is None else str(command),
            cwd=None if cwd is None else str(cwd),
            sign_in_url=None if sign_in_url is None else str(sign_in_url),
            gateway_url=None if gateway_url is None else str(gateway_url),
            link=str(link or ""),
            verification_status=ver_status,
            verification_detail=ver_detail,
        )
    return NeedsYouItem(
        id=str(item_id),
        ref="",
        type=str(item_type),  # type: ignore[arg-type]
        status=str(status),  # type: ignore[arg-type]
        project_id=project_id_str,
        project_name=project_name,
        agent_id=str(agent_id),
        agent_name=str(agent_name or agent_id),
        reason=str(reason),
        detail=str(detail or ""),
        link=str(link or ""),
        dedupe_key=str(dedupe_key),
        version_key=str(version_key or ""),
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        revision=int(revision),
        request_count=int(request_count),
        resolved_at=None if resolved_at is None else _project_ms(resolved_at),
        resolved_by=None if resolved_by is None else str(resolved_by),
        resolution_reason=str(resolution_reason or ""),
        conversation=conv_payload,
        action=action_payload,
        metadata=metadata,
    )


def _lookup_existing_decision_in_conn(
    conn: Any,
    *,
    link: str,
    dedupe_key: str | None,
) -> ActionDecision | None:
    """Resolve an existing ``action_decisions`` row referenced by link or dedupe_key."""
    candidates = [c for c in (link, dedupe_key or "") if c]
    for candidate in candidates:
        stripped = candidate.strip()
        if stripped.startswith(_DECISION_ID_PREFIX):
            dec_id = stripped[len(_DECISION_ID_PREFIX):].strip()
            if dec_id:
                row = conn.execute(f"{_SELECT_DECISIONS} WHERE d.id = ?", (dec_id,)).fetchone()
                if row is not None:
                    return _decision_from_row(row)
        match = _DECISION_REF_RE.search(stripped)
        if match:
            ref_num = int(match.group(1))
            row = conn.execute(f"{_SELECT_DECISIONS} WHERE d.ref_number = ?", (ref_num,)).fetchone()
            if row is not None:
                return _decision_from_row(row)
    return None


def _ensure_tables_ready() -> None:
    """Ensure the Needs-you tables exist before opening a write transaction.

    ``ensure_steps`` manages its own ``BEGIN IMMEDIATE`` transaction when any
    object is missing and is a fast read-only check once current.
    """
    with _read_connection() as conn:
        ensure_needs_you_schema(conn)


# ---------------------------------------------------------------------------
# Public implementation functions
# ---------------------------------------------------------------------------

def needs_you_list_sync(body: NeedsYouListArgs) -> NeedsYouListResult:
    project_id = None if body.project_id is None else _validate_project_id(body.project_id)
    type_filter: set[str] | None = None
    if body.types is not None:
        type_filter = {_validate_type(t) for t in body.types}
    limit = LIST_LIMIT_DEFAULT if body.limit is None else body.limit
    if type(limit) is not int or not 1 <= limit <= LIST_LIMIT_MAX:
        raise ValueError(f"limit must be 1-{LIST_LIMIT_MAX}")

    with _read_connection() as conn:
        has_needs_you = (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'needs_you_items'"
            ).fetchone()
            is not None
        )
        conn.execute("BEGIN")
        try:
            project_names = _project_names_map(conn)

            # 1. Live action_decisions projection
            dec_conds: list[str] = []
            dec_params: list[Any] = []
            if not body.include_resolved:
                dec_conds.append("d.state = 'open'")
            if project_id is not None:
                dec_conds.append("d.project_id = ?")
                dec_params.append(project_id)
            dec_where = f" WHERE {' AND '.join(dec_conds)}" if dec_conds else ""
            dec_rows = conn.execute(
                f"{_SELECT_DECISIONS}{dec_where} ORDER BY d.created_at ASC, d.ref_number ASC",
                tuple(dec_params),
            ).fetchall()
            decisions = [_decision_to_needs_you(_decision_from_row(r), project_names) for r in dec_rows]

            # 2. Dedicated needs_you_items rows
            ny_items: list[NeedsYouItem] = []
            if has_needs_you:
                ny_conds: list[str] = []
                ny_params: list[Any] = []
                if not body.include_resolved:
                    ny_conds.append("status = 'open'")
                if project_id is not None:
                    ny_conds.append("project_id = ?")
                    ny_params.append(project_id)
                ny_where = f" WHERE {' AND '.join(ny_conds)}" if ny_conds else ""
                select_sql = _select_items_sql(conn)
                ny_rows = conn.execute(
                    f"{select_sql}{ny_where} ORDER BY created_at ASC, id ASC",
                    tuple(ny_params),
                ).fetchall()
                ny_items = [_row_to_item(r, project_names) for r in ny_rows]
        finally:
            conn.rollback()

    combined = [*decisions, *ny_items]
    counts = {"decision": 0, "conversation": 0, "action": 0}
    for item in combined:
        if item.status == "open":
            counts[item.type] += 1

    if type_filter is not None:
        combined = [item for item in combined if item.type in type_filter]

    combined.sort(key=lambda item: (item.created_at, _TYPE_SORT_ORDER.get(item.type, 9), item.id))
    has_more = len(combined) > limit
    page = combined[:limit]
    return NeedsYouListResult(
        items=page,
        counts=NeedsYouCounts(
            total=counts["decision"] + counts["conversation"] + counts["action"],
            decision=counts["decision"],
            conversation=counts["conversation"],
            action=counts["action"],
        ),
        has_more=has_more,
        limit=limit,
    )


async def needs_you_list_impl(body: NeedsYouListArgs, _app_handle: "AppHandle") -> NeedsYouListResult:
    return needs_you_list_sync(body)


def needs_you_request_sync(
    body: NeedsYouRequestArgs,
    app_handle: Any = None,
    *,
    now_fn: Callable[[], float] | None = None,
) -> NeedsYouRequestResult:
    item_type = _validate_type(body.type)
    reason = single_line_text(body.reason, "reason", max_len=REASON_MAX, required=True)
    detail = multiline_text(body.detail, "detail", max_len=DETAIL_MAX)
    link = single_line_text(body.link, "link", max_len=LINK_MAX, required=False)
    agent_id = single_line_text(body.agent_id, "agent_id", max_len=AGENT_ID_MAX, required=True)
    agent_name = single_line_text(body.agent_name, "agent_name", max_len=AGENT_NAME_MAX, required=False) or agent_id
    project_id = None if body.project_id is None else _validate_project_id(body.project_id)
    version_key = single_line_text(body.version_key, "version_key", max_len=VERSION_KEY_MAX, required=False)
    command = (
        multiline_text(body.command, "command", max_len=COMMAND_MAX).strip()
        if body.command is not None
        else None
    )
    if command == "":
        command = None
    cwd = _validate_optional_single_line(body.cwd, "cwd", max_len=CWD_MAX)
    sign_in_url = _validate_sign_in_url(body.sign_in_url)
    session_id = _validate_optional_single_line(body.session_id, "session_id", max_len=SESSION_ID_MAX)
    message_id = _validate_optional_single_line(body.message_id, "message_id", max_len=MESSAGE_ID_MAX)
    gateway_url = _validate_gateway_url(body.gateway_url)
    clock = now_fn or time.time
    ask_user_json = _validate_ask_user_payload(
        item_type=item_type,
        raw_ask_user=body.ask_user,
        raw_set_id=body.ask_user_set_id,
        now_sec=float(clock()),
    )
    metadata_json = _validate_metadata(body.metadata)
    action_kind = _resolve_action_kind(item_type, body.action_kind, command, sign_in_url)

    dedupe_key = _normalize_dedupe_key(
        body.dedupe_key,
        item_type=item_type,
        agent_id=agent_id,
        link=link,
        reason=reason,
        command=command,
        sign_in_url=sign_in_url,
        session_id=session_id,
    )

    event_type = ""
    notified = False
    superseded = False
    created = False
    updated = False
    deduplicated = False

    _ensure_tables_ready()
    with _write_transaction() as conn:
        if project_id is not None:
            _require_project(conn, project_id)
        project_names = _project_names_map(conn)

        # Never duplicate an existing action_decisions row
        if item_type == "decision":
            existing_dec = _lookup_existing_decision_in_conn(conn, link=link, dedupe_key=body.dedupe_key)
            if existing_dec is not None:
                if existing_dec.state != "open":
                    raise ValueError(f"{existing_dec.ref} is already {existing_dec.state}")
                return NeedsYouRequestResult(
                    item=_decision_to_needs_you(existing_dec, project_names),
                    created=False,
                    updated=False,
                    deduplicated=True,
                    superseded=False,
                    notified=False,
                )

        now = float(clock())
        window_start = now - RATE_WINDOW_SEC

        # Prune old rate-limit rows opportunistically inside the write lock
        conn.execute(
            "DELETE FROM needs_you_rate_events WHERE created_at < ?",
            (now - RATE_WINDOW_SEC * 2.0,),
        )

        # Total calls safety cap (prevents tight-loop spam even on dedupe refreshes)
        total_row = conn.execute(
            "SELECT COUNT(*), MIN(created_at) FROM needs_you_rate_events"
            " WHERE agent_id = ? AND created_at > ?",
            (agent_id, window_start),
        ).fetchone()
        total_calls = int(total_row[0]) if total_row else 0
        if total_calls >= MAX_CALLS_PER_WINDOW:
            oldest = float(total_row[1]) if total_row and total_row[1] is not None else now
            retry_after = max(1, int(RATE_WINDOW_SEC - (now - oldest)) + 1)
            raise NeedsYouRateLimitError(
                f"attention request rate limit exceeded for {agent_id}; retry in {retry_after}s",
                code="rate_limited",
                retry_after_sec=retry_after,
            )

        existing = conn.execute(
            f"{_SELECT_ITEMS} WHERE dedupe_key = ? AND status = 'open'",
            (dedupe_key,),
        ).fetchone()

        if existing is not None:
            deduplicated = True
            existing_id = str(existing[0])
            existing_reason = str(existing[6])
            existing_detail = str(existing[7] or "")
            existing_link = str(existing[8] or "")
            existing_version = str(existing[10] or "")
            existing_action_kind = str(existing[11] or "")
            existing_command = None if existing[12] is None else str(existing[12])
            existing_cwd = None if existing[13] is None else str(existing[13])
            existing_sign_in_url = None if existing[14] is None else str(existing[14])
            existing_session_id = None if existing[15] is None else str(existing[15])
            existing_message_id = None if existing[16] is None else str(existing[16])
            existing_metadata_json = str(existing[17] or "{}")
            existing_revision = int(existing[18])
            existing_req_count = int(existing[19])
            existing_last_notified = existing[22]
            existing_gateway_url = None if existing[26] is None else str(existing[26])
            existing_ask_user_json = None if existing[27] is None else str(existing[27])

            version_changed = bool(version_key) and version_key != existing_version
            command_changed = item_type == "action" and command is not None and command != existing_command
            superseded = version_changed or command_changed

            content_changed = superseded or any(
                (
                    reason != existing_reason,
                    detail != existing_detail,
                    link != existing_link,
                    action_kind != existing_action_kind,
                    command != existing_command,
                    cwd != existing_cwd,
                    sign_in_url != existing_sign_in_url,
                    session_id != existing_session_id,
                    message_id != existing_message_id,
                    gateway_url != existing_gateway_url,
                    ask_user_json != existing_ask_user_json,
                    metadata_json != existing_metadata_json,
                )
            )
            updated = content_changed
            next_revision = existing_revision + 1 if content_changed else existing_revision
            next_notified_at = now if superseded else existing_last_notified
            notified = superseded

            conn.execute(
                """
                UPDATE needs_you_items
                SET project_id = ?,
                    agent_name = ?,
                    reason = ?,
                    detail = ?,
                    link = ?,
                    version_key = ?,
                    action_kind = ?,
                    command = ?,
                    cwd = ?,
                    sign_in_url = ?,
                    session_id = ?,
                    message_id = ?,
                    gateway_url = ?,
                    ask_user_json = ?,
                    metadata_json = ?,
                    revision = ?,
                    request_count = ?,
                    updated_at = ?,
                    last_notified_at = ?
                WHERE id = ?
                """,
                (
                    project_id,
                    agent_name,
                    reason,
                    detail,
                    link,
                    version_key or existing_version,
                    action_kind,
                    command,
                    cwd,
                    sign_in_url,
                    session_id,
                    message_id,
                    gateway_url,
                    ask_user_json,
                    metadata_json,
                    next_revision,
                    existing_req_count + 1,
                    now,
                    next_notified_at,
                    existing_id,
                ),
            )
            conn.execute(
                "INSERT INTO needs_you_rate_events (agent_id, dedupe_key, is_new, created_at) VALUES (?, ?, 0, ?)",
                (agent_id, dedupe_key, now),
            )
            saved_row = conn.execute(f"{_SELECT_ITEMS} WHERE id = ?", (existing_id,)).fetchone()
            item = _row_to_item(saved_row, project_names)
            if superseded:
                event_type = "needs_you.created"
            elif content_changed:
                event_type = "needs_you.updated"
        else:
            # Enforce max open items per agent
            open_count = int(
                conn.execute(
                    "SELECT COUNT(*) FROM needs_you_items WHERE agent_id = ? AND status = 'open'",
                    (agent_id,),
                ).fetchone()[0]
            )
            if open_count >= MAX_OPEN_PER_AGENT:
                raise NeedsYouRateLimitError(
                    f"{agent_id} already has {open_count} open attention items (max {MAX_OPEN_PER_AGENT}); "
                    "resolve existing items before opening new ones",
                    code="max_open_reached",
                    retry_after_sec=0,
                )

            # Enforce new-item sliding window per agent
            new_row = conn.execute(
                "SELECT COUNT(*), MIN(created_at) FROM needs_you_rate_events"
                " WHERE agent_id = ? AND is_new = 1 AND created_at > ?",
                (agent_id, window_start),
            ).fetchone()
            new_count = int(new_row[0]) if new_row else 0
            if new_count >= MAX_NEW_PER_WINDOW:
                oldest_new = float(new_row[1]) if new_row and new_row[1] is not None else now
                retry_after = max(1, int(RATE_WINDOW_SEC - (now - oldest_new)) + 1)
                raise NeedsYouRateLimitError(
                    f"too many new attention requests from {agent_id} ({new_count}/{MAX_NEW_PER_WINDOW} per "
                    f"{int(RATE_WINDOW_SEC)}s); retry in {retry_after}s",
                    code="rate_limited",
                    retry_after_sec=retry_after,
                )

            new_id = f"ny_{uuid.uuid4().hex}"
            conn.execute(
                """
                INSERT INTO needs_you_items (
                    id, type, status, project_id, agent_id, agent_name,
                    reason, detail, link, dedupe_key, version_key,
                    action_kind, command, cwd, sign_in_url, session_id, message_id,
                    gateway_url, ask_user_json, metadata_json, revision, request_count,
                    created_at, updated_at, last_notified_at
                )
                VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)
                """,
                (
                    new_id,
                    item_type,
                    project_id,
                    agent_id,
                    agent_name,
                    reason,
                    detail,
                    link,
                    dedupe_key,
                    version_key,
                    action_kind,
                    command,
                    cwd,
                    sign_in_url,
                    session_id,
                    message_id,
                    gateway_url,
                    ask_user_json,
                    metadata_json,
                    now,
                    now,
                    now,
                ),
            )
            conn.execute(
                "INSERT INTO needs_you_rate_events (agent_id, dedupe_key, is_new, created_at) VALUES (?, ?, 1, ?)",
                (agent_id, dedupe_key, now),
            )
            saved_row = conn.execute(f"{_SELECT_ITEMS} WHERE id = ?", (new_id,)).fetchone()
            item = _row_to_item(saved_row, project_names)
            created = True
            notified = True
            event_type = "needs_you.created"

    if event_type:
        _emit_post_commit(app_handle, item, event_type=event_type, notify=notified, superseded=superseded)

    return NeedsYouRequestResult(
        item=item,
        created=created,
        updated=updated,
        deduplicated=deduplicated,
        superseded=superseded,
        notified=notified,
    )


async def needs_you_request_impl(
    body: NeedsYouRequestArgs,
    app_handle: "AppHandle",
) -> NeedsYouRequestResult:
    return needs_you_request_sync(body, app_handle=app_handle)


def _lookup_needs_you_target(
    *,
    item_id: str | None,
    dedupe_key: str | None,
) -> NeedsYouItem | None:
    _ensure_tables_ready()
    with _read_connection() as conn:
        project_names = _project_names_map(conn)
        if item_id:
            row = conn.execute(f"{_SELECT_ITEMS} WHERE id = ?", (item_id,)).fetchone()
        else:
            row = conn.execute(
                f"{_SELECT_ITEMS} WHERE dedupe_key = ? AND status = 'open'",
                (dedupe_key,),
            ).fetchone()
        if row is None:
            return None
        return _row_to_item(row, project_names)


def _should_verify_resolve(body: NeedsYouResolveArgs, item: NeedsYouItem, resolved_by: str) -> bool:
    if body.dismiss or item.type != "action":
        return False
    if body.verify is not None:
        return bool(body.verify)
    return resolved_by.strip().lower() in _OPERATOR_ACTORS


def _should_notify_agent_resolve(body: NeedsYouResolveArgs, item: NeedsYouItem, resolved_by: str) -> bool:
    if body.dismiss or item.type != "action":
        return False
    if body.notify_agent is not None:
        return bool(body.notify_agent)
    return resolved_by.strip().lower() in _OPERATOR_ACTORS


def needs_you_resolve_sync(
    body: NeedsYouResolveArgs,
    app_handle: Any = None,
    *,
    now_fn: Callable[[], float] | None = None,
    precomputed_verification: NeedsYouVerificationResult | None = None,
) -> NeedsYouResolveResult:
    item_id = _validate_optional_single_line(body.id, "id", max_len=128)
    dedupe_key = _validate_optional_single_line(body.dedupe_key, "dedupe_key", max_len=DEDUPE_KEY_MAX)
    if not item_id and not dedupe_key:
        raise ValueError("provide either id or dedupe_key to resolve an attention item")
    if item_id and item_id.startswith(_DECISION_ID_PREFIX):
        raise ValueError("answer or withdraw the decision directly to clear a decision item")

    resolved_by = single_line_text(body.resolved_by, "resolved_by", max_len=AGENT_ID_MAX, required=True)
    resolution_reason = single_line_text(
        body.resolution_reason, "resolution_reason", max_len=RESOLUTION_REASON_MAX, required=False
    )
    target_status: NeedsYouItemStatus = "dismissed" if body.dismiss else "resolved"
    clock = now_fn or time.time

    # Run optional read-only action verification outside the SQLite write lock.
    verification: NeedsYouVerificationResult | None = precomputed_verification
    if verification is None:
        candidate = _lookup_needs_you_target(item_id=item_id, dedupe_key=dedupe_key)
        if candidate is None:
            return NeedsYouResolveResult(cleared=False, item=None)
        if candidate.status != "open":
            return NeedsYouResolveResult(cleared=False, item=candidate)
        if _should_verify_resolve(body, candidate, resolved_by):
            verification = _verify_action_item(candidate, now_ms=int(float(clock()) * 1000))

    if verification is not None and verification.status == "failed":
        if not body.force:
            current_item = _lookup_needs_you_target(item_id=item_id, dedupe_key=dedupe_key)
            return NeedsYouResolveResult(
                cleared=False,
                item=current_item,
                verification=verification,
            )
        verification = NeedsYouVerificationResult(
            status="unverified",
            detail=(
                f"Marked done despite failed check: {verification.detail}"
                if verification.detail
                else "Marked done despite failed verification check."
            ),
            checker=verification.checker,
            checked_at=verification.checked_at,
        )

    cleared = False
    resolved_item: NeedsYouItem | None = None

    _ensure_tables_ready()
    with _write_transaction() as conn:
        project_names = _project_names_map(conn)
        if item_id:
            row = conn.execute(f"{_SELECT_ITEMS} WHERE id = ?", (item_id,)).fetchone()
        else:
            row = conn.execute(
                f"{_SELECT_ITEMS} WHERE dedupe_key = ? AND status = 'open'",
                (dedupe_key,),
            ).fetchone()
        if row is None:
            return NeedsYouResolveResult(cleared=False, item=None, verification=verification)
        if str(row[2]) != "open":
            return NeedsYouResolveResult(
                cleared=False,
                item=_row_to_item(row, project_names),
                verification=verification,
            )

        now = float(clock())
        target_id = str(row[0])
        next_rev = int(row[18]) + 1
        existing_meta_json = str(row[17] or "{}")
        next_meta_json = existing_meta_json
        if verification is not None:
            try:
                meta_obj = json.loads(existing_meta_json)
                if not isinstance(meta_obj, dict):
                    meta_obj = {}
            except ValueError:
                meta_obj = {}
            meta_obj["verification"] = {
                "status": verification.status,
                "detail": verification.detail,
                "checker": verification.checker,
                "checkedAt": verification.checked_at,
            }
            next_meta_json = _validate_metadata(meta_obj)
            if not resolution_reason:
                resolution_reason = (
                    f"verified: {verification.detail}"[:RESOLUTION_REASON_MAX]
                    if verification.status == "verified" and verification.detail
                    else ("verified" if verification.status == "verified" else "marked done (unverified)")
                )

        conn.execute(
            """
            UPDATE needs_you_items
            SET status = ?,
                metadata_json = ?,
                revision = ?,
                updated_at = ?,
                resolved_at = ?,
                resolved_by = ?,
                resolution_reason = ?
            WHERE id = ? AND status = 'open'
            """,
            (target_status, next_meta_json, next_rev, now, now, resolved_by, resolution_reason, target_id),
        )
        saved = conn.execute(f"{_SELECT_ITEMS} WHERE id = ?", (target_id,)).fetchone()
        resolved_item = _row_to_item(saved, project_names)
        cleared = True

    if cleared and resolved_item is not None:
        _emit_post_commit(app_handle, resolved_item, event_type="needs_you.resolved", notify=False)

    return NeedsYouResolveResult(
        cleared=cleared,
        item=resolved_item,
        verification=verification,
    )


async def needs_you_resolve_impl(
    body: NeedsYouResolveArgs,
    app_handle: "AppHandle",
    *,
    now_fn: Callable[[], float] | None = None,
) -> NeedsYouResolveResult:
    item_id = _validate_optional_single_line(body.id, "id", max_len=128)
    dedupe_key = _validate_optional_single_line(body.dedupe_key, "dedupe_key", max_len=DEDUPE_KEY_MAX)
    if not item_id and not dedupe_key:
        raise ValueError("provide either id or dedupe_key to resolve an attention item")
    if item_id and item_id.startswith(_DECISION_ID_PREFIX):
        raise ValueError("answer or withdraw the decision directly to clear a decision item")

    resolved_by = single_line_text(body.resolved_by, "resolved_by", max_len=AGENT_ID_MAX, required=True)
    clock = now_fn or time.time
    precomputed: NeedsYouVerificationResult | None = None

    candidate = await asyncio.to_thread(
        _lookup_needs_you_target, item_id=item_id, dedupe_key=dedupe_key
    )
    if candidate is None:
        return NeedsYouResolveResult(cleared=False, item=None)
    if candidate.status != "open":
        return NeedsYouResolveResult(cleared=False, item=candidate)
    if _should_verify_resolve(body, candidate, resolved_by):
        precomputed = await asyncio.to_thread(
            _verify_action_item, candidate, now_ms=int(float(clock()) * 1000)
        )

    result = await asyncio.to_thread(
        needs_you_resolve_sync,
        body,
        app_handle,
        now_fn=now_fn,
        precomputed_verification=precomputed,
    )

    if (
        result.cleared
        and result.item is not None
        and _should_notify_agent_resolve(body, result.item, resolved_by)
    ):
        notified, notify_err = await _notify_agent_action_done(
            app_handle, result.item, result.verification
        )
        return NeedsYouResolveResult(
            cleared=result.cleared,
            item=result.item,
            verification=result.verification,
            agent_notified=notified,
            agent_notify_error=notify_err,
        )
    return result


# The first line of a message that answers or declines one question set, as the chat's card writes it.
_ASK_USER_REPLY_RE = re.compile(r"\[lens_ask_user ([A-Za-z0-9_-]{1,64}) · (answers|declined|question [A-Za-z0-9_-]{1,32})\]")


def needs_you_note_message_sync(
    body: NeedsYouNoteMessageArgs,
    app_handle: Any = None,
    *,
    now_fn: Callable[[], float] | None = None,
) -> NeedsYouNoteMessageResult:
    """What a message of the person means for the open questions of the agent that got it.

    The answers to a question set close exactly that question. Any other message closes
    nothing: nobody but the two of them knows whether it was the answer. The question keeps
    the time of the message, and is given back in ``asked_again`` the first time.
    """
    agent_id = _validate_optional_single_line(body.agent_id, "agent_id", max_len=AGENT_ID_MAX)
    agent_name = _validate_optional_single_line(body.agent_name, "agent_name", max_len=AGENT_NAME_MAX)
    session_id = _validate_optional_single_line(body.session_id, "session_id", max_len=SESSION_ID_MAX)
    gateway_url = _validate_gateway_url(body.gateway_url)
    if not agent_id and not agent_name and not session_id:
        return NeedsYouNoteMessageResult()
    reply = _ASK_USER_REPLY_RE.fullmatch(body.message.strip().split("\n", 1)[0].strip())
    answered_set = reply.group(1) if reply and not reply.group(2).startswith("question ") else None
    # Words about one question of a set, or written on another card, say nothing about the rest.
    if answered_set is None and (reply is not None or body.about_something_else):
        return NeedsYouNoteMessageResult()

    now = float((now_fn or time.time)())
    sent_at = (float(body.sent_at_ms) / 1000.0) if body.sent_at_ms is not None else now
    names = {v.strip().lower() for v in (agent_id, agent_name) if v and v.strip()}
    here = gateway_url is None or _is_this_computer(gateway_url)

    def meant(row: tuple[Any, ...], item: NeedsYouItem) -> bool:
        own_session, own_gateway = str(row[15] or "").strip(), str(row[26] or "").strip().rstrip("/")
        if gateway_url and own_gateway and own_gateway != gateway_url:
            return False
        asker = item.agent_id.strip()
        if agent_id and _is_agent_key(agent_id) and _is_agent_key(asker):
            # Two known agents are the same one or they are not. A name never decides then.
            return agent_id.strip() == asker
        if session_id and own_session:
            return own_session == session_id
        # Asked by name, on this computer: only the whole name counts. "sam" is not "sam@peer".
        return (bool(own_gateway) or here) and bool(names & {asker.lower(), item.agent_name.strip().lower()})

    closed: list[NeedsYouItem] = []
    waiting: list[NeedsYouItem] = []
    asked_again: list[NeedsYouItem] = []
    _ensure_tables_ready()
    with _write_transaction() as conn:
        project_names = _project_names_map(conn)
        rows = conn.execute(
            f"{_SELECT_ITEMS} WHERE status = 'open' AND type IN ('conversation', 'decision') AND created_at <= ?",
            (sent_at,),
        ).fetchall()
        for row in rows:
            item = _row_to_item(row, project_names)
            if not meant(row, item):
                continue
            if answered_set is not None:
                if _asked_set_id(item) != answered_set:
                    continue
                conn.execute(
                    """
                    UPDATE needs_you_items
                    SET status = ?, revision = revision + 1, updated_at = ?, resolved_at = ?,
                        resolved_by = 'user', resolution_reason = ?
                    WHERE id = ? AND status = 'open'
                    """,
                    (
                        *(("resolved", now, now, "answered") if reply.group(2) == "answers"
                          else ("dismissed", now, now, "declined")),
                        item.id,
                    ),
                )
            else:
                conn.execute(
                    "UPDATE needs_you_items SET metadata_json = ?, revision = revision + 1, updated_at = ? "
                    "WHERE id = ? AND status = 'open'",
                    (_validate_metadata({**item.metadata, PERSON_WROTE_AT: int(sent_at * 1000)}), now, item.id),
                )
            saved = _row_to_item(
                conn.execute(f"{_SELECT_ITEMS} WHERE id = ?", (item.id,)).fetchone(), project_names
            )
            if answered_set is not None:
                closed.append(saved)
                continue
            waiting.append(saved)
            if PERSON_WROTE_AT not in item.metadata:
                asked_again.append(saved)

    for item in closed:
        _emit_post_commit(app_handle, item, event_type="needs_you.resolved", notify=False)
    for item in waiting:
        _emit_post_commit(app_handle, item, event_type="needs_you.updated", notify=False)
    return NeedsYouNoteMessageResult(closed_ids=[item.id for item in closed], asked_again=asked_again)


def _is_agent_key(value: str) -> bool:
    return value.strip().startswith("a_")


def _is_this_computer(url: str) -> bool:
    host = (urlsplit(url).hostname or "").lower()
    return host in ("localhost", "::1") or host.startswith("127.")


def _asked_set_id(item: NeedsYouItem) -> str | None:
    conversation = item.conversation
    if conversation is None:
        return None
    return conversation.ask_user.set_id if conversation.ask_user else conversation.ask_user_set_id


def _format_still_open_notice(item: NeedsYouItem) -> str:
    return (
        f'You still have an open question: "{item.reason}". If the message you just got answers it, '
        f'close it: lens-cmd attention resolve --id {item.id} --reason "<the answer>"'
    )


async def needs_you_note_message_impl(
    body: NeedsYouNoteMessageArgs,
    app_handle: "AppHandle",
) -> NeedsYouNoteMessageResult:
    """Notes the message and tells the agent, once per question, that it still stands open."""
    result = await asyncio.to_thread(needs_you_note_message_sync, body, app_handle)
    for item in result.asked_again:
        await _notify_asker(app_handle, item, _format_still_open_notice(item), key=f"needs-you-open-{item.id}-r{item.revision}")
    return result


def notify_decision_needs_you_change(
    decision: ActionDecision,
    app_handle: Any = None,
    *,
    change: str,
) -> None:
    """Post-commit bridge from ``action_decisions`` into ``lens.core/needs_you`` and notifiers.

    Called after an ``action_decisions`` write commits:
    - ``created`` / ``reopened`` -> ``needs_you.created`` (+ notification hook)
    - ``answered`` / ``withdrawn`` -> ``needs_you.resolved`` (auto-cleared)
    """
    try:
        with _read_connection() as conn:
            project_names = _project_names_map(conn)
        item = _decision_to_needs_you(decision, project_names)
        if change in ("created", "reopened"):
            _emit_post_commit(app_handle, item, event_type="needs_you.created", notify=True)
        elif change in ("answered", "withdrawn"):
            _emit_post_commit(app_handle, item, event_type="needs_you.resolved", notify=False)
    except Exception:
        logger.exception("needs_you decision hook failed for %s (%s)", decision.id, change)


def needs_you_item_to_camel(item: NeedsYouItem) -> dict[str, Any]:
    """Serialize one ``NeedsYouItem`` to the canonical camelCase JSON shape (MCP, socket, CLI)."""
    out: dict[str, Any] = {
        "id": item.id,
        "ref": item.ref,
        "type": item.type,
        "status": item.status,
        "projectId": item.project_id,
        "projectName": item.project_name,
        "agentId": item.agent_id,
        "agentName": item.agent_name,
        "reason": item.reason,
        "detail": item.detail,
        "link": item.link,
        "dedupeKey": item.dedupe_key,
        "versionKey": item.version_key,
        "createdAt": item.created_at,
        "updatedAt": item.updated_at,
        "revision": item.revision,
        "requestCount": item.request_count,
        "resolvedAt": item.resolved_at,
        "resolvedBy": item.resolved_by,
        "resolutionReason": item.resolution_reason,
        "metadata": dict(item.metadata),
    }
    if item.decision is not None:
        out["decision"] = {
            "id": item.decision.id,
            "ref": item.decision.ref,
            "context": item.decision.context,
            "area": item.decision.area,
            "options": [opt.model_dump() for opt in item.decision.options],
            "recommendedKey": item.decision.recommended_key,
            "recommendation": item.decision.recommendation,
            "revision": item.decision.revision,
        }
    if item.conversation is not None:
        conv_out: dict[str, Any] = {
            "agentId": item.conversation.agent_id,
            "agentName": item.conversation.agent_name,
            "sessionId": item.conversation.session_id,
            "messageId": item.conversation.message_id,
            "gatewayUrl": item.conversation.gateway_url,
            "link": item.conversation.link,
            "askUser": (
                {
                    "setId": item.conversation.ask_user.set_id,
                    "mode": item.conversation.ask_user.mode,
                    "expiresAt": item.conversation.ask_user.expires_at,
                    "questions": [
                        {
                            "id": q.id,
                            "header": q.header,
                            "question": q.question,
                            "multiSelect": q.multi_select,
                            "options": [
                                {
                                    "label": opt.label,
                                    "description": opt.description,
                                    "recommended": opt.recommended,
                                }
                                for opt in q.options
                            ],
                        }
                        for q in item.conversation.ask_user.questions
                    ],
                }
                if item.conversation.ask_user is not None
                else None
            ),
            "askUserSetId": item.conversation.ask_user_set_id,
        }
        out["conversation"] = conv_out
    if item.action is not None:
        out["action"] = {
            "actionKind": item.action.action_kind,
            "command": item.action.command,
            "cwd": item.action.cwd,
            "signInUrl": item.action.sign_in_url,
            "gatewayUrl": item.action.gateway_url,
            "link": item.action.link,
            "verificationStatus": item.action.verification_status,
            "verificationDetail": item.action.verification_detail,
        }
    return out


def needs_you_verification_to_camel(
    verification: NeedsYouVerificationResult | None,
) -> dict[str, Any] | None:
    if verification is None:
        return None
    return {
        "status": verification.status,
        "detail": verification.detail,
        "checker": verification.checker,
        "checkedAt": verification.checked_at,
    }
