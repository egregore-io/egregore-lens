"""Read-only lookup of known commit/branch -> agent and ticket attribution.

Reads solely what Action Board already recorded in ``board_links`` and
``action_items``, plus optional live Nexus member names/avatar seeds when
provided by the backend host. Never reads git author fields: commits all carry
the name of the person. Where no commit or branch names its agent, a branch
belongs to the live agent whose name ends it, else to the agent who owns the
ticket it is named after. Otherwise the maker stays unknown (``"?"``).
"""
from __future__ import annotations

import json
import os
import re
from collections import OrderedDict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from threading import Lock
from typing import Any

_REF_RE = re.compile(r"^T-([1-9][0-9]{0,15})$")
_REF_IN_BRANCH_RE = re.compile(r"(?:^|[/_-])t-?([1-9][0-9]{0,15})(?=[/_-]|$)", re.IGNORECASE)
_MERGE_BRANCH_SUBJECT_RE = re.compile(
    r"^Merge (?:remote-tracking )?branch ['\"](?:origin/)?([^'\"]+)['\"]",
    re.IGNORECASE,
)
_OPAQUE_ID_RE = re.compile(r"^(?:a_|agt_|s_)[A-Za-z0-9][A-Za-z0-9_-]*$")


def is_opaque_agent_id(value: str | None) -> bool:
    """True when ``value`` is an internal agent or session id that must never be shown to users."""
    if not isinstance(value, str):
        return False
    clean = value.strip()
    return bool(clean and _OPAQUE_ID_RE.fullmatch(clean))


@dataclass(frozen=True)
class TicketSummary:
    item_id: str
    ref: str
    title: str
    status: str
    reviewer_id: str | None = None
    reviewer_name: str | None = None
    reviewer_avatar_seed: str = ""
    review_started_ms: int = 0
    planned_reviewer_id: str | None = None
    planned_reviewer_name: str | None = None
    planned_reviewer_avatar_seed: str = ""

    def to_wire(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "itemId": self.item_id,
            "ref": self.ref,
            "title": self.title,
            "status": self.status,
        }
        if self.reviewer_id is not None:
            out["reviewerId"] = self.reviewer_id
        if self.reviewer_name is not None:
            out["reviewerName"] = self.reviewer_name
        if self.reviewer_avatar_seed:
            out["reviewerAvatarSeed"] = self.reviewer_avatar_seed
        if self.planned_reviewer_id is not None:
            out["plannedReviewerId"] = self.planned_reviewer_id
        if self.planned_reviewer_name is not None:
            out["plannedReviewerName"] = self.planned_reviewer_name
        if self.planned_reviewer_avatar_seed:
            out["plannedReviewerAvatarSeed"] = self.planned_reviewer_avatar_seed
        return out


@dataclass(frozen=True)
class AgentAttribution:
    id: str
    name: str
    avatar_seed: str = ""

    def to_wire(self) -> dict[str, str]:
        return {
            "id": self.id,
            "name": self.name,
            "avatarSeed": self.avatar_seed or self.name,
        }


@dataclass(frozen=True)
class WorktreeLink:
    ticket: TicketSummary | None
    branch: str
    agent: AgentAttribution | None


