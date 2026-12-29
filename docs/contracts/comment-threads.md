# Comment threads

Status: Implemented in source. Lens stores comments, prepares messages, records
delivery receipts and accepts direct script replies. The renderer sends through the linked
agent's project integration (C35/C40).
Owner: core Lens (`lens/domains/comments`, wire domain `comments`, runtime
namespace `comments`). The shared UI consumes it through `CommentsPort`.
Registry: [00-index.md](./00-index.md) (row C39)

A comment thread is a core, reusable discussion attached to a typed subject:
a task, an Action Board decision, a file or a range of one, later other
kinds. It is stored in the Lens
store (`cache/ui-cache.sqlite3`) beside `projects` and `action_items`, as
non-rebuildable product data under the same migration rules as the
[Action Board store](./action-board-store.md): additive, one transaction,
a read-only no-op when current, rows keep their ids and bytes, foreign keys
checked in code inside each write, with one ratified exception (below).
Tables (schema v2): `comment_threads`, `comment_thread_recipients`,
`comment_entries`, `comment_entry_recipients`, `comment_entry_receipts`,
`comment_entry_admissions`, `comment_reply_capabilities`,
`lens_store_identity` (`lens/stores/comment_threads_schema.py`, definitions
frozen in `lens/stores/comment_threads_migration.py`).

## Schema version and the one-time v1 → v2 reconstruction (contract exception)

Opening the store recognises the comment schema from ONE read snapshot
(every `sqlite_master`, `table_xinfo`, `index_list` and `index_xinfo` read
inside one `BEGIN … ROLLBACK`), releases it, and only for an absent or exact
v1 store takes `BEGIN IMMEDIATE`, recognises again and re-dispatches under the
writer lock. A concurrent winner's v2 is success: no second migration, no
identity reseed.

A state is known only when every owned table matches one complete frozen
definition: the normalised CREATE text (SQLite tokens, whitespace and comments
dropped, identifiers unquoted and ASCII-lowercased, string literals
byte-exact, no synonym folding, `IF NOT EXISTS` dropped, the object-name token
compared separately), SQLite's own `table_xinfo`/`index_list`/`index_xinfo`
view, and the owned named indexes and triggers. v1 is C39 as main shipped it;
v2 adds the tables below and exactly one `lens_store_identity` row. A marker
string or a matching column list never blesses a weakened CHECK or a missing
index. Partial or unknown states are refused with no writes.

**Exception.** From an exact v1 state only, `comment_entries` and
`comment_entry_recipients` are reconstructed once, in one transaction, in
SQLite's documented order: create `_T_v2_new`, copy (rowids kept), verify,
drop the old table, rename, recreate the owned indexes and triggers. It runs
only after a preflight: SQLite 3.35+, `foreign_keys`, `legacy_alter_table`
and `writable_schema` off, no attached database, no unknown object attached to
either table (TEMP included), no other object (main or TEMP) or foreign key
naming either table or its replacement name in any form SQLite accepts as a
name (bare, `"double"`, `` `backtick` ``, `[bracket]`, or a `'single-quoted'`
string, schema-qualified or not, in any ASCII case), and, conservatively, no
other object with a string literal containing either name or whose SQL cannot
be tokenised. Each refusal happens before any write, so a dependent object
can never make the rebuild's drop or rename fail on the shared store. The
copy is verified before the old tables are dropped, in rowid batches of 500
inside SQL, by storage class: equal
`typeof`, exact `IS` for INTEGER/REAL/NULL (adjacent doubles differ), byte
equality for TEXT/BLOB, equal counts, new-column defaults, and a
`total_changes` delta equal to the rows copied. Before commit the result must
recognise as v2 with the reference scan clean, counts and orphan counts
unchanged, `foreign_key_check` empty and `quick_check` ok. The rename leaves
two textual differences from a fresh store (the quoted table-name token and
the automatic index names); equivalence is semantic. There is never a reset,
a fallback rebuild or `writable_schema`, and no other table is ever rebuilt.

## Availability (selective degradation)

Only `CommentStoreSchemaRefused` is caught at the connector, and only after a
confirmed rollback (or with no write at all): a partial or unknown schema, a
failed preflight, or a failed copy/result check whose originals then pass
`quick_check`. Shared-database I/O errors, a full disk, corruption and a
failing rollback propagate and close the connection; they are never turned
into "comments only". While refused, every comments function fails with
"comment store unavailable"; unrelated operations continue. The state is kept
per exact store and profile, keyed by `(profile binding, realpath of the
database file, st_dev, st_ino)` with the `schema_version` it was decided at,
logged once with a bounded reason (no row data), and re-examined only when
that schema version changes or the process restarts. The comment step is the
last schema step when the store opens (after the Action Board and project
manager steps, which do not touch comment tables): every other step has
already run when comments are refused, nothing runs after a refusal or a
propagated failure, and the decision is recorded at that open's final schema
version, so a later step can never cause a second examination or log line.
There is no automatic reset or repair. This is selective degradation, not a
promise that every mutation stays available.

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
- `decision` v1: `{kind: "decision", v: 1, decisionId}`, an Action Board
  decision's stable primary id ([C43](./action-board-decisions.md)); no
  other field. Key: the decision id. The decision is read inside the open's
  write transaction: a missing one is refused with `action decision not
  found: <id>` and nothing is written; the thread's project is the
  decision's `project_id` (`null` for a decision without a project).
  Reads add `subject_ref` (`D-<n>`). Decisions have no delete verb, so their
  threads are never deleted with them; if a decision row is gone anyway (a
  damaged or replaced store), `subject_ref` is `null`, `entry_append` and
  admission refuse with the same not-found text inside their transactions,
  and neither the script nor an enveloped reply resolves `D-<n>/TH-<m>`.
- `thread_open {expect_project_id?}`: the project the caller shows the
  subject in. When given, the open is refused with `<T-n or D-n> belongs to
  another project` before anything is written unless the project derived
  from the stored subject in that same transaction is exactly that one
  (a subject with no project never matches). It never sets the thread's
  project. The Decisions Discuss panel sends it (C40); other hosts may.
