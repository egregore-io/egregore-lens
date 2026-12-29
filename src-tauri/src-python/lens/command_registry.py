"""Single typed command registry for lens-cmd and generic MCP search/execute.

Core and plugins register commands once here: canonical plugin-first name,
summary, parameters, allowed roles (recorded now, not enforced until the
separate enforcement step), example, publication state, and legacy aliases.
"""
from __future__ import annotations

from dataclasses import dataclass
import difflib
import re
from typing import Callable, Iterable


# Role names recorded on every entry (not enforced yet).
OP = "operator"
PM = "pm"
PA = "pa"
BUILDER = "builder"
REVIEWER = "reviewer"
MERGER = "merger"
DESIGNER = "designer"
EXTERNAL = "external"
SYSTEM = "system"

PROJECT_ROLES: tuple[str, ...] = (OP, PM, BUILDER, REVIEWER, MERGER, DESIGNER)
ALL_ROLES: tuple[str, ...] = (OP, PM, PA, BUILDER, REVIEWER, MERGER, DESIGNER, EXTERNAL)

# Shared host predicate seam used by both tool-search and content search.
# Signature: can_read_project(caller, project_id) -> bool
ProjectReadCheck = Callable[[object, str], bool]


@dataclass(frozen=True)
class ParamSpec:
    name: str
    type: str
    description: str
    required: bool = False
    choices: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, object]:
        data: dict[str, object] = {
            "name": self.name,
            "type": self.type,
            "description": self.description,
            "required": self.required,
        }
        if self.choices:
            data["choices"] = list(self.choices)
        return data


@dataclass(frozen=True)
class CommandSpec:
    name: str
    plugin: str
    thing: str
    verb: str
    summary: str
    roles: tuple[str, ...]
    example: str
    params: tuple[ParamSpec, ...] = ()
    published: bool = True
    aliases: tuple[str, ...] = ()
    legacy_prefix: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "plugin": self.plugin,
            "thing": self.thing,
            "verb": self.verb,
            "summary": self.summary,
            "params": [p.to_dict() for p in self.params],
            "roles": list(self.roles),
            "example": self.example,
            "published": self.published,
            "aliases": list(self.aliases),
        }


def _norm(text: str) -> str:
    return " ".join(text.strip().lower().split())


def _tokens(text: str) -> tuple[str, ...]:
    cleaned = "".join(ch if ch.isalnum() or ch in "-_" else " " for ch in text.lower())
    return tuple(tok for tok in cleaned.split() if tok)


class CommandRegistry:
    """In-memory command catalogue keyed by canonical name and aliases."""

    def __init__(self) -> None:
        self._commands: dict[str, CommandSpec] = {}
        self._aliases: dict[str, str] = {}

    def register(self, spec: CommandSpec) -> None:
        key = _norm(spec.name)
        if not key:
            raise ValueError("Command name must be non-empty")
        if key in self._commands or key in self._aliases:
            raise ValueError(f"Duplicate command name or alias: {spec.name!r}")
        for alias in spec.aliases:
            akey = _norm(alias)
            if not akey:
                raise ValueError(f"Empty alias on command {spec.name!r}")
            if akey in self._commands or akey in self._aliases:
                raise ValueError(f"Alias {alias!r} collides with an existing command")
        self._commands[key] = spec
        for alias in spec.aliases:
            self._aliases[_norm(alias)] = key

    def get(self, name: str) -> tuple[CommandSpec, bool] | None:
        key = _norm(name)
        if key in self._commands:
            return self._commands[key], False
        target = self._aliases.get(key)
        if target is not None:
            return self._commands[target], True
        return None

    def catalog(self, *, include_unpublished: bool = False) -> list[CommandSpec]:
        return [
            spec
            for spec in self._commands.values()
            if include_unpublished or spec.published
        ]

    def suggest(
        self,
        query: str,
        *,
        limit: int = 3,
        include_unpublished: bool = False,
    ) -> list[CommandSpec]:
        pool = self.catalog(include_unpublished=include_unpublished)
        qnorm = _norm(query)
        if not qnorm:
            return []
        if qnorm in ("proj tickets get", "projects ticket get", "ticket get"):
            found = self.get("proj tickets show")
            if found:
                return [found[0]]
        names = [spec.name for spec in pool]
        alias_map: dict[str, CommandSpec] = {}
        for spec in pool:
            alias_map[spec.name.lower()] = spec
            for alias in spec.aliases:
                alias_map[alias.lower()] = spec
        hits = difflib.get_close_matches(qnorm, list(alias_map.keys()), n=max(limit * 2, 6), cutoff=0.45)
        out: list[CommandSpec] = []
        seen: set[str] = set()
        for hit in hits:
            spec = alias_map[hit]
            if spec.name in seen:
                continue
            seen.add(spec.name)
            out.append(spec)
            if len(out) >= limit:
                return out
        # Fall back to token scoring when close-match alone finds too few hits.
        for spec in self.search(query, limit=limit, include_unpublished=include_unpublished):
            if spec.name in seen:
                continue
            seen.add(spec.name)
            out.append(spec)
            if len(out) >= limit:
                break
        del names
        return out

    def search(
        self,
        query: str,
        *,
        limit: int = 8,
        include_unpublished: bool = False,
    ) -> list[CommandSpec]:
        pool = self.catalog(include_unpublished=include_unpublished)
        qnorm = _norm(query)
        if not qnorm:
            return pool[:limit]
        qtokens = set(_tokens(qnorm))
        scored: list[tuple[int, str, CommandSpec]] = []
        for spec in pool:
            name_low = spec.name.lower()
            aliases_low = " ".join(spec.aliases).lower()
            hay = f"{name_low} {aliases_low} {spec.summary.lower()} {spec.example.lower()}"
            htokens = set(_tokens(hay))
            score = 0
            if qnorm == name_low or qnorm in {a.lower() for a in spec.aliases}:
                score += 100
            elif qnorm in name_low:
                score += 50
            elif qnorm in hay:
                score += 25
            overlap = len(qtokens & htokens)
            score += overlap * 10
            if spec.verb.lower() in qtokens:
                score += 8
            if spec.thing and spec.thing.lower() in qtokens:
                score += 6
            if score > 0:
                scored.append((score, spec.name, spec))
        scored.sort(key=lambda item: (-item[0], item[1]))
        return [item[2] for item in scored[:limit]]


