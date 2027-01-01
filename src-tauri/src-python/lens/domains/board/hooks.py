"""Action Board revision 2 Hooks Engine.

Owned by Action Board (`lens.action-board`), registered as a required subscriber on
`lens.action-board/items`. Follows an item's explicit `project_id` link to read
Projects-owned role policies (`lens.domains.projects.role_policies`); for unlinked
items, applies only board defaults and never guesses a project or PM.

Only rendered notifications leave Lens, via `lens.nexus` (`dm_agent` with deterministic
`idempotencyKey`). Nexus has no item, project, or role model.
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
from typing import Any, Callable

from lens.domains.board import store as board_store
from lens.domains.projects import board_lane, role_policies
from lens.stores.board_schema import ensure_board_schema
from lens.stores.scaffold_cache import _connect_ui_cache_db

logger = logging.getLogger(__name__)

SenderFn = Callable[..., str]
ReviewMessageEnricher = Callable[[dict[str, Any]], str | None]
AssignmentMessageEnricher = Callable[[dict[str, Any]], str | None]
ReviewRequestGate = Callable[[dict[str, Any]], dict[str, Any] | None]
ReviewStateObserver = Callable[[dict[str, Any]], None]
ReviewReminderEnabledCheck = Callable[[], bool]
_REVIEW_HOOKS_LOCK = threading.RLock()
_REVIEW_MESSAGE_ENRICHERS: dict[str, ReviewMessageEnricher] = {}
_ASSIGNMENT_MESSAGE_ENRICHERS: dict[str, AssignmentMessageEnricher] = {}
_REVIEW_REQUEST_GATES: dict[str, ReviewRequestGate] = {}
_REVIEW_STATE_OBSERVERS: dict[str, ReviewStateObserver] = {}
_REVIEW_REMINDER_ENABLED_CHECK: ReviewReminderEnabledCheck | None = None
_TERMINAL_STATUSES = frozenset({"done", "dropped", "cancelled", "decided", "withdrawn"})


def register_review_message_enricher(
    plugin_id: str, enricher: ReviewMessageEnricher
) -> Callable[[], None]:
    """Register a plugin callback that appends plugin-owned guidance to the review message."""
    with _REVIEW_HOOKS_LOCK:
        _REVIEW_MESSAGE_ENRICHERS[plugin_id] = enricher

    def _unregister() -> None:
        unregister_review_message_enricher(plugin_id)

    return _unregister


def unregister_review_message_enricher(plugin_id: str) -> None:
    with _REVIEW_HOOKS_LOCK:
        _REVIEW_MESSAGE_ENRICHERS.pop(plugin_id, None)


def register_assignment_message_enricher(
    plugin_id: str, enricher: AssignmentMessageEnricher
) -> Callable[[], None]:
    """Register a plugin callback that appends plugin-owned guidance to ticket assignment notices."""
    with _REVIEW_HOOKS_LOCK:
        _ASSIGNMENT_MESSAGE_ENRICHERS[plugin_id] = enricher

    def _unregister() -> None:
        unregister_assignment_message_enricher(plugin_id)

    return _unregister


def unregister_assignment_message_enricher(plugin_id: str) -> None:
    with _REVIEW_HOOKS_LOCK:
        _ASSIGNMENT_MESSAGE_ENRICHERS.pop(plugin_id, None)


def register_review_request_gate(
    plugin_id: str, gate: ReviewRequestGate
) -> Callable[[], None]:
    """Register a plugin callback checked when an agent asks for a review before confirmation."""
    with _REVIEW_HOOKS_LOCK:
        _REVIEW_REQUEST_GATES[plugin_id] = gate

    def _unregister() -> None:
        unregister_review_request_gate(plugin_id)

    return _unregister


def unregister_review_request_gate(plugin_id: str) -> None:
    with _REVIEW_HOOKS_LOCK:
        _REVIEW_REQUEST_GATES.pop(plugin_id, None)


class ReviewRequestGateError(RuntimeError):
    """Raised when an active review-request confirmation gate fails to evaluate."""


def has_review_request_gate() -> bool:
    with _REVIEW_HOOKS_LOCK:
        return bool(_REVIEW_REQUEST_GATES)


def evaluate_review_request_gate(context: dict[str, Any]) -> dict[str, Any] | None:
    """Return the first plugin confirmation prompt for an unconfirmed review request, or None.

    Fails closed: if an active gate raises while inspecting the change document, raise
    :class:`ReviewRequestGateError` so neither CLI nor MCP proceeds with an unconfirmed transition.
    """
    with _REVIEW_HOOKS_LOCK:
        gates = list(_REVIEW_REQUEST_GATES.items())
    for plugin_id, gate in gates:
        try:
            prompt = gate(context)
        except ReviewRequestGateError:
            raise
        except Exception as exc:
            logger.warning("review request gate failed for %s: %s", plugin_id, exc, exc_info=True)
            raise ReviewRequestGateError(
                f"Review document check failed ({plugin_id}): {exc}"
            ) from exc
        if isinstance(prompt, dict) and prompt:
            return prompt
    return None


def register_review_state_observer(
    plugin_id: str, observer: ReviewStateObserver
) -> Callable[[], None]:
    """Register a plugin callback notified when a ticket's review state or reviewer changes."""
    with _REVIEW_HOOKS_LOCK:
        _REVIEW_STATE_OBSERVERS[plugin_id] = observer

    def _unregister() -> None:
        unregister_review_state_observer(plugin_id)

    return _unregister


def unregister_review_state_observer(plugin_id: str) -> None:
    with _REVIEW_HOOKS_LOCK:
        _REVIEW_STATE_OBSERVERS.pop(plugin_id, None)


def register_review_reminder_enabled_check(
    check: ReviewReminderEnabledCheck,
) -> Callable[[], None]:
    """Register the Jobs-page switch reader for reviewer reminders."""
    global _REVIEW_REMINDER_ENABLED_CHECK
    with _REVIEW_HOOKS_LOCK:
        _REVIEW_REMINDER_ENABLED_CHECK = check

    def _unregister() -> None:
        unregister_review_reminder_enabled_check(check)

    return _unregister


def unregister_review_reminder_enabled_check(
    check: ReviewReminderEnabledCheck | None = None,
) -> None:
    global _REVIEW_REMINDER_ENABLED_CHECK
    with _REVIEW_HOOKS_LOCK:
        if check is None or _REVIEW_REMINDER_ENABLED_CHECK is check:
            _REVIEW_REMINDER_ENABLED_CHECK = None


def is_review_reminder_enabled() -> bool:
    """Return False when the Jobs-page reviewer reminder job has been switched off or deleted."""
    with _REVIEW_HOOKS_LOCK:
        check = _REVIEW_REMINDER_ENABLED_CHECK
    if check is None:
        return True
    try:
        return bool(check())
    except Exception:
        logger.debug("review reminder enabled check failed", exc_info=True)
        return True


def _enrich_review_message(context: dict[str, Any]) -> list[str]:
    with _REVIEW_HOOKS_LOCK:
        enrichers = list(_REVIEW_MESSAGE_ENRICHERS.items())
    additions: list[str] = []
    for plugin_id, enricher in enrichers:
        try:
            extra = enricher(context)
        except Exception:
            logger.debug("review message enricher failed for %s", plugin_id, exc_info=True)
            continue
        if isinstance(extra, str) and extra.strip():
            additions.append(extra.strip())
    return additions


def _enrich_assignment_message(context: dict[str, Any]) -> list[str]:
    with _REVIEW_HOOKS_LOCK:
        enrichers = list(_ASSIGNMENT_MESSAGE_ENRICHERS.items())
    additions: list[str] = []
    for plugin_id, enricher in enrichers:
        try:
            extra = enricher(context)
        except Exception:
            logger.debug("assignment message enricher failed for %s", plugin_id, exc_info=True)
            continue
        if isinstance(extra, str) and extra.strip():
            additions.append(extra.strip())
    return additions


def _notify_review_state_observers(context: dict[str, Any]) -> None:
    with _REVIEW_HOOKS_LOCK:
        observers = list(_REVIEW_STATE_OBSERVERS.items())
    for plugin_id, observer in observers:
        try:
            observer(context)
        except Exception:
            logger.debug("review state observer failed for %s", plugin_id, exc_info=True)
_DROPPED_STATUSES = frozenset({"dropped", "cancelled"})
# How the store names the person at the screen; an agent's own change carries its id.
_PERSON_ACTORS = frozenset({"user", "operator"})


def _delivery_key(event_id: str, recipient_id: str, rule: str) -> str:
    raw = f"{event_id}|{recipient_id}|{rule}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


def _member_roles(policy: dict[str, Any] | None, agent_id: str) -> list[str]:
    if not policy or not agent_id:
        return []
    members = policy.get("members") or {}
    entry = members.get(agent_id)
    if isinstance(entry, dict) and isinstance(entry.get("roles"), list):
        return [str(r).strip().lower() for r in entry["roles"] if str(r).strip()]
    return []


