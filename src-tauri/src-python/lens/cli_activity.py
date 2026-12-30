"""What was done on a ticket and its changes, in words: ``lens-cmd activity show|set|change``."""
from __future__ import annotations

import argparse
import json
import time
from typing import Any

STATES = ("running", "passed", "failed", "not_run")
IMPORTANCE = ("critical", "normal", "light")
VERDICTS = ("pass", "stop", "withdraw")
RESOLUTIONS = ("merged", "not-needed", "clear")
_FIELDS = {"source": "source", "kind": "kind", "key": "key", "state": "state", "label": "label", "log": "logPath",
           "commit": "commit", "seconds": "durationS", "write_key": "writeKey"}


def add_parser(plugins: Any) -> None:
    verbs = plugins.add_parser("activity", help="What was done on a ticket: its builds, changes, and reviews").add_subparsers(
        dest="verb", required=True)
    show = verbs.add_parser("show", help="Newest first")
    show.add_argument("ticket", metavar="T-n")
    show.add_argument("--limit", type=int, default=30)
    show.add_argument("--json", action="store_true", dest="as_json")
    put = verbs.add_parser("set", help="Create or change the one entry of a piece of work, by its key",
                           description="Who writes is what Lens finds out about this process. An entry that ended never runs again.")
    put.add_argument("ticket", metavar="T-n")
    for name in ("source", "kind", "key"):
        put.add_argument(f"--{name}", required=True)
    put.add_argument("--state", required=True, choices=STATES)
    for name in ("label", "log", "commit"):
        put.add_argument(f"--{name}")
    put.add_argument("--write-key", help="A secret given with the first call: whoever has it may change the entry later")
    put.add_argument("--seconds", type=int)

    change = verbs.add_parser("change", help="List, note, explain, or review a change").add_subparsers(
        dest="change_verb", required=True)
    ch_list = change.add_parser("list", help="List project changes")
    ch_list.add_argument("--project", required=True, dest="project_id")
    ch_list.add_argument("--repo", dest="repo_id")
    ch_list.add_argument("--limit", type=int, default=30)
    ch_list.add_argument("--merges-cursor", dest="merges_cursor")
    ch_list.add_argument("--branches-cursor", dest="branches_cursor")
    ch_list.add_argument("--older-branches", action="store_true", dest="include_older_branches")
    ch_list.add_argument("--older-branches-cursor", dest="older_branches_cursor")

    ch_note = change.add_parser("note", help="Leave a builder handover note on a change")
    ch_note.add_argument("--project", required=True, dest="project_id")
    ch_note.add_argument("--change", required=True, dest="change_key")
    ch_note.add_argument("--note", required=True)

    ch_template = change.add_parser("template", help="Build a starter change plan template for a ticket or change")
    ch_template.add_argument("--project", required=True, dest="project_id")
    ch_template.add_argument("--ticket", dest="ticket_ref")
    ch_template.add_argument("--change", dest="change_key")

    ch_explain = change.add_parser("explain", help="Builder or reviewer: write or update the change document (plan, diagram, summary, before, now, importance, tags)")
    ch_explain.add_argument("--project", required=True, dest="project_id")
    ch_explain.add_argument("--change", required=True, dest="change_key")
    ch_explain.add_argument("--title")
    ch_explain.add_argument("--summary")
    ch_explain.add_argument("--before")
    ch_explain.add_argument("--now")
    ch_explain.add_argument("--diagram", help="Mermaid or plain-text diagram of the planned/built change")
    ch_explain.add_argument("--existing-used", action="append", dest="existing_used", help="Existing utility or pattern reused (repeatable)")
    ch_explain.add_argument("--rule-checked", action="append", dest="rules_checked", help="Applicable style/architecture rule checked (repeatable, plain text or JSON object)")
    ch_explain.add_argument("--changes-architecture", choices=("yes", "no"), dest="changes_architecture", help="Whether this change alters the architecture (PM gate at plan stage)")
    ch_explain.add_argument("--architecture-note", dest="architecture_note", help="Short note explaining architectural impact or PM sign-off")
    ch_explain.add_argument("--importance", choices=IMPORTANCE)
    ch_explain.add_argument("--tag", action="append", dest="tags", help="Short topic tag (repeatable)")
    ch_explain.add_argument("--tag-reason", dest="tag_reason")

    ch_verdict = change.add_parser("verdict", help="Reviewer: pass, stop, or withdraw a verdict")
    ch_verdict.add_argument("--project", required=True, dest="project_id")
    ch_verdict.add_argument("--change", required=True, dest="change_key")
    ch_verdict.add_argument("verdict", choices=VERDICTS)
    ch_verdict.add_argument("--reason")
    ch_verdict.add_argument("--comment", dest="comment_id")
    ch_verdict.add_argument("--head", dest="expected_head_oid", help="Reviewed commit SHA; reject if new commits arrived")
    ch_verdict.add_argument(
        "--plan-revision",
        type=int,
        dest="expected_plan_revision",
        help="Reviewed plan revision; reject if the plan changed meanwhile",
    )
    ch_verdict.add_argument(
        "--checklist",
        action="append",
        dest="checklist",
        help="Checklist item answer (repeatable JSON object or id=yes|no|not_checked[:detail])",
    )
    ch_verdict.add_argument(
        "--rule-ref",
        dest="rule_ref",
        help="Rule cited on a wrong-way hold (for example AGENTS.md or style guide rule)",
    )
    ch_verdict.add_argument(
        "--suggested-rule",
        dest="suggested_rule",
        help="Suggested rule addition to the style or architecture guide when a rule is missing",
    )

    ch_add_note = change.add_parser(
        "add-note",
        help="Builder, reviewer, or operator: append an attributed note straight into the change document",
    )
    ch_add_note.add_argument("--project", required=True, dest="project_id")
    ch_add_note.add_argument("--change", required=True, dest="change_key")
    ch_add_note.add_argument("--text", required=True, help="Note text to append into the change document")
    ch_add_note.add_argument(
        "--kind",
        choices=("note", "better_way", "existing_code", "forgotten", "reply"),
        default="note",
        help="Kind of document addition",
    )
    ch_add_note.add_argument(
        "--plan-revision",
        type=int,
        dest="expected_plan_revision",
        help="Expected plan revision; reject if the plan changed meanwhile",
    )

    ch_arch = change.add_parser(
        "approve-architecture",
        help="PM or operator: approve, reject, or clear an architecture-changing plan",
    )
    ch_arch.add_argument("--project", required=True, dest="project_id")
    ch_arch.add_argument("--change", required=True, dest="change_key")
    ch_arch.add_argument("decision", choices=("approved", "rejected", "clear"))
    ch_arch.add_argument("--note", help="Reason (required when rejecting; optional when approving)")
    ch_arch.add_argument(
        "--plan-revision",
        type=int,
        dest="expected_plan_revision",
        help="Reviewed plan revision (required for approved/rejected)",
    )

    ch_assign = change.add_parser("assign", help="Assign or clear the builder or reviewer of a change")
    ch_assign.add_argument("--project", required=True, dest="project_id")
    ch_assign.add_argument("--change", required=True, dest="change_key")
    ch_assign.add_argument("--builder", help="Agent id or name for builder, or 'none' to clear")
    ch_assign.add_argument("--reviewer", help="Agent id or name for reviewer, or 'none' to clear")

    ch_resolve = change.add_parser(
        "resolve",
        help="Mark a branch as merged another way, not needed any more, or clear it back to open",
    )
    ch_resolve.add_argument("--project", required=True, dest="project_id")
    ch_resolve.add_argument("--change", required=True, dest="change_key")
    ch_resolve.add_argument("resolution", choices=RESOLUTIONS)
    ch_resolve.add_argument("--via", help="Commit hash or changeKey it came in with (required for merged)")
    ch_resolve.add_argument("--reason", help="Reason (required for not-needed; optional for merged)")
    ch_resolve.add_argument("--head", dest="expected_head_oid", help="Reviewed commit SHA; reject if new commits arrived")

    ch_approve_all = change.add_parser(
        "approve-all",
        help="PM: approve and merge pinned ready changes into a chosen local target branch using an operator message as proof",
    )
    ch_approve_all.add_argument("--project", required=True, dest="project_id")
    ch_approve_all.add_argument("--branch", required=True, dest="target_branch")
    ch_approve_all.add_argument("--target-oid", required=True, dest="expected_target_oid", help="Expected current tip SHA of the target branch")
    ch_approve_all.add_argument(
        "--change",
        action="append",
        required=True,
        dest="pinned_changes",
        help="Pinned change as <changeKey>=<headOid> (repeatable)",
    )
    ch_approve_all.add_argument("--proof-message", required=True, dest="proof_message_id")
    ch_approve_all.add_argument("--repo", dest="repo_id", help="Repository ID when a project links multiple repos")