@dataclass(frozen=True)
class AttributionIndex:
    """In-memory index of known ticket and agent links for one project read."""

    by_sha: dict[str, tuple[list[TicketSummary], list[AgentAttribution]]]
    by_sha_prefix: dict[str, list[str]]
    by_branch: dict[str, tuple[list[TicketSummary], list[AgentAttribution]]]
    tickets_by_ref: dict[str, TicketSummary]
    known_agent_names: frozenset[str] = frozenset()
    owners_by_ref: Mapping[str, AgentAttribution] = field(default_factory=dict)
    live_agents_by_name: Mapping[str, AgentAttribution] = field(default_factory=dict)
    by_worktree: Mapping[str, tuple[WorktreeLink, ...]] = field(default_factory=dict)
    repo_branch_worktrees: Mapping[tuple[str, str], str] = field(default_factory=dict)
    branch_worktrees: Mapping[str, str] = field(default_factory=dict)

    def _owner_of_branch(self, branch: str, linked: Iterable[TicketSummary]) -> AgentAttribution | None:
        named = _REF_IN_BRANCH_RE.search(branch)
        ref = f"T-{named.group(1)}" if named else ""
        by_name = self.live_agents_by_name.get(re.split(r"[-_/]", branch.strip().lower())[-1])
        # Whoever reviews a ticket of the branch did not build it, also when the branch carries that name.
        reviewers = {ticket.reviewer_id for ticket in (self.tickets_by_ref.get(ref), *linked) if ticket}
        if by_name and by_name.id not in reviewers:
            return by_name
        # Several can work under one ticket: its owner only where the branch names nobody.
        return self.owners_by_ref.get(ref)

    def refs_for_ticket(self, item_id: str, ref: str) -> tuple[set[str], set[str]]:
        """Return all known commit SHAs and branch names linked to one ticket."""
        shas: set[str] = set()
        branches: set[str] = set()
        for sha, (tickets, _agents) in self.by_sha.items():
            if any((item_id and t.item_id == item_id) or t.ref == ref for t in tickets):
                shas.add(sha)
        for branch, (tickets, _agents) in self.by_branch.items():
            if any((item_id and t.item_id == item_id) or t.ref == ref for t in tickets):
                branches.add(branch)
        return shas, branches

    def _collect_sha(
        self,
        raw_oid: str | None,
        tickets: dict[str, TicketSummary],
        agents: dict[str, AgentAttribution],
    ) -> None:
        if not raw_oid:
            return
        clean_oid = raw_oid.strip().lower()
        candidates = self.by_sha_prefix.get(clean_oid[:7], ()) if len(clean_oid) >= 7 else ()
        for stored_sha in candidates:
            if clean_oid == stored_sha or clean_oid.startswith(stored_sha) or stored_sha.startswith(clean_oid):
                sha_tickets, sha_agents = self.by_sha[stored_sha]
                for ticket in sha_tickets:
                    tickets.setdefault(ticket.ref, ticket)
                for agent in sha_agents:
                    agents.setdefault(agent.id or agent.name, agent)

    def resolve(
        self,
        *,
        oid: str | None = None,
        tip_oid: str | None = None,
        commit_oids: Iterable[str] = (),
        own_oids: Iterable[str] | None = None,
        repo_id: str | None = None,
        branch: str | None = None,
        worktree: str | None = None,
        subject: str | None = None,
        extra_refs: Iterable[str] = (),
    ) -> dict[str, Any]:
        """``own_oids``: the commits made for the change itself, where they are
        known. Only those name its tickets and its makers; what came in with a
        merge has its own, shown there. A change made of merges alone names
        the makers of all of them."""
        tickets: dict[str, TicketSummary] = {}
        agents: dict[str, AgentAttribution] = {}
        own = None if own_oids is None else set(own_oids)

        effective_branch = (branch or "").strip()
        if not effective_branch and subject:
            merged_match = _MERGE_BRANCH_SUBJECT_RE.match(subject.strip())
            if merged_match:
                effective_branch = merged_match.group(1).strip()

        named = _REF_IN_BRANCH_RE.search(effective_branch)
        if named and (core := self.tickets_by_ref.get(f"T-{named.group(1)}")) is not None:
            tickets[core.ref] = core
        self._collect_sha(oid, tickets, agents)
        if tip_oid and tip_oid != oid:
            self._collect_sha(tip_oid, tickets, agents)
        for child_oid in commit_oids:
            if child_oid and child_oid != oid and child_oid != tip_oid:
                direct = own is None or child_oid in own
                self._collect_sha(child_oid, tickets if direct else {}, agents if direct or not own else {})

        if effective_branch:
            entry = self.by_branch.get(effective_branch)
            if entry is not None:
                br_tickets, br_agents = entry
                for ticket in br_tickets:
                    tickets.setdefault(ticket.ref, ticket)
                for agent in br_agents:
                    agents.setdefault(agent.id or agent.name, agent)

        for raw_ref in extra_refs:
            ref = raw_ref.strip().upper()
            if not _REF_RE.fullmatch(ref):
                continue
            known = self.tickets_by_ref.get(ref)
            if known is not None:
                tickets.setdefault(ref, known)
            else:
                tickets.setdefault(ref, TicketSummary(item_id="", ref=ref, title="", status="unknown"))

        effective_worktree = (worktree or "").strip()
        if not effective_worktree and effective_branch:
            clean_repo_id = (repo_id or "").strip()
            if clean_repo_id:
                effective_worktree = (self.repo_branch_worktrees.get((clean_repo_id, effective_branch)) or "").strip()
            elif not self.repo_branch_worktrees:
                effective_worktree = (self.branch_worktrees.get(effective_branch) or "").strip()
        if effective_worktree and self.by_worktree:
            wt_links = self.by_worktree.get(os.path.normpath(effective_worktree))
            if wt_links is None:
                wt_links = self.by_worktree.get(os.path.realpath(effective_worktree))
            if wt_links:
                known_refs = set(tickets.keys())
                compatible: list[WorktreeLink] = []
                for link in wt_links:
                    if known_refs and link.ticket is not None and link.ticket.ref not in known_refs:
                        continue
                    if effective_branch and link.branch and link.branch != effective_branch:
                        continue
                    compatible.append(link)
                if not tickets:
                    for link in compatible:
                        if link.ticket is not None:
                            tickets.setdefault(link.ticket.ref, link.ticket)
                if not agents and compatible:
                    reviewers = {ticket.reviewer_id for ticket in tickets.values() if ticket.reviewer_id}
                    for link in compatible:
                        if link.agent is not None and link.agent.id not in reviewers:
                            agents.setdefault(link.agent.id or link.agent.name, link.agent)

        if effective_branch and not agents:
            # Only now every ticket of the change is known, also those linked by hand.
            owner = self._owner_of_branch(effective_branch, tickets.values())
            if owner is not None and owner.id not in {ticket.reviewer_id for ticket in tickets.values()}:
                agents[owner.id] = owner

        agent_list = list(agents.values())
        makers = [agent.name for agent in agent_list] if agent_list else ["?"]
        return {
            "agents": [agent.to_wire() for agent in agent_list],
            "makers": makers,
            "tickets": [ticket.to_wire() for ticket in tickets.values()],
        }


