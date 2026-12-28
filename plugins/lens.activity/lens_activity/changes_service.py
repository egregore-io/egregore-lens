"""Coordinator for project Changes: read-only git, known attribution, store, and live events."""
from __future__ import annotations

import json
import logging
import os
import re
import sys
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from lens_activity.attribution_read import (
    AttributionIndex,
    is_opaque_agent_id,
    load_project_attribution,
)

logger = logging.getLogger(__name__)
from lens_activity.changes_store import (
    ChangesStore,
    evaluate_gate,
    matches_named_reviewer,
    missing_pass_fields,
    note_to_wire,
    verdict_counts_for_review,
    verdict_to_wire,
)
from lens_activity.entries import Entries, as_wire
from lens_activity.git_reader import DEFAULT_PAGE_LIMIT, GitChangesReader, MAX_PAGE_LIMIT
from lens_activity.git_watch import GitRefWatcher

_CLOSED_TICKET_STATUSES = frozenset({"done", "cancelled", "abandoned", "archived", "unknown"})
_REVIEW_TICKET_STATUSES = frozenset({"in_review", "review"})

_LEADING_PREFIX_RE = re.compile(
    r"^(?:"
    r"(?:merge|join)\s*:\s*"
    r"|T-[1-9]\d*\s*(?:[:\-–—]\s*|\s+)"
    r"|(?:feat|fix|chore|refactor|test|docs|ci|perf|build|style)(?:\([^)]*\))?!?:\s*"
    r")",
    re.IGNORECASE,
)
_TRAILING_TICKET_RE = re.compile(
    r"(?:\s*\(\s*T-[1-9]\d*(?:\s*[,;/]\s*T-[1-9]\d*)*\s*\)|\s*[\-–—]\s*T-[1-9]\d*)\s*$",
    re.IGNORECASE,
)
_BRANCH_PREFIX_RE = re.compile(
    r"^(?:refs/heads/|(?:feat|feature|fix|bugfix|hotfix|chore|refactor|test|docs|ci|perf|build|style|release|wip|dev|exp|tmp)/+)",
    re.IGNORECASE,
)
_TICKET_TOKEN_RE = re.compile(r"^[Tt]-?[1-9]\d*$")
_HEX_OID_RE = re.compile(r"^[0-9a-fA-F]{40}$")
# How comments on a change as a whole name this plugin.
COMMENT_OWNER = "lens.activity"
_CHANGE_URI_IN_TEXT_RE = re.compile(r"lens://project/[^\s<>()\"'`]+", re.IGNORECASE)
_MANIFEST_CACHE: dict[str, tuple[int, str | None]] = {}


def read_installed_lens_commit() -> str | None:
    """Return the 40-char git commit of the running installed Lens bundle, or None if unknown."""
    override = os.environ.get("LENS_BUILD_MANIFEST", "").strip()
    candidates: list[Path] = []
    if override:
        candidates.append(Path(override))
    else:
        seen_dirs: set[Path] = set()
        for anchor in (Path(__file__).resolve(), Path(sys.executable).resolve()):
            cur = anchor.parent
            for _ in range(8):
                if cur in seen_dirs:
                    break
                seen_dirs.add(cur)
                candidates.append(cur / "build-manifest.json")
                if cur.parent == cur:
                    break
                cur = cur.parent

    for path in candidates:
        try:
            st = path.stat()
        except OSError:
            continue
        if not path.is_file():
            continue
        key = str(path)
        cached = _MANIFEST_CACHE.get(key)
        if cached is not None and cached[0] == st.st_mtime_ns:
            return cached[1]
        commit: str | None = None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            raw = data.get("lensCommit") if isinstance(data, dict) else None
            if isinstance(raw, str) and _HEX_OID_RE.fullmatch(raw.strip()):
                commit = raw.strip().lower()
        except (OSError, ValueError, TypeError):
            commit = None
        _MANIFEST_CACHE[key] = (st.st_mtime_ns, commit)
        return commit
    return None


def humanize_branch_title(branch: str, *, known_agent_names: Iterable[str] = ()) -> str:
    """Turn a branch name into words without its type prefix, ticket number, or trailing agent name."""
    text = (branch or "").strip()
    if not text:
        return ""
    prev = None
    while prev != text:
        prev = text
        text = _BRANCH_PREFIX_RE.sub("", text).strip("/")
    if not text:
        return ""

    tokens = [tok for tok in re.split(r"[-_/\s]+", text) if tok]
    # Drop leading ticket tokens (e.g. t2141, , T 2141).
    while tokens:
        if _TICKET_TOKEN_RE.fullmatch(tokens[0]):
            tokens.pop(0)
            continue
        if len(tokens) >= 2 and tokens[0].lower() == "t" and tokens[1].isdigit():
            tokens = tokens[2:]
            continue
        break
    # Drop trailing ticket tokens.
    while tokens and _TICKET_TOKEN_RE.fullmatch(tokens[-1]):
        tokens.pop()

    # Drop a trailing known agent name (never hardcoded; comes from live agents & board attribution).
    agent_tokens: set[str] = set()
    for raw_name in known_agent_names:
        clean = str(raw_name or "").strip().lower()
        if not clean:
            continue
        agent_tokens.add(clean)
        parts = [p for p in re.split(r"[-_\s]+", clean) if p]
        if len(parts) == 1:
            agent_tokens.add(parts[0])
    if len(tokens) >= 2 and tokens[-1].lower() in agent_tokens:
        tokens.pop()
    elif len(tokens) >= 3 and f"{tokens[-2].lower()}-{tokens[-1].lower()}" in agent_tokens:
        tokens = tokens[:-2]

    if not tokens:
        return ""
    words = " ".join(tokens)
    if words[0].islower():
        words = words[0].upper() + words[1:]
    return words


def clean_subject_title(subject: str) -> str:
    """Strip merge/conventional/ticket prefixes and trailing ticket refs from an unexplained subject."""
    text = (subject or "").strip()
    if not text:
        return ""
    prev = None
    while prev != text:
        prev = text
        text = _LEADING_PREFIX_RE.sub("", text).strip()
        text = _TRAILING_TICKET_RE.sub("", text).strip()
    if not text:
        return subject.strip()
    if text[0].islower():
        text = text[0].upper() + text[1:]
    return text


def _linked_repos(project_id: str, repo_filter: str | None = None) -> list[Any]:
    from lens.domains.projects.repo_commits import _repos

    try:
        return _repos(project_id, repo_filter) if project_id else []
    except ValueError:
        return []


def _active_project_ids() -> list[str]:
    from lens.domains.projects.action_items import _read_connection

    try:
        with _read_connection() as conn:
            rows = conn.execute(
                "SELECT id FROM projects WHERE COALESCE(status, 'active') != 'archived' ORDER BY id"
            ).fetchall()
        return [str(r[0]) for r in rows if r and r[0]]
    except Exception:
        return []


def _parse_cursor(cursor: str | None) -> tuple[int, str] | None:
    if not cursor:
        return None
    ts_s, sep, key = cursor.partition("|")
    if not sep or not ts_s.isdigit() or not key:
        raise ValueError("cursor is not valid")
    return int(ts_s), key


def _merge_sort_key(item: dict[str, Any]) -> tuple[int, str]:
    return (int(item.get("endedAt") or item.get("startedAt") or 0), str(item.get("oid") or ""))


def _branch_sort_key(item: dict[str, Any]) -> tuple[int, str]:
    return (int(item.get("startedAt") or 0), str(item.get("changeKey") or ""))


def _has_open_ticket(tickets: list[dict[str, Any]]) -> bool:
    return any(str(ticket.get("status") or "").lower() not in _CLOSED_TICKET_STATUSES for ticket in tickets)


def _has_review_ticket(tickets: list[dict[str, Any]]) -> bool:
    return any(str(ticket.get("status") or "").lower() in _REVIEW_TICKET_STATUSES for ticket in tickets)


def is_merge_historical(
    item: Mapping[str, Any],
    *,
    enabled_at: int,
    note_rec: Any,
    verdicts: list[Any],
    needs_you: list[dict[str, Any]],
) -> bool:
    """Classify a merge identically to the Changes page: historical (in History without a gate) or active."""
    has_activity = bool(verdicts or (note_rec and note_rec.gate_events) or needs_you)
    when = int(item.get("endedAt") or item.get("startedAt") or 0)
    return enabled_at > 0 and when < enabled_at and not has_activity


