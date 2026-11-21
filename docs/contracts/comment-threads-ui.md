# Comment threads UI and port

Status: In build. The port, the change-event path and the shared UI are
implemented with TypeScript tests. Running-app verification pending.
Owner: core Lens. Port: `src/ports/comments/`. Shared UI:
`src/ui/features/comments/`. Storage and wire: [comment threads](./comment-threads.md)
(C39).
Registry: [00-index.md](./00-index.md) (row C40)

Comment threads are a core, reusable discussion attached to a typed subject
(a task, a range of a file, later more). This contract fixes how renderer code
reads and writes them: one port, one adapter, one change event path, and the
behaviour every host gets from the shared UI.

## The port

`CommentsPort` (`src/ports/comments/CommentsPort.ts`) is the only way UI code
reaches comment threads. Its types are the UI's own (camelCase view types,
cursors, a typed `CommentsPortError`); no wire field name crosses it.

| Port call | Runtime call (C39) |
|---|---|
| `listThreads(subject, {entryLimit?, threadLimit?, olderThan?})` | `comments.listThreads({subject: key fields}, {entry_limit, thread_limit, threads_before})` |
| `listEntries(threadId, {olderThan?, limit?})` | `comments.listEntries(thread_id, {before, limit})` |
| `openThread(subject, {title?})` | `comments.openThread(stored subject, {title?})` (no recipients) |
| `appendComment(threadId, body)` | `comments.append(thread_id, {kind: "note", body})` (no author) |
| `closeThread` / `reopenThread(threadId)` | `comments.closeThread` / `reopenThread` |
| `listRecipients` / `addRecipient` / `removeRecipient` | the recipient verbs |
| `subjectKey(subject)` | the backend's key: task id, or `"<projectId or empty>:<path>"` |
| `subscribe(listener)` | the change event below; idempotent unsubscribe |

- `createRuntimeCommentsPort(runtime.comments)` in `runtimeCommentsPort.ts`
  is the one adapter and the one file that names wire fields. A change to the
  C39 wire shape is a change to that file only.
- The adapter consumes the runtime `comments` namespace only. Core comments
  code imports no Action Board, Nexus or plugin code.
- A subject is `{kind: "task", taskId, alias?, title?}` or
  `{kind: "file_range", path, range, quote, projectId?, resourceId?,
  revision?, contentHash?, before?, after?, headingPath?, language?}`. The
  task's `alias` and `title` are display hints for the chip and never reach
  the backend; undefined optional fields are not sent.
- Limits are clamped to the backend bounds (entries 1-100 per thread page,
  threads 1-50, older entries 1-200), so a call is never refused for size.
- Mapping rules: an entry's author is `agent` only when its stored
  provenance is `relay` with relay ids and an agent author; every local
  comment is the user's. A receipt state outside `not_sent`,
  `accepted_by_bus`, `failed`, `unknown` maps to `unknown`; a missing receipt
  stays `null`. There is no `delivered` state.
- Every call rejects with `CommentsPortError {code, message}`: `message` is
  the backend's own words without the transport prefixes, `code` is
  `not_found | thread_closed | invalid | unavailable | failed`.
- The port has no send, admit, relay or receipt verb. Appending stores a
  comment; it never sends one.

## Change event

The backend emits `comment_threads_changed` after every committed thread
write, and with `change: "subject_deleted"` when a task is deleted with its
threads (C39). It is sent only as an AG-UI `CUSTOM` event on the global
`agui` channel, the same path as `action_items_changed` (C38):

`comment_threads_changed` → `decodeRuntimeEvent` `comment_threads.changed` →
`useGlobalAguiBridge` (the one change map, beside `sessions.changed`,
`projects.changed` and `action_items.changed`) → window event
`LENS_COMMENT_THREADS_REFRESH_EVENT` (`"lens:comment-threads-refresh"`,
`src/lib/protocol.ts`) with the payload as `detail` → `CommentsPort.subscribe`
listeners, as `{threadId, subjectKind, subjectKey, change}` (`null` for a
missing field).

## Shared UI behaviour

`CommentThreads` (`src/ui/features/comments`) takes `{subject, port?,
readOnly?, unavailableReason?, label?}`; `port` defaults to the runtime port
(`useRuntimeCommentsPort`), and `null` means none is available. Its state
lives in `useCommentThreads(port, subject)`, drafts in `commentDrafts.ts`.
It must behave as follows; each line is tested.

1. Subject chip: a task shows its `T-<n>` alias and title; a file range shows
   its path, line range and quoted text. The chip is informational: showing
   it never reads, opens or fetches the file.
2. Threads for the subject, newest first: an open thread is expanded, a
   closed thread is folded and read-only. Each thread shows its `TH-<n>`
   alias (copyable) and its comments in order with author, time and the
   comment alias `TH-<n>#<m>`. Comment bodies render as plain text, never as
   HTML or markdown.
3. One composer action, Send (Ctrl or Cmd+Enter), with no note/ask split.
   Close thread, Reopen and New thread. A closed thread has no composer; if
   the backend refuses an append because the thread was closed elsewhere, the
   refusal is shown and the text is kept.
4. Append acknowledgement is not delivery. After a successful append the UI
   says the comment is saved, never sent or delivered. A user comment with no
   recorded receipt shows "Saved here. Not sent to an agent yet." A recorded
   receipt shows its own state; `unknown` (or any unrecognised state) is never
   presented as sent.
