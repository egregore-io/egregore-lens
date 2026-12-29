"""Host-data store for everything git does not know about a change.

Holds plain-language explanation, code reading steps, before/now summaries,
attached proof, tags, verdicts, manual ticket links, recorded gate events, and
customisable gates per project. Never invents words, proof, or verdicts.
"""
from __future__ import annotations

import hashlib
import re
import time
from collections.abc import Callable, Iterable, Mapping
from typing import Any

from pydantic import Field

from lens.plugin.data import Filter, LensRecord

CHANGES_LANE = "lens.activity/changes"
CHANGES_STORE = "changes"

VALID_TAGS = frozenset({"critical", "normal", "light"})
VALID_VERDICTS = frozenset({"pass", "stop", "withdrawn"})
VALID_RESOLUTIONS = frozenset({"merged", "not_needed"})
VALID_ARCHITECTURE_DECISIONS = frozenset({"approved", "rejected"})
VALID_PROOF_KINDS = frozenset({"test_flip", "metric", "run", "picture"})
VALID_GATE_KINDS = frozenset({"review", "tests", "install", "done", "custom"})
VALID_MERGE_BATCH_MODES = frozenset({"walkthrough", "approve_all", "agent_approve_all"})
VALID_MERGE_APPROVAL_KINDS = frozenset({"checked_by_you", "approved_no_review", "approved_via_agent"})
VALID_MERGE_BATCH_STATES = frozenset({"pending", "committed", "aborted", "undo_pending", "undone"})
MAX_PROOF_TEXT_CHARS = 1200

_GATE_ID_RE = re.compile(r"^[a-z][a-z0-9_-]{0,39}$")
_TICKET_REF_RE = re.compile(r"^T-[1-9][0-9]{0,15}$")
_OPAQUE_ID_RE = re.compile(r"^(?:a_|agt_|s_)[A-Za-z0-9][A-Za-z0-9_-]*$")


def _safe_actor_name(name: str | None, actor_id: str | None) -> str:
    """Return a human-readable actor label; never expose internal opaque IDs."""
    clean_name = (name or "").strip()
    if clean_name and not _OPAQUE_ID_RE.fullmatch(clean_name):
        return clean_name
    clean_id = (actor_id or "").strip()
    if clean_id == "operator":
        return "You"
    if clean_id and not _OPAQUE_ID_RE.fullmatch(clean_id):
        return clean_id
    return "An agent"

DEFAULT_GATES: tuple[dict[str, str], ...] = (
    {"id": "review", "name": "Review", "hint": "An agent reads it", "kind": "review"},
    {"id": "tests", "name": "Tests", "hint": "All tests pass, and it runs", "kind": "tests"},
    {"id": "install", "name": "Merge", "hint": "", "kind": "install"},
    {"id": "done", "name": "Merged", "hint": "", "kind": "done"},
)


class ChangeNote(LensRecord):
    __store__ = CHANGES_STORE
    __collection__ = "change_notes"

    project_id: str
    change_key: str
    repo_id: str = ""
    oid: str | None = None
    branch: str | None = None
    title: str | None = None
    explanation: str | None = None
    before_text: str | None = None
    now_text: str | None = None
    diagram: str | None = None
    existing_used: list[str] = Field(default_factory=list)
    rules_checked: list[dict[str, Any]] = Field(default_factory=list)
    changes_architecture: bool | None = None
    architecture_note: str | None = None
    plan_revision: int = 0
    architecture_approval: str | None = None
    architecture_approved_by: str | None = None
    architecture_approved_by_name: str | None = None
    architecture_approval_note: str | None = None
    architecture_approved_at: int = 0
    architecture_approved_revision: int = 0
    implications: dict[str, str] = Field(default_factory=dict)
    steps: list[dict[str, Any]] = Field(default_factory=list)
    proofs: list[dict[str, Any]] = Field(default_factory=list)
    tag: str | None = None
    tag_reason: str | None = None
    tags: list[str] = Field(default_factory=list)
    builder_note: str | None = None
    builder_note_by: str | None = None
    builder_note_by_name: str | None = None
    extra_tickets: list[str] = Field(default_factory=list)
    gate_events: dict[str, dict[str, Any]] = Field(default_factory=dict)
    merge_close_effects: dict[str, Any] = Field(default_factory=dict)
    ready_for_review: bool = False
    builder_id: str | None = None
    builder_name: str | None = None
    reviewer_id: str | None = None
    reviewer_name: str | None = None
    written_by: str | None = None
    written_by_name: str | None = None
    written_by_role: str | None = None
    initial_plan: dict[str, Any] | None = None
    revisions: list[dict[str, Any]] = Field(default_factory=list)
    document_additions: list[dict[str, Any]] = Field(default_factory=list)
    resolution: str | None = None
    resolution_via: str | None = None
    resolution_reason: str | None = None
    resolution_by: str | None = None
    resolution_by_name: str | None = None
    resolution_at: int = 0
    #: Exact branch tip commit when manual resolution was recorded; new commits reopen the branch.
    resolution_head_oid: str = ""
    #: The newest commit when the words were written. Empty for those written before this was kept.
    explained_head: str = ""
    updated_ms: int = 0


# Reviews of one reviewer kept behind the current one.
EARLIER_REVIEWS_KEPT = 30


class ChangeVerdict(LensRecord):
    __store__ = CHANGES_STORE
    __collection__ = "change_verdicts"

    project_id: str
    change_key: str
    actor_id: str
    actor_name: str
    verdict: str
    reason: str | None = None
    comment_id: str | None = None
    comment_count: int = 0
    ticket_effects: dict[str, Any] = Field(default_factory=dict)
    # What this reviewer said before, oldest first.
    earlier: list[dict[str, Any]] = Field(default_factory=list)
    checklist: list[dict[str, Any]] = Field(default_factory=list)
    rule_ref: str | None = None
    suggested_rule: str | None = None
    plan_revision: int | None = None
    commit_oid: str | None = None
    updated_ms: int = 0


class ProjectGates(LensRecord):
    __store__ = CHANGES_STORE
    __collection__ = "project_gates"

    project_id: str
    gates: list[dict[str, str]] = Field(default_factory=list)
    updated_ms: int = 0


class ProjectConfig(LensRecord):
    """Per-project Changes settings: when Changes was enabled and which line each repo follows."""

    __store__ = CHANGES_STORE
    __collection__ = "project_config"

    project_id: str
    enabled_at: int = 0
    merge_close_since: int = 0
    merge_close_tips: dict[str, str] = Field(default_factory=dict)
    lines: dict[str, dict[str, Any]] = Field(default_factory=dict)
    updated_ms: int = 0


class ChangeReminder(LensRecord):
    """Once-only reminder receipt so a reviewer is nudged at most once per trigger/revision."""

    __store__ = CHANGES_STORE
    __collection__ = "change_reminders"

    project_id: str
    change_key: str
    reviewer_id: str
    trigger: str
    token: str
    head_oid: str = ""
    sent_ms: int = 0


class BranchMergeCheck(LensRecord):
    """Cached automatic merged-another-way check per (project, repo, branch) pinned to (tip_oid, target_sig)."""

    __store__ = CHANGES_STORE
    __collection__ = "branch_merge_checks"

    project_id: str
    repo_id: str
    branch: str
    tip_oid: str
    line_oid: str
    target_sig: str = ""
    proven_line_oid: str = ""
    status: str = "open"
    via_oid: str | None = None
    via_subject: str | None = None
    checked_ms: int = 0


class ChangeMergeBatch(LensRecord):
    """Recorded local branch merge batch with exact before/after commits for safe CAS undo."""

    __store__ = CHANGES_STORE
    __collection__ = "change_merge_batches"

    project_id: str
    repo_id: str
    target_branch: str
    before_oid: str
    after_oid: str
    state: str = "committed"
    mode: str = "walkthrough"
    actor_id: str = "operator"
    actor_name: str = "You"
    change_keys: list[str] = Field(default_factory=list)
    checked_keys: list[str] = Field(default_factory=list)
    merge_commit_oids: dict[str, str] = Field(default_factory=dict)
    proof_message_id: str | None = None
    proof_text: str | None = None
    proof_sender: str | None = None
    proof_recipient: str | None = None
    proof_at: int = 0
    created_ms: int = 0
    undone_ms: int = 0
    undone_by: str | None = None


class ChangeMergeApproval(LensRecord):
    """Plain-grey provenance recording how a change entered a target branch."""

    __store__ = CHANGES_STORE
    __collection__ = "change_merge_approvals"

    project_id: str
    batch_id: str
    repo_id: str
    change_key: str
    merge_oid: str
    target_branch: str
    kind: str
    actor_id: str = "operator"
    actor_name: str = "You"
    proof_message_id: str | None = None
    proof_text: str | None = None
    proof_sender: str | None = None
    proof_recipient: str | None = None
    proof_at: int = 0
    created_ms: int = 0
    undone_ms: int = 0


def merge_approval_label(kind: str, actor_name: str | None, actor_id: str | None) -> str:
    if kind == "checked_by_you":
        return "Checked by you"
    if kind == "approved_via_agent":
        agent = _safe_actor_name(actor_name, actor_id)
        return f"Approved by you through {agent}, no further review"
    return "Approved, no further review"


def merge_approval_to_wire(rec: ChangeMergeApproval | None) -> dict[str, Any] | None:
    if rec is None or rec.undone_ms:
        return None
    proof: dict[str, Any] | None = None
    if rec.proof_message_id:
        proof = {
            "messageId": rec.proof_message_id,
            "text": rec.proof_text or "",
            "sender": rec.proof_sender or "You",
            "recipient": rec.proof_recipient or _safe_actor_name(rec.actor_name, rec.actor_id),
            "at": rec.proof_at or None,
        }
    return {
        "kind": rec.kind,
        "label": merge_approval_label(rec.kind, rec.actor_name, rec.actor_id),
        "batchId": rec.batch_id,
        "repoId": rec.repo_id,
        "targetBranch": rec.target_branch,
        "mergeOid": rec.merge_oid,
        "actorName": _safe_actor_name(rec.actor_name, rec.actor_id),
        "createdAt": rec.created_ms or None,
        "proof": proof,
    }


def merge_batch_to_wire(rec: ChangeMergeBatch) -> dict[str, Any]:
    proof: dict[str, Any] | None = None
    if rec.proof_message_id:
        proof = {
            "messageId": rec.proof_message_id,
            "text": rec.proof_text or "",
            "sender": rec.proof_sender or "You",
            "recipient": rec.proof_recipient or _safe_actor_name(rec.actor_name, rec.actor_id),
            "at": rec.proof_at or None,
        }
    return {
        "batchId": rec.id,
        "projectId": rec.project_id,
        "repoId": rec.repo_id,
        "targetBranch": rec.target_branch,
        "beforeOid": rec.before_oid,
        "afterOid": rec.after_oid,
        "state": rec.state,
        "mode": rec.mode,
        "actorName": _safe_actor_name(rec.actor_name, rec.actor_id),
        "changeKeys": list(rec.change_keys),
        "checkedKeys": list(rec.checked_keys),
        "mergeCommitOids": dict(rec.merge_commit_oids),
        "createdAt": rec.created_ms or None,
        "undoneAt": rec.undone_ms or None,
        "proof": proof,
    }


def _record_key(*parts: str) -> str:
    return hashlib.sha256("\0".join(parts).encode("utf-8")).hexdigest()[:32]


def _clean_line(value: str | None, *, name: str, limit: int = 240, required: bool = False) -> str | None:
    if value is None:
        if required:
            raise ValueError(f"{name} is required")
        return None
    text = value.strip()
    if not text:
        if required:
            raise ValueError(f"{name} cannot be empty")
        return None
    if "\n" in text or "\r" in text or not text.isprintable():
        raise ValueError(f"{name} must be a single line of text")
    return text[:limit]


def _clean_block(value: str | None, *, limit: int = 4000) -> str | None:
    if value is None:
        return None
    cleaned = "".join(ch if ch.isprintable() or ch == "\n" else " " for ch in value).strip()
    return cleaned[:limit] if cleaned else None