def _parse_metadata(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except (ValueError, TypeError):
        return {}


_ATTR_CACHE_LOCK = Lock()
_ATTR_CACHE: OrderedDict[tuple[Any, ...], AttributionIndex] = OrderedDict()
_ATTR_GENERATION: dict[str, int] = {}
_ATTR_GLOBAL_GENERATION = 0
_MAX_ATTR_CACHE = 32


def invalidate_project_attribution(project_id: str | None = None) -> None:
    """Drop cached attribution when commits, branches, tickets, or links change."""
    global _ATTR_GLOBAL_GENERATION
    with _ATTR_CACHE_LOCK:
        if project_id:
            _ATTR_GENERATION[project_id] = _ATTR_GENERATION.get(project_id, 0) + 1
            for key in [k for k in _ATTR_CACHE if k[0] == project_id]:
                _ATTR_CACHE.pop(key, None)
        else:
            _ATTR_GLOBAL_GENERATION += 1
            _ATTR_CACHE.clear()


def _file_sig(path: str) -> tuple[int, int, int] | None:
    if not path:
        return None
    try:
        st = os.stat(path)
        return (st.st_ino, st.st_size, st.st_mtime_ns)
    except OSError:
        return None


def _sqlite_attribution_sig(conn: Any, project_id: str) -> tuple[Any, ...] | None:
    """Cheap signature over the SQLite file + WAL + board/link tables (< 1 ms).

    Returns None for unnamed/in-memory connections so tests never read stale memory state.
    """
    try:
        db_list = conn.execute("PRAGMA database_list").fetchall()
        db_file = str(db_list[0][2]) if db_list and len(db_list[0]) >= 3 else ""
    except Exception:
        return None
    if not db_file:
        return None
    try:
        data_ver_row = conn.execute("PRAGMA data_version").fetchone()
        data_ver = int(data_ver_row[0]) if data_ver_row else 0
    except Exception:
        data_ver = 0
    try:
        ai_row = conn.execute(
            """
            SELECT COUNT(*), COALESCE(MAX(rowid), 0), COALESCE(MAX(updated_at), 0)
            FROM action_items
            WHERE COALESCE(project_id, '') = ? OR COALESCE(project_id, '') = ''
            """,
            (project_id,),
        ).fetchone()
    except Exception:
        ai_row = None
    try:
        has_links = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_links'"
        ).fetchone()
    except Exception:
        has_links = None
    if has_links is not None:
        try:
            bl_row = conn.execute(
                """
                SELECT COUNT(*),
                       SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END),
                       COALESCE(MAX(rowid), 0),
                       COALESCE(MAX(created_at), 0)
                FROM board_links
                """
            ).fetchone()
        except Exception:
            bl_row = None
    else:
        bl_row = None
    return (
        db_file,
        _file_sig(db_file),
        _file_sig(f"{db_file}-wal"),
        data_ver,
        tuple(ai_row) if ai_row else (),
        tuple(bl_row) if bl_row else (),
    )