def _register_core(registry: CommandRegistry) -> None:
    entries: Iterable[CommandSpec] = (
        CommandSpec(
            name="tool-search",
            plugin="core",
            thing="",
            verb="tool-search",
            summary="Search commands, tools, and skills available to your role.",
            params=(
                ParamSpec("query", "string", "Words or command name to search for.", required=True),
                ParamSpec("--project", "string", "Lens project ID or name."),
                ParamSpec("--json", "boolean", "Output results as JSON."),
            ),
            roles=ALL_ROLES,
            example='lens-cmd tool-search "ticket show"',
        ),
        CommandSpec(
            name="search",
            plugin="core",
            thing="",
            verb="search",
            summary="Find readable tickets, pages, decisions, comments, mockups, changes, documentation and code (verified local agents).",
            params=(
                ParamSpec("query", "string", "Words to search across readable projects (1-200 chars).", required=True),
                ParamSpec("--limit", "integer", "Maximum matches to return (1-50, default 20)."),
                ParamSpec("--json", "boolean", "Output results as JSON."),
            ),
            roles=ALL_ROLES,
            example='lens-cmd search "delivery timeout" --limit 20',
        ),
        CommandSpec(
            name="logs",
            plugin="core",
            thing="",
            verb="logs",
            summary="Read Lens or Nexus logs (PM and operator only; excluded until handler lands).",
            params=(
                ParamSpec("--tail", "integer", "Number of recent log lines to return."),
            ),
            roles=(OP, PM),
            example="lens-cmd logs --tail 100",
            published=False,
        ),
        CommandSpec(
            name="msg send",
            plugin="msg",
            thing="",
            verb="send",
            summary="Send a message with mandatory urgency and reason.",
            params=(
                ParamSpec("to", "string", "Recipient name or agent id.", required=True),
                ParamSpec("--topic", "string", "Short topic label.", required=True),
                ParamSpec("--urgency", "string", "Urgency level (high pushes to the PM; normal waits).", required=True, choices=("normal", "high")),
                ParamSpec("--reason", "string", "Why this message is being sent at this urgency.", required=True),
                ParamSpec("--expect-answer", "boolean", "Whether an answer is expected."),
                ParamSpec("--reply-with", "string", "How the receiver should reply."),
                ParamSpec("--link", "string", "Optional ticket or PR link."),
                ParamSpec("-m", "string", "Message body."),
            ),
            roles=ALL_ROLES,
            example='lens-cmd msg send scout --topic review --urgency normal --reason "Ready for check" -m "Ready."',
            aliases=("msg",),
            legacy_prefix=("msg",),
        ),
        CommandSpec(
            name="msg infraction",
            plugin="msg",
            thing="",
            verb="infraction",
            summary="Record a non-urgent-push infraction for an agent (3 activate silent summary routing).",
            params=(
                ParamSpec("agent", "string", "Agent name or id.", required=True),
                ParamSpec("--reason", "string", "Why the message did not warrant a push.", required=True),
                ParamSpec("--message-id", "string", "Stable offending message id (required for dedupe).", required=True),
                ParamSpec("--note", "string", "Optional note for the PM record."),
            ),
            roles=(OP, PM),
            example='lens-cmd msg infraction scout --message-id m_abc --reason "Routine update did not need a push"',
        ),
        CommandSpec(
            name="msg shadow-ban lift",
            plugin="msg",
            thing="shadow-ban",
            verb="lift",
            summary="Lift an agent's active shadow ban and reset the infraction window.",
            params=(
                ParamSpec("agent", "string", "Agent name or id.", required=True),
            ),
            roles=(OP, PM),
            example="lens-cmd msg shadow-ban lift scout",
        ),
        CommandSpec(
            name="msg attention",
            plugin="msg",
            thing="",
            verb="attention",
            summary="List held high-urgency messages waiting for the PM summary.",
            params=(
                ParamSpec("--recipient", "string", "Filter by recipient name or id."),
                ParamSpec("--all", "boolean", "Include already-reported items."),
                ParamSpec("--json", "boolean", "Print JSON output."),
            ),
            roles=(OP, PM),
            example="lens-cmd msg attention --json",
        ),
        CommandSpec(
            name="msg ask",
            plugin="msg",
            thing="",
            verb="ask",
            summary="Print an ask-user Nexus chat card envelope without contacting Lens.",
            params=(
                ParamSpec("--source", "string", "Sender label shown on the card."),
                ParamSpec("--header", "string", "Short card header."),
                ParamSpec("--question", "string", "Question text."),
                ParamSpec("--option", "string[]", "Answer option (repeat at least twice)."),
            ),
            roles=ALL_ROLES,
            example='lens-cmd msg ask --source agent --header Mode --question "Which?" --option A --option B',
            aliases=("ask",),
            legacy_prefix=("ask",),
        ),
        CommandSpec(
            name="msg inbox list",
            plugin="msg",
            thing="inbox",
            verb="list",
            summary="List messages in your inbox.",
            params=(
                ParamSpec("--all", "boolean", "Include already-read messages."),
            ),
            roles=ALL_ROLES,
            example="lens-cmd msg inbox list",
            aliases=("inbox list",),
            legacy_prefix=("inbox", "list"),
        ),
        CommandSpec(
            name="msg inbox read",
            plugin="msg",
            thing="inbox",
            verb="read",
            summary="Read and acknowledge messages in your inbox.",
            params=(
                ParamSpec("ids", "string[]", "Optional message IDs to read."),
            ),
            roles=ALL_ROLES,
            example="lens-cmd msg inbox read",
            aliases=("inbox read",),
            legacy_prefix=("inbox", "read"),
        ),
        CommandSpec(
            name="attention list",
            plugin="attention",
            thing="",
            verb="list",
            summary="List open Needs-you items oldest-first.",
            params=(
                ParamSpec("--project", "string", "Filter by project id or name."),
                ParamSpec("--type", "string", "Filter by kind.", choices=("decision", "conversation", "action")),
                ParamSpec("--include-resolved", "boolean", "Include resolved items."),
            ),
            roles=(OP, PM, PA),
            example="lens-cmd attention list",
        ),
        CommandSpec(
            name="attention request",
            plugin="attention",
            thing="",
            verb="request",
            summary="Request the operator's attention (Needs you).",
            params=(
                ParamSpec("--type", "string", "Kind of attention.", required=True, choices=("decision", "conversation", "action")),
                ParamSpec("--project", "string", "Project ID."),
                ParamSpec("--reason", "string", "Short plain-language reason.", required=True),
            ),
            roles=ALL_ROLES,
            example='lens-cmd attention request --type decision --reason "Confirm release window"',
        ),
        CommandSpec(
            name="attention resolve",
            plugin="attention",
            thing="",
            verb="resolve",
            summary="Clear or dismiss an open Needs-you item.",
            params=(
                ParamSpec("--id", "string", "Item id to resolve."),
                ParamSpec("--reason", "string", "Resolution note."),
                ParamSpec("--dismiss", "boolean", "Dismiss instead of resolving."),
            ),
            roles=(OP, PM, PA),
            example='lens-cmd attention resolve --id ny_1 --reason "Handled"',
        ),
    )
    for spec in entries:
        registry.register(spec)