def _normalize_steps(raw_steps: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    steps: list[dict[str, Any]] = []
    for item in list(raw_steps)[:40]:
        if not isinstance(item, dict):
            raise ValueError("each step must be an object")
        title = _clean_line(str(item.get("title") or ""), name="step title", limit=160, required=True)
        text = _clean_block(item.get("text"), limit=1200) or ""
        raw_files = item.get("files")
        files: list[str] = []
        if isinstance(raw_files, list):
            for entry in raw_files[:30]:
                clean_path = _clean_line(str(entry), name="step file", limit=400, required=True)
                if clean_path and clean_path not in files:
                    files.append(clean_path)
        diagram = _clean_line(item.get("diagram"), name="diagram", limit=64) if item.get("diagram") else None
        step_obj: dict[str, Any] = {"title": title, "text": text, "files": files}
        if diagram:
            step_obj["diagram"] = diagram
        steps.append(step_obj)
    return steps


def _normalize_implications(raw: dict[str, Any] | None) -> dict[str, str]:
    if not raw:
        return {}
    allowed = ("easier", "harder", "canBreak", "wayBack")
    out: dict[str, str] = {}
    for key in allowed:
        val = _clean_block(raw.get(key), limit=600)
        if val:
            out[key] = val
    return out


def _normalize_existing_used(raw: Iterable[str] | None) -> list[str]:
    if raw is None:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for entry in list(raw)[:20]:
        clean = _clean_block(str(entry or ""), limit=400)
        if clean and clean not in seen:
            seen.add(clean)
            out.append(clean)
    return out


def _normalize_rules_checked(raw: Iterable[dict[str, Any]] | None) -> list[dict[str, Any]]:
    if raw is None:
        return []
    out: list[dict[str, Any]] = []
    for entry in list(raw)[:24]:
        if not isinstance(entry, dict):
            raise ValueError("each rule check must be an object")
        rule = _clean_line(str(entry.get("rule") or ""), name="rule", limit=240, required=True)
        item: dict[str, Any] = {"rule": rule}
        link = _clean_line(str(entry.get("link") or ""), name="rule link", limit=400) if entry.get("link") else None
        if link:
            item["link"] = link
        status = _clean_line(str(entry.get("status") or ""), name="rule status", limit=40) if entry.get("status") else None
        if status:
            item["status"] = status
        departure = _clean_block(entry.get("departure"), limit=600) if entry.get("departure") else None
        if departure:
            item["departure"] = departure
        out.append(item)
    return out


def _build_plan_snapshot(
    *,
    title: str | None,
    explanation: str | None,
    before_text: str | None,
    now_text: str | None,
    diagram: str | None,
    steps: list[dict[str, Any]],
    existing_used: list[str],
    rules_checked: list[dict[str, Any]],
    changes_architecture: bool | None,
    architecture_note: str | None,
    importance: str | None,
    tags: list[str],
    head_oid: str,
    by: str,
    by_name: str,
    by_role: str,
    written_at: int,
) -> dict[str, Any]:
    return {
        "title": title,
        "summary": explanation,
        "before": before_text,
        "now": now_text,
        "diagram": diagram,
        "steps": [dict(step) for step in steps],
        "existingUsed": list(existing_used),
        "rulesChecked": [dict(rule) for rule in rules_checked],
        "changesArchitecture": changes_architecture,
        "architectureNote": architecture_note,
        "importance": importance,
        "tags": list(tags),
        "headOid": head_oid or None,
        "writtenBy": by,
        "writtenByName": by_name,
        "role": by_role,
        "writtenAt": written_at,
    }


def _normalize_proof(
    proof: dict[str, Any],
    *,
    by: str,
    by_name: str,
    now_ms: int,
) -> dict[str, Any]:
    kind = str(proof.get("kind") or "").strip()
    if kind not in VALID_PROOF_KINDS:
        raise ValueError("proof kind must be test_flip, metric, run, or picture")
    label = _clean_line(str(proof.get("label") or ""), name="proof label", limit=240, required=True)
    entry: dict[str, Any] = {
        "id": _record_key(kind, label or "", str(now_ms), by)[:16],
        "kind": kind,
        "label": label,
        "by": by,
        "byName": _safe_actor_name(by_name, by),
        "attachedAt": now_ms,
    }
    if kind == "test_flip":
        entry["before"] = _clean_line(str(proof.get("before") or "failed"), name="before", limit=64, required=True)
        entry["now"] = _clean_line(str(proof.get("now") or "passed"), name="now", limit=64, required=True)
        if proof.get("runKey"):
            entry["runKey"] = _clean_line(str(proof["runKey"]), name="runKey", limit=80)
    elif kind == "metric":
        entry["before"] = _clean_line(str(proof.get("before") or ""), name="before", limit=80, required=True)
        entry["now"] = _clean_line(str(proof.get("now") or ""), name="now", limit=80, required=True)
    elif kind == "run":
        passed = proof.get("passed")
        total = proof.get("total")
        if type(passed) is not int or type(total) is not int or passed < 0 or total < 1 or passed > total:
            raise ValueError("run proof requires integer passed and total with 0 <= passed <= total")
        entry["passed"] = passed
        entry["total"] = total
        if proof.get("logPath"):
            entry["logPath"] = _clean_line(str(proof["logPath"]), name="logPath", limit=1000)
    elif kind == "picture":
        entry["path"] = _clean_line(str(proof.get("path") or ""), name="path", limit=1000, required=True)
        entry["tall"] = bool(proof.get("tall", False))
    return entry


def normalize_gates(raw_gates: Iterable[dict[str, Any]]) -> list[dict[str, str]]:
    gates: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in list(raw_gates)[:12]:
        if not isinstance(item, dict):
            raise ValueError("each gate must be an object")
        gate_id = str(item.get("id") or "").strip().lower()
        if not _GATE_ID_RE.fullmatch(gate_id):
            raise ValueError("gate id is not valid")
        if gate_id in seen:
            raise ValueError(f"duplicate gate id {gate_id}")
        seen.add(gate_id)
        name = _clean_line(str(item.get("name") or ""), name="gate name", limit=60, required=True)
        hint = _clean_line(str(item.get("hint") or ""), name="gate hint", limit=140) or ""
        kind = str(item.get("kind") or ("custom" if gate_id not in VALID_GATE_KINDS else gate_id)).strip().lower()
        if kind not in VALID_GATE_KINDS:
            raise ValueError("gate kind is not valid")
        gates.append({"id": gate_id, "name": name or gate_id, "hint": hint, "kind": kind})
    if not gates:
        raise ValueError("at least one gate is required")
    return gates


def _normalize_tags(raw_tags: Iterable[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for item in list(raw_tags)[:12]:
        if not isinstance(item, str):
            raise ValueError("each tag must be a short word")
        cleaned = _clean_line(item, name="tag", limit=24)
        if not cleaned:
            continue
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            out.append(cleaned)
    return out


def missing_pass_fields(note: ChangeNote | None) -> list[str]:
    """Return reviewer fields required before passing a change (title, summary, before, now, importance, tags)."""
    missing: list[str] = []
    if note is None or not (note.title and note.title.strip()):
        missing.append("title")
    if note is None or not (note.explanation and note.explanation.strip()):
        missing.append("summary")
    if note is None or not (note.before_text and note.before_text.strip()):
        missing.append("before")
    if note is None or not (note.now_text and note.now_text.strip()):
        missing.append("now")
    if note is None or note.tag not in VALID_TAGS:
        missing.append("importance")
    if note is None or not note.tags:
        missing.append("tags")
    return missing


def effective_manual_resolution(
    note: ChangeNote | None,
    current_head_oid: str | None = None,
) -> str | None:
    """Return active manual resolution only while the branch stays on the exact resolved tip."""
    if note is None:
        return None
    res = note.resolution
    if res not in VALID_RESOLUTIONS:
        return None
    live = (current_head_oid or "").strip().lower()
    pinned = (getattr(note, "resolution_head_oid", "") or "").strip().lower()
    if live and pinned != live:
        return None
    return res


def note_to_wire(note: ChangeNote | None) -> dict[str, Any]:
    """Serialise stored change note; absent fields stay None (never invented)."""
    if note is None:
        return {
            "explained": False,
            "title": None,
            "summary": None,
            "explanation": None,
            "before": None,
            "now": None,
            "diagram": None,
            "existingUsed": [],
            "rulesChecked": [],
            "changesArchitecture": None,
            "architectureNote": None,
            "planRevision": 0,
            "architectureApproval": None,
            "implications": {},
            "steps": [],
            "proofs": [],
            "importance": None,
            "tag": None,
            "tagReason": None,
            "tags": [],
            "builderNote": None,
            "builderNoteBy": None,
            "builderNoteByName": None,
            "extraTickets": [],
            "gateEvents": {},
            "mergeCloseEffects": None,
            "readyForReview": False,
            "builderId": None,
            "builderName": None,
            "builderChosen": False,
            "reviewerId": None,
            "reviewerName": None,
            "reviewerChosen": False,
            "writtenBy": None,
            "writtenByName": None,
            "writtenByRole": None,
            "initialPlan": None,
            "revisions": [],
            "documentAdditions": [],
            "resolution": None,
            "resolutionVia": None,
            "resolutionReason": None,
            "resolutionBy": None,
            "resolutionByName": None,
            "resolutionAt": None,
            "resolutionHeadOid": None,
            "updatedAt": None,
        }
    explained = bool(note.explanation or note.before_text or note.now_text or note.steps or note.diagram)
    return {
        "explained": explained,
        "title": note.title,
        "summary": note.explanation,
        "explanation": note.explanation,
        "before": note.before_text,
        "now": note.now_text,
        "diagram": note.diagram,
        "existingUsed": list(note.existing_used),
        "rulesChecked": [dict(rule) for rule in note.rules_checked],
        "changesArchitecture": note.changes_architecture,
        "architectureNote": note.architecture_note,
        "planRevision": int(note.plan_revision or 0),
        "architectureApproval": (
            {
                "decision": note.architecture_approval,
                "by": note.architecture_approved_by,
                "byName": note.architecture_approved_by_name,
                "note": note.architecture_approval_note,
                "at": note.architecture_approved_at or None,
                "planRevision": int(note.architecture_approved_revision or 0),
            }
            if note.architecture_approval in VALID_ARCHITECTURE_DECISIONS
            and int(note.architecture_approved_revision or 0) == int(note.plan_revision or 0)
            else None
        ),
        "implications": dict(note.implications),
        "steps": list(note.steps),
        "proofs": list(note.proofs),
        "importance": note.tag,
        "tag": note.tag,
        "tagReason": note.tag_reason,
        "tags": list(note.tags),
        "builderNote": note.builder_note,
        "builderNoteBy": note.builder_note_by,
        "builderNoteByName": note.builder_note_by_name,
        "extraTickets": list(note.extra_tickets),
        "gateEvents": dict(note.gate_events),
        "mergeCloseEffects": dict(note.merge_close_effects) if note.merge_close_effects else None,
        "readyForReview": bool(note.ready_for_review),
        "builderId": note.builder_id,
        "builderName": note.builder_name,
        "builderChosen": bool(note.builder_id),
        "reviewerId": note.reviewer_id,
        "reviewerName": note.reviewer_name,
        "reviewerChosen": bool(note.reviewer_id),
        "writtenBy": note.written_by,
        "writtenByName": note.written_by_name,
        "writtenByRole": note.written_by_role,
        "initialPlan": dict(note.initial_plan) if note.initial_plan else None,
        "revisions": [dict(rev) for rev in note.revisions],
        "documentAdditions": [dict(item) for item in note.document_additions],
        "resolution": note.resolution,
        "resolutionVia": note.resolution_via,
        "resolutionReason": note.resolution_reason,
        "resolutionBy": note.resolution_by,
        "resolutionByName": note.resolution_by_name,
        "resolutionAt": note.resolution_at or None,
        "resolutionHeadOid": note.resolution_head_oid or None,
        "updatedAt": note.updated_ms or None,
    }


def verdict_to_wire(verdict: ChangeVerdict) -> dict[str, Any]:
    out: dict[str, Any] = {
        "actorId": verdict.actor_id,
        "actorName": verdict.actor_name,
        "verdict": verdict.verdict,
        "reason": verdict.reason,
        "commentId": verdict.comment_id,
        "commentCount": verdict.comment_count,
        "updatedAt": verdict.updated_ms,
    }
    if verdict.earlier:
        out["earlier"] = [dict(item) for item in verdict.earlier]
    if verdict.ticket_effects:
        out["ticketEffects"] = dict(verdict.ticket_effects)
    if verdict.checklist:
        out["checklist"] = [dict(item) for item in verdict.checklist]
    if verdict.rule_ref:
        out["ruleRef"] = verdict.rule_ref
    if verdict.suggested_rule:
        out["suggestedRule"] = verdict.suggested_rule
    if verdict.plan_revision is not None:
        out["planRevision"] = int(verdict.plan_revision)
    if verdict.commit_oid:
        out["commitOid"] = verdict.commit_oid
    return out


def _verdict_field(verdict: Any, attr: str, key: str) -> Any:
    if isinstance(verdict, Mapping):
        return verdict.get(key)
    return getattr(verdict, attr, None)


def reviewer_has_known_id(
    reviewer_id: str | None,
    reviewer_name: str | None = None,
    *,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> bool:
    """True when the named reviewer carries a concrete identity rather than a plain display name."""
    clean_id = (reviewer_id or "").strip()
    if not clean_id:
        return False
    if clean_id == "operator":
        return True
    if live_agents and clean_id in live_agents:
        return True
    if _OPAQUE_ID_RE.fullmatch(clean_id):
        return True
    clean_name = (reviewer_name or "").strip()
    if clean_name and clean_id.lower() != clean_name.lower():
        return True
    return False


def matches_named_reviewer(
    actor_id: str | None,
    actor_name: str | None = None,
    *,
    reviewer_id: str | None = None,
    reviewer_name: str | None = None,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> bool:
    """Return True when ``(actor_id, actor_name)`` is the named reviewer (ID-only via shared comparison)."""
    from lens.domains.projects._agent_identity import same_agent_identity

    return same_agent_identity(
        actor_id,
        reviewer_id,
        left_name=actor_name,
        right_name=reviewer_name,
        live_agents=live_agents,
    )


def verdict_counts_for_review(
    verdict: Any,
    *,
    reviewer_id: str | None = None,
    reviewer_name: str | None = None,
    builder_ids: Iterable[str] = (),
    builder_names: Iterable[str] = (),
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> bool:
    """True when a pass/stop verdict counts toward the current review state.

    - The person (``operator``) always counts.
    - When a reviewer is named, only that reviewer's verdict counts.
    - Without a named reviewer, any non-builder agent's verdict counts.
    """
    from lens.domains.projects._agent_identity import same_agent_identity

    kind = str(_verdict_field(verdict, "verdict", "verdict") or "")
    if kind not in ("pass", "stop"):
        return False
    actor_id = str(_verdict_field(verdict, "actor_id", "actorId") or "").strip()
    actor_name = str(_verdict_field(verdict, "actor_name", "actorName") or "").strip()
    if actor_id == "operator":
        return True
    if (reviewer_id or "").strip() or (reviewer_name or "").strip():
        return matches_named_reviewer(
            actor_id,
            actor_name,
            reviewer_id=reviewer_id,
            reviewer_name=reviewer_name,
            live_agents=live_agents,
        )
    for bid in builder_ids:
        if same_agent_identity(actor_id, bid, left_name=actor_name, live_agents=live_agents):
            return False
    for bname in builder_names:
        if same_agent_identity(actor_id, "", left_name=actor_name, right_name=bname, live_agents=live_agents):
            return False
    return True


def has_blocking_stop(
    verdicts: Iterable[Any],
    *,
    excluding_actor_id: str | None = None,
    reviewer_id: str | None = None,
    reviewer_name: str | None = None,
    builder_ids: Iterable[str] = (),
    builder_names: Iterable[str] = (),
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> bool:
    """True when a standing stop (from the operator or current reviewer) holds the change."""
    for v in verdicts:
        if str(_verdict_field(v, "verdict", "verdict") or "") != "stop":
            continue
        actor_id = str(_verdict_field(v, "actor_id", "actorId") or "").strip()
        if excluding_actor_id and actor_id == excluding_actor_id:
            continue
        if verdict_counts_for_review(
            v,
            reviewer_id=reviewer_id,
            reviewer_name=reviewer_name,
            builder_ids=builder_ids,
            builder_names=builder_names,
            live_agents=live_agents,
        ):
            return True
    return False


def is_review_passed(
    verdicts: Iterable[Any],
    *,
    gate_events: Mapping[str, Any] | None = None,
    reviewer_id: str | None = None,
    reviewer_name: str | None = None,
    builder_ids: Iterable[str] = (),
    builder_names: Iterable[str] = (),
    live_agents: Mapping[str, tuple[str, str]] | None = None,
    expected_tip_oid: str | None = None,
    allow_gate_event_fallback: bool = True,
    require_tip_match: bool = False,
    changes_architecture: bool | None = None,
    architecture_approval: Mapping[str, Any] | None = None,
    expected_plan_revision: int | None = None,
) -> bool:
    """Single source of truth for whether a change currently stands passed at Review."""
    clean_plan_rev = int(expected_plan_revision or 0) if expected_plan_revision is not None else 0
    if changes_architecture is True:
        if not isinstance(architecture_approval, Mapping):
            return False
        if str(architecture_approval.get("decision") or "").strip().lower() != "approved":
            return False
        if clean_plan_rev > 0 and int(architecture_approval.get("planRevision") or 0) != clean_plan_rev:
            return False
    counting = [
        v
        for v in verdicts
        if verdict_counts_for_review(
            v,
            reviewer_id=reviewer_id,
            reviewer_name=reviewer_name,
            builder_ids=builder_ids,
            builder_names=builder_names,
            live_agents=live_agents,
        )
    ]
    if any(str(_verdict_field(v, "verdict", "verdict") or "") == "stop" for v in counting):
        return False
    clean_expected = (expected_tip_oid or "").strip().lower()
    if require_tip_match and not clean_expected:
        return False
    for v in counting:
        if str(_verdict_field(v, "verdict", "verdict") or "") != "pass":
            continue
        if clean_expected:
            v_oid = str(_verdict_field(v, "commit_oid", "commitOid") or "").strip().lower()
            if v_oid != clean_expected:
                continue
        if clean_plan_rev > 0:
            v_plan_rev = _verdict_field(v, "plan_revision", "planRevision")
            if v_plan_rev is None or int(v_plan_rev) != clean_plan_rev:
                continue
        return True
    if (
        allow_gate_event_fallback
        and clean_plan_rev == 0
        and isinstance(gate_events, Mapping)
        and "review" in gate_events
    ):
        return True
    return False


def evaluate_gate(
    gates: list[dict[str, str]],
    *,
    verdicts: list[dict[str, Any]],
    builds: list[dict[str, Any]],
    proofs: list[dict[str, Any]],
    gate_events: dict[str, dict[str, Any]],
    makers: list[str],
    merged: bool = False,
    merged_while_stopped: bool = False,
    reviewer_id: str | None = None,
    reviewer_name: str | None = None,
    needs_you: list[dict[str, Any]] | None = None,
    builder_ids: Iterable[str] = (),
    builder_names: Iterable[str] = (),
    live_agents: Mapping[str, tuple[str, str]] | None = None,
    expected_tip_oid: str | None = None,
    changes_architecture: bool | None = None,
    architecture_approval: Mapping[str, Any] | None = None,
    expected_plan_revision: int | None = None,
) -> dict[str, Any]:
    """Place a change at the first gate it has not passed yet, purely from events and git state."""
    active_verdicts = [v for v in verdicts if v["verdict"] in ("pass", "stop")]
    counting_verdicts = [
        v
        for v in active_verdicts
        if verdict_counts_for_review(
            v,
            reviewer_id=reviewer_id,
            reviewer_name=reviewer_name,
            builder_ids=builder_ids,
            builder_names=builder_names,
            live_agents=live_agents,
        )
    ]
    former_verdicts = [v for v in active_verdicts if v not in counting_verdicts]
    stops = [v for v in counting_verdicts if v["verdict"] == "stop"]
    former_stops = [v for v in former_verdicts if v["verdict"] == "stop"]
    former_stop_note: str | None = None
    if former_stops:
        latest_former_stop = max(former_stops, key=lambda v: v["updatedAt"])
        former_who = _safe_actor_name(latest_former_stop.get("actorName"), latest_former_stop.get("actorId"))
        former_stop_note = f"Stopped by {former_who} before; no longer holds this change."

    # Any active stop from the operator or current reviewer holds the change at Review.
    if stops:
        latest_stop = max(stops, key=lambda v: v["updatedAt"])
        review_gate = next((g for g in gates if g["kind"] == "review"), gates[0])
        maker = next((name for name in makers if name != "?"), "")
        stopped_by = _safe_actor_name(latest_stop.get("actorName"), latest_stop.get("actorId"))
        return {
            "gateId": review_gate["id"],
            "gateName": review_gate["name"],
            "stopped": True,
            "stoppedBy": stopped_by,
            "reason": latest_stop.get("reason") or f"Stopped by {stopped_by}",
            "turn": maker,
            "waitingForAnswer": False,
            "formerStopNote": None,
            "passedGateIds": [],
        }

    review_passed = is_review_passed(
        active_verdicts,
        gate_events=gate_events,
        reviewer_id=reviewer_id,
        reviewer_name=reviewer_name,
        builder_ids=builder_ids,
        builder_names=builder_names,
        live_agents=live_agents,
        expected_tip_oid=expected_tip_oid,
        changes_architecture=changes_architecture,
        architecture_approval=architecture_approval,
        expected_plan_revision=expected_plan_revision,
    )

    if merged_while_stopped and not review_passed:
        review_gate = next((g for g in gates if g["kind"] == "review"), gates[0])
        maker = next((name for name in makers if name != "?"), "")
        return {
            "gateId": review_gate["id"],
            "gateName": review_gate["name"],
            "stopped": True,
            "stoppedBy": None,
            "reason": "This change was merged while stopped, so no ticket was closed.",
            "turn": maker,
            "waitingForAnswer": False,
            "formerStopNote": None,
            "passedGateIds": [],
        }

    passed_ids: list[str] = []
    for idx, gate in enumerate(gates):
        gid = gate["id"]
        kind = gate["kind"]
        event = gate_events.get(gid)
        is_last = idx == len(gates) - 1

        if kind == "review":
            clean_plan_rev = int(expected_plan_revision or 0) if expected_plan_revision is not None else 0
            arch_rev_matches = (
                isinstance(architecture_approval, Mapping)
                and (
                    clean_plan_rev == 0
                    or int(architecture_approval.get("planRevision") or 0) == clean_plan_rev
                )
            )
            arch_decision = (
                str(architecture_approval.get("decision") or "").strip().lower()
                if arch_rev_matches
                else ""
            )
            if changes_architecture is True and not merged:
                if arch_decision == "rejected":
                    maker = next((name for name in makers if name != "?"), "")
                    arch_by = _safe_actor_name(
                        architecture_approval.get("byName") if isinstance(architecture_approval, Mapping) else None,
                        architecture_approval.get("by") if isinstance(architecture_approval, Mapping) else None,
                    )
                    arch_note = (
                        str(architecture_approval.get("note") or "").strip()
                        if isinstance(architecture_approval, Mapping)
                        else ""
                    )
                    return {
                        "gateId": gid,
                        "gateName": gate["name"],
                        "stopped": True,
                        "stoppedBy": arch_by,
                        "reason": (
                            f"Architecture plan stopped: {arch_note}"
                            if arch_note
                            else f"Architecture plan stopped by {arch_by}"
                        ),
                        "turn": maker,
                        "waitingForAnswer": False,
                        "formerStopNote": former_stop_note,
                        "passedGateIds": passed_ids,
                    }
                if arch_decision != "approved":
                    return {
                        "gateId": gid,
                        "gateName": gate["name"],
                        "stopped": False,
                        "stoppedBy": None,
                        "reason": "Waiting for PM approval of architecture plan",
                        "turn": "PM",
                        "waitingForAnswer": False,
                        "formerStopNote": former_stop_note,
                        "passedGateIds": passed_ids,
                    }
            if review_passed or merged:
                passed_ids.append(gid)
                continue
            if needs_you:
                return {
                    "gateId": gid,
                    "gateName": gate["name"],
                    "stopped": False,
                    "stoppedBy": None,
                    "reason": "Waits for your answer",
                    "turn": "You",
                    "waitingForAnswer": True,
                    "formerStopNote": former_stop_note,
                    "passedGateIds": passed_ids,
                }
            if reviewer_id == "operator":
                return {
                    "gateId": gid,
                    "gateName": gate["name"],
                    "stopped": False,
                    "stoppedBy": None,
                    "reason": "Waiting for your review",
                    "turn": "You",
                    "waitingForAnswer": False,
                    "formerStopNote": former_stop_note,
                    "passedGateIds": passed_ids,
                }
            if reviewer_name:
                safe_rev = _safe_actor_name(reviewer_name, reviewer_id)
                wait_label = "Waiting for an agent" if safe_rev == "An agent" else f"Waiting for {safe_rev}"
                return {
                    "gateId": gid,
                    "gateName": gate["name"],
                    "stopped": False,
                    "stoppedBy": None,
                    "reason": wait_label,
                    "turn": safe_rev,
                    "waitingForAnswer": False,
                    "formerStopNote": former_stop_note,
                    "passedGateIds": passed_ids,
                }
            return {
                "gateId": gid,
                "gateName": gate["name"],
                "stopped": False,
                "stoppedBy": None,
                "reason": "No reviewer yet",
                "turn": "",
                "waitingForAnswer": False,
                "formerStopNote": former_stop_note,
                "passedGateIds": passed_ids,
            }

        if kind == "tests":
            running = sum(1 for b in builds if b.get("state") == "running")
            failed = sum(1 for b in builds if b.get("state") == "failed")
            passed_builds = sum(1 for b in builds if b.get("state") == "passed")
            has_passing_proof = any(
                (p.get("kind") == "test_flip" and p.get("now") == "passed")
                or (p.get("kind") == "run" and p.get("passed") == p.get("total"))
                for p in proofs
            )
            if event is not None or merged:
                passed_ids.append(gid)
                continue
            if failed > 0:
                maker = next((name for name in makers if name != "?"), "")
                return {
                    "gateId": gid,
                    "gateName": gate["name"],
                    "stopped": True,
                    "stoppedBy": None,
                    "reason": f"{failed} test run failed" if failed == 1 else f"{failed} test runs failed",
                    "turn": maker,
                    "passedGateIds": passed_ids,
                }
            if running > 0:
                return {
                    "gateId": gid,
                    "gateName": gate["name"],
                    "stopped": False,
                    "stoppedBy": None,
                    "reason": f"{passed_builds} of {passed_builds + running} done",
                    "turn": "",
                    "passedGateIds": passed_ids,
                }
            # The newest word on each suite counts: what did not pass in full holds the change.
            newest = {(p.get("kind"), p.get("label")): p for p in proofs if p.get("kind") in ("run", "test_flip")}
            short_run = next((p for p in newest.values() if p["kind"] == "run" and p.get("passed") != p.get("total")), None)
            red_flip = next((p for p in newest.values() if p["kind"] == "test_flip" and p.get("now") == "failed"), None)
            if short_run or red_flip:
                return {
                    "gateId": gid,
                    "gateName": gate["name"],
                    "stopped": True,
                    "stoppedBy": None,
                    "reason": f"{short_run.get('passed')} of {short_run.get('total')} tests passed" if short_run else "A test fails",
                    "turn": next((name for name in makers if name != "?"), ""),
                    "passedGateIds": passed_ids,
                }
            # Who reviews also tests: a passed review waits for no run of its own.
            if passed_builds > 0 or has_passing_proof or review_passed:
                passed_ids.append(gid)
                continue
            return {
                "gateId": gid,
                "gateName": gate["name"],
                "stopped": False,
                "stoppedBy": None,
                "reason": "Waiting for tests",
                "turn": "",
                "passedGateIds": passed_ids,
            }

        if kind == "done" or is_last:
            note = str(event.get("note") or "") if isinstance(event, dict) else ""
            return {
                "gateId": gid,
                "gateName": gate["name"],
                "stopped": False,
                "stoppedBy": None,
                "reason": note,
                "turn": "",
                "passedGateIds": passed_ids + ([gid] if event is not None or kind == "done" else []),
            }

        if kind == "install":
            # Merge ends by itself when git says the change is in the target line, or when marked by hand.
            if event is not None or merged:
                passed_ids.append(gid)
                continue
            return {
                "gateId": gid,
                "gateName": gate["name"],
                "stopped": False,
                "stoppedBy": None,
                "reason": gate["hint"] or f"Waiting at {gate['name']}",
                "turn": "",
                "passedGateIds": passed_ids,
            }

        # Custom intermediate gate: moves forward only when its event is recorded.
        if event is not None:
            passed_ids.append(gid)
            continue
        return {
            "gateId": gid,
            "gateName": gate["name"],
            "stopped": False,
            "stoppedBy": None,
            "reason": gate["hint"] or f"Waiting at {gate['name']}",
            "turn": "",
            "passedGateIds": passed_ids,
        }

    last = gates[-1]
    return {
        "gateId": last["id"],
        "gateName": last["name"],
        "stopped": False,
        "stoppedBy": None,
        "reason": "",
        "turn": "",
        "passedGateIds": passed_ids,
    }


class MergeEligibilityChangedError(ValueError):
    """Raised inside the merge-batch write transaction when verdict revisions drifted."""

    def __init__(self, change_keys: Iterable[str], message: str | None = None) -> None:
        self.change_keys = tuple(change_keys)
        super().__init__(
            message
            or "One or more selected changes changed verdict before the merge batch could be committed."
        )


def _verdict_revision_signature(verdicts: Iterable[ChangeVerdict]) -> tuple[tuple[str, int, str, int], ...]:
    ordered = sorted(verdicts, key=lambda item: (int(item.updated_ms or 0), str(item.id)))
    return tuple(
        (str(v.id), int(v.revision), str(v.verdict), int(v.updated_ms or 0))
        for v in ordered
    )


class ChangesStore:
    """Host-data-backed persistence for change annotations, verdicts, and project gates."""

    def __init__(self, data: Any, lanes: Any, *, clock: Callable[[], float] = time.time) -> None:
        self._data = data
        self._lanes = lanes
        self._clock = clock

    def now_ms(self) -> int:
        return int(self._clock() * 1000)

    def read_config(self, project_id: str) -> ProjectConfig:
        """Use transient defaults until Activity itself is opened."""
        key = _record_key("config", project_id)
        return self._data.collection(ProjectConfig).get(key) or ProjectConfig(id=key, project_id=project_id)

    def ensure_config(self, project_id: str, *, enabled_at: int | None = None) -> ProjectConfig:
        """Return project config, noting enabledAt and mergeCloseSince once per project."""
        rec_id = _record_key("config", project_id)
        existing = self._data.collection(ProjectConfig).get(rec_id)
        if existing is not None and int(existing.merge_close_since or 0) > 0:
            return existing
        now = self.now_ms()
        stamp = int(enabled_at) if enabled_at is not None else now
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ProjectConfig)
            stored = col.get(rec_id)
            if stored is not None:
                if int(stored.merge_close_since or 0) > 0:
                    return stored
                return col.update(
                    rec_id,
                    expected_revision=stored.revision,
                    merge_close_since=now,
                    updated_ms=now,
                )
            return col.create(
                ProjectConfig(
                    id=rec_id,
                    project_id=project_id,
                    enabled_at=stamp,
                    merge_close_since=now,
                    lines={},
                    updated_ms=now,
                )
            )

    def set_enabled_at(
        self,
        project_id: str,
        enabled_at: int,
        *,
        merge_close_since: int | None = None,
    ) -> ProjectConfig:
        """Update the cutoff timestamp when Changes began tracking this project."""
        now = self.now_ms()
        rec_id = _record_key("config", project_id)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ProjectConfig)
            stored = col.get(rec_id)
            if stored is None:
                mcs = int(merge_close_since) if merge_close_since is not None else now
                stored = col.create(
                    ProjectConfig(
                        id=rec_id,
                        project_id=project_id,
                        enabled_at=int(enabled_at),
                        merge_close_since=mcs,
                        lines={},
                        updated_ms=now,
                    )
                )
            else:
                patch: dict[str, Any] = {
                    "enabled_at": int(enabled_at),
                    "updated_ms": now,
                }
                if merge_close_since is not None:
                    patch["merge_close_since"] = int(merge_close_since)
                elif int(stored.merge_close_since or 0) <= 0:
                    patch["merge_close_since"] = now
                stored = col.update(
                    rec_id,
                    expected_revision=stored.revision,
                    **patch,
                )
        self.publish_repo_refresh(project_id, "")
        return stored

    def set_line(
        self,
        project_id: str,
        repo_id: str,
        *,
        ref: str | None = None,
        oid: str | None = None,
        former_refs: Sequence[str] | None = None,
    ) -> dict[str, Any]:
        """Set or clear the branch/commit line (and optional former main lines) a project follows for a repository."""
        clean_ref = _clean_line(ref, name="line ref", limit=256) if ref is not None else None
        clean_oid: str | None = None
        if oid is not None:
            cand = oid.strip().lower()
            if not re.fullmatch(r"[0-9a-f]{7,64}", cand):
                raise ValueError("line commit is not valid")
            clean_oid = cand
        if clean_ref and clean_oid:
            raise ValueError("set either a branch or a commit for the line, not both")

        clean_former: list[str] | None = None
        if former_refs is not None:
            if len(former_refs) > 16:
                raise ValueError("at most 16 former main lines per repository")
            seen_former: set[str] = set()
            clean_former = []
            for raw_item in former_refs:
                item = _clean_line(raw_item, name="former line ref", limit=256)
                if not item or item.startswith("-") or any(ch.isspace() for ch in item):
                    raise ValueError("former line ref is not valid")
                if item not in seen_former:
                    seen_former.add(item)
                    clean_former.append(item)

        now = self.now_ms()
        rec_id = _record_key("config", project_id)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ProjectConfig)
            stored = col.get(rec_id)
            existing_entry = (
                stored.lines.get(repo_id, {})
                if stored is not None and isinstance(stored.lines, dict)
                else {}
            )
            effective_former = (
                clean_former
                if clean_former is not None
                else [
                    str(x).strip()
                    for x in (existing_entry.get("formerRefs") or ())
                    if isinstance(x, str) and str(x).strip()
                ]
            )
            # When only former_refs is updated, keep the existing active ref/oid unless explicitly passed.
            if former_refs is not None and ref is None and oid is None:
                effective_ref = existing_entry.get("ref")
                effective_oid = existing_entry.get("oid")
            else:
                effective_ref = clean_ref
                effective_oid = clean_oid

            entry: dict[str, Any] | None = None
            if effective_ref or effective_oid or effective_former:
                entry = {
                    "ref": effective_ref,
                    "oid": effective_oid,
                    "updatedAt": now,
                }
                if effective_former:
                    entry["formerRefs"] = effective_former

            if stored is None:
                lines: dict[str, dict[str, Any]] = {}
                if entry is not None:
                    lines[repo_id] = entry
                stored = col.create(
                    ProjectConfig(
                        id=rec_id,
                        project_id=project_id,
                        enabled_at=now,
                        lines=lines,
                        updated_ms=now,
                    )
                )
            else:
                lines = dict(stored.lines)
                if entry is not None:
                    lines[repo_id] = entry
                else:
                    lines.pop(repo_id, None)
                stored = col.update(
                    rec_id,
                    expected_revision=stored.revision,
                    lines=lines,
                    updated_ms=now,
                )
        self.publish_repo_refresh(project_id, "")
        out = dict(stored.lines.get(repo_id, {"ref": None, "oid": None}))
        out.setdefault("formerRefs", [])
        return out

    def set_merge_close_tips(
        self,
        project_id: str,
        tips: Mapping[str, str],
        *,
        only_missing: bool = False,
    ) -> ProjectConfig:
        """Persist the latest observed first-parent tip OID per ``(repo_id, line_key)``."""
        clean_updates: dict[str, str] = {}
        for raw_key, raw_oid in tips.items():
            key = str(raw_key or "").strip()
            oid = str(raw_oid or "").strip().lower()
            if key and re.fullmatch(r"[0-9a-f]{40}", oid):
                clean_updates[key] = oid
        if not clean_updates:
            return self.ensure_config(project_id)
        now = self.now_ms()
        rec_id = _record_key("config", project_id)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ProjectConfig)
            stored = col.get(rec_id)
            if stored is None:
                return col.create(
                    ProjectConfig(
                        id=rec_id,
                        project_id=project_id,
                        enabled_at=now,
                        merge_close_since=now,
                        merge_close_tips=dict(clean_updates),
                        lines={},
                        updated_ms=now,
                    )
                )
            merged = dict(stored.merge_close_tips)
            changed = False
            for key, oid in clean_updates.items():
                if only_missing and merged.get(key):
                    continue
                if merged.get(key) != oid:
                    merged[key] = oid
                    changed = True
            if not changed:
                return stored
            patch: dict[str, Any] = {"merge_close_tips": merged, "updated_ms": now}
            if int(stored.merge_close_since or 0) <= 0:
                patch["merge_close_since"] = now
            return col.update(rec_id, expected_revision=stored.revision, **patch)

    def get_gates(self, project_id: str) -> list[dict[str, str]]:
        record = self._data.collection(ProjectGates).get(_record_key("gates", project_id))
        if record is None or not record.gates:
            return [dict(gate) for gate in DEFAULT_GATES]
        return [dict(gate) for gate in record.gates]

    def set_gates(self, project_id: str, raw_gates: Iterable[dict[str, Any]]) -> list[dict[str, str]]:
        gates = normalize_gates(raw_gates)
        now = self.now_ms()
        rec_id = _record_key("gates", project_id)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ProjectGates)
            existing = col.get(rec_id)
            if existing is None:
                col.create(ProjectGates(id=rec_id, project_id=project_id, gates=gates, updated_ms=now))
            else:
                col.update(rec_id, expected_revision=existing.revision, gates=gates, updated_ms=now)
        self._lanes.publish(
            CHANGES_LANE,
            "gates.updated",
            {"projectId": project_id, "gates": gates},
            key=project_id,
        )
        return gates

    def get_note(self, project_id: str, change_key: str) -> ChangeNote | None:
        return self._data.collection(ChangeNote).get(_record_key("note", project_id, change_key))

    def list_notes(self, project_id: str) -> dict[str, ChangeNote]:
        rows = self._data.collection(ChangeNote).query(filters=[Filter("project_id", "eq", project_id)])
        return {row.change_key: row for row in rows}

    def list_verdicts(self, project_id: str, change_key: str | None = None) -> dict[str, list[ChangeVerdict]]:
        filters = [Filter("project_id", "eq", project_id)]
        if change_key is not None:
            filters.append(Filter("change_key", "eq", change_key))
        rows = self._data.collection(ChangeVerdict).query(filters=filters)
        grouped: dict[str, list[ChangeVerdict]] = {}
        for row in rows:
            grouped.setdefault(row.change_key, []).append(row)
        for items in grouped.values():
            items.sort(key=lambda item: item.updated_ms)
        return grouped

    def set_builder_note(
        self,
        project_id: str,
        change_key: str,
        *,
        by: str,
        by_name: str = "",
        note: str,
        repo_id: str = "",
        oid: str | None = None,
        branch: str | None = None,
        ready_for_review: bool = True,
    ) -> ChangeNote:
        """Record a builder's handover note without touching reviewer-owned fields."""
        if not by.strip():
            raise ValueError("writer identity is required")
        clean_note = _clean_block(note, limit=2000)
        if not clean_note:
            raise ValueError("builder note cannot be empty")
        now = self.now_ms()
        rec_id = _record_key("note", project_id, change_key)
        safe_by_name = _safe_actor_name(by_name, by)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if stored is None:
                stored = col.create(ChangeNote(
                    id=rec_id,
                    project_id=project_id,
                    change_key=change_key,
                    repo_id=repo_id,
                    oid=oid,
                    branch=branch,
                    builder_note=clean_note,
                    builder_note_by=by,
                    builder_note_by_name=safe_by_name,
                    ready_for_review=bool(ready_for_review),
                    updated_ms=now,
                ))
            else:
                patch: dict[str, Any] = {
                    "builder_note": clean_note,
                    "builder_note_by": by,
                    "builder_note_by_name": safe_by_name,
                    "ready_for_review": bool(ready_for_review) or stored.ready_for_review,
                    "updated_ms": now,
                }
                if repo_id and not stored.repo_id:
                    patch["repo_id"] = repo_id
                if oid is not None and not stored.oid:
                    patch["oid"] = oid
                if branch is not None and not stored.branch:
                    patch["branch"] = branch
                stored = col.update(rec_id, expected_revision=stored.revision, **patch)
        self.publish_change(project_id, change_key, "builder_note")
        return stored

    def set_explanation(
        self,
        project_id: str,
        change_key: str,
        *,
        by: str,
        by_name: str = "",
        by_role: str | None = None,
        repo_id: str = "",
        oid: str | None = None,
        branch: str | None = None,
        title: str | None = None,
        summary: str | None = None,
        explanation: str | None = None,
        before_text: str | None = None,
        now_text: str | None = None,
        diagram: str | None = None,
        existing_used: Iterable[str] | None = None,
        rules_checked: Iterable[dict[str, Any]] | None = None,
        changes_architecture: bool | None = None,
        architecture_note: str | None = None,
        implications: dict[str, Any] | None = None,
        steps: list[dict[str, Any]] | None = None,
        importance: str | None = None,
        tag: str | None = None,
        tag_reason: str | None = None,
        tags: Iterable[str] | None = None,
        explained_head: str = "",
    ) -> ChangeNote:
        if not by.strip():
            raise ValueError("writer identity is required")
        resolved_importance = importance if importance is not None else tag
        if resolved_importance is not None and resolved_importance not in VALID_TAGS:
            raise ValueError("importance must be critical, normal, or light")
        if changes_architecture is not None and not isinstance(changes_architecture, bool):
            raise ValueError("changesArchitecture must be a boolean")
        resolved_summary = summary if summary is not None else explanation
        clean_title = _clean_line(title, name="title", limit=200) if title is not None else None
        clean_explanation = _clean_block(resolved_summary, limit=4000) if resolved_summary is not None else None
        clean_before = _clean_block(before_text, limit=2000) if before_text is not None else None
        clean_now = _clean_block(now_text, limit=2000) if now_text is not None else None
        clean_diagram = _clean_block(diagram, limit=4000) if diagram is not None else None
        clean_existing_used = _normalize_existing_used(existing_used) if existing_used is not None else None
        clean_rules_checked = _normalize_rules_checked(rules_checked) if rules_checked is not None else None
        clean_arch_note = _clean_block(architecture_note, limit=1000) if architecture_note is not None else None
        clean_tag_reason = _clean_block(tag_reason, limit=600) if tag_reason is not None else None
        clean_steps = _normalize_steps(steps) if steps is not None else None
        clean_impl = _normalize_implications(implications) if implications is not None else None
        clean_tags = _normalize_tags(tags) if tags is not None else None

        safe_by_name = _safe_actor_name(by_name, by)
        clean_role = (by_role or ("operator" if by == "operator" else "reviewer")).strip() or "reviewer"
        touched_fields: list[str] = []
        for field_name, present in (
            ("title", title is not None),
            ("summary", resolved_summary is not None),
            ("before", before_text is not None),
            ("now", now_text is not None),
            ("diagram", diagram is not None),
            ("existingUsed", existing_used is not None),
            ("rulesChecked", rules_checked is not None),
            ("changesArchitecture", changes_architecture is not None),
            ("architectureNote", architecture_note is not None),
            ("implications", implications is not None),
            ("steps", steps is not None),
            ("importance", resolved_importance is not None),
            ("tagReason", tag_reason is not None),
            ("tags", clean_tags is not None),
        ):
            if present:
                touched_fields.append(field_name)

        now = self.now_ms()
        has_builder_plan = clean_role == "builder" and bool(
            clean_title
            or clean_explanation
            or clean_before
            or clean_now
            or clean_diagram
            or clean_steps
            or clean_existing_used
            or clean_rules_checked
            or changes_architecture is not None
            or clean_arch_note
        )
        builder_snapshot = (
            _build_plan_snapshot(
                title=clean_title,
                explanation=clean_explanation,
                before_text=clean_before,
                now_text=clean_now,
                diagram=clean_diagram,
                steps=clean_steps or [],
                existing_used=clean_existing_used or [],
                rules_checked=clean_rules_checked or [],
                changes_architecture=changes_architecture,
                architecture_note=clean_arch_note,
                importance=resolved_importance,
                tags=clean_tags or [],
                head_oid=explained_head,
                by=by,
                by_name=safe_by_name,
                by_role="builder",
                written_at=now,
            )
            if has_builder_plan
            else None
        )
        revision_entry: dict[str, Any] = {
            "by": by,
            "byName": safe_by_name,
            "role": clean_role,
            "headOid": explained_head or None,
            "fields": touched_fields,
            "at": now,
        }
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            effective_changes_arch = (
                changes_architecture
                if changes_architecture is not None
                else (stored.changes_architecture if stored is not None else None)
            )
            effective_arch_note = (
                clean_arch_note
                if architecture_note is not None
                else (stored.architecture_note if stored is not None else None)
            )
            if effective_changes_arch is True and not effective_arch_note:
                raise ValueError(
                    "When changesArchitecture is true, describe what changes in architectureNote "
                    "(a new part, a new way between parts, or a rule of the guides)."
                )
            if stored is None:
                initial_plan_rev = 1 if (changes_architecture is not None or clean_arch_note is not None) else 0
                stored = col.create(ChangeNote(
                    id=rec_id,
                    project_id=project_id,
                    change_key=change_key,
                    repo_id=repo_id,
                    oid=oid,
                    branch=branch,
                    title=clean_title,
                    explanation=clean_explanation,
                    before_text=clean_before,
                    now_text=clean_now,
                    diagram=clean_diagram,
                    existing_used=clean_existing_used or [],
                    rules_checked=clean_rules_checked or [],
                    changes_architecture=changes_architecture,
                    architecture_note=clean_arch_note,
                    plan_revision=initial_plan_rev,
                    implications=clean_impl or {},
                    steps=clean_steps or [],
                    tag=resolved_importance,
                    tag_reason=clean_tag_reason,
                    tags=clean_tags or [],
                    written_by=by,
                    written_by_name=safe_by_name,
                    written_by_role=clean_role,
                    initial_plan=builder_snapshot,
                    revisions=[revision_entry] if touched_fields else [],
                    explained_head=explained_head,
                    updated_ms=now,
                ))
            else:
                patch: dict[str, Any] = {
                    "written_by": by,
                    "written_by_name": safe_by_name,
                    "written_by_role": clean_role,
                    "updated_ms": now,
                }
                if repo_id:
                    patch["repo_id"] = repo_id
                if oid is not None:
                    patch["oid"] = oid
                if branch is not None:
                    patch["branch"] = branch
                # Other tags or another importance do not make old words new.
                if (
                    resolved_summary is not None
                    or before_text is not None
                    or now_text is not None
                    or diagram is not None
                ):
                    patch["explained_head"] = explained_head
                if title is not None:
                    patch["title"] = clean_title
                if resolved_summary is not None:
                    patch["explanation"] = clean_explanation
                if before_text is not None:
                    patch["before_text"] = clean_before
                if now_text is not None:
                    patch["now_text"] = clean_now
                if diagram is not None:
                    patch["diagram"] = clean_diagram
                if clean_existing_used is not None:
                    patch["existing_used"] = clean_existing_used
                if clean_rules_checked is not None:
                    patch["rules_checked"] = clean_rules_checked
                if changes_architecture is not None:
                    patch["changes_architecture"] = changes_architecture
                if architecture_note is not None:
                    patch["architecture_note"] = clean_arch_note
                elif changes_architecture is False and stored.changes_architecture is True:
                    patch["architecture_note"] = None
                arch_changed = (
                    (changes_architecture is not None and changes_architecture != stored.changes_architecture)
                    or (
                        effective_changes_arch is True
                        and architecture_note is not None
                        and clean_arch_note != stored.architecture_note
                    )
                )
                if arch_changed:
                    patch["plan_revision"] = int(stored.plan_revision or 0) + 1
                    patch["architecture_approval"] = None
                    patch["architecture_approved_by"] = None
                    patch["architecture_approved_by_name"] = None
                    patch["architecture_approval_note"] = None
                    patch["architecture_approved_at"] = 0
                    patch["architecture_approved_revision"] = 0
                elif effective_changes_arch is True and int(stored.plan_revision or 0) == 0:
                    patch["plan_revision"] = 1
                if implications is not None:
                    patch["implications"] = clean_impl
                if steps is not None:
                    patch["steps"] = clean_steps
                if resolved_importance is not None:
                    patch["tag"] = resolved_importance
                if tag_reason is not None:
                    patch["tag_reason"] = clean_tag_reason
                if clean_tags is not None:
                    patch["tags"] = clean_tags
                # Preserve the first builder-authored plan; earlier reviewer/operator edits never pin it.
                if stored.initial_plan is None and builder_snapshot is not None:
                    patch["initial_plan"] = builder_snapshot
                if touched_fields:
                    patch["revisions"] = [*stored.revisions, revision_entry][-EARLIER_REVIEWS_KEPT:]
                stored = col.update(rec_id, expected_revision=stored.revision, **patch)
        self.publish_change(project_id, change_key, "explained")
        return stored

    def set_architecture_approval(
        self,
        project_id: str,
        change_key: str,
        *,
        decision: str,
        by: str,
        by_name: str = "",
        note: str | None = None,
        expected_plan_revision: int | None = None,
    ) -> ChangeNote:
        """Record or clear PM/operator approval on a change plan marked as changing the architecture."""
        if not by.strip():
            raise ValueError("approver identity is required")
        raw_dec = str(decision or "").strip().lower()
        normalized = {
            "approve": "approved",
            "approved": "approved",
            "yes": "approved",
            "reject": "rejected",
            "rejected": "rejected",
            "hold": "rejected",
            "no": "rejected",
            "clear": None,
        }.get(raw_dec, "__invalid__")
        if normalized == "__invalid__":
            raise ValueError("decision must be approved, rejected, or clear")
        clean_note = _clean_block(note, limit=600)
        if normalized == "rejected" and not clean_note:
            raise ValueError("Provide a reason when rejecting an architecture plan")
        if normalized is not None and expected_plan_revision is None:
            raise ValueError(
                "Provide expectedPlanRevision from the plan you reviewed before approving or rejecting."
            )
        safe_by = _safe_actor_name(by_name, by)
        now = self.now_ms()
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if stored is None:
                raise ValueError("Write the change plan before approving or rejecting an architecture change")
            if normalized is not None and stored.changes_architecture is not True:
                raise ValueError("Only a change marked as changing the architecture requires PM approval")
            current_plan_rev = int(stored.plan_revision or 0)
            if expected_plan_revision is not None and current_plan_rev != int(expected_plan_revision):
                raise ValueError(
                    "The architecture plan changed since you loaded it; reload and review the updated plan before deciding."
                )
            stored = col.update(
                rec_id,
                expected_revision=stored.revision,
                architecture_approval=normalized,
                architecture_approved_by=by if normalized else None,
                architecture_approved_by_name=safe_by if normalized else None,
                architecture_approval_note=clean_note if normalized else None,
                architecture_approved_at=now if normalized else 0,
                architecture_approved_revision=current_plan_rev if normalized else 0,
                updated_ms=now,
            )
        self.publish_change(project_id, change_key, f"architecture_approval:{normalized or 'clear'}")
        return stored

    def add_document_addition(
        self,
        project_id: str,
        change_key: str,
        *,
        text: str,
        kind: str = "note",
        by: str,
        by_name: str = "",
        by_role: str = "",
        expected_plan_revision: int | None = None,
    ) -> ChangeNote:
        """Append an attributed pre-build or review note straight into the change document."""
        valid_kinds = ("note", "better_way", "existing_code", "forgotten", "reply")
        if not by or not by.strip():
            raise ValueError("writer identity is required")
        clean_text = _clean_block(text, limit=2000)
        if not clean_text:
            raise ValueError("addition text is required")
        clean_kind = (kind or "note").strip().lower()
        if clean_kind not in valid_kinds:
            raise ValueError(f"addition kind must be one of: {', '.join(valid_kinds)}")
        clean_role = (by_role or "").strip().lower() or ("operator" if by == "operator" else "agent")
        safe_by_name = _safe_actor_name(by_name, by)
        now = self.now_ms()
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            current_rev = int(stored.plan_revision or 0) if stored is not None else 0
            if expected_plan_revision is not None and current_rev != int(expected_plan_revision):
                raise ValueError(
                    "The change plan changed since you loaded it; reload before adding a document note."
                )
            entry_id = _record_key("doc_add", project_id, change_key, by, str(now), str(len(stored.document_additions) if stored else 0))
            entry = {
                "id": entry_id,
                "kind": clean_kind,
                "text": clean_text,
                "by": by.strip(),
                "byName": safe_by_name,
                "role": clean_role,
                "at": now,
                "planRevision": current_rev,
            }
            if stored is None:
                stored = col.create(
                    ChangeNote(
                        id=rec_id,
                        project_id=project_id,
                        change_key=change_key,
                        document_additions=[entry],
                        updated_ms=now,
                    )
                )
            else:
                if len(stored.document_additions) >= 50:
                    raise ValueError(
                        "Change document has reached the maximum of 50 additions; update the main change document instead."
                    )
                additions = [*stored.document_additions, entry]
                stored = col.update(
                    rec_id,
                    expected_revision=stored.revision,
                    document_additions=additions,
                    updated_ms=now,
                )
        self.publish_change(project_id, change_key, "document_addition")
        return stored

    def add_proof(
        self,
        project_id: str,
        change_key: str,
        proof: dict[str, Any],
        *,
        by: str,
        by_name: str = "",
    ) -> ChangeNote:
        if not by.strip():
            raise ValueError("writer identity is required")
        now = self.now_ms()
        clean_proof = _normalize_proof(proof, by=by, by_name=by_name, now_ms=now)
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if stored is None:
                stored = col.create(ChangeNote(
                    id=rec_id,
                    project_id=project_id,
                    change_key=change_key,
                    proofs=[clean_proof],
                    updated_ms=now,
                ))
            else:
                proofs = [*stored.proofs, clean_proof][-40:]
                stored = col.update(rec_id, expected_revision=stored.revision, proofs=proofs, updated_ms=now)
        self.publish_change(project_id, change_key, "proof_added")
        return stored

    def link_ticket(
        self,
        project_id: str,
        change_key: str,
        ticket_ref: str,
        *,
        unlink: bool = False,
    ) -> ChangeNote:
        ref = ticket_ref.strip().upper()
        if not _TICKET_REF_RE.fullmatch(ref):
            raise ValueError("Name a ticket like T-12")
        now = self.now_ms()
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if stored is None:
                tickets = [] if unlink else [ref]
                stored = col.create(ChangeNote(
                    id=rec_id,
                    project_id=project_id,
                    change_key=change_key,
                    extra_tickets=tickets,
                    updated_ms=now,
                ))
            else:
                current = list(stored.extra_tickets)
                if unlink:
                    current = [item for item in current if item != ref]
                elif ref not in current:
                    current.append(ref)
                stored = col.update(rec_id, expected_revision=stored.revision, extra_tickets=current, updated_ms=now)
        self.publish_change(project_id, change_key, "ticket_unlinked" if unlink else "ticket_linked")
        return stored

    def set_ready_for_review(
        self,
        project_id: str,
        change_key: str,
        *,
        ready: bool = True,
    ) -> ChangeNote:
        now = self.now_ms()
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if stored is None:
                stored = col.create(ChangeNote(
                    id=rec_id,
                    project_id=project_id,
                    change_key=change_key,
                    ready_for_review=bool(ready),
                    updated_ms=now,
                ))
            else:
                stored = col.update(
                    rec_id,
                    expected_revision=stored.revision,
                    ready_for_review=bool(ready),
                    updated_ms=now,
                )
        self.publish_change(project_id, change_key, "ready_for_review")
        return stored

    def set_assignment(
        self,
        project_id: str,
        change_key: str,
        *,
        role: str,
        agent_id: str | None = None,
        agent_name: str | None = None,
        live_agents: Mapping[str, tuple[str, str]] | None = None,
    ) -> ChangeNote:
        from lens.domains.projects._agent_identity import same_agent_identity

        clean_role = (role or "").strip().lower()
        if clean_role not in ("builder", "reviewer"):
            raise ValueError("role must be builder or reviewer")
        clean_id = _clean_line(agent_id, name="agentId", limit=128) if agent_id is not None else None
        clean_name = _clean_line(agent_name, name="agentName", limit=128) if (clean_id and agent_name) else None
        if clean_id == "operator" and not clean_name:
            clean_name = "You"
        now = self.now_ms()
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            final_builder_id = clean_id if clean_role == "builder" else (stored.builder_id if stored else None)
            final_builder_name = clean_name if clean_role == "builder" else (stored.builder_name if stored else None)
            final_reviewer_id = clean_id if clean_role == "reviewer" else (stored.reviewer_id if stored else None)
            final_reviewer_name = clean_name if clean_role == "reviewer" else (stored.reviewer_name if stored else None)
            if (
                final_builder_id
                and final_reviewer_id
                and same_agent_identity(
                    final_builder_id,
                    final_reviewer_id,
                    left_name=final_builder_name,
                    right_name=final_reviewer_name,
                    live_agents=live_agents,
                )
            ):
                if clean_role == "reviewer":
                    raise ValueError("The builder cannot be assigned as the reviewer of their own change.")
                raise ValueError(
                    "Cannot assign the current reviewer as the builder; change or clear the reviewer first."
                )
            if stored is None:
                kwargs: dict[str, Any] = {
                    "id": rec_id,
                    "project_id": project_id,
                    "change_key": change_key,
                    "updated_ms": now,
                }
                if clean_role == "builder":
                    kwargs["builder_id"] = clean_id
                    kwargs["builder_name"] = clean_name
                else:
                    kwargs["reviewer_id"] = clean_id
                    kwargs["reviewer_name"] = clean_name
                    kwargs["ready_for_review"] = bool(clean_id)
                stored = col.create(ChangeNote(**kwargs))
            else:
                patch: dict[str, Any] = {"updated_ms": now}
                if clean_role == "builder":
                    patch["builder_id"] = clean_id
                    patch["builder_name"] = clean_name
                else:
                    patch["reviewer_id"] = clean_id
                    patch["reviewer_name"] = clean_name
                    if clean_id:
                        patch["ready_for_review"] = True
                stored = col.update(rec_id, expected_revision=stored.revision, **patch)
        self.publish_change(project_id, change_key, f"{clean_role}_assigned")
        return stored

    def record_gate_event(
        self,
        project_id: str,
        change_key: str,
        gate_id: str,
        *,
        by: str,
        by_name: str = "",
        note: str | None = None,
        repo_id: str | None = None,
        oid: str | None = None,
        manual: bool = False,
        ticket_effects: dict[str, Any] | None = None,
        publish: bool = True,
        require_absent: bool = False,
    ) -> ChangeNote:
        gates = self.get_gates(project_id)
        gate_idx = next((idx for idx, gate in enumerate(gates) if gate["id"] == gate_id), None)
        if gate_idx is None:
            raise ValueError(f"Unknown gate {gate_id}")
        gate = gates[gate_idx]
        clean_note = _clean_line(note, name="note", limit=200) if note is not None else None
        clean_oid: str | None = None
        if oid is not None:
            cand = oid.strip().lower()
            if not re.fullmatch(r"[0-9a-f]{7,64}", cand):
                raise ValueError("commit identifier is not valid")
            clean_oid = cand
        now = self.now_ms()
        event_data: dict[str, Any] = {
            "at": now,
            "by": by,
            "byName": _safe_actor_name(by_name, by),
            "note": clean_note or "",
        }
        if manual:
            event_data["manual"] = True
        if clean_oid:
            event_data["oid"] = clean_oid
        if ticket_effects:
            event_data["ticketEffects"] = dict(ticket_effects)
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if require_absent and stored is not None and gate_id in stored.gate_events:
                raise ValueError(f"{gate['name']} is already marked.")
            if stored is None:
                stored = col.create(ChangeNote(
                    id=rec_id,
                    project_id=project_id,
                    change_key=change_key,
                    repo_id=repo_id or "",
                    oid=clean_oid,
                    gate_events={gate_id: event_data},
                    updated_ms=now,
                ))
            else:
                events = dict(stored.gate_events)
                events[gate_id] = event_data
                patch: dict[str, Any] = {"gate_events": events, "updated_ms": now}
                if repo_id and not stored.repo_id:
                    patch["repo_id"] = repo_id
                if clean_oid and not stored.oid:
                    patch["oid"] = clean_oid
                stored = col.update(rec_id, expected_revision=stored.revision, **patch)

        # When the last gate (or the install gate advancing into it) is recorded with a commit,
        # that commit becomes the project's line for this repository.
        is_last_gate = gate_idx == len(gates) - 1 or gate["kind"] in ("install", "done")
        effective_repo = repo_id or stored.repo_id or (change_key.split(":", 1)[0] if ":" in change_key else "")
        if is_last_gate and clean_oid and effective_repo:
            self.set_line(project_id, effective_repo, oid=clean_oid)
        if publish:
            self.publish_change(project_id, change_key, "gate_event")
        return stored

    def set_gate_event_ticket_effects(
        self,
        project_id: str,
        change_key: str,
        gate_id: str,
        ticket_effects: dict[str, Any],
        *,
        repo_id: str = "",
        publish: bool = True,
    ) -> ChangeNote:
        """Atomically attach ticket-closing effects to a recorded gate event and merge_close_effects."""
        now = self.now_ms()
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if stored is None or gate_id not in stored.gate_events:
                raise ValueError(f"Gate event {gate_id} is not recorded for {change_key}")
            events = dict(stored.gate_events)
            entry = dict(events[gate_id])
            entry["ticketEffects"] = dict(ticket_effects)
            events[gate_id] = entry
            patch: dict[str, Any] = {
                "gate_events": events,
                "merge_close_effects": dict(ticket_effects),
                "updated_ms": now,
            }
            if repo_id and not stored.repo_id:
                patch["repo_id"] = repo_id
            stored = col.update(rec_id, expected_revision=stored.revision, **patch)
        if publish:
            self.publish_change(project_id, change_key, "gate_event")
        return stored

    def clear_gate_event(
        self,
        project_id: str,
        change_key: str,
        gate_id: str,
    ) -> ChangeNote | None:
        """Remove a manually recorded gate event so the change returns to that stage."""
        now = self.now_ms()
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if stored is None or gate_id not in stored.gate_events:
                return stored
            events = dict(stored.gate_events)
            events.pop(gate_id, None)
            stored = col.update(
                rec_id,
                expected_revision=stored.revision,
                gate_events=events,
                updated_ms=now,
            )
        self.publish_change(project_id, change_key, "gate_event_undone")
        return stored

    def set_merge_close_effects(
        self,
        project_id: str,
        change_key: str,
        effects: dict[str, Any],
        *,
        repo_id: str = "",
        oid: str | None = None,
        branch: str | None = None,
        publish: bool = True,
    ) -> ChangeNote:
        """Record once-only merge ticket-closing effects on a change note."""
        now = self.now_ms()
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if stored is None:
                stored = col.create(ChangeNote(
                    id=rec_id,
                    project_id=project_id,
                    change_key=change_key,
                    repo_id=repo_id,
                    oid=oid,
                    branch=branch,
                    merge_close_effects=dict(effects),
                    updated_ms=now,
                ))
            else:
                patch: dict[str, Any] = {
                    "merge_close_effects": dict(effects),
                    "updated_ms": now,
                }
                if repo_id and not stored.repo_id:
                    patch["repo_id"] = repo_id
                if oid and not stored.oid:
                    patch["oid"] = oid
                if branch and not stored.branch:
                    patch["branch"] = branch
                stored = col.update(rec_id, expected_revision=stored.revision, **patch)
        if publish:
            self.publish_change(project_id, change_key, "merge_ticket_effects")
        return stored

    def get_verdict(self, project_id: str, change_key: str, actor_id: str) -> ChangeVerdict | None:
        return self._data.collection(ChangeVerdict).get(_record_key("verdict", project_id, change_key, actor_id))

    def set_verdict_ticket_effects(
        self,
        project_id: str,
        change_key: str,
        actor_id: str,
        ticket_effects: dict[str, Any],
    ) -> ChangeVerdict | None:
        rec_id = _record_key("verdict", project_id, change_key, actor_id)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeVerdict)
            stored = col.get(rec_id)
            if stored is None:
                return None
            updated = col.update(
                rec_id,
                expected_revision=stored.revision,
                ticket_effects=dict(ticket_effects),
            )
        self.publish_change(project_id, change_key, "verdict:ticket_effects")
        return updated

    def set_verdict(
        self,
        project_id: str,
        change_key: str,
        *,
        actor_id: str,
        actor_name: str,
        verdict: str,
        reason: str | None = None,
        comment_id: str | None = None,
        comment_count: int = 0,
        commit_oid: str | None = None,
        checklist: Iterable[Mapping[str, Any]] | None = None,
        rule_ref: str | None = None,
        suggested_rule: str | None = None,
        plan_revision: int | None = None,
    ) -> ChangeVerdict:
        from lens.domains.projects.review_checklist import normalize_checklist_answers

        if not actor_id.strip():
            raise ValueError("reviewer identity is required")
        normalized = "withdrawn" if verdict == "withdraw" else verdict
        if normalized not in VALID_VERDICTS:
            raise ValueError("verdict must be pass, stop, or withdraw")
        clean_reason = _clean_block(reason, limit=1000)
        clean_comment_id = _clean_line(comment_id, name="commentId", limit=128) if comment_id else None
        clean_commit_oid = commit_oid.strip().lower() if isinstance(commit_oid, str) and commit_oid.strip() else None
        clean_plan_rev = int(plan_revision) if plan_revision is not None else None
        clean_rule_ref = _clean_line(rule_ref, name="ruleRef", limit=300) if (normalized == "stop" and rule_ref) else None
        clean_suggested_rule = _clean_block(suggested_rule, limit=600) if (normalized == "stop" and suggested_rule) else None
        if normalized == "pass":
            clean_checklist = normalize_checklist_answers(checklist, require_all_passing=True)
        elif normalized == "stop" and checklist is not None:
            clean_checklist = normalize_checklist_answers(checklist, require_all_passing=False)
        else:
            clean_checklist = []
        if normalized == "stop" and not (clean_reason or clean_comment_id):
            raise ValueError("To stop a change, give a reason or cite an open comment on this change")
        if (
            normalized == "stop"
            and any(item.get("id") == "right_way" and item.get("answer") == "no" for item in clean_checklist)
            and not (clean_rule_ref or clean_suggested_rule)
        ):
            raise ValueError(
                "A hold for the wrong way (right_way=no) must cite the broken rule in ruleRef "
                "or suggest an addition to the guide in suggestedRule."
            )
        safe_actor = _safe_actor_name(actor_name, actor_id)
        now = self.now_ms()
        rec_id = _record_key("verdict", project_id, change_key, actor_id)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeVerdict)
            stored = col.get(rec_id)
            if stored is None:
                stored = col.create(ChangeVerdict(
                    id=rec_id,
                    project_id=project_id,
                    change_key=change_key,
                    actor_id=actor_id,
                    actor_name=safe_actor,
                    verdict=normalized,
                    reason=clean_reason,
                    comment_id=clean_comment_id,
                    comment_count=max(0, int(comment_count)),
                    ticket_effects={},
                    checklist=clean_checklist,
                    rule_ref=clean_rule_ref,
                    suggested_rule=clean_suggested_rule,
                    plan_revision=clean_plan_rev,
                    commit_oid=clean_commit_oid,
                    updated_ms=now,
                ))
            else:
                earlier = list(stored.earlier)
                said_before = (
                    stored.verdict,
                    stored.reason,
                    stored.comment_id,
                    stored.rule_ref,
                    stored.suggested_rule,
                )
                if stored.verdict != "withdrawn" and (
                    said_before != (normalized, clean_reason, clean_comment_id, clean_rule_ref, clean_suggested_rule)
                    or (clean_commit_oid and stored.commit_oid != clean_commit_oid)
                    or (clean_checklist != stored.checklist)
                    or (clean_plan_rev is not None and stored.plan_revision != clean_plan_rev)
                ):
                    earlier_entry: dict[str, Any] = {
                        "verdict": stored.verdict,
                        "reason": stored.reason,
                        "commentId": stored.comment_id,
                        "commentCount": stored.comment_count,
                        "updatedAt": stored.updated_ms,
                    }
                    if stored.checklist:
                        earlier_entry["checklist"] = [dict(item) for item in stored.checklist]
                    if stored.rule_ref:
                        earlier_entry["ruleRef"] = stored.rule_ref
                    if stored.suggested_rule:
                        earlier_entry["suggestedRule"] = stored.suggested_rule
                    if stored.plan_revision is not None:
                        earlier_entry["planRevision"] = stored.plan_revision
                    earlier.append(earlier_entry)
                stored = col.update(
                    rec_id,
                    expected_revision=stored.revision,
                    earlier=earlier[-EARLIER_REVIEWS_KEPT:],
                    actor_name=safe_actor if (actor_name and not _OPAQUE_ID_RE.fullmatch(actor_name.strip())) else _safe_actor_name(stored.actor_name, actor_id),
                    verdict=normalized,
                    reason=clean_reason,
                    comment_id=clean_comment_id,
                    comment_count=max(0, int(comment_count)),
                    ticket_effects={},
                    checklist=clean_checklist,
                    rule_ref=clean_rule_ref,
                    suggested_rule=clean_suggested_rule,
                    plan_revision=clean_plan_rev,
                    commit_oid=clean_commit_oid,
                    updated_ms=now,
                )
        self.publish_change(project_id, change_key, f"verdict:{normalized}")
        return stored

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
        repo_id: str = "",
        branch: str | None = None,
        head_oid: str | None = None,
    ) -> ChangeNote:
        """Manually mark a change as merged another way, not needed any more, or clear back to open."""
        clean_res = (resolution or "").strip().lower() or None
        if clean_res == "clear":
            clean_res = None
        if clean_res is not None and clean_res not in VALID_RESOLUTIONS:
            raise ValueError("resolution must be merged, not_needed, or clear")
        clean_via = _clean_line(via, name="via", limit=300) if via is not None else None
        clean_reason = _clean_block(reason, limit=600)
        if clean_res == "merged" and not clean_via:
            raise ValueError("Provide the commit or change it came in with")
        if clean_res == "not_needed" and not clean_reason:
            raise ValueError("Provide a reason why this change is not needed any more")
        if clean_res is None:
            clean_via = None
            clean_reason = None
        clean_head_oid = (head_oid or "").strip().lower() if clean_res else ""

        safe_by = _safe_actor_name(by_name, by)
        now = self.now_ms()
        rec_id = _record_key("note", project_id, change_key)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if stored is None:
                stored = col.create(
                    ChangeNote(
                        id=rec_id,
                        project_id=project_id,
                        change_key=change_key,
                        repo_id=repo_id,
                        branch=branch,
                        resolution=clean_res,
                        resolution_via=clean_via,
                        resolution_reason=clean_reason,
                        resolution_by=by if clean_res else None,
                        resolution_by_name=safe_by if clean_res else None,
                        resolution_at=now if clean_res else 0,
                        resolution_head_oid=clean_head_oid,
                        updated_ms=now,
                    )
                )
            else:
                stored = col.update(
                    rec_id,
                    expected_revision=stored.revision,
                    resolution=clean_res,
                    resolution_via=clean_via,
                    resolution_reason=clean_reason,
                    resolution_by=by if clean_res else None,
                    resolution_by_name=safe_by if clean_res else None,
                    resolution_at=now if clean_res else 0,
                    resolution_head_oid=clean_head_oid,
                    updated_ms=now,
                )
        self.publish_change(project_id, change_key, f"resolution:{clean_res or 'clear'}")
        return stored

    def clear_merge_close_effects(self, project_id: str, change_key: str) -> ChangeNote | None:
        """Clear stored merge_close_effects when a manual merged mark is taken back."""
        rec_id = _record_key("note", project_id, change_key)
        now = self.now_ms()
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeNote)
            stored = col.get(rec_id)
            if stored is None:
                return None
            return col.update(
                rec_id,
                expected_revision=stored.revision,
                merge_close_effects={},
                updated_ms=now,
            )

    def get_branch_merge_check(
        self, project_id: str, repo_id: str, branch: str
    ) -> BranchMergeCheck | None:
        return self._data.collection(BranchMergeCheck).get(
            _record_key("branch_merge_check", project_id, repo_id, branch)
        )

    def list_branch_merge_checks(self, project_id: str) -> dict[tuple[str, str], BranchMergeCheck]:
        rows = self._data.collection(BranchMergeCheck).query(
            filters=[Filter("project_id", "eq", project_id)]
        )
        return {(row.repo_id, row.branch): row for row in rows}

    def save_branch_merge_check(
        self,
        project_id: str,
        repo_id: str,
        branch: str,
        *,
        tip_oid: str,
        line_oid: str,
        status: str,
        target_sig: str = "",
        proven_line_oid: str = "",
        via_oid: str | None = None,
        via_subject: str | None = None,
    ) -> BranchMergeCheck:
        rec_id = _record_key("branch_merge_check", project_id, repo_id, branch)
        now = self.now_ms()
        effective_sig = target_sig or line_oid
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(BranchMergeCheck)
            stored = col.get(rec_id)
            if stored is None:
                return col.create(
                    BranchMergeCheck(
                        id=rec_id,
                        project_id=project_id,
                        repo_id=repo_id,
                        branch=branch,
                        tip_oid=tip_oid,
                        line_oid=line_oid,
                        target_sig=effective_sig,
                        proven_line_oid=proven_line_oid,
                        status=status,
                        via_oid=via_oid,
                        via_subject=via_subject,
                        checked_ms=now,
                    )
                )
            return col.update(
                rec_id,
                expected_revision=stored.revision,
                tip_oid=tip_oid,
                line_oid=line_oid,
                target_sig=effective_sig,
                proven_line_oid=proven_line_oid,
                status=status,
                via_oid=via_oid,
                via_subject=via_subject,
                checked_ms=now,
            )

    def publish_change(self, project_id: str, change_key: str, reason: str) -> None:
        self._lanes.publish(
            CHANGES_LANE,
            "change.updated",
            {"projectId": project_id, "changeKey": change_key, "reason": reason},
            key=project_id,
        )

    def publish_repo_refresh(self, project_id: str, repo_real: str) -> None:
        self._lanes.publish(
            CHANGES_LANE,
            "changes.updated",
            {"projectId": project_id, "reason": "git_refs_changed"},
            key=project_id,
        )

    def has_reminder(
        self,
        project_id: str,
        change_key: str,
        reviewer_id: str,
        *,
        trigger: str | None = None,
        token: str | None = None,
        head_oid: str | None = None,
    ) -> bool:
        """True if a matching reminder receipt was already recorded for this change and reviewer."""
        if trigger is not None and token is not None:
            rec_id = _record_key("reminder", project_id, change_key, reviewer_id, trigger, token)
            if self._data.collection(ChangeReminder).get(rec_id) is not None:
                return True
        if head_oid:
            rows = self._data.collection(ChangeReminder).query(
                filters=[
                    Filter("project_id", "eq", project_id),
                    Filter("change_key", "eq", change_key),
                    Filter("reviewer_id", "eq", reviewer_id),
                ]
            )
            return any(row.head_oid == head_oid for row in rows)
        return False

    def record_reminder(
        self,
        project_id: str,
        change_key: str,
        reviewer_id: str,
        *,
        trigger: str,
        token: str,
        head_oid: str = "",
        sent_ms: int | None = None,
    ) -> ChangeReminder:
        """Persist a once-only reminder receipt."""
        now = int(sent_ms) if sent_ms is not None else self.now_ms()
        rec_id = _record_key("reminder", project_id, change_key, reviewer_id, trigger, token)
        with self._data.transaction(store=CHANGES_STORE) as tx:
            col = tx.collection(ChangeReminder)
            stored = col.get(rec_id)
            if stored is not None:
                return stored
            return col.create(
                ChangeReminder(
                    id=rec_id,
                    project_id=project_id,
                    change_key=change_key,
                    reviewer_id=reviewer_id,
                    trigger=trigger,
                    token=token,
                    head_oid=head_oid,
                    sent_ms=now,
                )
            )

    def _validate_exact_proof_text(self, proof_text: str | None) -> str | None:
        if proof_text is None:
            return None
        if len(proof_text) > MAX_PROOF_TEXT_CHARS:
            raise ValueError(f"Approval proof message exceeds maximum length ({MAX_PROOF_TEXT_CHARS} characters)")
        return proof_text

    _CONSUMED_PROOF_STATES = frozenset({"pending", "committed", "undo_pending", "undone"})

    def has_used_proof_message(self, project_id: str | None, proof_message_id: str) -> bool:
        """Return True if ``proof_message_id`` was consumed by any merge batch (including undone or other projects)."""
        clean_id = (proof_message_id or "").strip()
        if not clean_id:
            return False
        rows = self._data.collection(ChangeMergeBatch).query(
            filters=[Filter("proof_message_id", "eq", clean_id)]
        )
        return any(row.state in self._CONSUMED_PROOF_STATES for row in rows)

    def create_pending_merge_batch(
        self,
        project_id: str,
        *,
        repo_id: str,
        target_branch: str,
        before_oid: str,
        after_oid: str,
        mode: str,
        actor_id: str,
        actor_name: str,
        change_keys: Iterable[str],
        checked_keys: Iterable[str] = (),
        merge_commit_oids: Mapping[str, str],
        proof_message_id: str | None = None,
        proof_text: str | None = None,
        proof_sender: str | None = None,
        proof_recipient: str | None = None,
        proof_at: int = 0,
        expected_verdict_revisions: Mapping[str, tuple[tuple[str, int, str, int], ...]] | None = None,
    ) -> ChangeMergeBatch:
        """Persist durable write-ahead intent BEFORE Git moves any ref or worktree."""
        if mode not in VALID_MERGE_BATCH_MODES:
            raise ValueError("invalid merge batch mode")
        ordered_keys = [str(k).strip() for k in change_keys if str(k).strip()]
        if not ordered_keys:
            raise ValueError("merge batch requires at least one change")
        checked_set = {str(k).strip() for k in checked_keys if str(k).strip()}
        now = self.now_ms()
        batch_id = _record_key("merge_batch", project_id, repo_id, target_branch, before_oid, after_oid, str(now))
        clean_actor_name = _safe_actor_name(actor_name, actor_id)
        exact_proof_text = self._validate_exact_proof_text(proof_text)
        clean_proof_msg = _clean_line(proof_message_id, name="proofMessageId", limit=256) if proof_message_id else None
        clean_proof_sender = _clean_line(proof_sender, name="proofSender", limit=120) if proof_sender else None
        clean_proof_recipient = _clean_line(proof_recipient, name="proofRecipient", limit=120) if proof_recipient else None
        commit_map = {str(k): str(v).lower() for k, v in merge_commit_oids.items()}

        with self._data.transaction(store=CHANGES_STORE) as tx:
            if expected_verdict_revisions is not None:
                verdict_col = tx.collection(ChangeVerdict)
                tx_verdicts = verdict_col.query(filters=[Filter("project_id", "eq", project_id)])
                grouped: dict[str, list[ChangeVerdict]] = {}
                for row in tx_verdicts:
                    grouped.setdefault(row.change_key, []).append(row)
                drifted = [
                    ck
                    for ck in ordered_keys
                    if _verdict_revision_signature(grouped.get(ck, ()))
                    != tuple(expected_verdict_revisions.get(ck, ()))
                ]
                if drifted:
                    raise MergeEligibilityChangedError(drifted)
            batch_col = tx.collection(ChangeMergeBatch)
            if clean_proof_msg:
                existing = batch_col.query(
                    filters=[Filter("proof_message_id", "eq", clean_proof_msg)]
                )
                if any(row.state in self._CONSUMED_PROOF_STATES for row in existing):
                    raise ValueError("Approval proof message was already used for another merge batch")
            return batch_col.create(
                ChangeMergeBatch(
                    id=batch_id,
                    project_id=project_id,
                    repo_id=repo_id,
                    target_branch=target_branch,
                    before_oid=before_oid.lower(),
                    after_oid=after_oid.lower(),
                    state="pending",
                    mode=mode,
                    actor_id=actor_id,
                    actor_name=clean_actor_name,
                    change_keys=ordered_keys,
                    checked_keys=[k for k in ordered_keys if k in checked_set],
                    merge_commit_oids=commit_map,
                    proof_message_id=clean_proof_msg,
                    proof_text=exact_proof_text,
                    proof_sender=clean_proof_sender,
                    proof_recipient=clean_proof_recipient,
                    proof_at=int(proof_at or 0),
                    created_ms=now,
                )
            )

    def finalize_merge_batch(
        self,
        project_id: str,
        batch_id: str,
    ) -> tuple[ChangeMergeBatch, list[ChangeMergeApproval]]:
        """Idempotently commit a pending merge batch and materialize its approval records."""
        approvals: list[ChangeMergeApproval] = []
        with self._data.transaction(store=CHANGES_STORE) as tx:
            batch_col = tx.collection(ChangeMergeBatch)
            app_col = tx.collection(ChangeMergeApproval)
            stored = batch_col.get(batch_id)
            if stored is None or stored.project_id != project_id:
                raise KeyError("merge batch not found")
            checked_set = set(stored.checked_keys)
            for ck in stored.change_keys:
                if stored.mode == "agent_approve_all":
                    kind = "approved_via_agent"
                elif ck in checked_set:
                    kind = "checked_by_you"
                else:
                    kind = "approved_no_review"
                app_id = _record_key("merge_approval", project_id, batch_id, ck)
                existing_app = app_col.get(app_id)
                if existing_app is not None:
                    approvals.append(existing_app)
                else:
                    approvals.append(
                        app_col.create(
                            ChangeMergeApproval(
                                id=app_id,
                                project_id=project_id,
                                batch_id=batch_id,
                                repo_id=stored.repo_id,
                                change_key=ck,
                                merge_oid=stored.merge_commit_oids.get(ck, stored.after_oid),
                                target_branch=stored.target_branch,
                                kind=kind,
                                actor_id=stored.actor_id,
                                actor_name=stored.actor_name,
                                proof_message_id=stored.proof_message_id,
                                proof_text=stored.proof_text,
                                proof_sender=stored.proof_sender,
                                proof_recipient=stored.proof_recipient,
                                proof_at=int(stored.proof_at or 0),
                                created_ms=int(stored.created_ms or self.now_ms()),
                            )
                        )
                    )
            if stored.state != "committed":
                batch = batch_col.update(
                    batch_id,
                    expected_revision=stored.revision,
                    state="committed",
                )
            else:
                batch = stored
        self._lanes.publish(
            CHANGES_LANE,
            "changes.updated",
            {"projectId": project_id, "reason": "merge_batch_recorded", "targetBranch": batch.target_branch},
            key=project_id,
        )
        return batch, approvals

    def abort_pending_merge_batch(self, project_id: str, batch_id: str) -> ChangeMergeBatch | None:
        with self._data.transaction(store=CHANGES_STORE) as tx:
            batch_col = tx.collection(ChangeMergeBatch)
            stored = batch_col.get(batch_id)
            if stored is None or stored.project_id != project_id or stored.state != "pending":
                return stored
            return batch_col.update(batch_id, expected_revision=stored.revision, state="aborted")

    def mark_merge_batch_undo_pending(
        self,
        project_id: str,
        batch_id: str,
        *,
        undone_by: str = "operator",
    ) -> ChangeMergeBatch:
        with self._data.transaction(store=CHANGES_STORE) as tx:
            batch_col = tx.collection(ChangeMergeBatch)
            stored = batch_col.get(batch_id)
            if stored is None or stored.project_id != project_id:
                raise KeyError("merge batch not found")
            if stored.state != "committed" or stored.undone_ms:
                raise ValueError("Merge batch is not eligible for undo")
            return batch_col.update(
                batch_id,
                expected_revision=stored.revision,
                state="undo_pending",
                undone_by=undone_by,
            )

    def restore_merge_batch_committed(self, project_id: str, batch_id: str) -> ChangeMergeBatch | None:
        with self._data.transaction(store=CHANGES_STORE) as tx:
            batch_col = tx.collection(ChangeMergeBatch)
            stored = batch_col.get(batch_id)
            if stored is None or stored.project_id != project_id or stored.state != "undo_pending":
                return stored
            return batch_col.update(
                batch_id,
                expected_revision=stored.revision,
                state="committed",
                undone_by=None,
            )

    def list_pending_merge_batches(
        self,
        project_id: str,
        *,
        repo_id: str | None = None,
    ) -> list[ChangeMergeBatch]:
        filters = [Filter("project_id", "eq", project_id)]
        if repo_id:
            filters.append(Filter("repo_id", "eq", repo_id))
        rows = self._data.collection(ChangeMergeBatch).query(filters=filters)
        return [row for row in rows if row.state in ("pending", "undo_pending")]

    def record_merge_batch(
        self,
        project_id: str,
        *,
        repo_id: str,
        target_branch: str,
        before_oid: str,
        after_oid: str,
        mode: str,
        actor_id: str,
        actor_name: str,
        change_keys: Iterable[str],
        checked_keys: Iterable[str] = (),
        merge_commit_oids: Mapping[str, str],
        proof_message_id: str | None = None,
        proof_text: str | None = None,
        proof_sender: str | None = None,
        proof_recipient: str | None = None,
        proof_at: int = 0,
    ) -> tuple[ChangeMergeBatch, list[ChangeMergeApproval]]:
        pending = self.create_pending_merge_batch(
            project_id,
            repo_id=repo_id,
            target_branch=target_branch,
            before_oid=before_oid,
            after_oid=after_oid,
            mode=mode,
            actor_id=actor_id,
            actor_name=actor_name,
            change_keys=change_keys,
            checked_keys=checked_keys,
            merge_commit_oids=merge_commit_oids,
            proof_message_id=proof_message_id,
            proof_text=proof_text,
            proof_sender=proof_sender,
            proof_recipient=proof_recipient,
            proof_at=proof_at,
        )
        return self.finalize_merge_batch(project_id, pending.id)

    def get_merge_batch(self, project_id: str, batch_id: str) -> ChangeMergeBatch | None:
        rec = self._data.collection(ChangeMergeBatch).get(batch_id)
        if rec is None or rec.project_id != project_id:
            return None
        return rec

    def list_merge_batches(
        self,
        project_id: str,
        *,
        repo_id: str | None = None,
        target_branch: str | None = None,
        include_undone: bool = False,
        limit: int = 20,
    ) -> list[ChangeMergeBatch]:
        filters = [Filter("project_id", "eq", project_id)]
        if repo_id:
            filters.append(Filter("repo_id", "eq", repo_id))
        if target_branch:
            filters.append(Filter("target_branch", "eq", target_branch))
        rows = self._data.collection(ChangeMergeBatch).query(filters=filters)
        allowed = ("committed", "undone") if include_undone else ("committed",)
        rows = [row for row in rows if row.state in allowed and (include_undone or not row.undone_ms)]
        rows.sort(key=lambda row: (int(row.created_ms or 0), row.id), reverse=True)
        return rows[: max(1, min(100, int(limit)))]

    def mark_merge_batch_undone(
        self,
        project_id: str,
        batch_id: str,
        *,
        undone_by: str = "operator",
    ) -> ChangeMergeBatch:
        now = self.now_ms()
        with self._data.transaction(store=CHANGES_STORE) as tx:
            batch_col = tx.collection(ChangeMergeBatch)
            app_col = tx.collection(ChangeMergeApproval)
            stored = batch_col.get(batch_id)
            if stored is None or stored.project_id != project_id:
                raise KeyError("merge batch not found")
            if stored.state == "undone" and stored.undone_ms:
                return stored
            updated = batch_col.update(
                batch_id,
                expected_revision=stored.revision,
                state="undone",
                undone_ms=now,
                undone_by=undone_by,
            )
            approvals = app_col.query(
                filters=[
                    Filter("project_id", "eq", project_id),
                    Filter("batch_id", "eq", batch_id),
                ]
            )
            for app in approvals:
                if not app.undone_ms:
                    app_col.update(app.id, expected_revision=app.revision, undone_ms=now)
        self._lanes.publish(
            CHANGES_LANE,
            "changes.updated",
            {"projectId": project_id, "reason": "merge_batch_undone", "targetBranch": updated.target_branch},
            key=project_id,
        )
        return updated

    def list_active_merge_approvals(
        self,
        project_id: str,
        *,
        target_branch: str | None = None,
    ) -> tuple[dict[str, ChangeMergeApproval], dict[str, ChangeMergeApproval]]:
        """Return ``(by_change_key, by_merge_oid)`` for active (non-undone) approvals, newest winning."""
        filters = [Filter("project_id", "eq", project_id)]
        if target_branch:
            filters.append(Filter("target_branch", "eq", target_branch))
        rows = self._data.collection(ChangeMergeApproval).query(filters=filters)
        rows = [row for row in rows if not row.undone_ms]
        rows.sort(key=lambda row: (int(row.created_ms or 0), row.id))
        by_key: dict[str, ChangeMergeApproval] = {}
        by_oid: dict[str, ChangeMergeApproval] = {}
        for row in rows:
            by_key[row.change_key] = row
            if row.merge_oid:
                by_oid[row.merge_oid.lower()] = row
        return by_key, by_oid
