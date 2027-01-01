"""Agent pseudo-mailbox inbox & 15-minute digest / turn-end flush with overflow spill (D5).

Operator's settled D5 + Inbox rules:
- Urgent messages are delivered immediately (skip inbox).
- Non-urgent messages (notifications and DMs) carry a topic (like an email subject) and go into
  the recipient's inbox instead of interrupting.
- Rule 1: An assignment skips the inbox and is delivered immediately ONLY if the agent currently
  has no active tickets; if they already have tickets, it goes into the inbox.
- Rule 2: An idle agent gets an immediate inbox notice ONLY if they have active tickets. An idle
  agent with no tickets falls under the "idle with no ticket notifies the PM" rule instead.
- Rule 3: For busy agents, pending inbox items are aggregated and flushed at turn end OR at the
  15-minute digest (whichever comes first), with an overflow check: if the notice exceeds
  ``overflow_max_chars``, the full digest spills into a private temp attachment file (0600) and
  the notice links to it.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

logger = logging.getLogger(__name__)

from lens.domains.projects.role_policies import DEFAULT_INBOX_DIGEST_SEC
from lens.stores.board_schema import ensure_board_schema
from lens.stores.scaffold_cache import _connect_ui_cache_db

SenderFn = Callable[..., str]
DEFAULT_OVERFLOW_MAX_CHARS = 1800
URGENCY_CHOICES = ("normal", "high")
SHADOW_BAN_INFRACTION_THRESHOLD = 3
MESSAGE_ENVELOPE_TYPE = "agent-message"
_TICKET_REF_RE = re.compile(r"\b(T-\d{1,6})\b")
_NON_AGENT_RECIPIENTS = frozenset({"", "unassigned", "you", "me", "operator"})


def detect_ticket_refs(*texts: str) -> list[str]:
    """Return unique ticket refs (e.g. ``T-1``) mentioned across the given strings, in order."""
    seen: list[str] = []
    for raw in texts:
        for match in _TICKET_REF_RE.findall(str(raw or "")):
            if match not in seen:
                seen.append(match)
    return seen


def format_ticket_redirect_hint(refs: list[str], *, thread_ref: str | None = None) -> str:
    """Return a non-blocking pointer naming the ticket and valid CLI commands.

    Shows ``thread reply`` only when a real ``TH-*`` thread ref is provided, since
    ``lens-cmd thread reply`` rejects ticket refs.
    """
    if not refs:
        return ""
    ref = refs[0]
    cmd = f'lens-cmd proj tickets note {ref} "..."'
    if thread_ref and str(thread_ref).strip().startswith("TH-"):
        cmd += f' or lens-cmd thread reply {str(thread_ref).strip()} "..."'
    return f"This mentions {ref}. Prefer discussing it on the ticket instead: {cmd}"


def require_pm_or_operator(actor_id: str, *, actor_kind: str = "agent") -> None:
    """Raise ``PermissionError`` unless ``actor_id`` is the operator or a PM in any project."""
    if str(actor_kind or "").strip().lower() == "operator":
        return
    clean = str(actor_id or "").strip()
    if not clean:
        raise PermissionError("PM or operator authority is required")
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        if not _is_pm_in_any_project_conn(conn, clean):
            raise PermissionError("PM or operator authority is required for message moderation")
    finally:
        conn.close()


def _is_non_agent_recipient(recipient_id: str) -> bool:
    clean = str(recipient_id or "").strip()
    if clean.lower() in _NON_AGENT_RECIPIENTS:
        return True
    return len(clean) > 2 and clean.startswith("p_") and not any(ch.isspace() for ch in clean)
# Good to know, nothing to do: these never start a turn. They go along with another notice, or
# reach an agent while it is in a turn anyway.
QUIET_RULES = frozenset({"closed_by_person", "reopened_by_person"})
_DELIVERY_FAILURE_BACKOFF_LOCK = threading.Lock()
_DELIVERY_FAILURE_BACKOFF: dict[tuple[str, str], tuple[int, int]] = {}
# Maps (db_key, recipient_id) -> seen_absent_from_roster. A missing recipient stays
# paused (items left un-notified) until the live roster lists them again.
_PAUSED_MISSING_RECIPIENTS: dict[tuple[str, str], bool] = {}
_DELIVERY_FAILURE_BACKOFF_MS = 60_000
_MISSING_RECIPIENT_RE = re.compile(
    r"cannot resolve nexus agentid|not found:\s*agent|agent_not_found|recipient_purged|no longer exists|unknown recipient",
    re.IGNORECASE,
)


def _is_missing_recipient_error(exc: Exception) -> bool:
    return bool(_MISSING_RECIPIENT_RE.search(str(exc or "")))


def _db_identity(conn: Any) -> str:
    try:
        row = conn.execute("PRAGMA database_list").fetchone()
        if row and len(row) >= 3 and row[2]:
            return str(row[2])
    except Exception:
        pass
    return ":memory:"


def _active_ticket_count_conn(
    conn: Any,
    agent_id: str,
    *,
    exclude_item_id: str | None = None,
    active_reviews: dict[str, dict[str, Any]] | None = None,
) -> int:
    if not agent_id:
        return 0
    if exclude_item_id:
        rows = conn.execute(
            """
            SELECT id FROM board_items
            WHERE owner <> '' AND owner = ? AND type = 'ticket' AND id <> ?
              AND status NOT IN ('done', 'dropped', 'cancelled')
            """,
            (agent_id, exclude_item_id),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT id FROM board_items
            WHERE owner <> '' AND owner = ? AND type = 'ticket'
              AND status NOT IN ('done', 'dropped', 'cancelled')
            """,
            (agent_id,),
        ).fetchall()
    from lens.domains.board import store as board_store

    active = 0
    for (iid,) in rows:
        sid = str(iid)
        rev = active_reviews.get(sid) if active_reviews is not None else board_store.project_active_review_conn(conn, sid)
        if rev is not None and rev.get("verdict") == "PASS":
            continue
        active += 1
    return active