def load_project_attribution(
    project_id: str,
    *,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
    repo_stamp_sig: tuple[Any, ...] | None = None,
    branch_worktrees: Mapping[str, str] | None = None,
    repo_branch_worktrees: Mapping[tuple[str, str], str] | None = None,
) -> AttributionIndex:
    """Read known commit, merge, push, and branch links from Action Board tables.

    ``live_agents`` maps durable ``agentId`` -> ``(display_name, avatar_seed)``
    from live Nexus members when available so commits storing only ``agentId``
    resolve to their true display name and exact rail avatar seed.

    Results are cached per ``(project_id, sqlite_sig, live_agents_sig, repo_stamp_sig, generation)``
    so back-to-back reads skip redundant SQLite scans while invalidating immediately when any
    ticket, link, live agent, commit, or branch changes.
    """
    from lens.domains.board.store import is_person as is_board_person
    from lens.domains.projects._agent_identity import is_durable_agent_id, resolve_agent_display_names_batch
    from lens.domains.projects.action_items import _read_connection

    live_map = live_agents or {}
    live_sig = tuple(sorted((str(k), str(v[0]), str(v[1])) for k, v in live_map.items()))
    clean_branch_worktrees = {
        str(b).strip(): os.path.normpath(str(p).strip())
        for b, p in (branch_worktrees or {}).items()
        if str(b).strip() and str(p).strip()
    }
    clean_repo_branch_worktrees = {
        (str(rid).strip(), str(b).strip()): os.path.normpath(str(p).strip())
        for (rid, b), p in (repo_branch_worktrees or {}).items()
        if str(rid).strip() and str(b).strip() and str(p).strip()
    }
    worktree_sig = (
        tuple(sorted(clean_branch_worktrees.items())),
        tuple(sorted(clean_repo_branch_worktrees.items())),
    )
    with _ATTR_CACHE_LOCK:
        gen = (_ATTR_GLOBAL_GENERATION, _ATTR_GENERATION.get(project_id, 0))

    with _read_connection() as conn:
        db_sig = _sqlite_attribution_sig(conn, project_id)
        cache_key = (
            (project_id, db_sig, live_sig, repo_stamp_sig, worktree_sig, gen)
            if db_sig is not None
            else None
        )
        if cache_key is not None:
            with _ATTR_CACHE_LOCK:
                cached = _ATTR_CACHE.get(cache_key)
                if cached is not None:
                    _ATTR_CACHE.move_to_end(cache_key)
                    return cached

    by_sha_tickets: dict[str, dict[str, TicketSummary]] = {}
    by_sha_agents: dict[str, dict[str, AgentAttribution]] = {}
    by_branch_tickets: dict[str, dict[str, TicketSummary]] = {}
    by_branch_agents: dict[str, dict[str, AgentAttribution]] = {}
    by_worktree_links: dict[str, list[WorktreeLink]] = {}
    tickets_by_ref: dict[str, TicketSummary] = {}
    durable_ids: set[str] = set()
    # A name two agents carry names neither of them.
    live_by_name: dict[str, AgentAttribution] = {}
    shared_names: set[str] = set()
    for aid, (name, seed) in live_map.items():
        key = (name or "").strip().lower()
        if key in live_by_name:
            shared_names.add(key)
        elif key:
            live_by_name[key] = AgentAttribution(id=aid, name=name.strip(), avatar_seed=seed or name.strip())
    for key in shared_names:
        del live_by_name[key]
    live_name_matches: dict[str, list[tuple[str, str, str]]] = {}
    for aid, (name, seed) in live_map.items():
        clean_name = (name or "").strip()
        if clean_name:
            live_name_matches.setdefault(clean_name.lower(), []).append((aid, clean_name, seed))

    known_names: set[str] = {
        name.strip().lower()
        for name, _seed in live_map.values()
        if isinstance(name, str) and name.strip()
    }

    with _read_connection() as conn:
        has_links = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_links'"
        ).fetchone()

        item_rows = conn.execute(
            """
            SELECT id, ref_number, title, status, assignee_json
            FROM action_items
            WHERE (COALESCE(project_id, '') = ? OR COALESCE(project_id, '') = '')
              AND ref_number IS NOT NULL
            """,
            (project_id,),
        ).fetchall()
        raw_items: list[tuple[str, str, str, str]] = [
            (str(row_id), f"T-{int(ref_num)}", str(title or ""), str(status or "todo"))
            for row_id, ref_num, title, status, _assignee in item_rows
        ]
        owner_by_item: dict[str, str] = {}
        for row_id, _ref_num, _title, _status, assignee_json in item_rows:
            assignee = _parse_metadata(assignee_json)
            owner_id = str(assignee.get("id") or "").strip()
            if owner_id and not is_board_person(owner_id) and (is_durable_agent_id(owner_id) or owner_id.lower() in live_by_name):
                named = live_by_name.get(owner_id.lower())
                owner_id = named.id if named else owner_id
                owner_by_item[str(row_id)] = owner_id
                if is_durable_agent_id(owner_id):
                    durable_ids.add(owner_id)
        item_ids = {row[0] for row in raw_items}

        if has_links is None:
            for row_id, ref, title, status in raw_items:
                summary = TicketSummary(item_id=row_id, ref=ref, title=title, status=status)
                tickets_by_ref[ref] = summary
            return AttributionIndex(
                by_sha={},
                by_sha_prefix={},
                by_branch={},
                tickets_by_ref=tickets_by_ref,
                known_agent_names=frozenset(known_names),
            )

        link_rows = conn.execute(
            """
            SELECT l.from_id, l.to_type, l.to_ref, l.to_version, l.metadata_json,
                   a.ref_number, a.title, a.status
            FROM board_links l
            LEFT JOIN action_items a ON a.id = l.from_id
            WHERE l.state = 'active'
              AND l.kind = 'implemented_in'
              AND l.to_type IN ('pin', 'commit', 'merge_commit', 'branch', 'push', 'worktree')
              AND (
                l.to_type IN ('pin', 'commit', 'merge_commit', 'push')
                OR COALESCE(a.project_id, '') = ?
                OR a.project_id IS NULL
                OR a.id IS NULL
                OR lower(l.to_ref) NOT IN ('main', 'master', 'develop', 'dev')
              )
            """,
            (project_id,),
        ).fetchall()

        raw_records: list[tuple[str, str, str, str | None, dict[str, Any], TicketSummary | None]] = []
        link_known_names: dict[str, str] = {}
        pre_records: list[tuple[str, str, str, str | None, dict[str, Any], int | None, str | None, str | None]] = []
        for from_id, to_type, to_ref, to_version, meta_json, ref_num, title, status in link_rows:
            meta = _parse_metadata(meta_json)
            agent_id = str(meta.get("agentId") or "").strip()
            agent_name = str(meta.get("agentName") or "").strip()
            if agent_id and agent_name and not is_durable_agent_id(agent_name) and not is_opaque_agent_id(agent_name):
                link_known_names.setdefault(agent_id, agent_name)
            if is_durable_agent_id(agent_id):
                durable_ids.add(agent_id)
            if is_durable_agent_id(agent_name):
                durable_ids.add(agent_name)
            pre_records.append((str(from_id), str(to_type), str(to_ref or ""), str(to_version) if to_version else None, meta, ref_num, title, status))

        # Read active review_round + reviewed_by links for ALL project tickets AND any tickets
        # linked via implemented_in (including merge_commit links across projects).
        all_item_ids = set(item_ids)
        for from_id, _to_type, _to_ref, _to_version, _meta, ref_num, _title, _status in pre_records:
            if ref_num is not None:
                all_item_ids.add(from_id)

        from lens.domains.board.store import batch_project_planned_reviewers_conn

        planned = batch_project_planned_reviewers_conn(
            conn, {iid: (project_id, owner_by_item.get(iid)) for iid in item_ids}
        )
        raw_planned_by_item = {iid: pair[0] for iid, pair in planned.items()}
        durable_ids.update(r for r in raw_planned_by_item.values() if is_durable_agent_id(r))
        raw_reviewer_by_item: dict[str, str | None] = {}
        review_started_by_item: dict[str, int] = {}
        if all_item_ids:
            round_rows = conn.execute(
                """
                SELECT from_id, to_ref, metadata_json, created_at
                FROM board_links
                WHERE kind = 'review_round' AND state = 'active'
                ORDER BY created_at DESC, rowid DESC
                """,
            ).fetchall()
            active_round_by_item: dict[str, tuple[str, dict[str, Any]]] = {}
            for from_id, round_ref, meta_json, created_at in round_rows:
                fid = str(from_id)
                if fid in all_item_ids and fid not in active_round_by_item:
                    active_round_by_item[fid] = (str(round_ref or ""), _parse_metadata(meta_json))
                    if isinstance(created_at, (int, float)) and created_at > 0:
                        ts_val = float(created_at)
                        review_started_by_item[fid] = int(round(ts_val)) if ts_val >= 1e12 else int(round(ts_val * 1000.0))

            if active_round_by_item:
                reviewed_rows = conn.execute(
                    """
                    SELECT from_id, to_ref, metadata_json
                    FROM board_links
                    WHERE kind = 'reviewed_by' AND to_type IN ('agent', 'person')
                    ORDER BY created_at DESC, rowid DESC
                    """,
                ).fetchall()
                reviewed_by_round: dict[tuple[str, str], str] = {}
                for from_id, to_ref, meta_json in reviewed_rows:
                    fid = str(from_id)
                    if fid not in active_round_by_item:
                        continue
                    rmeta = _parse_metadata(meta_json)
                    rref = str(rmeta.get("roundRef") or "")
                    if rref and (fid, rref) not in reviewed_by_round:
                        reviewed_by_round[(fid, rref)] = str(to_ref or "").strip()

                for fid, (rref, rmeta) in active_round_by_item.items():
                    rev_id = reviewed_by_round.get((fid, rref)) or str(rmeta.get("reviewerId") or "").strip()
                    raw_reviewer_by_item[fid] = rev_id or None
                    if rev_id and not is_board_person(rev_id) and is_durable_agent_id(rev_id):
                        durable_ids.add(rev_id)

        resolved_names = (
            resolve_agent_display_names_batch(conn, list(durable_ids), project_id=project_id)
            if durable_ids
            else {}
        )

    def _resolve_reviewer(raw_rev: str | None) -> tuple[str | None, str | None, str]:
        if not raw_rev:
            return None, None, ""
        clean = raw_rev.strip()
        if not clean:
            return None, None, ""
        if is_board_person(clean):
            return "operator", "You", ""
        live_entry = live_map.get(clean)
        if live_entry is not None:
            name, seed = live_entry
            known_names.add(name.strip().lower())
            return clean, name, seed or name
        if is_durable_agent_id(clean) or is_opaque_agent_id(clean):
            display = resolved_names.get(clean) or link_known_names.get(clean) or ""
            if display and not is_durable_agent_id(display) and not is_opaque_agent_id(display):
                known_names.add(display.strip().lower())
                unique = live_name_matches.get(display.strip().lower())
                seed = unique[0][2] if unique and len(unique) == 1 else display
                return clean, display, seed
            return clean, "An agent", ""
        # Plain name (no explicit id): resolve to an id ONLY when exactly one live agent has this name.
        matches = live_name_matches.get(clean.lower()) or []
        if len(matches) == 1:
            aid, name, seed = matches[0]
            known_names.add(name.lower())
            return aid, name, seed or name
        known_names.add(clean.lower())
        return None, clean, ""

    items_by_id: dict[str, TicketSummary] = {}
    owners_by_ref: dict[str, AgentAttribution] = {}
    for row_id, ref, title, status in raw_items:
        rev_id, rev_name, rev_seed = _resolve_reviewer(raw_reviewer_by_item.get(row_id))
        prev_id, prev_name, prev_seed = _resolve_reviewer(raw_planned_by_item.get(row_id))
        summary = TicketSummary(
            item_id=row_id,
            ref=ref,
            title=title,
            status=status,
            reviewer_id=rev_id,
            reviewer_name=rev_name,
            reviewer_avatar_seed=rev_seed,
            review_started_ms=review_started_by_item.get(row_id, 0),
            planned_reviewer_id=prev_id,
            planned_reviewer_name=prev_name,
            planned_reviewer_avatar_seed=prev_seed,
        )
        items_by_id[row_id] = summary
        # A ticket handed to its reviewer names the reviewer, not who built it.
        owner_id, owner_name, owner_seed = _resolve_reviewer(owner_by_item.get(row_id))
        if owner_id and owner_name and owner_name != "An agent" and owner_id != rev_id:
            owners_by_ref[ref] = AgentAttribution(id=owner_id, name=owner_name, avatar_seed=owner_seed or owner_name)
        tickets_by_ref[ref] = summary

    for from_id, to_type, to_ref, to_version, meta, ref_num, title, status in pre_records:
        ticket = items_by_id.get(from_id)
        if ticket is None and ref_num is not None:
            ref = f"T-{int(ref_num)}"
            rev_id, rev_name, rev_seed = _resolve_reviewer(raw_reviewer_by_item.get(from_id))
            ticket = TicketSummary(
                item_id=from_id,
                ref=ref,
                title=str(title or ""),
                status=str(status or "todo"),
                reviewer_id=rev_id,
                reviewer_name=rev_name,
                reviewer_avatar_seed=rev_seed,
                review_started_ms=review_started_by_item.get(from_id, 0),
            )
            items_by_id[from_id] = ticket
            tickets_by_ref.setdefault(ref, ticket)
        raw_records.append((from_id, to_type, to_ref, to_version, meta, ticket))

    for _from_id, to_type, to_ref, to_version, meta, ticket in raw_records:
        agent_id = str(meta.get("agentId") or "").strip()
        raw_name = str(meta.get("agentName") or "").strip()
        live_entry = live_map.get(agent_id) if agent_id else None
        if live_entry is None and raw_name in live_map:
            live_entry = live_map[raw_name]

        display_name = ""
        avatar_seed = ""
        if live_entry is not None:
            display_name, avatar_seed = live_entry
        if not display_name:
            display_name = (
                resolved_names.get(agent_id)
                or resolved_names.get(raw_name)
                or link_known_names.get(agent_id)
                or (
                    raw_name
                    if raw_name and not is_durable_agent_id(raw_name) and not is_opaque_agent_id(raw_name)
                    else ""
                )
            )
        if display_name and not avatar_seed:
            unique_live = live_name_matches.get(display_name.strip().lower())
            avatar_seed = unique_live[0][2] if unique_live and len(unique_live) == 1 else display_name

        agent: AgentAttribution | None = None
        if display_name and not is_durable_agent_id(display_name) and not is_opaque_agent_id(display_name):
            known_names.add(display_name.strip().lower())
            agent = AgentAttribution(
                id=agent_id or display_name,
                name=display_name,
                avatar_seed=avatar_seed or display_name,
            )

        sha_keys: list[str] = []
        branch_keys: list[str] = []
        worktree_keys: list[str] = []
        if to_type in ("pin", "commit", "merge_commit"):
            clean_sha = to_ref.strip().lower()
            if len(clean_sha) >= 7:
                sha_keys.append(clean_sha)
            meta_branch = str(meta.get("branch") or meta.get("mergedRef") or to_version or "").strip()
            if meta_branch:
                branch_keys.append(meta_branch)
        elif to_type == "branch":
            clean_branch = to_ref.strip()
            if clean_branch:
                branch_keys.append(clean_branch)
        elif to_type == "push":
            push_sha = str(meta.get("commitSha") or to_version or "").strip().lower()
            if len(push_sha) >= 7:
                sha_keys.append(push_sha)
            push_branch = str(meta.get("branch") or "").strip()
            if push_branch:
                branch_keys.append(push_branch)
        elif to_type == "worktree":
            raw_wt = to_ref.strip()
            wt_branch = str(meta.get("branch") or "").strip()
            if raw_wt:
                norm_wt = os.path.normpath(raw_wt)
                worktree_keys.append(norm_wt)
                real_wt = os.path.realpath(raw_wt)
                if real_wt and real_wt != norm_wt:
                    worktree_keys.append(real_wt)
                wt_link = WorktreeLink(ticket=ticket, branch=wt_branch, agent=agent)
                for wt_key in worktree_keys:
                    by_worktree_links.setdefault(wt_key, []).append(wt_link)

        for sha in sha_keys:
            if ticket is not None:
                by_sha_tickets.setdefault(sha, {}).setdefault(ticket.ref, ticket)
            if agent is not None:
                by_sha_agents.setdefault(sha, {}).setdefault(agent.id or agent.name, agent)
        for branch in branch_keys:
            if ticket is not None:
                by_branch_tickets.setdefault(branch, {}).setdefault(ticket.ref, ticket)
            if agent is not None:
                by_branch_agents.setdefault(branch, {}).setdefault(agent.id or agent.name, agent)

    by_sha = {
        sha: (list(by_sha_tickets.get(sha, {}).values()), list(by_sha_agents.get(sha, {}).values()))
        for sha in by_sha_tickets.keys() | by_sha_agents.keys()
    }
    by_sha_prefix: dict[str, list[str]] = {}
    for sha in by_sha:
        by_sha_prefix.setdefault(sha[:7], []).append(sha)
    by_branch = {
        branch: (list(by_branch_tickets.get(branch, {}).values()), list(by_branch_agents.get(branch, {}).values()))
        for branch in by_branch_tickets.keys() | by_branch_agents.keys()
    }
    by_worktree = {
        wt_key: tuple(links)
        for wt_key, links in by_worktree_links.items()
        if links
    }
    result = AttributionIndex(
        by_sha=by_sha,
        by_sha_prefix=by_sha_prefix,
        by_branch=by_branch,
        tickets_by_ref=tickets_by_ref,
        known_agent_names=frozenset(known_names),
        owners_by_ref=owners_by_ref,
        live_agents_by_name=live_by_name,
        by_worktree=by_worktree,
        repo_branch_worktrees=clean_repo_branch_worktrees,
        branch_worktrees=clean_branch_worktrees,
    )
    if cache_key is not None:
        with _ATTR_CACHE_LOCK:
            _ATTR_CACHE[cache_key] = result
            _ATTR_CACHE.move_to_end(cache_key)
            while len(_ATTR_CACHE) > _MAX_ATTR_CACHE:
                _ATTR_CACHE.popitem(last=False)
    return result