_SHA40_RE = re.compile(r"^[0-9a-fA-F]{40}$")
_RULE_TOPIC_LABELS: dict[str, str] = {
    "assigned": "Assigned",
    "reassigned": "Reassigned",
    "enters_review": "Ready for review",
    "reviewer_unavailable": "Needs a reviewer",
    "hold": "Review held",
    "pass": "Review passed",
    "done": "Done",
    "raised_urgent": "Urgent",
    "mention": "Mentioned",
    "discussion_reply": "Discussion",
    "closed_by_person": "Closed",
    "reopened_by_person": "Reopened",
}


def _short_sha(value: Any) -> str:
    text = str(value or "").strip()
    return text[:8] if _SHA40_RE.match(text) else text


def _human_rule_label(rule: str) -> str:
    key = str(rule or "").strip().lower()
    if key in _RULE_TOPIC_LABELS:
        return _RULE_TOPIC_LABELS[key]
    return key.replace("_", " ").replace(".", " ").capitalize() or "Update"


def _resolve_item_label_conn(conn: Any, item_id: str) -> str:
    if not item_id:
        return ""
    alias_row = conn.execute(
        "SELECT alias FROM board_aliases WHERE item_id = ? AND is_primary = 1 LIMIT 1",
        (item_id,),
    ).fetchone()
    ref = str(alias_row[0]) if alias_row and alias_row[0] else ""
    title_row = conn.execute(
        "SELECT title FROM board_items WHERE id = ? LIMIT 1",
        (item_id,),
    ).fetchone()
    title = str(title_row[0]).strip() if title_row and title_row[0] else ""
    if ref and title and title != ref:
        return f"{ref} ({title})"
    return ref or title or item_id


def _resolve_project_name_conn(conn: Any, project_id: str) -> str:
    if not project_id:
        return ""
    try:
        row = conn.execute("SELECT name FROM projects WHERE id = ? LIMIT 1", (project_id,)).fetchone()
        if row and row[0]:
            return str(row[0]).strip()
    except Exception:
        pass
    return project_id


def _resolve_agent_label_conn(conn: Any, project_id: str, agent_id: str) -> str:
    clean = str(agent_id or "").strip()
    if not clean:
        return ""
    try:
        from lens.domains.projects._agent_identity import resolve_agent_display_name

        resolved = resolve_agent_display_name(conn, clean, project_id=project_id or None)
        if resolved and resolved != clean:
            return resolved
        if project_id:
            row = conn.execute(
                """
                SELECT metadata_json FROM project_runtime_links
                WHERE project_id = ? AND target_id = ?
                ORDER BY updated_at DESC LIMIT 1
                """,
                (project_id, clean),
            ).fetchone()
            if row and row[0]:
                meta = json.loads(row[0])
                if isinstance(meta, dict):
                    label = str(meta.get("label") or meta.get("name") or "").strip()
                    if label:
                        return label
        row = conn.execute(
            """
            SELECT metadata_json FROM project_runtime_links
            WHERE target_id = ?
            ORDER BY updated_at DESC LIMIT 1
            """,
            (clean,),
        ).fetchone()
        if row and row[0]:
            meta = json.loads(row[0])
            if isinstance(meta, dict):
                label = str(meta.get("label") or meta.get("name") or "").strip()
                if label:
                    return label
    except Exception:
        pass
    return clean


def _format_item_ref(payload: dict[str, Any]) -> str:
    ref = str(payload.get("itemRef") or payload.get("itemId") or "")
    title = str(payload.get("title") or "").strip()
    return f"{ref} ({title})" if title and title != ref else ref


