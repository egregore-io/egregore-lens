# Comment threads

Status: Implemented in source (backend storage, verbs and runtime types); no
UI and no sending.
Owner: core Lens (`lens/domains/comments`, wire domain `comments`, runtime
namespace `comments`). A future core UI under `src/ui/features/comments`
consumes it through a port.
Registry: [00-index.md](./00-index.md) (row C39)

A comment thread is a core, reusable discussion attached to a typed subject:
a task today, a range of a file, later other kinds. It is stored in the Lens
store (`cache/ui-cache.sqlite3`) beside `projects` and `action_items`, as
non-rebuildable product data under the same migration rules as the
[Action Board store](./action-board-store.md): additive, one transaction,
a read-only no-op when current, rows keep their ids and bytes, foreign keys
checked in code inside each write. Tables: `comment_threads`,
`comment_thread_recipients`, `comment_entries`, `comment_entry_recipients`,
`comment_entry_receipts` (`lens/stores/comment_threads_schema.py`).

Storing or listing a thread never reads a file, sends a message or edits
anything. The older plan/code comment store (`domains/projects/plan_comments.py`)
is separate and unchanged; the same discussion is never stored in both.

## Identity

Every record has an immutable opaque primary `id`. Threads also have a
display alias `TH-<n>` and comments `TH-<n>#<m>` (`ref`). `n` comes from the
dedicated `thread` counter in `ref_counters`, allocated in the insert's
transaction, never derived from `COUNT`/`MAX` and never recycled after a
delete; `m` is the comment's ordinal in its thread (comments are never
deleted on their own). Aliases are unique within this Lens data root only.
`projects.ref_lookup` resolves `TH-<n>` and `TH-<n>#<m>` as well as `T-<n>`
and `TR-<n>`.

## Subject

A subject is a versioned, discriminated object `{kind, v, ...}`. Every field
is validated and bounded, unknown fields, kinds and versions are refused, and
the encoded subject is at most 16 KiB. `subject_kind` has no table CHECK: a
new kind is a validator, never a migration. Each thread stores the canonical
subject, a `subject_key` (indexed with the kind), and a nullable `project_id`
derived from the subject at creation that never changes afterwards.

- `task` v1: `{kind: "task", v: 1, taskId}`, the task's stable primary id.
  Key: the task id. Project: the task's project when the thread is opened.
  Reads add `subject_ref` (`T-<n>`).
- `file_range` v1: `{kind: "file_range", v: 1, projectId?, resourceId?, path,
  range, quote, revision?, contentHash?, before?, after?, headingPath?,
  language?}`. Key: `"<projectId or empty>:<path>"`.
  - `path` is relative POSIX, normalised (no `.` or empty segments), with no
    `..`, leading `/`, backslash or drive letter, at most 1024 characters.
    The canonical path is re-checked after normalisation (string rules only,
    no file I/O), so `./C:/x` or `.//C:/x` cannot become a drive path; a
    segment that starts with a drive designator (`C:`, `C:x`) is refused
    anywhere in the path.
  - `range` is `{startLine, endLine, startColumn?, endColumn?}` in the
    CodeMirror convention of this repo's editor: 1-based lines, 0-based
    columns in UTF-16 code units, start inclusive and end exclusive. Without
    columns it covers lines `startLine` to `endLine` inclusive.
  - `quote` (1 to 4000 characters) is the highlighted text at creation, kept
    so the comment stays meaningful if the file changes. `before`/`after`
    are at most 500 characters; `headingPath` at most 12 headings.
  - It is a captured reference: not permission to read the path and not
    proof that the file still matches. `revision`/`contentHash` identify the
    captured content when known.

## Comments

Append-only: body and authorship never change, no verb edits or deletes a
comment, and a trigger refuses `UPDATE`. Each comment records `kind`
(`note | ask | reply | system`), `author {type: user | agent, id, label}` and
its provenance `source`: `local_user` (always user-authored, no relay ids) or
`relay` (must carry `relay_provider_id` and `relay_message_id`, unique
together). Table CHECKs enforce both. `comments.entry_append` accepts only
`note`, `ask` and `system`, forbids extra fields, and defaults the author to
`{id: "user", label: "User"}`: no local verb can record an agent reply.
`note`/`ask` need an open thread; `system` may go on a closed one. Body: 1 to
8000 characters, not blank, plain text, newline and tab the only control
characters allowed.

