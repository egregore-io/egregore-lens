"""What was done on a ticket and the Changes of a project's Control Center."""
from __future__ import annotations

import logging
import re
import uuid
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from lens.plugin.tools import PluginToolError, ToolInvalidInputError
from lens.runtime.command import dispatch, to_jsonable
from lens.stores.blocking import run_blocking

from lens_activity import commits as repository
from lens_activity import former_notes
from lens_activity.changes_service import ChangesService, parse_change_link
from lens_activity.changes_store import CHANGES_LANE, CHANGES_STORE, ChangesStore, note_to_wire, verdict_to_wire
from lens_activity.entries import LANE, Entries, NotYours, Ticket, as_wire, summary

logger = logging.getLogger(__name__)

PAGE = 80
_REF = re.compile(r"T-([1-9][0-9]{0,15})")


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class NoBody(_Body):
    pass


class ReviewReminderCheckBody(_Body):
    projectId: str | None = Field(default=None, max_length=128)


class EntriesBody(_Body):
    itemId: str = Field(min_length=1, max_length=128)
    limit: int = Field(default=PAGE, ge=1, le=100)
    cursor: str | None = Field(default=None, max_length=300)


class CommitsBody(_Body):
    itemId: str = Field(min_length=1, max_length=128)


class TicketChangesBody(_Body):
    itemId: str = Field(min_length=1, max_length=128)


class ChangesListBody(_Body):
    readOnly: bool = False
    projectId: str = Field(min_length=1, max_length=128)
    repoId: str | None = Field(default=None, max_length=128)
    limit: int = Field(default=30, ge=1, le=100)
    mergesCursor: str | None = Field(default=None, max_length=8192)
    branchesCursor: str | None = Field(default=None, max_length=8192)
    includeUnmerged: bool = True
    includeOlderBranches: bool = False
    olderBranchesCursor: str | None = Field(default=None, max_length=8192)
    watch: bool = False


class ChangesUnwatchBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)


class ChangeDetailBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    repoId: str = Field(min_length=1, max_length=128)
    oid: str | None = Field(default=None, max_length=64)
    branch: str | None = Field(default=None, max_length=256)
    watch: bool = False
    includeFiles: bool = True


class ChangeFilesBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    repoId: str = Field(min_length=1, max_length=128)
    oid: str | None = Field(default=None, max_length=64)
    branch: str | None = Field(default=None, max_length=256)
    baseOid: str | None = Field(default=None, max_length=64)
    headOid: str | None = Field(default=None, max_length=64)
    cursor: str | None = Field(default=None, max_length=64)


class ChangeResolveBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    changeKey: str = Field(min_length=1, max_length=300)
    resolution: str = Field(min_length=1, max_length=32)
    via: str | None = Field(default=None, max_length=300)
    reason: str | None = Field(default=None, max_length=600)
    expectedHeadOid: str | None = Field(default=None, max_length=64)


class ChangeDiffBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    repoId: str = Field(min_length=1, max_length=128)
    oid: str | None = Field(default=None, max_length=64)
    branch: str | None = Field(default=None, max_length=256)
    baseOid: str | None = Field(default=None, max_length=64)
    headOid: str | None = Field(default=None, max_length=64)
    path: str | None = Field(default=None, max_length=512)


class CommitDetailBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    oid: str = Field(min_length=7, max_length=64)
    repoId: str | None = Field(default=None, max_length=128)
    repo: str | None = Field(default=None, max_length=128)


class ChangeVerdictBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    changeKey: str = Field(min_length=1, max_length=300)
    verdict: str = Field(min_length=1, max_length=32)
    reason: str | None = Field(default=None, max_length=1000)
    commentId: str | None = Field(default=None, max_length=128)
    commentCount: int = Field(default=0, ge=0, le=1000)
    expectedHeadOid: str | None = Field(default=None, max_length=64)
    expectedPlanRevision: int | None = Field(default=None, ge=0)
    checklist: list[dict[str, Any]] | None = Field(default=None, max_length=20)


class ChangeArchitectureApprovalBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    changeKey: str = Field(min_length=1, max_length=300)
    decision: str = Field(min_length=1, max_length=32)
    note: str | None = Field(default=None, max_length=600)
    expectedPlanRevision: int | None = Field(default=None, ge=0)


class ChangeLinkTicketBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    changeKey: str = Field(min_length=1, max_length=300)
    ticketRef: str = Field(min_length=3, max_length=18)
    unlink: bool = False


class ProjectGatesGetBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)


class ProjectGatesSetBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    gates: list[dict[str, Any]] = Field(min_length=1, max_length=12)


class ChangeGateEventBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    changeKey: str = Field(min_length=1, max_length=300)
    gateId: str = Field(min_length=1, max_length=40)
    undo: bool = False
    note: str | None = Field(default=None, max_length=200)
    repoId: str | None = Field(default=None, max_length=128)
    oid: str | None = Field(default=None, max_length=64)


class ChangeLineSetBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    repoId: str = Field(min_length=1, max_length=128)
    ref: str | None = Field(default=None, max_length=256)
    oid: str | None = Field(default=None, max_length=64)
    formerRefs: list[str] | None = Field(default=None, max_length=16)


class ChangeConfigSetBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    enabledAt: int = Field(ge=0)
    mergeCloseSince: int | None = Field(default=None, ge=0)


class ChangeReadyForReviewBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    changeKey: str = Field(min_length=1, max_length=300)
    ready: bool = True


class ChangeAssignBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    changeKey: str = Field(min_length=1, max_length=300)
    role: str = Field(min_length=1, max_length=16)
    agentId: str | None = Field(default=None, max_length=128)


class ChangeAnswerNeedsYouBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    changeKey: str = Field(min_length=1, max_length=300)
    needsYouId: str = Field(min_length=1, max_length=128)
    outcome: str = Field(min_length=1, max_length=16)
    message: str | None = Field(default=None, max_length=1000)
    retryNotifyOnly: bool = False


class ChangeAnswerDecisionBody(_Body):
    projectId: str = Field(min_length=1, max_length=128)
    changeKey: str = Field(min_length=1, max_length=300)
    decisionId: str = Field(min_length=1, max_length=128)
    expectedRevision: int = Field(ge=1)
    optionKey: str = Field(min_length=1, max_length=64)
    retryNotifyOnly: bool = False


def _brief(row: dict[str, Any]) -> list[Any]:
    return [row["key"], row["state"], row["startedAt"], row["finishedAt"]]


