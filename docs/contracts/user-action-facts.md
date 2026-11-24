# User action facts

Status: ENFORCED

Lens exposes user intent as a bounded, versioned fact stream. The stream is a
projection for consumers such as an LLM context adapter; it is not a second
execution runtime and does not itself inject anything into model context.

## Contract

`lens.user_action.v1` carries a stable `action_id`, `area`, `action`, `phase`,
timestamp, optional session/surface identity, a typed target, and bounded
JSON-safe details. Phases are `intent`, `started`, `succeeded`, `failed`, and
`cancelled`.

`subscribeUserActions` is the framework-neutral consumer door over a private,
module-owned event bus. Global DOM events are not accepted as action facts.
`useUserActionSubscription` is its React hook. Runtime or LLM adapters may
subscribe and decide whether a fact contributes to Egregore context; UI code
must never inject directly into a prompt.

Only explicit human-action boundaries call `emitUserAction` or
`runTrackedUserAction`. Generic async error handling, refreshes, hydration, and
background work do not synthesize human intent.

## Invariants

1. One execution attempt keeps one `action_id` from intent through exactly one
   terminal phase. A retry is a new attempt with a new id.
2. Confirmed durable mutations emit `started` and exactly one terminal phase.
3. Cancelled confirmations emit `cancelled` and perform no mutation.
4. Details are capped at 2 KiB and use a closed metadata-key allowlist. File
   contents, prompts, drafts, arbitrary labels, exception messages, and secrets
   never ride the fact. The complete fact is capped at 8 KiB.
5. Session and target identity are explicit when available; current UI
   selection is never inferred as execution authority.
6. Consumers subscribe through the canonical door. Forged global DOM events
   are ignored; the private bus is not a second runtime API.
7. Action facts describe human interaction. Runtime events, PACT, scaffolds,
   and durable stores remain authoritative for what actually happened.

## File editor application

The writer is chosen once, when edit mode begins, and is never switched by a
refusal, a timeout or a rebind:

- **Session route.** When the Files pane is bound to a native session whose
  `file_manager` state is live (a real `FileManagerState`), confirming Save
  routes one compare-and-set `edit_exact` through that scaffold. The frontend
  `action_id` becomes the stable PACT filesystem operation id; successful
  replay cannot execute the write twice. If the pane no longer binds the
  session the edit began in, Save is refused and the draft is kept.
- **Workspace route.** Otherwise (no session, a missing or stale session, or
  a successful `{}` scaffold read) the edit uses the session-independent
  workspace door. `workspace.begin_file_edit(path)` opens the full bytes of an
  existing regular file and mints a grant bound to this host, the canonical
  path, the file identity (device, inode) and the SHA-256 of those bytes.
  `workspace.save_file_edit(grant_id, path, content, action_id, confirmed)` is
  the only workspace writer. On the descriptor it writes through it re-checks
  the grant, the host, the named file's canonical target and identity, and the
  bytes. It refuses a retired grant, another host, a changed, replaced or
  missing target, and stale bytes. One `action_id` writes at most once, and a
  retry whose bytes are already on disk writes nothing. Edit is declined with
  a reason when bytes outside the edit could not be kept: not UTF-8, binary,
  mixed line endings, a link, not a regular file, over 2 MiB or read-only. A
  UTF-8 BOM and the file's single line-ending kind are kept. A workspace save
  is not a PACT edit, version, restore point or Sync to context. The
  `workspace.read_workspace_file` preview (it follows links and decodes with
  `errors="replace"`) is neither a write grant nor an edit baseline.

A session id, or a successful `{}` scaffold read, proves neither binding nor
writability. A session draft that needs a workspace save keeps its draft. It
moves only on the user's explicit `Save on disk instead`, which reopens the
named file through `workspace.begin_file_edit`. The file's exact text must
still equal the draft's baseline. The choice starts a new attempt and asks
for a new confirmation.

Entering edit mode emits `file.edit` intent. Typing remains local. Cancelling
emits `cancelled`. Both routes emit `started` followed by exactly one of
`succeeded` or `failed`, with `details.mode` naming the route (`session` or
`workspace`). The workspace route carries no session identity. A refusal or a
disk-content conflict blocks the mutation, keeps the draft and emits `failed`.