def _long(seconds: int) -> str:
    return f"{seconds} s" if seconds < 90 else f"{round(seconds / 60)} min"


def line(entry: dict[str, Any], now: float) -> str:
    seconds, state = entry.get("durationS"), entry["state"]
    if state == "running":
        how = "running for " + _long(max(0, int(now - entry["startedAt"] / 1000)))
    elif state == "not_run":
        how = "did not run" if entry["finishedAt"] else "never said how it ended"
    else:
        how = state + (f" after {_long(seconds)}" if seconds is not None else "")
    at = time.strftime("%Y-%m-%d %H:%M", time.localtime(entry["startedAt"] / 1000))
    return "  ".join(part for part in (at, entry["byName"] or "unknown agent", entry["label"], how, entry.get("logPath") or "") if part)


def _parse_assign_value(raw: str) -> str | None:
    clean = raw.strip()
    if not clean or clean.lower() in ("none", "null", "auto", "clear"):
        return None
    return clean


async def _execute_change(args: argparse.Namespace, client: Any) -> None:
    from lens.cli import CliError

    if args.change_verb == "assign":
        updates: list[tuple[str, str | None]] = []
        if getattr(args, "builder", None) is not None:
            updates.append(("builder", _parse_assign_value(args.builder)))
        if getattr(args, "reviewer", None) is not None:
            updates.append(("reviewer", _parse_assign_value(args.reviewer)))
        if not updates:
            raise CliError("Provide --builder and/or --reviewer (use 'none' to clear back to automatic)")
        # Run clears before assignments so swapping roles in one command succeeds cleanly.
        updates.sort(key=lambda pair: 0 if pair[1] is None else 1)
        results: list[dict[str, Any]] = []
        for role_name, target_id in updates:
            tool_args: dict[str, Any] = {
                "projectId": args.project_id,
                "changeKey": args.change_key,
                "role": role_name,
            }
            if target_id is not None:
                tool_args["agentId"] = target_id
            answer = await client.invoke(
                "plugins.tool_invoke",
                {
                    "tool": "activity__change_assign",
                    "arguments": tool_args,
                },
            )
            if not answer.get("ok"):
                raise CliError(
                    "Change Management is not active in this Lens"
                    if answer.get("errorCode") == "tool_not_found"
                    else str(answer.get("error"))
                )
            results.append(answer["result"])
        print(json.dumps(results[0] if len(results) == 1 else {"results": results}, ensure_ascii=False))
        return

    if args.change_verb == "list":
        tool = "activity__changes_list"
        arguments: dict[str, Any] = {"projectId": args.project_id, "limit": args.limit}
        if args.repo_id:
            arguments["repoId"] = args.repo_id
        if getattr(args, "merges_cursor", None):
            arguments["mergesCursor"] = args.merges_cursor
        if getattr(args, "branches_cursor", None):
            arguments["branchesCursor"] = args.branches_cursor
        if getattr(args, "include_older_branches", False) or getattr(args, "older_branches_cursor", None):
            arguments["includeOlderBranches"] = True
        if getattr(args, "older_branches_cursor", None):
            arguments["olderBranchesCursor"] = args.older_branches_cursor
    elif args.change_verb == "template":
        tool = "activity__change_plan_template"
        arguments = {"projectId": args.project_id}
        if getattr(args, "ticket_ref", None):
            arguments["ticketRef"] = args.ticket_ref
        if getattr(args, "change_key", None):
            arguments["changeKey"] = args.change_key
    elif args.change_verb == "note":
        tool = "activity__change_builder_note"
        arguments = {"projectId": args.project_id, "changeKey": args.change_key, "note": args.note}
    elif args.change_verb == "explain":
        tool = "activity__change_explain"
        arguments = {"projectId": args.project_id, "changeKey": args.change_key}
        for attr, wire in (
            ("title", "title"),
            ("summary", "summary"),
            ("before", "before"),
            ("now", "now"),
            ("diagram", "diagram"),
            ("architecture_note", "architectureNote"),
            ("importance", "importance"),
            ("tag_reason", "tagReason"),
        ):
            val = getattr(args, attr, None)
            if val is not None:
                arguments[wire] = val
        if getattr(args, "changes_architecture", None) is not None:
            arguments["changesArchitecture"] = args.changes_architecture == "yes"
        if getattr(args, "existing_used", None):
            arguments["existingUsed"] = list(args.existing_used)
        if getattr(args, "rules_checked", None):
            parsed_rules: list[dict[str, Any]] = []
            for raw_rule in args.rules_checked:
                text = str(raw_rule or "").strip()
                if not text:
                    continue
                if text.startswith("{"):
                    try:
                        obj = json.loads(text)
                        if isinstance(obj, dict):
                            parsed_rules.append(obj)
                            continue
                    except json.JSONDecodeError:
                        pass
                parsed_rules.append({"rule": text, "status": "followed"})
            if parsed_rules:
                arguments["rulesChecked"] = parsed_rules
        if args.tags:
            arguments["tags"] = list(args.tags)
    elif args.change_verb == "resolve":
        tool = "activity__change_resolve"
        wire_resolution = "not_needed" if args.resolution == "not-needed" else args.resolution
        arguments = {
            "projectId": args.project_id,
            "changeKey": args.change_key,
            "resolution": wire_resolution,
        }
        if args.via is not None:
            arguments["via"] = args.via
        if args.reason is not None:
            arguments["reason"] = args.reason
        if getattr(args, "expected_head_oid", None) is not None:
            arguments["expectedHeadOid"] = args.expected_head_oid
    elif args.change_verb == "add-note":
        tool = "activity__change_document_add"
        arguments = {
            "projectId": args.project_id,
            "changeKey": args.change_key,
            "text": args.text,
            "kind": args.kind,
        }
        if getattr(args, "expected_plan_revision", None) is not None:
            arguments["expectedPlanRevision"] = args.expected_plan_revision
    elif args.change_verb == "approve-architecture":
        tool = "activity__change_architecture_approval"
        arguments = {
            "projectId": args.project_id,
            "changeKey": args.change_key,
            "decision": args.decision,
        }
        if args.note is not None:
            arguments["note"] = args.note
        if getattr(args, "expected_plan_revision", None) is not None:
            arguments["expectedPlanRevision"] = args.expected_plan_revision
    elif args.change_verb == "approve-all":
        tool = "activity__change_approve_all"
        pinned: list[dict[str, str]] = []
        for raw_pin in getattr(args, "pinned_changes", None) or ():
            text = str(raw_pin or "").strip()
            if "=" not in text:
                raise CliError("--change must be formatted as <changeKey>=<headOid>")
            ck, head_oid = text.rsplit("=", 1)
            ck = ck.strip()
            head_oid = head_oid.strip()
            if not ck or not head_oid:
                raise CliError("--change must be formatted as <changeKey>=<headOid>")
            pinned.append({"changeKey": ck, "expectedHeadOid": head_oid})
        arguments = {
            "projectId": args.project_id,
            "targetBranch": args.target_branch,
            "expectedTargetOid": args.expected_target_oid,
            "changes": pinned,
            "proofMessageId": args.proof_message_id,
        }
        if getattr(args, "repo_id", None):
            arguments["repoId"] = args.repo_id
    else:
        tool = "activity__change_verdict"
        arguments = {"projectId": args.project_id, "changeKey": args.change_key, "verdict": args.verdict}
        if args.reason is not None:
            arguments["reason"] = args.reason
        if args.comment_id is not None:
            arguments["commentId"] = args.comment_id
        if getattr(args, "expected_head_oid", None) is not None:
            arguments["expectedHeadOid"] = args.expected_head_oid
        if getattr(args, "expected_plan_revision", None) is not None:
            arguments["expectedPlanRevision"] = args.expected_plan_revision
        if getattr(args, "rule_ref", None) is not None:
            arguments["ruleRef"] = args.rule_ref
        if getattr(args, "suggested_rule", None) is not None:
            arguments["suggestedRule"] = args.suggested_rule
        if getattr(args, "checklist", None):
            parsed_checklist: list[dict[str, Any]] = []
            for raw_item in args.checklist:
                text = str(raw_item or "").strip()
                if not text:
                    continue
                if text.startswith("{"):
                    try:
                        obj = json.loads(text)
                        if isinstance(obj, dict):
                            parsed_checklist.append(obj)
                            continue
                    except json.JSONDecodeError:
                        pass
                item_id, sep, rest = text.partition("=")
                if not sep:
                    raise CliError("Checklist entry must be JSON or id=yes|no|not_checked[:detail]")
                ans, sep2, detail = rest.partition(":")
                entry: dict[str, Any] = {"id": item_id.strip(), "answer": ans.strip()}
                if sep2 and detail.strip():
                    entry["detail"] = detail.strip()
                parsed_checklist.append(entry)
            if parsed_checklist:
                arguments["checklist"] = parsed_checklist

    answer = await client.invoke("plugins.tool_invoke", {"tool": tool, "arguments": arguments})
    if not answer.get("ok"):
        raise CliError(
            "Change Management is not active in this Lens"
            if answer.get("errorCode") == "tool_not_found"
            else str(answer.get("error"))
        )
    print(json.dumps(answer["result"], ensure_ascii=False))


async def execute(args: argparse.Namespace, client: Any) -> None:
    from lens.cli import CliError

    if args.verb == "change":
        await _execute_change(args, client)
        return
    if args.verb == "show":
        arguments: dict[str, Any] = {"ticket": args.ticket, "limit": args.limit}
    else:
        arguments = {"ticket": args.ticket} | {
            wire: value for name, wire in _FIELDS.items() if (value := getattr(args, name)) is not None}
    answer = await client.invoke("plugins.tool_invoke", {
        "tool": "activity__list" if args.verb == "show" else "activity__set", "arguments": arguments})
    if not answer.get("ok"):
        raise CliError("The Activity plugin is not in this Lens" if answer.get("errorCode") == "tool_not_found"
                       else str(answer.get("error")))
    result = answer["result"]
    if args.verb == "set" or args.as_json:
        print(json.dumps(result, ensure_ascii=False))
        return
    if not result["entries"]:
        print(f"Nothing was done on {args.ticket} yet.")
    for entry in result["entries"]:
        print(line(entry, time.time()))
    rest = result["total"] - len(result["entries"])
    if rest > 0:
        print(f"{rest} earlier")