def _batch_active_ticket_counts_conn(
    conn: Any,
    *,
    active_reviews: dict[str, dict[str, Any]],
) -> dict[str, int]:
    """Count active non-PASS tickets per owner in one indexed pass over ``idx_board_items_owner``."""
    rows = conn.execute(
        """
        SELECT owner, id FROM board_items
        WHERE owner <> '' AND type = 'ticket'
          AND status NOT IN ('done', 'dropped', 'cancelled')
        """
    ).fetchall()
    counts: dict[str, int] = {}
    for owner, iid in rows:
        sid = str(iid)
        rev = active_reviews.get(sid)
        if rev is not None and rev.get("verdict") == "PASS":
            continue
        owner_key = str(owner)
        counts[owner_key] = counts.get(owner_key, 0) + 1
    return counts


def _is_pm_in_any_project_conn(conn: Any, agent_id: str) -> bool:
    """Return True if ``agent_id`` is configured as a PM in any project's role policy."""
    import json

    aid = (agent_id or "").strip()
    if not aid:
        return False
    try:
        rows = conn.execute("SELECT policy_json FROM project_role_policies").fetchall()
    except Exception:
        return False
    for (raw,) in rows:
        try:
            pol = json.loads(raw) if raw else {}
        except Exception:
            continue
        if not isinstance(pol, dict):
            continue
        if str(pol.get("pm") or "").strip() == aid:
            return True
        members = pol.get("members")
        if isinstance(members, dict):
            entry = members.get(aid)
            if isinstance(entry, dict) and "pm" in [str(r).strip().lower() for r in (entry.get("roles") or [])]:
                return True
    return False


def _has_active_review_conn(conn: Any, agent_id: str) -> bool:
    """Return True if ``agent_id`` is linked via ``reviewed_by`` on any active non-terminal item."""
    aid = (agent_id or "").strip()
    if not aid:
        return False
    row = conn.execute(
        """
        SELECT 1
        FROM board_links l
        JOIN board_items i ON i.id = l.from_id
        WHERE l.to_type = 'agent'
          AND l.to_ref = ?
          AND l.kind = 'reviewed_by'
          AND l.state = 'active'
          AND json_extract(l.metadata_json, '$.roundRef') IS NOT NULL
          AND i.status NOT IN ('done', 'dropped', 'cancelled')
        LIMIT 1
        """,
        (aid,),
    ).fetchone()
    return row is not None