- `element` v1: `{kind: "element", v: 1, owner, elementId, projectId, title,
  link}`, something that a plugin shows. `owner` is the plugin's id and
  `elementId` its own name for the thing; Lens's core knows no more about it.
  Key: `JSON.stringify([projectId, owner, elementId])`. Project: `projectId`.
  `title` (at most 200 characters) and `link` (`lens://...`) are kept as they
  were when the thread was opened, for lists and for the agent that gets the
  comment. Nobody is asked about the element, so its threads are read and
  answered also while the plugin is off. Only the shared discussions have this
  kind (`src/threads/subjects.ts`); the former Python store refuses it.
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
- `file` v1 (the file reader, crit's anchoring model): `{kind: "file", v: 1,
  path, startLine, endLine, block, anchor, quote?, projectId?, contentHash?}`. Key: the
  absolute `path` (normalised POSIX: no `.`, `..` or empty segment, at most
  4096 characters). `startLine`/`endLine` are 1-based inclusive source lines
  when placed; `block` is what was pointed at (`paragraph`, `heading`, `list`, `list_item`,
  `table`, `code`, `image`, `blockquote`, `html`, `rule`, `math`, `block`);
  `anchor` (1 to 6000 characters) is the full source text of those lines when
  placed; `quote` (1 to 2000) the exact selected words of a highlight.
  A whole list and a single list item retain distinct kinds even when they
  span identical lines. Existing whole-list subjects keep the `list` kind.
  The captured range of a `list_item` includes the item's continuation lines
  and nested content; `contentHash` records the SHA-256 digest of the saved
  file bytes when known.
  A thread only goes away when explicitly closed: on any file edit, every
  block kind (including `list_item`) re-anchors by its saved anchor text
  (lines inserted above or deleted elsewhere follow the item, including
  ordered-list renumbering). If the anchor text was rewritten or removed, the
  thread stays visible as `edited` or `drifted` (shown as Outdated with its
  original excerpt and quote), pinned near its old position or in the panel;
  it is never hidden or dropped. A change to a number inside fenced code
  counts as an edit when the quote is lost.
  The Files code view places the same subject on lines chosen in its
  line-number gutter: `block` `code` (`block` for a Markdown or HTML file's
  source view) and the chosen lines' text as `anchor`.
  Project: the project the file belongs to, whatever project the reader
  names: an existing project whose own Lens folder (`<data home>/projects/
  <id>/`, its Nerve Center) holds the path; else the project whose linked
  workspace folder (C44) holds it, deepest resolved root first. Lens
  resolves path metadata to recognize folder aliases without changing the
  stored file key. Only a file
  in no project takes the `projectId` given (the reader's active project).
  `comments.file_observe` reports the same project (`project_id`: null
  only when the file is in none).
  A `file` thread with no project (a file in none, or one saved before its
  file had an owner, such as a Nerve Center document before that rule) has
  none until a recipient is first added (`comments.recipient_add`). In
  that same transaction the store resolves the file's owner now: when the
  file has one, a first recipient of any other project is refused before
  anything is written, and the owner becomes the thread's project; when it
  has none, the recipient's project (if it exists) does. Either way once,
  never changed after. A task thread never takes a project this way.
  The subject is the placement as captured and never changes. Where the
  comment is NOW is the thread's `file_anchor` (`{start_line, end_line,
  state, change_id, change_ref, updated_at}`, table `file_comment_anchors`):
  `placed` (the anchor text is at those lines), `edited` (a rewritten version
  of it is) or `drifted` (gone or heavily rewritten; the lines are only near
  where it was). A comment is never dropped.
  - Opening the first `file` thread on a path with no baseline yet performs one
    bounded (<= 2 MiB) read of that file and seeds `file_comment_baselines`
    only when the on-disk bytes match the thread's captured `contentHash` (or,
    when no `contentHash` was supplied, the captured anchor lines match
    `startLine`–`endLine`), so an edit made while Lens is closed or before
    `comments.file_observe` runs still diffs from that snapshot.
  - `comments.file_observe {path}` observes a commented file against its
    persisted baseline (`file_comment_baselines`, the last observed text,
    replaced on every change; no version history is kept; files > 2 MiB are not
    compared, and uncommented files are never read or remembered). On a change,
    it relocates every comment position-first by diffing the baseline to the
    new lines on canonical line keys (setting aside whether a check box is
    ticked, and normalizing ordered-list ordinals for
    `list_item` unless the ordinal is explicitly quoted): live anchors carry
    their current proved span across `equal` mappings (refusing arbitrary
    diff ties when an edit introduces an indistinguishable unclaimed twin),
    then local replacement hunks and unique unclaimed moves, and classify
    `placed` vs `edited` afterward against the original anchor or proved quote
    (leaving already-`drifted` anchors detached unless the exact original
    revision returns or, with prior baseline bytes, a unique in-place
    restoration occurs under the same heading). Text matching is used only as
    a fallback for live anchors when no prior baseline exists.
    For C45 pages, moving an already anchored selection or block requires
    unique evidence. A duplicate or missing passage leaves the original
    subject intact and marks the anchor drifted. Exact revision and unique
    same-heading restoration still apply, as do explicit list ordinals.
    It records ONE `file_change_log` entry (`FC-<n>`: the file's
    modification time, a bounded unified diff of the affected lines,
    added/removed counts, the comments it moved; `author` only when actually
    known, never guessed), links each edited or drifted comment to it
    (`change_id`) and emits `comment_threads_changed` with `change:
    "file_changed"`.
  - `comments.file_changes_list {path, limit?, before?}` pages the entries,
    newest first.
  - Agent messages for a `file` thread use the same envelope with `source:
    "file-reader"`, `payload.type: "file"`, `payload.id: "TH-<n>"` and the
    location fields `path`, `start_line`/`end_line` (current), `block`,
    `anchor`, `quote?` and `drifted: true` when drifted. `lens-cmd thread
    history|reply TH-<n>` serves them.

## Comments

Append-only: body and authorship never change, no verb edits or deletes a
comment, and a trigger refuses `UPDATE`. Each comment records `kind`
(`note | ask | reply | system`), `author {type: user | agent, id, label}` and
its provenance `source`: `local_user` (always user-authored, no relay ids),
`relay` (must carry `relay_provider_id` and `relay_message_id`, unique
together) or `local_reply_door` (an agent-authored `reply` carrying
`reply_to_entry_id` and its `reply_capability_id`, unique). Table CHECKs
enforce all three. `local_reply_door` means a valid local reply capability
presented by a same-user peer under the same profile binding; the author id
and label come from the capability's captured recipient (host state), never
from the caller, and it is never described as broker-authenticated proof of
authorship. `comments.entry_append` accepts only `note`, `ask` and `system`,
forbids extra fields, and defaults the author to `{id: "user", label:
"User"}`. The host records agent replies through `comments.agent_reply`. `note`/`ask` need an open
thread; `system` may go on a closed one. Body: 1 to 8000 characters, not
blank, plain text, newline and tab the only control characters allowed.

**Metadata v1** (`lens/domains/comments/metadata.py`), immutable with its
comment and read back as `metadata` (legacy comments read as empty):
`{"v": 1, "mentions": [{"recipient": {project_id, kind, source, target_id},
"label"}]}`. Unknown keys are refused at every level; at most 32 mentions;
recipient fields are bounded like recipients; a label is 1 to 120 characters
on one line and display-only; a duplicated identity, or one label for two
identities, is refused; canonical UTF-8 at most 16 KiB. Omitted, `{"v": 1}`
and `{"v": 1, "mentions": []}` all store `{"mentions":[],"v":1}`. Mentions are
allowed only on human `note`/`ask` (each must name the thread's project) and
on door replies (informational only: a reply's mentions never create
recipients or capabilities).

## Recipients and delivery shape (the backend sends nothing)

A thread's recipients are an explicit selection stored on the thread
(`comment_thread_recipients`), each a project runtime-link identity
`{project_id, kind, source, target_id}` stored verbatim and never resolved. A
caller may copy a default (for example a project PM) in at open; it is never a
live alias. At most 32 are active per thread. Removal is a tombstone
(`removed_at`); a trigger allows no other change. Adding an active recipient
again returns it.

### Entry recipients

`threadRecipients` in `src/threads/recipients.ts` resolves each entry independently
from its authored text and the current roster. A mention at the first non-space
character replaces the default owner on a new ticket, page or file comment.
Decision hosts require the owner on new notes, including those starting with a mention. An explicit reply always
addresses the answered author, plus any mentions anywhere in the reply. For a
reply to the writer’s own entry, use that entry’s recorded recipients instead
of the writer. Never infer a missing parent from the thread owner. An ordinary
append without an answered entry follows the new-comment rule. All mentions contribute recipients, even
after prose. Explicitly naming the owner includes that exact identity once.
Unknown and ambiguous names yield individual errors without restoring the default.
The caller supplies the owner, live candidates, labels and identities. It reports
an unavailable owner when `includeOwner` applies and the owner cannot be reached.

The renderer records the selected targets with `comments.entry_address`, one
`comment_entry_recipients` row per recipient (`origin = 'thread'`,
`thread_recipient_id = ''`, `admission_version = 2`, its label, agent id, and
the current link's id when the identity names a project). An agent addressed
again on the same comment reuses its row. Nothing is frozen, digested,
replayed or refused for its audience: there is no admission request, no
`frozen` refusal, and no link or membership proof on send. Rows are never
rewritten (trigger). Earlier rows from `comments.entry_admit` (retired) and
`historical` rows read as before.

Each row has its own append-only receipts (`record_comment_receipt`, wire
`comments.receipt_record`): `not_sent`, `accepted_by_bus` (needs the bus's
`provider_id` and `message_id`), `failed`, `unknown`; no `delivered` state. A
provider message id belongs to one row. Idempotency compares the complete
evidence `(state, provider_id, message_id, detail)` with that recipient's
latest receipt inside the transaction (`null` equals only `null`): an
identical repeat returns the stored row and emits no event. Any other
evidence is appended as a new immutable receipt and becomes the latest. A
receipt is the answer the renderer got from Nexus (C40); it is data for the
"Sent to" record and for filing the agent's reply, never a reason to send
again. The backend does not verify it with the bus.

Retired with the simplification (do not reintroduce): `comments.entry_admit`
(`freeze_comment_recipients`, `direct_review_recipients`, dispatch claims),
`comments.entry_reset_delivery`, `comments.entry_retarget_recipient`,
`comments.batch_prepare` and `comments.batch_record_receipt`. Their tables
(`comment_entry_admissions`, `comment_dispatch_claims`,
`comment_delivery_batches`, `comment_delivery_batch_members`,
`comment_superseded_snapshots`, `comment_file_owner_envelopes`) stay in the
schema, unwritten by new sends, and are still cleared with their subject.

## Legacy reply capabilities

This section applies to capability-bearing admissions from earlier Lens versions.
The legacy admission helper mints one reply capability per snapshot row
(`comment_reply_capabilities`, `lens/domains/comments/capabilities.py`): a
32-byte secret whose digest only is stored,
`sha256("lens.comment-reply.v2\0" + profile_binding + "\0" +
store_identity_id + "\0" + secret)`, a 128-bit `request_id`, a fixed 24-hour
lifetime (`expires_at_ms = issued_at_ms + 86400000`) and single use. Per-state
CHECKs make `issued`, `consumed` (with `reply_entry_id` and
`submission_digest`) and `revoked` (with a reason) exact, and a transition
trigger allows only `issued` to `consumed` or `revoked` with every other
column unchanged (compared with `IS NOT`): the binding, digest, times, target
identity, link, label and authority are immutable. Authority kinds are a
closed set in code.

**Store identity and profile binding.** `lens_store_identity` is one random
row per database file (a trigger refuses UPDATE and DELETE). The profile
binding is derived by the host from the configured data home, never stored as
a source of truth or read from callers: `"pb1:" + sha256_hex(
"lens.profile-binding.v1\0" + fsencode(realpath(LENS_DATA_HOME)) + "\0" +
str(geteuid()))`, unavailable when the data home is not a directory owned by
this user. Device and inode numbers are left out. A capability is valid only
under the binding it was issued with: moving, renaming or cloning a data home
(or copying its database and credential files elsewhere) invalidates
outstanding capabilities (`invalid_capability`, consumed-receipt recovery
included), which are reported `credential: unavailable`, never transferred,
reissued or reminted, and whose files the new location's reconciliation
removes. Restoring a data home in place is the same profile.

**Trusted inputs** (`lens/domains/comments/authority.py`), frozen types that
only host code holding a private token can construct, never from wire data,
JSON or caller fields:

- `AdmissionAuthority {kind, account_uid, store_identity_id, profile_binding,
  ref}`. The only kind is `host_local_user` (the backend acting on the OS
  user's explicit Send) with `ref = None`; the uid, store identity and a
  freshly recomputed binding are checked inside the transaction; any other
  kind (including a future grant kind until C34 can verify one) is refused.
- `ReplyPeer {uid, pid, transport = 'unix_socket', store_identity_id,
  profile_binding}`, built by the socket ingress (below) from the
  connection's kernel peer credentials. The uid, store identity and binding
  must match this process, the database and the capability.

Production code builds the `ReplyPeer` in exactly one place, the reply door
(`reply_ingress`). The `host_local_user` admission authority was built only by
the retired `comments.entry_admit` ( simplified); legacy admissions keep
their stored authority fields. Tests also use a fixture factory.

**Credential files.** `<data home>/comment-reply/credentials/<request_id>`,
two lines (`lens-comment-reply-v1`, the base64url secret). The configured
data home itself (not its canonical realpath, which only feeds the profile
binding) and both subdirectories must be real directories, never symlinks
(checked with `lstat` and opened with `O_NOFOLLOW`, the subdirectories
relative to their parent's descriptor), owned by this user with no group or
other bits; the subdirectories are created 0700 if missing; otherwise nothing
is issued and the transaction rolls back, and nothing else's directory is
chmodded or adopted. Inside the issuing transaction, before commit, on every
issuance: each level's parent is fsynced (the data home for `comment-reply`,
`comment-reply` for `credentials`) whether the directory was just created or
already existed, because an existing directory may be left by an attempt
whose parent fsync failed or by a crash; no in-memory state records an entry
as synced, so this holds after a restart too (cost: two directory fsyncs per
issuance; reads sync nothing). Then each file is created with
`O_EXCL|O_NOFOLLOW` mode 0600 through the directory handle, written and
fsynced, then the credential directory is fsynced. A crash before commit
leaves files with no row (no authority); after commit an identical repeat returns the
frozen result; a file later missing, corrupt or unsafe is reported
`unavailable`, never reminted (whoever already holds the token may still reply
until expiry or revocation). **Reconciliation**
(`reconcile_reply_credentials`, once per store and profile per process, before
the first issuance or reply) holds `BEGIN IMMEDIATE`, the issuers' writer
lock, through every row check, unlink and the directory fsync, so it can never
catch an issuer between its fsync and its commit. Only a verified busy or
locked store (`SQLITE_BUSY` or `SQLITE_LOCKED`, any extended code, such as
the connector's busy timeout) skips it until the next start; every other
failure (I/O, a full disk, corruption, an unsafe credential directory, an
unavailable store) propagates and stops the issuance or reply, and is never
recorded as a pass, so the next call reconciles again. It examines at most
10,000 entries without following symlinks, leaves (and logs) anything that is not a private regular file of
this user, keeps a file only when its row is `issued` under the current
binding, unlinks every other one, and never changes or mints a row. A file is
also unlinked after its capability becomes terminal; that is tidying only, and
no authority depends on a file's absence.

**Local reply admission** (`admit_local_reply(request_id, token, body,
metadata, peer)`, for the socket ingress only). Before the transaction
(nothing consumed on failure): request-id format, a 32-byte token, the peer
checks, the body (1 to 8000 characters) and metadata rules, a 64 KiB bound on
the parts, and `submission_digest = sha256("lens.comment-reply.submission.v1\0"
+ u64be(len(body_utf8)) + body_utf8 + canonical_metadata_json)` (the body as
given; omitted metadata equals empty). Inside one transaction: the capability
is found and its digest recomputed with the current binding and store
identity and compared in constant time (unknown id, wrong token, or a binding
or store mismatch: `invalid_capability`); a consumed capability with an
identical submission returns the same minimal receipt even after expiry or
close, with no append, no content and no event (a different one:
`conflict`); `revoked` and `expired` refuse; the snapshot row, comment and
thread must still exist and the thread be open (`thread_closed`), and a
mention capability's link must still exist (`revoked`); the reply is appended
(`kind = 'reply'`, `author_type = 'agent'`, author from the capability,
`source = 'local_reply_door'`, `reply_to_entry_id`, `reply_capability_id`,
the canonical metadata, the next `#m`) and the capability consumed; then
`reply {entryId}` is emitted and the file unlinked. The receipt is
`{request_id, reply_entry_id, reply_ref, accepted_at_ms}`, identical on
recovery. Concurrent identical submissions consume once and the others
recover the same receipt. Refusals (`ReplyRefused`) carry only a code; no
secret, digest or content is returned, logged, put in an error or an event.