5. Recipients are shown read-only, as the thread's selection ("Selected for
   this thread"), and only when the thread has some. They are never shown as
   proof of delivery. There is no recipient picker.
6. No pending send and no replay: reopening a thread sends nothing and
   queues nothing; nothing in the UI calls a send, admit or relay verb.
7. Agent-authored rows appear only when storage says the comment came in
   through a relay (verified ingress). The UI has no way to create one.
8. Drafts belong to the user, per subject and thread (or per subject for a
   new thread). A draft typed in one thread or subject never appears in
   another; refreshes, change events and thread list changes never write over
   it. A successful Send clears the draft only if it still holds the text that
   was sent; text typed while the append was in flight is kept. A failed Send
   keeps the text.
9. Pagination is bounded (threads and older comments by cursor). A page that
   arrives after the subject or thread changed, or after a newer request for
   the same list, is dropped. A refresh keeps older comments already loaded
   when they join up with the refreshed page.
10. An unavailable subject (the host says so, the backend answers "not
    found", or the subject was deleted with its threads) shows a clear
    unavailable state and is read-only. Nothing crashes.
11. Failure isolation: a failing port call shows an inline error in the
    panel; the panel never throws into its host surface.
12. A read-only thread list (`ReadOnlyCommentThreads`) renders threads an
    adapter supplies, with no composer and no actions, for a future legacy
    plan-comments adapter. That adapter is not built.
13. Two panels on different subjects never mix threads, drafts or errors.
14. Every operation belongs to the owner that started it: one port and one
    subject identity (`useCommentThreads` controller). From its first call to
    its last continuation it uses that owner's port and subject, never the
    current ones re-read after an await, so nothing reaches a replacement.
    A new thread's first comment goes to the port that opened the thread,
    and its outcome still reaches the caller that owns the draft. Open plus
    first comment is one operation: the owner's start lock and
    `openingThread` (the New thread composer's busy state) hold until the
    first append settles, and a second start while one is out is refused.
    Coalesced refreshes keep the strongest requirement asked for: a
    recipient change that arrives during a read is served by the trailing
    read, and survives a read that failed or was dropped.

## Tests

- `src/ui/features/comments/CommentThreads.test.tsx`: the panel over the real
  port, bindings, decoder and bridge with a fake Electron backend: chips,
  folding, aliases and copy; live refresh through the real change-event path;
  drafts surviving refresh and never crossing threads, subjects or panels;
  Ctrl+Enter, saved-not-sent wording and zero send/admit/relay calls; closed
  thread refusal shown with the text kept; reopen sends nothing; New thread
  after close and focus; plain-text bodies; relay-only agent rows; selection
  recipients; receipt wording; thread and comment paging; late pages dropped
  after a subject change; unavailable states; failing, throwing and malformed
  ports; the read-only list.
- `src/ui/features/comments/commentDrafts.test.ts`: draft ownership.
- `src/ui/features/comments/useCommentThreads.test.tsx`: operation ownership
  across a port and subject change (new thread, append, close), busy through
  open plus first comment (no duplicate thread or append), coalesced
  recipient requirements, including after a failed read. Ported from the
  owner's review probes.
- `src/ui/features/comments/commentsBoundary.test.ts`: no host imports (tests
  included); wire field names only in the adapter; the host door's exact
  named exports and no Action Board import of core comments around it.
- `src/runtime/agui/actionBoardDetailComments.test.tsx`: the real mounted
  consumer (the Action Board detail importing through `host.ts`, the door not
  mocked): the selected task's threads, switching tasks, the editor's draft
  through comment refreshes, nothing sent, a failing port.

- `src/ports/comments/runtimeCommentsPort.test.ts`: wire arguments of every
  port call through the real bindings to a fake Electron backend; mapping of
  aliases, relay authorship and receipts; typed errors; subject keys; only
  comment verbs called.
- `src/runtime/agui/commentThreadsChangedDelivery.test.tsx`: real frame →
  decoder → bridge → port path, beside the three existing change events;
  `subject_deleted`; idempotent unsubscribe.
- `src/runtime/agui/runtimeEvents.test.ts`: decoding.

## Hosts

- First host: the Action Board task detail (`ActionBoardDetail.tsx`), subject
  `{kind: "task", taskId, alias: T-<n>, title}` taken from the stored task
  (not the unsaved draft), panel label "Task comments". Selecting another
  task switches the subject; threads, drafts and errors never cross tasks.
  Comment refreshes never touch the detail editor's own draft, and a failing
  comments port leaves the editor working.
- The door: bundled extensions reach the panel only through the extension
  host boundary module `src/ui/extensions/host.ts`, which re-exports by name
  `CommentThreads` and its public types `CommentThreadsProps`,
  `CommentSubjectInput` and `CommentRange` from the core comments public entry
  `@/ui/features/comments` (no `export *`). The Action Board imports only that
  door; `check:ui-architecture` still refuses `@/ui/features` imports from
  `src/ui/extensions` with no exception added. This is the existing bundled
  extension boundary, not a new `@lens/plugin` or manifest-plugin grant:
  manifest plugins get nothing new. Core comments code depends on no host.
  `commentsBoundary.test.ts` guards the door's exact names and both
  directions.

## Known limits

- Verified by TypeScript tests through a fake Electron backend; not in the
  running app or over Tauri.