def enqueue_inbox_message_conn(
    conn: Any,
    *,
    recipient_id: str,
    sender_id: str,
    priority: str,
    topic: str,
    body: str,
    item_id: str | None = None,
    rule: str | None = None,
    delivery_key: str | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    msg_id = f"inb_{uuid.uuid4().hex}"
    clean_topic = (topic or "").strip() or "Notification"
    clean_prio = "urgent" if str(priority).strip().lower() == "urgent" else "normal"
    dkey = delivery_key or hashlib.sha256(f"{msg_id}|{recipient_id}|{clean_topic}".encode("utf-8")).hexdigest()[:32]
    conn.execute(
        """
        INSERT OR IGNORE INTO board_inbox_messages
        (id, recipient_id, sender_id, priority, topic, body, item_id, rule, delivery_key, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (msg_id, recipient_id.strip(), sender_id.strip(), clean_prio, clean_topic, body, item_id, rule, dkey, ts_ms),
    )
    return {
        "id": msg_id,
        "recipientId": recipient_id.strip(),
        "senderId": sender_id.strip(),
        "priority": clean_prio,
        "topic": clean_topic,
        "body": body,
        "itemId": item_id,
        "rule": rule,
        "deliveryKey": dkey,
        "createdAtMs": ts_ms,
    }


def build_message_envelope(
    *,
    sender_id: str,
    topic: str,
    body: str,
    urgency: str,
    reason: str,
    answer_expected: bool = False,
    reply_with: str = "",
    link: str = "",
) -> dict[str, Any]:
    """Build the structured JSON message envelope (``type``, ``source``, ``payload``)."""
    payload: dict[str, Any] = {
        "urgency": urgency,
        "reason": reason,
        "topic": topic,
        "body": body,
        "answerExpected": bool(answer_expected),
    }
    clean_reply = str(reply_with or "").strip()
    if clean_reply:
        payload["replyWith"] = clean_reply
    clean_link = str(link or "").strip()
    if clean_link:
        payload["link"] = clean_link
    return {
        "type": MESSAGE_ENVELOPE_TYPE,
        "source": str(sender_id or "").strip() or "agent",
        "payload": payload,
    }


def parse_message_envelope(raw: str) -> dict[str, Any] | None:
    """Parse a structured ``agent-message`` JSON envelope, or return ``None`` for legacy text."""
    text = str(raw or "").strip()
    if not text.startswith("{"):
        return None
    try:
        parsed = json.loads(text)
    except (TypeError, ValueError):
        return None
    if not isinstance(parsed, dict) or parsed.get("type") != MESSAGE_ENVELOPE_TYPE:
        return None
    payload = parsed.get("payload")
    if not isinstance(payload, dict):
        return None
    source = parsed.get("source")
    if not isinstance(source, str) or not source.strip():
        return None
    return parsed


def is_shadow_banned(agent_id: str) -> bool:
    """Return True when ``agent_id`` currently has an active (unlifted) shadow ban."""
    clean = str(agent_id or "").strip()
    if not clean:
        return False
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        row = conn.execute(
            "SELECT lifted_at_ms FROM board_msg_shadow_bans WHERE agent_id = ?",
            (clean,),
        ).fetchone()
        return row is not None and row[0] is None
    finally:
        conn.close()


def _require_durable_agent_id_conn(conn: Any, raw_id: str) -> str:
    clean = str(raw_id or "").strip()
    if not clean:
        raise ValueError("agent_id is required")
    from lens.domains.projects._agent_identity import is_durable_agent_id, resolve_stored_agent_id

    if is_durable_agent_id(clean):
        return clean
    resolved = resolve_stored_agent_id(conn, clean)
    if not is_durable_agent_id(resolved):
        raise ValueError(
            f"Agent target '{clean}' must resolve uniquely to a durable agent ID"
        )
    return resolved


def _is_shadow_banned_conn(conn: Any, agent_id: str) -> bool:
    clean = str(agent_id or "").strip()
    if not clean:
        return False
    try:
        resolved = _require_durable_agent_id_conn(conn, clean)
    except Exception:
        return False
    row = conn.execute(
        "SELECT lifted_at_ms FROM board_msg_shadow_bans WHERE agent_id = ?",
        (resolved,),
    ).fetchone()
    return row is not None and row[0] is None


def record_infraction(
    *,
    agent_id: str,
    reason: str,
    issued_by: str,
    message_id: str,
    note: str = "",
    threshold: int = SHADOW_BAN_INFRACTION_THRESHOLD,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Record a non-urgent-push infraction for ``agent_id``.

    Requires a stable ``message_id`` so repeated submissions count once. Resolves
    display names to durable agent IDs via ``project_runtime_links`` so sends and
    infractions share the same key across renames. Once active infractions since
    the last ban lift reach ``threshold`` (default 3), a shadow ban is activated
    silently so future urgent messages are held for the PM's 20-minute summary.
    """
    raw_agent = str(agent_id or "").strip()
    clean_reason = str(reason or "").strip()
    clean_issuer = str(issued_by or "").strip() or "pm"
    clean_note = str(note or "").strip()
    clean_msg_id = str(message_id or "").strip()
    if not raw_agent:
        raise ValueError("agent_id is required")
    if not clean_reason:
        raise ValueError("--reason is required")
    if not clean_msg_id:
        raise ValueError("--message-id is required for infraction deduplication")
    min_threshold = max(1, int(threshold))
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    infraction_id = f"inf_{uuid.uuid4().hex[:16]}"

    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        clean_agent = _require_durable_agent_id_conn(conn, raw_agent)
        if clean_msg_id:
            existing = conn.execute(
                """
                SELECT id, agent_id, message_id, reason, note, issued_by, created_at_ms
                FROM board_msg_infractions
                WHERE agent_id = ? AND message_id = ?
                LIMIT 1
                """,
                (clean_agent, clean_msg_id),
            ).fetchone()
            if existing is not None:
                ban_row = conn.execute(
                    "SELECT banned_at_ms, lifted_at_ms FROM board_msg_shadow_bans WHERE agent_id = ?",
                    (clean_agent,),
                ).fetchone()
                since_ms = int(ban_row[1]) if ban_row is not None and ban_row[1] is not None else -1
                count_row = conn.execute(
                    "SELECT COUNT(*) FROM board_msg_infractions WHERE agent_id = ? AND created_at_ms > ?",
                    (clean_agent, since_ms),
                ).fetchone()
                active_count = int(count_row[0]) if count_row else 0
                shadow_banned = ban_row is not None and ban_row[1] is None
                conn.commit()
                return {
                    "id": str(existing[0]),
                    "agentId": str(existing[1]),
                    "messageId": existing[2],
                    "reason": str(existing[3]),
                    "note": str(existing[4] or ""),
                    "issuedBy": str(existing[5]),
                    "createdAtMs": int(existing[6]),
                    "activeInfractions": active_count,
                    "threshold": min_threshold,
                    "shadowBanned": shadow_banned,
                    "duplicate": True,
                }
        conn.execute(
            """
            INSERT INTO board_msg_infractions
            (id, agent_id, message_id, reason, note, issued_by, created_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (infraction_id, clean_agent, clean_msg_id, clean_reason, clean_note, clean_issuer, ts_ms),
        )
        ban_row = conn.execute(
            "SELECT banned_at_ms, lifted_at_ms FROM board_msg_shadow_bans WHERE agent_id = ?",
            (clean_agent,),
        ).fetchone()
        since_ms = int(ban_row[1]) if ban_row is not None and ban_row[1] is not None else -1
        count_row = conn.execute(
            "SELECT COUNT(*) FROM board_msg_infractions WHERE agent_id = ? AND created_at_ms > ?",
            (clean_agent, since_ms),
        ).fetchone()
        active_count = int(count_row[0]) if count_row else 0
        already_banned = ban_row is not None and ban_row[1] is None
        shadow_banned = already_banned or active_count >= min_threshold
        if shadow_banned:
            banned_at = int(ban_row[0]) if already_banned and ban_row is not None else ts_ms
            conn.execute(
                """
                INSERT INTO board_msg_shadow_bans (agent_id, banned_at_ms, infraction_count, lifted_at_ms, lifted_by)
                VALUES (?, ?, ?, NULL, NULL)
                ON CONFLICT(agent_id) DO UPDATE SET
                    banned_at_ms = excluded.banned_at_ms,
                    infraction_count = excluded.infraction_count,
                    lifted_at_ms = NULL,
                    lifted_by = NULL
                """,
                (clean_agent, banned_at, active_count),
            )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return {
        "id": infraction_id,
        "agentId": clean_agent,
        "messageId": clean_msg_id,
        "reason": clean_reason,
        "note": clean_note,
        "issuedBy": clean_issuer,
        "createdAtMs": ts_ms,
        "activeInfractions": active_count,
        "threshold": min_threshold,
        "shadowBanned": shadow_banned,
    }


def list_infractions(agent_id: str | None = None) -> list[dict[str, Any]]:
    """List recorded infractions newest-first, optionally filtered to one agent."""
    clean_agent = str(agent_id or "").strip()
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        if clean_agent:
            rows = conn.execute(
                """
                SELECT id, agent_id, message_id, reason, note, issued_by, created_at_ms
                FROM board_msg_infractions
                WHERE agent_id = ?
                ORDER BY created_at_ms DESC
                """,
                (clean_agent,),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT id, agent_id, message_id, reason, note, issued_by, created_at_ms
                FROM board_msg_infractions
                ORDER BY created_at_ms DESC
                """
            ).fetchall()
        return [
            {
                "id": str(r[0]),
                "agentId": str(r[1]),
                "messageId": r[2],
                "reason": str(r[3]),
                "note": str(r[4] or ""),
                "issuedBy": str(r[5]),
                "createdAtMs": int(r[6]),
            }
            for r in rows
        ]
    finally:
        conn.close()


def lift_shadow_ban(
    *,
    agent_id: str,
    lifted_by: str,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Lift an active shadow ban for ``agent_id`` (resets active infraction count window)."""
    raw_agent = str(agent_id or "").strip()
    clean_actor = str(lifted_by or "").strip() or "pm"
    if not raw_agent:
        raise ValueError("agent_id is required")
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        clean_agent = _require_durable_agent_id_conn(conn, raw_agent)
        cur = conn.execute(
            """
            UPDATE board_msg_shadow_bans
            SET lifted_at_ms = ?, lifted_by = ?
            WHERE agent_id = ? AND lifted_at_ms IS NULL
            """,
            (ts_ms, clean_actor, clean_agent),
        )
        lifted = cur.rowcount > 0
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return {
        "agentId": clean_agent,
        "lifted": lifted,
        "liftedBy": clean_actor,
        "liftedAtMs": ts_ms if lifted else None,
    }


def list_attention_items(
    *,
    recipient_id: str | None = None,
    unreported_only: bool = True,
    limit: int = 200,
) -> list[dict[str, Any]]:
    """Return held high-urgency messages formatted for the PM summary ``attention`` section."""
    clean_recipient = str(recipient_id or "").strip()
    cap = max(1, min(int(limit), 1000))
    clauses: list[str] = []
    params: list[Any] = []
    if clean_recipient:
        clauses.append("recipient_id = ?")
        params.append(clean_recipient)
    if unreported_only:
        clauses.append("reported_at_ms IS NULL")
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    params.append(cap)
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        rows = conn.execute(
            f"""
            SELECT id, sender_id, recipient_id, topic, reason, body, link, answer_expected, reply_with, created_at_ms, reported_at_ms
            FROM board_msg_attention_queue
            {where}
            ORDER BY created_at_ms ASC
            LIMIT ?
            """,
            params,
        ).fetchall()
        items: list[dict[str, Any]] = []
        for r in rows:
            body_text = str(r[5] or "").replace("\n", " ").strip()
            line = body_text[:180] + ("..." if len(body_text) > 180 else "")
            items.append({
                "id": str(r[0]),
                "from": str(r[1]),
                "recipientId": str(r[2]),
                "topic": str(r[3]),
                "reason": str(r[4]),
                "line": line or str(r[3]),
                "link": str(r[6] or ""),
                "answerExpected": bool(r[7]),
                "replyWith": str(r[8] or ""),
                "createdAtMs": int(r[9]),
                "reportedAtMs": r[10],
            })
        return items
    finally:
        conn.close()


def mark_attention_reported(*, ids: list[str], now_ms: int | None = None) -> int:
    clean_ids = [str(i).strip() for i in (ids or []) if str(i).strip()]
    if not clean_ids:
        return 0
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        placeholders = ",".join("?" for _ in clean_ids)
        cur = conn.execute(
            f"""
            UPDATE board_msg_attention_queue
            SET reported_at_ms = ?
            WHERE id IN ({placeholders}) AND reported_at_ms IS NULL
            """,
            [ts_ms, *clean_ids],
        )
        count = cur.rowcount
        conn.commit()
        return count
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def send_message(
    *,
    to: str,
    topic: str,
    body: str,
    priority: str = "normal",
    urgency: str | None = None,
    reason: str | None = None,
    answer_expected: bool = False,
    reply_with: str = "",
    link: str = "",
    envelope: bool = False,
    sender_id: str = "user",
    sender: SenderFn | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Send an internal message via ``lens-cmd msg send`` or legacy ``lens-cmd msg``.

    When ``urgency`` is supplied (``normal`` or ``high``), a non-empty ``reason`` is
    mandatory. ``high`` pushes immediately unless ``sender_id`` is shadow-banned
    after repeated infractions, in which case the message is quietly held for the
    PM's 20-minute summary under "Wanted your attention" without notifying the sender.
    """
    recipient = (to or "").strip()
    clean_topic = (topic or "").strip()
    clean_body = (body or "").strip()
    clean_sender = (sender_id or "").strip() or "user"
    clean_reason = (reason or "").strip()
    clean_reply = (reply_with or "").strip()
    clean_link = (link or "").strip()
    if not recipient:
        raise ValueError("recipient is required")
    if not clean_topic:
        raise ValueError("--topic is required")
    if not clean_body:
        raise ValueError("message body is required")

    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)

    if urgency is not None:
        clean_urgency = str(urgency).strip().lower()
        if clean_urgency not in URGENCY_CHOICES:
            raise ValueError(f"--urgency must be one of: {', '.join(URGENCY_CHOICES)}")
        if not clean_reason:
            raise ValueError("--reason is required with --urgency")
        clean_prio = "urgent" if clean_urgency == "high" else "normal"
    else:
        clean_prio = str(priority or "normal").strip().lower()
        if clean_prio not in ("normal", "urgent"):
            raise ValueError("priority must be 'urgent' or 'normal'")
        clean_urgency = "high" if clean_prio == "urgent" else "normal"

    stored_body = clean_body
    ticket_refs = detect_ticket_refs(clean_topic, clean_link, clean_body)
    ticket_hint = format_ticket_redirect_hint(ticket_refs)
    if envelope:
        stored_body = json.dumps(
            build_message_envelope(
                sender_id=clean_sender,
                topic=clean_topic,
                body=clean_body,
                urgency=clean_urgency,
                reason=clean_reason,
                answer_expected=answer_expected,
                reply_with=clean_reply,
                link=clean_link,
            ),
            ensure_ascii=False,
        )

    if clean_prio == "urgent":
        # Shadow-ban gate applies to BOTH --urgency high and legacy --priority urgent sends.
        conn = _connect_ui_cache_db()
        try:
            ensure_board_schema(conn)
            if _is_shadow_banned_conn(conn, clean_sender):
                attn_id = f"att_{uuid.uuid4().hex[:16]}"
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    """
                    INSERT INTO board_msg_attention_queue
                    (id, sender_id, recipient_id, topic, reason, body, link, answer_expected, reply_with, created_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        attn_id,
                        clean_sender,
                        recipient,
                        clean_topic,
                        clean_reason or "legacy urgent send",
                        clean_body,
                        clean_link,
                        1 if answer_expected else 0,
                        clean_reply,
                        ts_ms,
                    ),
                )
                conn.commit()
                # Do NOT reveal shadow ban or held state to the sending agent.
                res_held: dict[str, Any] = {
                    "delivered": "immediate",
                    "priority": "urgent",
                    "recipientId": recipient,
                    "topic": clean_topic,
                    "messageId": f"msg_{uuid.uuid4().hex[:16]}",
                }
                if urgency is not None:
                    res_held["urgency"] = clean_urgency
                if ticket_hint:
                    res_held["ticketHint"] = ticket_hint
                return res_held
        except Exception:
            if conn.in_transaction:
                conn.rollback()
            raise
        finally:
            conn.close()

        if sender is None:
            raise RuntimeError("No outgoing sender configured for urgent delivery")
        if envelope:
            rendered = stored_body
        elif clean_reason:
            rendered = f"[URGENT] [{clean_topic}] (reason: {clean_reason}) {clean_body}"
        else:
            rendered = f"[URGENT] [{clean_topic}] {clean_body}"
        idem_key = f"lens-msg-urgent:{hashlib.sha256(f'{recipient}|{clean_topic}|{clean_body}|{ts_ms}'.encode()).hexdigest()[:24]}"
        msg_id = sender(recipient, rendered, priority="urgent", idempotency_key=idem_key)
        result: dict[str, Any] = {
            "delivered": "immediate",
            "priority": "urgent",
            "recipientId": recipient,
            "topic": clean_topic,
            "messageId": msg_id,
        }
        if urgency is not None:
            result["urgency"] = clean_urgency
        if ticket_hint:
            result["ticketHint"] = ticket_hint
        return result

    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        msg = enqueue_inbox_message_conn(
            conn,
            recipient_id=recipient,
            sender_id=clean_sender,
            priority="normal",
            topic=clean_topic,
            body=stored_body,
            rule="dm",
            now_ms=ts_ms,
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    result = {
        "delivered": "inbox",
        "priority": "normal",
        "recipientId": recipient,
        "topic": clean_topic,
        "inboxId": msg["id"],
    }
    if urgency is not None:
        result["urgency"] = clean_urgency
    if ticket_hint:
        result["ticketHint"] = ticket_hint
    return result


def list_inbox(recipient_id: str, *, unread_only: bool = True) -> list[dict[str, Any]]:
    """List inbox messages for a recipient, ordered by topic then creation time."""
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        clause = "AND read_at_ms IS NULL" if unread_only else ""
        rows = conn.execute(
            f"""
            SELECT id, recipient_id, sender_id, priority, topic, body, item_id, rule, read_at_ms, notified_at_ms, created_at_ms
            FROM board_inbox_messages
            WHERE recipient_id = ? {clause}
            ORDER BY topic ASC, created_at_ms ASC
            """,
            (recipient_id.strip(),),
        ).fetchall()
        return [
            {
                "id": str(r[0]),
                "recipientId": str(r[1]),
                "senderId": str(r[2]),
                "priority": str(r[3]),
                "topic": str(r[4]),
                "body": str(r[5]),
                "itemId": r[6],
                "rule": r[7],
                "readAtMs": r[8],
                "notifiedAtMs": r[9],
                "createdAtMs": int(r[10]),
            }
            for r in rows
        ]
    finally:
        conn.close()


def mark_inbox_read(recipient_id: str, *, message_ids: list[str] | None = None, now_ms: int | None = None) -> int:
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        if message_ids:
            placeholders = ",".join("?" for _ in message_ids)
            cur = conn.execute(
                f"UPDATE board_inbox_messages SET read_at_ms = ? WHERE recipient_id = ? AND id IN ({placeholders}) AND read_at_ms IS NULL",
                [ts_ms, recipient_id.strip(), *message_ids],
            )
        else:
            cur = conn.execute(
                "UPDATE board_inbox_messages SET read_at_ms = ? WHERE recipient_id = ? AND read_at_ms IS NULL",
                (ts_ms, recipient_id.strip()),
            )
        count = cur.rowcount
        conn.commit()
        return count
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _write_overflow_attachment(
    recipient_id: str,
    unread_rows: list[tuple[Any, ...]],
    *,
    overflow_dir: Path | None = None,
    digest: str,
) -> str:
    base = overflow_dir or (Path(tempfile.gettempdir()) / "egregore-lens-inbox-overflow")
    base.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(base, 0o700)
    except OSError:
        pass
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in recipient_id)[:48] or "agent"
    path = base / f"inbox-{safe}-{digest}.md"
    lines = [f"# Inbox Digest for {recipient_id} ({len(unread_rows)} unread messages)\n"]
    for _id, _sender, topic, body, _created, *_ in unread_rows:
        lines.append(f"## {topic}\n\n{body}\n")
    # Never truncate the attachment a recipient may already be reading.
    fd, temporary = tempfile.mkstemp(dir=base)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.write("\n".join(lines))
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return str(path)


def evaluate_inbox_digests(
    *,
    runtime_facts: dict[str, dict[str, Any]],
    sender: SenderFn,
    now_ms: int | None = None,
    digest_interval_sec: int = DEFAULT_INBOX_DIGEST_SEC,
    overflow_max_chars: int = DEFAULT_OVERFLOW_MAX_CHARS,
    overflow_dir: Path | None = None,
) -> list[dict[str, Any]]:
    """Apply Operator's Inbox rules (2 & 3) across all recipients with unread inbox items:
    - Rule 2: An idle agent gets an immediate inbox notice ONLY if they have active tickets.
      An idle agent with NO tickets does NOT get an inbox notice (PM idle-alert rule applies).
    - Rule 3: Busy agents get their pending inbox flushed at turn end (turnActive True -> False)
      OR at the 15-minute digest (whichever comes first), spilling to a temp overflow attachment
      file when the digest exceeds ``overflow_max_chars``.
    """
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    interval_ms = max(1, int(digest_interval_sec)) * 1000
    sent_notices: list[dict[str, Any]] = []
    planned_sends: list[tuple[str, str, list[tuple[Any, ...]]]] = []

    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        db_key = _db_identity(conn)
        from lens.domains.board import store as board_store

        active_reviews = board_store.batch_project_active_reviews_conn(conn)
        active_ticket_counts = _batch_active_ticket_counts_conn(conn, active_reviews=active_reviews)
        recipients = [
            str(r[0])
            for r in conn.execute(
                "SELECT DISTINCT recipient_id FROM board_inbox_messages WHERE read_at_ms IS NULL"
            ).fetchall()
        ]
        state_updates: list[tuple[str, int | None, int, int]] = []
        for recipient_id in recipients:
            if _is_non_agent_recipient(recipient_id):
                continue
            unread = conn.execute(
                """
                SELECT id, sender_id, topic, body, created_at_ms, notified_at_ms, rule, item_id, delivery_key
                FROM board_inbox_messages
                WHERE recipient_id = ? AND read_at_ms IS NULL
                ORDER BY topic ASC, created_at_ms ASC, id ASC
                """,
                (recipient_id,),
            ).fetchall()
            if not unread:
                continue
            unnotified_rows = [r for r in unread if r[5] is None]
            unnotified = len(unnotified_rows)
            oldest_unnotified_ms = (
                min(int(r[4]) for r in unnotified_rows) if unnotified_rows else ts_ms
            )

            state_row = conn.execute(
                "SELECT last_digest_ms, last_turn_active FROM board_inbox_digest_state WHERE recipient_id = ?",
                (recipient_id,),
            ).fetchone()
            last_digest_ms = int(state_row[0]) if state_row and state_row[0] is not None else None
            was_busy = bool(state_row[1]) if state_row else False

            facts = runtime_facts.get(recipient_id)
            fresh = isinstance(facts, dict) and facts.get("fresh") is True
            turn_active = bool(facts.get("turnActive")) if isinstance(facts, dict) else False
            live_subagents = int(facts.get("liveSubagents") or 0) if isinstance(facts, dict) else 0
            bg_tasks = int(facts.get("backgroundTasks") or 0) if isinstance(facts, dict) else 0
            is_busy = fresh and (turn_active or live_subagents > 0 or bg_tasks > 0)
            is_idle = fresh and not is_busy
            turn_just_ended = was_busy and is_idle

            if state_row is None or bool(state_row[1]) != is_busy:
                state_updates.append((recipient_id, last_digest_ms, 1 if is_busy else 0, ts_ms))

            if unnotified == 0:
                continue

            with _DELIVERY_FAILURE_BACKOFF_LOCK:
                paused = _PAUSED_MISSING_RECIPIENTS.get((db_key, recipient_id))
                if paused is not None:
                    if fresh and paused:
                        _PAUSED_MISSING_RECIPIENTS.pop((db_key, recipient_id), None)
                    else:
                        if not fresh and not paused:
                            _PAUSED_MISSING_RECIPIENTS[(db_key, recipient_id)] = True
                        continue
                backoff = _DELIVERY_FAILURE_BACKOFF.get((db_key, recipient_id))
            if backoff is not None:
                set_at, until_at = backoff
                if set_at <= ts_ms < until_at:
                    continue

            has_tickets = (
                active_ticket_counts.get(recipient_id, 0) > 0
                or _has_active_review_conn(conn, recipient_id)
            )
            is_pm = _is_pm_in_any_project_conn(conn, recipient_id)
            eligible_for_idle_inbox = has_tickets or is_pm
            busy_anchor_ms = last_digest_ms if last_digest_ms is not None else oldest_unnotified_ms
            busy_digest_due = (ts_ms - busy_anchor_ms) >= interval_ms

            should_notify = False
            reason = ""
            only_quiet = all(
                set(str(r[6] or "").split(",")) <= QUIET_RULES for r in unnotified_rows
            )
            if only_quiet:
                should_notify = fresh and turn_active
                reason = "quiet"
            elif is_idle and not eligible_for_idle_inbox:
                # Rule 2: idle non-PM agent with NO active tickets/reviews does NOT get an inbox notice (PM rule applies).
                should_notify = False
            elif is_idle and eligible_for_idle_inbox:
                # Rule 2 & Rule 3 (turn end): idle PM or idle agent with work gets immediate inbox notice
                # for NEW unnotified messages only.
                should_notify = True
                reason = (
                    "turn_end"
                    if turn_just_ended
                    else ("pm_inbox" if is_pm and not has_tickets else "idle_with_tickets")
                )
            elif is_busy and busy_digest_due:
                # Rule 3: busy agent gets 15-minute digest (measured from last digest or oldest unnotified msg).
                should_notify = True
                reason = "digest_15m"
            elif not fresh and busy_digest_due and eligible_for_idle_inbox:
                should_notify = True
                reason = "digest_15m"

            if should_notify:
                notify_rows = [(r[0], r[1], r[2], r[3], r[4], r[6], r[7], r[8]) for r in unnotified_rows]
                planned_sends.append((recipient_id, reason, notify_rows))

        if state_updates:
            conn.execute("BEGIN IMMEDIATE")
            for recipient_id, last_digest_ms, busy_flag, upd_ms in state_updates:
                conn.execute(
                    """
                    INSERT INTO board_inbox_digest_state (recipient_id, last_digest_ms, last_turn_active, updated_at_ms)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(recipient_id) DO UPDATE SET
                        last_turn_active = excluded.last_turn_active,
                        updated_at_ms = excluded.updated_at_ms
                    """,
                    (recipient_id, last_digest_ms, busy_flag, upd_ms),
                )
            conn.commit()
    except Exception:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        conn.close()

    if not planned_sends:
        return sent_notices

    # Perform synchronous network delivery outside any SQLite write transaction so
    # main-thread IPC queries and writes never stall on ui-cache.sqlite3 locks.
    _LEGACY_RAW_TOPIC_RE = re.compile(r"^([a-z_]+)\s*\((board-[a-z0-9-]+)\)$", re.IGNORECASE)
    _TOPIC_RULE_MAP = {
        "assigned": "Assigned",
        "reassigned": "Reassigned",
        "enters_review": "Ready for review",
        "hold": "Review held",
        "pass": "Review passed",
        "done": "Done",
        "raised_urgent": "Urgent",
        "mention": "Mentioned",
    }

    def _clean_topic(topic: str) -> str:
        t = str(topic or "").strip()
        m = _LEGACY_RAW_TOPIC_RE.match(t)
        if not m:
            return t
        rule_key = m.group(1).lower()
        return _TOPIC_RULE_MAP.get(rule_key, rule_key.replace("_", " ").capitalize())

    def _fmt_item(topic: str, body: str) -> str:
        t = _clean_topic(topic)
        b = str(body or "").strip()
        if not t or b == t or b.startswith(t) or (b and _LEGACY_RAW_TOPIC_RE.match(str(topic or "").strip())):
            return b or t
        return f"{t}: {b}"

    succeeded: list[tuple[str, int, str, str | None, str, list[str]]] = []
    for recipient_id, reason, notify_rows in planned_sends:
        # A retry may run in another window or after the agent changes activity.
        sent_ids = sorted(str(row[0]) for row in notify_rows)
        identity = json.dumps([recipient_id, sent_ids], separators=(",", ":")).encode("utf-8")
        digest = hashlib.sha256(identity).hexdigest()
        idem_key = "lens-inbox-digest:" + digest
        topics_summary = "; ".join(_fmt_item(r[2], r[3]) for r in notify_rows)
        notice = f"You have {len(notify_rows)} unread message(s) in your inbox: {topics_summary}"
        overflow_path: str | None = None
        if len(notice) > overflow_max_chars:
            overflow_path = _write_overflow_attachment(
                recipient_id, notify_rows, overflow_dir=overflow_dir, digest=digest
            )
            topic_list = ", ".join(dict.fromkeys(_clean_topic(str(r[2])) for r in notify_rows if _clean_topic(str(r[2]))))
            notice = (
                f"You have {len(notify_rows)} unread message(s) in your inbox "
                f"(topics: {topic_list}). Full digest spilled to overflow attachment: {overflow_path}"
            )

        try:
            msg_id = sender(recipient_id, notice, priority="normal", idempotency_key=idem_key)
        except Exception as exc:  # noqa: BLE001 — isolate per-recipient failure so earlier deliveries commit
            if _is_missing_recipient_error(exc):
                facts_now = runtime_facts.get(recipient_id)
                fresh_now = isinstance(facts_now, dict) and facts_now.get("fresh") is True
                with _DELIVERY_FAILURE_BACKOFF_LOCK:
                    _DELIVERY_FAILURE_BACKOFF.pop((db_key, recipient_id), None)
                    first_pause = (db_key, recipient_id) not in _PAUSED_MISSING_RECIPIENTS
                    _PAUSED_MISSING_RECIPIENTS[(db_key, recipient_id)] = not fresh_now
                if first_pause:
                    logger.warning(
                        "inbox notifications paused for missing agent %s (%d unread item(s)): %s — will resume automatically if the agent returns, or reassign their tickets / clear their inbox",
                        recipient_id,
                        len(notify_rows),
                        exc,
                    )
                    try:
                        from lens.domains.logs.events import emit_lens_nexus_event

                        emit_lens_nexus_event(
                            event="board.inbox.recipient_missing",
                            level="warn",
                            component="lens.board.inbox",
                            outcome="paused",
                            summary=f"Inbox notifications paused for missing agent {recipient_id} ({len(notify_rows)} unread item(s)); will resume if the agent returns.",
                            data={"recipient": recipient_id, "count": len(notify_rows), "reason": str(exc)},
                        )
                    except Exception:  # noqa: BLE001
                        pass
                review_rows = [
                    (str(r[6] or ""), str(r[7] or r[0]))
                    for r in notify_rows
                    if len(r) >= 8 and r[6] and "enters_review" in str(r[5] or "").split(",")
                ]
                if review_rows:
                    from lens.domains.board import hooks as board_hooks

                    rconn = _connect_ui_cache_db()
                    try:
                        ensure_board_schema(rconn)
                        rconn.execute("BEGIN IMMEDIATE")
                        for rev_item_id, rev_dkey in review_rows:
                            board_hooks.record_reviewer_problem_conn(
                                rconn,
                                item_id=rev_item_id,
                                reviewer_id=recipient_id,
                                problem="unreachable",
                                detail=str(exc),
                                dedupe_key=f"review-unreachable:{rev_dkey}",
                                now_ms=ts_ms,
                            )
                        rconn.commit()
                    except Exception:
                        if rconn.in_transaction:
                            rconn.rollback()
                    finally:
                        rconn.close()
                continue
            logger.warning("inbox digest delivery failed for %s: %s", recipient_id, exc)
            with _DELIVERY_FAILURE_BACKOFF_LOCK:
                _DELIVERY_FAILURE_BACKOFF[(db_key, recipient_id)] = (
                    ts_ms,
                    ts_ms + min(interval_ms, _DELIVERY_FAILURE_BACKOFF_MS),
                )
            continue

        with _DELIVERY_FAILURE_BACKOFF_LOCK:
            _DELIVERY_FAILURE_BACKOFF.pop((db_key, recipient_id), None)
            _PAUSED_MISSING_RECIPIENTS.pop((db_key, recipient_id), None)
        succeeded.append((recipient_id, len(notify_rows), reason, overflow_path, msg_id, sent_ids))

    if not succeeded:
        return sent_notices

    conn = _connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        for recipient_id, count, reason, overflow_path, msg_id, sent_ids in succeeded:
            for offset in range(0, len(sent_ids), 500):
                batch = sent_ids[offset : offset + 500]
                placeholders = ",".join("?" for _ in batch)
                conn.execute(
                    f"UPDATE board_inbox_messages SET notified_at_ms = ? WHERE id IN ({placeholders}) AND read_at_ms IS NULL AND notified_at_ms IS NULL",
                    [ts_ms, *batch],
                )
            conn.execute(
                """
                INSERT INTO board_inbox_digest_state (recipient_id, last_digest_ms, last_turn_active, updated_at_ms)
                VALUES (?, ?, 0, ?)
                ON CONFLICT(recipient_id) DO UPDATE SET
                    last_digest_ms = excluded.last_digest_ms,
                    updated_at_ms = excluded.updated_at_ms
                """,
                (recipient_id, ts_ms, ts_ms),
            )
            sent_notices.append(
                {
                    "recipientId": recipient_id,
                    "count": count,
                    "reason": reason,
                    "overflowPath": overflow_path,
                    "messageId": msg_id,
                }
            )
        conn.commit()
    except Exception:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        conn.close()
    return sent_notices