def _place(row: dict[str, Any]) -> tuple[int, str]:
    return row["startedAt"], row["key"]


class Activity:
    def __init__(self, entries: Entries) -> None:
        self.store = entries
        self._forms = former_notes.forms()

    async def _notes(self, app_handle: Any, item_id: str | None = None) -> list[dict[str, Any]]:
        """Entries from the notes of before; none when the board cannot be read."""
        read = to_jsonable(await dispatch("projects.action_item_notes_matching",
                                          {"forms": self._forms, "item_id": item_id}, app_handle))
        return former_notes.entries_of(read["notes"])

    async def _rows(self, app_handle: Any, item_id: str) -> list[dict[str, Any]]:
        former = await self._notes(app_handle, item_id)
        stored = await run_blocking(self.store.of, item_id)
        now = self.store.now_ms()
        rows = {row["key"]: row for row in former}
        for entry in stored:
            wire, note = as_wire(entry, now), rows.get(entry.key)
            # It began here and its end was written as a note: a queue of before finished it.
            if wire["finishedAt"] is None and note is not None and note["finishedAt"] is not None:
                wire |= {name: note[name] for name in ("state", "finishedAt", "durationS", "logPath")}
            rows[entry.key] = wire
        await self._names(app_handle, rows.values())
        return sorted(rows.values(), key=_place, reverse=True)

    async def _names(self, app_handle: Any, rows: Any) -> None:
        """People read names. An agent that was not known by name when it wrote may be now."""
        from lens.domains.projects._agent_identity import is_durable_agent_id, resolve_agent_display_names_batch
        from lens.domains.projects.action_items import _read_connection

        unnamed = [row for row in rows if is_durable_agent_id(row["byName"])]
        if not unnamed:
            return

        def read() -> dict[str, str]:
            with _read_connection() as conn:
                return resolve_agent_display_names_batch(conn, [row["byName"] for row in unnamed])

        names = await run_blocking(read)
        for row in unnamed:
            row["byName"] = names.get(row["byName"], "")

    async def page(self, app_handle: Any, item_id: str, limit: int, cursor: str | None) -> dict[str, Any]:
        rows = await self._rows(app_handle, item_id)
        rest = rows
        if cursor:
            at, _, key = cursor.partition("|")
            if not at.isdigit() or not key:
                raise ValueError("cursor is not valid")
            rest = [row for row in rows if _place(row) < (int(at), key)]
        shown = rest[:limit]
        out: dict[str, Any] = {"entries": shown, "total": len(rows), "running": sum(row["state"] == "running" for row in rows)}
        if len(rest) > limit:
            out["nextCursor"] = f"{shown[-1]['startedAt']}|{shown[-1]['key']}"
        return out

    async def strips(self, app_handle: Any) -> dict[str, dict[str, Any]]:
        former: dict[str, list[list[Any]]] = {}
        for row in await self._notes(app_handle):
            former.setdefault(row["itemId"], []).append(_brief(row))
        tickets: dict[str, Ticket] = await run_blocking(self.store.tickets)
        now = self.store.now_ms()
        return {item_id: self._strip(former.get(item_id, []), tickets.get(item_id), now)
                for item_id in former.keys() | tickets.keys()}

    @staticmethod
    def _strip(former: list[list[Any]], ticket: Ticket | None, now: int) -> dict[str, Any]:
        rows = {row[0]: row for row in former}
        for row in [*ticket.recent, *ticket.running] if ticket else ():
            if row[3] is not None or (rows.get(row[0]) or [None] * 4)[3] is None:
                rows[row[0]] = row
        return summary(rows.values(), now)

    async def write(self, app_handle: Any, item_id: str, **fields: Any) -> dict[str, Any]:
        before = {row.id: row.revision for row in await run_blocking(self.store.of, item_id)}
        entry = await run_blocking(lambda: self.store.set(item_id, **fields))
        if before.get(entry.id) != entry.revision:
            former = [_brief(row) for row in await self._notes(app_handle, item_id)]
            ticket = await run_blocking(self.store.ticket, item_id)
            strip = self._strip(former, ticket, self.store.now_ms())
            await run_blocking(self.store.publish, entry, strip)
        return as_wire(entry, self.store.now_ms())


async def _ticket(app_handle: Any, ref: str) -> dict[str, Any]:
    if not _REF.fullmatch(ref):
        raise ToolInvalidInputError("Name a ticket like T-12")
    found = to_jsonable(await dispatch("projects.ref_lookup", {"ref": ref}, app_handle))
    item = found.get("task") if isinstance(found, dict) else None
    if not item or not item.get("id"):
        raise PluginToolError(-32001, "not_found", f"There is no ticket {ref}")
    return item


async def _number(app_handle: Any, item_id: str) -> tuple[int | None, str]:
    from lens.domains.projects.action_items import _read_connection

    def read() -> tuple[int | None, str]:
        with _read_connection() as conn:
            row = conn.execute("SELECT ref_number, COALESCE(project_id, '') FROM action_items WHERE id = ?", (item_id,)).fetchone()
        return (None, "") if row is None else (row[0], str(row[1]))

    return await run_blocking(read)


def _project_id_of_item_sync(item_id: str) -> str:
    from lens.domains.projects.action_items import _read_connection

    with _read_connection() as conn:
        row = conn.execute("SELECT COALESCE(project_id, '') FROM action_items WHERE id = ?", (item_id,)).fetchone()
    return str(row[0]) if row else ""