def _register_proj_tickets(registry: CommandRegistry) -> None:
    ticket_ref = ParamSpec("ref", "string", "Ticket ref (e.g. T-1).", required=True)
    entries: Iterable[CommandSpec] = (
        CommandSpec(
            name="proj tickets list",
            plugin="proj",
            thing="tickets",
            verb="list",
            summary="List tickets in readable projects.",
            params=(
                ParamSpec("--project", "string", "Filter to a project ID."),
                ParamSpec("--status", "string", "Filter by status."),
                ParamSpec("--assignee", "string", "Filter by assignee."),
                ParamSpec("--archived", "boolean", "List archived tickets."),
                ParamSpec("--all", "boolean", "Return all matching tickets."),
                ParamSpec("--limit", "integer", "Maximum tickets to return."),
                ParamSpec("--json", "boolean", "Output JSON."),
            ),
            roles=ALL_ROLES,
            example="lens-cmd proj tickets list --status todo",
            aliases=("projects ticket list",),
            legacy_prefix=("projects", "ticket", "list"),
        ),
        CommandSpec(
            name="proj tickets show",
            plugin="proj",
            thing="tickets",
            verb="show",
            summary="Show one ticket with recent updates and optional links.",
            params=(
                ticket_ref,
                ParamSpec("--links", "boolean", "Include active board links."),
                ParamSpec("--updates", "integer", "Maximum updates to include."),
                ParamSpec("--json", "boolean", "Output JSON."),
            ),
            roles=ALL_ROLES,
            example="lens-cmd proj tickets show T-1",
            aliases=("projects ticket show",),
            legacy_prefix=("projects", "ticket", "show"),
        ),
        CommandSpec(
            name="proj tickets search",
            plugin="proj",
            thing="tickets",
            verb="search",
            summary="Search tickets by words within readable projects.",
            params=(
                ParamSpec("words", "string", "Search words."),
                ParamSpec("--project", "string", "Filter to one project."),
                ParamSpec("--limit", "integer", "Maximum results."),
                ParamSpec("--json", "boolean", "Output JSON."),
            ),
            roles=ALL_ROLES,
            example='lens-cmd proj tickets search "retry"',
            aliases=("projects ticket search",),
            legacy_prefix=("projects", "ticket", "search"),
        ),
        CommandSpec(
            name="proj tickets note",
            plugin="proj",
            thing="tickets",
            verb="note",
            summary="Append a note or status update (up to 500 characters) to a ticket.",
            params=(
                ticket_ref,
                ParamSpec("text", "string", "Update text (1-500 characters).", required=True),
                ParamSpec("--kind", "string", "Update kind.", choices=("note", "started", "sent_to_review", "held", "passed", "shipped", "blocked")),
            ),
            roles=ALL_ROLES,
            example='lens-cmd proj tickets note T-1 "Tests green on nightly."',
            aliases=("projects ticket update", "proj tickets update"),
            legacy_prefix=("projects", "ticket", "update"),
        ),
        CommandSpec(
            name="proj tickets suggest",
            plugin="proj",
            thing="tickets",
            verb="suggest",
            summary="Propose a new ticket to the PM (excluded until proposal handler lands).",
            params=(
                ParamSpec("title", "string", "Short summary of the fault or wish.", required=True),
                ParamSpec("--project", "string", "Project id or name."),
                ParamSpec("--found-on", "string", "Ticket ref where this was found."),
                ParamSpec("--urgent", "boolean", "Flag only if broken for the person or blocking others."),
            ),
            roles=ALL_ROLES,
            example='lens-cmd proj tickets suggest "Status command wipes list"',
            published=False,
        ),
        CommandSpec(
            name="proj tickets create",
            plugin="proj",
            thing="tickets",
            verb="create",
            summary="Create a new project ticket (PM and operator).",
            params=(
                ParamSpec("--type", "string", "Ticket type.", required=True, choices=("issue", "bug", "feature", "idea", "research", "other")),
                ParamSpec("--title", "string", "Ticket title.", required=True),
                ParamSpec("--project", "string", "Project id or name."),
                ParamSpec("--assignee", "string", "Initial assignee."),
                ParamSpec("--priority", "string", "Priority level."),
                ParamSpec("--status", "string", "Initial status."),
            ),
            roles=(OP, PM),
            example='lens-cmd proj tickets create --type bug --title "Fix retry"',
            aliases=("projects ticket create",),
            legacy_prefix=("projects", "ticket", "create"),
        ),
        CommandSpec(
            name="proj tickets status",
            plugin="proj",
            thing="tickets",
            verb="status",
            summary="Move a ticket to a new status (done/cancelled reserved for merger and operator).",
            params=(
                ticket_ref,
                ParamSpec("state", "string", "Target status.", required=True, choices=("backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled")),
                ParamSpec("--reviewer", "string", "Reviewer requested when moving to in_review."),
                ParamSpec("--confirm-document", "boolean", "Confirm the change document is up to date when moving to in_review."),
            ),
            roles=(OP, PM, BUILDER, MERGER),
            example="lens-cmd proj tickets status T-1 in_review --reviewer scout",
            aliases=("projects ticket status",),
            legacy_prefix=("projects", "ticket", "status"),
        ),
        CommandSpec(
            name="proj tickets edit",
            plugin="proj",
            thing="tickets",
            verb="edit",
            summary="Edit a ticket's title, description, project, or labels.",
            params=(
                ticket_ref,
                ParamSpec("--title", "string", "New ticket title."),
                ParamSpec("--description", "string", "New ticket description."),
                ParamSpec("--project", "string", "Move ticket to another project."),
                ParamSpec("--label-add", "string", "Add a label."),
                ParamSpec("--label-remove", "string", "Remove a label."),
            ),
            roles=(OP, PM, BUILDER),
            example='lens-cmd proj tickets edit T-1 --title "Clearer title"',
            aliases=(
                "projects ticket title",
                "projects ticket describe",
                "projects ticket project",
                "projects ticket label",
            ),
            legacy_prefix=("projects", "ticket"),
        ),
        CommandSpec(
            name="proj tickets assign",
            plugin="proj",
            thing="tickets",
            verb="assign",
            summary="Assign a ticket to an owner.",
            params=(
                ticket_ref,
                ParamSpec("agent", "string", "Agent name or id.", required=True),
            ),
            roles=(OP, PM),
            example="lens-cmd proj tickets assign T-1 scout",
            aliases=("projects ticket assign",),
            legacy_prefix=("projects", "ticket", "assign"),
        ),
        CommandSpec(
            name="proj tickets link",
            plugin="proj",
            thing="tickets",
            verb="link",
            summary="Add a typed link between two tickets.",
            params=(
                ParamSpec("a", "string", "Source ticket ref.", required=True),
                ParamSpec("kind", "string", "Link kind.", required=True),
                ParamSpec("b", "string", "Target ticket ref.", required=True),
            ),
            roles=(OP, PM, BUILDER, REVIEWER),
            example="lens-cmd proj tickets link T-1 relates_to T-2",
            aliases=("projects ticket link",),
            legacy_prefix=("projects", "ticket", "link"),
        ),
        CommandSpec(
            name="proj tickets link-work",
            plugin="proj",
            thing="tickets",
            verb="link-work",
            summary="Link a branch or worktree to a ticket.",
            params=(
                ticket_ref,
                ParamSpec("kind", "string", "Work artifact kind.", required=True, choices=("branch", "worktree")),
                ParamSpec("target", "string", "Branch name or worktree path.", required=True),
            ),
            roles=(OP, PM, BUILDER),
            example="lens-cmd proj tickets link-work T-1 branch fix/retry",
            aliases=("projects ticket link-work",),
            legacy_prefix=("projects", "ticket", "link-work"),
        ),
        CommandSpec(
            name="proj tickets archive",
            plugin="proj",
            thing="tickets",
            verb="archive",
            summary="Archive a ticket with a reason.",
            params=(
                ticket_ref,
                ParamSpec("--reason", "string", "Why it is archived.", required=True),
                ParamSpec("--canonical", "string", "Optional canonical ticket ref."),
            ),
            roles=(OP, PM),
            example='lens-cmd proj tickets archive T-1 --reason "Duplicate" --canonical T-2',
            aliases=("projects ticket archive",),
            legacy_prefix=("projects", "ticket", "archive"),
        ),
        CommandSpec(
            name="proj tickets restore",
            plugin="proj",
            thing="tickets",
            verb="restore",
            summary="Restore an archived ticket.",
            params=(
                ticket_ref,
                ParamSpec("--note", "string", "Optional restore note."),
            ),
            roles=(OP, PM),
            example="lens-cmd proj tickets restore T-1",
            aliases=("projects ticket restore",),
            legacy_prefix=("projects", "ticket", "restore"),
        ),
        CommandSpec(
            name="proj tickets done-check",
            plugin="proj",
            thing="tickets",
            verb="done-check",
            summary="Answer a ticket done-check to request review or keep work active.",
            params=(
                ticket_ref,
                ParamSpec("answer", "string", "Done-check answer.", required=True, choices=("yes", "no")),
                ParamSpec("--request", "string", "Done-check request ID.", required=True),
                ParamSpec("--reviewer", "string", "Independent reviewer id for yes."),
                ParamSpec("--note", "string", "Supporting note."),
                ParamSpec("--confirm-document", "boolean", "Confirm the change document is up to date when answering yes."),
            ),
            roles=(OP, PM, BUILDER),
            example="lens-cmd proj tickets done-check T-1 yes --request req_1 --reviewer rev_1",
            aliases=("projects ticket done-check",),
            legacy_prefix=("projects", "ticket", "done-check"),
        ),
        CommandSpec(
            name="proj tickets review pass",
            plugin="proj",
            thing="tickets",
            verb="review pass",
            summary="Record a passing review verdict on a ticket.",
            params=(
                ticket_ref,
                ParamSpec("--round", "string", "Optional review round ref."),
                ParamSpec("--note", "string", "Short review summary."),
            ),
            roles=(OP, REVIEWER),
            example='lens-cmd proj tickets review pass T-1 --note "Checks green"',
            aliases=("projects ticket review pass",),
            legacy_prefix=("projects", "ticket", "review", "pass"),
        ),
        CommandSpec(
            name="proj tickets review reject",
            plugin="proj",
            thing="tickets",
            verb="review reject",
            summary="Hold a ticket in review with findings to repair.",
            params=(
                ticket_ref,
                ParamSpec("--round", "string", "Optional review round ref."),
                ParamSpec("--note", "string", "Hold findings."),
            ),
            roles=(OP, REVIEWER),
            example='lens-cmd proj tickets review reject T-1 --note "Missing guard"',
            aliases=("projects ticket review reject",),
            legacy_prefix=("projects", "ticket", "review", "reject"),
        ),
        CommandSpec(
            name="proj tickets review merge",
            plugin="proj",
            thing="tickets",
            verb="review merge",
            summary="Record the merge commit SHA on an approved ticket.",
            params=(
                ticket_ref,
                ParamSpec("--merge-commit", "string", "Full merge commit SHA.", required=True),
                ParamSpec("--note", "string", "Optional merge note."),
            ),
            roles=(OP, MERGER),
            example="lens-cmd proj tickets review merge T-1 --merge-commit abcdef",
            aliases=("projects ticket review merge",),
            legacy_prefix=("projects", "ticket", "review", "merge"),
        ),
        # Unpublished internal / maintenance commands.
        CommandSpec(
            name="proj tickets check-duplicates",
            plugin="proj",
            thing="tickets",
            verb="check-duplicates",
            summary="Internal duplicate detector used by suggest and create.",
            roles=(OP, PM, SYSTEM),
            example='lens-cmd projects ticket check-duplicates "Retry bug"',
            published=False,
            aliases=("projects ticket check-duplicates",),
            legacy_prefix=("projects", "ticket", "check-duplicates"),
        ),
        CommandSpec(
            name="proj tickets dedupe-sweep",
            plugin="proj",
            thing="tickets",
            verb="dedupe-sweep",
            summary="Maintenance duplicate sweep control.",
            roles=(OP, PM),
            example="lens-cmd projects ticket dedupe-sweep --status",
            published=False,
            aliases=("projects ticket dedupe-sweep",),
            legacy_prefix=("projects", "ticket", "dedupe-sweep"),
        ),
        CommandSpec(
            name="proj tickets backfill-git-work",
            plugin="proj",
            thing="tickets",
            verb="backfill-git-work",
            summary="Maintenance backfill for git branch/worktree links.",
            roles=(OP, SYSTEM),
            example="lens-cmd projects ticket backfill-git-work --dry-run",
            published=False,
            aliases=("projects ticket backfill-git-work",),
            legacy_prefix=("projects", "ticket", "backfill-git-work"),
        ),
        CommandSpec(
            name="proj tickets reattribute",
            plugin="proj",
            thing="tickets",
            verb="reattribute",
            summary="Maintenance repair for misattributed commit/work links.",
            roles=(OP, PM),
            example="lens-cmd projects ticket reattribute lnk_1 T-1",
            published=False,
            aliases=("projects ticket reattribute",),
            legacy_prefix=("projects", "ticket", "reattribute"),
        ),
        CommandSpec(
            name="proj tickets nudge",
            plugin="proj",
            thing="tickets",
            verb="nudge",
            summary="Internal review-reminder nudge command.",
            roles=(OP, PM, SYSTEM),
            example='lens-cmd projects ticket nudge T-1 --request r_1 --assignee a_1 --note "Check"',
            published=False,
            aliases=("projects ticket nudge",),
            legacy_prefix=("projects", "ticket", "nudge"),
        ),
    )
    for spec in entries:
        registry.register(spec)


