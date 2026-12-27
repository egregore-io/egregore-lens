# Lens commands over Nexus

A Lens command is an ordinary Nexus message whose body is ONE JSON object:

```json
{"type": "<command type>", "source": "<who sent it>", "payload": {"id": "<what it is about>", ...}}
```

Lens reads it and draws or handles it; everyone else sees a normal message.
Code: `lensCommands.ts` (envelope rules), `lensCommandRegistry.ts` (the
types), agent side `../skills/lens-commands/` (one script, one skill).

## Rules every type shares

- Exactly the three keys `type`, `source`, `payload`. The object is the whole
  body; a type may allow it on the first line with plain text after it.
- `type`: kebab-case, at most 32 characters, registered below.
- `source`: who or what sent it (an agent's name, a Lens area), one line,
  1-64 characters.
- `payload`: an object, checked by the type's own rules. `payload.id` names
  the thing it is about: 1-128 characters, no spaces.
- At most 64 KiB of UTF-8 (the C34 request bound).
- Unknown type, invalid payload, text where the type allows none, or a body
  that is not one object: shown as the ordinary message it is. Never an
  error, never a broken element.
- The operator's own messages are never drawn as an agent's command.
- **Minimal data** (Operator, TH-5). A message carries only what its reader
  needs now: the thing's id, its own content, and a one-line pointer to the
  rest. Context the reader may want (a file comment's anchor, quote and
  block, earlier entries) is fetched on demand by the retrieval command
  (`lens-cmd thread history <id>`).
  Budget: everything except the content fits in 1 KiB on a thread's first
  message and 640 bytes after (tested). A comment message is
  `{id, type, seq, content, at?, history, reply?}`: `at` is `/path:5-7` for
  a file, `history` is the one retrieval command line on every message, and
  `reply` rides only on the first. So an agent without the Lens skill can
  always find its way: `history` prints the full context first, with the
  exact reply command. Messages sent before this rule keep working.

**No version field.** The first type exists without one, and a type's reader
refuses fields it does not know, so a newer payload on an older Lens is simply
a plain message. A change old readers must not half-understand gets a new
type name (`ask-user-2`), the same way C34 versions a contract by its id and
major version. Additive optional fields stay in the type.

## The registry

| Type | Source | Payload | Drawn as | Since |
|---|---|---|---|---|
| `message-thread` | `action-board`, `file-reader` | `id` (`T-n/TH-m`, `D-n/TH-m` or `TH-n`), `type` (`task`/`decision`/`file`/`file_mark`; each only with its own id form), `seq`, `content` (or text after the first line), `at` (file), `history`, `reply` (first message), `replyToMessageId` (original DM on an addressed reply) | lane inbox item & comment tile (`LaneInbox.tsx`, `signalTile.tsx`); the ref opens the task's or decision's Action Board side tab, or the file in the right-rail Files viewer at `TH-n` | C39/C40 |
| `ask-user` | any | `id` (the set id, `[A-Za-z0-9_-]{1,64}`), plus exactly the `lens_ask_user` tool's arguments: `questions`, optional `mode`, `expires_in_seconds` | the ask-user card, as from the tool (`interactiveElements.ts`) | this note |

`message-thread` moved onto the shared parser with its rules unchanged (its
existing tests pass as they were); the only new limit is the 64 KiB bound.
`ask-user` reuses the tool's validation (`askUserModel.ts`, mirrored in
`lens/mcp/ask_user.py`; the skill ships a byte-identical copy). Answers,
declines and per-question discussion go back as ordinary messages with the
existing `[lens_ask_user <id> · …]` markers. In a direct conversation or a
channel, only the operator and the agent that asked add to a card.

**Adding a type:** a `defineLensCommand({type, description, read})` next to
the code that draws it, one line in `LENS_COMMAND_TYPES`, its renderer, a row
in this table, and (if agents send it) a subcommand in `lens_command.py` and
a line in the skill's table.

## Design (not built): commands as declared capabilities over the generic execution

Built on C4 (wire verbs `<domain>.*`), C25 (kernel doors: one capability,
one door, one auditable grant; read or use in the name; the command registry
and another plugin's namespace are never touched), C34 (declared operations
with an `effect` of read/change/open/execute, schemas, host-supplied caller
identity, grants rechecked at dispatch, 64 KiB), C35/C41 (runtime links, PM)
and the Structured Assistant Pattern (the agent proposes; the owner validates,
persists and applies).

**a. A command is a declared operation, not a pass-through.** Each agent
command is a C34 interop export of the domain or plugin that owns it: an
operation with `effect`, input schema and a handler that calls the existing
verb after its own checks. There is no generic "call any bridge verb" door
(C25 forbids the registry). First Control Center commands, over verbs as they
are named today:

| Command (effect) | Verb |
|---|---|
| `documents.list` / `documents.read` (read) | `projects.project_docs_list`, `projects.project_doc_read` |
| `documents.write` (change) | `projects.project_doc_write`, then `projects.project_doc_index` |
| `tickets.list` (read) | `projects.action_items_list` |
| `tickets.create` / `tickets.update` (change) | `projects.action_item_create`, `projects.action_item_update` (field allowlist) |
| `comments.reply` (change) | `comments.entry_append` through the reply door (today: `lens_thread.py`) |

**b. Two transports, one list.** The CLI (`lens_command.py <command> …`) and
ONE generic MCP tool `lens_command` with input `{"command": "<name>", "args":
{…}}` (and `{"command": "list"}` for names and one-line descriptions) carry
the same declared list; neither adds behaviour. Envelope types such as
`ask-user` stay messages to the operator: the CLI and the tool print or
return the envelope for the agent to send. Recommendation: keep
`lens_ask_user` as it is (agents already use it), add `ask` to the generic
tool, let the operator switch the dedicated tool or the skill on per agent,
and retire the dedicated tool once every harness has the generic one.

**c. Contributions, not edits.** A plugin declares its agent commands as C34
`interop.exports` in its own manifest and its skill as a folder it ships
(a new `contributes.skills` entry, like `projectIntegrations`); the host
builds the agent list from installed plugins. Envelope types drawn in chat
would come the same way (`contributes.lensCommandTypes` plus a renderer bound
at activation, as `projectIntegrations.bind` does); today they live in this
plugin only. No plugin writes into another's namespace (C4, C25).

**d. Authority.** The caller is the agent's project runtime link (project,
kind, source, target), established by the host through an authenticated local
door (the comments reply door's peer check and per-recipient capability:
digest stored, profile-bound, expiring), never a name in the arguments
(C34). By default an agent linked to a project may run read commands and
create or update commands inside that project, and reply on threads it was
sent. Never another project's data, never delete (`action_item_delete` and
document delete are not exposed), and never generically: settings, profiles,
credentials, plugin management, runtime-link or PM writes, other agents'
sessions, files outside the project's folders, or the command registry.
Each grant is one auditable record (C25). `lens_thread.py` writes straight
into the store as the local user, with no capability: acceptable only as it
exists today (`reply`, and `open`, added 2026-11-25 at the request on the
same path, through the insert Lens itself uses). Before any further write command: writes go through the
running host's door (no script opens the database), every write carries the
caller's link and capability and an idempotency key, and the owner applies
its own validation.

**Departures to settle:** C34 callers are plugins; an agent caller is a new
kind and needs a C34 amendment. `ask-user` and project folders both cite C44,
which has no row in the contracts index.