## Recipients and delivery shape (no sending)

A thread's recipients are an explicit selection stored on the thread
(`comment_thread_recipients`), each a project runtime-link identity
`{project_id, kind, source, target_id}` stored verbatim and never resolved. A
caller may copy a default (for example a project PM) in at open; it is never a
live alias. At most 32 are active per thread. Removal is a tombstone
(`removed_at`); a trigger allows no other change. Adding an active recipient
again returns it.

At send admission (`admit_comment_for_delivery`, not a wire verb) a comment's
recipients are frozen into a deduplicated snapshot
(`comment_entry_recipients`) with `agent_id`/`session_id` evidence. Only
recipients active at that moment can be admitted; a comment is admitted once
and its snapshot is never rewritten (trigger). Later recipient changes never
touch earlier snapshots and never cause earlier comments to be sent. Each
snapshot row has its own append-only receipts (`record_comment_receipt`, not
a wire verb): `not_sent`, `accepted_by_bus` (needs the bus's `provider_id`
and `message_id`), `failed`, `unknown`; no `delivered` state. A provider
message id belongs to one snapshot row. Idempotency compares the complete
evidence `(state, provider_id, message_id, detail)` with that recipient's
latest receipt inside the transaction (`null` equals only `null`): an
identical repeat returns the stored row and emits no event. Any other
evidence, including a changed detail or an older state seen again, is
appended as a new immutable receipt and becomes the latest (the highest
per-recipient `number`). There are no replay fields or logic.

## Verbs

| Wire | Arguments | Result |
|---|---|---|
| `comments.threads_list` | `{subject? (key fields), project_id?, entry_limit? (1-100), thread_limit? (1-50), threads_before?}`, at least one filter | `{threads: [{thread, entries, entries_before}], threads_before}`, newest first |
| `comments.entries_list` | `{thread_id, before?, limit? (1-200)}` | `{thread_id, entries, before}` |
| `comments.thread_open` | `{subject, title?, recipients?}` | `CommentThread` |
| `comments.entry_append` | `{thread_id, kind, body, author?}` | `CommentEntry` |
| `comments.thread_close` / `comments.thread_reopen` | `{thread_id}` | `CommentThread` (idempotent) |
| `comments.recipients_list` | `{thread_id, include_removed?}` | `{thread_id, recipients}` |
| `comments.recipient_add` | `{thread_id, recipient}` | `CommentThreadRecipient` |
| `comments.recipient_remove` | `{thread_id, recipient_id}` | the tombstoned recipient |

Deleting a task that is the subject of threads is refused
(`CommentSubjectHasThreadsError`, code `subject_has_comment_threads`, with the
count) unless `projects.action_item_delete` gets `delete_threads: true`; then
those threads and all their rows are deleted in the same transaction. Moving a
task between projects or tracks never touches its threads.

Writes emit `comment_threads_changed` after commit: `{threadId, subjectKind,
subjectKey, change: opened | appended | closed | reopened | recipient_added |
recipient_removed | admitted | receipt, entryId?, recipientId?}`; a task
deleted with its threads emits `{threadId: null, subjectKind: "task",
subjectKey, change: "subject_deleted", threadCount}`. The renderer receives
it through the global AG-UI bridge as `LENS_COMMENT_THREADS_REFRESH_EVENT`;
the core comments port is its listener ([C40](./comment-threads-ui.md)).

## Runtime contract

`LensRuntimeContract.comments` (`LensCommentsRuntime`) binds the verbs as
`listThreads({subject?, project_id?}, {entry_limit?, thread_limit?,
threads_before?})`, `listEntries(thread_id, {before?, limit?})`,
`openThread(subject, {title?, recipients?})`, `append(thread_id, {kind, body,
author?})` (`kind` typed `note | ask | system`), `closeThread`,
`reopenThread`, `listRecipients(thread_id, {include_removed?})`,
`addRecipient(thread_id, recipient)` and `removeRecipient(thread_id,
recipient_id)`. Omitted options are not sent; list results always carry
arrays and a numeric cursor or `null`. Subject, thread, comment, recipient,
snapshot and receipt types are exported from `src/runtime/types/comments.ts`.
`actionItems.delete(id, {delete_threads?})` sends the flag only when given,
and `projects.lookupRef` returns `thread`/`comment` for `TH` aliases.