def _register_project_commands(registry: CommandRegistry) -> None:
    def add(thing: str, verb: str, summary: str, roles: tuple[str, ...],
            example: str = "", *params: ParamSpec) -> None:
        name = f"proj {thing} {verb}"
        legacy = ("projects", thing, verb)
        aliases = (" ".join(legacy),)
        if thing == "thread":
            aliases += (f"thread {verb}",)
        registry.register(CommandSpec(
            name=name, plugin="proj", thing=thing, verb=verb, summary=summary,
            roles=roles, example=f"lens-cmd {name} {example}".rstrip(), params=params,
            aliases=aliases, legacy_prefix=legacy,
        ))

    project = ParamSpec("project", "string", "Project ID.", required=True)
    kind = ParamSpec("kind", "string", "Page folder.", required=True,
                     choices=("plans", "docs", "reports", "templates"))
    slug = ParamSpec("slug", "string", "Existing page slug.", required=True)
    digest = ParamSpec("--expected-sha256", "string", "Digest of the existing page.")
    authors = (DESIGNER, PM, OP)
    add("page", "save", "Save Markdown from stdin with --create-only or --expected-sha256.",
        (*authors, BUILDER), "desk reports --create-only", project, kind,
        ParamSpec("slug", "string", "Required when updating an existing page."),
        ParamSpec("--create-only", "boolean", "Refuse to replace an existing page."), digest)
    add("page", "rename", "Rename a page and leave a redirect at the old slug.",
        authors, "desk docs setup setup-guide", project, kind, slug,
        ParamSpec("new_slug", "string", "New slug, optional with --title."),
        ParamSpec("--title", "string", "New page title."), digest)
    add("page", "link-decisions", "Link questions in a saved plan to board decisions.",
        authors, "desk rollout --expected-sha256 " + "0" * 64, project, slug,
        ParamSpec("--expected-sha256", "string", "Digest of the saved plan.", required=True))
    add("page", "check", "Validate Markdown or print a starter offline.",
        ALL_ROLES, "--starter report",
        ParamSpec("paths", "array", "Markdown files to validate."),
        ParamSpec("--starter", "string", "Print a starter for a page or message."),
        ParamSpec("--message", "string", "Validate a message of this kind."),
        ParamSpec("--source", "array", "Linked source root, repeatable."),
        ParamSpec("--kind", "string", "Folder for section hints.", choices=("plans", "docs", "reports")),
        ParamSpec("--slug", "string", "Check the slug against the page title."))
    project_hint = ParamSpec("project", "string", "Project ID or name.", required=True)
    add("mockups", "path", "Show the project's mockups folder.",
        (*authors, BUILDER, REVIEWER), "desk", project_hint)
    add("mockups", "new", "Create a mockup folder or return the existing one.",
        authors, "desk setup-guide", project_hint,
        ParamSpec("topic", "string", "Topic in kebab case.", required=True))
    ref = ParamSpec("ref", "string", "Discussion reference.", required=True)
    add("thread", "history", "Read a comment thread.", ALL_ROLES, "TH-1", ref)
    add("thread", "reply", "Reply to a comment thread.", ALL_ROLES, 'TH-1 "Checked the draft."', ref,
        ParamSpec("text", "string", "Reply body, read from stdin if omitted."))
    jira_project = ParamSpec("--project", "string", "Lens project ID or name.")
    connection = ParamSpec("--connection", "string", "Board Jira connection ID.")
    add("jira", "status", "Show Jira sync status.", (PM, OP), "--project desk", jira_project)
    add("jira", "connections", "List Jira connections.", (PM, OP))
    add("jira", "project-links", "List Jira project mappings.", (PM, OP), "--include-default",
        ParamSpec("--include-default", "boolean", "Include the default board row."))
    add("jira", "projects", "List remote Jira projects.", (PM, OP),
        "--project desk", jira_project, connection)
    add("jira", "sync", "Run Jira sync for a project or a single ticket.", (PM, OP),
        "--project desk --item T-1", jira_project, connection,
        ParamSpec("--item", "string", "Limit sync to one ticket."),
        ParamSpec("--include-done", "boolean", "Include unlinked closed tickets."))