async def _read_comment_thread(app_handle: Any, comment_id: str | None) -> dict[str, Any] | None:
    """Read one comment thread and its entries via Lens's public comments API (SQLite or Nexus)."""
    clean_id = (comment_id or "").strip()
    if not clean_id:
        return None
    from lens.domains.comments.threads import comment_entries_list_impl, comment_threads_list_impl
    from lens.domains.projects.action_items import _read_connection
    from lens.schemas import CommentEntriesListArgs, CommentThreadsListArgs
    from lens.stores.comments_moved import discussions_moved, read_in_nexus

    def _is_moved() -> bool:
        with _read_connection() as conn:
            return discussions_moved(conn)

    moved = await run_blocking(_is_moved)
    wanted = {"thread_id": clean_id, "entry_limit": 50, "thread_limit": 1}
    if moved:
        try:
            res = await read_in_nexus(app_handle, "comments.threads_list", wanted)
        except Exception:
            return None
    else:
        try:
            res = to_jsonable(await comment_threads_list_impl(CommentThreadsListArgs(**wanted), app_handle))
        except RuntimeError:
            return None
    threads = res.get("threads") if isinstance(res, dict) else None
    if not isinstance(threads, list) or not threads or not isinstance(threads[0], dict):
        return None
    page = dict(threads[0])
    entries = list(page.get("entries") or ())
    before = page.get("entries_before")
    thread_obj = page.get("thread") if isinstance(page.get("thread"), dict) else {}
    tid = str(thread_obj.get("id") or "")
    # The person's last comment can stand before any number of replies: read on until it is found or nothing is older.
    has_local_user = any(
        isinstance(e, dict)
        and isinstance(e.get("author"), dict)
        and e["author"].get("type") == "user"
        and e.get("source") == "local_user"
        for e in entries
    )
    seen: set[Any] = set()
    # A cursor that comes back leads nowhere new.
    while not has_local_user and before is not None and tid and before not in seen:
        seen.add(before)
        if moved:
            more = await read_in_nexus(
                app_handle, "comments.entries_list", {"thread_id": tid, "before": before, "limit": 100}
            )
        else:
            more = to_jsonable(
                await comment_entries_list_impl(
                    CommentEntriesListArgs(thread_id=tid, before=before, limit=100), app_handle
                )
            )
        older = list(more.get("entries") or ()) if isinstance(more, dict) else []
        if not older:
            break
        entries = [*older, *entries]
        before = (more.get("before") if "before" in more else more.get("entries_before")) if isinstance(more, dict) else None
        has_local_user = any(
            isinstance(e, dict)
            and isinstance(e.get("author"), dict)
            and e["author"].get("type") == "user"
            and e.get("source") == "local_user"
            for e in older
        )
    page["entries"] = entries
    return page


async def _live_nexus_agents(app_handle: Any) -> dict[str, tuple[str, str]]:
    """Read live Nexus member display names and exact rail avatar seeds when Nexus is active."""
    if app_handle is None:
        return {}
    try:
        raw = to_jsonable(await dispatch("nexus.members", {}, app_handle))
    except Exception:
        return {}
    members = raw.get("members") if isinstance(raw, dict) else None
    if not isinstance(members, list):
        return {}
    out: dict[str, tuple[str, str]] = {}
    for row in members:
        if not isinstance(row, dict):
            continue
        agent_id = str(row.get("agentId") or row.get("agent_id") or "").strip()
        name = str(row.get("name") or "").strip()
        if not agent_id or not name:
            continue
        identity = str(row.get("identity") or "").strip() or name
        avatar = row.get("avatar")
        seed = identity
        if isinstance(avatar, dict) and avatar.get("kind") == "identicon":
            custom_seed = str(avatar.get("seed") or "").strip()
            if custom_seed:
                seed = custom_seed
        out[agent_id] = (name, seed)
    return out


_ACTIVE_CHANGES_SERVICE: ChangesService | None = None


