"""Coordinator for project Changes: read-only git, known attribution, store, and live events."""
from __future__ import annotations

import json
import logging
import os
import re
import sys
import threading
import time
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from lens_activity.attribution_read import (
    AttributionIndex,
    invalidate_project_attribution,
    is_opaque_agent_id,
    load_project_attribution,
)

logger = logging.getLogger(__name__)
from lens_activity.changes_store import (
    ChangesStore,
    MergeEligibilityChangedError,
    _verdict_revision_signature,
    effective_manual_resolution,
    evaluate_gate,
    matches_named_reviewer,
    merge_approval_to_wire,
    merge_batch_to_wire,
    missing_pass_fields,
    note_to_wire,
    verdict_counts_for_review,
    verdict_to_wire,
)
from lens_activity.entries import Entries, as_wire
from lens_activity.git_merge import (
    MergeCandidate,
    branches_missing_commit,
    execute_branch_merges,
    is_commit_in_local_branch,
    list_local_target_branches,
    repo_merge_lock,
    resolve_local_branch_oid,
    undo_branch_merge_batch,
)
from lens_activity.git_reader import DEFAULT_PAGE_LIMIT, GitChangesReader, MAX_PAGE_LIMIT, repo_stamp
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


def _parse_merge_cursor(cursor: str | None) -> tuple[int, str, str | None] | None:
    if not cursor:
        return None
    ts_s, sep, rest = cursor.partition("|")
    if not sep or not ts_s.isdigit() or not rest:
        raise ValueError("cursor is not valid")
    oid, sep2, change_key = rest.partition("|")
    if sep2:
        if not oid or not change_key:
            raise ValueError("cursor is not valid")
        return int(ts_s), oid, change_key
    return int(ts_s), rest, None


def _merge_sort_key(item: dict[str, Any]) -> tuple[int, str, str]:
    return (
        int(item.get("endedAt") or item.get("startedAt") or 0),
        str(item.get("oid") or ""),
        str(item.get("changeKey") or ""),
    )


def _format_merge_cursor(item: dict[str, Any]) -> str:
    ts, oid, change_key = _merge_sort_key(item)
    return f"{ts}|{oid}|{change_key}" if change_key else f"{ts}|{oid}"


def _merge_before_cursor(
    item: dict[str, Any],
    parsed: tuple[int, str, str | None],
) -> bool:
    ts, oid, change_key = _merge_sort_key(item)
    c_ts, c_oid, c_key = parsed
    if c_key is None:
        return (ts, oid) < (c_ts, c_oid)
    return (ts, oid, change_key) < (c_ts, c_oid, c_key)


def _branch_sort_key(item: dict[str, Any]) -> tuple[int, str]:
    return (int(item.get("startedAt") or 0), str(item.get("changeKey") or ""))


# Strict safety margins below lens.plugin.interop_schema._plain (10_000 nodes, 262_144 bytes).
TOOL_LIST_MAX_NODES = 9000
TOOL_LIST_MAX_BYTES = 240000
_TOOL_MAX_TITLE = 160
_TOOL_MAX_REASON = 160
_TOOL_MAX_SUMMARY = 200
_TOOL_MAX_TICKET_TITLE = 80
_TOOL_MAX_TAGS = 6
_TOOL_MAX_MAKERS = 4
_TOOL_MAX_TICKETS = 8
_TOOL_MAX_VERDICTS = 6
_TOOL_MAX_BUILDS = 3


def _clip_text(value: Any, max_len: int) -> str | None:
    if not isinstance(value, str):
        return None
    clean = " ".join(value.split())
    if not clean:
        return None
    if len(clean) <= max_len:
        return clean
    return clean[: max(1, max_len - 1)].rstrip() + "…"


def _json_node_count(value: Any) -> int:
    nodes = 1
    if type(value) is dict:
        for k, v in value.items():
            nodes += 1 + _json_node_count(v)
    elif type(value) is list:
        for v in value:
            nodes += _json_node_count(v)
    return nodes


def _json_byte_size(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))


def _compact_change_for_tool(item: Mapping[str, Any]) -> dict[str, Any]:
    """Compact one change row for the agent list tool; full text lives on change_detail."""
    out: dict[str, Any] = {
        "changeKey": str(item.get("changeKey") or ""),
        "kind": str(item.get("kind") or ""),
        "repoId": str(item.get("repoId") or ""),
        "repoLabel": str(item.get("repoLabel") or ""),
        "oid": str(item.get("oid") or ""),
        "shortOid": str(item.get("shortOid") or ""),
        "merged": bool(item.get("merged")),
        "title": _clip_text(item.get("title"), _TOOL_MAX_TITLE) or "",
        "startedAt": int(item.get("startedAt") or 0),
    }
    if item.get("headOid"):
        out["headOid"] = str(item["headOid"])
    if item.get("endedAt"):
        out["endedAt"] = int(item["endedAt"])
    if item.get("branch"):
        out["branch"] = str(item["branch"])
    for flag in ("historical", "inProgress", "readyForReview", "explained"):
        if item.get(flag):
            out[flag] = True

    subject = _clip_text(item.get("subject"), _TOOL_MAX_TITLE)
    if subject:
        out["subject"] = subject
    summary = _clip_text(item.get("summary"), _TOOL_MAX_SUMMARY)
    if summary:
        out["summary"] = summary
    builder_note = _clip_text(item.get("builderNote"), _TOOL_MAX_SUMMARY)
    if builder_note:
        out["builderNote"] = builder_note

    importance = item.get("importance")
    if isinstance(importance, str) and importance:
        out["importance"] = importance
    tag = item.get("tag")
    if isinstance(tag, str) and tag and tag != importance:
        out["tag"] = tag
    tag_reason = _clip_text(item.get("tagReason"), _TOOL_MAX_REASON)
    if tag_reason:
        out["tagReason"] = tag_reason
    tags = [
        clipped
        for t in (item.get("tags") or ())[:_TOOL_MAX_TAGS]
        if (clipped := _clip_text(t, 24))
    ]
    if tags:
        out["tags"] = tags

    for count_key in ("filesCount", "additions", "deletions"):
        val = item.get(count_key)
        if type(val) is int:
            out[count_key] = val

    makers = [
        clipped
        for m in (item.get("makers") or ())[:_TOOL_MAX_MAKERS]
        if (clipped := _clip_text(m, 64))
    ]
    if makers:
        out["makers"] = makers
    if item.get("reviewerId"):
        out["reviewerId"] = str(item["reviewerId"])
    if item.get("reviewerName"):
        out["reviewerName"] = str(item["reviewerName"])

    tickets_out: list[dict[str, Any]] = []
    for ticket in (item.get("tickets") or ())[:_TOOL_MAX_TICKETS]:
        if not isinstance(ticket, Mapping):
            continue
        compact_ticket: dict[str, Any] = {}
        if ticket.get("ref"):
            compact_ticket["ref"] = str(ticket["ref"])
        if ticket.get("status"):
            compact_ticket["status"] = str(ticket["status"])
        t_title = _clip_text(ticket.get("title"), _TOOL_MAX_TICKET_TITLE)
        if t_title:
            compact_ticket["title"] = t_title
        if compact_ticket:
            tickets_out.append(compact_ticket)
    if tickets_out:
        out["tickets"] = tickets_out

    verdicts_out: list[dict[str, Any]] = []
    raw_verdicts = [v for v in (item.get("verdicts") or ()) if isinstance(v, Mapping)]
    raw_verdicts.sort(key=lambda v: (1 if v.get("fromBefore") else 0, -(int(v.get("updatedAt") or 0))))
    for verdict in raw_verdicts[:_TOOL_MAX_VERDICTS]:
        compact_verdict: dict[str, Any] = {
            "actorId": str(verdict.get("actorId") or ""),
            "actorName": str(verdict.get("actorName") or ""),
            "verdict": str(verdict.get("verdict") or ""),
        }
        if verdict.get("commitOid"):
            compact_verdict["commitOid"] = str(verdict["commitOid"])
        if verdict.get("fromBefore"):
            compact_verdict["fromBefore"] = True
        v_reason = _clip_text(verdict.get("reason"), _TOOL_MAX_REASON)
        if v_reason:
            compact_verdict["reason"] = v_reason
        if verdict.get("updatedAt"):
            compact_verdict["updatedAt"] = int(verdict["updatedAt"])
        earlier = verdict.get("earlier")
        if isinstance(earlier, list) and earlier:
            compact_verdict["earlierCount"] = len(earlier)
        verdicts_out.append(compact_verdict)
    if verdicts_out:
        out["verdicts"] = verdicts_out

    builds_out: list[dict[str, Any]] = []
    for build in (item.get("builds") or ())[:_TOOL_MAX_BUILDS]:
        if not isinstance(build, Mapping):
            continue
        compact_build: dict[str, Any] = {}
        if build.get("key"):
            compact_build["key"] = str(build["key"])
        if build.get("state"):
            compact_build["state"] = str(build["state"])
        if build.get("commit"):
            compact_build["commit"] = str(build["commit"])
        if compact_build:
            builds_out.append(compact_build)
    if builds_out:
        out["builds"] = builds_out

    gate = item.get("gate")
    if isinstance(gate, Mapping):
        compact_gate: dict[str, Any] = {
            "gateId": str(gate.get("gateId") or ""),
            "gateName": str(gate.get("gateName") or ""),
            "stopped": bool(gate.get("stopped")),
        }
        if gate.get("turn"):
            compact_gate["turn"] = str(gate["turn"])
        if gate.get("stoppedBy"):
            compact_gate["stoppedBy"] = str(gate["stoppedBy"])
        g_reason = _clip_text(gate.get("reason"), _TOOL_MAX_REASON)
        if g_reason:
            compact_gate["reason"] = g_reason
        if gate.get("waitingForAnswer"):
            compact_gate["waitingForAnswer"] = True
        out["gate"] = compact_gate

    maw = item.get("mergedAnotherWay")
    if isinstance(maw, Mapping):
        compact_maw: dict[str, Any] = {}
        if maw.get("method"):
            compact_maw["method"] = str(maw["method"])
        if maw.get("viaOid"):
            compact_maw["viaOid"] = str(maw["viaOid"])
        m_reason = _clip_text(maw.get("reason"), _TOOL_MAX_REASON)
        if m_reason:
            compact_maw["reason"] = m_reason
        if compact_maw:
            out["mergedAnotherWay"] = compact_maw

    nn = item.get("notNeeded")
    if isinstance(nn, Mapping):
        compact_nn: dict[str, Any] = {}
        if nn.get("byName"):
            compact_nn["byName"] = str(nn["byName"])
        nn_reason = _clip_text(nn.get("reason"), _TOOL_MAX_REASON)
        if nn_reason:
            compact_nn["reason"] = nn_reason
        if nn.get("at"):
            compact_nn["at"] = int(nn["at"])
        if compact_nn:
            out["notNeeded"] = compact_nn

    return out


def compact_changes_list_for_tool(
    listed: Mapping[str, Any],
    *,
    max_nodes: int | None = None,
    max_bytes: int | None = None,
) -> dict[str, Any]:
    """Return a compact tool payload guaranteed to fit within plugin interop JSON limits.

    When even compacted rows exceed ``max_nodes`` or ``max_bytes``, tail items are trimmed
    (older branches first, then merges, then active branches) and the matching ``*NextCursor``
    is updated so the caller can fetch the remaining items without gaps or duplicates.
    """
    node_budget = TOOL_LIST_MAX_NODES if max_nodes is None else max_nodes
    byte_budget = TOOL_LIST_MAX_BYTES if max_bytes is None else max_bytes

    out: dict[str, Any] = {
        k: v
        for k, v in listed.items()
        if k not in ("mergeCloseSince", "merges", "branches", "olderBranches")
    }
    merges = [_compact_change_for_tool(item) for item in (listed.get("merges") or ())]
    branches = [_compact_change_for_tool(item) for item in (listed.get("branches") or ())]
    out["merges"] = merges
    out["branches"] = branches
    has_older_key = "olderBranches" in listed
    older_branches = (
        [_compact_change_for_tool(item) for item in (listed.get("olderBranches") or ())]
        if has_older_key
        else []
    )
    if has_older_key:
        out["olderBranches"] = older_branches

    def _set_cursor(list_key: str, cursor_key: str) -> None:
        items = out.get(list_key)
        if not items:
            out.pop(cursor_key, None)
            return
        tail = items[-1]
        if list_key == "merges":
            out[cursor_key] = _format_merge_cursor(tail)
        else:
            ts, key = _branch_sort_key(tail)
            out[cursor_key] = f"{ts}|{key}"

    def _fits() -> bool:
        return _json_node_count(out) <= node_budget and _json_byte_size(out) <= byte_budget

    if _fits():
        return out

    # Trim tails while keeping at least one item in every non-empty list so its NextCursor stays exact.
    trim_order: tuple[tuple[str, str], ...] = (
        ("olderBranches", "olderBranchesNextCursor"),
        ("merges", "mergesNextCursor"),
        ("branches", "branchesNextCursor"),
    )
    for list_key, cursor_key in trim_order:
        items = out.get(list_key)
        if not isinstance(items, list):
            continue
        trimmed = False
        while len(items) > 1 and not _fits():
            items.pop()
            trimmed = True
            _set_cursor(list_key, cursor_key)
        if trimmed:
            _set_cursor(list_key, cursor_key)
        if _fits():
            return out

    # Last resort only if single-item lists still exceed a tiny budget: drop emptyable tails cleanly.
    for list_key, cursor_key in trim_order:
        items = out.get(list_key)
        if not isinstance(items, list) or not items:
            continue
        if not _fits():
            items.clear()
            out.pop(cursor_key, None)
        if _fits():
            return out

    return out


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
    attr = attribution.resolve(
        oid=item.get("oid"),
        repo_id=item.get("repoId"),
        branch=item.get("branch"),
        extra_refs=extra,
    )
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


def _resolve_ticket_planned_reviewer(
    tickets: list[dict[str, Any]],
) -> tuple[str | None, str | None, str | None]:
    """Return ``(plannedReviewerId, plannedReviewerName, plannedReviewerAvatarSeed)`` from linked tickets."""
    for ticket in tickets:
        if ticket.get("status") in ("in_review", "done", "cancelled"):
            continue
        rev_id = ticket.get("plannedReviewerId")
        rev_name = ticket.get("plannedReviewerName")
        rev_seed = ticket.get("plannedReviewerAvatarSeed")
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