def _register_tasks(registry: CommandRegistry) -> None:
    # Use the same bundled schemas as the legacy parser. Missing plugins
    # cannot contribute executable commands to offline discovery.
    from lens import cli_task_board

    try:
        tools = cli_task_board._manifest()
    except (OSError, KeyError, ValueError):
        return

    def add(verb: str, summary: str, example: str, *handlers: str) -> None:
        ids = [cli_task_board._TOOLS[handler] for handler in handlers]
        if not all(tool in tools for tool in ids):
            return
        schemas = [tools[tool]["inputSchema"] for tool in ids]
        # A field shared by alternative handlers is mandatory only when
        # every route needs it, e.g. --kind selects add-update over comment.
        required = set.intersection(*(set(schema.get("required", ())) for schema in schemas))
        params: dict[str, ParamSpec] = {}
        for schema in schemas:
            for key, field in schema["properties"].items():
                if key in {"workShape", "type", "disposition"} or key in params:
                    continue
                label = re.sub(r"([A-Z])", r" \1", key).lower()
                flag = "itemId" if key == "itemId" else "--" + label.replace(" ", "-")
                params[key] = ParamSpec(flag, field["type"], label.capitalize() + ".",
                                        required=key in required, choices=tuple(field.get("enum", ())))
        name = f"tasks {verb}"
        registry.register(CommandSpec(
            name=name, plugin="tasks", thing="", verb=verb, summary=summary,
            roles=(OP, PM, PA), example=f"lens-cmd {name} {example}", params=tuple(params.values()),
            aliases=tuple(f"task-board {handler}" for handler in handlers)
                    + tuple(f"tasks {handler}" for handler in handlers
                            if handler in {"get", "update", "label", "close"}),
            legacy_prefix=("task-board", handlers[0]),
        ))

    add("list", "List general tasks.", "--limit 10", "list")
    add("show", "Show one general task.", "item_1", "get")
    add("create", "Create a general task.", '--title "Check the build"', "create")
    add("edit", "Edit a task or change one label with --action and --label.",
        'item_1 --title "Check the build"', "update", "label")
    add("status done", "Mark a general task done with a closing note.",
        'item_1 --note "Build checked"', "close")
    add("note", "Comment on a task or add a typed update with --kind.",
        'item_1 --body "Build checked"', "comment", "add-update")
    add("link", "Link a task to an item or document.",
        "item_1 --target-item-id item_2 --link-kind relates_to", "link")