def _record_intent(
    conn: Any,
    *,
    event_id: str,
    item_id: str,
    recipient_id: str,
    rule: str,
    priority: str,
    body: str,
    extra: dict[str, Any] | None,
    state: str,
    send_after_ms: int,
    now_ms: int,
) -> bool:
    dkey = _delivery_key(event_id, recipient_id, rule)
    payload = {"body": body, "rule": rule, "priority": priority, **(extra or {})}
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO board_hook_intents
        (delivery_key, event_id, item_id, recipient_id, rule, priority, payload_json,
         state, send_after_ms, attempts, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        """,
        (
            dkey,
            event_id,
            item_id,
            recipient_id,
            rule,
            priority,
            json.dumps(payload, ensure_ascii=False),
            state,
            send_after_ms,
            now_ms,
            now_ms,
        ),
    )
    return cur.rowcount > 0


def _enqueue_signal(
    conn: Any,
    *,
    event_id: str,
    item_id: str,
    actor: str,
    actor_id: str = "",
    recipient_id: str | None,
    rule: str,
    priority: str,
    body: str,
    policy: dict[str, Any] | None,
    now_ms: int,
    immediate: bool = False,
    missing_label: str = "",
    extra: dict[str, Any] | None = None,
) -> None:
    if not recipient_id or not recipient_id.strip():
        # Missing reviewer or PM link -> record missing_link in Lens instead of broadcasting.
        _record_intent(
            conn,
            event_id=event_id,
            item_id=item_id,
            recipient_id=f"missing:{missing_label or rule}",
            rule=rule,
            priority=priority,
            body=body,
            extra={**(extra or {}), "missingLink": missing_label or rule},
            state="missing_link",
            send_after_ms=now_ms,
            now_ms=now_ms,
        )
        return

    target = recipient_id.strip()
    # Human people (the local operator or project contacts `p_...`) are not Nexus bus agents.
    from lens.domains.projects.needs_badge import PERSON_ASSIGNEES

    if target.lower() in PERSON_ASSIGNEES or (len(target) > 2 and target.startswith("p_") and not any(ch.isspace() for ch in target)):
        return
    # Hard revision 2 rule: NEVER notify the actor of their own change!
    # Compare strictly by ID via the shared identity comparison so two distinct
    # agents sharing a display name never silence each other.
    from lens.domains.projects._agent_identity import same_agent_identity

    clean_actor_id = (actor_id or "").strip()
    clean_actor = (actor or "").strip()
    if (clean_actor_id or clean_actor) and same_agent_identity(
        target,
        clean_actor_id or clean_actor,
        right_name=clean_actor if clean_actor_id else None,
        conn=conn,
    ):
        return

    if immediate:
        state = "pending"
        send_after = now_ms
    else:
        roles = _member_roles(policy, target)
        window_sec = role_policies.effective_coalesce_window_sec(roles, policy)
        if rule in ("hold", "pass"):
            window_sec = max(window_sec, 1)
        state = "coalescing" if window_sec > 0 else "pending"
        send_after = now_ms + (window_sec * 1000)
        if state == "coalescing":
            # Align all unsent coalescing intents for this (recipient, item) so rapid bursts
            # (such as several verdicts within a second) always flush together as one message.
            existing = conn.execute(
                """
                SELECT MIN(created_at_ms), MAX(send_after_ms)
                FROM board_hook_intents
                WHERE recipient_id = ? AND item_id = ? AND state = 'coalescing'
                """,
                (target, item_id),
            ).fetchone()
            if existing and existing[0] is not None and existing[1] is not None:
                cap_ms = int(existing[0]) + max(window_sec * 2000, 10_000)
                send_after = min(cap_ms, max(int(existing[1]), send_after))
                conn.execute(
                    """
                    UPDATE board_hook_intents
                    SET send_after_ms = ?, updated_at_ms = ?
                    WHERE recipient_id = ? AND item_id = ? AND state = 'coalescing'
                    """,
                    (send_after, now_ms, target, item_id),
                )

    _record_intent(
        conn,
        event_id=event_id,
        item_id=item_id,
        recipient_id=target,
        rule=rule,
        priority=priority,
        body=body,
        extra=extra,
        state=state,
        send_after_ms=send_after,
        now_ms=now_ms,
    )


def _dedupe_agent_recipients(
    conn: Any,
    project_id: str | None,
    candidates: list[str | None],
) -> list[str]:
    """Deduplicate non-empty, non-person agent recipients by ID without collapsing distinct IDs that share a name."""
    from lens.domains.projects._agent_identity import is_durable_agent_id

    out: list[str] = []
    seen_ids: set[str] = set()
    seen_plain_names: set[str] = set()
    for raw in candidates:
        target = str(raw or "").strip()
        if not target or target.casefold() == "unassigned" or board_store.is_person(target):
            continue
        low = target.casefold()
        if low in seen_ids:
            continue
        if is_durable_agent_id(target):
            seen_ids.add(low)
            out.append(target)
            continue
        if low in seen_plain_names:
            continue
        seen_plain_names.add(low)
        seen_ids.add(low)
        out.append(target)
    return out


def _has_active_blocker(conn: Any, item_id: str) -> bool:
    rows = conn.execute(
        """
        SELECT b.status FROM board_links l
        JOIN board_items b ON b.id = l.from_id
        WHERE l.kind = 'blocks' AND l.to_type = 'item' AND l.to_ref = ? AND l.state = 'active'
        """,
        (item_id,),
    ).fetchall()
    return any(str(r[0]) not in _TERMINAL_STATUSES for r in rows)


def _has_approved_mockup(conn: Any, item_id: str) -> bool:
    rows = conn.execute(
        """
        SELECT metadata_json FROM board_links
        WHERE from_id = ? AND kind IN ('documented_by', 'approved_mockup') AND state = 'active'
        """,
        (item_id,),
    ).fetchall()
    for (meta_raw,) in rows:
        try:
            meta = json.loads(meta_raw) if meta_raw else {}
        except ValueError:
            meta = {}
        if meta.get("docType") == "mockup" and meta.get("approved") is True:
            return True
    return False


def _maybe_auto_assign_on_pass(
    conn: Any,
    *,
    pass_event_id: str,
    item_id: str,
    round_ref: str,
    builder_id: str,
    project_id: str | None,
    policy: dict[str, Any] | None,
) -> dict[str, Any] | None:
    """PASS releases the builder for the oldest eligible unassigned item needing their role.
    Runs atomically inside the caller's BEGIN IMMEDIATE transaction and records the decision
    once per (item_id, round_ref), including a no-match result. Done alone never calls this."""
    if not builder_id or not round_ref:
        return None
    # Exactly once per (item_id, round_ref): replay must never assign a second item.
    existing = conn.execute(
        "SELECT assigned_item_id FROM board_pass_assignments WHERE item_id = ? AND round_ref = ?",
        (item_id, round_ref),
    ).fetchone()
    if existing is not None:
        return None

    # Confirm this round is the current active round on the item.
    active = board_store.project_active_review_conn(conn, item_id)
    if active is None or active["roundRef"] != round_ref or active["verdict"] != "PASS":
        return None

    builder_roles = set(_member_roles(policy, builder_id))
    now = time.time()
    if not builder_roles:
        # No known role -> record no-match once and do not guess.
        conn.execute(
            """
            INSERT INTO board_pass_assignments
            (item_id, round_ref, pass_event_id, builder_id, assigned_item_id, assignment_event_id, created_at)
            VALUES (?, ?, ?, ?, NULL, NULL, ?)
            """,
            (item_id, round_ref, pass_event_id, builder_id, now),
        )
        return None

    # Scope matches the passed item's project_id (or standalone NULL scope).
    if project_id is not None:
        candidates = conn.execute(
            """
            SELECT id, title, status, required_role, turn_over_when_json, metadata_json, created_at
            FROM board_items
            WHERE type = 'ticket' AND project_id = ? AND owner = '' AND id <> ?
              AND status NOT IN ('done', 'dropped', 'cancelled', 'blocked', 'waiting', 'in_review')
            ORDER BY created_at ASC, id ASC
            """,
            (project_id, item_id),
        ).fetchall()
    else:
        candidates = conn.execute(
            """
            SELECT id, title, status, required_role, turn_over_when_json, metadata_json, created_at
            FROM board_items
            WHERE type = 'ticket' AND project_id IS NULL AND owner = '' AND id <> ?
              AND status NOT IN ('done', 'dropped', 'cancelled', 'blocked', 'waiting', 'in_review')
            ORDER BY created_at ASC, id ASC
            """,
            (item_id,),
        ).fetchall()

    require_mockup = bool(policy and policy.get("requireApprovedMockupForUi"))
    chosen_id: str | None = None
    for cand_id, _title, _status, req_role, tow_json, meta_json, _cat in candidates:
        role_slug = str(req_role or "").strip().lower()
        if not role_slug or role_slug not in builder_roles:
            continue
        if _has_active_blocker(conn, str(cand_id)):
            continue
        tow = json.loads(tow_json) if tow_json else []
        if not tow:
            continue
        if require_mockup:
            meta = json.loads(meta_json) if meta_json else {}
            if meta.get("uiSurface") and not _has_approved_mockup(conn, str(cand_id)):
                continue
        # Atomic claim under BEGIN IMMEDIATE: recheck owner = '' in UPDATE.
        cur = conn.execute(
            "UPDATE board_items SET owner = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND owner = ''",
            (builder_id, now, str(cand_id)),
        )
        if cur.rowcount == 1:
            chosen_id = str(cand_id)
            break

    if chosen_id is None:
        conn.execute(
            """
            INSERT INTO board_pass_assignments
            (item_id, round_ref, pass_event_id, builder_id, assigned_item_id, assignment_event_id, created_at)
            VALUES (?, ?, ?, ?, NULL, NULL, ?)
            """,
            (item_id, round_ref, pass_event_id, builder_id, now),
        )
        return None

    chosen = board_store._row_to_item(conn, board_store._select_item_row(conn, chosen_id))
    assign_event = board_store._stage_board_event(
        conn,
        event_type="item.assigned",
        item_id=chosen_id,
        actor="lens.action-board",
        cause=pass_event_id,
        payload={
            "itemId": chosen_id,
            "itemRef": chosen["ref"] or chosen_id,
            "itemType": chosen["type"],
            "title": chosen["title"],
            "projectId": chosen["projectId"],
            "actor": "lens.action-board",
            "before": {"owner": "", "status": chosen["status"], "priority": chosen["priority"]},
            "after": {
                "owner": builder_id,
                "status": chosen["status"],
                "priority": chosen["priority"],
                "turnOverWhen": chosen["turnOverWhen"],
            },
            "mentions": [],
        },
    )
    conn.execute(
        """
        INSERT INTO board_pass_assignments
        (item_id, round_ref, pass_event_id, builder_id, assigned_item_id, assignment_event_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (item_id, round_ref, pass_event_id, builder_id, chosen_id, assign_event["id"], now),
    )
    return assign_event


def process_event(event: dict[str, Any], *, now_ms: int | None = None) -> None:
    """Required-subscriber handler for one event on lens.action-board/items.
    Records notification intents in board_hook_intents (and runs PASS auto-assignment)
    atomically before returning."""
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    ev_id = str(event.get("id") or "")
    ev_type = str(event.get("type") or "")
    payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
    item_id = str(payload.get("itemId") or event.get("key") or "")
    if not ev_id or not item_id:
        return

    actor = str(payload.get("actor") or "")
    actor_id = str(payload.get("actorId") or "")
    project_id = payload.get("projectId")
    before = payload.get("before") if isinstance(payload.get("before"), dict) else {}
    after = payload.get("after") if isinstance(payload.get("after"), dict) else {}
    item_label = _format_item_ref(payload)
    follow_up_event: dict[str, Any] | None = None

    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        # Follow explicit project_id link ONLY; unlinked items get policy=None.
        policy = role_policies.read_policy_conn(conn, project_id)
        pm_id = policy.get("pm") if policy else None

        # 1. Assigned / Reassigned (D3 + Inbox Rule 1: skips inbox ONLY when agent has no active tickets!)
        before_owner = str(before.get("owner") or "").strip()
        after_owner = str(after.get("owner") or "").strip()
        if ev_type in ("item.assigned", "item.reassigned", "item.created") and after_owner and after_owner != before_owner:
            from lens.domains.board.inbox import _active_ticket_count_conn

            other_tickets = _active_ticket_count_conn(conn, after_owner, exclude_item_id=item_id)
            skip_inbox = other_tickets == 0
            tow_items = after.get("turnOverWhen") if isinstance(after.get("turnOverWhen"), list) else []
            tow_text = "; ".join(
                str(t.get("text") if isinstance(t, dict) else t).strip()
                for t in tow_items
                if (t.get("text") if isinstance(t, dict) else t)
            )
            body = f"Assigned: {item_label}"
            if tow_text:
                body += f" — Turn over when: {tow_text}"
            if not board_store.is_person(after_owner):
                assign_ctx = {
                    "projectId": project_id,
                    "itemId": item_id,
                    "itemRef": str(payload.get("itemRef") or ""),
                    "title": str(payload.get("title") or ""),
                    "assigneeId": after_owner,
                }
                for addition in _enrich_assignment_message(assign_ctx):
                    body = f"{body}\n{addition}"
            _enqueue_signal(
                conn,
                event_id=ev_id,
                item_id=item_id,
                actor=actor,
                recipient_id=after_owner,
                rule="assigned",
                priority="normal",
                body=body,
                policy=policy,
                now_ms=ts_ms,
                immediate=skip_inbox,
                extra={"skipInbox": skip_inbox, "topic": f"Assigned: {item_label}"},
            )
            if before_owner:
                _enqueue_signal(
                    conn,
                    event_id=ev_id,
                    item_id=item_id,
                    actor=actor,
                    recipient_id=before_owner,
                    rule="reassigned",
                    priority="normal",
                    body=f"Reassigned to {after_owner}: {item_label}",
                    policy=policy,
                    now_ms=ts_ms,
                    extra={"topic": f"Reassigned: {item_label}"},
                )

        # Reset blocked/waiting reminder clock when status or owner genuinely changes.
        if ev_type in ("item.status_changed", "item.owner_changed", "item.assigned", "item.reassigned") and item_id:
            conn.execute(
                "DELETE FROM board_reminder_state WHERE item_id = ? AND situation = 'waiting_or_blocked'",
                (item_id,),
            )

        # 2. Enters review (status -> in_review OR review.started)
        before_status = str(before.get("status") or "")
        after_status = str(after.get("status") or "")
        review_state_changed = ev_type in ("review.started", "review.verdict") or (
            ev_type == "item.status_changed" and (after_status == "in_review" or before_status == "in_review")
        )
        if ev_type == "review.started" or (ev_type == "item.status_changed" and after_status == "in_review" and before_status != "in_review"):
            active_rev = board_store.project_active_review_conn(conn, item_id)
            reviewer_id = payload.get("reviewerId")
            if not reviewer_id and active_rev and active_rev.get("state") == "active" and not active_rev.get("verdict"):
                reviewer_id = active_rev.get("reviewerId")
            builder_id = str(payload.get("builderId") or after_owner or before_owner or "")
            if reviewer_id and builder_id and not board_store.is_person(str(reviewer_id)) and board_store.same_actor_conn(conn, project_id, str(reviewer_id), builder_id):
                reviewer_id = None
            builder_label = _resolve_agent_label_conn(conn, project_id, builder_id) if builder_id else ""
            raw_pin = payload.get("pin") or (active_rev.get("pin") if active_rev else "") or ""
            pin = _short_sha(raw_pin)
            review_body = f"Ready for review: {item_label}"
            if builder_label:
                review_body += f" (builder: {builder_label})"
            if pin:
                review_body += f" [pin: {pin}]"
            # The person sees it on the board and is sent no message meant for agents.
            if not board_store.is_person(reviewer_id):
                if reviewer_id:
                    enrich_ctx = {
                        "projectId": project_id,
                        "itemId": item_id,
                        "itemRef": str(payload.get("itemRef") or ""),
                        "title": str(payload.get("title") or ""),
                        "reviewerId": str(reviewer_id),
                        "builderId": builder_id,
                        "pin": str(raw_pin or ""),
                    }
                    for addition in _enrich_review_message(enrich_ctx):
                        review_body = f"{review_body}\n{addition}"
                _enqueue_signal(
                    conn,
                    event_id=ev_id,
                    item_id=item_id,
                    actor=actor,
                    actor_id=actor_id,
                    recipient_id=str(reviewer_id) if reviewer_id else None,
                    rule="enters_review",
                    priority="normal",
                    body=review_body,
                    policy=policy,
                    now_ms=ts_ms,
                    missing_label="reviewer",
                    extra={"topic": f"Ready for review: {item_label}"},
                )

        # 3. Review verdicts:
        #    HOLD -> Urgent to the change builder and the ticket owner (if different), with reasons and change link.
        #    PASS -> Normal to the builder and the project's merger (falling back to PM), plus auto-assign.
        #    WITHDRAWN -> Cancel still-coalescing verdict notices for that round.
        if ev_type == "review.verdict":
            verdict = str(payload.get("verdict") or "").upper()
            change_builder_id = str(payload.get("changeBuilderId") or "").strip()
            owner_id = str(payload.get("ownerId") or payload.get("builderId") or "").strip()
            builder_id = change_builder_id or owner_id
            change_link = str(payload.get("changeLink") or "").strip()
            round_ref = str(payload.get("roundRef") or "")
            if verdict == "HOLD":
                repro = str(payload.get("repro") or "").strip()
                raw_body = str(payload.get("body") or "").strip()
                hold_reasons = [
                    str(tag).strip()
                    for tag in (payload.get("holdReasons") or [])
                    if str(tag or "").strip()
                ]
                reason_text = raw_body
                if hold_reasons:
                    extra_tags = [tag for tag in hold_reasons if tag not in reason_text]
                    if extra_tags:
                        joined = ", ".join(extra_tags)
                        reason_text = f"{reason_text} ({joined})" if reason_text else joined
                hold_body = f"HOLD on {item_label}: {reason_text or 'Review held.'}"
                if repro:
                    hold_body += f" Repro: {repro}"
                if change_link:
                    hold_body += f"\nChange: {change_link}"
                hold_extra: dict[str, Any] = {
                    "topic": f"Review held: {item_label}",
                    "roundRef": round_ref,
                }
                if repro:
                    hold_extra["repro"] = repro
                if change_link:
                    hold_extra["changeLink"] = change_link
                # HOLD goes only to the one who acts next: change builder, falling back to ticket owner.
                hold_target = change_builder_id or owner_id
                recipients = _dedupe_agent_recipients(conn, project_id, [hold_target])
                if not recipients:
                    _enqueue_signal(
                        conn,
                        event_id=ev_id,
                        item_id=item_id,
                        actor=actor,
                        recipient_id=None,
                        rule="hold",
                        priority="urgent",
                        body=hold_body,
                        policy=policy,
                        now_ms=ts_ms,
                        missing_label="builder",
                        extra=hold_extra,
                    )
                else:
                    for recipient in recipients:
                        _enqueue_signal(
                            conn,
                            event_id=ev_id,
                            item_id=item_id,
                            actor=actor,
                            actor_id=actor_id,
                            recipient_id=recipient,
                            rule="hold",
                            priority="urgent",
                            body=hold_body,
                            policy=policy,
                            now_ms=ts_ms,
                            extra=hold_extra,
                        )
            elif verdict == "PASS":
                receipt = _short_sha(payload.get("receipt") or "")
                actor_label = _resolve_agent_label_conn(conn, project_id, actor) if actor else ""
                pass_body = f"PASS on {item_label} by {actor_label or 'reviewer'}"
                if receipt:
                    pass_body += f" (receipt: {receipt})"
                if change_link:
                    pass_body += f"\nChange: {change_link}"
                pass_extra: dict[str, Any] = {
                    "topic": f"Review passed: {item_label}",
                    "roundRef": round_ref,
                }
                full_receipt = str(payload.get("receipt") or "").strip()
                if full_receipt:
                    pass_extra["receipt"] = full_receipt
                if change_link:
                    pass_extra["changeLink"] = change_link
                merger_id = role_policies.resolve_merger_id(policy)
                # PASS goes only to the one who acts next (merger, or PM fallback when no merger is configured).
                recipients = _dedupe_agent_recipients(conn, project_id, [merger_id])
                if not merger_id:
                    _enqueue_signal(
                        conn,
                        event_id=ev_id,
                        item_id=item_id,
                        actor=actor,
                        recipient_id=None,
                        rule="pass",
                        priority="normal",
                        body=pass_body,
                        policy=policy,
                        now_ms=ts_ms,
                        missing_label="pm",
                        extra=pass_extra,
                    )
                for recipient in recipients:
                    _enqueue_signal(
                        conn,
                        event_id=ev_id,
                        item_id=item_id,
                        actor=actor,
                        actor_id=actor_id,
                        recipient_id=recipient,
                        rule="pass",
                        priority="normal",
                        body=pass_body,
                        policy=policy,
                        now_ms=ts_ms,
                        extra=pass_extra,
                    )
                follow_up_event = _maybe_auto_assign_on_pass(
                    conn,
                    pass_event_id=ev_id,
                    item_id=item_id,
                    round_ref=round_ref,
                    builder_id=builder_id,
                    project_id=project_id,
                    policy=policy,
                )
            elif verdict == "WITHDRAWN" and round_ref:
                conn.execute(
                    """
                    DELETE FROM board_hook_intents
                    WHERE item_id = ? AND rule IN ('hold', 'pass') AND state = 'coalescing'
                      AND json_extract(payload_json, '$.roundRef') = ?
                    """,
                    (item_id, round_ref),
                )

        # 4. Done -> PM ONLY (never notifies builder; never auto-assigns work!)
        if ev_type == "item.status_changed" and after_status == "done" and before_status != "done":
            actor_label = _resolve_agent_label_conn(conn, project_id, actor) if actor else ""
            _enqueue_signal(
                conn,
                event_id=ev_id,
                item_id=item_id,
                actor=actor,
                recipient_id=pm_id,
                rule="done",
                priority="normal",
                body=f"Done: {item_label} (by {actor_label or 'user'})",
                policy=policy,
                now_ms=ts_ms,
                missing_label="pm",
                extra={"topic": f"Done: {item_label}"},
            )

        # The person closed or reopened a ticket -> its owner, as a quiet notice that never
        # starts a turn (``inbox.QUIET_RULES``). The words are the board's, never the person's.
        if ev_type == "item.status_changed" and actor.strip().lower() in _PERSON_ACTORS and before_status != after_status:
            was_closed = before_status == "done" or before_status in _DROPPED_STATUSES
            is_closed = after_status == "done" or after_status in _DROPPED_STATUSES
            change = ""
            if is_closed:
                change = "closed as Done" if after_status == "done" else "abandoned"
            elif was_closed:
                change = "reopened"
            owner_id = after_owner or before_owner
            told_as_pm = after_status == "done" and owner_id == pm_id
            if change and owner_id and not told_as_pm:
                notice = f"{item_label} was {change} by the user. No answer needed."
                _enqueue_signal(
                    conn,
                    event_id=ev_id,
                    item_id=item_id,
                    actor=actor,
                    recipient_id=owner_id,
                    rule="closed_by_person" if is_closed else "reopened_by_person",
                    priority="normal",
                    body=notice,
                    policy=policy,
                    now_ms=ts_ms,
                    extra={"topic": notice},
                )

        # 5. Raised to urgent -> Assignee (Urgent, distinct from Assigned)
        before_prio = str(before.get("priority") or "").lower()
        after_prio = str(after.get("priority") or "").lower()
        if ev_type in ("item.priority_changed", "item.updated") and after_prio == "urgent" and before_prio != "urgent":
            assignee = after_owner or before_owner
            if assignee:
                _enqueue_signal(
                    conn,
                    event_id=ev_id,
                    item_id=item_id,
                    actor=actor,
                    recipient_id=assignee,
                    rule="raised_urgent",
                    priority="urgent",
                    body=f"Raised to URGENT: {item_label}",
                    policy=policy,
                    now_ms=ts_ms,
                    extra={"topic": f"Urgent: {item_label}"},
                )

        # 6. Explicit @mentions -> mentioned agent (Normal; independent of PASS exclusion).
        # On review verdicts (PASS or HOLD), notify only the single next-action recipient — never fan out extra @mentions.
        # On discussion notes, route to at most one recipient (the first explicit non-self @mention).
        # Untrusted external imports (e.g. Jira) are data, never agent triggers.
        ev_cause = str(event.get("cause") or "").strip().lower()
        is_verdict = ev_type == "review.verdict"
        is_discussion = ev_type in ("item.note", "item.commented")
        mentioned_recipients: set[str] = set()
        if not is_verdict and actor != "jira-sync" and ev_cause != "jira.poll":
            mentions = payload.get("mentions") if isinstance(payload.get("mentions"), list) else []
            author_keys = {k for k in (actor_id.strip(), actor.strip()) if k}
            for mentioned in mentions:
                handle = str(mentioned).strip()
                if not handle or handle in mentioned_recipients:
                    continue
                if is_discussion and handle in author_keys:
                    continue
                mentioned_recipients.add(handle)
                mention_text = str(payload.get("body") or payload.get("title") or "").strip()
                _enqueue_signal(
                    conn,
                    event_id=ev_id,
                    item_id=item_id,
                    actor=actor,
                    recipient_id=handle,
                    rule="mention",
                    priority="normal",
                    body=f"Mentioned on {item_label}: {mention_text}",
                    policy=policy,
                    now_ms=ts_ms,
                    extra={"topic": f"Mentioned on {item_label}"},
                )
                if is_discussion:
                    break

        # 7. Ticket discussion entries (item.note / item.commented):
        # Notify ONLY the single counterparty who has to answer or act (never broadcast,
        # never self-notify, and never duplicate an explicit @mention).
        if (
            ev_type in ("item.note", "item.commented")
            and actor != "jira-sync"
            and ev_cause != "jira.poll"
            and not bool(payload.get("auto"))
        ):
            owner_id = str(after.get("owner") or before.get("owner") or "").strip()
            active_rev = board_store.project_active_review_conn(conn, item_id)
            reviewer_id = (
                str(active_rev.get("reviewerId") or "").strip()
                if active_rev and active_rev.get("state") == "active"
                else ""
            )
            author_keys = {k for k in (actor_id.strip(), actor.strip()) if k}
            author_is_owner = bool(owner_id) and owner_id in author_keys
            if author_is_owner:
                target = reviewer_id if reviewer_id and reviewer_id not in author_keys else ""
            else:
                target = owner_id if owner_id and owner_id not in author_keys else ""
            if target and not mentioned_recipients:
                reply_text = str(payload.get("body") or payload.get("title") or "").strip()
                alias_row = conn.execute(
                    "SELECT alias FROM board_aliases WHERE item_id = ? AND is_primary = 1 LIMIT 1",
                    (item_id,),
                ).fetchone()
                ticket_ref = str(alias_row[0]) if alias_row and alias_row[0] else item_id
                discussion_body = (
                    f"Reply on {item_label}: {reply_text}\n"
                    f'Answer on the ticket: lens-cmd proj tickets note {ticket_ref} "..."'
                )
                _enqueue_signal(
                    conn,
                    event_id=ev_id,
                    item_id=item_id,
                    actor=actor,
                    actor_id=actor_id,
                    recipient_id=target,
                    rule="discussion_reply",
                    priority="normal",
                    body=discussion_body,
                    policy=policy,
                    now_ms=ts_ms,
                    extra={"topic": f"Discussion on {item_label}"},
                )

        conn.commit()
    except Exception:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()

    if follow_up_event is not None:
        board_lane.committed()
        # Process the separate caused item.assigned event immediately so builder receives D3 notice.
        process_event(follow_up_event, now_ms=ts_ms)

    if review_state_changed:
        observer_ctx: dict[str, Any] = {
            "projectId": project_id,
            "itemId": item_id,
            "eventType": ev_type,
        }
        if ev_type == "review.verdict":
            observer_ctx["verdict"] = str(payload.get("verdict") or "").strip().upper()
            observer_ctx["actor"] = actor
            observer_ctx["roundRef"] = str(payload.get("roundRef") or "").strip()
            observer_ctx["changeKey"] = str(payload.get("changeKey") or "").strip() or None
        _notify_review_state_observers(observer_ctx)


def flush_due_intents(
    *,
    sender: SenderFn,
    now_ms: int | None = None,
    route_non_urgent_to_inbox: bool = True,
) -> list[dict[str, Any]]:
    """Coalesce due intents per (recipient_id, item_id) and deliver:
    - Urgent intents and no-ticket assignments (``skipInbox=True``) deliver immediately via ``sender``.
    - Non-urgent intents go into the recipient's pseudo-mailbox inbox (``board_inbox_messages``)
      with a topic when ``route_non_urgent_to_inbox=True`` (Operator's settled D5 + Inbox rules).
    Retains every actionable change, strongest priority (urgent > normal), and any HOLD repro."""
    from lens.domains.board.delivery import BoardDeliveryRefusedError, BoardDeliveryUncertainError
    from lens.domains.board.inbox import enqueue_inbox_message_conn

    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    delivered: list[dict[str, Any]] = []
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        rows = conn.execute(
            """
            SELECT delivery_key, event_id, item_id, recipient_id, rule, priority, payload_json, state
            FROM board_hook_intents
            WHERE state IN ('pending', 'coalescing', 'failed', 'uncertain') AND send_after_ms <= ?
            ORDER BY created_at_ms ASC, delivery_key ASC
            """,
            (ts_ms,),
        ).fetchall()
    finally:
        conn.close()

    if not rows:
        return delivered

    # Uncertain attempts keep their exact pinned (recipientId, body, priority, idempotencyKey)
    # across restarts and MUST NEVER be regrouped with newly arriving intents for the same item.
    uncertain_buckets: dict[str, list[tuple[Any, ...]]] = {}
    groups: list[tuple[bool, list[tuple[Any, ...]]]] = []
    coalesce_buckets: dict[tuple[str, str], list[tuple[Any, ...]]] = {}
    for row in rows:
        _dkey, _ev, item_id, recipient_id, rule, _prio, pjson, state = row
        p = json.loads(pjson) if pjson else {}
        if state == "uncertain":
            pinned = p.get("_uncertainAttempt") if isinstance(p, dict) else None
            pin_key = (
                str(pinned.get("idempotencyKey") or "")
                if isinstance(pinned, dict)
                else ""
            ) or f"lens-board-hook:{_dkey}"
            uncertain_buckets.setdefault(pin_key, []).append(row)
        elif rule == "assigned" and p.get("skipInbox") is True:
            groups.append((False, [row]))
        else:
            bucket = coalesce_buckets.setdefault((str(recipient_id), str(item_id)), [])
            bucket.append(row)
    for bucket in uncertain_buckets.values():
        groups.append((True, bucket))
    for bucket in coalesce_buckets.values():
        groups.append((False, bucket))

    def _update_group_payload_attempt(
        target_keys: list[str],
        *,
        new_state: str,
        attempt: dict[str, Any] | None,
        message_id: str | None = None,
        last_error: str | None = None,
        increment_attempts: bool = False,
    ) -> None:
        uconn = _connect_ui_cache_db()
        try:
            uconn.execute("BEGIN IMMEDIATE")
            for k in target_keys:
                existing_row = uconn.execute(
                    "SELECT payload_json FROM board_hook_intents WHERE delivery_key = ?",
                    (k,),
                ).fetchone()
                try:
                    existing_payload = json.loads(existing_row[0]) if existing_row and existing_row[0] else {}
                except Exception:  # noqa: BLE001
                    existing_payload = {}
                if not isinstance(existing_payload, dict):
                    existing_payload = {}
                if attempt is None:
                    existing_payload.pop("_uncertainAttempt", None)
                else:
                    existing_payload["_uncertainAttempt"] = attempt
                new_pjson = json.dumps(existing_payload, ensure_ascii=False)
                if increment_attempts:
                    uconn.execute(
                        """
                        UPDATE board_hook_intents
                        SET state = ?, attempts = attempts + 1, message_id = COALESCE(?, message_id),
                            last_error = ?, payload_json = ?, updated_at_ms = ?
                        WHERE delivery_key = ?
                        """,
                        (new_state, message_id, last_error, new_pjson, ts_ms, k),
                    )
                else:
                    uconn.execute(
                        """
                        UPDATE board_hook_intents
                        SET state = ?, payload_json = ?, updated_at_ms = ?
                        WHERE delivery_key = ?
                        """,
                        (new_state, new_pjson, ts_ms, k),
                    )
            uconn.commit()
        finally:
            uconn.close()

    for is_uncertain_group, group in groups:
        if not is_uncertain_group:
            group = sorted(group, key=lambda row: row[4] != "enters_review")
        recipient_id = str(group[0][3])
        item_id = str(group[0][2])
        keys = [str(r[0]) for r in group]
        rules = [str(r[4]) for r in group]
        priorities = [str(r[5]) for r in group]
        strongest_priority = "urgent" if "urgent" in priorities else "normal"
        payloads = [json.loads(r[6]) if r[6] else {} for r in group]
        pinned_attempt = (
            payloads[0].get("_uncertainAttempt")
            if is_uncertain_group and isinstance(payloads[0], dict) and isinstance(payloads[0].get("_uncertainAttempt"), dict)
            else None
        )

        skip_inbox = (
            is_uncertain_group
            or strongest_priority == "urgent"
            or (len(group) == 1 and rules[0] == "assigned" and payloads[0].get("skipInbox") is True)
            or not route_non_urgent_to_inbox
        )
        parts: list[str] = []
        topic = ""
        for p in payloads:
            text = str(p.get("body") or "").strip()
            if text and text not in parts:
                parts.append(text)
            if not topic and isinstance(p.get("topic"), str) and p["topic"].strip():
                topic = p["topic"].strip()
        if not topic:
            # Resolve human T-### + title fallback for legacy intents without an explicit topic.
            item_lbl = ""
            lookup_conn = _connect_ui_cache_db()
            try:
                ensure_board_schema(lookup_conn)
                item_lbl = _resolve_item_label_conn(lookup_conn, item_id)
            finally:
                lookup_conn.close()
            rule_lbl = _human_rule_label(rules[0])
            topic = f"{rule_lbl}: {item_lbl}" if item_lbl else rule_lbl
        rendered_body = "\n".join(parts)
        if strongest_priority == "urgent" and not rendered_body.startswith("[URGENT]"):
            rendered_body = f"[URGENT] {rendered_body}"
        idem_key = f"lens-board-hook:{keys[0]}" if len(keys) == 1 else (
            "lens-board-hook:" + hashlib.sha256("|".join(sorted(keys)).encode("utf-8")).hexdigest()[:32]
        )

        if pinned_attempt is not None:
            send_recipient = str(pinned_attempt.get("recipientId") or recipient_id)
            send_body = str(pinned_attempt.get("body") or rendered_body)
            send_priority = str(pinned_attempt.get("priority") or strongest_priority)
            send_idem_key = str(pinned_attempt.get("idempotencyKey") or idem_key)
        else:
            send_recipient = recipient_id
            send_body = rendered_body
            send_priority = strongest_priority
            send_idem_key = idem_key

        if not skip_inbox:
            conn = _connect_ui_cache_db()
            try:
                conn.execute("BEGIN IMMEDIATE")
                inbox_msg = enqueue_inbox_message_conn(
                    conn,
                    recipient_id=recipient_id,
                    sender_id="lens.action-board",
                    priority="normal",
                    topic=topic,
                    body=rendered_body,
                    item_id=item_id,
                    rule=",".join(dict.fromkeys(rules)),
                    delivery_key=idem_key,
                    now_ms=ts_ms,
                )
                for k in keys:
                    conn.execute(
                        """
                        UPDATE board_hook_intents
                        SET state = 'sent', attempts = attempts + 1, message_id = ?, last_error = NULL, updated_at_ms = ?
                        WHERE delivery_key = ?
                        """,
                        (inbox_msg["id"], ts_ms, k),
                    )
                board_store._stage_board_event(
                    conn,
                    event_type="inbox.queued",
                    item_id=item_id,
                    actor="lens.action-board",
                    payload={
                        "itemId": item_id,
                        "recipientId": recipient_id,
                        "messageId": inbox_msg["id"],
                        "rule": ",".join(dict.fromkeys(rules)),
                        "topic": topic,
                        "queuedInInbox": True,
                    },
                )
                conn.commit()
            finally:
                conn.close()
            board_store.board_lane.committed()
            delivered.append(
                {
                    "recipientId": recipient_id,
                    "itemId": item_id,
                    "priority": "normal",
                    "channel": "inbox",
                    "topic": topic,
                    "messageId": inbox_msg["id"],
                    "queuedInInbox": True,
                    "keys": keys,
                }
            )
            continue

        # Reconcile uncertain deliveries authoritatively BEFORE retrying.
        # - "delivered": settle as sent without re-calling sender.
        # - "not_sent": authoritatively absent on daemon -> safe to deliver once with exact pinned attempt.
        # - "inconclusive" (or missing/failing reconcile): retain state='uncertain' and NEVER resend.
        if is_uncertain_group:
            reconcile_fn = getattr(sender, "reconcile", None)
            if not callable(reconcile_fn):
                continue
            try:
                reconcile_res = reconcile_fn(send_recipient, send_idem_key)
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "[board.hooks.reconcile_inconclusive] recipient=%s item=%s key=%s error=%s",
                    send_recipient,
                    item_id,
                    send_idem_key,
                    exc,
                )
                continue
            if isinstance(reconcile_res, str) and reconcile_res.strip():
                reconcile_outcome: dict[str, Any] = {
                    "status": "delivered",
                    "messageId": reconcile_res.strip(),
                }
            elif isinstance(reconcile_res, dict):
                reconcile_outcome = reconcile_res
            else:
                continue
            rec_status = str(reconcile_outcome.get("status") or "")
            if rec_status == "delivered":
                reconciled_id = str(reconcile_outcome.get("messageId") or "").strip()
                if reconciled_id:
                    _update_group_payload_attempt(
                        keys,
                        new_state="sent",
                        attempt=None,
                        message_id=reconciled_id,
                        last_error=None,
                        increment_attempts=True,
                    )
                    delivered.append(
                        {
                            "recipientId": send_recipient,
                            "itemId": item_id,
                            "priority": send_priority,
                            "channel": "immediate",
                            "messageId": reconciled_id,
                            "reconciled": True,
                            "keys": keys,
                        }
                    )
                continue
            if rec_status != "not_sent":
                # Inconclusive/unavailable receipt check: keep pinned uncertain state, never resend.
                continue
        else:
            # Resolve mutable recipient names to a durable agentId BEFORE writing the durable pin
            # so a crash + name reuse can never retarget a pinned retry to a different agent.
            resolve_fn = getattr(sender, "resolve_recipient", None)
            if not send_recipient.startswith("a_") and callable(resolve_fn):
                try:
                    resolved_id = resolve_fn(send_recipient)
                except Exception as exc:  # noqa: BLE001
                    resolved_id = None
                    resolve_err = f"cannot resolve durable agentId for {send_recipient!r}: {exc}"
                else:
                    resolve_err = f"cannot resolve durable agentId for {send_recipient!r}"
                if not isinstance(resolved_id, str) or not resolved_id.strip():
                    _update_group_payload_attempt(
                        keys,
                        new_state="failed",
                        attempt=None,
                        last_error=resolve_err,
                        increment_attempts=True,
                    )
                    continue
                send_recipient = resolved_id.strip()

        pinned_record = {
            "recipientId": send_recipient,
            "body": send_body,
            "priority": send_priority,
            "idempotencyKey": send_idem_key,
        }
        # Write-ahead pin before sending so a crash/restart mid-dispatch preserves exact recipient/body/key.
        _update_group_payload_attempt(
            keys,
            new_state="uncertain",
            attempt=pinned_record,
        )

        try:
            msg_id = sender(
                send_recipient,
                send_body,
                priority=send_priority,
                idempotency_key=send_idem_key,
            )
        except Exception as exc:  # noqa: BLE001
            # Fail closed: every post-dispatch exception except an explicit BoardDeliveryRefusedError
            # on a fresh attempt MUST retain state='uncertain' and the exact durable pin.
            keep_uncertain = is_uncertain_group or not isinstance(exc, BoardDeliveryRefusedError)
            if isinstance(exc, BoardDeliveryUncertainError) and exc.agent_id:
                pinned_record = {**pinned_record, "recipientId": exc.agent_id}
            logger.error(
                "[board.hooks.delivery_failed] recipient=%s item=%s keys=%d uncertain=%s error=%s",
                send_recipient,
                item_id,
                len(keys),
                keep_uncertain,
                exc,
            )
            from lens.trace_context import emit_lens_nexus_event

            emit_lens_nexus_event(
                event="board.hooks.delivery_failed",
                level="error",
                component="lens.board.hooks",
                outcome="fail",
                agent=str(send_recipient),
                summary=f"board hook delivery failed for {item_id}: {exc}",
                data={"item_id": item_id, "keys": len(keys), "uncertain": keep_uncertain},
            )
            _update_group_payload_attempt(
                keys,
                new_state="uncertain" if keep_uncertain else "failed",
                attempt=pinned_record if keep_uncertain else None,
                last_error=str(exc),
                increment_attempts=True,
            )
            if not keep_uncertain and "enters_review" in rules and item_id:
                problem_conn = _connect_ui_cache_db()
                try:
                    problem_conn.execute("BEGIN IMMEDIATE")
                    record_reviewer_problem_conn(
                        problem_conn, item_id=item_id, reviewer_id=send_recipient,
                        problem="unreachable", dedupe_key=f"review-unreachable:{send_idem_key}", now_ms=ts_ms,
                    )
                    problem_conn.commit()
                finally:
                    problem_conn.close()
            continue

        try:
            _update_group_payload_attempt(
                keys,
                new_state="sent",
                attempt=None,
                message_id=str(msg_id or ""),
                last_error=None,
                increment_attempts=True,
            )
        except Exception as persist_exc:  # noqa: BLE001
            # Delivery already completed; NEVER clear the write-ahead uncertain pin or revert to failed.
            logger.error(
                "[board.hooks.sent_persist_failed] recipient=%s item=%s keys=%d msg_id=%s error=%s",
                send_recipient,
                item_id,
                len(keys),
                msg_id,
                persist_exc,
            )
            continue
        delivered.append(
            {
                "recipientId": send_recipient,
                "itemId": item_id,
                "priority": send_priority,
                "channel": "immediate",
                "messageId": msg_id,
                "keys": keys,
            }
        )
    return delivered