def register(host: Any) -> None:
    global _ACTIVE_CHANGES_SERVICE
    host.lanes.bind_data_store(LANE, "entries")
    host.lanes.bind_data_store(CHANGES_LANE, CHANGES_STORE)
    entries_store = Entries(host.data, host.lanes)
    activity = Activity(entries_store)
    changes_store = ChangesStore(host.data, host.lanes)
    changes_service = ChangesService(changes_store, entries_store)
    _ACTIVE_CHANGES_SERVICE = changes_service
    watch_runtime: dict[str, Any] = {"loop": None, "app_handle": None}

    def _capture_watch_runtime(app_handle: Any) -> None:
        import asyncio

        if app_handle is not None:
            watch_runtime["app_handle"] = app_handle
        try:
            watch_runtime["loop"] = asyncio.get_running_loop()
        except RuntimeError:
            pass

    reconcile_tasks: dict[str, Any] = {}
    reconcile_rerun: set[str] = set()

    def _start_merge_reconcile_on_loop(project_id: str, app_handle: Any) -> None:
        import asyncio
        from lens_activity.attribution_read import invalidate_project_attribution
        from lens_activity.ticket_closing import reconcile_merged_ticket_closing

        if not project_id:
            return
        existing = reconcile_tasks.get(project_id)
        if existing is not None and not existing.done():
            reconcile_rerun.add(project_id)
            return

        async def _run() -> None:
            while True:
                reconcile_rerun.discard(project_id)
                try:
                    live = await _live_nexus_agents(app_handle)
                    outcomes = await reconcile_merged_ticket_closing(
                        changes_service, app_handle, project_id, live_agents=live
                    )
                    if outcomes:
                        invalidate_project_attribution(project_id)
                        await run_blocking(changes_store.publish_repo_refresh, project_id, "")
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.warning("Background merge ticket reconciliation failed for %s: %s", project_id, exc)
                if project_id not in reconcile_rerun:
                    break

        task = asyncio.create_task(_run())
        reconcile_tasks[project_id] = task

        def _cleanup(_t: Any) -> None:
            if reconcile_tasks.get(project_id) is _t:
                reconcile_tasks.pop(project_id, None)

        task.add_done_callback(_cleanup)

    def _schedule_merge_reconcile(project_id: str, _repo_real: str) -> None:
        loop = watch_runtime.get("loop")
        app = watch_runtime.get("app_handle")
        if loop is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(_start_merge_reconcile_on_loop, project_id, app)
        except RuntimeError:
            pass

    changes_service.register_refs_callback(_schedule_merge_reconcile)

    def _on_entry_event(event: Any) -> None:
        payload = getattr(event, "payload", None)
        if not isinstance(payload, dict):
            return
        item_id = str(payload.get("itemId") or "")
        if not item_id:
            return
        project_id = _project_id_of_item_sync(item_id)
        if project_id:
            changes_service.notify_entry_changed(project_id)

    host.lanes.subscribe(LANE, _on_entry_event)

    def _on_needs_you_event(event: Any) -> None:
        payload = getattr(event, "payload", None)
        if not isinstance(payload, dict):
            return
        project_id = str(payload.get("projectId") or "").strip()
        if not project_id:
            parsed = parse_change_link(payload.get("link"))
            if parsed is not None:
                project_id = parsed[0]
        if project_id:
            changes_service.notify_entry_changed(project_id)

    host.lanes.subscribe("lens.core/needs-you", _on_needs_you_event)

    from lens.domains.board import hooks as board_hooks

    def _on_review_state_changed(context: dict[str, Any]) -> None:
        import asyncio

        project_id = str(context.get("projectId") or "").strip()
        if project_id:
            changes_service.notify_entry_changed(project_id)
        else:
            changes_service.notify_all_projects_changed()

        # Immediate short reminder when a reviewer passes a ticket while its change stays open.
        if (
            context.get("eventType") == "review.verdict"
            and str(context.get("verdict") or "").upper() == "PASS"
            and not context.get("changeKey")
        ):
            item_id = str(context.get("itemId") or "").strip()
            reviewer_id = str(context.get("actor") or "").strip()
            round_ref = str(context.get("roundRef") or "").strip()
            if item_id and reviewer_id:
                async def _remind() -> None:
                    from lens_activity.review_reminders import remind_reviewer_for_ticket_pass

                    app = watch_runtime.get("app_handle")
                    try:
                        live = await _live_nexus_agents(app)
                        await remind_reviewer_for_ticket_pass(
                            changes_service,
                            app,
                            project_id=project_id,
                            item_id=item_id,
                            reviewer_id=reviewer_id,
                            round_ref=round_ref,
                            live_agents=live,
                        )
                    except Exception as exc:
                        logger.warning("Ticket-pass change reminder failed for %s: %s", item_id, exc)

                try:
                    running_loop = asyncio.get_running_loop()
                    running_loop.create_task(_remind())
                except RuntimeError:
                    loop = watch_runtime.get("loop")
                    if loop is not None and not loop.is_closed():
                        try:
                            asyncio.run_coroutine_threadsafe(_remind(), loop)
                        except RuntimeError:
                            pass
                    else:
                        try:
                            asyncio.run(_remind())
                        except Exception as exc:
                            logger.warning("Sync ticket-pass change reminder failed for %s: %s", item_id, exc)

    board_hooks.register_review_message_enricher(
        "lens.activity", changes_service.build_review_message_addition
    )
    board_hooks.register_assignment_message_enricher(
        "lens.activity", changes_service.build_assignment_message_addition
    )
    board_hooks.register_review_request_gate(
        "lens.activity", changes_service.evaluate_review_request_gate
    )
    board_hooks.register_review_state_observer(
        "lens.activity", _on_review_state_changed
    )

    async def _shutdown() -> None:
        global _ACTIVE_CHANGES_SERVICE
        for task in list(reconcile_tasks.values()):
            if not task.done():
                task.cancel()
        reconcile_tasks.clear()
        reconcile_rerun.clear()
        board_hooks.unregister_review_message_enricher("lens.activity")
        board_hooks.unregister_assignment_message_enricher("lens.activity")
        board_hooks.unregister_review_request_gate("lens.activity")
        board_hooks.unregister_review_state_observer("lens.activity")
        changes_service.close()
        if _ACTIVE_CHANGES_SERVICE is changes_service:
            _ACTIVE_CHANGES_SERVICE = None

    host.on_shutdown(_shutdown)

    async def strips(body: NoBody, app_handle: Any) -> dict[str, Any]:
        return {"strips": await activity.strips(app_handle)}

    async def entries(body: EntriesBody, app_handle: Any) -> dict[str, Any]:
        return await activity.page(app_handle, body.itemId, body.limit, body.cursor)

    async def commits(body: CommitsBody, app_handle: Any) -> dict[str, Any]:
        number, project_id = await _number(app_handle, body.itemId)
        if number is None:
            return {"commits": None, "more": False}
        return await run_blocking(repository.of_ticket, project_id, number)

    async def ticket_changes(body: TicketChangesBody, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import reconcile_merged_ticket_closing

        number, project_id = await _number(app_handle, body.itemId)
        if number is None:
            return {"changes": None, "projectId": ""}
        _capture_watch_runtime(app_handle)
        live_agents = await _live_nexus_agents(app_handle)
        await reconcile_merged_ticket_closing(
            changes_service, app_handle, project_id, live_agents=live_agents
        )
        return await run_blocking(
            lambda: changes_service.list_ticket_changes(
                project_id, body.itemId, number, live_agents=live_agents
            )
        )

    async def changes_list(body: ChangesListBody, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import reconcile_merged_ticket_closing

        _capture_watch_runtime(app_handle)
        live_agents = await _live_nexus_agents(app_handle)
        if not body.readOnly:
            await reconcile_merged_ticket_closing(
                changes_service, app_handle, body.projectId, live_agents=live_agents
            )
        return await run_blocking(
            lambda: changes_service.list_changes(
                body.projectId,
                repo_id=body.repoId,
                limit=body.limit,
                merges_cursor=body.mergesCursor,
                branches_cursor=body.branchesCursor,
                include_unmerged=body.includeUnmerged,
                include_older_branches=body.includeOlderBranches,
                older_branches_cursor=body.olderBranchesCursor,
                watch=body.watch and not body.readOnly,
                read_only=body.readOnly,
                live_agents=live_agents,
            )
        )

    async def changes_unwatch(body: ChangesUnwatchBody, app_handle: Any) -> dict[str, Any]:
        await run_blocking(changes_service.unwatch_project, body.projectId)
        return {"ok": True}

    async def change_detail(body: ChangeDetailBody, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import reconcile_merged_ticket_closing

        _capture_watch_runtime(app_handle)
        live_agents = await _live_nexus_agents(app_handle)
        if body.includeFiles:
            await reconcile_merged_ticket_closing(
                changes_service, app_handle, body.projectId, live_agents=live_agents
            )
        else:
            # Keep the initial open fast (< 300 ms): run merge ticket closing in the background
            # and publish the normal change event when anything closes (no timer).
            _start_merge_reconcile_on_loop(body.projectId, app_handle)
        return await run_blocking(
            lambda: changes_service.read_detail(
                body.projectId,
                body.repoId,
                oid=body.oid,
                branch=body.branch,
                watch=body.watch,
                include_files=body.includeFiles,
                live_agents=live_agents,
            )
        )

    async def change_files(body: ChangeFilesBody, app_handle: Any) -> dict[str, Any]:
        _capture_watch_runtime(app_handle)
        live_agents = await _live_nexus_agents(app_handle)
        has_base_oid = "baseOid" in body.model_fields_set
        return await run_blocking(
            lambda: changes_service.read_files(
                body.projectId,
                body.repoId,
                oid=body.oid,
                branch=body.branch,
                base_oid=body.baseOid,
                head_oid=body.headOid,
                has_base_oid=has_base_oid,
                cursor=body.cursor,
                live_agents=live_agents,
            )
        )

    async def change_resolve(body: ChangeResolveBody, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import apply_resolution_ticket_effects

        _capture_watch_runtime(app_handle)
        previous_note = await run_blocking(changes_store.get_note, body.projectId, body.changeKey)
        record = await run_blocking(
            lambda: changes_service.set_resolution(
                body.projectId,
                body.changeKey,
                resolution=body.resolution,
                via=body.via,
                reason=body.reason,
                by="operator",
                by_name="You",
                expected_head_oid=body.expectedHeadOid,
            )
        )
        live_agents = await _live_nexus_agents(app_handle)
        effects = await apply_resolution_ticket_effects(
            changes_service,
            app_handle,
            project_id=body.projectId,
            change_key=body.changeKey,
            resolution=body.resolution,
            previous_note=previous_note,
            actor_id="operator",
            actor_name="You",
            live_agents=live_agents,
        )
        updated = await run_blocking(changes_store.get_note, body.projectId, body.changeKey)
        return {"note": note_to_wire(updated or record), "ticketEffects": effects}

    async def change_diff(body: ChangeDiffBody, app_handle: Any) -> dict[str, Any]:
        has_base_oid = "baseOid" in body.model_fields_set
        return await run_blocking(
            lambda: changes_service.read_diff(
                body.projectId,
                body.repoId,
                oid=body.oid,
                branch=body.branch,
                base_oid=body.baseOid,
                head_oid=body.headOid,
                has_base_oid=has_base_oid,
                path=body.path,
            )
        )

    async def commit_detail(body: CommitDetailBody, app_handle: Any) -> dict[str, Any]:
        live_agents = await _live_nexus_agents(app_handle)
        return await run_blocking(
            lambda: changes_service.read_commit_detail(
                body.projectId,
                body.oid,
                repo_id=body.repoId,
                repo_label=body.repo,
                live_agents=live_agents,
            )
        )

    async def change_verdict(body: ChangeVerdictBody, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import apply_verdict_ticket_effects

        thread_page = (
            await _read_comment_thread(app_handle, body.commentId)
            if body.verdict == "stop" and body.commentId
            else None
        )
        previous_verdict = await run_blocking(
            changes_store.get_verdict, body.projectId, body.changeKey, "operator"
        )
        record = await run_blocking(
            lambda: changes_service.set_operator_verdict(
                body.projectId,
                body.changeKey,
                verdict=body.verdict,
                reason=body.reason,
                comment_id=body.commentId,
                comment_count=body.commentCount,
                thread_page=thread_page,
                expected_head_oid=body.expectedHeadOid,
                expected_plan_revision=body.expectedPlanRevision,
                checklist=body.checklist,
            )
        )
        live_agents = await _live_nexus_agents(app_handle)
        await apply_verdict_ticket_effects(
            changes_service,
            app_handle,
            project_id=body.projectId,
            change_key=body.changeKey,
            verdict=body.verdict,
            actor_id="operator",
            actor_name="You",
            previous_verdict=previous_verdict,
            reason=body.reason,
            thread_page=thread_page,
            source="ui",
            live_agents=live_agents,
        )
        updated = await run_blocking(
            changes_store.get_verdict, body.projectId, body.changeKey, "operator"
        )
        return {"verdict": verdict_to_wire(updated or record)}

    async def change_architecture_approval(
        body: ChangeArchitectureApprovalBody, app_handle: Any
    ) -> dict[str, Any]:
        from lens_activity.ticket_closing import approve_architecture_plan

        _capture_watch_runtime(app_handle)
        live_agents = await _live_nexus_agents(app_handle)
        return await approve_architecture_plan(
            changes_service,
            app_handle,
            project_id=body.projectId,
            change_key=body.changeKey,
            decision=body.decision,
            note=body.note,
            expected_plan_revision=body.expectedPlanRevision,
            caller_id="operator",
            caller_name="You",
            caller_is_person=True,
            live_agents=live_agents,
        )

    async def change_link_ticket(body: ChangeLinkTicketBody, app_handle: Any) -> dict[str, Any]:
        record = await run_blocking(
            lambda: changes_store.link_ticket(
                body.projectId, body.changeKey, body.ticketRef, unlink=body.unlink
            )
        )
        return {"note": note_to_wire(record)}

    async def change_gates_get(body: ProjectGatesGetBody, app_handle: Any) -> dict[str, Any]:
        gates = await run_blocking(changes_store.get_gates, body.projectId)
        return {"gates": gates}

    async def change_gates_set(body: ProjectGatesSetBody, app_handle: Any) -> dict[str, Any]:
        gates = await run_blocking(changes_store.set_gates, body.projectId, body.gates)
        return {"gates": gates}

    async def change_gate_event(body: ChangeGateEventBody, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import apply_manual_gate_event

        live_agents = await _live_nexus_agents(app_handle)
        return await apply_manual_gate_event(
            changes_service,
            app_handle,
            project_id=body.projectId,
            change_key=body.changeKey,
            gate_id=body.gateId,
            undo=body.undo,
            note=body.note,
            repo_id=body.repoId,
            oid=body.oid,
            live_agents=live_agents,
        )

    async def change_line_set(body: ChangeLineSetBody, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import seed_project_merge_close_tips

        line = await run_blocking(
            lambda: changes_store.set_line(
                body.projectId,
                body.repoId,
                ref=body.ref,
                oid=body.oid,
                former_refs=body.formerRefs,
            )
        )
        await run_blocking(
            lambda: seed_project_merge_close_tips(changes_service, body.projectId, only_missing=True)
        )
        return {"line": line}

    async def change_config_set(body: ChangeConfigSetBody, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import seed_project_merge_close_tips

        config = await run_blocking(
            lambda: changes_store.set_enabled_at(
                body.projectId,
                body.enabledAt,
                merge_close_since=body.mergeCloseSince,
            )
        )
        if body.mergeCloseSince is not None:
            await run_blocking(
                lambda: seed_project_merge_close_tips(changes_service, body.projectId, only_missing=False)
            )
        return {"enabledAt": config.enabled_at, "mergeCloseSince": config.merge_close_since}

    async def change_ready_for_review(body: ChangeReadyForReviewBody, app_handle: Any) -> dict[str, Any]:
        record = await run_blocking(
            lambda: changes_store.set_ready_for_review(body.projectId, body.changeKey, ready=body.ready)
        )
        return {"note": note_to_wire(record)}

    async def review_reminder_check(body: ReviewReminderCheckBody, app_handle: Any) -> dict[str, Any]:
        from lens_activity.review_reminders import check_waiting_review_reminders

        _capture_watch_runtime(app_handle)
        live_agents = await _live_nexus_agents(app_handle)
        return await check_waiting_review_reminders(
            changes_service,
            app_handle,
            project_id=body.projectId,
            live_agents=live_agents,
        )

    async def change_assign(body: ChangeAssignBody, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import assign_change_role

        live_agents = await _live_nexus_agents(app_handle)
        return await assign_change_role(
            changes_service,
            app_handle,
            project_id=body.projectId,
            change_key=body.changeKey,
            role=body.role,
            agent_id=body.agentId,
            caller_id="operator",
            caller_name="You",
            caller_is_person=True,
            live_agents=live_agents,
        )

    async def _deliver_needs_you_notice(
        app_handle: Any,
        *,
        recipient: str,
        notice: str,
        idempotency_key: str,
        gateway_url: str | None = None,
    ) -> tuple[bool, str | None]:
        try:
            from lens.domains.board import delivery as board_delivery

            await board_delivery.deliver_via_lens_nexus_async(
                app_handle,
                recipient,
                notice,
                priority="normal",
                idempotency_key=idempotency_key,
                gateway_url=gateway_url,
            )
            return True, None
        except Exception as exc:
            logger.warning("Could not notify agent %s: %s", recipient, exc)
            detail = str(exc).strip()[:200] or "The agent could not be reached."
            return False, detail

    async def change_answer_needs_you(body: ChangeAnswerNeedsYouBody, app_handle: Any) -> dict[str, Any]:
        outcome = body.outcome.strip().lower()
        if outcome not in ("good", "wrong"):
            raise ValueError("outcome must be good or wrong")
        clean_msg = (body.message or "").strip()
        if outcome == "wrong" and not clean_msg:
            raise ValueError("Write what is wrong before sending")
        resolution_reason = "Good" if outcome == "good" else f"Something is wrong: {clean_msg}"

        from lens.domains.projects.needs_you import (
            _is_notifiable_agent,
            _lookup_needs_you_target,
            needs_you_resolve_impl,
        )
        from lens.schemas import NeedsYouResolveArgs

        if body.needsYouId.startswith("decision:"):
            raise ValueError("Answer a decision by choosing one of its options or opening the decision directly")
        existing = await run_blocking(
            lambda: _lookup_needs_you_target(item_id=body.needsYouId, dedupe_key=None)
        )
        if existing is not None and existing.type == "decision":
            raise ValueError("Answer a decision by choosing one of its options or opening the decision directly")

        if body.retryNotifyOnly:
            if existing is None:
                return {
                    "cleared": True,
                    "agentNotified": False,
                    "agentNotifyError": "The original question could not be found.",
                }
            recipient = _is_notifiable_agent(existing.agent_id, existing.agent_name)
            if not recipient:
                return {"cleared": True, "agentNotified": False, "agentNotifyError": None}
            gw = None
            if existing.conversation is not None and existing.conversation.gateway_url:
                gw = existing.conversation.gateway_url
            elif existing.action is not None and existing.action.gateway_url:
                gw = existing.action.gateway_url
            notice = (
                f'Operator answered your question on change {body.changeKey} '
                f'("{existing.reason}"): {resolution_reason}'
            )
            notified, notify_error = await _deliver_needs_you_notice(
                app_handle,
                recipient=recipient,
                notice=notice,
                idempotency_key=f"change-needs-you-{existing.id}-r{existing.revision}-retry-{uuid.uuid4().hex[:8]}",
                gateway_url=gw,
            )
            return {
                "cleared": True,
                "agentNotified": notified,
                "agentNotifyError": notify_error,
            }

        resolved = await needs_you_resolve_impl(
            NeedsYouResolveArgs(
                id=body.needsYouId,
                resolved_by="user",
                resolution_reason=resolution_reason[:500],
            ),
            app_handle,
        )
        item = resolved.item
        agent_notified = bool(resolved.agent_notified)
        agent_notify_error: str | None = resolved.agent_notify_error
        if resolved.cleared and item is not None and not agent_notified and agent_notify_error is None:
            recipient = _is_notifiable_agent(item.agent_id, item.agent_name)
            if recipient:
                gw = None
                if item.conversation is not None and item.conversation.gateway_url:
                    gw = item.conversation.gateway_url
                elif item.action is not None and item.action.gateway_url:
                    gw = item.action.gateway_url
                notice = (
                    f'Operator answered your question on change {body.changeKey} '
                    f'("{item.reason}"): {resolution_reason}'
                )
                agent_notified, agent_notify_error = await _deliver_needs_you_notice(
                    app_handle,
                    recipient=recipient,
                    notice=notice,
                    idempotency_key=f"change-needs-you-{item.id}-r{item.revision}",
                    gateway_url=gw,
                )
        await run_blocking(changes_store.publish_change, body.projectId, body.changeKey, "needs_you_answered")
        return {
            "cleared": bool(resolved.cleared),
            "agentNotified": agent_notified,
            "agentNotifyError": agent_notify_error,
        }

    async def change_answer_decision(body: ChangeAnswerDecisionBody, app_handle: Any) -> dict[str, Any]:
        from lens.domains.projects.action_decisions import (
            _decision_from_row,
            _read_row,
            action_decision_answer_impl,
        )
        from lens.domains.projects.action_items import _read_connection
        from lens.domains.projects.needs_you import _is_notifiable_agent
        from lens.schemas import ActionDecisionAnswerArgs

        if body.retryNotifyOnly:
            def _read_existing() -> Any:
                with _read_connection() as conn:
                    row = _read_row(conn, body.decisionId)
                    return _decision_from_row(row) if row is not None else None

            decision = await run_blocking(_read_existing)
            if decision is None:
                return {
                    "cleared": True,
                    "decisionRef": None,
                    "agentNotified": False,
                    "agentNotifyError": "The decision could not be found.",
                }
        else:
            try:
                res = await action_decision_answer_impl(
                    ActionDecisionAnswerArgs(
                        id=body.decisionId,
                        expected_revision=body.expectedRevision,
                        via="change",
                        option_key=body.optionKey,
                    ),
                    app_handle,
                )
            except RuntimeError as exc:
                raise ValueError(str(exc)) from exc
            if res.status == "conflict":
                raise ValueError("This decision changed in the meantime; refresh and try again.")
            decision = res.decision

        chosen_label = (
            decision.answer.option_label
            if decision.answer is not None and decision.answer.option_label
            else body.optionKey
        )
        recipient: str | None = None
        if decision.asker is not None and decision.asker.kind == "agent":
            recipient = _is_notifiable_agent(decision.asker.id, None)
        elif decision.asked_by is not None and decision.asked_by.type == "agent":
            recipient = _is_notifiable_agent(decision.asked_by.id, decision.asked_by.label)

        agent_notified = False
        agent_notify_error: str | None = None
        if recipient:
            notice = (
                f'Operator answered {decision.ref} on change {body.changeKey} '
                f'("{decision.title}"): {chosen_label}'
            )
            suffix = f"-retry-{uuid.uuid4().hex[:8]}" if body.retryNotifyOnly else ""
            agent_notified, agent_notify_error = await _deliver_needs_you_notice(
                app_handle,
                recipient=recipient,
                notice=notice,
                idempotency_key=f"change-decision-{decision.id}-r{decision.revision}{suffix}",
            )
        if not body.retryNotifyOnly:
            await run_blocking(changes_store.publish_change, body.projectId, body.changeKey, "needs_you_answered")
        return {
            "cleared": True,
            "decisionRef": decision.ref,
            "agentNotified": agent_notified,
            "agentNotifyError": agent_notify_error,
        }

    async def list_tool(arguments: dict[str, Any], _caller: Any, app_handle: Any) -> dict[str, Any]:
        item = await _ticket(app_handle, arguments["ticket"])
        try:
            return await activity.page(app_handle, item["id"], arguments.get("limit", 30), arguments.get("cursor"))
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error

    async def set_tool(arguments: dict[str, Any], caller: Any, app_handle: Any) -> dict[str, Any]:
        item = await _ticket(app_handle, arguments["ticket"])
        # Who writes is what the host proved, never what the message says.
        proven = caller.agent_id != "local-cli"
        try:
            entry = await activity.write(
                app_handle, item["id"], by=caller.agent_id if proven else None, by_name=caller.name if proven else "",
                source=arguments["source"], kind=arguments["kind"], key=arguments["key"], state=arguments["state"],
                label=arguments.get("label"), log_path=arguments.get("logPath"), commit=arguments.get("commit"),
                duration_s=arguments.get("durationS"), write_key=arguments.get("writeKey"),
            )
        except NotYours as error:
            raise PluginToolError(-32003, "not_yours", str(error)) from error
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error
        return {"entry": entry}

    async def changes_list_tool(arguments: dict[str, Any], _caller: Any, app_handle: Any) -> dict[str, Any]:
        from lens_activity.changes_service import compact_changes_list_for_tool
        from lens_activity.ticket_closing import reconcile_merged_ticket_closing

        live_agents = await _live_nexus_agents(app_handle)
        try:
            await reconcile_merged_ticket_closing(
                changes_service, app_handle, arguments["projectId"], live_agents=live_agents
            )
            listed = await run_blocking(
                lambda: changes_service.list_changes(
                    arguments["projectId"],
                    repo_id=arguments.get("repoId"),
                    limit=arguments.get("limit", 30),
                    merges_cursor=arguments.get("mergesCursor"),
                    branches_cursor=arguments.get("branchesCursor"),
                    include_unmerged=arguments.get("includeUnmerged", True),
                    include_older_branches=arguments.get("includeOlderBranches", False),
                    older_branches_cursor=arguments.get("olderBranchesCursor"),
                    watch=False,
                    live_agents=live_agents,
                )
            )
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error
        # Compact rows and enforce interop JSON limits with exact cursors; full text stays on change_detail.
        return compact_changes_list_for_tool(listed)

    async def change_builder_note_tool(arguments: dict[str, Any], caller: Any, app_handle: Any) -> dict[str, Any]:
        if caller.agent_id == "local-cli":
            raise PluginToolError(-32003, "not_yours", "Only a known agent can leave a builder note")
        try:
            record = await run_blocking(
                lambda: changes_store.set_builder_note(
                    arguments["projectId"],
                    arguments["changeKey"],
                    by=caller.agent_id,
                    by_name=caller.name,
                    note=arguments["note"],
                    repo_id=arguments.get("repoId", ""),
                    oid=arguments.get("oid"),
                    branch=arguments.get("branch"),
                    ready_for_review=arguments.get("readyForReview", True),
                )
            )
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error
        return {"note": note_to_wire(record)}

    async def change_plan_template_tool(arguments: dict[str, Any], caller: Any, app_handle: Any) -> dict[str, Any]:
        try:
            template = await run_blocking(
                lambda: changes_service.build_plan_template(
                    arguments["projectId"],
                    ticket_ref=arguments.get("ticketRef"),
                    change_key=arguments.get("changeKey"),
                )
            )
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error
        return {"template": template}

    async def change_explain_tool(arguments: dict[str, Any], caller: Any, app_handle: Any) -> dict[str, Any]:
        if caller.agent_id == "local-cli":
            raise PluginToolError(-32003, "not_yours", "Only a known agent can write a change explanation")
        live_agents = await _live_nexus_agents(app_handle)
        try:
            record = await run_blocking(
                lambda: changes_service.set_change_explanation(
                    arguments["projectId"],
                    arguments["changeKey"],
                    by=caller.agent_id,
                    by_name=caller.name,
                    live_agents=live_agents,
                    repo_id=arguments.get("repoId", ""),
                    oid=arguments.get("oid"),
                    branch=arguments.get("branch"),
                    title=arguments.get("title"),
                    summary=arguments.get("summary"),
                    explanation=arguments.get("explanation"),
                    before_text=arguments.get("before"),
                    now_text=arguments.get("now"),
                    diagram=arguments.get("diagram"),
                    existing_used=arguments.get("existingUsed"),
                    rules_checked=arguments.get("rulesChecked"),
                    changes_architecture=arguments.get("changesArchitecture"),
                    architecture_note=arguments.get("architectureNote"),
                    implications=arguments.get("implications"),
                    steps=arguments.get("steps"),
                    importance=arguments.get("importance"),
                    tag=arguments.get("tag"),
                    tag_reason=arguments.get("tagReason"),
                    tags=arguments.get("tags"),
                )
            )
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error
        return {"note": note_to_wire(record)}

    async def change_proof_add_tool(arguments: dict[str, Any], caller: Any, app_handle: Any) -> dict[str, Any]:
        if caller.agent_id == "local-cli":
            raise PluginToolError(-32003, "not_yours", "Only a known agent can attach proof")
        try:
            record = await run_blocking(
                lambda: changes_store.add_proof(
                    arguments["projectId"],
                    arguments["changeKey"],
                    arguments["proof"],
                    by=caller.agent_id,
                    by_name=caller.name,
                )
            )
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error
        return {"note": note_to_wire(record)}

    async def change_verdict_tool(arguments: dict[str, Any], caller: Any, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import apply_verdict_ticket_effects

        if caller.agent_id == "local-cli":
            raise PluginToolError(-32003, "not_yours", "Only a known agent can record a review verdict")
        live_agents = await _live_nexus_agents(app_handle)
        previous_verdict = await run_blocking(
            changes_store.get_verdict, arguments["projectId"], arguments["changeKey"], caller.agent_id
        )
        thread_page = (
            await _read_comment_thread(app_handle, arguments.get("commentId"))
            if arguments.get("verdict") == "stop" and arguments.get("commentId")
            else None
        )
        try:
            record = await run_blocking(
                lambda: changes_service.set_agent_verdict(
                    arguments["projectId"],
                    arguments["changeKey"],
                    actor_id=caller.agent_id,
                    actor_name=caller.name,
                    verdict=arguments["verdict"],
                    reason=arguments.get("reason"),
                    comment_id=arguments.get("commentId"),
                    thread_page=thread_page,
                    live_agents=live_agents,
                    expected_head_oid=arguments.get("expectedHeadOid"),
                    expected_plan_revision=arguments.get("expectedPlanRevision"),
                    checklist=arguments.get("checklist"),
                )
            )
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error
        await apply_verdict_ticket_effects(
            changes_service,
            app_handle,
            project_id=arguments["projectId"],
            change_key=arguments["changeKey"],
            verdict=arguments["verdict"],
            actor_id=caller.agent_id,
            actor_name=caller.name,
            previous_verdict=previous_verdict,
            reason=arguments.get("reason"),
            thread_page=thread_page,
            source="mcp",
            live_agents=live_agents,
        )
        updated = await run_blocking(
            changes_store.get_verdict, arguments["projectId"], arguments["changeKey"], caller.agent_id
        )
        return {"verdict": verdict_to_wire(updated or record)}

    async def change_assign_tool(arguments: dict[str, Any], caller: Any, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import assign_change_role

        if caller.agent_id == "local-cli":
            raise PluginToolError(
                -32003,
                "not_yours",
                "Only a person, the project PM, or the ticket owner can assign builder or reviewer",
            )
        live_agents = await _live_nexus_agents(app_handle)
        try:
            result = await assign_change_role(
                changes_service,
                app_handle,
                project_id=arguments["projectId"],
                change_key=arguments["changeKey"],
                role=arguments["role"],
                agent_id=arguments.get("agentId"),
                caller_id=caller.agent_id,
                caller_name=caller.name,
                caller_is_person=False,
                live_agents=live_agents,
            )
            return {k: v for k, v in result.items() if v is not None}
        except PermissionError as error:
            raise PluginToolError(-32003, "not_yours", str(error)) from error
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error

    async def change_resolve_tool(arguments: dict[str, Any], caller: Any, app_handle: Any) -> dict[str, Any]:
        from lens_activity.ticket_closing import apply_resolution_ticket_effects

        actor_id = "operator" if caller.agent_id == "local-cli" else caller.agent_id
        actor_name = "You" if caller.agent_id == "local-cli" else caller.name
        previous_note = await run_blocking(
            changes_store.get_note, arguments["projectId"], arguments["changeKey"]
        )
        try:
            record = await run_blocking(
                lambda: changes_service.set_resolution(
                    arguments["projectId"],
                    arguments["changeKey"],
                    resolution=arguments["resolution"],
                    via=arguments.get("via"),
                    reason=arguments.get("reason"),
                    by=actor_id,
                    by_name=actor_name,
                    expected_head_oid=arguments.get("expectedHeadOid"),
                )
            )
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error
        live_agents = await _live_nexus_agents(app_handle)
        effects = await apply_resolution_ticket_effects(
            changes_service,
            app_handle,
            project_id=arguments["projectId"],
            change_key=arguments["changeKey"],
            resolution=arguments["resolution"],
            previous_note=previous_note,
            actor_id=actor_id,
            actor_name=actor_name,
            live_agents=live_agents,
        )
        updated = await run_blocking(
            changes_store.get_note, arguments["projectId"], arguments["changeKey"]
        )
        out: dict[str, Any] = {"note": note_to_wire(updated or record)}
        if effects is not None:
            out["ticketEffects"] = effects
        return out

    async def change_architecture_approval_tool(
        arguments: dict[str, Any], caller: Any, app_handle: Any
    ) -> dict[str, Any]:
        from lens_activity.ticket_closing import approve_architecture_plan

        is_person = caller.agent_id == "local-cli"
        live_agents = await _live_nexus_agents(app_handle)
        try:
            return await approve_architecture_plan(
                changes_service,
                app_handle,
                project_id=arguments["projectId"],
                change_key=arguments["changeKey"],
                decision=arguments["decision"],
                note=arguments.get("note"),
                expected_plan_revision=arguments.get("expectedPlanRevision"),
                caller_id="operator" if is_person else caller.agent_id,
                caller_name="You" if is_person else caller.name,
                caller_is_person=is_person,
                live_agents=live_agents,
            )
        except PermissionError as error:
            raise PluginToolError(-32003, "not_yours", str(error)) from error
        except ValueError as error:
            raise ToolInvalidInputError(str(error)) from error

    for command in (
        strips,
        entries,
        commits,
        ticket_changes,
        changes_list,
        changes_unwatch,
        change_detail,
        change_files,
        change_diff,
        change_resolve,
        commit_detail,
        change_verdict,
        change_architecture_approval,
        change_link_ticket,
        change_gates_get,
        change_gates_set,
        change_gate_event,
        change_line_set,
        change_config_set,
        change_ready_for_review,
        review_reminder_check,
        change_assign,
        change_answer_needs_you,
        change_answer_decision,
    ):
        host.command(command)
    host.tool("list", list_tool)
    host.tool("set", set_tool)
    host.tool("changes_list", changes_list_tool)
    host.tool("change_builder_note", change_builder_note_tool)
    host.tool("change_plan_template", change_plan_template_tool)
    host.tool("change_explain", change_explain_tool)
    host.tool("change_proof_add", change_proof_add_tool)
    host.tool("change_verdict", change_verdict_tool)
    host.tool("change_architecture_approval", change_architecture_approval_tool)
    host.tool("change_assign", change_assign_tool)
    host.tool("change_resolve", change_resolve_tool)
