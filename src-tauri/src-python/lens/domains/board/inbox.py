"""Agent pseudo-mailbox inbox & 15-minute digest / turn-end flush with overflow spill (T-1297 D5).

Owner's settled D5 + Inbox rules (2026-12-12):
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
import logging
import os
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Callable

logger = logging.getLogger(__name__)

from lens.domains.projects.role_policies import DEFAULT_INBOX_DIGEST_SEC
from lens.stores.board_schema import ensure_board_v2_schema
from lens.stores.scaffold_cache import _connect_ui_cache_db

SenderFn = Callable[..., str]
DEFAULT_OVERFLOW_MAX_CHARS = 1800


def _active_ticket_count_conn(conn: Any, agent_id: str, *, exclude_item_id: str | None = None) -> int:
    if not agent_id:
        return 0
    if exclude_item_id:
        rows = conn.execute(
            """
            SELECT id FROM board_items
            WHERE type = 'ticket' AND owner = ? AND id <> ?
              AND status NOT IN ('done', 'dropped', 'cancelled')
            """,
            (agent_id, exclude_item_id),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT id FROM board_items
            WHERE type = 'ticket' AND owner = ?
              AND status NOT IN ('done', 'dropped', 'cancelled')
            """,
            (agent_id,),
        ).fetchall()
    from lens.domains.board import store as board_store

    active = 0
    for (iid,) in rows:
        rev = board_store.project_active_review_conn(conn, str(iid))
        if rev is not None and rev.get("verdict") == "PASS":
            continue
        active += 1
    return active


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
        WHERE l.kind = 'reviewed_by'
          AND l.to_ref = ?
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