def effective_agents_and_makers(
    attr: Mapping[str, Any],
    note_rec: Any,
    *,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Return ``(agents, makers)`` with an explicit builder choice taking priority over derived attribution."""
    chosen_id = str(getattr(note_rec, "builder_id", "") or "").strip() if note_rec is not None else ""
    if chosen_id:
        live_map = live_agents or {}
        live_entry = live_map.get(chosen_id)
        if live_entry is not None:
            name, seed = live_entry
            clean_name = (name or "").strip() or "An agent"
            clean_seed = (seed or "").strip() or clean_name
        else:
            stored_name = str(getattr(note_rec, "builder_name", "") or "").strip()
            clean_name = _safe_user_label(stored_name, chosen_id, live_agents=live_map) or "An agent"
            clean_seed = clean_name if clean_name not in ("You", "An agent") else ""
        return (
            [{"id": chosen_id, "name": clean_name, "avatarSeed": clean_seed}],
            [clean_name],
        )
    return list(attr.get("agents") or ()), list(attr.get("makers") or ())


def change_review_participants(
    attr: Mapping[str, Any],
    note_rec: Any,
    *,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> tuple[str | None, str | None, list[str], list[str]]:
    """Return ``(reviewer_id, reviewer_name, builder_ids, builder_names)`` for one change."""
    note_wire = note_to_wire(note_rec)
    ticket_rev_id, ticket_rev_name, _ = _resolve_ticket_reviewer(list(attr.get("tickets") or ()))
    has_note_reviewer = bool(note_wire["reviewerId"] or note_wire["reviewerName"])
    rev_id = note_wire["reviewerId"] if has_note_reviewer else ticket_rev_id
    rev_name = note_wire["reviewerName"] if has_note_reviewer else ticket_rev_name
    if rev_id == "operator" and not rev_name:
        rev_name = "You"
    if rev_id and rev_id != "operator" and live_agents and rev_id in live_agents:
        if not rev_name or rev_name == "An agent" or is_opaque_agent_id(rev_name):
            rev_name = live_agents[rev_id][0]
    if rev_name or rev_id:
        rev_name = _safe_user_label(rev_name, rev_id, live_agents=live_agents)

    builder_ids: list[str] = []
    builder_names: list[str] = []
    chosen_builder_id = str(getattr(note_rec, "builder_id", "") or "").strip() if note_rec is not None else ""
    if chosen_builder_id:
        builder_ids.append(chosen_builder_id)
        return rev_id, rev_name, builder_ids, builder_names

    for agent in attr.get("agents") or ():
        aid = str(agent.get("id") or "").strip()
        aname = str(agent.get("name") or "").strip()
        # Keep IDs separate from legacy label-only records so display labels never shadow distinct IDs.
        if aid and (is_opaque_agent_id(aid) or (live_agents and aid in live_agents) or (aname and aid.casefold() != aname.casefold())):
            if aid not in builder_ids:
                builder_ids.append(aid)
        elif aname and aname != "?" and not is_opaque_agent_id(aname) and aname.lower() not in builder_names:
            builder_names.append(aname.lower())
        elif aid and aid != "?" and not is_opaque_agent_id(aid) and aid.lower() not in builder_names:
            builder_names.append(aid.lower())
    if note_rec and getattr(note_rec, "builder_note_by", None):
        bid = str(note_rec.builder_note_by).strip()
        bname = str(getattr(note_rec, "builder_note_by_name", "") or "").strip()
        if bid and (is_opaque_agent_id(bid) or (live_agents and bid in live_agents) or (bname and bid.casefold() != bname.casefold())):
            if bid not in builder_ids:
                builder_ids.append(bid)
        elif bname and not is_opaque_agent_id(bname) and bname.lower() not in builder_names:
            builder_names.append(bname.lower())
        elif bid and not is_opaque_agent_id(bid) and bid.lower() not in builder_names:
            builder_names.append(bid.lower())
    return rev_id, rev_name, builder_ids, builder_names


def classify_branch_stage(
    item: Mapping[str, Any],
    *,
    enabled_at: int,
    attribution: AttributionIndex,
    note_rec: Any,
    verdicts: list[Any],
    needs_you: list[dict[str, Any]],
) -> str:
    """Classify an unmerged branch identically to the Changes page: ``older``, ``in_progress``, or ``review``."""
    extra = note_rec.extra_tickets if note_rec else ()
    attr = attribution.resolve(oid=item.get("oid"), branch=item.get("branch"), extra_refs=extra)
    moved_since = enabled_at <= 0 or int(item.get("startedAt") or 0) >= enabled_at
    has_activity = bool(verdicts or (note_rec and note_rec.gate_events) or needs_you)
    if not (moved_since or _has_open_ticket(attr["tickets"]) or has_activity):
        return "older"
    note_wire = note_to_wire(note_rec)
    ticket_rev_id, ticket_rev_name, _ = _resolve_ticket_reviewer(attr["tickets"])
    ready = (
        _has_review_ticket(attr["tickets"])
        or bool(note_wire["explained"])
        or bool(note_wire["readyForReview"])
        or bool(ticket_rev_id or ticket_rev_name or note_wire["reviewerId"] or note_wire["reviewerName"])
        or has_activity
    )
    return "review" if ready else "in_progress"


def _to_epoch_ms(value: float | int | None) -> int:
    if value is None:
        return 0
    num = float(value)
    if num <= 0:
        return 0
    return int(round(num * 1000)) if num < 1e11 else int(round(num))


def _parse_change_key(change_key: str) -> tuple[str, str, str]:
    parts = change_key.split(":", 2)
    if len(parts) != 3 or parts[1] not in ("merge", "branch", "commit") or not parts[0] or not parts[2]:
        raise ValueError("changeKey is not valid")
    return parts[0], parts[1], parts[2]


def format_change_link(project_id: str, change_key: str) -> str:
    """Build the canonical ``lens://project/<projectId>/change/<repoId>/<kind>/<target>`` URI."""
    clean_proj = (project_id or "").strip()
    if not clean_proj or "/" in clean_proj:
        raise ValueError("projectId is not valid")
    repo_id, kind, target = _parse_change_key(change_key)
    return f"lens://project/{clean_proj}/change/{repo_id}/{kind}/{target}"


def parse_change_link(link: str | None) -> tuple[str, str] | None:
    """Parse ``lens://project/<projectId>/change/<repoId>/<kind>/<target>`` -> ``(projectId, changeKey)``."""
    raw = (link or "").strip()
    prefix = "lens://project/"
    if not raw.lower().startswith(prefix) or "?" in raw or "#" in raw:
        return None
    rest = raw[len(prefix):]
    parts = rest.split("/", 4)
    if len(parts) != 5:
        return None
    project_id, segment, repo_id, kind, target = parts
    if segment != "change" or kind not in ("branch", "merge", "commit"):
        return None
    if not project_id or not repo_id or not target:
        return None
    if ".." in target.split("/"):
        return None
    return project_id, f"{repo_id}:{kind}:{target}"


def find_change_link_in_text(text: str | None) -> tuple[str, str] | None:
    """Find the first valid canonical change URI inside prose (for example decision context)."""
    if not text:
        return None
    for match in _CHANGE_URI_IN_TEXT_RE.finditer(text):
        candidate = match.group(0).rstrip(".,;:!?]}")
        parsed = parse_change_link(candidate)
        if parsed is not None:
            return parsed
    return None


def _safe_user_label(
    name: str | None,
    actor_id: str | None = None,
    *,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> str | None:
    """Resolve an opaque id via live agents if known, or replace it with ``An agent``."""
    clean_name = (name or "").strip()
    clean_id = (actor_id or "").strip()
    if clean_id == "operator":
        return "You"
    if clean_name and not is_opaque_agent_id(clean_name):
        return clean_name
    live_map = live_agents or {}
    for candidate in (clean_id, clean_name):
        if candidate and candidate in live_map:
            live_name = str(live_map[candidate][0] or "").strip()
            if live_name and not is_opaque_agent_id(live_name):
                return live_name
    if clean_name or clean_id:
        return "An agent"
    return None


def _resolve_ticket_reviewer(
    tickets: list[dict[str, Any]],
) -> tuple[str | None, str | None, str | None]:
    """Return ``(reviewerId, reviewerName, reviewerAvatarSeed)`` from the linked ticket's active review."""
    in_review_tickets = [t for t in tickets if str(t.get("status") or "").lower() in _REVIEW_TICKET_STATUSES]
    for ticket in in_review_tickets:
        rev_id = ticket.get("reviewerId")
        rev_name = ticket.get("reviewerName")
        rev_seed = ticket.get("reviewerAvatarSeed")
        if rev_id or rev_name:
            return (
                str(rev_id) if rev_id else None,
                str(rev_name) if rev_name else None,
                str(rev_seed) if rev_seed else None,
            )
    if in_review_tickets:
        return None, None, None
    for ticket in tickets:
        rev_id = ticket.get("reviewerId")
        rev_name = ticket.get("reviewerName")
        rev_seed = ticket.get("reviewerAvatarSeed")
        if rev_id or rev_name:
            return (
                str(rev_id) if rev_id else None,
                str(rev_name) if rev_name else None,
                str(rev_seed) if rev_seed else None,
            )
    return None, None, None


def _commit_matches(candidate: str, commits: set[str]) -> bool:
    low = candidate.strip().lower()
    if len(low) < 7:
        return False
    if low in commits:
        return True
    return any(c.startswith(low) or low.startswith(c) for c in commits)


class ChangesService:
    """Combines read-only git data, known attribution, builds, and stored annotations."""

    def __init__(self, store: ChangesStore, entries: Entries) -> None:
        self.store = store
        self.entries = entries
        self.reader = GitChangesReader(lambda: [oid for oid in (read_installed_lens_commit(),) if oid])
        self.watcher = GitRefWatcher(self._on_repo_refs_changed)
        self._last_needs_you: dict[str, dict[str, list[dict[str, Any]]]] = {}
        self._on_refs_callbacks: list[Any] = []

    def register_refs_callback(self, callback: Any) -> None:
        if callback not in self._on_refs_callbacks:
            self._on_refs_callbacks.append(callback)

    def _on_repo_refs_changed(self, repo_real: str, project_ids: set[str]) -> None:
        self.reader.invalidate(repo_real)
        for project_id in sorted(project_ids):
            self.store.publish_repo_refresh(project_id, repo_real)
            for cb in list(self._on_refs_callbacks):
                try:
                    cb(project_id, repo_real)
                except Exception as exc:
                    logger.warning("Ref-change callback failed for %s: %s", project_id, exc)

    def notify_entry_changed(self, project_id: str) -> None:
        if project_id:
            self.store.publish_repo_refresh(project_id, "")

    def notify_all_projects_changed(self) -> None:
        for pid in _active_project_ids():
            if _linked_repos(pid):
                self.store.publish_repo_refresh(pid, "")

    def unwatch_project(self, project_id: str) -> None:
        self.watcher.unwatch_project(project_id)

    def close(self) -> None:
        self.watcher.close()
        self.reader.clear()
        self._last_needs_you.clear()

    def _builds_by_item(
        self,
        item_ids: set[str],
        *,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, list[dict[str, Any]]]:
        from lens.domains.projects._agent_identity import (
            is_durable_agent_id,
            resolve_agent_display_names_batch,
        )
        from lens.domains.projects.action_items import _read_connection

        now = self.entries.now_ms()
        out: dict[str, list[dict[str, Any]]] = {}
        durable_ids: set[str] = set()
        for item_id in item_ids:
            if not item_id:
                continue
            rows = self.entries.of(item_id)
            if rows:
                wires = [as_wire(entry, now) for entry in rows]
                for wire in wires:
                    by_name = str(wire.get("byName") or "")
                    if is_durable_agent_id(by_name) or is_opaque_agent_id(by_name):
                        durable_ids.add(by_name)
                out[item_id] = wires
        if durable_ids:
            live_map = live_agents or {}
            unresolved = [aid for aid in durable_ids if aid not in live_map]
            resolved: dict[str, str] = {}
            if unresolved:
                with _read_connection() as conn:
                    resolved = resolve_agent_display_names_batch(conn, unresolved)
            for wires in out.values():
                for wire in wires:
                    by_name = str(wire.get("byName") or "")
                    if by_name in live_map:
                        wire["byName"] = live_map[by_name][0]
                    elif by_name in resolved:
                        wire["byName"] = resolved[by_name]
                    elif is_durable_agent_id(by_name) or is_opaque_agent_id(by_name):
                        wire["byName"] = "An agent"
        return out

    @staticmethod
    def _match_builds(
        change: dict[str, Any],
        tickets: list[dict[str, Any]],
        builds_by_item: dict[str, list[dict[str, Any]]],
    ) -> list[dict[str, Any]]:
        change_oids: set[str] = set()
        for candidate in (
            change.get("oid"),
            change.get("headOid"),
            change.get("branchTipOid"),
            *(change.get("commitOids") or ()),
        ):
            if isinstance(candidate, str):
                low = candidate.strip().lower()
                if len(low) >= 7:
                    change_oids.add(low)
        matched: dict[str, dict[str, Any]] = {}
        for ticket in tickets:
            item_id = str(ticket.get("itemId") or "")
            for entry in builds_by_item.get(item_id, ()):
                commit = str(entry.get("commit") or "").strip().lower()
                if commit and change_oids:
                    if _commit_matches(commit, change_oids):
                        matched[entry["id"]] = entry
                elif not commit:
                    matched[entry["id"]] = entry
        return sorted(matched.values(), key=lambda row: row["startedAt"], reverse=True)

    def _open_needs_you_by_change(
        self,
        project_id: str,
        *,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, list[dict[str, Any]]]:
        """Read open Needs-you items linked to changes in this project (no second store)."""
        if not project_id:
            return {}
        try:
            from lens.domains.projects.needs_you import needs_you_list_sync
            from lens.schemas import NeedsYouListArgs

            result = needs_you_list_sync(NeedsYouListArgs(project_id=project_id, include_resolved=False, limit=500))
        except Exception as exc:
            logger.warning(
                "Could not read open Needs-you items for project %s; keeping last known state: %s",
                project_id,
                exc,
            )
            cached = self._last_needs_you.get(project_id, {})
            return {k: [dict(entry) for entry in v] for k, v in cached.items()}

        live_map = live_agents or {}
        matched_items: list[tuple[str, Any]] = []
        opaque_ids: set[str] = set()
        for item in result.items:
            if item.status != "open":
                continue
            matched_key: str | None = None
            candidates: list[str | None] = [item.link]
            if item.conversation is not None and item.conversation.link:
                candidates.append(item.conversation.link)
            if item.action is not None and item.action.link:
                candidates.append(item.action.link)
            for candidate_link in candidates:
                parsed = parse_change_link(candidate_link)
                if parsed is not None and parsed[0] == project_id:
                    matched_key = parsed[1]
                    break
            if matched_key is None:
                for text_candidate in (
                    item.decision.context if item.decision is not None else None,
                    item.detail,
                ):
                    parsed = find_change_link_in_text(text_candidate)
                    if parsed is not None and parsed[0] == project_id:
                        matched_key = parsed[1]
                        break
            if matched_key is None and isinstance(item.metadata, dict):
                raw_ck = item.metadata.get("changeKey")
                if isinstance(raw_ck, str) and raw_ck.strip():
                    matched_key = raw_ck.strip()
            if not matched_key:
                continue
            matched_items.append((matched_key, item))
            aid = str(item.agent_id or "").strip()
            aname = str(item.agent_name or "").strip()
            if aid and aid not in live_map and is_opaque_agent_id(aid):
                opaque_ids.add(aid)
            if aname and aname not in live_map and is_opaque_agent_id(aname):
                opaque_ids.add(aname)

        resolved_names: dict[str, str] = {}
        if opaque_ids:
            try:
                from lens.domains.projects._agent_identity import resolve_agent_display_names_batch
                from lens.domains.projects.action_items import _read_connection

                with _read_connection() as conn:
                    resolved_names = resolve_agent_display_names_batch(
                        conn, list(opaque_ids), project_id=project_id
                    )
            except Exception as exc:
                logger.warning("Could not resolve agent names for Needs-you items: %s", exc)

        by_change: dict[str, list[dict[str, Any]]] = {}
        for matched_key, item in matched_items:
            agent_id = str(item.agent_id or "").strip()
            raw_name = str(item.agent_name or "").strip()
            agent_name = ""
            avatar_seed = ""
            if agent_id in live_map:
                agent_name, avatar_seed = live_map[agent_id]
            elif raw_name in live_map:
                agent_name, avatar_seed = live_map[raw_name]
            else:
                agent_name = (
                    resolved_names.get(agent_id)
                    or resolved_names.get(raw_name)
                    or (raw_name if raw_name and not is_opaque_agent_id(raw_name) else "")
                )
                if agent_name:
                    for name, seed in live_map.values():
                        if name == agent_name and seed:
                            avatar_seed = seed
                            break
            if not agent_name or is_opaque_agent_id(agent_name):
                agent_name = "An agent"
                avatar_seed = ""
            elif not avatar_seed:
                avatar_seed = agent_name

            decision_wire: dict[str, Any] | None = None
            if item.decision is not None:
                rec_key = item.decision.recommended_key
                decision_wire = {
                    "id": item.decision.id,
                    "ref": item.decision.ref,
                    "options": [
                        {
                            "key": opt.key,
                            "label": opt.label,
                            "description": opt.description or "",
                            "recommended": bool(rec_key and opt.key == rec_key),
                        }
                        for opt in (item.decision.options or ())
                    ],
                    "recommendedKey": rec_key,
                    "recommendation": item.decision.recommendation or "",
                    "revision": int(item.decision.revision),
                }

            wire: dict[str, Any] = {
                "id": item.id,
                "type": item.type,
                "reason": item.reason,
                "detail": item.detail or "",
                "agentId": agent_id,
                "agentName": agent_name,
                "avatarSeed": avatar_seed,
                "link": item.link or "",
                "createdAt": _to_epoch_ms(item.created_at),
                "decisionRef": item.decision.ref if item.decision is not None else None,
                "decision": decision_wire,
            }
            by_change.setdefault(matched_key, []).append(wire)
        self._last_needs_you[project_id] = {k: [dict(entry) for entry in v] for k, v in by_change.items()}
        return by_change

    def _enrich_change(
        self,
        raw_change: dict[str, Any],
        *,
        gates: list[dict[str, str]],
        enabled_at: int,
        attribution: AttributionIndex,
        notes: dict[str, Any],
        verdicts_by_change: dict[str, list[Any]],
        builds_by_item: dict[str, list[dict[str, Any]]],
        needs_you_by_change: Mapping[str, list[dict[str, Any]]] | None = None,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
        force_historical: bool = False,
    ) -> dict[str, Any]:
        change_key = raw_change["changeKey"]
        note_rec = notes.get(change_key)
        note_wire = note_to_wire(note_rec)
        attr = attribution.resolve(
            oid=raw_change.get("oid"),
            tip_oid=raw_change.get("branchTipOid"),
            commit_oids=raw_change.get("commitOids") or (),
            own_oids=raw_change.get("ownCommitOids"),
            branch=raw_change.get("branch"),
            subject=raw_change.get("subject"),
            extra_refs=note_wire["extraTickets"],
        )
        verdict_list = [verdict_to_wire(v) for v in verdicts_by_change.get(change_key, ())]
        for v in verdict_list:
            safe_v = _safe_user_label(v.get("actorName"), v.get("actorId"), live_agents=live_agents)
            if safe_v:
                v["actorName"] = safe_v
        builds = self._match_builds(raw_change, attr["tickets"], builds_by_item)
        needs_you_items = list((needs_you_by_change or {}).get(change_key, ()))

        has_gate_activity = bool(verdict_list or note_wire["gateEvents"] or needs_you_items)
        when = int(
            (raw_change.get("endedAt") or raw_change.get("startedAt") or 0)
            if raw_change.get("merged")
            else (raw_change.get("startedAt") or 0)
        )
        if force_historical:
            is_historical = True
        elif raw_change.get("merged"):
            is_historical = is_merge_historical(
                raw_change,
                enabled_at=enabled_at,
                note_rec=note_rec,
                verdicts=verdict_list,
                needs_you=needs_you_items,
            )
        else:
            is_historical = (
                enabled_at > 0
                and when < enabled_at
                and not _has_open_ticket(attr["tickets"])
                and not has_gate_activity
            )

        effective_agents, effective_makers = effective_agents_and_makers(
            attr, note_rec, live_agents=live_agents
        )

        # An active unmerged branch enters Review only when its ticket is in review,
        # the maker explained or handed it over, a reviewer is named, or gate activity exists.
        ticket_rev_id, ticket_rev_name, ticket_rev_seed = _resolve_ticket_reviewer(attr["tickets"])
        effective_rev_id, effective_rev_name, builder_ids, builder_names = change_review_participants(
            attr, note_rec, live_agents=live_agents
        )
        effective_rev_seed = None if note_wire["reviewerChosen"] else ticket_rev_seed
        if not effective_rev_seed and effective_rev_id and effective_rev_id != "operator" and live_agents:
            live_entry = live_agents.get(effective_rev_id)
            if live_entry:
                effective_rev_seed = live_entry[1] or live_entry[0]
        if not effective_rev_seed and effective_rev_name and effective_rev_name not in ("You", "An agent") and live_agents:
            for name, seed in live_agents.values():
                if name == effective_rev_name and seed:
                    effective_rev_seed = seed
                    break
        if effective_rev_seed and is_opaque_agent_id(effective_rev_seed):
            effective_rev_seed = None

        expected_tip = (
            (str(raw_change.get("branchTipOid") or raw_change.get("oid") or "").strip().lower() or None)
            if raw_change.get("kind") == "branch"
            else None
        )
        for v in verdict_list:
            if v["verdict"] in ("pass", "stop"):
                counts = verdict_counts_for_review(
                    v,
                    reviewer_id=effective_rev_id,
                    reviewer_name=effective_rev_name,
                    builder_ids=builder_ids,
                    builder_names=builder_names,
                    live_agents=live_agents,
                )
                if not counts:
                    v["fromBefore"] = True
                elif (
                    v["verdict"] == "pass"
                    and expected_tip
                    and (str(v.get("commitOid") or "").strip().lower() or "") != expected_tip
                ):
                    v["fromBefore"] = True

        branch_ready_for_review = (
            bool(raw_change.get("merged"))
            or _has_review_ticket(attr["tickets"])
            or bool(note_wire["explained"])
            or bool(note_wire["readyForReview"])
            or bool(effective_rev_id or effective_rev_name)
            or has_gate_activity
        )
        in_progress = not is_historical and not raw_change.get("merged") and not branch_ready_for_review

        merge_effects = note_wire.get("mergeCloseEffects")
        merged_while_stopped = bool(
            raw_change.get("merged")
            and isinstance(merge_effects, dict)
            and merge_effects.get("stopped")
        )
        gate_state = (
            None
            if (is_historical or in_progress)
            else evaluate_gate(
                gates,
                verdicts=verdict_list,
                builds=builds,
                proofs=note_wire["proofs"],
                gate_events=note_wire["gateEvents"],
                makers=effective_makers,
                merged=bool(raw_change.get("merged")),
                merged_while_stopped=merged_while_stopped,
                reviewer_id=effective_rev_id,
                reviewer_name=effective_rev_name,
                needs_you=needs_you_items,
                builder_ids=builder_ids,
                builder_names=builder_names,
                live_agents=live_agents,
                expected_tip_oid=expected_tip,
            )
        )
        if gate_state is not None:
            turn_name = str(gate_state.get("turn") or "")
            turn_seed: str | None = None
            if turn_name and turn_name != "You":
                if effective_rev_seed and effective_rev_name == turn_name:
                    turn_seed = effective_rev_seed
                if not turn_seed and effective_rev_id and live_agents and effective_rev_id in live_agents and live_agents[effective_rev_id][0] == turn_name:
                    turn_seed = live_agents[effective_rev_id][1]
                if not turn_seed:
                    for agent in effective_agents:
                        if agent.get("name") == turn_name and agent.get("avatarSeed"):
                            turn_seed = str(agent["avatarSeed"])
                            break
                if not turn_seed and live_agents:
                    for name, seed in live_agents.values():
                        if name == turn_name and seed:
                            turn_seed = seed
                            break
            gate_state["turnAvatarSeed"] = turn_seed
        if note_wire["title"]:
            title = note_wire["title"]
        elif not raw_change.get("merged") and raw_change.get("branch"):
            title = (
                humanize_branch_title(
                    str(raw_change["branch"]),
                    known_agent_names=attribution.known_agent_names,
                )
                or clean_subject_title(raw_change["subject"])
            )
        else:
            title = clean_subject_title(raw_change["subject"])
        wire_base = {k: v for k, v in raw_change.items() if k not in ("commitOids", "ownCommitOids")}
        return {
            **wire_base,
            "title": title,
            "historical": is_historical,
            "inProgress": in_progress,
            "readyForReview": note_wire["readyForReview"],
            "builderChosen": note_wire["builderChosen"],
            "reviewerChosen": note_wire["reviewerChosen"],
            "reviewerId": effective_rev_id,
            "reviewerName": effective_rev_name,
            "reviewerAvatarSeed": effective_rev_seed,
            "agents": effective_agents,
            "makers": effective_makers,
            "tickets": attr["tickets"],
            "explained": note_wire["explained"],
            "summary": note_wire["summary"],
            "explanation": note_wire["explanation"],
            "before": note_wire["before"],
            "now": note_wire["now"],
            "implications": note_wire["implications"],
            "steps": note_wire["steps"],
            "proofs": note_wire["proofs"],
            "importance": note_wire["importance"],
            "tag": note_wire["tag"],
            "tagReason": note_wire["tagReason"],
            "tags": note_wire["tags"],
            "builderNote": note_wire["builderNote"],
            "builderNoteBy": note_wire["builderNoteBy"],
            "builderNoteByName": _safe_user_label(
                note_wire["builderNoteByName"], note_wire["builderNoteBy"], live_agents=live_agents
            ),
            "writtenBy": note_wire["writtenBy"],
            "writtenByName": _safe_user_label(
                note_wire["writtenByName"], note_wire["writtenBy"], live_agents=live_agents
            ),
            "verdicts": verdict_list,
            "builds": builds,
            "needsYou": needs_you_items,
            "gateEvents": note_wire["gateEvents"],
            "mergeCloseEffects": merge_effects,
            "gate": gate_state,
        }

    def build_review_message_addition(self, context: dict[str, Any]) -> str | None:
        """Build the single Git Manager review-message addendum when a ticket enters review.

        Called only while Git Manager is active (registered on board hooks). Names the linked
        change, the ticket, and the fields the reviewer fills in — no standing instructions.
        When the ticket itself has no project, locates the change and project from linked repos.
        """
        project_id = str(context.get("projectId") or "").strip()
        item_id = str(context.get("itemId") or "").strip()
        item_ref = str(context.get("itemRef") or "").strip()
        if not item_id:
            return None

        ref_num: int | None = None
        m = re.fullmatch(r"T-([1-9]\d{0,15})", item_ref)
        if m:
            ref_num = int(m.group(1))
        else:
            from lens.domains.projects.action_items import _read_connection

            with _read_connection() as conn:
                row = conn.execute(
                    "SELECT ref_number FROM action_items WHERE id = ?",
                    (item_id,),
                ).fetchone()
            if row and row[0] is not None:
                ref_num = int(row[0])
                item_ref = f"T-{ref_num}"
        if ref_num is None:
            return None

        def _find_in_project(cand_project_id: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]], bool]:
            repos = _linked_repos(cand_project_id)
            if not repos:
                return [], [], False
            config = self.store.ensure_config(cand_project_id)
            attribution = load_project_attribution(cand_project_id)
            linked_shas, linked_branches = attribution.refs_for_ticket(item_id, item_ref)
            found_branches: list[dict[str, Any]] = []
            found_merges: list[dict[str, Any]] = []
            for repo in repos:
                label = repo.label or os.path.basename(repo.real)
                line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
                try:
                    found = self.reader.find_ticket_changes(
                        repo.id,
                        label,
                        repo.real,
                        ref_number=ref_num,
                        linked_shas=linked_shas,
                        linked_branches=linked_branches,
                        line_ref=line_cfg.get("ref") if isinstance(line_cfg, dict) else None,
                        line_oid=line_cfg.get("oid") if isinstance(line_cfg, dict) else None,
                    )
                except ValueError:
                    continue
                found_branches.extend(found["branches"])
                found_merges.extend(found["merges"])
            found_branches.sort(key=_branch_sort_key, reverse=True)
            found_merges.sort(key=_merge_sort_key, reverse=True)
            return found_branches, found_merges, True

        resolved_project_id = project_id
        primary: dict[str, Any] | None = None
        if project_id:
            branches, merges, has_repos = _find_in_project(project_id)
            if not has_repos:
                return None
            primary = branches[0] if branches else (merges[0] if merges else None)
        else:
            for cand_pid in _active_project_ids():
                branches, merges, has_repos = _find_in_project(cand_pid)
                if not has_repos:
                    continue
                candidate = branches[0] if branches else (merges[0] if merges else None)
                if candidate is not None:
                    resolved_project_id = cand_pid
                    primary = candidate
                    break
            if primary is None:
                return None

        lines: list[str] = []
        if primary is not None:
            ck = str(primary["changeKey"])
            change_link = format_change_link(resolved_project_id, ck)
            where = (
                f"branch {primary['branch']}"
                if primary.get("branch")
                else f"commit {primary.get('shortOid') or str(primary.get('oid') or '')[:8]}"
            )
            lines.append(
                f"Change ({item_ref}, {where}): {change_link} (changeKey: {ck}, projectId: {resolved_project_id})"
            )
        else:
            lines.append(
                f"Change ({item_ref}, projectId: {resolved_project_id}): use activity__changes_list to find the branch or merge."
            )

        lines.append(
            "Fill in title, summary, before, now, importance (critical, normal, or light), and tags "
            "with activity__change_explain, then record pass or stop with activity__change_verdict "
            "(pass requires all six fields; stop requires a comment or reason)."
        )
        if primary is not None:
            change_link = format_change_link(resolved_project_id, str(primary["changeKey"]))
            lines.append(
                f"If something needs the operator's judgement, ask through Needs you "
                f"(action_board__request_attention) with link: {change_link}"
            )
        else:
            lines.append(
                "If something needs the operator's judgement, ask through Needs you "
                "(action_board__request_attention) linked to the change."
            )
        return "\n".join(lines)

    def list_changes(
        self,
        project_id: str,
        *,
        repo_id: str | None = None,
        limit: int = DEFAULT_PAGE_LIMIT,
        merges_cursor: str | None = None,
        branches_cursor: str | None = None,
        include_unmerged: bool = True,
        include_older_branches: bool = False,
        older_branches_cursor: str | None = None,
        watch: bool = False,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        bounded = max(1, min(MAX_PAGE_LIMIT, int(limit)))
        parsed_merges_cursor = _parse_cursor(merges_cursor)
        parsed_branches_cursor = _parse_cursor(branches_cursor)
        parsed_older_cursor = _parse_cursor(older_branches_cursor)
        before_ts = (parsed_merges_cursor[0] // 1000) if parsed_merges_cursor else None
        merge_fetch_limit = min(MAX_PAGE_LIMIT, bounded + 16) if parsed_merges_cursor else bounded

        config = self.store.ensure_config(project_id)
        enabled_at = int(config.enabled_at or 0)
        merge_close_since = int(config.merge_close_since or 0)
        repos = _linked_repos(project_id, repo_id)
        gates = self.store.get_gates(project_id)
        if not repos:
            return {
                "projectId": project_id,
                "enabledAt": enabled_at,
                "mergeCloseSince": merge_close_since,
                "live": self.watcher.supported,
                "gates": gates,
                "repos": [],
                "merges": [],
                "totalMerges": 0,
                "branches": [],
                "totalBranches": 0,
                "totalInProgress": 0,
                "olderBranchesCount": 0,
            }

        repo_summaries: list[dict[str, Any]] = []
        raw_merges: list[dict[str, Any]] = []
        raw_branches: list[dict[str, Any]] = []
        any_more_merges = False
        total_merges: int | None = 0 if parsed_merges_cursor is None else None
        watched_results: list[bool] = []

        for repo in repos:
            label = repo.label or os.path.basename(repo.real)
            line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
            line_ref = line_cfg.get("ref") if isinstance(line_cfg, dict) else None
            line_oid = line_cfg.get("oid") if isinstance(line_cfg, dict) else None
            data = self.reader.list_repo_changes(
                repo.id,
                label,
                repo.real,
                limit=merge_fetch_limit,
                before_ts=before_ts,
                include_unmerged=include_unmerged or include_older_branches,
                line_ref=line_ref,
                line_oid=line_oid,
            )
            repo_meta = data["repo"]
            if watch:
                watched_results.append(
                    self.watcher.watch_repo(project_id, repo_meta["real"], repo_meta["gitDir"], repo_meta["commonDir"])
                )
            repo_summaries.append({
                "id": repo_meta["id"],
                "label": repo_meta["label"],
                "defaultBranch": repo_meta["defaultBranch"],
                "lineRef": repo_meta["lineRef"],
                "lineOid": repo_meta["lineOid"],
                "lineConfigured": bool(line_ref or line_oid),
            })
            any_more_merges = any_more_merges or bool(data["hasMoreMerges"])
            if total_merges is not None and isinstance(data.get("totalMerges"), int):
                total_merges += int(data["totalMerges"])
            raw_merges.extend(data["merges"])
            raw_branches.extend(data["unmerged"])

        live = all(watched_results) if watch else self.watcher.supported

        if parsed_merges_cursor is not None:
            raw_merges = [item for item in raw_merges if _merge_sort_key(item) < parsed_merges_cursor]
        raw_merges.sort(key=_merge_sort_key, reverse=True)
        has_more_merges = any_more_merges or len(raw_merges) > bounded
        page_merges = raw_merges[:bounded]

        attribution = load_project_attribution(project_id, live_agents=live_agents)
        notes = self.store.list_notes(project_id)
        verdicts_by_change = self.store.list_verdicts(project_id)
        needs_you_by_change = self._open_needs_you_by_change(project_id, live_agents=live_agents)

        active_branches: list[dict[str, Any]] = []
        older_branches: list[dict[str, Any]] = []
        total_in_progress = 0
        for item in raw_branches:
            change_key = item["changeKey"]
            stage = classify_branch_stage(
                item,
                enabled_at=enabled_at,
                attribution=attribution,
                note_rec=notes.get(change_key),
                verdicts=verdicts_by_change.get(change_key, []),
                needs_you=needs_you_by_change.get(change_key, []),
            )
            if stage == "older":
                older_branches.append(item)
            else:
                active_branches.append(item)
                if stage == "in_progress":
                    total_in_progress += 1

        active_branches.sort(key=_branch_sort_key, reverse=True)
        total_active_branches = len(active_branches)
        if parsed_branches_cursor is not None:
            active_branches = [item for item in active_branches if _branch_sort_key(item) < parsed_branches_cursor]
        has_more_branches = len(active_branches) > bounded
        page_branches = active_branches[:bounded] if include_unmerged else []

        older_branches.sort(key=_branch_sort_key, reverse=True)
        older_branches_count = len(older_branches)
        page_older: list[dict[str, Any]] = []
        has_more_older = False
        if include_older_branches:
            filtered_older = (
                [item for item in older_branches if _branch_sort_key(item) < parsed_older_cursor]
                if parsed_older_cursor is not None
                else older_branches
            )
            has_more_older = len(filtered_older) > bounded
            page_older = filtered_older[:bounded]

        ticket_item_ids: set[str] = set()
        for item in (*page_merges, *page_branches, *page_older):
            note_rec = notes.get(item["changeKey"])
            extra = note_rec.extra_tickets if note_rec else ()
            attr = attribution.resolve(
                oid=item.get("oid"),
                tip_oid=item.get("branchTipOid"),
                commit_oids=item.get("commitOids") or (),
                own_oids=item.get("ownCommitOids"),
                branch=item.get("branch"),
                subject=item.get("subject"),
                extra_refs=extra,
            )
            for ticket in attr["tickets"]:
                if ticket["itemId"]:
                    ticket_item_ids.add(ticket["itemId"])
        builds_by_item = self._builds_by_item(ticket_item_ids, live_agents=live_agents)

        enriched_merges = [
            self._enrich_change(
                item,
                gates=gates,
                enabled_at=enabled_at,
                attribution=attribution,
                notes=notes,
                verdicts_by_change=verdicts_by_change,
                builds_by_item=builds_by_item,
                needs_you_by_change=needs_you_by_change,
                live_agents=live_agents,
            )
            for item in page_merges
        ]
        enriched_branches = [
            self._enrich_change(
                item,
                gates=gates,
                enabled_at=enabled_at,
                attribution=attribution,
                notes=notes,
                verdicts_by_change=verdicts_by_change,
                builds_by_item=builds_by_item,
                needs_you_by_change=needs_you_by_change,
                live_agents=live_agents,
            )
            for item in page_branches
        ]

        out: dict[str, Any] = {
            "projectId": project_id,
            "enabledAt": enabled_at,
            "mergeCloseSince": merge_close_since,
            "live": live,
            "gates": gates,
            "repos": repo_summaries,
            "merges": enriched_merges,
            "branches": enriched_branches,
            "totalBranches": total_active_branches,
            "totalInProgress": total_in_progress,
            "olderBranchesCount": older_branches_count,
        }
        if total_merges is not None:
            out["totalMerges"] = total_merges
        if has_more_merges and page_merges:
            tail = page_merges[-1]
            ts, oid = _merge_sort_key(tail)
            out["mergesNextCursor"] = f"{ts}|{oid}"
        if include_unmerged and has_more_branches and page_branches:
            tail = page_branches[-1]
            ts, key = _branch_sort_key(tail)
            out["branchesNextCursor"] = f"{ts}|{key}"
        if include_older_branches:
            out["olderBranches"] = [
                self._enrich_change(
                    item,
                    gates=gates,
                    enabled_at=enabled_at,
                    attribution=attribution,
                    notes=notes,
                    verdicts_by_change=verdicts_by_change,
                    builds_by_item=builds_by_item,
                    needs_you_by_change=needs_you_by_change,
                    live_agents=live_agents,
                    force_historical=True,
                )
                for item in page_older
            ]
            if has_more_older and page_older:
                tail = page_older[-1]
                ts, key = _branch_sort_key(tail)
                out["olderBranchesNextCursor"] = f"{ts}|{key}"
        return out

    def _find_repo(self, project_id: str, repo_id: str) -> Any:
        repos = _linked_repos(project_id, repo_id)
        repo = next((item for item in repos if item.id == repo_id), None) or (repos[0] if repos else None)
        if repo is None:
            raise ValueError("Linked repository unavailable")
        return repo

    def read_detail(
        self,
        project_id: str,
        repo_id: str,
        *,
        oid: str | None = None,
        branch: str | None = None,
        watch: bool = False,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        repo = self._find_repo(project_id, repo_id)
        config = self.store.ensure_config(project_id)
        enabled_at = int(config.enabled_at or 0)
        line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
        label = repo.label or os.path.basename(repo.real)
        if watch:
            info = self.reader.repo_info(repo.id, label, repo.real)
            self.watcher.watch_repo(project_id, info.real, info.git_dir, info.common_dir)
        raw = self.reader.read_change_detail(
            repo.id,
            label,
            repo.real,
            oid=oid,
            branch=branch,
            line_ref=line_cfg.get("ref") if isinstance(line_cfg, dict) else None,
            line_oid=line_cfg.get("oid") if isinstance(line_cfg, dict) else None,
        )
        gates = self.store.get_gates(project_id)
        attribution = load_project_attribution(project_id, live_agents=live_agents)
        notes = self.store.list_notes(project_id)
        verdicts_by_change = self.store.list_verdicts(project_id)
        needs_you_by_change = self._open_needs_you_by_change(project_id, live_agents=live_agents)

        ticket_ids: set[str] = set()
        for item in [raw, *raw.get("children", ())]:
            note_rec = notes.get(item["changeKey"])
            extra = note_rec.extra_tickets if note_rec else ()
            attr = attribution.resolve(
                oid=item.get("oid"),
                tip_oid=item.get("branchTipOid"),
                commit_oids=item.get("commitOids") or (),
                own_oids=item.get("ownCommitOids"),
                branch=item.get("branch"),
                subject=item.get("subject"),
                extra_refs=extra,
            )
            for ticket in attr["tickets"]:
                if ticket["itemId"]:
                    ticket_ids.add(ticket["itemId"])
        builds_by_item = self._builds_by_item(ticket_ids, live_agents=live_agents)

        enriched_children = [
            self._enrich_change(
                child,
                gates=gates,
                enabled_at=enabled_at,
                attribution=attribution,
                notes=notes,
                verdicts_by_change=verdicts_by_change,
                builds_by_item=builds_by_item,
                needs_you_by_change=needs_you_by_change,
                live_agents=live_agents,
            )
            for child in raw.get("children", ())
        ]
        detail = self._enrich_change(
            raw,
            gates=gates,
            enabled_at=enabled_at,
            attribution=attribution,
            notes=notes,
            verdicts_by_change=verdicts_by_change,
            builds_by_item=builds_by_item,
            needs_you_by_change=needs_you_by_change,
            live_agents=live_agents,
        )
        detail["repoPath"] = repo.real
        detail["release"] = raw.get("release")
        note_now = notes.get(detail["changeKey"])
        detail["newerThanWords"] = (
            self.reader.newer_commits(
                repo.real, str(raw.get("headOid") or ""), than=note_now.explained_head, or_since_ms=note_now.updated_ms
            )
            if note_now is not None and detail["explained"]
            else 0
        )
        commit_oids: list[str] = []
        for candidate in (*(raw.get("commitOids") or ()), raw.get("oid"), raw.get("headOid"), raw.get("branchTipOid")):
            if isinstance(candidate, str) and candidate and candidate not in commit_oids:
                commit_oids.append(candidate)
        detail["commitOids"] = commit_oids
        detail["beganAt"] = int(raw.get("beganAt") or raw.get("startedAt") or 0)
        detail["children"] = enriched_children
        detail["gates"] = gates
        try:
            from lens_activity.ticket_closing import plan_pass_ticket_closing

            detail["passPlan"] = plan_pass_ticket_closing(
                self,
                project_id,
                detail["changeKey"],
                raw_detail=raw,
                repo_real=repo.real,
                enabled_at=enabled_at,
                attribution=attribution,
                verdicts_by_change=verdicts_by_change,
                notes=notes,
                needs_you_by_change=needs_you_by_change,
                for_actor_id="operator",
                live_agents=live_agents,
            )
        except Exception as exc:
            logger.warning("Could not plan ticket closing for %s: %s", detail["changeKey"], exc)
            detail["passPlan"] = None
        return detail

    def list_ticket_changes(
        self,
        project_id: str,
        item_id: str,
        ref_number: int,
        *,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        """List all changes linked to one ticket (across full history) plus uncovered commits."""
        from lens_activity import commits as ticket_commits

        repos = _linked_repos(project_id)
        if not repos:
            return {
                "changes": None,
                "commits": None,
                "commitsMore": False,
                "incomplete": False,
                "projectId": project_id,
            }
        target_ref = f"T-{ref_number}"
        config = self.store.ensure_config(project_id)
        enabled_at = int(config.enabled_at or 0)
        gates = self.store.get_gates(project_id)
        attribution = load_project_attribution(project_id, live_agents=live_agents)
        notes = self.store.list_notes(project_id)
        verdicts_by_change = self.store.list_verdicts(project_id)
        needs_you_by_change = self._open_needs_you_by_change(project_id, live_agents=live_agents)
        linked_shas, linked_branches = attribution.refs_for_ticket(item_id, target_ref)

        raw_merges: list[dict[str, Any]] = []
        raw_branches: list[dict[str, Any]] = []
        for repo in repos:
            label = repo.label or os.path.basename(repo.real)
            line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
            found = self.reader.find_ticket_changes(
                repo.id,
                label,
                repo.real,
                ref_number=ref_number,
                linked_shas=linked_shas,
                linked_branches=linked_branches,
                line_ref=line_cfg.get("ref") if isinstance(line_cfg, dict) else None,
                line_oid=line_cfg.get("oid") if isinstance(line_cfg, dict) else None,
            )
            raw_merges.extend(found["merges"])
            raw_branches.extend(found["branches"])

        ticket_item_ids: set[str] = {item_id} if item_id else set()
        for item in (*raw_merges, *raw_branches):
            note_rec = notes.get(item["changeKey"])
            extra = note_rec.extra_tickets if note_rec else ()
            attr = attribution.resolve(
                oid=item.get("oid"),
                tip_oid=item.get("branchTipOid"),
                commit_oids=item.get("commitOids") or (),
                own_oids=item.get("ownCommitOids"),
                branch=item.get("branch"),
                subject=item.get("subject"),
                extra_refs=extra,
            )
            for ticket in attr["tickets"]:
                if ticket["itemId"]:
                    ticket_item_ids.add(ticket["itemId"])
        builds_by_item = self._builds_by_item(ticket_item_ids, live_agents=live_agents)

        matched: dict[str, dict[str, Any]] = {}
        covered_oids: set[str] = set()
        ordered_buckets: list[list[dict[str, Any]]] = [[], [], []]

        def remember_oids(raw_item: dict[str, Any]) -> None:
            for candidate in (
                *(raw_item.get("commitOids") or ()),
                raw_item.get("oid"),
                raw_item.get("headOid"),
                raw_item.get("branchTipOid"),
            ):
                if isinstance(candidate, str) and len(candidate) >= 7:
                    covered_oids.add(candidate.lower())

        for raw_item in raw_branches:
            ck = str(raw_item.get("changeKey") or "")
            if not ck or ck in matched:
                continue
            remember_oids(raw_item)
            enriched = self._enrich_change(
                raw_item,
                gates=gates,
                enabled_at=enabled_at,
                attribution=attribution,
                notes=notes,
                verdicts_by_change=verdicts_by_change,
                builds_by_item=builds_by_item,
                needs_you_by_change=needs_you_by_change,
                live_agents=live_agents,
            )
            matched[ck] = enriched
            ordered_buckets[2 if enriched.get("historical") else 0].append(enriched)

        for raw_item in raw_merges:
            ck = str(raw_item.get("changeKey") or "")
            if not ck or ck in matched:
                continue
            remember_oids(raw_item)
            enriched = self._enrich_change(
                raw_item,
                gates=gates,
                enabled_at=enabled_at,
                attribution=attribution,
                notes=notes,
                verdicts_by_change=verdicts_by_change,
                builds_by_item=builds_by_item,
                needs_you_by_change=needs_you_by_change,
                live_agents=live_agents,
            )
            matched[ck] = enriched
            ordered_buckets[1].append(enriched)

        # Include manually linked changes (extraTickets) even if git message/board_links did not name the ticket.
        for ck, note in notes.items():
            if ck in matched or target_ref not in (note.extra_tickets or ()):
                continue
            try:
                repo_id, kind, target = _parse_change_key(ck)
                detail = self.read_detail(
                    project_id,
                    repo_id,
                    oid=target if kind in ("merge", "commit") else None,
                    branch=target if kind == "branch" else None,
                    live_agents=live_agents,
                )
            except ValueError:
                continue
            remember_oids(detail)
            matched[ck] = detail
            bucket_idx = 1 if detail.get("merged") else (2 if detail.get("historical") else 0)
            ordered_buckets[bucket_idx].append(detail)

        ordered_buckets[0].sort(key=_branch_sort_key, reverse=True)
        ordered_buckets[1].sort(key=_merge_sort_key, reverse=True)
        ordered_buckets[2].sort(key=_branch_sort_key, reverse=True)

        # Keep commits that belong to no shown change so the tab never shows less than plain Commits.
        commits_res = ticket_commits.of_ticket(project_id, ref_number)
        plain_commits = commits_res.get("commits")
        uncovered_commits: list[dict[str, Any]] | None
        if plain_commits is None:
            uncovered_commits = None
        else:
            uncovered_commits = [
                row
                for row in plain_commits
                if not _commit_matches(str(row.get("oid") or ""), covered_oids)
            ]

        return {
            "changes": [*ordered_buckets[0], *ordered_buckets[1], *ordered_buckets[2]],
            "commits": uncovered_commits,
            "commitsMore": bool(commits_res.get("more")),
            "incomplete": bool(commits_res.get("incomplete")),
            "projectId": project_id,
        }

    def verify_stop_comment(
        self,
        project_id: str,
        change_key: str,
        comment_id: str | None,
        thread_page: dict[str, Any] | None,
        *,
        require_local_user: bool = True,
        actor_id: str | None = None,
        actor_name: str = "",
        require_actor_reason: bool = False,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> str:
        """Verify that a Stop cites an existing open comment on this change, or on a line of it, since it began."""
        clean_id = (comment_id or "").strip()
        if not clean_id:
            raise ValueError("To stop a change, write an open comment on this change first")
        if not isinstance(thread_page, dict) or not isinstance(thread_page.get("thread"), dict):
            raise ValueError("To stop a change, cite an existing open comment on this change")

        thread = thread_page["thread"]
        thread_id = str(thread.get("id") or "")
        subject_kind = str(thread.get("subject_kind") or "")
        if not thread_id or str(thread.get("state") or "") != "open" or subject_kind not in ("file", "element"):
            raise ValueError("To stop a change, write an open comment on this change first")

        subject = thread.get("subject")
        if not isinstance(subject, dict):
            raise ValueError("Comment subject is not valid")

        repo_id, kind, target = _parse_change_key(change_key)
        detail = self.read_detail(
            project_id,
            repo_id,
            oid=target if kind in ("merge", "commit") else None,
            branch=target if kind == "branch" else None,
        )
        began_at = int(detail.get("beganAt") or detail.get("startedAt") or 0)

        if subject_kind == "element":
            # Written on the change as a whole: it must be this very one.
            if (subject.get("owner"), subject.get("projectId"), subject.get("elementId")) != (
                COMMENT_OWNER, project_id, change_key,
            ):
                raise ValueError("The cited comment belongs to another change")
        else:
            repo_path = str(detail.get("repoPath") or "").rstrip("/")
            changed_paths: set[str] = set()
            for entry in detail.get("files") or ():
                rel = str(entry.get("path") or "").lstrip("/")
                if repo_path and rel:
                    joined = f"{repo_path}/{rel}"
                    changed_paths.add(joined)
                    changed_paths.add(os.path.realpath(joined))
            commit_set = {str(oid).lower() for oid in (detail.get("commitOids") or ()) if isinstance(oid, str) and oid}
            branch_name = detail.get("branch") if isinstance(detail.get("branch"), str) else None
            path = str(subject.get("path") or "")
            if not path or (path not in changed_paths and os.path.realpath(path) not in changed_paths):
                raise ValueError("The cited comment is not on a file in this change")
            rev = subject.get("revision")
            if not isinstance(rev, dict) or not isinstance(rev.get("commit"), str):
                raise ValueError("The cited comment does not belong to this change")
            rev_commit = rev["commit"]
            rev_branch = rev.get("branch") if isinstance(rev.get("branch"), str) else None
            matches_revision = _commit_matches(rev_commit, commit_set) or (
                bool(branch_name) and rev_branch == branch_name
            )
            if not matches_revision:
                raise ValueError("The cited comment belongs to another change")

        entries = thread_page.get("entries")
        if not isinstance(entries, list):
            entries = []
        if require_local_user:
            has_valid_entry = any(
                isinstance(item, dict)
                and isinstance(item.get("author"), dict)
                and item["author"].get("type") == "user"
                and item.get("source") == "local_user"
                and _to_epoch_ms(item.get("created_at")) >= began_at
                for item in entries
            )
        elif require_actor_reason and actor_id:
            from lens.domains.projects._agent_identity import same_agent_identity

            def _entry_by_reviewer(item: Any) -> bool:
                if not isinstance(item, dict):
                    return False
                if _to_epoch_ms(item.get("created_at")) < began_at:
                    return False
                if not str(item.get("body") or "").strip():
                    return False
                author = item.get("author") if isinstance(item.get("author"), dict) else {}
                item_aid = str(author.get("id") or "").strip()
                item_aname = str(author.get("label") or author.get("name") or "").strip()
                return same_agent_identity(
                    actor_id,
                    item_aid,
                    left_name=actor_name,
                    right_name=item_aname,
                    live_agents=live_agents,
                )

            has_valid_entry = any(_entry_by_reviewer(item) for item in entries)
        else:
            has_valid_entry = any(
                isinstance(item, dict) and _to_epoch_ms(item.get("created_at")) >= began_at
                for item in entries
            )
        if not has_valid_entry:
            if require_actor_reason:
                raise ValueError(
                    "To stop a change with a comment alone, cite a thread with your own non-empty comment written since this change began"
                )
            raise ValueError("To stop a change, write an open comment on this change since it began")
        return thread_id

    def set_operator_verdict(
        self,
        project_id: str,
        change_key: str,
        *,
        verdict: str,
        reason: str | None = None,
        comment_id: str | None = None,
        comment_count: int = 0,
        thread_page: dict[str, Any] | None = None,
    ) -> Any:
        verified_comment_id: str | None = None
        if verdict == "stop":
            verified_comment_id = self.verify_stop_comment(
                project_id, change_key, comment_id, thread_page, require_local_user=True
            )
        return self.store.set_verdict(
            project_id,
            change_key,
            actor_id="operator",
            actor_name="You",
            verdict=verdict,
            reason=reason,
            comment_id=verified_comment_id,
            comment_count=1 if verified_comment_id else 0,
            commit_oid=self._head_of_change(project_id, change_key) or None,
        )

    def _resolve_change_context(
        self,
        project_id: str,
        change_key: str,
        *,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> tuple[dict[str, Any], Any]:
        repo_id, kind, target = _parse_change_key(change_key)
        attribution = load_project_attribution(project_id, live_agents=live_agents)
        oid: str | None = target if kind in ("merge", "commit") else None
        branch: str | None = target if kind == "branch" else None
        subject: str | None = None
        tip_oid: str | None = None
        commit_oids: list[str] = []
        own_oids: list[str] | None = None
        try:
            repo = self._find_repo(project_id, repo_id)
            config = self.store.ensure_config(project_id)
            line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
            label = repo.label or os.path.basename(repo.real)
            raw = self.reader.read_change_detail(
                repo.id,
                label,
                repo.real,
                oid=oid,
                branch=branch,
                line_ref=line_cfg.get("ref") if isinstance(line_cfg, dict) else None,
                line_oid=line_cfg.get("oid") if isinstance(line_cfg, dict) else None,
            )
            oid = raw.get("oid") or oid
            tip_oid = raw.get("branchTipOid")
            subject = raw.get("subject") if isinstance(raw.get("subject"), str) else None
            commit_oids = list(raw.get("commitOids") or ())
            if "ownCommitOids" in raw:
                own_oids = list(raw.get("ownCommitOids") or ())
            if raw.get("branch"):
                branch = raw.get("branch")
        except ValueError:
            pass
        note = self.store.get_note(project_id, change_key)
        extra = note.extra_tickets if note else ()
        attr = attribution.resolve(
            oid=oid,
            tip_oid=tip_oid,
            commit_oids=commit_oids,
            own_oids=own_oids,
            branch=branch,
            subject=subject,
            extra_refs=extra,
        )
        return attr, note

    def is_change_builder(
        self,
        project_id: str,
        change_key: str,
        *,
        actor_id: str,
        actor_name: str = "",
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> bool:
        """Return True when the caller is the chosen or recorded builder of this change (ID-only)."""
        from lens.domains.projects._agent_identity import same_agent_identity

        clean_id = (actor_id or "").strip()
        clean_name = (actor_name or "").strip()
        if not clean_id and not clean_name:
            return False
        attr, note = self._resolve_change_context(project_id, change_key, live_agents=live_agents)
        chosen_builder_id = str(getattr(note, "builder_id", "") or "").strip() if note is not None else ""
        if chosen_builder_id:
            chosen_name = str(getattr(note, "builder_name", "") or "").strip()
            return same_agent_identity(
                clean_id,
                chosen_builder_id,
                left_name=clean_name,
                right_name=chosen_name,
                live_agents=live_agents,
            )
        for agent in attr["agents"]:
            aid = str(agent.get("id") or "").strip()
            aname = str(agent.get("name") or "").strip()
            if same_agent_identity(
                clean_id,
                aid,
                left_name=clean_name,
                right_name=aname,
                live_agents=live_agents,
            ):
                return True
        if note and note.builder_note_by:
            if same_agent_identity(
                clean_id,
                str(note.builder_note_by).strip(),
                left_name=clean_name,
                right_name=str(note.builder_note_by_name or "").strip(),
                live_agents=live_agents,
            ):
                return True
        return False

    def _require_named_reviewer_if_set(
        self,
        project_id: str,
        change_key: str,
        *,
        actor_id: str,
        actor_name: str = "",
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> None:
        """When a reviewer is named on the ticket or change, only that reviewer may explain, pass, or stop."""
        attr, note = self._resolve_change_context(project_id, change_key, live_agents=live_agents)
        rev_id, rev_name, _builder_ids, _builder_names = change_review_participants(
            attr, note, live_agents=live_agents
        )
        if not rev_id and not rev_name:
            return
        if rev_id == "operator":
            raise ValueError("This change is assigned to the operator for review.")

        if matches_named_reviewer(
            actor_id,
            actor_name,
            reviewer_id=rev_id,
            reviewer_name=rev_name,
            live_agents=live_agents,
        ):
            return
        safe_rev = _safe_user_label(rev_name, rev_id, live_agents=live_agents)
        who = safe_rev if safe_rev and safe_rev != "An agent" else "the named reviewer"
        raise ValueError(f"Only {who} is named to review this change.")

    def set_reviewer_explanation(
        self,
        project_id: str,
        change_key: str,
        *,
        by: str,
        by_name: str = "",
        live_agents: Mapping[str, tuple[str, str]] | None = None,
        **fields: Any,
    ) -> Any:
        """Write reviewer-owned explanation, importance, and tags; refuse the builder and non-named reviewers."""
        if self.is_change_builder(
            project_id,
            change_key,
            actor_id=by,
            actor_name=by_name,
            live_agents=live_agents,
        ):
            raise ValueError(
                "Only an independent reviewer can write the change title, summary, before, now, "
                "importance, and tags; builders can leave a handover note with change_builder_note."
            )
        self._require_named_reviewer_if_set(
            project_id,
            change_key,
            actor_id=by,
            actor_name=by_name,
            live_agents=live_agents,
        )
        return self.store.set_explanation(
            project_id,
            change_key,
            by=by,
            by_name=by_name,
            explained_head=self._head_of_change(project_id, change_key),
            **fields,
        )

    def _head_of_change(self, project_id: str, change_key: str) -> str:
        """The newest commit of a change, or nothing where git does not say."""
        try:
            repo_id, kind, target = _parse_change_key(change_key)
            repo = self._find_repo(project_id, repo_id)
            return self.reader.head_of(repo.real, target, branch=kind == "branch") or ""
        except ValueError:
            return ""

    def set_agent_verdict(
        self,
        project_id: str,
        change_key: str,
        *,
        actor_id: str,
        actor_name: str,
        verdict: str,
        reason: str | None = None,
        comment_id: str | None = None,
        thread_page: dict[str, Any] | None = None,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> Any:
        """Record an agent reviewer verdict; enforce named reviewer, no self-pass, and real stop evidence."""
        verified_comment_id: str | None = None
        if verdict == "pass":
            if self.is_change_builder(
                project_id,
                change_key,
                actor_id=actor_id,
                actor_name=actor_name,
                live_agents=live_agents,
            ):
                raise ValueError(
                    "The builder cannot pass their own change; an independent reviewer must pass it."
                )
            self._require_named_reviewer_if_set(
                project_id,
                change_key,
                actor_id=actor_id,
                actor_name=actor_name,
                live_agents=live_agents,
            )
            missing = missing_pass_fields(self.store.get_note(project_id, change_key))
            if missing:
                raise ValueError(
                    f"Cannot pass change yet; missing: {', '.join(missing)}."
                )
        elif verdict == "stop":
            self._require_named_reviewer_if_set(
                project_id,
                change_key,
                actor_id=actor_id,
                actor_name=actor_name,
                live_agents=live_agents,
            )
            clean_reason = (reason or "").strip()
            clean_comment_id = (comment_id or "").strip() or None
            if clean_comment_id:
                verified_comment_id = self.verify_stop_comment(
                    project_id,
                    change_key,
                    clean_comment_id,
                    thread_page,
                    require_local_user=False,
                    actor_id=actor_id,
                    actor_name=actor_name,
                    require_actor_reason=not clean_reason,
                    live_agents=live_agents,
                )
            if not clean_reason and not verified_comment_id:
                raise ValueError("To stop a change, give a reason or cite an open comment on this change.")
        return self.store.set_verdict(
            project_id,
            change_key,
            actor_id=actor_id,
            actor_name=actor_name,
            verdict=verdict,
            reason=reason,
            comment_id=verified_comment_id,
            comment_count=1 if verified_comment_id else 0,
            commit_oid=self._head_of_change(project_id, change_key) or None,
        )

    def read_diff(
        self,
        project_id: str,
        repo_id: str,
        *,
        oid: str | None = None,
        branch: str | None = None,
        path: str | None = None,
    ) -> dict[str, Any]:
        repo = self._find_repo(project_id, repo_id)
        config = self.store.ensure_config(project_id)
        line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
        label = repo.label or os.path.basename(repo.real)
        return self.reader.read_change_diff(
            repo.id,
            label,
            repo.real,
            oid=oid,
            branch=branch,
            path=path,
            line_ref=line_cfg.get("ref") if isinstance(line_cfg, dict) else None,
            line_oid=line_cfg.get("oid") if isinstance(line_cfg, dict) else None,
        )

    def read_commit_detail(
        self,
        project_id: str,
        oid: str,
        *,
        repo_id: str | None = None,
        repo_label: str | None = None,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        """Read one commit for the unified commit window with Lens-recorded attribution only."""
        repos = _linked_repos(project_id, repo_id) if repo_id else _linked_repos(project_id)
        if not repos:
            raise ValueError("Commit not found")
        ordered = list(repos)
        if repo_label and not repo_id:
            want = repo_label.strip().lower()
            ordered.sort(
                key=lambda r: (
                    0
                    if (r.label or os.path.basename(r.real)).strip().lower() == want
                    else 1
                )
            )
        config = self.store.ensure_config(project_id)
        installed_commit = read_installed_lens_commit()
        raw: dict[str, Any] | None = None
        for repo in ordered:
            label = repo.label or os.path.basename(repo.real)
            line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
            candidate = self.reader.read_commit_window_detail(
                repo.id,
                label,
                repo.real,
                oid=oid,
                line_ref=line_cfg.get("ref") if isinstance(line_cfg, dict) else None,
                line_oid=line_cfg.get("oid") if isinstance(line_cfg, dict) else None,
                installed_commit=installed_commit,
            )
            if candidate is not None:
                raw = candidate
                break
        if raw is None:
            raise ValueError("Commit not found")

        attribution = load_project_attribution(project_id, live_agents=live_agents)
        part_of_raw = raw.get("partOf")
        branch_hint = part_of_raw["branch"] if isinstance(part_of_raw, dict) else None
        note_rec = None
        if isinstance(part_of_raw, dict):
            notes = self.store.list_notes(project_id)
            note_rec = notes.get(part_of_raw["changeKey"])

        # Maker comes ONLY from what Lens recorded for this commit (never from git author, never guessed).
        maker_resolved = attribution.resolve(
            oid=raw["oid"],
            commit_oids=[raw["oid"]],
            branch=branch_hint,
        )
        agents = list(maker_resolved["agents"])
        makers = [a["name"] for a in agents if a.get("name")]

        # Tickets follow this commit and its enclosing branch/merge change just as Changes does.
        ticket_text_parts = [str(raw["subject"] or ""), str(raw["body"] or "")]
        ticket_commit_oids = [raw["oid"]]
        if isinstance(part_of_raw, dict):
            if branch_hint:
                ticket_text_parts.append(str(branch_hint))
            if part_of_raw.get("subject"):
                ticket_text_parts.append(str(part_of_raw["subject"]))
            if part_of_raw.get("body"):
                ticket_text_parts.append(str(part_of_raw["body"]))
            if part_of_raw.get("oid") and part_of_raw["oid"] != raw["oid"]:
                ticket_commit_oids.append(str(part_of_raw["oid"]))
        extra_refs = sorted(
            {
                f"T-{m.group(1)}"
                for m in re.finditer(
                    r"(?<![A-Za-z0-9])[Tt]-?([1-9]\d{0,15})(?![A-Za-z0-9])",
                    "\n".join(ticket_text_parts),
                )
            }
            | set(note_rec.extra_tickets if note_rec else ())
        )
        ticket_resolved = attribution.resolve(
            oid=raw["oid"],
            commit_oids=ticket_commit_oids,
            branch=branch_hint,
            extra_refs=extra_refs,
        )

        part_of: dict[str, Any] | None = None
        if isinstance(part_of_raw, dict):
            note_title = note_rec.title if note_rec and note_rec.title else None
            if note_title:
                part_title = note_title
            elif not part_of_raw["merged"] and part_of_raw.get("branch"):
                part_title = (
                    humanize_branch_title(
                        str(part_of_raw["branch"]),
                        known_agent_names=attribution.known_agent_names,
                    )
                    or clean_subject_title(str(part_of_raw["subject"] or ""))
                )
            else:
                part_title = clean_subject_title(str(part_of_raw["subject"] or ""))
            part_of = {
                "changeKey": part_of_raw["changeKey"],
                "repoId": part_of_raw["repoId"],
                "oid": part_of_raw["oid"],
                "branch": part_of_raw["branch"],
                "merged": bool(part_of_raw["merged"]),
                "title": part_title,
                "inYourLens": part_of_raw.get("inYourLens"),
            }

        return {
            "projectId": project_id,
            "repoId": raw["repoId"],
            "repoLabel": raw["repoLabel"],
            "repoPath": raw["repoPath"],
            "oid": raw["oid"],
            "shortOid": raw["shortOid"],
            "baseOid": raw["baseOid"],
            "subject": raw["subject"],
            "title": clean_subject_title(raw["subject"]),
            "body": raw["body"],
            "committedAt": raw["committedAt"],
            "agents": agents,
            "makers": makers,
            "tickets": list(ticket_resolved["tickets"]),
            "files": raw["files"],
            "diffs": raw["diffs"],
            "filesCount": raw["filesCount"],
            "filesTruncated": raw["filesTruncated"],
            "truncated": raw["truncated"],
            "additions": raw["additions"],
            "deletions": raw["deletions"],
            "partOf": part_of,
        }
