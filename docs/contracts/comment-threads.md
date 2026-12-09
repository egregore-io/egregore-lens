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
    new lines on canonical line keys (normalizing ordered-list ordinals for
    `list_item` unless the ordinal is explicitly quoted): live anchors carry
    their current proved span across `equal` mappings (refusing arbitrary
    diff ties when an edit introduces an indistinguishable unclaimed twin),
    then local replacement hunks and unique unclaimed moves, and classify
    `placed` vs `edited` afterward against the original anchor or proved quote
    (leaving already-`drifted` anchors detached unless the exact original
    revision returns or, with prior baseline bytes, a unique in-place
    restoration occurs under the same heading). Text matching is used only as
    a fallback for live anchors when no prior baseline exists. It records ONE `file_change_log` entry (`FC-<n>`: the file's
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
    `anchor`, `quote?` and `drifted: true` when drifted. `lens_thread.py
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
"User"}`. The script records agent replies directly in the store. `note`/`ask` need an open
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

At send admission (`comments.entry_admit`) a comment's
recipients are frozen into one snapshot (`comment_entry_recipients`) built
from its defaults (`{thread_recipient_id, label, agent_id?, session_id?}`,
`origin = 'thread'`) plus its mentions (`origin = 'mention'`, with the
mention's ordinal and evidence). Mentions are for that comment only and never
become thread recipients. Admission takes a host-constructed
`AdmissionAuthority` (below) and is checked inside its transaction:

- The entry is a local `note` or `ask`, and the authority checks pass.
- The normalised request (entry and thread ids; the authority's kind, uid,
  store identity, profile binding and ref; every default with its recipient
  row identity, label and evidence; every mention from the frozen metadata
  with its evidence; sorted by identity) is digested into
  `comment_entry_admissions.request_digest`. An identical repeat returns the
  frozen result with no side effects (nothing renewed, resurrected or minted,
  no event); anything else is refused with code `frozen`.
- Snapshot rows without an admission row (admitted before v2) are
  `historical`: never labelled and never given a capability.
- New admissions only: the thread is open; each default is an active recipient
  of this thread and has a label; the thread has a captured project, each
  default's identity names that project, and every default and mention
  matches exactly one `project_runtime_links` row by its exact
  `(project_id, kind, source, target_id)`, read in the same transaction (no
  normalisation, no inferred current project; a legacy link without a source
  never matches). The matched link's row id is recorded on the snapshot row
  (membership only). A missing, foreign or unresolved recipient refuses the whole
  admission before anything is written, and thread recipients are
  never changed. Recipients merge by identity, a default also mentioned
  keeping `origin = 'thread'` and the default's label; 1 to 32 recipients.
  Every new row (`admission_version = 2`) carries a frozen label. The
  resolved link ids are not part of the request digest, so a replay is
  decided before any link is checked: after a link is removed and added back,
  a replay returns the original snapshot. A new admission resolves the new
  link. Older snapshots retain their stored identity and evidence.

The snapshot is never rewritten (trigger). Later recipient changes never touch
earlier snapshots and never cause earlier comments to be sent. Admission
emits `admitted` once. Each snapshot row has its own append-only
receipts (`record_comment_receipt`, wire `comments.receipt_record`):
`not_sent`, `accepted_by_bus` (needs the bus's `provider_id`
and `message_id`), `failed`, `unknown`; no `delivered` state. A provider
message id belongs to one snapshot row. Idempotency compares the complete
evidence `(state, provider_id, message_id, detail)` with that recipient's
latest receipt inside the transaction (`null` equals only `null`): an
identical repeat returns the stored row and emits no event. Any other
evidence, including a changed detail or an older state seen again, is
appended as a new immutable receipt and becomes the latest (the highest
per-recipient `number`). There are no replay fields or logic. A receipt is
the evidence the renderer recorded from its provider's answer (C40); the
backend does not verify it with the bus.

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

Production code constructs each in exactly one place: `comments.entry_admit`
builds the `host_local_user` authority itself (`delivery.host_admission_authority`,
never from caller fields), and the reply door builds the `ReplyPeer`
(`reply_ingress`). Tests also use a fixture factory.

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

## Send side (`comments.entry_admit`, `comments.receipt_record`)

`comments.entry_admit {entry_id, recipients: [{thread_recipient_id, label}]}`
(`lens/domains/comments/delivery.py`; 1 to 32 recipients, `extra="forbid"`,
so no authority, evidence or mention field can be supplied) is the backend
acting on the OS user's explicit Send in this Lens. Reachability: the
`comments` wire namespace is core's; a plugin frontend cannot address it
(C34 auto-namespaces every plugin backend call), so only core renderer code
calls it on an explicit Send (C40). The backend builds the
`host_local_user` authority and freezes the recipients in the store. It returns
`entry_id`, `entry_ref`, `replayed` and, for each recipient, `snapshot_id`,
`recipient`, `label`, the latest `delivery_state` and the exact `message`.

A task comment travels as one compact JSON object in an ordinary Nexus DM.

```json
{"type":"message-thread","source":"action-board","payload":{"id":"T-63/TH-1","type":"task","seq":0,"content":"Can you check the query string?","reply":"python3 -I /opt/lens/lens_thread.py --home /data/lens reply T-63/TH-1 \"<your reply>\"","history":"python3 -I /opt/lens/lens_thread.py --home /data/lens history T-63/TH-1"}}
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
The encoder resolves the installed script and active data home to absolute paths
at send time and shell-quotes each command argument. The renderer passes this message to the target's ordinary message provider.
Admission and sending work independently of the legacy reply listener and
credentials.

`comments.receipt_record {entry_recipient_id, state, provider_id?,
message_id?, detail?}` records the provider's returned evidence. Accepted
receipts retain the Nexus message ID and recorded timestamp.

## Discussion lifecycle (Owner 2026-11-25)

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

The agent runs the command in `payload.reply` with its reply as one argument,
or supplies UTF-8 text on stdin. `--who NAME` supplies the stored speaker
and defaults to `NEXUS_NAME`. A name is required. Both commands work with
Lens running or closed.

`lens_thread.py` opens the existing SQLite store under the specified data
home. It accepts `T-<n>/TH-<m>` (a task's discussion), `D-<n>/TH-<m>` (a
decision's) and `TH-<m>` (a file comment); each resolves only to a thread
about that kind of subject whose task or decision still exists, so a task
ref never reaches a decision thread or the reverse. History's first line
carries `type: "decision"` for a decision thread, and each entry line the
decision envelope above without its command fields.
Reply takes the same immediate write transaction as Lens, with a busy
timeout. It resolves both readable refs, requires an open thread and appends
one timestamped agent reply at the next ordinal. Success prints one
confirmation after commit. An unknown ID gives one diagnostic and a nonzero
exit. Each successful invocation posts a distinct comment.

The frozen v2 schema stores the reply in its existing agent row shape with
provider ID `lens.thread-script` and the entry's UUID as its local message ID.
The domain projects this as `source: "local_script"`, with the named agent
and `relay: null`, for both full entries and card summaries. Posting a reply
requires only local access to the store and creates no delivery receipt or
credential. The script sends no bus message.

`payload.history` reads the same thread in ascending order, one JSON object
per entry, with its zero-based sequence, body and top-level `speaker`.
Timestamps stay in storage. History omits the outgoing command fields.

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
| `comments.threads_list` | `{subject? (key fields), project_id?, entry_limit? (1-100), thread_limit? (1-50), threads_before?}`, at least one filter | `{threads: [{thread, entries, entries_before}], threads_before, last_sent, subject_closed}`, newest first; `last_sent`: the agent of the newest accepted comment send, any thread (`{recipient, label, sent_at}` or null), a suggestion only; `subject_closed`: by a terminal task or decision subject, why no thread may start (see Discussion lifecycle), else null |
| `comments.entries_list` | `{thread_id, before?, limit? (1-200)}` | `{thread_id, entries, before}` |
| `comments.thread_open` | `{subject, title?, recipients?, expect_project_id?}` | `CommentThread` |
| `comments.entry_append` | `{thread_id, kind, body, author?, metadata?}` | `CommentEntry` |
| `comments.thread_close` / `comments.thread_reopen` | `{thread_id}` | `CommentThread` (idempotent) |
| `comments.recipients_list` | `{thread_id, include_removed?}` | `{thread_id, recipients, repliers}`; `repliers`: who replied on the thread, one per way of arriving (`relay`, `local_reply_door`, `local_script`: a relay row under the script provider whose message id is its own entry id) and stored author id, `{source, author_id, author_label, last_reply_at}`, newest first, at most 32 over the newest 500 agent replies. A SUGGESTION source only (Bravo 2026-11-24): no identity is bound, and a reply never makes its author a recipient. A read: nobody is registered by it |
| `comments.recipient_add` | `{thread_id, recipient}` | `CommentThreadRecipient` |
| `comments.recipient_remove` | `{thread_id, recipient_id}` | the tombstoned recipient |
| `comments.entry_admit` | `{entry_id, recipients: [{thread_recipient_id, label}]}` (1-32) | `{entry_id, entry_ref, replayed, recipients: [{snapshot_id, recipient, label, delivery_state, message}]}` |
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

No wire verb edits or deletes a comment, writes a relayed comment, or
records an agent reply. The agent reply script writes to the local store.
Legacy socket replies have their original provenance.

Deleting a task that is the subject of threads is refused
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
recipient_id)`, `admit(entry_id, [{thread_recipient_id, label}])`
(`comments.entry_admit`, only those two fields per recipient) and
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

### Decided-decision follow-up exception (T-392, Owner 2026-11-27)

A discussion closed with reason `decision decided` may reopen atomically when
its next local or authenticated/script agent reply is appended, provided its
decision still exists and is decided. This never reopens or changes the decision
or its answer. New discussions on decided decisions are permitted. Withdrawn
decisions, terminal tickets, and manually closed discussions keep their existing
restrictions. Recording an answer appends its system outcome to existing open
discussions in the answer transaction before closing them. Notification is a
separate durable direct message keyed by the answer, independent of a thread.

## Versioned file review

A PDF, image or HTML review binds each numbered mark to one ordinary discussion
with a `file_mark` v1 subject. It records the canonical path, immutable version
and content hash, one-based page, normalized rectangle and optional text key
and quote. Opening, replying, resolving, reopening, sending and recording
delivery evidence use the thread's stable identity.

The `comments.review_open`, `review_content`, `review_note`, `review_edit`,
`review_keep`, `review_remove`, `review_send_entry`, `review_record_save`,
`review_suggestion_create`, `review_suggestion_set_status`, and
`review_restore_version` verbs are exposed under `runtime.comments.review`.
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

T-1035 uses the existing durable batch and receipt operations for marked PDF
and rendered HTML. When `comments.batch_prepare.review_snapshot` is present, the host
builds a numbered message from the admitted `file_mark` entries and their
history commands for one file and recipient. The review batch has its own
deterministic key, including for a singleton, and cannot replace an individual
or text batch claim. The image, when present, is one private content-addressed
PNG under `review-snapshots` in Lens data, at most 1,600 pixels on the long
edge and 2 MiB. Its reference is only sent to same-machine recipients. A
nonlocal send explicitly says no image was delivered. Retry replays the
stored exact message and key. Receipt recording remains atomic across the
member entries.

## Synthetic file ownership and durable batch delivery (T-660)

File ownership is synthetic comment-routing metadata stored exclusively in
Lens's own SQLite database (`file_owners`, keyed by normalized absolute file
path). Setting or clearing an owner never reads document contents, writes,
renames or changes permissions on any file (so C30 workspace document mutation
boundaries are untouched).
When no `file_owners` row exists for a path, `comments.file_owner_get` performs
a bounded read-only legacy fallback against an adjacent `.mockup-owner` file
(non-symlink, at most 4,096 bytes). Explicitly clearing an owner stores an
`owner_kind = 'none'` tombstone so legacy `.mockup-owner` values do not
resurrect on subsequent reads.

### Standalone file owners (T-1034)

The same owner record can name an exact provider roster endpoint (provider,
Gateway, stable agent ID and peer node or explicit local). This variant is
only writable for a file confirmed outside registered project roots. Scope
compares resolved folder and file locations (including symlink aliases),
without reading document contents or renaming the normalized owner key. It is
not a runtime link, a project assignment or a thread audience member.

On explicit Send, `comments.entry_admit` can take `file_owner` instead of
project recipients and preconditions. In the admission transaction Lens requires
an open, projectless file or file-mark thread at a path still outside every
project. New admissions verify the current stored owner at that exact path.
Before returning a new standalone admission, Lens stores the exact encoded
envelope in the same transaction as its recipient snapshot. Replays require
the same frozen endpoint and return those saved bytes with the original
dispatch key, even if the file anchor moved or its owner changed. A standalone
replay with no known original bytes is refused without minting a new key.
A singleton file-owner batch using that key must carry the same saved bytes.
The endpoint's receipt stays bound to that provider and snapshot. No project, membership
or runtime link is created. A thread already owned by a project still uses its
existing project recipient rules.

Batch delivery of unsent open file comments uses three additive verbs:

- `comments.file_unsent_list`: enumerates every open `local_user` entry on a
  file that has not yet been `accepted_by_bus`, including earlier unsent entries
  on multi-entry threads (bounded to 200 items).
- `comments.batch_prepare`: ratifies one immutable durable batch attempt
  (`comment_delivery_batches` + `comment_delivery_batch_members`) over already
  admitted snapshots of one exact recipient. It enforces the C35/Nexus 20,000-
  character body limit and deterministic bounded idempotency key
  (`lens-comment:<snapshot>` for a valid singleton, else
  `lens-comment-batch:<sha256hex>`, matching `^[A-Za-z0-9._:-]{1,128}$`). If
  any member already belongs to a `pending`, `unknown`, or `accepted_by_bus`
  batch, that existing immutable batch is returned (`replayed: true`) so
  retries replay the exact original batch key/body and accepted members can
  never be resent under a singleton key.
- `comments.batch_record_receipt`: atomically updates the durable batch record
  and appends immutable `comment_entry_receipts` rows for every member snapshot
  in one transaction. Provider `(provider_id, message_id)` exclusivity is
  enforced against every snapshot and batch outside this batch's immutable
  member set, preserving C39's single-recipient uniqueness invariant while
  allowing one accepted batch DM to be linked to all of its members. Deleting a
  subject's threads removes associated batch member rows in the same
  transaction.

## Projects CLI prototype (T-1171)

`comments.agent_reply` is the host IPC equivalent of the existing same-user
local script reply for task discussions. Strict arguments are
`{ref: "T-n/TH-m", body, who, expected_profile_binding}`. The host checks its
canonical data-home binding before opening the store, validates the same
bounded plain text/actor as the script, resolves the combined task/thread alias
under the existing writer lock and applies the same terminal-subject and
closed-thread rules. Append and event publication retain the existing
agent/`local_script` provenance. `who` is attribution only; it is never an
AdmissionAuthority, a provider identity or a capability. A reply sends nothing.

`projects.cli_context({}) -> {profile_binding}` exposes the existing canonical
realpath/euid binding read-only, without opening or initializing a store. The
CLI compares it with its requested home on its retained local CDP connection
before board operations; an absent or mismatching witness refuses. This adds
no offline database writer. Command grammar and prototype limits are in
[the CLI prototype](../lens-cli-prototype.md).