**Revocation** moves only `issued` capabilities, in the triggering write's
transaction, and is never undone (reopening a thread resurrects nothing):
thread close (`thread_closed`), recipient removal for snapshot rows of that
recipient (`recipient_removed`), explicit `cancel_reply_capability`
(`cancelled`), and `revoke_for_authority(ref)` (`access_revoked`, wired when
verifiable grants exist). Deleting a subject deletes its capabilities and
admissions with its threads; deleted targets are never recreated.

**Runtime-link deletion** (`target_deleted`) revokes in the delete's own
writer transaction, once for both C35 remove paths (`crud._delete_runtime_link`).
Order: find and authorise the link (a scoped not-found stays
indistinguishable and runs no proof); prove `comment_reply_capabilities`
with the per-table proof (absent: nothing can exist, the delete proceeds;
exact: revoke; anything else refuses with `comment store unavailable: reply
capabilities cannot be proven, so the runtime link was not removed`, before
any write, with no event and no file change); the C41 project manager step;
revoke; delete; timestamp; commit. This holds while comments are otherwise
unavailable, as long as the capabilities table itself is exact. Database
errors (I/O, a full disk, corruption) propagate unchanged and are never
relabelled. Revoked are only `issued` rows of the link's project that are
recorded against the link (`link_id`) or, with no recorded link, have its
exact identity `(project_id, kind, source, target_id)`; a legacy link with
no source matches by id only. Consumed and revoked rows, admissions,
snapshots, receipts and thread recipients are untouched, and nothing is
reissued or un-revoked when the link is added back (a replayed admission
returns its revoked snapshot). After commit the revoked credential files are
unlinked, best effort: a failure is logged with a count and the error class
only (never a request id, path or credential), leaves the files to
reconciliation, and never changes the committed remove or its one
`projects_changed` (no count, no comments event).

**Refusal codes:** `invalid_capability`, `expired`, `revoked`, `conflict`,
`thread_closed` (replies), `frozen`, `historical` (admission,
`CommentAdmissionRefused`). None reveals content.

## Send side (`comments.entry_address`, `comments.receipt_record`)

`comments.entry_address {entry_id, recipients: [{recipient: {project_id,
kind, source, target_id}, label, agent_id?}]}`
(`lens/domains/comments/delivery.py`; 1 to 32 recipients, `extra="forbid"`)
records who the OS user's explicit Send in this Lens goes to and returns,
for each distinct recipient in the order asked, `snapshot_id`, `recipient`,
`label`, the latest `delivery_state` and the exact `message`. It refuses only
a missing comment, a comment that is not a local `note`/`ask`, and a closed
thread; it never refuses a recipient. Reachability: the `comments` wire
namespace is core's; a plugin frontend cannot address it (C34
auto-namespaces every plugin backend call), so only core renderer code calls
it on an explicit Send (C40). A direct roster agent's identity is
`{project_id: "", kind: "direct-agent:<provider>", source: <gateway>,
target_id: <agent key>}`.

A task comment travels as one compact JSON object in an ordinary Nexus DM.

```json
{"type":"message-thread","source":"action-board","payload":{"id":"T-63/TH-1","type":"task","seq":0,"content":"Can you check the query string?","reply":"lens-cmd --home /data/lens thread reply T-63/TH-1 \"<your reply>\"","history":"lens-cmd --home /data/lens thread history T-63/TH-1"}}
```

The encoder writes keys in the order shown. The ID pairs the task's stable
ref with the thread's stable ref. The subject type is an open string.
A decision comment has the same shape and source, with the decision's ref
and type `decision`:
`{"type":"message-thread","source":"action-board","payload":{"id":"D-12/TH-3","type":"decision","seq":0,"content":"…","reply":"…","history":"…"}}`.
An enveloped reply files on a decision thread only with `type: "decision"`
(a task-typed reply naming `D-<n>/TH-<m>` is not filed), under the same
accepted-send and current-link rules as a task's.
Sequence starts at zero and follows the entry's position in the thread.
The entire text, including line breaks, is encoded in `payload.content`.
The encoder uses `lens-cmd thread` and shell-quotes each argument. It includes
`--home` with the resolved path only for a nondefault home. The renderer passes this message to the target's ordinary message provider
(one Nexus send per recipient). Addressing and sending work independently of
the legacy reply listener and credentials.

`comments.receipt_record {entry_recipient_id, state, provider_id?,
message_id?, detail?}` records the provider's returned evidence. Accepted
receipts retain the Nexus message ID and recorded timestamp.

## Discussion lifecycle (Operator 2026-11-25)

"Threads should be considered closed when a ticket is done ... a new thread
can only be registered if opened again from done." The rules live in
`lens/stores/comment_lifecycle.py` (stdlib only, shared by Lens and the
agent script) and run inside the status writers' own transactions
(`lens/domains/comments/lifecycle.py`):

- **Terminal subjects.** A task while its served column is of kind `done` or
  `dropped` (Done, Cancelled and any custom column of those kinds); a
  decision while it is `decided` or `withdrawn`. A file comment has none.
- **Closing.** Entering a terminal state (a ticket update, a column re-kind,
  a column delete that moves tickets, a decision answer or withdraw) closes
  every open thread on the subject in the same write: `state` `closed`,
  `closed_at` set, a row in `comment_thread_closures` (`reason`: `ticket
  done`, `ticket cancelled`, `decision decided`, `decision withdrawn`;
  `cause`: `subject` or `catch_up`), its issued reply capabilities revoked
  (`thread_closed`). After commit: one `closed` event per thread, and
  `{threadId: null, change: "subject_state"}` whenever the subject entered
  or left a terminal state.
