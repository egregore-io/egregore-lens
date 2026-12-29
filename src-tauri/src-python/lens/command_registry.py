"""Single typed command registry for lens-cmd and generic MCP search/execute.

Core and plugins register commands once here: canonical plugin-first name,
summary, parameters, allowed roles (recorded now, not enforced until the
separate enforcement step), example, publication state, and legacy aliases.
"""
from __future__ import annotations

from dataclasses import dataclass
import difflib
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


_DEFAULT_REGISTRY: CommandRegistry | None = None


def build_default_registry() -> CommandRegistry:
    """Build a fresh registry containing core and `proj tickets`."""
    registry = CommandRegistry()
    _register_core(registry)
    _register_proj_tickets(registry)
    return registry


def default_registry() -> CommandRegistry:
    """Return the process-wide default command registry."""
    global _DEFAULT_REGISTRY
    if _DEFAULT_REGISTRY is None:
        _DEFAULT_REGISTRY = build_default_registry()
    return _DEFAULT_REGISTRY


def translate_plugin_first_argv(argv: list[str]) -> list[str]:
    """Translate plugin-first CLI forms to existing handler argv.

    Supported namespaces: ``proj tickets ...``, ``msg send ...``, ``msg ask ...``,
    and ``msg inbox list|read ...``. Old names pass through unchanged so existing
    callers continue to work identically.
    """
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
    """Offline `lens-cmd tool-search` backed by the single command registry."""
    import argparse
    import json

    ap = argparse.ArgumentParser(
        prog="lens-cmd tool-search",
        description="Search published commands, tools, and skills in the command registry.",
    )
    ap.add_argument("query", nargs="*", help="Words or command name to search for")
    ap.add_argument("--limit", type=int, default=8)
    ap.add_argument("--json", action="store_true", dest="as_json")
    ns = ap.parse_args(argv)
    query = " ".join(ns.query).strip()
    reg = default_registry()
    matches = reg.search(query, limit=max(1, min(ns.limit, 50)))
    if ns.as_json:
        print(json.dumps({"query": query, "results": [m.to_dict() for m in matches]}, indent=2))
        return 0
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