def _register_activity(registry: CommandRegistry) -> None:
    from lens.cli_activity import IMPORTANCE, RESOLUTIONS, VERDICTS

    limit = ParamSpec("--limit", "integer", "Maximum rows to return.")
    registry.register(CommandSpec(
        name="activity show", plugin="activity", thing="", verb="show",
        summary="List a ticket's builds, changes and reviews.", roles=ALL_ROLES,
        example="lens-cmd activity show T-1 --json",
        params=(ParamSpec("ticket", "string", "Ticket reference.", required=True),
                limit, ParamSpec("--json", "boolean", "Output JSON.")),
    ))
    project = ParamSpec("--project", "string", "Project ID.", required=True)
    change = ParamSpec("--change", "string", "Change key from activity change list.", required=True)
    head = ParamSpec("--head", "string", "Reject if the reviewed commit has changed.")

    def add(verb: str, summary: str, roles: tuple[str, ...], example: str, *params: ParamSpec) -> None:
        name = f"activity change {verb}"
        scope = "--project desk"
        fields = (project,)
        if verb not in ("list", "approve-all"):
            scope += " --change repo:branch:fix/retry"
            fields += (change,)
        registry.register(CommandSpec(
            name=name, plugin="activity", thing="change", verb=verb, summary=summary,
            roles=roles, example=f"lens-cmd {name} {scope} {example}", params=(*fields, *params),
        ))

    add("list", "List project changes.", ALL_ROLES, "--limit 10",
        ParamSpec("--repo", "string", "Repository ID."), limit,
        ParamSpec("--merges-cursor", "string", "Continue listing merges."),
        ParamSpec("--branches-cursor", "string", "Continue listing branches."),
        ParamSpec("--older-branches", "boolean", "Include older branches."),
        ParamSpec("--older-branches-cursor", "string", "Continue listing older branches."))
    add("note", "Leave a builder handover note.", (BUILDER, PM, OP), '--note "Build checked"',
        ParamSpec("--note", "string", "Handover note.", required=True))
    registry.register(CommandSpec(
        name="activity change template", plugin="activity", thing="change", verb="template",
        summary="Build a starter change plan template for a ticket or change.",
        roles=(BUILDER, REVIEWER, PM, OP),
        example="lens-cmd activity change template --project desk --ticket T-1",
        params=(project, ParamSpec("--ticket", "string", "Ticket reference."),
                ParamSpec("--change", "string", "Change key from activity change list.")),
    ))
    add("explain", "Write or update the change document (plan, diagram, summary, before/now, rules).",
        (BUILDER, REVIEWER, PM, OP), '--summary "Retry on timeout"',
        ParamSpec("--title", "string", "Title."), ParamSpec("--summary", "string", "Summary."),
        ParamSpec("--before", "string", "Previous behavior."), ParamSpec("--now", "string", "Current behavior."),
        ParamSpec("--diagram", "string", "Mermaid or plain-text diagram."),
        ParamSpec("--existing-used", "array", "Existing utility or pattern reused, repeatable."),
        ParamSpec("--rule-checked", "array", "Applicable rule checked, repeatable."),
        ParamSpec("--changes-architecture", "string", "Whether the change alters the architecture.",
                  choices=("yes", "no")),
        ParamSpec("--architecture-note", "string", "What architectural part, boundary, or rule changes."),
        ParamSpec("--importance", "string", "Impact.", choices=IMPORTANCE),
        ParamSpec("--tag", "array", "Tag, repeatable."), ParamSpec("--tag-reason", "string", "Reason for tags."))
    add("verdict", "Record or withdraw a review verdict.", (REVIEWER, OP), 'stop --reason "Retry still fails"',
        ParamSpec("verdict", "string", "Verdict.", required=True, choices=VERDICTS),
        ParamSpec("--reason", "string", "Reason for the verdict."),
        ParamSpec("--comment", "string", "Related comment ID."), head,
        ParamSpec("--plan-revision", "integer", "Reject if the plan revision changed."),
        ParamSpec("--checklist", "array", "Reviewer checklist item answer, repeatable."),
        ParamSpec("--rule-ref", "string", "Rule cited when stopping for the wrong way."),
        ParamSpec("--suggested-rule", "string", "Suggested rule addition to the guide when missing."))
    add("add-note", "Append an attributed note straight into the change document.",
        (BUILDER, REVIEWER, PM, OP), '--kind existing_code --text "Use shared theme utility instead"',
        ParamSpec("--text", "string", "Note text to append.", required=True),
        ParamSpec("--kind", "string", "Kind of addition.",
                  choices=("note", "better_way", "existing_code", "forgotten", "reply")),
        ParamSpec("--plan-revision", "integer", "Reject if the plan revision changed."))
    add("approve-architecture", "Approve, reject, or clear PM approval for an architecture-changing plan.",
        (PM, OP), 'approved --plan-revision 1 --note "Fits the bridge boundary"',
        ParamSpec("decision", "string", "Decision.", required=True, choices=("approved", "rejected", "clear")),
        ParamSpec("--plan-revision", "integer", "Reviewed plan revision (required for approved/rejected)."),
        ParamSpec("--note", "string", "Reason (required when rejecting)."))
    add("assign", "Assign a builder or reviewer to a change.", (PM, OP), "--builder builder",
        ParamSpec("--builder", "string", "Builder ID or name, or none to clear."),
        ParamSpec("--reviewer", "string", "Reviewer ID or name, or none to clear."))
    add("resolve", "Mark a branch merged or not needed, or clear its resolution.", (MERGER, PM, OP),
        'not-needed --reason "Replaced by another change"',
        ParamSpec("resolution", "string", "Resolution.", required=True, choices=RESOLUTIONS),
        ParamSpec("--via", "string", "Commit or change key required for merged."),
        ParamSpec("--reason", "string", "Reason required for not-needed."), head)
    add("approve-all", "Approve and merge pinned ready changes into a chosen local target branch using operator message proof.", (PM, OP),
        "--branch nightly --target-oid 1111111 --change repo:branch:fix/retry=2222222 --proof-message m_1234",
        ParamSpec("--branch", "string", "Local target branch name.", required=True),
        ParamSpec("--target-oid", "string", "Expected target branch commit SHA.", required=True),
        ParamSpec("--change", "array", "Pinned changeKey=headOid entry, repeatable.", required=True),
        ParamSpec("--proof-message", "string", "Nexus message ID of the operator's approval instruction.", required=True),
        ParamSpec("--repo", "string", "Repository ID."))