def _merged_another_way_wire(
    *,
    method: str,
    via_oid: str | None = None,
    via_change_key: str | None = None,
    via_title: str | None = None,
    reason: str | None = None,
    by: str | None = None,
    by_name: str | None = None,
    at: int | None = None,
) -> dict[str, Any]:
    clean_oid = (via_oid or "").strip().lower() or None
    clean_ck = (via_change_key or "").strip() or None
    if clean_ck and not clean_oid:
        try:
            _rid, kind, target = _parse_change_key(clean_ck)
            if kind in ("merge", "commit") and re.fullmatch(r"[0-9a-f]{7,64}", target.lower()):
                clean_oid = target.lower()
        except ValueError:
            pass
    return {
        "method": method,
        "viaOid": clean_oid,
        "viaShortOid": clean_oid[:9] if clean_oid else None,
        "viaChangeKey": clean_ck,
        "viaTitle": via_title,
        "reason": reason,
        "by": by,
        "byName": by_name,
        "at": at,
    }


def _manual_merged_wire(
    note_wire: Mapping[str, Any],
    *,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, Any]:
    raw_via = str(note_wire.get("resolutionVia") or "").strip()
    via_oid: str | None = None
    via_ck: str | None = None
    if ":" in raw_via:
        via_ck = raw_via
    elif re.fullmatch(r"[0-9a-fA-F]{7,64}", raw_via):
        via_oid = raw_via.lower()
    else:
        via_ck = raw_via or None
    return _merged_another_way_wire(
        method="manual",
        via_oid=via_oid,
        via_change_key=via_ck,
        via_title=None,
        reason=note_wire.get("resolutionReason"),
        by=note_wire.get("resolutionBy"),
        by_name=_safe_user_label(note_wire.get("resolutionByName"), note_wire.get("resolutionBy"), live_agents=live_agents),
        at=note_wire.get("resolutionAt"),
    )


MERGED_CHECK_WINDOW_MS = 14 * 24 * 60 * 60 * 1000


def _line_former_refs(line_cfg: Any) -> tuple[str, ...]:
    if not isinstance(line_cfg, dict):
        return ()
    raw = line_cfg.get("formerRefs")
    if not isinstance(raw, (list, tuple)):
        return ()
    return tuple(str(item).strip() for item in raw if isinstance(item, str) and str(item).strip())


def _merge_target_sig(line_oid: str, former_line_oids: Iterable[str] = ()) -> str:
    clean_line = str(line_oid or "").strip().lower()
    clean_former = sorted({
        str(item).strip().lower()
        for item in former_line_oids
        if str(item).strip() and str(item).strip().lower() != clean_line
    })
    if not clean_former:
        return clean_line
    return f"{clean_line}|{'+'.join(clean_former)}"


def _merge_targets(line_oid: str, former_line_oids: Iterable[str] = ()) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in (line_oid, *former_line_oids):
        val = str(raw or "").strip().lower()
        if val and val not in seen:
            seen.add(val)
            out.append(val)
    return out


def _cached_target_sig(cached: Any) -> str:
    return str(getattr(cached, "target_sig", "") or getattr(cached, "line_oid", "") or "").strip().lower()


def _cached_proven_oid(cached: Any) -> str:
    return str(getattr(cached, "proven_line_oid", "") or getattr(cached, "line_oid", "") or "").strip().lower()