- **Closed stays readable.** `CommentThread.closed_reason` carries the reason.
  Appends, agent script replies and relay replies are refused ("T-12/TH-3 is
  closed (ticket done) ..."); a `system` entry still may be added by Lens.
- **Nothing new on a terminal subject.** `comments.thread_open` and
  `comments.thread_reopen` refuse with `T-12 is done: reopen it to start a
  discussion`; `comments.threads_list` by subject returns that line as
  `subject_closed`.
- **No revival.** Leaving the terminal state reopens nothing, and a thread
  its subject closed never reopens ("start a new discussion"); a new thread
  may be opened. A thread closed by hand on a live subject still reopens.
- **Catch-up.** Once per store, after the comment schema is recognised on a
  connection, the open threads on subjects that were already terminal are
  closed (`cause: catch_up`) and `comment_lifecycle_catch_up` records the
  count; later opens read that one row. Data only: the C39 tables are not
  altered; the two new tables are additive, beside them.

## Agent-side thread helper

The agent runs `payload.reply` with one argument or sends UTF-8 text on
stdin. A nonblank reply may contain up to 8,000 characters. Both commands
use the running Lens host. Lens attributes replies to the caller verified
by Nexus. Run `nexus --json whoami` in the same session to check the caller.

`lens-cmd thread history REF` and `lens-cmd thread reply REF` accept
`T-<n>/TH-<m>` for a task, `D-<n>/TH-<m>` for a decision and `TH-<m>` for
a file thread. A combined reference must match the actual subject. History
prints a JSON thread header with location when available, then one JSON
entry per line in chronological order. Reply prints the host result as
JSON. Each successful invocation posts a distinct comment.

The frozen v2 schema stores the reply in its existing agent row shape with
provider ID `lens.thread-script` and the entry's UUID as its local message ID.
The domain projects this as `source: "local_script"`, with the named agent
and `relay: null`, for both full entries and card summaries. A local reply creates no delivery receipt or
credential and sends no bus message to the recipient.

### Legacy script operations

The separate `lens_thread.py` helper retains specialised file review options.
Its legacy history format omits timestamps and outgoing commands. Replies
go through the running host's private socket.

`list T-<n>` / `list D-<n>` prints one tab-separated line per discussion of
the ticket or decision: `T-<n>/TH-<m>`, its state (`closed (ticket done)`
when its subject closed it), its title or `(untitled)`, `<k> entries`, and
`last <UTC time> by <author>` or `no entries`. `open T-<n> "title"` (a title
is required) inserts the thread through the same function Lens's
`comments.thread_open` uses (no recipients; the subject's project) and
prints its id; it obeys the lifecycle. `reply` still needs `T-<n>/TH-<m>`;
given a bare `T-<n>` it says how to list them. A reply to an open thread on
a subject already terminal (before Lens's catch-up has run) is refused too.
Errors, usage errors included, are one line and a nonzero exit. The verbs
are one table in the script (`VERBS`); an opened empty thread shows in Lens
on its next read (Lens's poll notices entries, not threads).

## Legacy local reply door (socket ingress and helper)

`lens/domains/comments/reply_ingress.py`, started by the Electron bridge
after the command registry is built (`electron_bridge._start_comment_reply_door`;
optional). Existing capabilities and their stored history keep their original semantics.

`comments.reply_status {}` reads the listener for the configured data home.
It checks current socket ownership and returns `{available, reason}` without
starting the listener or reading the comment store. A listening endpoint
returns an empty reason. A failed startup retains its diagnostic, including
the expected and observed modes for a non-private data home (for example,
`the data home must be a private directory owned by this user (expected mode 0700, found 0755)`).

- Endpoint: `<data home>/comment-reply/reply.sock`, a filesystem Unix socket
  of mode 0600 in the private 0700 `comment-reply` directory (created if
  missing, never chmodded or adopted otherwise; the data home itself must be
  a private directory of this user). Linux only in this slice (it needs
  `SO_PEERCRED`); elsewhere the legacy door is unavailable.
- One owner per profile: an exclusive `flock` on `comment-reply/ingress.lock`
  is held for the door's life. Without it the door does not start and
  unlinks nothing. With it a leftover socket of this user is stale and
  replaced; anything else at the path is refused and left in place. Stop
  unlinks only its own endpoint (same device and inode) while still holding
  the lock. `listening()` is true only while the door serves the CURRENT
  profile binding at its own socket inode.
- Peers: kernel peer credentials (`SO_PEERCRED`); another account is closed
  without an answer. The `ReplyPeer` carries that uid and pid.
- One frame each way: a 4-byte big-endian length, then one UTF-8 JSON
  object of at most 128 KiB. Request `{"v": 1, "request_id", "token"
  (base64url), "body", "metadata"?}` and nothing else; response `{"v": 1,
  "ok": true, "reply_ref", "reply_entry_id", "accepted_at_ms"}` or `{"v": 1,
  "ok": false, "code"}`. Codes are the reply refusal codes plus `invalid`
  (malformed frame or request), `busy` (more than 4 connections in
  progress), `store_unavailable` and `failed`. A 5 s read and a 5 s write
  deadline; a silent peer is dropped. No secret, digest or content is ever
  returned, logged or put in an error. No queue, no retry, no TCP, no
  fallback to files or database writes.
- The helper (the "Lens reply command"), `lens/domains/comments/lens_reply.py`:
  standard library only, run with `-I` so its own directory is not on
  `sys.path`. `python3 -I lens_reply.py --home <data home> <request id>`
  reads the reply (UTF-8, at most 64 KiB, not blank) from stdin and the key
  from `<home>/comment-reply/credentials/<request id>` (opened
  `O_NOFOLLOW`, a regular 0600 file of this user in the two-line format),
  never from the command line or the message, and sends one frame to the
  socket (a socket of this user, checked before connecting). Exit 0 prints
  `Reply recorded as TH-<n>#<m>.`; 1 is a refusal (`reply refused: <code>
  (<plain explanation>)`); 2 is Lens not reachable, an unreadable answer or
  bad usage (`Lens is not running for this profile; nothing was sent.`, or
  "may or may not have been recorded; run the same command again" when the
  answer was lost); 3 is a key that cannot be read. Running the same command
  with the same text after success recovers the same receipt (consumed-
  receipt recovery) while the credential file is still there; it is tidied
  after the reply commits, so a later run exits 3.

A legacy socket reply is recorded through `admit_local_reply` with a valid
capability: `kind = 'reply'`, `source = 'local_reply_door'`, the captured
recipient as author. A claimed name in the body or the frame grants nothing,
and a capability never answers another thread (`invalid_capability`).

## Verbs

| Wire | Arguments | Result |
|---|---|---|
| `comments.latest_entry_id` | `{}` | `{id}` with the last inserted comment's ID, or `{id: null}` for an empty store |
| `comments.task_summaries` | `{task_ids}`, 1–200 stable task IDs | `{summaries: [{task_id, count, state, only_thread, latest}]}` for tasks with at least one thread |
| `comments.decision_summaries` | `{decision_ids}`, 1–200 stable decision IDs | `{summaries: [{decision_id, count, open_threads, state, only_thread, latest}]}` for decisions with at least one thread |
| `comments.reply_status` | `{}` | `{available: boolean, reason: string}` for the current listener |
| `comments.threads_list` | `{subject? (key fields), project_id?, surface_previews?, entry_limit? (1-100), thread_limit? (1-50), threads_before?}`, at least one filter | `{threads: [{thread, entries, entries_before}], threads_before, last_sent, subject_closed}`, newest first; `last_sent`: the agent of the newest accepted comment send, any thread (`{recipient, label, sent_at}` or null), a suggestion only; `subject_closed`: by a terminal task or decision subject, why no thread may start (see Discussion lifecycle), else null |
| `comments.entries_list` | `{thread_id, before?, limit? (1-200)}` | `{thread_id, entries, before}` |
| `comments.thread_open` | `{subject, title?, recipients?, expect_project_id?}` | `CommentThread` |
| `comments.entry_append` | `{thread_id, kind, body, author?, metadata?}` | `CommentEntry` |
| `comments.thread_close` / `comments.thread_reopen` | `{thread_id}` | `CommentThread` (idempotent) |
| `comments.recipients_list` | `{thread_id, include_removed?}` | `{thread_id, recipients, repliers}`; `repliers`: who replied on the thread, one per way of arriving (`relay`, `local_reply_door`, `local_script`: a relay row under the script provider whose message id is its own entry id) and stored author id, `{source, author_id, author_label, last_reply_at}`, newest first, at most 32 over the newest 500 agent replies. A SUGGESTION source only (Reviewer 2026-11-24): no identity is bound, and a reply never makes its author a recipient. A read: nobody is registered by it |
| `comments.recipient_add` | `{thread_id, recipient}` | `CommentThreadRecipient` |
| `comments.recipient_remove` | `{thread_id, recipient_id}` | the tombstoned recipient |
| `comments.entry_address` | `{entry_id, recipients: [{recipient, label, agent_id?}]}` (1-32) | `{entry_id, entry_ref, recipients: [{snapshot_id, recipient, label, delivery_state, message}]}` |
| `comments.receipt_record` | `{entry_recipient_id, state, provider_id?, message_id?, detail?}` | `CommentReceipt` (the stored row; identical evidence returns the latest) |

The summary count includes entries in every open and closed thread. A task
with empty threads has count zero and `latest: null`. In one indexed read,
the store finds the most recently appended entry across those threads by
insertion order and projects its ID, creation time, first 160 Unicode code
points and the authorship evidence used by C40. The summary carries the state
of that entry’s comment thread. For tasks with only empty comment threads,
the state is open if any is open. A task with exactly one comment thread
also carries its ID and creation time in `only_thread: {id, created_at}`.
For multiple comment threads, `only_thread` is null. Projects uses the
existing subject-filtered `comments.threads_list` to distinguish those rows.
`comments.decision_summaries` is the same read over `decision` subjects
(one shared query; a key never counts threads of the other kind), with
`open_threads`: how many of the decision's threads are open, counted in the
same snapshot.

No wire verb edits or deletes a comment or writes a relayed comment.
`comments.agent_reply` records a same-user local reply.
Legacy socket replies have their original provenance.

In the legacy store, deleting a task that is the subject of threads is refused
(`CommentSubjectHasThreadsError`, code `subject_has_comment_threads`, with the
count) unless `projects.action_item_delete` gets `delete_threads: true`; then
those threads and all their rows are deleted in the same transaction. Moving a
task between projects or tracks never touches its threads. The delete proves
the invariant inside its own transaction: a v2 store takes this path; otherwise
`comment_threads` must be absent, or individually recognised as exact before
its count is trusted (zero threads deletes; threads without the flag refuse
with the count; threads with the flag refuse as unavailable); anything else
refuses the deletion. "No threads" is never inferred from an unvalidated
table.

Shared Threads keeps discussions after ticket deletion. The Board stores
the deleted ticket and reserves its ID in the same transaction. Without
a current owner, discussion reads, writes, replies and sends are unavailable.
Check the ticket again before handing each recipient to the provider.
Undo restores the same owner. Finishing a ticket still closes its discussions
permanently. No background job purges rows. Permanent cleanup waits until
the Board and discussions share one Nexus transaction.

A per-table proof (`table_state`) is made across main and TEMP. **Absent**
means no object of any type (table, view, index or trigger) holds the name in
main or TEMP, in any ASCII case, and nothing in TEMP is attached to it.
**Exact** means the name is the v2 table with exactly its owned indexes and
triggers, and nothing in TEMP holds, shadows or watches it. Anything else,
such as a view named like the table or a TEMP table shadowing it, is
unknown, and the operation that needed the proof is refused.

In-process writes emit `comment_threads_changed` after commit: `{threadId, subjectKind,
subjectKey, change: opened | appended | closed | reopened | recipient_added |
recipient_removed | admitted | receipt | reply | subject_state, entryId?, recipientId?}`; a task
deleted with its threads emits `{threadId: null, subjectKind: "task",
subjectKey, change: "subject_deleted", threadCount}`. The renderer receives
it through the global AG-UI bridge as `LENS_COMMENT_THREADS_REFRESH_EVENT`;
the core comments port is its listener ([C40](./comment-threads-ui.md)).
External appends are visible through `comments.latest_entry_id`, a read-only
lookup of the last entry by SQLite rowid.

## Runtime contract

`LensRuntimeContract.comments` (`LensCommentsRuntime`) binds the verbs as
`latestEntryId()`, `getReplyStatus()`, `listTaskSummaries(task_ids)`,
`listDecisionSummaries(decision_ids)` (`comments.decision_summaries`),
`listThreads({subject?, project_id?}, {entry_limit?, thread_limit?,
threads_before?})`, `listEntries(thread_id, {before?, limit?})`,
`openThread(subject, {title?, recipients?, expect_project_id?})`, `append(thread_id, {kind, body,
author?, metadata?})` (`kind` typed `note | ask | system`; `metadata` is
`CommentMetadata` v1, sent only when given), `closeThread`,
`reopenThread`, `listRecipients(thread_id, {include_removed?})`,
`addRecipient(thread_id, recipient)`, `removeRecipient(thread_id,
recipient_id)`, `address(entry_id, [{recipient, label, agent_id?}])`
(`comments.entry_address`) and
`recordReceipt(entry_recipient_id, receipt)` (`comments.receipt_record`, only
the receipt's own given fields; `CommentReceiptInput`). Omitted options are not sent; list results always carry
arrays and a numeric cursor or `null`. Subject, thread, comment, recipient,
snapshot and receipt types are exported from `src/runtime/types/comments.ts`,
including `CommentDecisionSubject`, `CommentDecisionSummary`/`CommentDecisionSummariesResult`,
`CommentMetadata`/`CommentMention`, `CommentEntrySource`
(`local_user | relay | local_reply_door | local_script`), the reply fields
(`reply_to_entry_id`, `reply_capability_id`), the snapshot's `origin`,
`mention_ordinal`, `link_id` and frozen `label`, and the `reply` change.
Calls that require the comment store fail with a message starting `comment store unavailable`
while the store is unavailable; `isCommentStoreUnavailableError(error)`
recognises it. The renderer supplies neither reply credentials nor inbound sender identity.
`CommentEntryAdmitResult`/`CommentDeliveryRecipient` type its result.
`actionItems.delete(id, {delete_threads?})` sends the flag only when given,
and `projects.lookupRef` returns `thread`/`comment` for `TH` aliases.

### Decided-decision follow-up exception
A discussion closed with reason `decision decided` may reopen atomically when
its next local or authenticated/script agent reply is appended, provided its
decision still exists and is decided. This never reopens or changes the decision
or its answer. New discussions on decided decisions are permitted. Withdrawn
decisions, terminal tickets, and manually closed discussions keep their existing
restrictions. In the former store the answer transaction appends its system outcome to existing
open discussions before closing them. With shared discussions it records the
event and pending work together. The host drains committed answers immediately
and on recovery through `board.discussion_outcomes`. Each answer appends one
system entry per eligible discussion and closes those still due to close in
one revision-guarded Nexus batch. The first entry carries the answer event ID.
A repeated call recognizes that entry even after the discussion reopens.
Newer discussions and replies stay open. A pending write is acknowledged
only after success. Notification is a
separate durable direct message keyed by the answer, independent of a thread.

## Versioned file review

A PDF, image or HTML review binds each numbered mark to one ordinary discussion
with a `file_mark` v1 subject. It records the canonical path, immutable version
and content hash, one-based page, normalized rectangle and optional text key
and quote. Opening, replying, resolving, reopening, sending and recording
delivery evidence use the thread's stable identity.

A window asks for a review only while a place that shows it can be seen. All its
places share one read (`joinReview`). Notes come by the change events; a changed
file on the disk has none, so the places that show the file itself ask again
while they can be seen, and so does a design run for its manifest.

The `comments.review_open`, `review_content`, `review_note`, `review_edit`,
`review_keep`, `review_remove`, `review_send_entry`, `review_record_save`,
`review_suggestion_create`, `review_suggestion_set_status`, and
`review_restore_version` verbs are exposed under `runtime.comments.review`.
For the C47 mock-up hosts, `review_content` accepts `source_only: true` to
resolve an existing file and version to its `source_hash` with an empty
`data_url`. No HTML bytes cross the bridge. The default still returns content.
Lens keeps the review in the profile database, stores immutable source bytes
by hash (up to 50 MiB via streaming hash for `review_record_save`, 16 MiB for
base64 IPC `review_content` / inline `review_restore_version` with a bounded
chunked `blob_path` fallback for 16–50 MiB PDFs), and exports a sibling
`<filename>.review.json`. An export conflict is visible in the review.
Image and HTML reviews continue to use `FileReviewHost` with anchored text
edits (`review_edit`) and returned renditions (`--review-file`). For unified
PDF editing, `review_record_save` verifies the optional `expected_sha256` save
receipt against the file on disk, records unified version metadata (`kind`,
`summary`, `merged_count`, `updated_at`, coalescing rapid manual saves when
unreferenced by marks/suggestions), and atomically commits
`accepted_suggestion_ids` from `pending` to `accepted` in the same SQLite write
transaction so durable acceptance never outlives committed PDF bytes.
`review_restore_version` refuses legacy versions that still hold unbaked
`edits` overlays rather than silently returning raw base bytes.

The local `lens_thread.py reply` command accepts `--review-file`,
`--base-version` and optional `--for-entry` for an addressed mark, and for PDF
reviews also accepts `--suggestions` (inline JSON or `@file`) optionally paired
with `--base-version` and `--for-entry`. A matching pending send (unambiguous
or identified by `--for-entry`) and base version are validated using the same
delivery/version rules when provided, and every created suggestion is stamped
with `base_hash` from that exact resolved base version's `blob` (or the mark's
anchored version when omitted). Accepted returns/suggestions and replies commit
together. Speaker attribution uses the existing same-user local script
provenance. Thread history includes the version, pending-send entry,
`--base-version`/`--for-entry` suggestion flags for PDFs, and text-edit
information used for review.

's durable review batch (a numbered message per file and recipient, a
review PNG reference) is retired with 's simplification: every review note
is sent on its own through `comments.entry_address` and one Nexus send per
recipient, text only. Screenshots are to be rebuilt on that send.

## Synthetic file ownership and durable batch delivery
With shared discussions enabled, `getFileOwner` and `setFileOwner` resolve the
current canonical path and project to a file ID. The owner and the creation
or verification of that ID share one revision-guarded Nexus batch. A
confirmed Lens rename keeps the ID, owner and comments together. Python
performs the disk operation once. If Lens cannot confirm the move, it
reports `comments_stayed`. The new file at a vacated path inherits nothing.
Without a record a project page can supply its top-level `author` in the
first 16 KiB of its header, else a mock-up's folder its `.mockup-owner`. An explicit clear stores a tombstone. Shared
reads never consult old path records.

With shared discussions disabled, file ownership is synthetic comment-routing metadata stored exclusively in
Lens's own SQLite database (`file_owners`, keyed by normalized absolute file
path). Setting or clearing an owner never reads document contents, writes,
renames or changes permissions on any file (so C30 workspace document mutation
boundaries are untouched).
When no `file_owners` row exists for a path, `comments.file_owner_get` performs
a bounded read-only legacy fallback against an adjacent `.mockup-owner` file
(non-symlink, at most 4,096 bytes). Explicitly clearing an owner stores an
`owner_kind = 'none'` tombstone so legacy `.mockup-owner` values do not
resurrect on subsequent reads.

### Standalone file owners
The same owner record can name an exact provider roster endpoint (provider,
Gateway, stable agent ID and peer node or explicit local). This variant is
only writable for a file confirmed outside registered project roots. Scope
compares resolved folder and file locations (including symlink aliases),
without reading document contents or renaming the normalized owner key. It is
not a runtime link, a project assignment or a thread audience member.

On explicit Send, a standalone file's owner is addressed like any recipient
( simplified): the renderer checks the stored owner's exact endpoint
against the live roster at Send and, when it is live, passes its direct-agent
identity to `comments.entry_address`; no project, membership or runtime link
is created. The retired `entry_admit` `file_owner` path, its persisted
envelopes and dispatch keys are not used by new sends.

### Waiting file comments

`comments.file_unsent_list` enumerates every open `local_user` entry on a
file that has not yet been `accepted_by_bus`, including earlier unsent
entries on multi-entry threads (bounded to 200 items). The shared command
reads open threads and their entries in groups under one file ID, revision
and boot epoch. A later failure cannot undo an accepted delivery. The file reader's Send
sends each through the one send path. The durable batch verbs
`comments.batch_prepare` and `comments.batch_record_receipt` are retired.

## Thread commands

`comments.thread_resolve({ref})` returns `{thread, location?}` for the
subject-bound reference. History pages through `comments.entries_list`
using the returned thread ID. The CLI rejects a non-advancing cursor.

`comments.agent_reply` is the host IPC equivalent of the existing same-user
local script reply for task, decision and file discussions. Arguments are
`{ref, body, who, expected_profile_binding}`. The host checks its
canonical data-home binding before opening the store, validates the same
bounded plain text/actor as the script, resolves the discussion reference
under the existing writer lock and applies the same terminal-subject and
closed-thread rules. Append and event publication retain the existing
agent/`local_script` provenance. `who` is attribution only; it is never an
AdmissionAuthority, a provider identity or a capability. A reply sends nothing.

`projects.cli_context({}) -> {profile_binding}` exposes the existing canonical
realpath/euid binding read-only, without opening or initializing a store. The
CLI normally uses the private same-user socket. When using the legacy local
CDP connection it checks this witness against the requested home before
board access. Missing or mismatched witnesses fail the command. See the
[release command reference](../lens-cmd.md).

###  page ownership and anchors

A file subject can identify a `component` block by its source lines,
quote and revision just like a paragraph. The explicit file owner takes
precedence. An explicit clear suppresses fallback. Otherwise a project
page may contribute a header author as `page_author` before the existing
mock-up fallback. The header is a suggested destination only. It never
grants access. A Git writer label has no effect on comment routing.

## Project surface previews

The project index provides candidate file IDs and a descending TH cursor.
Resolve the current file owner and check its project and revision before
returning each preview. Omit hidden pins and detached identities. Keep
full entry bodies and delivery metadata out of preview responses.

With `surface_previews: true`, `comments.threads_list` requires a project ID and refuses a subject filter.
It pages only that project's file, captured range and visual mark threads in existing cursor order.
Each page item includes the thread, an empty entries list, the latest comment preview (at most 160 characters or null)
and `is_project_page`, derived from the project's internal workspace and tracked Markdown path rules.
No delivery records are fetched. Current ticket membership and decision groups continue through their own summary reads.

## Transport cutover

Electron keeps the existing `comments.*` operations, subject forms, ownership
and access checks. Its TypeScript adapter declares the discussion and review
tables and enforces their rules against a snapshot plus earlier operations
in the batch. Every write checks the subject revision. Rules spanning subjects
also check `expectedSeq`. A stale position requires fresh validation, up to
three attempts. Keep the file identity seen at selection through the first save.

The local operator reaches the Rust Lens plugin through the daemon socket
or Windows pipe. The plugin owns `lens-bridge/lens.db`. Only the host issues
`tables` on startup, `read`, `batch`, `receipt` and `changes`. A schema change
and a batch each commit atomically with a receipt and a durable position.
Writes that update or delete rows require a nonempty filter.
Use 512 KiB pieces for large transfers, up to 16 MiB per encoded JSON batch.
Incomplete uploads are invisible. A read joins pieces only from one position
and worker lifetime. Pictures and PDFs remain files.

Gateway account selection and agent messaging remain separate from local
storage. The paired browser uses the same HTTPS origin as the Lens
page and the current device session. A changed login, source or daemon run
invalidates the binding. Hosts expose only named comments operations.
Do not automatically replay a write after a timeout or a source change.
After an ambiguous append response the host may read the original mutation
receipt once. The ID, subject, next revision and all operation counts must
match. A later ticket change cannot invalidate a confirmed write. Reads
still recheck the owner before returning. A refused caller stops the watch.
A shared number conflict is distinct from a permission refusal.

### One-time discussion copy

Lens reads a single snapshot of the former store. Rehearse on a private
copy with its WAL. Keep the old data untouched. Copy only open discussions,
keeping their TH numbers, ordered entries, authors, timestamps, recipients
and historical receipts. Allocate top-level addresses in the original
order. Reserve every former number, including closed discussions and the
highest saved counter. Never transfer dispatch work or send notifications.

Read the result back and compare discussion and entry counts, identities,
order, every body and every author before switching. Report differences
without logging bodies. If an old location cannot be recovered, keep the
discussion on its whole element with its quote and “place not found”.
A missing location or version does not block the switch. The reader runs
only for the copy and never serves live requests.

The host passes the same attempt ID on restart and keeps the destination
private until the Board marker commits. Before resuming it checks every
existing row against the snapshot. The copy also preserves explicit file
owners and saved review versions even for files without open discussions.
On cancellation no further batch is issued. An in-flight batch can finish
and is checked on resume. A mismatch, changed destination or incomplete
readback leaves the marker untouched.

**Reviews in the copy.** `checkContents` reads the former contents once, before the
old store is locked, checks each against its hash and keeps it as
`review-files/versions/<sha256>`. The former folder stays. Under the lock it only reads
what is new or was not right. `reviewRowsForCopy` then turns the snapshot into rows
without a file, a clock or an ID of its own: the same snapshot, file IDs and contents
give the same rows. All files with saved versions come, also without a discussion.
Suggestions of closed discussions stay behind. A version whose content is missing or
damaged keeps its row with a size of 0 and its pins their place. A pin that cannot be rebuilt
goes to the whole file with its quote. A removed pin stays removed. Two former names
of one file become one review, the history that changed last at the end; versions and
pins get new numbers then, as after a gap. An old pin, send or suggestion that points to another
file than its discussion does not follow it there. Former agent returns name only a label, so
their proof stays behind. `leftBehind` lists each such case without any text or path, and
never stops the switch. A path with a review but without a file ID does.

Before the switch the host also has to connect two things, or people miss
what they have:

- The rename dialog counts the comments in the former store and says they stay
  with the old name.
- Finishing or reopening a ticket or decision, and deleting one, close or delete
  its discussions in the Board writer's own transaction. For the shared store that
  write keeps a note (`remember_closing`), and the host closes what was begun
  before it. A discussion that was closed so stays closed when its ticket reopens.

Require a guarded write and mutation receipt before acknowledging delivery.
A retry with the same intent recovers its original result. A different intent
cannot reuse its mutation ID. Store a reply once per provider and message,
including while every client is closed. See [parity checks](./threads-parity.md).

## Nothing fails without a word

- **Lost answers.** After an unanswered comment, a new discussion, a close or a reopen the
  receipt of that very write is read once. When it proves the write, it counts as done.
  Otherwise the panel says that it is not saved and keeps the text.
- **Text** that is typed in a discussion, and the message it answers, outlive the panel for as
  long as Lens runs. The words of a new pin go along to another place. A pin that is closed with
  words in it says that it was not saved and can be opened again.
- **Results** of a write whose place is no longer shown (a closed ticket, another file) come as a
  notice: a comment, a send, a close, an owner, a pin.
- **Receipts.** An agent's answer is only taken in for a send whose receipt is stored. One that
  could not be stored is tried again for an hour while Lens runs, and the comment says so.
- **Agents gone at Send.** Whoever the button named is listed as not reached.

## Discussion ownership

The current bytes take precedence over a saved baseline. When a fresh
selection advances that baseline, relocate the older discussions and record
the change in the same guarded write. A delayed paragraph selection that no longer matches its lines must relocate
or drift, including when the changed baseline was saved before the comment.

A first file range may create the Files ID and thread together. Only the
Files host supplies the physical target and expected ID, including explicit
absence. Recheck the target, project and identity before writing. The capture
keeps its relative path. A failed write creates neither row.

Ticket summaries group up to 200 stable IDs. Recheck the Board once after
reading Nexus. Exclude deleted tickets and follow moved tickets by ID.

Cards share a single change cursor per authenticated visit. The host omits
the subject on the Nexus watch and sends only an invalidation signal. No
subject IDs or event data reach the cards. Recheck each owner on reread.
A gap, restart or reconnect invalidates all cards. Stop on access refusal,
visit change or the last unsubscribe.

Decision summaries group up to 200 requested IDs or return the most recent
200 discussed decisions in one project. Check Board visibility and project
membership, keep one store snapshot across pages and select the newest
entry by insertion order. Rebind on a Board visit change.

Action Board declares `threads` in its Lens manifest's existing `uses` list.
The built-in Board extension and its companion manifest must both be present
and enabled. The host checks the same registration and runtime visit again
before dispatch. A changed registration requires fresh ownership evidence.
Only the core comments writer can mutate thread tables.

Projects supplies the file owner. A project document or the deepest matching
canonical project folder determines the project. A requested project can
scope an otherwise unowned file. An expected project only checks the result.
A range must match its existing project. Shared discussions use the Files ID
as their key. Recheck the resolved path and owner before writing. The first explicit
recipient may adopt an unscoped file only with a guarded null-project update
in the recipient transaction. Task threads cannot acquire ownership this way.

## Committed delivery

The main host records a route and each receipt under the same trace_id,
the immutable recipient snapshot ID. Logs omit message text, recipient
labels and provider details. A bus receipt proves sending only.

In the shared store, addressing an entry commits a frozen message and a unique
`dispatch_key` per recipient alongside the snapshots. A provider call waits
for this commit. A repeat Send for the same pending or unknown destination
returns the same message and key. A changed destination cannot claim them.

For ordinary file discussions, the host can supply `source.sentVersion`.
It reads at the dispatch revision using the current owner path. It may
prepend one matching `review_sends` insert before recipient snapshots in
that same transaction. An unknown version leaves the send unbound.
A hook failure aborts dispatch. A revision retry repeats the lookup.

Recording the answer requires the matching key. A definitive result releases
the claim in the receipt transaction. A later explicit Send gets a new key.
An unknown result keeps the claim. A conflicting subject revision permits up
to three storage attempts with the original evidence. No attempt repeats the
provider call. A lost answer, replaced source or changed claim stops recovery.

## Entry attachments

After opening a discussion, append an entry with optional `attachments`.
Each ordered reference has only an opaque `attachment_id` and display snapshots
`name`, `type` and `size` in bytes. Attachments can stand alone without text.
The attachment service owns file access, upload limits and status. A pending
upload may already be referenced. Never copy file paths, content or status
into the discussion.

Append writes the entry and its `comment_entry_attachments` rows in one
guarded transaction. History and unsent reads load the same revision and
boot epoch. Send includes ordered references in `payload.attachments` on
the frozen message for each recipient. A retry uses the original message.

## Entry addresses

Nexus stores one immutable, unique address per entry. The discussion keeps
its decimal reference. Each child adds a colon and three lowercase hexadecimal
digits from `001` through `fff`. For example, `TH-12:003:001` answers
`TH-12:003`. A ticket or decision prefix is checked against the owner and
omitted from storage. The shared parser in `src/threads/entryAddress.ts`
accepts up to 32 levels. Refuse overflow without wrapping or truncating.

Allocate the next child in a write guarded by the revision used to read
the last sibling. Each parent has independent numbering. The prefix for
descendants includes the trailing colon. Text order within a discussion
gives preorder. The existing flat number remains the pagination cursor.
The shared append command takes an optional canonical `parent_address`.
Reads return `address` on the entry and on its summary preview. A send
carries `payload.address`. A response names the same address and
must match a recipient of that entry. An older response with no address
is filed directly under the discussion.

Addresses are machine data for Lens, Nexus and CLI output. Display the
discussion reference alone in a chip, link, activity item or notice. A
quoted address opens the exact entry. Never fall back to the root when
the named entry is missing. A cold lookup by reference, thread ID, entry
ID or recipient snapshot ID must resolve the current owner and reread the
authorized thread before revealing a destination. A display prefix must
match that owner. An old ticket project is not evidence of current access.

### Shared command line

The authorized Board tool may open a ticket discussion without an earlier
delivery. Only its private parent frame supplies the authenticated agent
and label. The host checks the ticket and project and commits the counter,
discussion and first entry in one batch. A lost response is checked by
mutation receipt. This command is unavailable on the local reply socket.

Reading a ticket with the Board tool or `lens-cmd projects ticket show` takes
its discussions from the same place: `comments.threads_list` for one ticket,
answered by the parent. While they cannot be read, the ticket is still shown,
with an empty `threads` and the reason in `threadsError`. They are never taken
from the former store once the Board marks them as moved.

Both spellings of `lens-cmd thread` use the private Lens socket for shared
history and replies. The socket resolves mode on the Board, binds the
profile and supplies the verified local agent ID for a reply. Private
request and result frames go between the Python child and its parent only.
The host resolves the current visit and owner for each page. A changed
store, unknown entry or refused request ends the command without fallback.
The history header identifies the focused entry when addressed. The rest
of the history retains its flat chronological order.

The verified agent may reply in any open discussion, or to any message in
it, that it names exactly, also without an earlier send. A recipient
snapshot supplies the label, otherwise Nexus does. A local reply stores local script
provenance and never sends another message.

## First comments

For shared discussions the renderer calls `openWithEntry(subject, options,
{ body, requestId })`. The host supplies the author and checks the same
project, file and visit as a normal open. One guarded batch allocates the
reference and creates the file binding and anchor where needed, the thread
and entry 1. A refused batch leaves none of those changes behind.

Retry a proven revision race with fresh reads and the same request,
discussion and entry IDs. After a lost acknowledgement, consult the
caller's receipt. If a later attempt finds the mutation already committed,
return the stored discussion and first entry only after checking the
subject, project, author and text. The caller retains the request ID until
the save is confirmed. Delivery uses that saved entry as a separate step.

## Reply recovery

On Windows the host freezes `nexus dm <human-id> --stdin`, the one-line
JSON header with the discussion ID, entry ID and exact question address,
and a reply placeholder. Prefer the Nexus message tool with the same
destination and header. The PowerShell fallback uses a literal here-string
and UTF-8 without a BOM. Recovery accepts one initial BOM and removes
one final LF or CRLF from header-following text. JSON content is unchanged.
The host stamps the active human owner from the
local Nexus identity directory at append and checks it again at send.
Missing or ambiguous identity stops the operation. Both IDs, when supplied,
must agree with the addressed rows before accepting a reply.
The message includes the marked quote when available, up to five preceding
entries in chronological order (label and up to 600 Unicode characters),
and the host's history line when supplied. Other platforms keep lens-cmd.
Readable retained replies remain eligible after transport expiry.
An explicitly addressed late answer with confirmed delivery is recorded
without reopening a closed discussion, except for the existing decided
decision follow-up rule. Unplaced messages remain in the DM. Placement
events carry the message ID, discussion and reason, cleared on recovery.

Nexus retains addressed direct messages while all Lens clients are closed.
At the next authenticated visit, the host reads the original conversation,
starting at the history origin. That route records delivery to the human
session. A client must have permission to read that conversation. Replay
uses the sender's stable agent ID, Gateway and provider from transport.
Display names and identifiers in message text cannot establish authorship.

When the subject, current link or direct endpoint, frozen recipient and
accepted provider receipt agree, the reply answers that send. Without such
a send any agent may still answer an open discussion, or an exact message
in it, provided Nexus names it as the sender and the message was sent after
the discussion began. Late answers, a named message ID, returned files and
suggestions always need the matching send.

One WebSocket on `evt.message.accepted` tells the host of new messages from
every agent. Only a direct message with a discussion header causes a read of
that conversation. Each time the connection opens the host reads once the
conversations of everybody who was sent a comment, and of whoever wrote to
the person since the first discussion (`GET /dms/recency`).

Late receipts can make a previously unmatched message eligible on a later
pass. The provider and message ID identify one immutable entry. The shared
store change committed with the entry is its notification obligation. A
duplicate, including a replay after a lost acknowledgement, emits no change.

For a reply to a known direct message the sending client copies the original DM's
message ID into `payload.replyToMessageId`. Require an accepted receipt for
that exact ID on the matching recipient, provider, source and discussion.
The sender must be the recipient's stable agent ID. The parent DM may have
aged out. Never use `fromSelf` to identify either party. An unknown sender or
unmatched receipt logs a diagnostic once per pass without message data.
The reference selects a receipt and never establishes sender identity.
A paired device can sort its reply ahead of that outbound row, even across
pages. A malformed or unmatched reference never falls back to another send.
An address without a message ID must name an existing entry. If both IDs are present, both must match.
For messages without either reference the accepted outbound row must precede
the reply in history. A remote timestamp alone cannot prove causality. A retained reply at or before the recorded
closure is filed without reopening the discussion. Only a later follow-up
on a decided decision reopens it. Recovery preserves the full reply body.
A malformed message is skipped. A failed discussion is reported after
unrelated messages have been processed, provided the visit is still valid.

## Shared review discussions

Only Reviews creates a pin. Threads reads its stored file ID, mark number,
location on the page and version against the Files owner and version fingerprint.
Removing a pin hides it from the list and blocks new writes except for receipts
from earlier sends. Authorized history remains readable by thread ID.
Reopening resets the pin in the same batch. It keeps the latest version,
clears the addressed version and entry, and treats previously addressed
entries as history. A newer unsent note remains available to send.

## Shared Threads file identity

After a successful project relink, the host calls `relinkProjectRecipient`
with the same visit's store and both full recipient identities. Only the
target ID may change. Matching explicit file owners and active memberships
on open discussions move together per subject under its own revision.
The former membership is tombstoned and an already active replacement is
reused. Closed discussions and recorded deliveries keep their history.
The host must report failures and retry unfinished work in project order,
including after restart. Repeating a completed relink writes nothing.

For the Nexus TypeScript store, Files assigns a random opaque file ID in
the first discussion batch or when an explicit review records its first version.
The Lens fixture `storage/sqlite/threads.sql` mirrors the Nexus Threads DDL.
The sort key `insertion_order` is provided by the Nexus reader.
Browsing and lookup never allocate. Desktop
and paired phone use the same project-scoped Files registry. A path is a
current location reference only. File subjects, filters, anchors, baselines,
changes and owner records use the ID. A read projects the current location.
The trusted Files host confirms a move after the filesystem operation using
the prior ID and location. A same-project move keeps the ID and releases
the prior location. A cross-project move detaches the old ID and transfers
no discussion. Conflicting changes fail atomically. No scanning, migration
or change to legacy Python discussions.

Before an ID exists, a mounted reader can watch its one location with
`watchFirst`. Once assigned, readers subscribe to the file ID. The original
project may authorize detached history using `detached: true` with no path.
That history is read-only. The destination receives no rights to it.

When a folder gains its first project, lookup can return an existing
unscoped reference. It keeps its original scope until a verified open or
first recipient assignment adopts the ID and all its unscoped discussions
together. A confirmed move onto an occupied location detaches the previous
occupant in the same guarded batch. Earlier history remains with its ID.
The Files host resolves links before lookup and binding. When a file is
missing, follow dangling links at the Files host, resolve the nearest
existing parent of the target and keep the missing suffix
for discussion lookup. Permission errors and link loops still fail. A link and its target
in the same project share one ID. Moving the link does not move its target.
Only confirmed host moves carry identity.

A confirmed move from no project into the first project adopts in place and relocates in one transaction, including when a folder was linked before the rename.

## Shared file reviews

Off until tickets, files and reviews switch together. `src/reviews` holds the
named commands, `storage/sqlite/reviews.sql` the proposed tables. They cover
open, peek, read, content, note, edit, keep, remove, the comment to send, saves,
suggestions, restores and agent returns. Design runs are not there yet and refuse.

- **Owner.** A review belongs to a file ID and uses the subject `file:<id>`, so
  a review, its pins and their discussions share one revision and one change
  feed. A path opens a review once; every other command names the file ID.
  Opening a review assigns the ID when the file has none, in the write that
  stores the first version: its bytes must be kept before they are edited.
  `peek` is for lists and previews and assigns nothing.
- **Links.** The Files host resolves a path before anything is looked up. A file
  and a link to it are one review, under the file's own path. Moving the link
  moves nothing.
- **Saves.** `recordSave` notes the person's saved file with the suggestions
  accepted into it, in one write. Quick manual saves of one author join within
  the asked time while no pin (also a removed one), send or suggestion points at
  the version before.
- **Suggestions** take details of up to 512 KiB, the size of the page excerpts that
  the former store kept of a returned PDF. A larger one is refused in words, never cut.
- **Restore** returns checked bytes only. The guarded save of Files writes them.
- **Copy.** After a stored write `<file>.review.json` is written beside the file, in
  the form of the former store. It replaces only what this computer wrote there;
  its hashes are remembered in the Lens data home by file ID. A failed copy is
  told in `sidecar_error` and loses nothing. A copy of the same form that this store
  never wrote is from before: `former_copy` names it by hash, notes go on, and only
  `replaceCopy`, asked by the person for exactly that copy, puts today's in its place. After a change in a pin's
  discussion the host calls `exportCopy`.
- **Bytes.** Rows never hold bytes, also not of small text files: one rule
  gives one hash check, one restore and one cleaning for every type. A version
  row names its content by SHA-256, size, type, `storage_kind` and `blob_ref`.
  `local_cas` is a read-only file with the hash as its name in the review folder
  of the Lens data home, apart from the folder of the former store.
- **Order.** The file is written, flushed and renamed before the batch that
  names it. A refused batch leaves at most an unused file.
- **Reading.** Size and hash are checked every time. A missing or damaged copy
  is said in words; the notes stay. Other bytes are never shown in its place.
- **Writing.** Every change reads one state, writes one batch at that revision
  and is tried again only when the store proves that nothing was stored. After a
  lost answer the receipt is read once. The write is never repeated blindly.
- **The same file.** A command is bound to the file ID it was given, in the write
  itself. A file that lost its place, or went to another project, is refused and
  has to be opened again. Nothing is ever repeated onto the file that has the path
  by now. Only a file without a project is taken into one. The state of the review
  is read before the bytes, and the disk is asked again right before the write.
- **Unclear answers.** Only errors that prove a refusal count as one. After every
  other one the receipt decides. When even that stays open the person is told so,
  and the same words again find the first try by its IDs.
- **Large lists.** Suggestions are listed without `payload_json`; their details never
  change and are read once, eight at a time.
- **Agent returns.** `agentReturn` stores an agent's words with either a changed file
  or suggestions, all or nothing. The host proves the sender; a typed name is never
  enough. The newest request must have reached everybody it went to, this agent
  among them by `replyTarget`, and `for_entry` is needed when it has several open.
  The base must be the version that was sent. A changed file must still find that
  version as the newest one. Bytes are checked by size and SHA-256 and are of the same
  type, up to 16 MiB. When such an agent's file cannot be taken its words still stay, and a
  comment of Lens below them says why in one sentence. If the reason is that the file had
  changed, `resend_entry` lets the person send the note again with today's version.
  Suggestions with a mistake in them are given back whole. The person's file is never written. A returned PDF also waits
  as a `pdf_patch` suggestion. No process of the host opens it, and no page excerpts are kept.
  `review_answers` keeps what became of each message: the same message whole again (file,
  note, sender, words, claims, and the hash and size of its bytes) gets the same result and
  writes nothing. Anything else under its ID is refused without a word about the first. A path from an agent is only read by the host's
  `readReturnedFile`, after the sender is proven.
- **Suggestions in ordinary discussions** follow the same rules, on a PDF only. The version
  is stored in `review_sends` by the very write that addresses the comment (`sentVersion` in
  `src/reviews/sends.ts`), once for everybody it goes to, and never changes. No time is
  compared. When no version is known, or the file is no longer the newest known one, none is
  stored: the comment goes out, and suggestions for it are refused until it is sent again. A
  quick save never joins a version that something was sent with.
- **Addresses.** A pin's first message is `TH-n:001`. A repeated question and Lens's own sentence
  take the next place in the discussion. An answer that names its message by `parentAddress`
  (`pendingFor` gives it as `address`) stands below it, and the name counts as `forEntry`. The
  review lists messages by address; the newest one is always the one with the highest number.
- **Text edits** are stored as what a version changed. `edits_from` names the
  first version whose edits still count.
- **A pin** keeps its number, place and version. `former_mark_numbers` of the file keeps the
  numbers that a former store gave out, so that none is used again. Removing hides it. A send is
  bound to one version and content for good.

### Connected in the shared mode

The desktop's main process runs the review commands on the connection of the discussions. A window
asks for them by name (`review.*`, `src/reviews/operations.ts`), and `sharedReviews` there keeps
which file each path means. What a review shows tells the host whose discussion each pin is, so
that a reply, a send, a close and an agent's answer find it. The mock-up host reads
`review-files/versions/<sha256>`; a screen that only knows a path gets the file that is there now,
and its hash is checked in any case. A comment on a file names its version at Send. Design runs
stay in their folders. A phone reads the former versions, without notes.

### Still to connect

Each point names its owner: **reviews** (`src/reviews` and its adapter), **discussions**
(`src/threads`, the agent commands and the host that receives replies) or **screens**.

Discussions:

4. After an agent's reply, a close, a reopen or an appended comment on a pin the host calls
   `exportCopy`, or `<file>.review.json` falls behind until the review is opened.
5. An agent's history shows `pendingFor` and offers the checked file of the version that was sent.
6. An answer with a file or suggestions names the entry, the base version, the size and the
   SHA-256, and carries the provider and ID of its message. The host proves the sender (source,
   provider, integration, kind and agent ID), only then reads the file with `readReturnedFile`,
   and calls `agentReturn` instead of storing the reply itself. The agent is told `notTaken`.
8. A comment by the author `lens` is shown as a system comment and never answered by an agent.

Screens:

9. `peek` instead of `open` where nobody asked to review: the approvals of a mock-up folder
   (`folderPageState`, `folderApprovals`), the notes of a design run (`useRunNotes`) and any preview.
10. The waiting notes of a design run offer "Send again" for a mark with `resend`, through
   `sendReviewNoteAgain`. The review of a file and of a mock-up already do.
11. Every other screen that opens a stored version of a mock-up (`DesignRunView`, `boardPreviews`,
    `designRunNotes`) gives `fileId` and `projectId` with it, as the review of a mock-up does.
12. A phone without the desktop: rows can be read, bytes cannot. It needs a design first.

Proposed, not built: when the person opens a returned PDF, the viewer could compare its pages with
the version before in a pdf.js worker of its own, ended after 10 seconds, for files up to 16 MiB,
200 pages read and 20 changed pages shown with 4,000 characters each. Nothing would be stored, and
at a limit it would say that no comparison is available.

Already connected in the screens of files, PDFs and mock-ups: `reopen` when the person opens a
path, and `file_id` given back with a write.

## How changes arrive

- Electron shares a cancellable wait across readers. The plugin never waits for a change.
  The host wakes its windows on local commits. The daemon subscription adapter accepts
  a position or an uncertain connection on resume. Until the hook stream is connected,
  notifications cover local writes only. No timer checks for changes.
- Read `changes` at startup and for catch-up. A gap, lost feed or changed boot invalidates
  cached answers. A contiguous event wakes readers of its subject.
- A burst of changes tells the screens once: after 200 ms of quiet, or after one second.
- A list reads its discussions together. Their number does not multiply the reads.
- A discussion without any comment is an opening that was never finished. No list shows it.


## Bridge verification

Run the unchanged discussion and review suites against a worker in temporary homes
with `LENS_PLUGIN_BIN=/path/to/nexus-lens node node_modules/vitest/vitest.mjs run --config vitest.plugin.config.ts`.

### Local visit lifetime

A new daemon boot ends a visit even if the operator token and Gateway
address stayed the same. Discard responses from the old visit, keep the
draft, and open a fresh visit. Never replay an uncertain write automatically.
If Nexus cannot offer the Lens plugin, tell the person how to enable it.
Wait for an endpoint or plugin registry change, or another use, before
checking again. Until the daemon streams saved positions, two separate
Lens processes do not receive each other's live changes.

### Manual comment retry

The shared composer keeps its text, parent and request ID when saving a first
comment or reply fails. Show the failure and let the person retry. A manual
retry with the same words in the same place uses the same ID. A different
body, thread or parent starts a new request. Once saved, another deliberate
send gets its own ID even if the words are the same. An append retry can
recover a committed entry only after checking its receipt, thread, author,
parent, kind, words, metadata and attachments. The phone has no durable
comment queue. Its unsaved text does not survive a full page reload.