_DEFAULT_REGISTRY: CommandRegistry | None = None


def build_default_registry() -> CommandRegistry:
    """Collect commands backed by existing CLI handlers."""
    registry = CommandRegistry()
    _register_core(registry)
    _register_proj_tickets(registry)
    _register_project_commands(registry)
    _register_tasks(registry)
    _register_activity(registry)
    return registry


def default_registry() -> CommandRegistry:
    """Return the process-wide default command registry."""
    global _DEFAULT_REGISTRY
    if _DEFAULT_REGISTRY is None:
        _DEFAULT_REGISTRY = build_default_registry()
    return _DEFAULT_REGISTRY


def translate_plugin_first_argv(argv: list[str]) -> list[str]:
    """Translate plugin-first CLI forms to existing handler argv.

    Keep legacy argv unchanged. Only translate registered project and task
    commands, so maintenance and account actions acquire no new entry points.
    """
    if argv[:1] == ["tasks"] or (argv[:1] == ["proj"] and argv[1:2] != ["tickets"]):
        size = 3 if argv[:1] == ["proj"] or argv[:2] == ["tasks", "status"] else 2
        name = " ".join(argv[:size])
        match = default_registry().get(name)
        if not match or not match[0].published:
            return argv
        spec = match[0]
        tail = argv[size:]
        flags = {arg.partition("=")[0] for arg in tail if arg.startswith("--")}
        if spec.name == "tasks status done" and "--disposition" in flags:
            # The legacy close handler also supports dropping a task.
            return argv
        if match[1]:
            return ["task-board", argv[1], *tail] if spec.plugin == "tasks" else argv
        if name == "tasks edit" and flags.intersection({"--action", "--label"}):
            return ["task-board", "label", *tail]
        if name == "tasks note" and "--kind" in flags:
            return ["task-board", "add-update", *tail]
        return [*spec.legacy_prefix, *tail]
    if len(argv) >= 2 and argv[0] == "msg":
        sub = argv[1]
        rest = argv[2:]
        if sub == "ask":
            return ["ask", *rest]
        if sub == "inbox":
            return ["inbox", *rest]
        if sub == "send":
            return ["msg", "--require-urgency", "--envelope", *rest]
        if sub == "infraction":
            return ["msg-admin", "infraction", *rest]
        if sub == "shadow-ban" and rest and rest[0] == "lift":
            return ["msg-admin", "shadow-ban-lift", *rest[1:]]
        if sub == "attention":
            return ["msg-admin", "attention", *rest]
        return argv
    if len(argv) < 2 or argv[0] != "proj" or argv[1] != "tickets":
        return argv
    rest = argv[2:]
    if not rest:
        return ["projects", "ticket", "--help"]
    verb = rest[0]
    tail = rest[1:]
    if verb == "note":
        return ["projects", "ticket", "update", *tail]
    if verb == "edit" and len(tail) >= 3:
        ref = tail[0]
        flag = tail[1]
        value = tail[2:]
        if flag == "--title":
            return ["projects", "ticket", "title", ref, *value]
        if flag == "--description":
            return ["projects", "ticket", "describe", ref, *value]
        if flag == "--project":
            return ["projects", "ticket", "project", ref, *value]
        if flag == "--label-add":
            return ["projects", "ticket", "label", "add", ref, *value]
        if flag == "--label-remove":
            return ["projects", "ticket", "label", "remove", ref, *value]
    if verb == "review" and len(tail) >= 2 and tail[0] in ("pass", "reject", "merge"):
        verdict = tail[0]
        ref = tail[1]
        return ["projects", "ticket", "review", ref, verdict, *tail[2:]]
    return ["projects", "ticket", verb, *tail]