class ChangesService:
    """Combines read-only git data, known attribution, builds, and stored annotations."""

    def __init__(self, store: ChangesStore, entries: Entries) -> None:
        self.store = store
        self.entries = entries
        self.reader = GitChangesReader(lambda: [oid for oid in (read_installed_lens_commit(),) if oid])
        self.watcher = GitRefWatcher(self._on_repo_refs_changed)
        self._last_needs_you: dict[str, dict[str, list[dict[str, Any]]]] = {}
        self._on_refs_callbacks: list[Any] = []
        self._bg_lock = threading.Lock()
        self._bg_cond = threading.Condition(self._bg_lock)
        self._bg_stop = False
        self._bg_queue: dict[tuple[str, str, str, str, str], tuple[int, dict[str, Any]]] = {}
        self._bg_inflight: set[tuple[str, str, str, str, str]] = set()
        self._bg_thread: threading.Thread | None = None

    def register_refs_callback(self, callback: Any) -> None:
        if callback not in self._on_refs_callbacks:
            self._on_refs_callbacks.append(callback)

    def _on_repo_refs_changed(self, repo_real: str, project_ids: set[str]) -> None:
        self.reader.invalidate(repo_real)
        for project_id in sorted(project_ids):
            invalidate_project_attribution(project_id)
            self.store.publish_repo_refresh(project_id, repo_real)
            for cb in list(self._on_refs_callbacks):
                try:
                    cb(project_id, repo_real)
                except Exception as exc:
                    logger.warning("Ref-change callback failed for %s: %s", project_id, exc)

    def _repo_stamp_sig(self, repos: Iterable[Any]) -> tuple[Any, ...]:
        stamps: list[tuple[str, tuple[Any, ...]]] = []
        for repo in repos:
            try:
                label = repo.label or os.path.basename(repo.real)
                info = self.reader.repo_info(repo.id, label, repo.real)
                stamps.append((repo.id, repo_stamp(info.git_dir, info.common_dir)))
            except Exception:
                stamps.append((getattr(repo, "id", ""), ()))
        return tuple(stamps)

    def _load_attribution(
        self,
        project_id: str,
        repos: Iterable[Any],
        *,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> AttributionIndex:
        repo_list = list(repos)
        repo_branch_worktrees: dict[tuple[str, str], str] = {}
        for repo in repo_list:
            try:
                for br_name, wt_path in self.reader.branch_worktree_paths(repo.real).items():
                    repo_branch_worktrees[(repo.id, br_name)] = wt_path
            except Exception:
                continue
        return load_project_attribution(
            project_id,
            live_agents=live_agents,
            repo_stamp_sig=self._repo_stamp_sig(repo_list),
            repo_branch_worktrees=repo_branch_worktrees,
        )

    def lookup_cached_branch_merged_another_way(
        self,
        repo_id: str,
        *,
        branch: str,
        tip_oid: str,
        line_oid: str,
        former_line_oids: Iterable[str] = (),
        stored_checks: Mapping[tuple[str, str], Any] | None = None,
        project_id: str = "",
    ) -> tuple[dict[str, Any] | None, str]:
        """Pure stored-cache lookup (zero git calls). Returns ``(merged_wire_or_None, state)``.

        ``state`` is ``"merged"``, ``"open"``, ``"carry_forward"``, or ``"pending"``.
        """
        if not branch or not tip_oid or not line_oid:
            return None, "open"
        target_sig = _merge_target_sig(line_oid, former_line_oids)
        cached = (
            stored_checks.get((repo_id, branch))
            if stored_checks is not None
            else (self.store.get_branch_merge_check(project_id, repo_id, branch) if project_id else None)
        )
        if cached is not None and cached.tip_oid == tip_oid:
            if _cached_target_sig(cached) == target_sig:
                if cached.status in ("cherry", "noop_merge"):
                    return (
                        _merged_another_way_wire(
                            method=cached.status,
                            via_oid=cached.via_oid,
                            via_title=clean_subject_title(cached.via_subject) if cached.via_subject else None,
                        ),
                        "merged",
                    )
                return None, "open"
            if cached.status in ("cherry", "noop_merge"):
                return None, "carry_forward"
        return None, "pending"

    def _enqueue_branch_merge_checks(self, tasks: Iterable[dict[str, Any]]) -> None:
        """Schedule read-only merged-another-way checks off the request path, newest branch first."""
        to_add = list(tasks)
        if not to_add:
            return
        with self._bg_cond:
            if self._bg_stop:
                return
            added = False
            for task in to_add:
                target_sig = _merge_target_sig(
                    str(task["lineOid"]), task.get("formerLineOids") or ()
                )
                key = (
                    str(task["projectId"]),
                    str(task["repoId"]),
                    str(task["branch"]),
                    str(task["tipOid"]),
                    target_sig,
                )
                # Drop any stale queued entries for the same branch before enqueuing the current tip/target set.
                stale_keys = [
                    existing
                    for existing in self._bg_queue
                    if existing[:3] == key[:3] and existing != key
                ]
                for stale_key in stale_keys:
                    self._bg_queue.pop(stale_key, None)
                if key in self._bg_inflight:
                    continue
                started = int(task.get("startedAt") or 0)
                prev = self._bg_queue.get(key)
                if prev is None or started > prev[0]:
                    self._bg_queue[key] = (started, {**task, "targetSig": target_sig})
                    added = True
            if added:
                if self._bg_thread is None or not self._bg_thread.is_alive():
                    self._bg_thread = threading.Thread(
                        target=self._bg_merge_check_worker,
                        name="lens-activity-merge-check",
                        daemon=True,
                    )
                    self._bg_thread.start()
                self._bg_cond.notify_all()

    def _bg_merge_check_worker(self) -> None:
        while True:
            with self._bg_cond:
                while not self._bg_stop and not self._bg_queue:
                    self._bg_cond.wait(timeout=1.0)
                if self._bg_stop:
                    return
                # Always pick the newest branch first.
                best_key = max(self._bg_queue.keys(), key=lambda k: self._bg_queue[k][0])
                _, task = self._bg_queue.pop(best_key)
                self._bg_inflight.add(best_key)
            try:
                project_id = str(task["projectId"])
                repo_id = str(task["repoId"])
                label = str(task["label"])
                real = str(task["real"])
                branch = str(task["branch"])
                tip_oid = str(task["tipOid"])
                line_oid = str(task["lineOid"])
                former_line_oids = tuple(str(o) for o in (task.get("formerLineOids") or ()) if o)
                expected_sig = str(task.get("targetSig") or _merge_target_sig(line_oid, former_line_oids))

                def _still_current() -> bool:
                    cfg = self.store.ensure_config(project_id)
                    line_cfg = (
                        cfg.lines.get(repo_id, {})
                        if isinstance(cfg.lines, dict)
                        else {}
                    )
                    cur_ref = line_cfg.get("ref") if isinstance(line_cfg, dict) else None
                    cur_oid = line_cfg.get("oid") if isinstance(line_cfg, dict) else None
                    cur_former = _line_former_refs(line_cfg)
                    cur_line_oid, cur_former_oids = self.reader.resolve_line_and_former_oids(
                        repo_id,
                        label,
                        real,
                        line_ref=cur_ref,
                        line_oid=cur_oid,
                        former_refs=cur_former,
                    )
                    return _merge_target_sig(cur_line_oid, cur_former_oids) == expected_sig

                if not _still_current():
                    continue

                self.resolve_branch_merged_another_way(
                    project_id,
                    repo_id,
                    label,
                    real,
                    branch=branch,
                    tip_oid=tip_oid,
                    line_oid=line_oid,
                    former_line_oids=former_line_oids,
                    should_persist=_still_current,
                )
                saved = self.store.get_branch_merge_check(project_id, repo_id, branch)
                if (
                    saved is not None
                    and saved.tip_oid == tip_oid
                    and _cached_target_sig(saved) == expected_sig
                ):
                    self.store.publish_repo_refresh(project_id, real)
            except Exception as exc:
                logger.warning(
                    "Background merged-another-way check failed for %s: %s",
                    task.get("branch"),
                    exc,
                )
            finally:
                with self._bg_cond:
                    self._bg_inflight.discard(best_key)
                    self._bg_cond.notify_all()

    def wait_for_background_checks(self, timeout: float = 5.0) -> bool:
        """Wait until all queued and in-flight background merged-another-way checks finish."""
        deadline = time.monotonic() + max(0.0, timeout)
        with self._bg_cond:
            while not self._bg_stop and (self._bg_queue or self._bg_inflight):
                rem = deadline - time.monotonic()
                if rem <= 0:
                    return False
                self._bg_cond.wait(timeout=rem)
            return True

    def resolve_branch_merged_another_way(
        self,
        project_id: str,
        repo_id: str,
        label: str,
        real: str,
        *,
        branch: str,
        tip_oid: str,
        line_oid: str,
        former_line_oids: Iterable[str] = (),
        stored_checks: Mapping[tuple[str, str], Any] | None = None,
        should_persist: Any | None = None,
    ) -> dict[str, Any] | None:
        """Return wire ``mergedAnotherWay`` dict if ``branch``'s work came into ``line_oid`` or a configured former line.

        Cached in ``BranchMergeCheck`` pinned to ``(tip_oid, target_sig)`` while preserving
        ``proven_line_oid`` so a proof from a former main line never masquerades as active-line proof.
        """
        if not branch or not tip_oid or not line_oid:
            return None
        targets = _merge_targets(line_oid, former_line_oids)
        target_sig = _merge_target_sig(line_oid, former_line_oids)
        cached = (
            stored_checks.get((repo_id, branch))
            if stored_checks is not None
            else self.store.get_branch_merge_check(project_id, repo_id, branch)
        )
        if cached is not None and cached.tip_oid == tip_oid:
            if _cached_target_sig(cached) == target_sig:
                if cached.status in ("cherry", "noop_merge"):
                    return _merged_another_way_wire(
                        method=cached.status,
                        via_oid=cached.via_oid,
                        via_title=clean_subject_title(cached.via_subject) if cached.via_subject else None,
                    )
                return None
            # Already confirmed merged another way onto an ancestor of an active/former target:
            # carry forward cheaply while preserving the exact proven target OID.
            proven_oid = _cached_proven_oid(cached)
            if cached.status in ("cherry", "noop_merge") and proven_oid:
                try:
                    matched_target = next(
                        (t for t in targets if self.reader.is_commit_ancestor(real, proven_oid, t)),
                        None,
                    )
                    if matched_target is not None:
                        if should_persist is None or should_persist():
                            self.store.save_branch_merge_check(
                                project_id,
                                repo_id,
                                branch,
                                tip_oid=tip_oid,
                                line_oid=line_oid,
                                target_sig=target_sig,
                                proven_line_oid=matched_target,
                                status=cached.status,
                                via_oid=cached.via_oid,
                                via_subject=cached.via_subject,
                            )
                        return _merged_another_way_wire(
                            method=cached.status,
                            via_oid=cached.via_oid,
                            via_title=clean_subject_title(cached.via_subject) if cached.via_subject else None,
                        )
                except Exception:
                    pass

        status = "open"
        via_oid: str | None = None
        via_subject: str | None = None
        proven_target = ""
        for target_oid in targets:
            try:
                checked = self.reader.check_branch_merged_another_way(
                    repo_id, label, real, tip_oid=tip_oid, line_oid=target_oid
                )
            except Exception as exc:
                logger.warning("Could not check merged-another-way for %s (%s): %s", branch, repo_id, exc)
                return None
            cand_status = str(checked.get("status") or "open")
            if cand_status in ("cherry", "noop_merge"):
                status = cand_status
                via_oid = checked.get("viaOid")
                via_subject = checked.get("viaSubject")
                proven_target = target_oid
                break

        if should_persist is None or should_persist():
            try:
                self.store.save_branch_merge_check(
                    project_id,
                    repo_id,
                    branch,
                    tip_oid=tip_oid,
                    line_oid=line_oid,
                    target_sig=target_sig,
                    proven_line_oid=proven_target,
                    status=status,
                    via_oid=via_oid,
                    via_subject=via_subject,
                )
            except Exception as exc:
                logger.warning("Could not persist branch merge check for %s: %s", branch, exc)

        if status in ("cherry", "noop_merge"):
            return _merged_another_way_wire(
                method=status,
                via_oid=via_oid,
                via_title=clean_subject_title(via_subject) if via_subject else None,
            )
        return None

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
        thread: threading.Thread | None = None
        with self._bg_cond:
            self._bg_stop = True
            self._bg_queue.clear()
            self._bg_cond.notify_all()
            thread = self._bg_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=2.0)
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
        merge_approvals_by_key: Mapping[str, Any] | None = None,
        merge_approvals_by_oid: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        change_key = raw_change["changeKey"]
        note_rec = notes.get(change_key)
        note_wire = note_to_wire(note_rec)
        attr = attribution.resolve(
            oid=raw_change.get("oid"),
            tip_oid=raw_change.get("branchTipOid"),
            commit_oids=raw_change.get("commitOids") or (),
            own_oids=raw_change.get("ownCommitOids"),
            repo_id=raw_change.get("repoId"),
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

        current_tip_oid = (
            str(raw_change.get("branchTipOid") or raw_change.get("oid") or "").strip().lower() or None
        )
        manual_res = effective_manual_resolution(note_rec, current_tip_oid)
        not_needed_wire: dict[str, Any] | None = None
        merged_another_way: dict[str, Any] | None = None
        effective_merged = bool(raw_change.get("merged"))
        if manual_res == "not_needed":
            effective_merged = False
            not_needed_wire = {
                "reason": note_wire.get("resolutionReason") or "",
                "by": note_wire.get("resolutionBy"),
                "byName": _safe_user_label(
                    note_wire.get("resolutionByName"), note_wire.get("resolutionBy"), live_agents=live_agents
                ),
                "at": note_wire.get("resolutionAt"),
            }
        elif manual_res == "merged":
            effective_merged = True
            merged_another_way = _manual_merged_wire(note_wire, live_agents=live_agents)
        elif raw_change.get("mergedAnotherWay"):
            effective_merged = True
            merged_another_way = dict(raw_change["mergedAnotherWay"])

        has_gate_activity = bool(verdict_list or note_wire["gateEvents"] or needs_you_items)
        effective_ended_at = raw_change.get("endedAt")
        if effective_merged and effective_ended_at is None:
            effective_ended_at = (
                note_wire.get("resolutionAt")
                if manual_res == "merged" and note_wire.get("resolutionAt")
                else raw_change.get("startedAt")
            )
        when = int(
            (effective_ended_at or raw_change.get("startedAt") or 0)
            if effective_merged
            else (raw_change.get("startedAt") or 0)
        )
        if force_historical or not_needed_wire is not None:
            is_historical = True
        elif effective_merged:
            is_historical = is_merge_historical(
                {**raw_change, "endedAt": effective_ended_at, "merged": True},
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
        current_plan_rev = int(note_wire.get("planRevision") or 0)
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
                elif (
                    v["verdict"] == "pass"
                    and current_plan_rev > 0
                    and (v.get("planRevision") is None or int(v["planRevision"]) != current_plan_rev)
                ):
                    v["fromBefore"] = True
        planned_rev_id: str | None = None
        planned_rev_name: str | None = None
        planned_rev_seed: str | None = None
        if not effective_rev_id and not effective_rev_name:
            planned_rev_id, planned_rev_name, planned_rev_seed = _resolve_ticket_planned_reviewer(attr["tickets"])
            if planned_rev_id == "operator" and not planned_rev_name:
                planned_rev_name = "You"
            if not planned_rev_seed and planned_rev_id and planned_rev_id != "operator" and live_agents:
                live_entry = live_agents.get(planned_rev_id)
                if live_entry:
                    if not planned_rev_name or planned_rev_name == "An agent" or is_opaque_agent_id(planned_rev_name):
                        planned_rev_name = live_entry[0]
                    planned_rev_seed = live_entry[1] or live_entry[0]
            if planned_rev_name or planned_rev_id:
                planned_rev_name = _safe_user_label(
                    planned_rev_name, planned_rev_id, live_agents=live_agents
                )
            if not planned_rev_seed and planned_rev_name and planned_rev_name not in ("You", "An agent") and live_agents:
                for name, seed in live_agents.values():
                    if name == planned_rev_name and seed:
                        planned_rev_seed = seed
                        break
            if planned_rev_seed and is_opaque_agent_id(planned_rev_seed):
                planned_rev_seed = None

        branch_ready_for_review = (
            effective_merged
            or _has_review_ticket(attr["tickets"])
            or bool(note_wire["explained"])
            or bool(note_wire["readyForReview"])
            or bool(effective_rev_id or effective_rev_name)
            or has_gate_activity
        )
        in_progress = not is_historical and not effective_merged and not branch_ready_for_review

        merge_effects = note_wire.get("mergeCloseEffects")
        if (
            isinstance(merge_effects, dict)
            and merge_effects.get("manualResolution")
            and manual_res != "merged"
        ):
            merge_effects = None
        merged_while_stopped = bool(
            effective_merged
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
                merged=effective_merged,
                merged_while_stopped=merged_while_stopped,
                reviewer_id=effective_rev_id,
                reviewer_name=effective_rev_name,
                needs_you=needs_you_items,
                builder_ids=builder_ids,
                builder_names=builder_names,
                live_agents=live_agents,
                expected_tip_oid=expected_tip,
                changes_architecture=note_wire["changesArchitecture"],
                architecture_approval=note_wire["architectureApproval"],
                expected_plan_revision=current_plan_rev,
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
        elif raw_change.get("branch"):
            title = (
                humanize_branch_title(
                    str(raw_change["branch"]),
                    known_agent_names=attribution.known_agent_names,
                )
                or clean_subject_title(raw_change["subject"])
            )
        else:
            title = clean_subject_title(raw_change["subject"])
        wire_base = {
            k: v
            for k, v in raw_change.items()
            if k not in ("commitOids", "ownCommitOids", "_resolvedLineOid", "mergedAnotherWay")
        }
        raw_oid_l = str(raw_change.get("oid") or "").strip().lower()
        merge_approval_rec = (
            (merge_approvals_by_oid or {}).get(raw_oid_l)
            or (merge_approvals_by_key or {}).get(change_key)
        )
        return {
            **wire_base,
            "merged": effective_merged,
            "endedAt": effective_ended_at,
            "mergedAnotherWay": merged_another_way,
            "notNeeded": not_needed_wire,
            "mergeApproval": merge_approval_to_wire(merge_approval_rec),
            "title": title,
            "historical": is_historical,
            "inProgress": in_progress,
            "readyForReview": note_wire["readyForReview"],
            "builderChosen": note_wire["builderChosen"],
            "reviewerChosen": note_wire["reviewerChosen"],
            "reviewerId": effective_rev_id,
            "reviewerName": effective_rev_name,
            "reviewerAvatarSeed": effective_rev_seed,
            "plannedReviewerId": planned_rev_id,
            "plannedReviewerName": planned_rev_name,
            "plannedReviewerAvatarSeed": planned_rev_seed,
            "agents": effective_agents,
            "makers": effective_makers,
            "tickets": attr["tickets"],
            "explained": note_wire["explained"],
            "summary": note_wire["summary"],
            "explanation": note_wire["explanation"],
            "before": note_wire["before"],
            "now": note_wire["now"],
            "diagram": note_wire["diagram"],
            "existingUsed": note_wire["existingUsed"],
            "rulesChecked": note_wire["rulesChecked"],
            "changesArchitecture": note_wire["changesArchitecture"],
            "architectureNote": note_wire["architectureNote"],
            "planRevision": current_plan_rev,
            "architectureApproval": note_wire["architectureApproval"],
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
            "writtenByRole": note_wire["writtenByRole"],
            "initialPlan": note_wire["initialPlan"],
            "revisions": note_wire["revisions"],
            "documentAdditions": [
                {
                    **item,
                    "byName": _safe_user_label(
                        item.get("byName"), item.get("by"), live_agents=live_agents
                    ),
                }
                for item in note_wire["documentAdditions"]
            ],
            "verdicts": verdict_list,
            "builds": builds,
            "needsYou": needs_you_items,
            "gateEvents": note_wire["gateEvents"],
            "mergeCloseEffects": merge_effects,
            "gate": gate_state,
        }

    def _resolve_ticket_change(
        self,
        *,
        project_id: str,
        item_id: str = "",
        item_ref: str = "",
    ) -> tuple[str, str, dict[str, Any] | None, list[Any]]:
        """Locate (resolved_project_id, item_ref, primary_change, repos) for a ticket."""
        resolved_project_id = str(project_id or "").strip()
        resolved_ref = str(item_ref or "").strip()
        ref_num: int | None = None
        m = re.fullmatch(r"T-([1-9]\d{0,15})", resolved_ref)
        if m:
            ref_num = int(m.group(1))
        elif item_id:
            from lens.domains.projects.action_items import _read_connection

            with _read_connection() as conn:
                row = conn.execute(
                    "SELECT ref_number FROM action_items WHERE id = ?",
                    (item_id,),
                ).fetchone()
            if row and row[0] is not None:
                ref_num = int(row[0])
                resolved_ref = f"T-{ref_num}"
        if ref_num is None:
            return resolved_project_id, resolved_ref, None, []

        def _find_in_project(cand_project_id: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[Any]]:
            repos = _linked_repos(cand_project_id)
            if not repos:
                return [], [], []
            config = self.store.ensure_config(cand_project_id)
            attribution = load_project_attribution(cand_project_id)
            linked_shas, linked_branches = attribution.refs_for_ticket(item_id, resolved_ref)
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
            return found_branches, found_merges, repos

        primary: dict[str, Any] | None = None
        if resolved_project_id:
            branches, merges, repos = _find_in_project(resolved_project_id)
            if not repos:
                return resolved_project_id, resolved_ref, None, []
            primary = branches[0] if branches else (merges[0] if merges else None)
            return resolved_project_id, resolved_ref, primary, repos

        for cand_pid in _active_project_ids():
            branches, merges, repos = _find_in_project(cand_pid)
            if not repos:
                continue
            candidate = branches[0] if branches else (merges[0] if merges else None)
            if candidate is not None:
                return cand_pid, resolved_ref, candidate, repos
        return resolved_project_id, resolved_ref, None, []

    @staticmethod
    def _applicable_rules(repos: list[Any], touched_paths: list[str] | None = None) -> list[dict[str, str]]:
        """Collect applicable style/architecture guide rules with links for linked repos and touched paths."""
        rules: list[dict[str, str]] = []
        seen: set[tuple[str, str]] = set()
        paths = [str(p or "").strip() for p in (touched_paths or []) if str(p or "").strip()]

        def _add(rule: str, link: str) -> None:
            key = (rule, link)
            if key not in seen:
                seen.add(key)
                rules.append({"rule": rule, "link": link})

        for repo in repos:
            root = str(getattr(repo, "real", "") or "").strip()
            label = str(getattr(repo, "label", "") or os.path.basename(root) or "repo").strip()
            if not root or not os.path.isdir(root):
                continue
            for rel, desc in (
                ("AGENTS.md", f"{label} repository style & architecture guide"),
                ("docs/coding-standards.md", f"{label} coding standards & boundary rules"),
                ("CONTRIBUTING.md", f"{label} contributor guidelines"),
            ):
                full = os.path.join(root, rel)
                if os.path.isfile(full):
                    _add(desc, rel)
            # Detect sibling technical style guides when present.
            parent = os.path.dirname(root)
            for guide_rel, desc in (
                ("egregore-docs/lens/technical/style-guide", "Lens technical style guide"),
                ("egregore-docs/nexus/technical/style-guide", "Nexus technical style guide"),
            ):
                if os.path.isdir(os.path.join(parent, guide_rel)):
                    _add(desc, guide_rel)

        if any(p.startswith("src/ui/") or p.endswith((".tsx", ".css")) for p in paths):
            _add("UI design tokens, shared components, and layout conventions", "src/ui/design/tokens")
        if any(p.startswith("plugins/") for p in paths):
            _add("Plugin manifest, schema, and host-boundary contracts", "plugins/")
        if any(p.startswith("src-tauri/src-python/") for p in paths):
            _add("Python domain boundaries, schema migrations, and isolated tests", "src-tauri/src-python/lens")
        if any(p.startswith("core/crates/") for p in paths):
            _add("Rust crate & harness boundary contracts", "docs/coding-standards.md")
        return rules

    def _touched_files_for_change(
        self,
        project_id: str,
        change_key: str | None,
        note: Any | None,
    ) -> list[str]:
        touched_files: list[str] = []
        if note is not None:
            for step in getattr(note, "steps", None) or []:
                for fp in step.get("files") or []:
                    if fp and str(fp) not in touched_files:
                        touched_files.append(str(fp))
        if change_key:
            try:
                repo_id, kind, target = _parse_change_key(change_key)
                repo = self._find_repo(project_id, repo_id)
                config = self.store.read_config(project_id)
                line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
                bundle = self.reader.read_change_files_bundle(
                    repo.id,
                    repo.label or os.path.basename(repo.real),
                    repo.real,
                    oid=target if kind != "branch" else None,
                    branch=target if kind == "branch" else None,
                    line_ref=line_cfg.get("ref") if isinstance(line_cfg, dict) else None,
                    line_oid=line_cfg.get("oid") if isinstance(line_cfg, dict) else None,
                )
                for entry in (bundle.get("files") or [])[:40]:
                    fp = str(entry.get("path") or "").strip() if isinstance(entry, dict) else str(entry or "").strip()
                    if fp and fp not in touched_files:
                        touched_files.append(fp)
            except Exception:
                pass
        return touched_files

    @staticmethod
    def _search_code_places(
        repos: list[Any],
        title: str,
        description: str,
        *,
        exclude_paths: Iterable[str] = (),
        limit: int = 10,
    ) -> list[dict[str, str]]:
        """Find likely code places in linked repos matching a ticket's title and description."""
        import subprocess

        combined = f"{title or ''}\n{description or ''}".strip()
        if not combined or not repos or limit <= 0:
            return []

        exclude_set = {str(p or "").strip().lower() for p in exclude_paths if str(p or "").strip()}
        stopwords = frozenset({
            "about", "after", "again", "against", "before", "between", "build", "builder",
            "change", "changes", "check", "could", "current", "description", "document",
            "does", "every", "first", "from", "have", "into", "issue", "just", "keep",
            "lens", "make", "more", "must", "need", "needs", "only", "other", "page",
            "part", "parts", "plan", "project", "ready", "review", "reviewer", "same",
            "should", "show", "some", "that", "their", "them", "then", "there", "these",
            "they", "this", "through", "ticket", "update", "using", "what", "when",
            "where", "which", "while", "with", "without", "work", "works", "write",
        })
        explicit_files = [
            m.group(0).strip("`'\".,;:()[]")
            for m in re.finditer(
                r"[A-Za-z0-9_./-]+\.(?:tsx|ts|jsx|json|js|mjs|cjs|py|rs|css|sql)(?![A-Za-z0-9_-])",
                combined,
            )
        ]
        code_idents: list[str] = []
        seen_ident: set[str] = set()
        for raw in re.findall(r"`([A-Za-z0-9_./-]{3,80})`", combined):
            tok = raw.strip()
            if tok and tok.lower() not in seen_ident and tok.lower() not in stopwords:
                seen_ident.add(tok.lower())
                code_idents.append(tok)
        for raw in re.findall(r"\b(?:[a-z][a-z0-9]*_[a-z0-9_]+|[a-z]+[A-Z][A-Za-z0-9]+|[A-Z][a-z]+[A-Z][A-Za-z0-9]+)\b", combined):
            if len(raw) >= 4 and raw.lower() not in seen_ident and raw.lower() not in stopwords:
                seen_ident.add(raw.lower())
                code_idents.append(raw)

        keywords: list[str] = []
        seen_kw: set[str] = set()
        for raw in re.findall(r"[A-Za-z][A-Za-z0-9_-]{3,48}", combined):
            low = raw.lower()
            if low not in stopwords and low not in seen_kw:
                seen_kw.add(low)
                keywords.append(low)
        keywords = keywords[:16]
        code_idents = code_idents[:8]

        skip_suffixes = (
            ".lock", ".png", ".jpg", ".jpeg", ".gif", ".ico", ".svg", ".webp",
            ".woff", ".woff2", ".ttf", ".map", ".min.js", ".sqlite", ".sqlite3",
        )
        scored: dict[tuple[str, str], tuple[int, str]] = {}

        for repo in repos:
            root = str(getattr(repo, "real", "") or "").strip()
            label = str(getattr(repo, "label", "") or os.path.basename(root) or "repo").strip()
            if not root or not os.path.isdir(root):
                continue
            try:
                proc = subprocess.run(
                    ["git", "-C", root, "ls-files"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
            except Exception:
                continue
            if proc.returncode != 0:
                continue
            tracked = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
            for rel in tracked:
                rel_l = rel.lower()
                if rel_l in exclude_set or rel_l.endswith(skip_suffixes):
                    continue
                if "/fixtures/" in rel_l or "package-lock.json" in rel_l or "yarn.lock" in rel_l:
                    continue
                score = 0
                reasons: list[str] = []
                for ref in explicit_files:
                    ref_l = ref.lower()
                    if rel_l == ref_l or rel_l.endswith(f"/{ref_l}") or os.path.basename(rel_l) == os.path.basename(ref_l):
                        score += 100
                        reasons.append(f"named in ticket ({ref})")
                        break
                base_stem = os.path.splitext(os.path.basename(rel_l))[0]
                matched_tokens: list[str] = []
                for ident in code_idents:
                    il = ident.lower()
                    if il in base_stem or il in rel_l:
                        score += 25
                        matched_tokens.append(ident)
                for kw in keywords:
                    if kw in base_stem:
                        score += 14
                        if kw not in matched_tokens:
                            matched_tokens.append(kw)
                    elif f"/{kw}" in rel_l or f"_{kw}" in rel_l or f"-{kw}" in rel_l:
                        score += 7
                        if kw not in matched_tokens:
                            matched_tokens.append(kw)
                if score > 0:
                    # Prefer implementation files over tests when equally matched unless explicitly named.
                    if score < 100 and (".test." in rel_l or "/tests/" in rel_l or base_stem.startswith("test_")):
                        score = max(1, score - 6)
                    reason = reasons[0] if reasons else f"path matches {', '.join(matched_tokens[:3])}"
                    prev = scored.get((label, rel))
                    if prev is None or score > prev[0]:
                        scored[(label, rel)] = (score, reason)

            if len(scored) < limit and code_idents:
                grep_cmd = ["git", "-C", root, "grep", "-l", "-I", "-F", "--max-count=1"]
                for ident in code_idents[:6]:
                    grep_cmd.extend(["-e", ident])
                grep_cmd.extend(["--", ".", ":!*.lock", ":!*package-lock.json"])
                try:
                    gproc = subprocess.run(
                        grep_cmd,
                        capture_output=True,
                        text=True,
                        timeout=5,
                        check=False,
                    )
                except Exception:
                    gproc = None
                if gproc is not None and gproc.returncode == 0:
                    for rel in [line.strip() for line in gproc.stdout.splitlines() if line.strip()][:25]:
                        rel_l = rel.lower()
                        if rel_l in exclude_set or rel_l.endswith(skip_suffixes):
                            continue
                        is_test = ".test." in rel_l or "/tests/" in rel_l or os.path.basename(rel_l).startswith("test_")
                        gscore = 12 if is_test else 20
                        prev = scored.get((label, rel))
                        if prev is None or gscore > prev[0]:
                            scored[(label, rel)] = (gscore, "contains ticket identifier")

        ranked = sorted(scored.items(), key=lambda kv: (-kv[1][0], kv[0][0], kv[0][1]))
        return [
            {"repo": repo_label, "path": rel_path, "reason": reason}
            for (repo_label, rel_path), (_sc, reason) in ranked[:limit]
        ]

    def build_plan_template(
        self,
        project_id: str,
        *,
        ticket_ref: str | None = None,
        change_key: str | None = None,
    ) -> dict[str, Any]:
        """Build a pre-filled starter change plan template from what Lens already knows."""
        clean_pid = str(project_id or "").strip()
        if not clean_pid:
            raise ValueError("projectId is required")
        repos = _linked_repos(clean_pid)
        ticket_info: dict[str, Any] | None = None
        resolved_ck = str(change_key or "").strip() or None
        explicit_ck = resolved_ck
        primary: dict[str, Any] | None = None

        if explicit_ck:
            ck_repo_id, _, _ = _parse_change_key(explicit_ck)
            ck_repo = self._find_repo(clean_pid, ck_repo_id)
            if ck_repo.id != ck_repo_id:
                raise ValueError(f"Change {explicit_ck} does not belong to project {clean_pid}")

        if ticket_ref:
            clean_ref = str(ticket_ref).strip().upper()
            m = re.fullmatch(r"T-([1-9]\d{0,15})", clean_ref)
            if not m:
                raise ValueError("ticketRef must be a ticket ref (for example T-<number>)")
            ref_num = int(m.group(1))
            from lens.domains.projects.action_items import _read_connection

            with _read_connection() as conn:
                row = conn.execute(
                    "SELECT id, COALESCE(project_id, ''), item_json FROM action_items WHERE ref_number = ? LIMIT 1",
                    (ref_num,),
                ).fetchone()
            if row is None:
                raise ValueError(f"Ticket {clean_ref} was not found")
            item_id = str(row[0])
            try:
                raw_item = json.loads(row[2]) if isinstance(row[2], str) else {}
            except Exception:
                raw_item = {}
            item_pid = str(row[1] or raw_item.get("egregoreProjectId") or "").strip()
            if item_pid != clean_pid:
                raise ValueError(f"Ticket {clean_ref} does not belong to project {clean_pid}")
            ticket_info = {
                "id": item_id,
                "ref": clean_ref,
                "title": str(raw_item.get("title") or ""),
                "description": str(raw_item.get("description") or ""),
                "status": str(raw_item.get("status") or ""),
            }
            if explicit_ck:
                attr, ck_note = self._resolve_change_context(clean_pid, explicit_ck)
                linked_by_note = ck_note is not None and clean_ref in (ck_note.extra_tickets or ())
                linked_by_attr = any(
                    str(t.get("ref") or "").strip().upper() == clean_ref
                    or str(t.get("itemId") or "").strip() == item_id
                    for t in (attr.get("tickets") or ())
                )
                linked_by_ticket = False
                if not linked_by_note and not linked_by_attr:
                    _, _, primary, _ = self._resolve_ticket_change(
                        project_id=clean_pid,
                        item_id=item_id,
                        item_ref=clean_ref,
                    )
                    linked_by_ticket = bool(
                        primary is not None and str(primary.get("changeKey") or "").strip() == explicit_ck
                    )
                if not (linked_by_note or linked_by_attr or linked_by_ticket):
                    raise ValueError(
                        f"Change {explicit_ck} is not associated with ticket {clean_ref}; "
                        "link the ticket to the change first or pass only one of them."
                    )
            else:
                _, _, primary, _ = self._resolve_ticket_change(
                    project_id=clean_pid,
                    item_id=item_id,
                    item_ref=clean_ref,
                )
                if primary is not None:
                    resolved_ck = str(primary.get("changeKey") or "").strip() or None

        existing_note = self.store.get_note(clean_pid, resolved_ck) if resolved_ck else None
        touched_files = self._touched_files_for_change(clean_pid, resolved_ck, existing_note)

        title_hint = (
            (existing_note.title if existing_note and existing_note.title else None)
            or (ticket_info["title"] if ticket_info and ticket_info.get("title") else None)
            or ""
        )
        desc_hint = str(ticket_info.get("description") or "") if ticket_info else ""
        suggested_places = self._search_code_places(
            repos,
            title_hint,
            desc_hint,
            exclude_paths=touched_files,
            limit=10,
        )
        rule_paths = [*touched_files, *(place["path"] for place in suggested_places)]
        applicable_rules = self._applicable_rules(repos, rule_paths)
        initial_step_files = touched_files[:5] or [place["path"] for place in suggested_places[:5]]
        return {
            "projectId": clean_pid,
            "changeKey": resolved_ck,
            "ticket": ticket_info,
            "linkedFiles": touched_files,
            "suggestedPlaces": suggested_places,
            "applicableRules": applicable_rules,
            "architectureQuestion": (
                "Does this change the architecture (a new part, a new way between parts, or a rule of the guides)? "
                "If yes, describe what changes in architectureNote and get PM approval at the plan before building."
            ),
            "architectureApproval": (
                note_to_wire(existing_note)["architectureApproval"] if existing_note is not None else None
            ),
            "currentDocument": note_to_wire(existing_note) if existing_note is not None else None,
            "starter": {
                "title": title_hint,
                "summary": "",
                "before": "",
                "now": "",
                "diagram": "flowchart LR\n  A[Current path] --> B[Updated path]",
                "steps": [
                    {"title": "1. Understand existing path", "text": "", "files": initial_step_files},
                    {"title": "2. Implement change", "text": "", "files": []},
                    {"title": "3. Verify and attach proof", "text": "", "files": []},
                ],
                "existingUsed": [],
                "rulesChecked": [
                    {"rule": r["rule"], "link": r["link"], "status": "followed"}
                    for r in applicable_rules
                ],
                "changesArchitecture": False,
                "architectureNote": "",
                "importance": "normal",
                "tags": [],
            },
            "howToSave": (
                "Write or update this change document with activity__change_explain "
                "(or lens-cmd activity change explain) before building, and update it after building before asking for a review."
            ),
        }

    def build_assignment_message_addition(self, context: dict[str, Any]) -> str | None:
        """Append builder-first Change Management guidance when a ticket is assigned to an agent."""
        project_id = str(context.get("projectId") or "").strip()
        if not project_id:
            return None
        repos = _linked_repos(project_id)
        if not repos:
            return None
        item_ref = str(context.get("itemRef") or "").strip()
        ref_hint = f" --ticket {item_ref}" if item_ref else ""
        return (
            "Change Management is active: before building, make your change plan first with a diagram "
            "(what is wrong/missing, what changes and why, existing utilities reused, steps, and how you will verify it) "
            f"using activity__change_plan_template (or lens-cmd activity change template --project {project_id}{ref_hint}) "
            "and activity__change_explain. Update it after building before asking for a review."
        )

    def evaluate_review_request_gate(self, context: dict[str, Any]) -> dict[str, Any] | None:
        """Prompt the builder to review/update their change document at the moment of asking for a review."""
        project_id = str(context.get("projectId") or "").strip()
        item_id = str(context.get("itemId") or "").strip()
        item_ref = str(context.get("itemRef") or "").strip()
        if not item_id:
            return None
        resolved_project_id, resolved_ref, primary, repos = self._resolve_ticket_change(
            project_id=project_id,
            item_id=item_id,
            item_ref=item_ref,
        )
        if not repos or not resolved_project_id:
            return None

        change_key = str(primary["changeKey"]) if primary is not None else None
        note = self.store.get_note(resolved_project_id, change_key) if change_key else None
        missing = missing_pass_fields(note)
        touched_files = self._touched_files_for_change(resolved_project_id, change_key, note)
        applicable_rules = self._applicable_rules(repos, touched_files)

        note_wire = note_to_wire(note) if note is not None else None
        prompt: dict[str, Any] = {
            "pending": True,
            "question": "You have asked for a review. Do you want to change anything in your change document?",
            "ticketRef": resolved_ref,
            "projectId": resolved_project_id,
            "changeKey": change_key,
            "changeDocument": note_wire,
            "missingFields": missing,
            "applicableRules": applicable_rules,
            "architectureQuestion": (
                "Does this change the architecture (a new part, a new way between parts, or a rule of the guides)? "
                "If yes, PM approval is required at the plan before building."
            ),
            "changesArchitecture": note.changes_architecture if note is not None else None,
            "planRevision": note_wire["planRevision"] if note_wire is not None else 0,
            "architectureApproval": note_wire["architectureApproval"] if note_wire is not None else None,
            "architectureApprovalRequired": bool(
                note is not None
                and note.changes_architecture is True
                and not (
                    note.architecture_approval == "approved"
                    and int(note.architecture_approved_revision or 0) == int(note.plan_revision or 0)
                )
            ),
            "rulesHint": "Check the applicable rules above; add a short note only where your change departs from a rule.",
            "nextSteps": {
                "yes": (
                    "Edit the change document with activity__change_explain "
                    "(or lens-cmd activity change explain), then re-run this review request with "
                    "--confirm-document (CLI) or confirmChangeDocument=true (MCP)."
                ),
                "no": (
                    "Re-run this review request with --confirm-document (CLI) or "
                    "confirmChangeDocument=true (MCP) to send it to the reviewer now."
                ),
            },
        }
        if change_key:
            prompt["changeLink"] = format_change_link(resolved_project_id, change_key)
        return prompt

    def build_review_message_addition(self, context: dict[str, Any]) -> str | None:
        """Build the single Change Management review-message addendum when a ticket enters review.

        Called only while Change Management is active (registered on board hooks). Names the linked
        change, the ticket, and instructs the reviewer to verify and edit the builder's change
        document against the code.
        """
        project_id = str(context.get("projectId") or "").strip()
        item_id = str(context.get("itemId") or "").strip()
        item_ref = str(context.get("itemRef") or "").strip()
        if not item_id:
            return None

        resolved_project_id, item_ref, primary, repos = self._resolve_ticket_change(
            project_id=project_id,
            item_id=item_id,
            item_ref=item_ref,
        )
        if not repos or not resolved_project_id:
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

        from lens.domains.projects.review_checklist import format_reviewer_checklist_summary

        checklist_line = format_reviewer_checklist_summary()
        lines.append(
            f"Check the builder's change document against what was really built ({checklist_line}). "
            "Edit the document with activity__change_explain where needed, then record pass or stop with "
            "activity__change_verdict (pass requires title, summary, before, now, importance, and tags; "
            "wrong way or unclear document is a hold with a comment or reason)."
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
        read_only: bool = False,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        bounded = max(1, min(MAX_PAGE_LIMIT, int(limit)))
        parsed_merges_cursor = _parse_merge_cursor(merges_cursor)
        parsed_branches_cursor = _parse_cursor(branches_cursor)
        parsed_older_cursor = _parse_cursor(older_branches_cursor)
        effective_include_older = bool(include_older_branches or parsed_older_cursor is not None)
        before_ts = (parsed_merges_cursor[0] // 1000) if parsed_merges_cursor else None
        merge_fetch_limit = bounded

        config = self.store.read_config(project_id) if read_only else self.store.ensure_config(project_id)
        if not read_only:
            self.reconcile_pending_merge_batches(project_id, repo_id=repo_id)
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
        repo_meta_by_id: dict[str, dict[str, Any]] = {}

        for repo in repos:
            label = repo.label or os.path.basename(repo.real)
            line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
            line_ref = line_cfg.get("ref") if isinstance(line_cfg, dict) else None
            line_oid = line_cfg.get("oid") if isinstance(line_cfg, dict) else None
            former_refs = _line_former_refs(line_cfg)
            data = self.reader.list_repo_changes(
                repo.id,
                label,
                repo.real,
                limit=merge_fetch_limit,
                before_ts=before_ts,
                include_unmerged=include_unmerged or effective_include_older,
                line_ref=line_ref,
                line_oid=line_oid,
                former_refs=former_refs,
            )
            repo_meta = data["repo"]
            repo_meta_by_id[repo_meta["id"]] = repo_meta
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
                "formerLineRefs": list(former_refs),
                "lineConfigured": bool(line_ref or line_oid),
                "targetBranches": list_local_target_branches(
                    repo.real,
                    default_branch=repo_meta["defaultBranch"],
                    line_ref=line_ref or repo_meta["lineRef"],
                ),
            })
            any_more_merges = any_more_merges or bool(data["hasMoreMerges"])
            if total_merges is not None and isinstance(data.get("totalMerges"), int):
                total_merges += int(data["totalMerges"])
            raw_merges.extend(data["merges"])
            raw_branches.extend(data["unmerged"])

        live = all(watched_results) if watch else self.watcher.supported

        attribution = self._load_attribution(project_id, repos, live_agents=live_agents)
        notes = self.store.list_notes(project_id)
        verdicts_by_change = self.store.list_verdicts(project_id)
        needs_you_by_change = self._open_needs_you_by_change(project_id, live_agents=live_agents)
        stored_checks = self.store.list_branch_merge_checks(project_id) if raw_branches else {}

        now_ms = self.store.now_ms()
        pending_bg_checks: list[dict[str, Any]] = []
        active_branches: list[dict[str, Any]] = []
        older_branches: list[dict[str, Any]] = []
        total_in_progress = 0
        extra_merged_count = 0
        for item in raw_branches:
            change_key = item["changeKey"]
            note_rec = notes.get(change_key)
            current_tip = str(item.get("branchTipOid") or item.get("oid") or "").strip().lower() or None
            manual_res = effective_manual_resolution(note_rec, current_tip)
            if manual_res == "not_needed":
                older_branches.append(item)
                continue
            if manual_res == "merged":
                merged_branch = {
                    **item,
                    "merged": True,
                    "endedAt": (note_rec.resolution_at if note_rec and note_rec.resolution_at else item.get("startedAt")),
                }
                raw_merges.append(merged_branch)
                extra_merged_count += 1
                continue

            stage = classify_branch_stage(
                item,
                enabled_at=enabled_at,
                attribution=attribution,
                note_rec=note_rec,
                verdicts=verdicts_by_change.get(change_key, []),
                needs_you=needs_you_by_change.get(change_key, []),
            )
            if stage == "older":
                older_branches.append(item)
                continue

            rmeta = repo_meta_by_id.get(item["repoId"])
            line_oid_val = rmeta.get("lineOid") if rmeta else None
            former_oids_val = tuple(rmeta.get("formerLineOids") or ()) if rmeta else ()
            auto_merged: dict[str, Any] | None = None
            check_state = "open"
            if rmeta and line_oid_val and item.get("branch") and item.get("oid"):
                auto_merged, check_state = self.lookup_cached_branch_merged_another_way(
                    item["repoId"],
                    branch=str(item["branch"]),
                    tip_oid=str(item["oid"]),
                    line_oid=str(line_oid_val),
                    former_line_oids=former_oids_val,
                    stored_checks=stored_checks,
                )
            if auto_merged is not None:
                merged_branch = {
                    **item,
                    "merged": True,
                    "endedAt": item.get("startedAt"),
                    "mergedAnotherWay": auto_merged,
                }
                raw_merges.append(merged_branch)
                extra_merged_count += 1
                continue

            started_at = int(item.get("startedAt") or 0)
            within_window = started_at > 0 and (now_ms - started_at) <= MERGED_CHECK_WINDOW_MS
            should_enqueue = (
                check_state == "carry_forward" or (check_state == "pending" and within_window)
            )
            if should_enqueue and rmeta and line_oid_val:
                item = {**item, "mergeCheckStatus": "pending"}
                pending_bg_checks.append({
                    "projectId": project_id,
                    "repoId": item["repoId"],
                    "label": rmeta["label"],
                    "real": rmeta["real"],
                    "branch": str(item["branch"]),
                    "tipOid": str(item["oid"]),
                    "lineOid": str(line_oid_val),
                    "formerLineOids": list(rmeta.get("formerLineOids") or ()),
                    "startedAt": started_at,
                })

            active_branches.append(item)
            if stage == "in_progress":
                total_in_progress += 1

        if pending_bg_checks and not read_only:
            self._enqueue_branch_merge_checks(pending_bg_checks)

        if total_merges is not None:
            total_merges += extra_merged_count
        if parsed_merges_cursor is not None:
            raw_merges = [item for item in raw_merges if _merge_before_cursor(item, parsed_merges_cursor)]
        raw_merges.sort(key=_merge_sort_key, reverse=True)
        has_more_merges = any_more_merges or len(raw_merges) > bounded
        page_merges = raw_merges[:bounded]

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
        if effective_include_older:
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
                repo_id=item.get("repoId"),
                branch=item.get("branch"),
                subject=item.get("subject"),
                extra_refs=extra,
            )
            for ticket in attr["tickets"]:
                if ticket["itemId"]:
                    ticket_item_ids.add(ticket["itemId"])
        builds_by_item = self._builds_by_item(ticket_item_ids, live_agents=live_agents)
        approvals_by_key, approvals_by_oid = self.store.list_active_merge_approvals(project_id)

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
                merge_approvals_by_key=approvals_by_key,
                merge_approvals_by_oid=approvals_by_oid,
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
                merge_approvals_by_key=approvals_by_key,
                merge_approvals_by_oid=approvals_by_oid,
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
            out["mergesNextCursor"] = _format_merge_cursor(tail)
        if include_unmerged and has_more_branches and page_branches:
            tail = page_branches[-1]
            ts, key = _branch_sort_key(tail)
            out["branchesNextCursor"] = f"{ts}|{key}"
        if effective_include_older:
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
        include_files: bool = True,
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
            former_refs=_line_former_refs(line_cfg),
            include_files=include_files,
        )
        gates = self.store.get_gates(project_id)
        attribution = self._load_attribution(project_id, (repo,), live_agents=live_agents)
        notes = self.store.list_notes(project_id)
        verdicts_by_change = self.store.list_verdicts(project_id)
        needs_you_by_change = self._open_needs_you_by_change(project_id, live_agents=live_agents)

        note_rec_main = notes.get(raw["changeKey"])
        raw_tip_oid = str(raw.get("branchTipOid") or raw.get("oid") or "").strip().lower() or None
        if (
            raw.get("kind") == "branch"
            and not raw.get("merged")
            and effective_manual_resolution(note_rec_main, raw_tip_oid) is None
            and raw.get("_resolvedLineOid")
            and raw.get("branch")
            and raw.get("oid")
        ):
            auto_merged = self.resolve_branch_merged_another_way(
                project_id,
                repo.id,
                label,
                repo.real,
                branch=str(raw["branch"]),
                tip_oid=str(raw["oid"]),
                line_oid=str(raw["_resolvedLineOid"]),
                former_line_oids=raw.get("_resolvedFormerLineOids") or (),
            )
            if auto_merged is not None:
                raw["merged"] = True
                raw["mergedAnotherWay"] = auto_merged

        ticket_ids: set[str] = set()
        for item in [raw, *raw.get("children", ())]:
            note_rec = notes.get(item["changeKey"])
            extra = note_rec.extra_tickets if note_rec else ()
            attr = attribution.resolve(
                oid=item.get("oid"),
                tip_oid=item.get("branchTipOid"),
                commit_oids=item.get("commitOids") or (),
                own_oids=item.get("ownCommitOids"),
                repo_id=item.get("repoId"),
                branch=item.get("branch"),
                subject=item.get("subject"),
                extra_refs=extra,
            )
            for ticket in attr["tickets"]:
                if ticket["itemId"]:
                    ticket_ids.add(ticket["itemId"])
        builds_by_item = self._builds_by_item(ticket_ids, live_agents=live_agents)
        self.reconcile_pending_merge_batches(project_id, repo_id=repo.id)
        approvals_by_key, approvals_by_oid = self.store.list_active_merge_approvals(project_id)

        enriched_children = (
            [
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
                    merge_approvals_by_key=approvals_by_key,
                    merge_approvals_by_oid=approvals_by_oid,
                )
                for child in raw.get("children", ())
            ]
            if include_files
            else []
        )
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
            merge_approvals_by_key=approvals_by_key,
            merge_approvals_by_oid=approvals_by_oid,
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
        from lens.domains.projects.review_checklist import load_reviewer_checklist

        detail["children"] = enriched_children
        detail["gates"] = gates
        detail["reviewChecklist"] = load_reviewer_checklist()["items"]
        detail["filesLoaded"] = bool(include_files)
        if include_files:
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
                detail["passPlanError"] = None
            except Exception as exc:
                logger.warning("Could not plan ticket closing for %s: %s", detail["changeKey"], exc)
                detail["passPlan"] = None
                detail["passPlanError"] = "Could not check which tickets this closes. Try again."
        else:
            detail["passPlan"] = None
            detail["passPlanError"] = None
        return detail

    def read_files(
        self,
        project_id: str,
        repo_id: str,
        *,
        oid: str | None = None,
        branch: str | None = None,
        base_oid: str | None = None,
        head_oid: str | None = None,
        has_base_oid: bool = False,
        cursor: str | None = None,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        """Second-phase read for a change: files, counts, child merges, and passPlan."""
        repo = self._find_repo(project_id, repo_id)
        config = self.store.ensure_config(project_id)
        enabled_at = int(config.enabled_at or 0)
        line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
        label = repo.label or os.path.basename(repo.real)
        bundle = self.reader.read_change_files_bundle(
            repo.id,
            label,
            repo.real,
            oid=oid,
            branch=branch,
            base_oid=base_oid,
            head_oid=head_oid,
            has_base_oid=has_base_oid,
            line_ref=line_cfg.get("ref") if isinstance(line_cfg, dict) else None,
            line_oid=line_cfg.get("oid") if isinstance(line_cfg, dict) else None,
            cursor=cursor,
        )
        raw = bundle.pop("_rawChange")
        stale = bool(bundle.pop("_stale", False))
        if stale:
            bundle["children"] = []
            bundle["passPlan"] = None
            bundle["passPlanError"] = None
            return bundle
        is_first_page = cursor is None
        enriched_children: list[dict[str, Any]] = []
        pass_plan: dict[str, Any] | None = None
        pass_plan_error: str | None = None

        if is_first_page:
            gates = self.store.get_gates(project_id)
            attribution = self._load_attribution(project_id, (repo,), live_agents=live_agents)
            notes = self.store.list_notes(project_id)
            verdicts_by_change = self.store.list_verdicts(project_id)
            needs_you_by_change = self._open_needs_you_by_change(project_id, live_agents=live_agents)

            child_list = bundle.get("children") or []
            if child_list:
                ticket_ids: set[str] = set()
                for item in child_list:
                    note_rec = notes.get(item["changeKey"])
                    extra = note_rec.extra_tickets if note_rec else ()
                    attr = attribution.resolve(
                        oid=item.get("oid"),
                        tip_oid=item.get("branchTipOid"),
                        commit_oids=item.get("commitOids") or (),
                        own_oids=item.get("ownCommitOids"),
                        repo_id=item.get("repoId"),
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
                    for child in child_list
                ]
            try:
                from lens_activity.ticket_closing import plan_pass_ticket_closing

                pass_plan = plan_pass_ticket_closing(
                    self,
                    project_id,
                    bundle["changeKey"],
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
                logger.warning("Could not plan ticket closing for %s: %s", bundle["changeKey"], exc)
                pass_plan = None
                pass_plan_error = "Could not check which tickets this closes. Try again."

        bundle["children"] = enriched_children
        bundle["passPlan"] = pass_plan
        bundle["passPlanError"] = pass_plan_error
        return bundle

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
        attribution = self._load_attribution(project_id, repos, live_agents=live_agents)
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
                former_refs=_line_former_refs(line_cfg),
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
                repo_id=item.get("repoId"),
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

    def _verify_expected_head(
        self,
        project_id: str,
        change_key: str,
        expected_head_oid: str | None,
    ) -> str:
        """Return live head OID of ``change_key``; reject if ``expected_head_oid`` no longer matches."""
        live_head = self._head_of_change(project_id, change_key)
        if expected_head_oid is None:
            return live_head
        clean_expected = expected_head_oid.strip().lower()
        if not re.fullmatch(r"[0-9a-f]{7,64}", clean_expected):
            raise ValueError("expectedHeadOid is not valid")
        if not live_head:
            raise ValueError("This change is no longer available. Refresh and try again.")
        matched = (
            live_head == clean_expected
            if len(clean_expected) >= 40
            else live_head.startswith(clean_expected)
        )
        if not matched:
            raise ValueError(
                "New commits arrived on this change since you opened it. "
                "Refresh and review the latest commit first."
            )
        return live_head

    def set_resolution(
        self,
        project_id: str,
        change_key: str,
        *,
        resolution: str | None,
        via: str | None = None,
        reason: str | None = None,
        by: str,
        by_name: str = "",
        expected_head_oid: str | None = None,
    ) -> Any:
        """Record or clear a manual resolution, bound to the exact reviewed branch tip."""
        clean_res = (resolution or "").strip().lower() or None
        if clean_res == "clear":
            clean_res = None
        repo_id = ""
        branch_name: str | None = None
        try:
            parsed_repo, kind, target = _parse_change_key(change_key)
            repo_id = parsed_repo
            if kind == "branch":
                branch_name = target
        except ValueError:
            pass
        verified_head = self._verify_expected_head(project_id, change_key, expected_head_oid)
        head_oid: str | None = (verified_head or None) if clean_res in ("merged", "not_needed") else None
        return self.store.set_resolution(
            project_id,
            change_key,
            resolution=resolution,
            via=via,
            reason=reason,
            by=by,
            by_name=by_name,
            repo_id=repo_id,
            branch=branch_name,
            head_oid=head_oid,
        )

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
        expected_head_oid: str | None = None,
        expected_plan_revision: int | None = None,
        checklist: Iterable[Mapping[str, Any]] | None = None,
        rule_ref: str | None = None,
        suggested_rule: str | None = None,
    ) -> Any:
        verified_head = self._verify_expected_head(project_id, change_key, expected_head_oid)
        stored_note = self.store.get_note(project_id, change_key)
        current_plan_rev = int(stored_note.plan_revision or 0) if stored_note is not None else 0
        if expected_plan_revision is not None and current_plan_rev != int(expected_plan_revision):
            raise ValueError(
                "The change plan changed since you loaded it; reload and re-review before recording a verdict."
            )
        if verdict == "pass":
            if current_plan_rev > 0 and expected_plan_revision is None:
                raise ValueError(
                    "This change has a versioned plan; provide expectedPlanRevision matching the plan you reviewed before passing."
                )
            if (
                stored_note is not None
                and stored_note.changes_architecture is True
                and not (
                    stored_note.architecture_approval == "approved"
                    and int(stored_note.architecture_approved_revision or 0) == current_plan_rev
                )
            ):
                raise ValueError(
                    "Cannot pass change yet; approve the architecture plan first."
                )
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
            commit_oid=verified_head or None,
            checklist=checklist,
            rule_ref=rule_ref,
            suggested_rule=suggested_rule,
            plan_revision=current_plan_rev,
        )

    def _resolve_change_context(
        self,
        project_id: str,
        change_key: str,
        *,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> tuple[dict[str, Any], Any]:
        repo_id, kind, target = _parse_change_key(change_key)
        oid: str | None = target if kind in ("merge", "commit") else None
        branch: str | None = target if kind == "branch" else None
        subject: str | None = None
        tip_oid: str | None = None
        commit_oids: list[str] = []
        own_oids: list[str] | None = None
        resolved_repo: Any = None
        try:
            repo = self._find_repo(project_id, repo_id)
            resolved_repo = repo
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
        attribution = self._load_attribution(
            project_id,
            (resolved_repo,) if resolved_repo is not None else (),
            live_agents=live_agents,
        )
        note = self.store.get_note(project_id, change_key)
        extra = note.extra_tickets if note else ()
        attr = attribution.resolve(
            oid=oid,
            tip_oid=tip_oid,
            commit_oids=commit_oids,
            own_oids=own_oids,
            repo_id=repo_id,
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

    def set_change_explanation(
        self,
        project_id: str,
        change_key: str,
        *,
        by: str,
        by_name: str = "",
        live_agents: Mapping[str, tuple[str, str]] | None = None,
        **fields: Any,
    ) -> Any:
        """Write or update the change document.

        The builder authors and updates the plan/explanation; the named reviewer (or an
        independent reviewer when none is named) may also edit it while checking against the code.
        Non-named third-party reviewers are refused when a specific reviewer is assigned.
        """
        is_builder = self.is_change_builder(
            project_id,
            change_key,
            actor_id=by,
            actor_name=by_name,
            live_agents=live_agents,
        )
        if not is_builder:
            self._require_named_reviewer_if_set(
                project_id,
                change_key,
                actor_id=by,
                actor_name=by_name,
                live_agents=live_agents,
            )
        by_role = "operator" if by == "operator" else ("builder" if is_builder else "reviewer")
        return self.store.set_explanation(
            project_id,
            change_key,
            by=by,
            by_name=by_name,
            by_role=by_role,
            explained_head=self._head_of_change(project_id, change_key),
            **fields,
        )

    set_reviewer_explanation = set_change_explanation

    def _head_of_change(self, project_id: str, change_key: str) -> str:
        """The newest commit of a change, or nothing where git does not say."""
        try:
            repo_id, kind, target = _parse_change_key(change_key)
            repo = self._find_repo(project_id, repo_id)
            return self.reader.head_of(repo.real, target, branch=kind == "branch") or ""
        except ValueError:
            return ""

    def add_document_addition(
        self,
        project_id: str,
        change_key: str,
        *,
        text: str,
        kind: str = "note",
        by: str,
        by_name: str = "",
        live_agents: Mapping[str, tuple[str, str]] | None = None,
        expected_plan_revision: int | None = None,
    ) -> Any:
        """Append an attributed addition (better way, existing code, forgotten, note, reply) to the change document."""
        if by == "operator":
            by_role = "operator"
        elif self.is_change_builder(
            project_id,
            change_key,
            actor_id=by,
            actor_name=by_name,
            live_agents=live_agents,
        ):
            by_role = "builder"
        else:
            self._require_named_reviewer_if_set(
                project_id,
                change_key,
                actor_id=by,
                actor_name=by_name,
                live_agents=live_agents,
            )
            by_role = "reviewer"
        return self.store.add_document_addition(
            project_id,
            change_key,
            text=text,
            kind=kind,
            by=by,
            by_name=by_name,
            by_role=by_role,
            expected_plan_revision=expected_plan_revision,
        )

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
        expected_head_oid: str | None = None,
        expected_plan_revision: int | None = None,
        checklist: Iterable[Mapping[str, Any]] | None = None,
        rule_ref: str | None = None,
        suggested_rule: str | None = None,
    ) -> Any:
        """Record an agent reviewer verdict; enforce named reviewer, no self-pass, and real stop evidence."""
        verified_head = self._verify_expected_head(project_id, change_key, expected_head_oid)
        stored_note = self.store.get_note(project_id, change_key)
        current_plan_rev = int(stored_note.plan_revision or 0) if stored_note is not None else 0
        if expected_plan_revision is not None and current_plan_rev != int(expected_plan_revision):
            raise ValueError(
                "The change plan changed since you loaded it; reload and re-review before recording a verdict."
            )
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
            missing = missing_pass_fields(stored_note)
            if missing:
                raise ValueError(
                    f"Cannot pass change yet; missing: {', '.join(missing)}."
                )
            if current_plan_rev > 0 and expected_plan_revision is None:
                raise ValueError(
                    "This change has a versioned plan; provide expectedPlanRevision matching the plan you reviewed before passing."
                )
            if (
                stored_note is not None
                and stored_note.changes_architecture is True
                and not (
                    stored_note.architecture_approval == "approved"
                    and int(stored_note.architecture_approved_revision or 0) == current_plan_rev
                )
            ):
                raise ValueError(
                    "Cannot pass change yet; architecture change requires PM plan approval first."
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
            commit_oid=verified_head or None,
            checklist=checklist,
            rule_ref=rule_ref,
            suggested_rule=suggested_rule,
            plan_revision=current_plan_rev,
        )

    def read_diff(
        self,
        project_id: str,
        repo_id: str,
        *,
        oid: str | None = None,
        branch: str | None = None,
        base_oid: str | None = None,
        head_oid: str | None = None,
        has_base_oid: bool = False,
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
            base_oid=base_oid,
            head_oid=head_oid,
            has_base_oid=has_base_oid,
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

        attribution = self._load_attribution(project_id, ordered, live_agents=live_agents)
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
            repo_id=raw.get("repoId"),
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
            repo_id=raw.get("repoId"),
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

    def reconcile_pending_merge_batches(
        self,
        project_id: str,
        *,
        repo_id: str | None = None,
    ) -> int:
        """Recover any interrupted write-ahead merge or undo intent against live Git refs."""
        pending_rows = self.store.list_pending_merge_batches(project_id, repo_id=repo_id)
        if not pending_rows:
            return 0
        repos = {r.id: r for r in _linked_repos(project_id, repo_id)}
        recovered = 0
        for batch in pending_rows:
            repo = repos.get(batch.repo_id)
            if repo is None:
                continue
            try:
                with repo_merge_lock(repo.real):
                    fresh = self.store.get_merge_batch(project_id, batch.id)
                    if fresh is None or fresh.state not in ("pending", "undo_pending"):
                        continue
                    if fresh.state == "pending":
                        if is_commit_in_local_branch(repo.real, fresh.after_oid, fresh.target_branch):
                            self.reader.invalidate(repo.real)
                            self.store.finalize_merge_batch(project_id, fresh.id)
                            recovered += 1
                        else:
                            self.store.abort_pending_merge_batch(project_id, fresh.id)
                    elif fresh.state == "undo_pending":
                        cur_oid = resolve_local_branch_oid(repo.real, fresh.target_branch)
                        if cur_oid == fresh.before_oid and not is_commit_in_local_branch(
                            repo.real, fresh.after_oid, fresh.target_branch
                        ):
                            self.reader.invalidate(repo.real)
                            self.store.mark_merge_batch_undone(
                                project_id, fresh.id, undone_by=fresh.undone_by or "operator"
                            )
                            recovered += 1
                        elif cur_oid and is_commit_in_local_branch(repo.real, fresh.after_oid, fresh.target_branch):
                            self.store.restore_merge_batch_committed(project_id, fresh.id)
            except Exception as exc:
                logger.warning("Could not reconcile pending merge batch %s: %s", batch.id, exc)
        return recovered

    @staticmethod
    def _change_ready_at_ms(enriched: Mapping[str, Any]) -> int:
        """Return the timestamp (ms) when this change actually became ready for Merge."""
        candidates: list[int] = []
        for verdict in enriched.get("verdicts") or ():
            if verdict.get("verdict") == "pass" and not verdict.get("fromBefore"):
                ts = int(verdict.get("updatedAt") or 0)
                if ts > 0:
                    candidates.append(ts)
        for build in enriched.get("builds") or ():
            if build.get("state") == "passed":
                ts = int(build.get("finishedAt") or build.get("startedAt") or 0)
                if ts > 0:
                    candidates.append(ts)
        for proof in enriched.get("proofs") or ():
            ts = int(proof.get("attachedAt") or 0)
            if ts > 0:
                candidates.append(ts)
        for ev in (enriched.get("gateEvents") or {}).values():
            if isinstance(ev, Mapping):
                ts = int(ev.get("at") or 0)
                if ts > 0:
                    candidates.append(ts)
        if candidates:
            return max(candidates)
        return int(enriched.get("startedAt") or 0)

    def _ready_changes_for_target(
        self,
        project_id: str,
        repo: Any,
        *,
        target_branch: str,
        gates: list[dict[str, str]],
        enabled_at: int,
        attribution: AttributionIndex,
        notes: dict[str, Any],
        verdicts_by_change: dict[str, list[Any]],
        needs_you_by_change: Mapping[str, list[dict[str, Any]]],
        approvals_by_key: Mapping[str, Any],
        approvals_by_oid: Mapping[str, Any],
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> list[dict[str, Any]]:
        label = repo.label or os.path.basename(repo.real)
        data = self.reader.list_repo_changes(
            repo.id,
            label,
            repo.real,
            limit=10,
            include_unmerged=True,
            line_ref=target_branch,
            line_oid=None,
            former_refs=(),
        )
        raw_branches = [
            item
            for item in data["unmerged"]
            if str(item.get("branch") or "").strip() != target_branch
        ]
        ticket_item_ids: set[str] = set()
        for item in raw_branches:
            note_rec = notes.get(item["changeKey"])
            extra = note_rec.extra_tickets if note_rec else ()
            attr = attribution.resolve(
                oid=item.get("oid"),
                tip_oid=item.get("branchTipOid"),
                commit_oids=item.get("commitOids") or (),
                own_oids=item.get("ownCommitOids"),
                repo_id=item.get("repoId"),
                branch=item.get("branch"),
                subject=item.get("subject"),
                extra_refs=extra,
            )
            for ticket in attr["tickets"]:
                if ticket["itemId"]:
                    ticket_item_ids.add(ticket["itemId"])
        builds_by_item = self._builds_by_item(ticket_item_ids, live_agents=live_agents)
        install_gate_ids = {g["id"] for g in gates if g.get("kind") == "install"}
        importance_rank = {"critical": 0, "normal": 1, "light": 2}

        ready: list[dict[str, Any]] = []
        for item in raw_branches:
            note_rec = notes.get(item["changeKey"])
            current_tip = str(item.get("branchTipOid") or item.get("oid") or "").strip().lower() or None
            if effective_manual_resolution(note_rec, current_tip) in ("not_needed", "merged"):
                continue
            enriched = self._enrich_change(
                item,
                gates=gates,
                enabled_at=enabled_at,
                attribution=attribution,
                notes=notes,
                verdicts_by_change=verdicts_by_change,
                builds_by_item=builds_by_item,
                needs_you_by_change=needs_you_by_change,
                live_agents=live_agents,
                merge_approvals_by_key=approvals_by_key,
                merge_approvals_by_oid=approvals_by_oid,
            )
            gate = enriched.get("gate") or {}
            if (
                enriched.get("historical")
                or enriched.get("inProgress")
                or enriched.get("notNeeded")
                or enriched.get("mergedAnotherWay")
                or enriched.get("merged")
            ):
                continue
            if gate.get("gateId") not in install_gate_ids:
                continue
            if gate.get("stopped") or gate.get("waitingForAnswer"):
                continue
            enriched["readyAt"] = self._change_ready_at_ms(enriched)
            ready.append(enriched)

        ready.sort(
            key=lambda c: (
                importance_rank.get(str(c.get("importance") or c.get("tag") or "").lower(), 3),
                int(c.get("readyAt") or c.get("startedAt") or 0),
                str(c.get("changeKey") or ""),
            )
        )
        return ready

    def _ready_counts_for_all_branches(
        self,
        project_id: str,
        repo: Any,
        *,
        local_branches: list[dict[str, str]],
        chosen_branch: str,
        chosen_ready: list[dict[str, Any]],
        gates: list[dict[str, str]],
        enabled_at: int,
        attribution: AttributionIndex,
        notes: dict[str, Any],
        verdicts_by_change: dict[str, list[Any]],
        needs_you_by_change: Mapping[str, list[dict[str, Any]]],
        approvals_by_key: Mapping[str, Any],
        approvals_by_oid: Mapping[str, Any],
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, int]:
        """Compute exact readyCount for EVERY local branch in O(verdict_branches) time."""
        counts: dict[str, int] = {entry["name"]: 0 for entry in local_branches}
        counts[chosen_branch] = len(chosen_ready)
        if not verdicts_by_change:
            return counts

        # Collect every local branch that has at least one verdict in this repo.
        # Only verdict-bearing branches can ever pass Review and reach the Merge gate.
        branch_oid_by_name = {entry["name"]: entry["oid"] for entry in local_branches}
        prefix = f"{repo.id}:branch:"
        candidate_branches: dict[str, str] = {}
        for ck in verdicts_by_change:
            if not ck.startswith(prefix):
                continue
            bname = ck[len(prefix):]
            if bname in branch_oid_by_name:
                candidate_branches[bname] = branch_oid_by_name[bname]

        # Track verified ready branches (branch_name -> tip_oid) starting with chosen_ready.
        ready_tips: dict[str, str] = {}
        for item in chosen_ready:
            bname = str(item.get("branch") or "").strip()
            tip = str(item.get("branchTipOid") or item.get("oid") or "").strip().lower()
            if bname and tip:
                ready_tips[bname] = tip

        # Evaluate any verdict-bearing branch already merged into chosen_branch (so it wasn't
        # in chosen_ready) against a target branch that does NOT yet contain it.
        extra_candidates = {b: oid for b, oid in candidate_branches.items() if b not in ready_tips}
        evaluated_targets: set[str] = {chosen_branch}
        for cand_branch, cand_oid in extra_candidates.items():
            missing_on = branches_missing_commit(repo.real, cand_oid)
            target_probe = next(
                (b for b in missing_on if b in branch_oid_by_name and b != cand_branch and b not in evaluated_targets),
                None,
            )
            if target_probe is None:
                continue
            evaluated_targets.add(target_probe)
            probe_ready = self._ready_changes_for_target(
                project_id,
                repo,
                target_branch=target_probe,
                gates=gates,
                enabled_at=enabled_at,
                attribution=attribution,
                notes=notes,
                verdicts_by_change=verdicts_by_change,
                needs_you_by_change=needs_you_by_change,
                approvals_by_key=approvals_by_key,
                approvals_by_oid=approvals_by_oid,
                live_agents=live_agents,
            )
            for item in probe_ready:
                bname = str(item.get("branch") or "").strip()
                tip = str(item.get("branchTipOid") or item.get("oid") or "").strip().lower()
                if bname and tip:
                    ready_tips[bname] = tip

        # One for-each-ref --no-merged=<tip> per ready candidate covers ALL local branches (even 21+, 200+).
        for cand_branch, tip_oid in ready_tips.items():
            missing_on = branches_missing_commit(repo.real, tip_oid)
            for bname in missing_on:
                if bname == chosen_branch or bname == cand_branch or bname not in counts:
                    continue
                counts[bname] += 1
        return counts

    def get_merge_queue(
        self,
        project_id: str,
        *,
        repo_id: str | None = None,
        target_branch: str | None = None,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        """Return target branches, ready changes for ``target_branch``, and recent merge batches."""
        self.reconcile_pending_merge_batches(project_id, repo_id=repo_id)
        config = self.store.ensure_config(project_id)
        enabled_at = int(config.enabled_at or 0)
        repos = _linked_repos(project_id, repo_id)
        gates = self.store.get_gates(project_id)
        if not repos:
            return {
                "projectId": project_id,
                "repoId": "",
                "repoLabel": "",
                "targetBranch": "",
                "targetOid": "",
                "targetBranches": [],
                "ready": [],
                "recentBatches": [],
                "recentMerged": [],
            }
        repo = next((r for r in repos if repo_id and r.id == repo_id), None) or repos[0]
        label = repo.label or os.path.basename(repo.real)
        line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
        line_ref = line_cfg.get("ref") if isinstance(line_cfg, dict) else None
        repo_info = self.reader.repo_info(repo.id, label, repo.real)
        local_branches = list_local_target_branches(
            repo.real,
            default_branch=repo_info.default_branch,
            line_ref=line_ref,
        )
        if not local_branches:
            return {
                "projectId": project_id,
                "repoId": repo.id,
                "repoLabel": label,
                "targetBranch": "",
                "targetOid": "",
                "targetBranches": [],
                "ready": [],
                "recentBatches": [],
                "recentMerged": [],
            }
        branch_oids = {entry["name"]: entry["oid"] for entry in local_branches}
        chosen = (target_branch or "").strip()
        if chosen:
            if chosen not in branch_oids:
                raise ValueError(f"Local target branch '{chosen}' does not exist")
        else:
            chosen = local_branches[0]["name"]
        chosen_oid = branch_oids[chosen]

        attribution = self._load_attribution(project_id, [repo], live_agents=live_agents)
        notes = self.store.list_notes(project_id)
        verdicts_by_change = self.store.list_verdicts(project_id)
        needs_you_by_change = self._open_needs_you_by_change(project_id, live_agents=live_agents)
        approvals_by_key, approvals_by_oid = self.store.list_active_merge_approvals(
            project_id, target_branch=chosen
        )

        ready = self._ready_changes_for_target(
            project_id,
            repo,
            target_branch=chosen,
            gates=gates,
            enabled_at=enabled_at,
            attribution=attribution,
            notes=notes,
            verdicts_by_change=verdicts_by_change,
            needs_you_by_change=needs_you_by_change,
            approvals_by_key=approvals_by_key,
            approvals_by_oid=approvals_by_oid,
            live_agents=live_agents,
        )

        ready_counts = self._ready_counts_for_all_branches(
            project_id,
            repo,
            local_branches=local_branches,
            chosen_branch=chosen,
            chosen_ready=ready,
            gates=gates,
            enabled_at=enabled_at,
            attribution=attribution,
            notes=notes,
            verdicts_by_change=verdicts_by_change,
            needs_you_by_change=needs_you_by_change,
            approvals_by_key=approvals_by_key,
            approvals_by_oid=approvals_by_oid,
            live_agents=live_agents,
        )

        target_branch_rows = [
            {
                "name": entry["name"],
                "oid": entry["oid"],
                "readyCount": ready_counts.get(entry["name"], 0),
            }
            for entry in local_branches
        ]

        raw_batches = self.store.list_merge_batches(
            project_id, repo_id=repo.id, target_branch=chosen, include_undone=False, limit=10
        )
        recent_batches = [
            {
                **merge_batch_to_wire(batch),
                "canUndo": bool(not batch.undone_ms and batch.after_oid == chosen_oid),
            }
            for batch in raw_batches
        ]

        recent_merged: list[dict[str, Any]] = []
        if raw_batches:
            latest = raw_batches[0]
            data_latest = self.reader.list_repo_changes(
                repo.id,
                label,
                repo.real,
                limit=max(10, len(latest.change_keys) + 5),
                include_unmerged=False,
                line_ref=chosen,
                line_oid=None,
                former_refs=(),
            )
            merge_by_oid = {
                str(m.get("oid") or "").lower(): m for m in data_latest.get("merges", ())
            }
            batch_ticket_ids: set[str] = set()
            matched_raw: list[tuple[str, dict[str, Any]]] = []
            for ck in latest.change_keys:
                m_oid = str(latest.merge_commit_oids.get(ck) or "").lower()
                raw_m = merge_by_oid.get(m_oid)
                if raw_m is None:
                    continue
                note_rec = notes.get(ck) or notes.get(raw_m["changeKey"])
                extra = note_rec.extra_tickets if note_rec else ()
                attr = attribution.resolve(
                    oid=raw_m.get("oid"),
                    tip_oid=raw_m.get("branchTipOid"),
                    commit_oids=raw_m.get("commitOids") or (),
                    own_oids=raw_m.get("ownCommitOids"),
                    repo_id=raw_m.get("repoId"),
                    branch=raw_m.get("branch"),
                    subject=raw_m.get("subject"),
                    extra_refs=extra,
                )
                for ticket in attr["tickets"]:
                    if ticket["itemId"]:
                        batch_ticket_ids.add(ticket["itemId"])
                matched_raw.append((ck, raw_m))
            builds_latest = self._builds_by_item(batch_ticket_ids, live_agents=live_agents)
            for orig_ck, raw_m in matched_raw:
                merged_notes = dict(notes)
                if raw_m["changeKey"] not in merged_notes and orig_ck in notes:
                    merged_notes[raw_m["changeKey"]] = notes[orig_ck]
                merged_verdicts = dict(verdicts_by_change)
                if raw_m["changeKey"] not in merged_verdicts and orig_ck in verdicts_by_change:
                    merged_verdicts[raw_m["changeKey"]] = verdicts_by_change[orig_ck]
                recent_merged.append(
                    self._enrich_change(
                        raw_m,
                        gates=gates,
                        enabled_at=enabled_at,
                        attribution=attribution,
                        notes=merged_notes,
                        verdicts_by_change=merged_verdicts,
                        builds_by_item=builds_latest,
                        needs_you_by_change=needs_you_by_change,
                        live_agents=live_agents,
                        merge_approvals_by_key=approvals_by_key,
                        merge_approvals_by_oid=approvals_by_oid,
                    )
                )

        return {
            "projectId": project_id,
            "repoId": repo.id,
            "repoLabel": label,
            "targetBranch": chosen,
            "targetOid": chosen_oid,
            "targetBranches": target_branch_rows,
            "ready": ready,
            "recentBatches": recent_batches,
            "recentMerged": recent_merged,
        }

    def execute_merge(
        self,
        project_id: str,
        *,
        repo_id: str | None = None,
        target_branch: str,
        expected_target_oid: str | None = None,
        change_keys: Iterable[str] | None = None,
        expected_head_oids: Mapping[str, str] | None = None,
        checked_keys: Iterable[str] = (),
        mode: str = "walkthrough",
        actor_id: str = "operator",
        actor_name: str = "You",
        proof_message_id: str | None = None,
        proof_text: str | None = None,
        proof_sender: str | None = None,
        proof_recipient: str | None = None,
        proof_at: int = 0,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        """Execute a pinned, all-or-nothing merge with write-ahead intent and live revalidation."""
        self.reconcile_pending_merge_batches(project_id, repo_id=repo_id)
        queue = self.get_merge_queue(
            project_id,
            repo_id=repo_id,
            target_branch=target_branch,
            live_agents=live_agents,
        )
        if not queue["repoId"]:
            raise ValueError("Linked repository unavailable")
        repo = self._find_repo(project_id, queue["repoId"])
        live_target_oid = str(queue["targetOid"] or "").strip().lower()
        pinned_target_oid = (expected_target_oid or "").strip().lower()
        if not pinned_target_oid:
            return {
                "status": "pin_required",
                "targetBranch": queue["targetBranch"],
                "currentTargetOid": live_target_oid,
                "message": "expectedTargetOid is required to merge safely.",
                "queue": queue,
            }
        if pinned_target_oid != live_target_oid:
            return {
                "status": "branch_moved",
                "targetBranch": queue["targetBranch"],
                "expectedTargetOid": pinned_target_oid,
                "currentTargetOid": live_target_oid,
                "message": (
                    f"Target branch '{queue['targetBranch']}' moved to {live_target_oid[:9]} "
                    f"(expected {pinned_target_oid[:9]}). Refresh and review before retrying."
                ),
                "queue": queue,
            }

        requested_keys = [str(k).strip() for k in (change_keys or ()) if str(k).strip()]
        if not requested_keys:
            return {
                "status": "pin_required",
                "targetBranch": queue["targetBranch"],
                "currentTargetOid": live_target_oid,
                "message": "Exact changeKeys from the reviewed queue are required.",
                "queue": queue,
            }
        pinned_heads = {
            str(k).strip(): str(v).strip().lower()
            for k, v in (expected_head_oids or {}).items()
            if str(k).strip() and str(v).strip()
        }
        missing_pins = [k for k in requested_keys if k not in pinned_heads]
        if missing_pins:
            return {
                "status": "pin_required",
                "targetBranch": queue["targetBranch"],
                "currentTargetOid": live_target_oid,
                "notReadyChangeKeys": missing_pins,
                "message": "expectedHeadOids must pin every selected change.",
                "queue": queue,
            }

        ready_by_key = {item["changeKey"]: item for item in queue["ready"]}
        not_ready = [k for k in requested_keys if k not in ready_by_key]
        if not_ready:
            return {
                "status": "not_ready",
                "targetBranch": queue["targetBranch"],
                "notReadyChangeKeys": not_ready,
                "message": "One or more selected changes are no longer ready to merge into this branch.",
                "queue": queue,
            }
        order_idx = {item["changeKey"]: idx for idx, item in enumerate(queue["ready"])}
        selected_items = [ready_by_key[k] for k in requested_keys]
        selected_items.sort(key=lambda item: order_idx.get(item["changeKey"], 999999))

        # Capture exact pre-staging readiness and verdict revision signatures so a same-head
        # stop + reapproval during staging is caught before any Git ref moves.
        initial_verdicts = self.store.list_verdicts(project_id)
        initial_verdict_sigs = {
            item["changeKey"]: _verdict_revision_signature(initial_verdicts.get(item["changeKey"], ()))
            for item in selected_items
        }
        initial_freshness = {
            item["changeKey"]: (
                int(item.get("readyAt") or item.get("startedAt") or 0),
                initial_verdict_sigs[item["changeKey"]],
            )
            for item in selected_items
        }

        # For PM agent approve-all, reject stale or already-consumed proof messages before staging.
        proof_ms: int | None = None
        if mode == "agent_approve_all" or proof_message_id:
            if not proof_message_id:
                raise ValueError("proofMessageId is required for PM approve-all")
            if self.store.has_used_proof_message(project_id, proof_message_id):
                raise ValueError("Approval proof message was already used for another merge batch")
            if int(proof_at or 0) <= 0:
                raise ValueError("Approval proof message is missing a verified timestamp")
            proof_ms = int(proof_at) * 1000 if int(proof_at) < 10_000_000_000 else int(proof_at)
            latest_ready_ms = max(
                int(item.get("readyAt") or item.get("startedAt") or 0)
                for item in selected_items
            )
            if latest_ready_ms > 0 and proof_ms < latest_ready_ms:
                raise ValueError(
                    "Approval proof message predates the readiness of one or more selected changes"
                )

        candidates: list[MergeCandidate] = []
        for item in selected_items:
            ck = item["changeKey"]
            branch = str(item.get("branch") or "").strip()
            exp_head = pinned_heads[ck]
            if not branch:
                return {
                    "status": "not_ready",
                    "targetBranch": queue["targetBranch"],
                    "notReadyChangeKeys": [ck],
                    "message": f"Change '{item.get('title') or ck}' has no local branch tip to merge.",
                    "queue": queue,
                }
            candidates.append(
                MergeCandidate(
                    change_key=ck,
                    title=str(item.get("title") or branch),
                    branch=branch,
                    expected_head_oid=exp_head,
                )
            )

        pending_holder: dict[str, Any] = {
            "batch": None,
            "not_ready": None,
            "stale_proof": None,
            "reapproved": False,
        }
        ordered_selected_keys = [c.change_key for c in candidates]

        def _revalidate_and_persist_intent(
            before_oid: str, after_oid: str, commit_map: dict[str, str]
        ) -> None:
            # Revalidate live eligibility AND verdict/readiness freshness right before
            # touching Git so a change stopped, modified, or stopped-and-reapproved at the
            # same head during staging is refused before any ref moves.
            self.reader.invalidate(repo.real)
            fresh_config = self.store.read_config(project_id)
            fresh_gates = self.store.get_gates(project_id)
            fresh_attr = self._load_attribution(project_id, [repo], live_agents=live_agents)
            fresh_notes = self.store.list_notes(project_id)
            fresh_verdicts = self.store.list_verdicts(project_id)
            fresh_needs = self._open_needs_you_by_change(project_id, live_agents=live_agents)
            fresh_app_key, fresh_app_oid = self.store.list_active_merge_approvals(
                project_id, target_branch=queue["targetBranch"]
            )
            fresh_ready = self._ready_changes_for_target(
                project_id,
                repo,
                target_branch=queue["targetBranch"],
                gates=fresh_gates,
                enabled_at=int(fresh_config.enabled_at or 0),
                attribution=fresh_attr,
                notes=fresh_notes,
                verdicts_by_change=fresh_verdicts,
                needs_you_by_change=fresh_needs,
                approvals_by_key=fresh_app_key,
                approvals_by_oid=fresh_app_oid,
                live_agents=live_agents,
            )
            fresh_by_key = {item["changeKey"]: item for item in fresh_ready}
            lost = [
                c.change_key
                for c in candidates
                if c.change_key not in fresh_by_key
                or str(
                    fresh_by_key[c.change_key].get("branchTipOid")
                    or fresh_by_key[c.change_key].get("oid")
                    or ""
                ).strip().lower()
                != c.expected_head_oid
            ]
            if lost:
                pending_holder["not_ready"] = lost
                raise RuntimeError("eligibility_lost")

            # Recheck proof freshness against post-staging readyAt for same-head stop/reapproval.
            if proof_ms is not None:
                fresh_latest_ready_ms = max(
                    int(
                        fresh_by_key[c.change_key].get("readyAt")
                        or fresh_by_key[c.change_key].get("startedAt")
                        or 0
                    )
                    for c in candidates
                )
                if fresh_latest_ready_ms > 0 and proof_ms < fresh_latest_ready_ms:
                    pending_holder["stale_proof"] = (
                        "Approval proof message predates the readiness of one or more selected changes"
                    )
                    raise RuntimeError("stale_proof")

            # Reject any same-head verdict/readiness churn that occurred during staging.
            churned: list[str] = []
            for c in candidates:
                init_ready_at, init_verdict_sig = initial_freshness[c.change_key]
                fresh_ready_at = int(
                    fresh_by_key[c.change_key].get("readyAt")
                    or fresh_by_key[c.change_key].get("startedAt")
                    or 0
                )
                fresh_verdict_sig = _verdict_revision_signature(fresh_verdicts.get(c.change_key, ()))
                if fresh_ready_at != init_ready_at or fresh_verdict_sig != init_verdict_sig:
                    churned.append(c.change_key)
            if churned:
                pending_holder["not_ready"] = churned
                pending_holder["reapproved"] = True
                raise RuntimeError("freshness_changed")

            try:
                pending_holder["batch"] = self.store.create_pending_merge_batch(
                    project_id,
                    repo_id=repo.id,
                    target_branch=queue["targetBranch"],
                    before_oid=before_oid,
                    after_oid=after_oid,
                    mode=mode,
                    actor_id=actor_id,
                    actor_name=actor_name,
                    change_keys=ordered_selected_keys,
                    checked_keys=checked_keys,
                    merge_commit_oids=commit_map,
                    proof_message_id=proof_message_id,
                    proof_text=proof_text,
                    proof_sender=proof_sender,
                    proof_recipient=proof_recipient,
                    proof_at=proof_at,
                    expected_verdict_revisions=initial_verdict_sigs,
                )
            except MergeEligibilityChangedError as exc:
                pending_holder["not_ready"] = list(exc.change_keys)
                raise RuntimeError("eligibility_lost") from exc

        exec_res = execute_branch_merges(
            repo.real,
            target_branch=queue["targetBranch"],
            expected_target_oid=pinned_target_oid,
            candidates=candidates,
            before_ref_update=_revalidate_and_persist_intent,
        )
        pending_batch = pending_holder["batch"]
        if exec_res.status != "merged":
            if pending_batch is not None:
                try:
                    self.store.abort_pending_merge_batch(project_id, pending_batch.id)
                except Exception:
                    pass
            refreshed = self.get_merge_queue(
                project_id,
                repo_id=repo.id,
                target_branch=queue["targetBranch"],
                live_agents=live_agents,
            )
            if pending_holder["stale_proof"]:
                raise ValueError(str(pending_holder["stale_proof"]))
            if pending_holder["not_ready"]:
                msg = (
                    "One or more selected changes were updated or reapproved while staging. Refresh before merging."
                    if pending_holder["reapproved"]
                    else "One or more selected changes lost eligibility while staging. Nothing was merged."
                )
                return {
                    "status": "not_ready",
                    "targetBranch": queue["targetBranch"],
                    "notReadyChangeKeys": list(pending_holder["not_ready"]),
                    "message": msg,
                    "queue": refreshed,
                }
            failure_out: dict[str, Any] = {
                "status": exec_res.status,
                "targetBranch": exec_res.target_branch,
                "expectedTargetOid": pinned_target_oid,
                "currentTargetOid": exec_res.current_target_oid,
                "conflictingFiles": list(exec_res.conflicting_files),
                "message": exec_res.message,
                "queue": refreshed,
            }
            if exec_res.conflicting_change_key is not None:
                failure_out["conflictingChangeKey"] = exec_res.conflicting_change_key
            if exec_res.conflicting_title is not None:
                failure_out["conflictingTitle"] = exec_res.conflicting_title
            if exec_res.moved_change_key is not None:
                failure_out["movedChangeKey"] = exec_res.moved_change_key
            if exec_res.worktree_path is not None:
                failure_out["worktreePath"] = exec_res.worktree_path
            return failure_out

        self.reader.invalidate(repo.real)
        assert pending_batch is not None
        batch, approvals = self.store.finalize_merge_batch(project_id, pending_batch.id)
        refreshed = self.get_merge_queue(
            project_id,
            repo_id=repo.id,
            target_branch=exec_res.target_branch,
            live_agents=live_agents,
        )
        return {
            "status": "merged",
            "targetBranch": exec_res.target_branch,
            "mergedCount": len(exec_res.merged_change_keys),
            "batch": {
                **merge_batch_to_wire(batch),
                "canUndo": True,
            },
            "approvals": [merge_approval_to_wire(app) for app in approvals if app is not None],
            "queue": refreshed,
        }

    def undo_merge(
        self,
        project_id: str,
        *,
        batch_id: str,
        undone_by: str = "operator",
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        """Undo a Lens-recorded merge batch with write-ahead undo intent and safe CAS."""
        self.reconcile_pending_merge_batches(project_id)
        batch = self.store.get_merge_batch(project_id, batch_id)
        if batch is None:
            raise ValueError("Merge batch not found")
        if batch.state == "undone" or batch.undone_ms:
            raise ValueError("Merge batch was already undone")
        if batch.state != "committed":
            raise ValueError("Merge batch is not in a committed state")
        repo = self._find_repo(project_id, batch.repo_id)

        undo_marked = {"done": False}

        def _persist_undo_intent() -> None:
            self.store.mark_merge_batch_undo_pending(project_id, batch_id, undone_by=undone_by)
            undo_marked["done"] = True

        undo_res = undo_branch_merge_batch(
            repo.real,
            target_branch=batch.target_branch,
            before_oid=batch.before_oid,
            after_oid=batch.after_oid,
            before_ref_update=_persist_undo_intent,
        )
        if undo_res.status != "undone":
            if undo_marked["done"]:
                try:
                    self.store.restore_merge_batch_committed(project_id, batch_id)
                except Exception:
                    pass
            refreshed = self.get_merge_queue(
                project_id,
                repo_id=repo.id,
                target_branch=batch.target_branch,
                live_agents=live_agents,
            )
            failure_out: dict[str, Any] = {
                "status": undo_res.status,
                "targetBranch": undo_res.target_branch,
                "beforeOid": undo_res.before_oid,
                "afterOid": undo_res.after_oid,
                "currentTargetOid": undo_res.current_target_oid,
                "message": undo_res.message,
                "queue": refreshed,
            }
            if undo_res.worktree_path is not None:
                failure_out["worktreePath"] = undo_res.worktree_path
            return failure_out

        self.reader.invalidate(repo.real)
        updated = self.store.mark_merge_batch_undone(project_id, batch_id, undone_by=undone_by)
        refreshed = self.get_merge_queue(
            project_id,
            repo_id=repo.id,
            target_branch=batch.target_branch,
            live_agents=live_agents,
        )
        return {
            "status": "undone",
            "targetBranch": updated.target_branch,
            "batch": merge_batch_to_wire(updated),
            "queue": refreshed,
        }