def _human_reviewer_label_conn(conn: Any, project_id: str | None, reviewer_id: str | None) -> str:
    clean = str(reviewer_id or "").strip()
    if not clean:
        return "The named reviewer"
    if board_store.is_person(clean):
        return "You"
    label = _resolve_agent_label_conn(conn, project_id or "", clean)
    if label and label != clean:
        return label
    from lens.domains.projects._agent_identity import is_durable_agent_id

    if is_durable_agent_id(clean):
        return "The named reviewer"
    return clean


def record_reviewer_problem_conn(
    conn: Any,
    *,
    item_id: str,
    reviewer_id: str | None,
    problem: str,
    project_id: str | None = None,
    item_ref: str | None = None,
    title: str | None = None,
    detail: str = "",
    dedupe_key: str | None = None,
    now_ms: int | None = None,
) -> None:
    """Record on the ticket and notify the project's PM when a ticket's reviewer
    would be its builder or cannot be reached. Never picks another reviewer silently."""
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    if project_id is None:
        row = conn.execute("SELECT project_id, title FROM board_items WHERE id = ? LIMIT 1", (item_id,)).fetchone()
        if row:
            project_id = str(row[0]).strip() if row[0] else None
            if not title and row[1]:
                title = str(row[1]).strip()
    if not item_ref or not title:
        item_label = _resolve_item_label_conn(conn, item_id)
    else:
        item_label = f"{item_ref} ({title})" if title and title != item_ref else item_ref
    rev_label = _human_reviewer_label_conn(conn, project_id, reviewer_id)
    if problem == "same_as_builder":
        ticket_note = (
            f"No reviewer asked: {rev_label} is the builder on this ticket, "
            "so someone else must be named to review it."
        )
        pm_body = (
            f"Needs a reviewer: {item_label} — {rev_label} is the builder on this ticket, "
            "so nobody was asked automatically."
        )
    else:
        ticket_note = (
            f"No reviewer asked: {rev_label} cannot be reached, "
            "so someone else must be named to review it."
        )
        pm_body = (
            f"Needs a reviewer: {item_label} — {rev_label} cannot be reached, "
            "so nobody was asked automatically."
        )

    event_id = dedupe_key or f"reviewer-problem:{item_id}:{problem}:{ts_ms}"
    try:
        from lens.domains.projects.action_item_updates import insert_update

        insert_update(
            conn,
            item_id=item_id,
            kind="note",
            body=ticket_note,
            author="system",
            source="bus",
            bus_message_id=event_id[:200],
            now_s=float(ts_ms) / 1000.0,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("Could not write reviewer problem update on %s: %s", item_id, exc)

    policy = role_policies.read_policy_conn(conn, project_id)
    pm_id = policy.get("pm") if policy else None
    _enqueue_signal(
        conn,
        event_id=event_id,
        item_id=item_id,
        actor="",
        recipient_id=pm_id,
        rule="reviewer_unavailable",
        priority="normal",
        body=pm_body,
        policy=policy,
        now_ms=ts_ms,
        missing_label="pm",
        extra={
            "topic": f"Needs a reviewer: {item_label}",
            "problem": problem,
            **({"detail": detail[:240]} if detail else {}),
        },
    )


def _is_verified_idle(facts: dict[str, Any] | None) -> bool:
    """Fail-closed verified idle check: requires fresh facts, turnActive=False,
    backgroundTasks=0, liveSubagents=0. Missing/stale/unknown is NEVER idle."""
    if not isinstance(facts, dict):
        return False
    if facts.get("fresh") is not True:
        return False
    if facts.get("turnActive") is not False:
        return False
    if int(facts.get("backgroundTasks") or 0) != 0:
        return False
    if int(facts.get("liveSubagents") or 0) != 0:
        return False
    return True


DEFAULT_BLOCKED_REPEAT_SEC = 86_400  # 24 hours (daily) for unchanged blocked/waiting items


def _to_epoch_ms(value: Any) -> int | None:
    from lens.stores.board_schema import coerce_epoch_seconds

    v = coerce_epoch_seconds(value, default=None)
    if v is None:
        return None
    # Distinguish epoch seconds (~1.7e9) from epoch ms (~1.7e12).
    return int(round(v)) if abs(v) >= 1e12 else int(round(v * 1000.0))


def _latest_owner_note_ms(
    conn: Any,
    item_id: str,
    owner: str,
    *,
    since_ms: int | None = None,
) -> int | None:
    """Return the latest epoch-ms timestamp of an owner note/update on ``item_id``
    (at or after ``since_ms`` when provided). Counts as acknowledgement for blocked items."""
    own_lower = (owner or "").strip().lower()
    if not own_lower:
        return None
    best: int | None = None
    try:
        rows = conn.execute(
            "SELECT created_at FROM action_item_updates WHERE item_id = ? AND LOWER(TRIM(author)) = ?",
            (item_id, own_lower),
        ).fetchall()
        for (raw_ts,) in rows:
            ts_ms = _to_epoch_ms(raw_ts)
            if ts_ms is None:
                continue
            if since_ms is not None and ts_ms < since_ms:
                continue
            if best is None or ts_ms > best:
                best = ts_ms
    except Exception:
        pass
    try:
        ev_rows = conn.execute(
            """
            SELECT origin_json, created_at FROM board_events
            WHERE item_key = ? AND event_type IN ('item.note', 'item.blocked', 'item.commented')
            """,
            (item_id,),
        ).fetchall()
        for origin_json, raw_ts in ev_rows:
            try:
                origin = json.loads(origin_json) if origin_json else {}
            except Exception:
                origin = {}
            actor = str(origin.get("actor") or "").strip().lower() if isinstance(origin, dict) else ""
            if actor != own_lower:
                continue
            ts_ms = _to_epoch_ms(raw_ts)
            if ts_ms is None:
                continue
            if since_ms is not None and ts_ms < since_ms:
                continue
            if best is None or ts_ms > best:
                best = ts_ms
    except Exception:
        pass
    return best


def _check_and_remind(
    conn: Any,
    *,
    item_id: str,
    agent_id: str,
    recipient_id: str,
    situation: str,
    body: str,
    facts: dict[str, Any] | None,
    threshold_ms: int,
    now_ms: int,
    sender: SenderFn,
    repeat_interval_ms: int | None = None,
    ack_at_ms: int | None = None,
    reset_before_ms: int | None = None,
) -> bool:
    row = conn.execute(
        "SELECT idle_since_ms, last_reminded_ms FROM board_reminder_state WHERE item_id = ? AND recipient_id = ? AND situation = ?",
        (item_id, recipient_id, situation),
    ).fetchone()
    if not _is_verified_idle(facts):
        # Reset idle timer on activity, subagent/background task, or loss of evidence.
        conn.execute(
            """
            INSERT INTO board_reminder_state (item_id, recipient_id, situation, idle_since_ms, last_reminded_ms, last_reset_reason, updated_at_ms)
            VALUES (?, ?, ?, NULL, ?, 'active_or_unverified', ?)
            ON CONFLICT(item_id, recipient_id, situation) DO UPDATE SET
                idle_since_ms = NULL,
                last_reset_reason = 'active_or_unverified',
                updated_at_ms = excluded.updated_at_ms
            """,
            (item_id, recipient_id, situation, row[1] if row else None, now_ms),
        )
        return False

    idle_since = row[0] if row and row[0] is not None else now_ms
    last_reminded = row[1] if row else None
    if row is None or row[0] is None:
        conn.execute(
            """
            INSERT INTO board_reminder_state (item_id, recipient_id, situation, idle_since_ms, last_reminded_ms, last_reset_reason, updated_at_ms)
            VALUES (?, ?, ?, ?, ?, NULL, ?)
            ON CONFLICT(item_id, recipient_id, situation) DO UPDATE SET
                idle_since_ms = excluded.idle_since_ms,
                last_reset_reason = NULL,
                updated_at_ms = excluded.updated_at_ms
            """,
            (item_id, recipient_id, situation, idle_since, last_reminded, now_ms),
        )
        return False

    if (now_ms - int(idle_since)) < threshold_ms:
        return False
    effective_repeat_ms = repeat_interval_ms if repeat_interval_ms is not None else threshold_ms
    valid_last_reminded = int(last_reminded or 0)
    if reset_before_ms is not None and valid_last_reminded < reset_before_ms:
        valid_last_reminded = 0
    last_ack_or_remind = max(valid_last_reminded, int(ack_at_ms or 0))
    if last_ack_or_remind > 0 and (now_ms - last_ack_or_remind) < effective_repeat_ms:
        return False

    window_bucket = now_ms // max(effective_repeat_ms, 1)
    idem_key = f"lens-board-reminder:{item_id}:{recipient_id}:{situation}:{window_bucket}"
    if reset_before_ms is not None:
        # Re-entering blocked starts a new reminder even in the same daily window.
        idem_key += f":{reset_before_ms}"
    try:
        sender(recipient_id, body, priority="normal", idempotency_key=idem_key)
    except Exception as exc:  # noqa: BLE001 — isolate per-recipient failure so earlier reminders commit
        logger.warning("board reminder delivery failed for %s (%s): %s", recipient_id, situation, exc)
        return False
    conn.execute(
        """
        UPDATE board_reminder_state
        SET last_reminded_ms = ?, updated_at_ms = ?
        WHERE item_id = ? AND recipient_id = ? AND situation = ?
        """,
        (now_ms, now_ms, item_id, recipient_id, situation),
    )
    return True


def evaluate_reminders(
    *,
    runtime_facts: dict[str, dict[str, Any]],
    sender: SenderFn,
    now_ms: int | None = None,
) -> int:
    """Evaluate all 5 revision 2 reminder situations against fresh runtime facts (D5: 15m default,
    configurable per role). Returns the number of reminders sent."""
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    sent_count = 0
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")

        items = conn.execute(
            """
            SELECT id, title, status, owner, project_id, status_changed_at
            FROM board_items
            WHERE type = 'ticket' AND status NOT IN ('done', 'dropped', 'cancelled')
            """
        ).fetchall()

        primary_aliases = {
            str(r[0]): str(r[1])
            for r in conn.execute(
                "SELECT item_id, alias FROM board_aliases ORDER BY is_primary ASC, alias DESC"
            ).fetchall()
        }
        policies_cache: dict[str | None, dict[str, Any]] = {}
        active_reviews = board_store.batch_project_active_reviews_conn(conn)

        busy_agents: set[str] = set()
        for item_id, title, status, owner, project_id, status_changed_at in items:
            iid = str(item_id)
            st = str(status)
            own = str(owner or "").strip()
            alias = primary_aliases.get(iid) or iid
            label = f"{alias} ({title})"
            if project_id not in policies_cache:
                policies_cache[project_id] = role_policies.read_policy_conn(conn, project_id)
            policy = policies_cache[project_id]
            active_rev = active_reviews.get(iid)

            # Situation 3: Outstanding HOLD -> Builder (resume with linked repro)
            if active_rev and active_rev.get("verdict") == "HOLD" and own:
                busy_agents.add(own)
                roles = _member_roles(policy, own)
                thresh_ms = role_policies.effective_idle_threshold_sec(roles, policy) * 1000
                repro = active_rev.get("repro") or ""
                msg = f"Reminder (outstanding HOLD): {label} — resume with linked repro"
                if repro:
                    msg += f" ({repro})"
                if _check_and_remind(
                    conn, item_id=iid, agent_id=own, recipient_id=own,
                    situation="outstanding_hold", body=msg, facts=runtime_facts.get(own),
                    threshold_ms=thresh_ms, now_ms=ts_ms, sender=sender,
                ):
                    sent_count += 1
                continue

            # Situation 2: In review -> Current linked reviewer
            if st == "in_review" and active_rev and active_rev.get("reviewerId"):
                rev_id = str(active_rev["reviewerId"])
                if own:
                    busy_agents.add(own)
                if board_store.is_person(rev_id):
                    continue
                busy_agents.add(rev_id)
                roles = _member_roles(policy, rev_id)
                thresh_ms = role_policies.effective_idle_threshold_sec(roles, policy) * 1000
                pin = _short_sha(active_rev.get("pin") or "")
                msg = f"Reminder (in review): {label} — review pinned work" + (f" ({pin})" if pin else "")
                if _check_and_remind(
                    conn, item_id=iid, agent_id=rev_id, recipient_id=rev_id,
                    situation="in_review", body=msg, facts=runtime_facts.get(rev_id),
                    threshold_ms=thresh_ms, now_ms=ts_ms, sender=sender,
                ):
                    sent_count += 1
                continue

            # Situation 4: Waiting or blocked -> Responsible person (fires once, then pauses daily
            # until status/owner changes; an owner note acknowledges and extends the daily pause).
            if (st in ("waiting", "blocked") or _has_active_blocker(conn, iid)) and own:
                busy_agents.add(own)
                roles = _member_roles(policy, own)
                thresh_ms = role_policies.effective_idle_threshold_sec(roles, policy) * 1000
                raw_repeat = policy.get("blockedRepeatSec") if isinstance(policy, dict) else None
                blocked_repeat_sec = (
                    int(raw_repeat)
                    if isinstance(raw_repeat, (int, float)) and not isinstance(raw_repeat, bool) and int(raw_repeat) >= 60
                    else DEFAULT_BLOCKED_REPEAT_SEC
                )
                sca_ms = _to_epoch_ms(status_changed_at)
                ack_ms = _latest_owner_note_ms(conn, iid, own, since_ms=sca_ms)
                msg = f"Reminder (blocked/waiting): {label} — check whether the recorded blocker still applies"
                if _check_and_remind(
                    conn, item_id=iid, agent_id=own, recipient_id=own,
                    situation="waiting_or_blocked", body=msg, facts=runtime_facts.get(own),
                    threshold_ms=thresh_ms, now_ms=ts_ms, sender=sender,
                    repeat_interval_ms=blocked_repeat_sec * 1000,
                    ack_at_ms=ack_ms,
                    reset_before_ms=sca_ms,
                ):
                    sent_count += 1
                continue

            # Situation 1: Active build -> Builder
            if st == "in_progress" and own:
                busy_agents.add(own)
                roles = _member_roles(policy, own)
                thresh_ms = role_policies.effective_idle_threshold_sec(roles, policy) * 1000
                msg = f"Reminder (active build): {label} — continue the item or send it to review"
                if _check_and_remind(
                    conn, item_id=iid, agent_id=own, recipient_id=own,
                    situation="active_build", body=msg, facts=runtime_facts.get(own),
                    threshold_ms=thresh_ms, now_ms=ts_ms, sender=sender,
                ):
                    sent_count += 1

        # Situation 5: Verified idle with no current item or review -> PM ONLY (never nudge idle agent!)
        proj_rows = conn.execute("SELECT project_id FROM project_role_policies").fetchall()
        for (pid,) in proj_rows:
            policy = role_policies.read_policy_conn(conn, str(pid))
            if not policy or not policy.get("pm"):
                continue
            pm_id = str(policy["pm"])
            overrides = policy.get("roleOverrides") or {}
            for agent_id, mcfg in (policy.get("members") or {}).items():
                if agent_id in busy_agents or agent_id == pm_id:
                    continue
                roles = mcfg.get("roles") if isinstance(mcfg, dict) else []
                # Check explicit member override or role participation in idle alerts.
                if isinstance(mcfg, dict) and isinstance(mcfg.get("idleAlerts"), bool):
                    participates = mcfg["idleAlerts"]
                else:
                    participates = any(role_policies.role_participates_in_idle_alerts(r, overrides) for r in roles)
                if not participates:
                    continue
                thresh_ms = role_policies.effective_idle_threshold_sec(roles, policy) * 1000
                project_name = _resolve_project_name_conn(conn, str(pid))
                agent_label = _resolve_agent_label_conn(conn, str(pid), str(agent_id))
                msg = f"Idle availability ({project_name}): {agent_label} is verified idle with no current item or review"
                if _check_and_remind(
                    conn,
                    item_id=f"idle:{pid}:{agent_id}",
                    agent_id=agent_id,
                    recipient_id=pm_id,
                    situation="verified_idle_available",
                    body=msg,
                    facts=runtime_facts.get(agent_id),
                    threshold_ms=thresh_ms,
                    now_ms=ts_ms,
                    sender=sender,
                ):
                    sent_count += 1

        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return sent_count


def list_hook_intents(*, item_id: str | None = None, state: str | None = None) -> list[dict[str, Any]]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        clauses: list[str] = []
        params: list[Any] = []
        if item_id:
            clauses.append("item_id = ?")
            params.append(item_id)
        if state:
            clauses.append("state = ?")
            params.append(state)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = conn.execute(
            f"""
            SELECT delivery_key, event_id, item_id, recipient_id, rule, priority,
                   payload_json, state, send_after_ms, attempts, message_id, last_error
            FROM board_hook_intents {where}
            ORDER BY created_at_ms ASC
            """,
            params,
        ).fetchall()
        return [
            {
                "deliveryKey": str(r[0]),
                "eventId": str(r[1]),
                "itemId": str(r[2]),
                "recipientId": str(r[3]),
                "rule": str(r[4]),
                "priority": str(r[5]),
                "payload": json.loads(r[6]) if r[6] else {},
                "state": str(r[7]),
                "sendAfterMs": int(r[8]),
                "attempts": int(r[9]),
                "messageId": r[10],
                "lastError": r[11],
            }
            for r in rows
        ]
    finally:
        conn.close()