def run_tool_search(argv: list[str]) -> int:
    """Discover commands in the caller’s project or the common offline subset."""
    import argparse
    import json

    ap = argparse.ArgumentParser(
        prog="lens-cmd tool-search",
        description="Search published commands, tools, and skills in the command registry.",
    )
    ap.add_argument("query", nargs="*", help="Words or command name to search for")
    ap.add_argument("--project", help="Lens project ID or name, defaults to the session project")
    ap.add_argument("--limit", type=int, default=5)
    ap.add_argument("--json", action="store_true", dest="as_json")
    ns = ap.parse_args(argv)
    query = " ".join(ns.query).strip()
    from lens.command_discovery import cli_registry
    reg, verified = cli_registry(ns.project)
    notice = "More commands are shown when Lens is open and your project role is verified."
    matches = reg.search(query, limit=max(1, min(ns.limit, 50)))
    if ns.as_json:
        payload = {"query": query, "results": [m.to_dict() for m in matches]}
        if not verified:
            payload["notice"] = notice
        print(json.dumps(payload, indent=2))
        return 0
    if not verified:
        print(notice)
    if not matches:
        suggestions = reg.suggest(query, limit=3)
        if suggestions:
            names = ", ".join(s.name for s in suggestions)
            print(f"No exact match for {query!r}. Did you mean: {names}?")
        else:
            print(f"No command matched {query!r}. Run lens-cmd tool-search \"\" to browse.")
        return 0
    for spec in matches:
        print(f"{spec.name} — {spec.summary}")
        print(f"  example: {spec.example}")
        if spec.aliases:
            print(f"  legacy:  {', '.join(spec.aliases)}")
    return 0