def send_message(
    *,
    to: str,
    topic: str,
    body: str,
    priority: str = "normal",
    sender_id: str = "user",
    sender: SenderFn | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """``lens msg <to> --priority urgent|normal --topic "<subject>" -m "..."``.
    Urgent delivers immediately via ``sender``; normal goes into the recipient's inbox."""
    recipient = (to or "").strip()
    clean_topic = (topic or "").strip()
    clean_body = (body or "").strip()
    if not recipient:
        raise ValueError("recipient is required")
    if not clean_topic:
        raise ValueError("--topic is required")
    if not clean_body:
        raise ValueError("message body is required")
    clean_prio = str(priority or "normal").strip().lower()
    if clean_prio not in ("normal", "urgent"):
        raise ValueError("priority must be 'urgent' or 'normal'")

    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    if clean_prio == "urgent":
        if sender is None:
            raise RuntimeError("No outgoing sender configured for urgent delivery")
        rendered = f"[URGENT] [{clean_topic}] {clean_body}"
        idem_key = f"lens-msg-urgent:{hashlib.sha256(f'{recipient}|{clean_topic}|{clean_body}|{ts_ms}'.encode()).hexdigest()[:24]}"
        msg_id = sender(recipient, rendered, priority="urgent", idempotency_key=idem_key)
        return {
            "delivered": "immediate",
            "priority": "urgent",
            "recipientId": recipient,
            "topic": clean_topic,
            "messageId": msg_id,
        }

    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        msg = enqueue_inbox_message_conn(
            conn,
            recipient_id=recipient,
            sender_id=sender_id,
            priority="normal",
            topic=clean_topic,
            body=clean_body,
            rule="dm",
            now_ms=ts_ms,
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return {
        "delivered": "inbox",
        "priority": "normal",
        "recipientId": recipient,
        "topic": clean_topic,
        "inboxId": msg["id"],
    }


def list_inbox(recipient_id: str, *, unread_only: bool = True) -> list[dict[str, Any]]:
    """List inbox messages for a recipient, ordered by topic then creation time."""
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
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
        ensure_board_v2_schema(conn)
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
    now_ms: int,
) -> str:
    base = overflow_dir or (Path(tempfile.gettempdir()) / "egregore-lens-inbox-overflow")
    base.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(base, 0o700)
    except OSError:
        pass
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in recipient_id)[:48] or "agent"
    path = base / f"inbox-{safe}-{now_ms}.md"
    lines = [f"# Inbox Digest for {recipient_id} ({len(unread_rows)} unread messages)\n"]
    for _id, _sender, topic, body, _created in unread_rows:
        lines.append(f"## {topic}\n\n{body}\n")
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, "\n".join(lines).encode("utf-8"))
    finally:
        os.close(fd)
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
    """Apply Owner's Inbox rules (2 & 3) across all recipients with unread inbox items:
    - Rule 2: An idle agent gets an immediate inbox notice ONLY if they have active tickets.
      An idle agent with NO tickets does NOT get an inbox notice (PM idle-alert rule applies).
    - Rule 3: Busy agents get their pending inbox flushed at turn end (turnActive True -> False)
      OR at the 15-minute digest (whichever comes first), spilling to a temp overflow attachment
      file when the digest exceeds ``overflow_max_chars``.
    """
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    interval_ms = max(1, int(digest_interval_sec)) * 1000
    sent_notices: list[dict[str, Any]] = []

    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        recipients = [
            str(r[0])
            for r in conn.execute(
                "SELECT DISTINCT recipient_id FROM board_inbox_messages WHERE read_at_ms IS NULL"
            ).fetchall()
        ]
        for recipient_id in recipients:
            unread = conn.execute(
                """
                SELECT id, sender_id, topic, body, created_at_ms, notified_at_ms
                FROM board_inbox_messages
                WHERE recipient_id = ? AND read_at_ms IS NULL
                ORDER BY topic ASC, created_at_ms ASC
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

            has_tickets = _active_ticket_count_conn(conn, recipient_id) > 0 or _has_active_review_conn(conn, recipient_id)
            is_pm = _is_pm_in_any_project_conn(conn, recipient_id)
            eligible_for_idle_inbox = has_tickets or is_pm
            busy_anchor_ms = last_digest_ms if last_digest_ms is not None else oldest_unnotified_ms
            busy_digest_due = (ts_ms - busy_anchor_ms) >= interval_ms

            should_notify = False
            reason = ""
            if unnotified == 0:
                # Never re-nag about unread items that were already notified in an earlier digest.
                should_notify = False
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

            conn.execute(
                """
                INSERT INTO board_inbox_digest_state (recipient_id, last_digest_ms, last_turn_active, updated_at_ms)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(recipient_id) DO UPDATE SET
                    last_turn_active = excluded.last_turn_active,
                    updated_at_ms = excluded.updated_at_ms
                """,
                (recipient_id, last_digest_ms, 1 if is_busy else 0, ts_ms),
            )
            if not should_notify:
                continue

            def _fmt_item(topic: str, body: str) -> str:
                t = str(topic or "").strip()
                b = str(body or "").strip()
                if not t or b == t or b.startswith(t):
                    return b or t
                return f"{t}: {b}"

            notify_rows = [(r[0], r[1], r[2], r[3], r[4]) for r in unnotified_rows]
            topics_summary = "; ".join(_fmt_item(r[2], r[3]) for r in notify_rows)
            notice = f"You have {len(notify_rows)} unread message(s) in your inbox: {topics_summary}"
            overflow_path: str | None = None
            if len(notice) > overflow_max_chars:
                overflow_path = _write_overflow_attachment(
                    recipient_id, notify_rows, overflow_dir=overflow_dir, now_ms=ts_ms
                )
                topic_list = ", ".join(dict.fromkeys(str(r[2]) for r in notify_rows))
                notice = (
                    f"You have {len(notify_rows)} unread message(s) in your inbox "
                    f"(topics: {topic_list}). Full digest spilled to overflow attachment: {overflow_path}"
                )

            bucket = ts_ms // interval_ms
            idem_key = f"lens-inbox-digest:{recipient_id}:{len(notify_rows)}:{reason}:{bucket}"
            try:
                msg_id = sender(recipient_id, notice, priority="normal", idempotency_key=idem_key)
            except Exception as exc:  # noqa: BLE001 — isolate per-recipient failure so earlier deliveries commit
                logger.warning("inbox digest delivery failed for %s: %s", recipient_id, exc)
                continue

            conn.execute(
                "UPDATE board_inbox_messages SET notified_at_ms = ? WHERE recipient_id = ? AND read_at_ms IS NULL AND notified_at_ms IS NULL",
                (ts_ms, recipient_id),
            )
            conn.execute(
                "UPDATE board_inbox_digest_state SET last_digest_ms = ?, updated_at_ms = ? WHERE recipient_id = ?",
                (ts_ms, ts_ms, recipient_id),
            )
            sent_notices.append(
                {
                    "recipientId": recipient_id,
                    "count": len(notify_rows),
                    "reason": reason,
                    "overflowPath": overflow_path,
                    "messageId": msg_id,
                }
            )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return sent_notices
