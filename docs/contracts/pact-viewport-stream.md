# PACT Viewport Stream Contract

Status: ENFORCED
Tracker row: C28
Hub: [00-index.md](./00-index.md)

## Decision

PACT owns transcript truth and cursor semantics. Lens owns only a bounded,
disposable viewport projection keyed by the runtime lane
`(session_id, agent_id, mode)`. Re-entering a lane paints its cached window
immediately, then asks PACT only for rows after the settled tail cursor.
Approaching the top asks PACT only for rows before the settled head cursor.
Here, **head** means the latest complete context tree, including all mutations
reachable from it; it does not mean the latest message. Every transcript row
reachable from that head remains available through bounded back-pagination.

Core PACT viewport caches live in memory. The Nexus agent lane also keeps a
bounded SQLite copy in the plugin’s storage directory. Deleting this copy
causes a bounded cold read. Session metadata and model context remain under
their existing owners.

## Invariants

While the reader is detached, Jump to latest floats over the transcript, centered
above this pane’s composer. Count distinct new messages since detaching,
excluding prepended history and edits. Following the tail clears the count. Switching away preserves the count
and reading anchor for up to 64 detached chats in this renderer. Only the button intercepts input. It never covers the composer,
reserves a row, changes transcript padding or shifts the layout.

### Restoring a Nexus agent lane

A kept window belongs to the proved local operator and project on one Gateway,
one durable agent and one exact runtime session. After establishing that scope,
Lens can draw prior conversation rows while Gateway history and live observation
are pending. The cache reply identifies the verified viewer. If the first
status names a different viewer, Lens retires that preview immediately, even
when the new roster is still pending. Cold panes share one provisional viewer.
A confirmed viewer gets a fresh scoped lookup if a pending reply belonged
to a previous viewer. Explicit credentials and unproved
viewers use the uncached path.
Queue state, current activity, command authority and live connection status
always come from the current runtime. A fresh process first asks the Gateway
to confirm the local viewer. A cold lane projects supported hook documents as
user, assistant and tool rows. Shared input or tool identities identify overlap
with live rows. Ambiguous records remain inspectable. Where rows may be missing
between two shown ones, the next part is read once that place is on the screen,
one read for all views of the chat, without a word. Only a failed read says so,
and is repeated only when a person asks. When the observer replays an earlier row, shared occurrence IDs
place it relative to rows already displayed. Older partial updates cannot
replace a later version of the same occurrence in the viewport or on disk. A
later overlapping window can correct the relative position of formerly
disjoint runs using only their occurrence IDs.

Gateway recording cursors pin a snapshot. To discover appends Lens reads the
latest single record, compares its identity with the saved tail and, if needed,
reads backward within that fresh snapshot to cover the suffix. A checked
chunk manifest can account for its own preceding fragment ordinals within
the same revision. Those fragments do not require rereading older revisions. A missing
overlap or replacement recording uses a bounded window. Older history remains
available through its own backward cursor. The inbox uses the same transcript
rows and keeps Gateway creation times locally. When one new message arrives,
its ID suffices to look up its timestamp.

### Brief Gateway outages

When a running Lens loses transport to its previously confirmed Gateway, its
channel list and agent lanes retain the last confirmed viewer's readable rows.
An offline mark describes their state. Connection-dependent controls stay
unavailable until the failed queue or history read recovers. Lens retries in
the background, including when Gateway discovery is temporarily unavailable.
Unsent text and attached images return to the same viewer and conversation.
A delayed send refusal preserves any newer edit. Recovery binds thread and
member reads to the confirmed Gateway, operator and project, then checks the
viewer again before enabling writes. On recovery the same viewer
resumes from the saved channel or lane cursor and stable message identities
collapse any overlap. A different Gateway, viewer, or project retires the kept
display before the replacement roster arrives. A cold start still requires a
viewer check before opening private history.

### Plain agent-hook evidence reader (2026-10-10)

One `nexus.recording.hook.v1` manifest becomes one neutral `nexus-hook:v1:` row.
The payload preserves version 1, exact Gateway/agent/session binding, callback
generation and the full `nexus.agent-hook/v1` event (invocation, exact runtime
binding and source document). Inline `payload.event` and checked `entry.hook`
expansion have identical meaning. Chunked manifests keep their original
encoding, byte length, digest and ordered chunk identifiers; Gateway, not Lens,
verifies/reassembles native `nexus.recording.hook.chunk.v1` fragments. Fragments
cannot become separate viewport messages. Portable JSON, a 64-level event bound,
native page order, opaque cursors and exact immutable evidence identity remain
required. No equality-by-content merges distinct source observations.

This hook observes output before Core's volatile append. Its saved observation
is not proof of a Core write, successful tool, input acceptance or completed
turn. Lens must not synthesize `ProcessingHandoff`, Core stored receipts,
prepared digests, source cursors or live control effects. The renderer identifies
an Agent hook record and retains the full native entry and expanded event in
inspectable JSON, with empty strings, nulls and structured metadata intact.

`mode: hook` health has exactly version, mode, binding, state and error, with no
destination. Configured/waiting/active with null error are service states, not
native commit proof or subscriber pauses. Stopped remains visible; retryable,
terminal and unavailable require the bounded public error code defined in C32.
Health failure does not suppress verified history, live input or controls.
Historical source/processing schemas stay readable but are not rewritten or
adopted by the new hook write path. No Lens-local writer, native reader fallback,
replay queue or completeness/restart guarantee follows from these reader tests.

### Direct processing evidence reader (2026-10-10)

Direct service health must not reuse a boot-bound subscriber's gap status.
Validated configured/waiting/active states are idle/working hook states, not
proof of a PACT commit and not a reason to show “Recording paused”. Explicit
stopped/retryable/terminal/unavailable states remain visible without withholding
committed history. The native history response alone supplies saved evidence.

The earlier Gateway-owned optional recording receives direct processing handoffs,
independently of Lens and without a source subscription. The neutral
`nexus.recording.processing.v1` record retains the complete original/resolved
document, exact work/runtime/session/program identities, destination and Core
disposition. No stream cursor, daemon epoch or accepted-input receipt is invented.
Generic optional handoff acceptance and PACT commitment are distinct; recording
does not delay or repeat the main agent write/delivery.

One indexed processing manifest becomes one neutral Lens evidence row. Small
records contain `payload.handoff`; larger/deeper records reference ordered
`json-text` fragments committed in the same native transaction. Gateway validates
their identity/order, complete digest and reconstructed handoff before returning
it as `entry.processing`, alongside the unchanged native manifest. Lens does not
perform native I/O or turn this representation into provider/context messages.
The new `nexus-processing:v1:` presentation identity stays distinct from live
aggregates and historical source evidence. Native revision/ordinal ordering,
opaque pinned cursors, bounded pages and conflicting-identity rejection remain.
Direct manifests have no source `payload.ordinal`; a chunked manifest can have a
nonzero native ordinal within its transaction.

The C32 producer-compatibility gate applies equally to inline handoffs and
Gateway-expanded manifests. Plans contain string `text` and/or list `entries`,
validate every present field, and preserve both fields' exact presence during
content edits. Tool `id` accepts portable strings, including empty and control
content; `tool` is optional but string-valued when present. Neither is a Nexus
authority token. Tool id/name/status, Claude `content` and other metadata are
read-only; only existing `title`/`input`/`output` fields remain editable without
presence changes. Turn-end portable metadata is wholly read-only, never inferred
success. Strict Nexus identities, boolean `handlerApplied`, unchanged documents
when false, and existing number/depth bounds remain enforced. Fixture parity
does not imply live activation, historical repair or changed native encoding,
digests, chunk policy, source namespaces, manifests, receipts or retry semantics.

Original/resolved values, empty strings, nulls, images and structured tool data
remain inspectable. Core dispositions are evidence, never instructions to mutate
live queue, activity, tool outcome or command state. Historical source/gap rows
retain their explicit old schema and meaning; these reads do not authorize an
old-target write or imply recovery of an old missing interval. Source-level
reader validation does not certify installed hook execution or service restart.

### Gateway-owned Nexus neutral evidence (2026-10-06)

The historical source-evidence path defined in C32 reads Gateway's committed
`nexus.recording.evidence.v1` extension pages through the generic SDK. One native
extension entry becomes one Lens evidence row. Exact binding, native file/branch/
revision/ordinal, source/boot/cursor, payload, empty strings and nulls survive
unchanged in `evidence.entry`. Page order and opaque before/after cursors remain
authoritative. Equal event contents are not deduplicated. Conflicting repeated
record identities fail visibly rather than replacing immutable evidence.

Rows use a file-and-source-bound `nexus-evidence:v1:` presentation identity,
separate from the live aggregate occurrence namespace. Raw occurrences and live
aggregates are not one-to-one; there is no content/native-message-id alias or
false claim that a live aggregate is durably committed.  (owner decision,
2026-11-27) removes raw saved-record DTOs from both conversation transcript
collections: no saved-record count, expandable run or Saved evidence row.
Recording/log storage, payloads, native identities and paging remain unchanged.
Legacy renderer kinds stay registered with empty renderers so cached rows
cannot fall back to raw text. Real history gaps and ordinary hydrated chat
text/tool rows remain; raw records do not split their tool groups or set the
channel intro's timestamp. A gap waits for an actually drawn turn (including
the person's text after a delivery); raw records and inbox-only deliveries
cannot leave a trailing separator. Separators never serve as inbox landing
anchors. Live aggregates carry no session-level label (the
former Live view indicator was removed 2026-11-21). Projection metadata remains on
messages/tools, but provenance text is not inserted into message bodies or
tool names. The shared chat-plane `system`
layout envelope for the plugin evidence renderer is **not** a persisted PACT or
provider role. The integration creates no native user/system message rows.

Input, text, thinking, tool calls (including explicit empty output), plans,
commands, turn-end, gaps, and unknown source kinds remain neutral evidence.
Ambiguous delta/snapshot text is displayed as source chunks with assembly
unknown, not assembled into a complete successful turn. Recorded commands,
input and turn-end never mutate live queue/activity/control state, and a recorded
tool result does not acquire inferred success. Gaps remain inspectable evidence.

Gateway history reads are bounded (80 requested, SDK maximum 200 records and
8 MiB wire page), read-only, and independent of recording health. Existing local
history is neither imported nor used as fallback. The general transcript invariants
below apply to non-Nexus transcript projections; canonical/live replacement
requires exact shared identity and is not asserted for the neutral/live pair.
Gateway cursor failures currently surface only as an unavailable HTTP status,
not a typed invalid-cursor receipt. They remain visible with the verified page
retained; Lens does not infer absence or automatically reset/rebase a cursor.
An explicitly requested cursorless read may fetch a bounded newest page of the
same exact binding. This limitation does not change other transcript rebase policies.

Gateway cursors pin the snapshot revision; they are not live-tail subscriptions.
Refresh/poll therefore requests a cursorless newest bounded window. Previously
loaded committed rows remain cached within the ordinary row bound. Overlapping
refresh preserves the oldest pinned before cursor. A disjoint newest window
adopts its own before cursor so the intervening unloaded records remain reachable
by bounded backward traversal. Merged evidence order uses native revision/ordinal,
not text, receipt time, or live aggregate counters. Newest and older reads are
serialized per lane to avoid regressing coverage/head when responses overlap;
queued work retains the original exact-source fence. No control state is derived
from this pagination.

At the row bound, overlap does not prove retained coverage: if newest hydration
would evict rows (including pressure from incoming live rows), it keeps the
newest Gateway page's real before cursor/flag instead of preserving a stale
"beginning loaded" claim. Gateway-evidence backward paging evicts newer
committed evidence first, retaining the requested older rows and live/open rows
within the existing bound. Evicting newer evidence sets `hasAfter` and uses the
returned older page's real after cursor as a conservative replay anchor, never
an invented cursor for the trimmed edge. Gateway freshness still uses cursorless
newest reads. A following refresh may evict older rows again, but must restore
their before reachability; this is not a pinned-viewport guarantee. Legacy
prepend eviction policy is unchanged.

A mounted Gateway chat starts a history read within two seconds of a new
transcript push. Further pushes cannot postpone this deadline. If the usual
read has not started by 1.75 seconds, log `chat.history.push_deadline` with
the lane state. An in-flight saved read finishes first and drains queued updates. Only the
optional live observation may time out after 1.75 seconds. A timeout keeps
the current live or saved display mode until fresh evidence arrives. An
older page stays visible while a separate head read checks for updates.
Returning to the bottom, jumping to latest or sending rejoins the newest
window. Offline, authorization, explicit failure and retry limits still apply.
Idle lanes do not poll. Linux and Windows release jobs run
`npm run test:history-gate` once per target on the final clean commit
or fresh Git archive. The five-minute limit covers the whole suite.
Force backward paging past the row cap and return to the bottom, a hung
live observation, rapid saved turns in a rendered conversation with a
simulated Gateway, and repeated chat tab replacement, split, transfer
and close. Renderer errors, missing cases and skipped cases fail the check.
The receipt in `dist-electron/` records the source, platform, architecture,
elapsed time, completed cases, new turns and zero differences. Older timed
receipts cannot satisfy this gate.
The payload must match the tested source. `LENS_TRIAL_BUILD=1` produces
marked trial artifacts for local testing only. Never distribute them.

The pending older-read promise owns its loading flag. Completion releases that
flag even after same-lane authentication rotation, but a superseded request may
neither mutate the new generation nor clear a successor's loading flag.

**Stuck live stream: the lane follows its saved history (stopgap, 2026-11-25).**
A Nexus fault (with peer) can leave a session's live observe stream stuck: the
Gateway replays only the session's user inputs and closes with 1013
`session.bp` before any agent output, and every resume lands in the same
prefix. The saved history still holds the agent's records. Then:
- Position is the newest saved hook `tool_call` record; its id is the live
  `toolCallId`, so the two sources compare on it.
- The lane is behind when the stream is down (`observe_tail` `live: false`) or
  has shown no agent row while missing the newest saved tool, OR when there is
  positive comparable progress evidence on a connected stream (`live` shares a
  comparable saved tool/input anchor, holds no newer unrecorded anchor, and
  saved history has advanced strictly past live's newest comparable anchor); a
  healthy live stream whose old saved tool merely fell outside bounded live
  replay is never replaced. Unknown `live` is not down.
- Mixed saved/live projection: unanchored live reasoning/compaction rows
  never classify an interval as a visible-turn overlap or force saved history
  rows into raw `evidence` DTOs (which  omits). In prefix/interior/suffix
  intervals around shared anchors, separate saved-only turns (delimited by
  `turn_end`/`user_input` or distinct unanchored `tool_call`s, excluding
  completions/updates of anchored tools) remain projected visibly; a completed
  saved turn (`turn_end` + saved content) structurally repairs an overlapping
  live text turn without comparing text while preserving any subsequent
  unrecorded live operator/tool turns.
- Same-file burst catch-up & wire budget: `latest_window` walks backward
  on the same file within `MAX_IPC_EVENTS` (1000), `MAX_IPC_PAYLOAD_BYTES`
  (8 MiB), `MAX_CATCHUP_REQUESTS` (16), and `MAX_CATCHUP_SECONDS` (5 s),
  adapting single-page reads to stay under Gateway's 8 MiB SDK limit. Its
  newest read stays a one-row probe, so an unchanged recording costs one
  one-row Gateway request; once the recording changed it walks back in full
  pages and stops as soon as the copy's last row is in hand, so a small gap
  costs the probe plus one page. Ordinals count hidden fragments, so
  the last page may reach up to one page past `previous_rev`; those rows are
  real rows with real cuts, de-duplicated by row id in the kept copy and
  dropped from a held append reply (revisions after the copy head only).
  Contiguity holds when the copy's last row or the first visible row of
  `previous_rev + 1` is in the suffix. `fit_ipc_window`
  enforces real `_cuts` page boundaries on every wire reply, downgrading to
  `mode: "replace"` if an append cannot fit whole so generic IPC compaction
  never truncates or certifies a cursor past unsent records.
- Behind for 10 s, the lane follows the history: it draws the saved hook
  records itself (agent text, tool calls with the start and completion merged
  into one row per tool call, user inputs), in native revision/ordinal order,
  keyed by the record identity; turn ends and other saved records draw
  nothing, and the stuck live rows are not drawn, so no row appears twice. A
  small status pill says "Saved history · not live". The existing 2-second
  history poll keeps it current.
- It returns to live only when the stream shows the newest saved tool call and
  is not down (with no saved tool call, only an explicitly live stream): the
  current live rows rejoin the saved window under the restore rules above.

Mounted Gateway history polling pauses after a failed read for that exact
lane/source generation. It does not keep producing failure notifications every
two seconds. The verified window, inline error, live subscription and controls
remain available; unrelated lanes keep polling. Explicit Retry may resume only
after current source/runtime validation and a successful read. Old failed
requests cannot pause a replacement mount or authentication generation; multiple
consumers of one pending read must not report duplicate failure incidents.

When a mounted or cold-restored exact-bound session lane (`(gateway, agentId,
sessionId)`) receives positive Gateway proof of HTTP `410` with
`code == "session_not_retained"` (from `queue_snapshot` or
`submission_recovery`, including one bounded read-only `queue_snapshot`
existence check when a bound exact pane's roster row is absent after refresh),
Lens retires only that exact `(gateway, agentId, sessionId)` identity for the
active `historySourceEpoch` without invalidating Gateway health or marking Nexus
offline. Polling timers, history reads, runtime-snapshot/control watches, and
submission recovery stop for that retired session without touching live tabs or
a replacement agent sharing the display name; non-410 errors (such as generic
`404` or `502`), `200` responses, or a missing roster row alone never infer
deletion, and history, observation, composer, and writes stay gated by existing
authority checks. The pane renders a quiet inline `"This session no longer
exists"` notice and offers `Close` only when the host `SurfaceContract` owns an
executable close delegate (`actions.canClose === true`, omitted in placements
such as detached native windows or floating overlays that lack a layout close
delegate).

1. PACT is the only durable row authority. WebStream/AG-UI events are live
   overlays and invalidation hints; Lens viewport rows are rebuildable shadows.
2. Every durable lane has an isolated cache key containing `session_id`, the
   exact `agent_id`/branch (or main-lane null), and stream mode. Rows, cursors,
   failures, and in-flight requests never cross keys.
3. A cold lane requests one bounded newest window. It never requests an
   anchorless full transcript.
4. A warm lane renders cached rows without a blank frame. Core PACT refresh and reconnect
   request `direction=after` from the cached tail cursor and merge by stable
   `row_id`; they do not rebuild already-cached history.
5. Near-top pagination requests `direction=before` from the cached head cursor.
   Concurrent or repeated requests for the same cursor coalesce. A page that
   claims more history without advancing its cursor fails closed and is not
   requested repeatedly.
6. Cursor identity comes only from the loaded PACT head: its root, branch,
   revision/transaction mutation lineage plus the `row_id` resolved by that
   complete context tree. The head is not a message cursor. `seq` is only a
   projection-order token, and a cached id is never valid outside its head
   lineage. Append-only refreshes preserve the pair. Insertion, deletion, or
   reorder before an anchor changes its order token and is rejected explicitly
   instead of silently skipping a backfilled row. Lens then invalidates that
   lane's cursor generation, keeps the last verified rows readable, and
   performs exactly one bounded latest-page rebase. It does not retry the
   rejected anchor, loop the rebase, or hydrate the full ledger.
7. `before` and `after` exclude their anchor. Returned cursors delimit the
   returned window, and `has_before`/`has_after` describe canonical PACT state.
8. PACTBIN2 activity/chat paging uses indexed records. It must not materialize
   or project the complete tree merely to slice one viewport window.
9. Stable staged/committed identities redraw in place. Canonical rows replace
   matching live overlays; duplicates are forbidden across reconnect, commit,
   and pagination.
10. Cache memory and remembered cursor sets are bounded. Eviction is lane-local
    and may only cause another bounded PACT read.
11. Durable child agents follow the same contract on their own PACT branch.
    Ephemeral agents remain live-only and honestly rehydrate empty.
12. Root/branch replacement invalidates only the addressed lane. An in-flight
    response from an older root/revision cannot mutate the replacement cache.
13. Posting is not a subscription or refresh trigger. Mounted busy lanes keep
    receiving live rows and PACT invalidations.
14. A PACT read failure remains visible while the last verified cached window
    stays readable. Lens never substitutes event-store or persistent UI rows as
    canonical history. A successful stale-anchor rebase clears the read failure;
    a failed rebase leaves the verified rows visible with the replacement error.
15. Every successful bounded latest-page read replaces the previously canonical
    window. It does not delete same-lane live-only rows merely because they are
    absent: native generation settling is not proof that recording committed,
    and an empty/failed bounded live-tail read supplies no deletion evidence.
    Matching canonical occurrence content confirms those overlays without
    duplicates; a saved partial does not confirm a newer displayed final.
    Ordering membership and saved content evidence remain separate and bounded.
    Rows changed while the read was in flight and open live rows also survive;
    `before`/`after` pagination remains additive. Root replacement and explicit
    removal remain separate boundaries. Existing viewport memory bounds apply;
    this is not persistent UI storage or a completeness claim. If the PACT read
    fails, Lens retains the last verified viewport.
16. Canonical page order, not display timestamps, orders committed rows.
    A matching live redraw changes content in that row's canonical slot;
    newly committed pages place matching live rows in canonical order. A wider
    live snapshot may also contain older rows outside the bounded saved page:
    weave those runs before their next compatible shared occurrence, not after
    every canonical row. Preserve the live-only subsequence and prior compatible
    placements when a smaller tail omits a retained row. Unanchored suffixes stay
    at the end; no timestamp or source-sequence guess fills missing anchors.
    Canonical order wins over backward/conflicting shared anchors without row
    suppression. Keep raw tail order separate from payload reconciliation, and
    apply the same rule to cold seed, warm tails and page growth. Before/after
    pages extend their respective
    canonical edge without moving already-known canonical rows. A latest-page
    rebase replaces canonical membership; retained uncommitted overlays
    remain live-only until a page confirms them, including settled replies.
    Missing timestamps and
    receiver-clock timestamps are never sorted together. Source event numbers
    are not globally comparable across daemon boots. Membership is bounded by
    the viewport and discarded with its lane; it is not durable authority.

## Enforcement

- PACTBIN2 engine fixture with more than one page: newest, repeated `before`,
  incremental `after`, branch isolation, stale/missing anchor, and bounded
  indexed-read counters.
- Lens viewport-store tests: A→B→A reuse, no blank cached re-entry, stable-id
  redraw dedupe, cursor singleflight/no-progress blocking, lane isolation, and
  bounded eviction. Stale/missing anchors retain cached rows during one bounded
  latest-page rebase, reject older-generation responses, and never retry-loop.
- Main and durable-child chat contract tests expose runtime-owned pagination;
  ephemeral children perform no PACT read.
- Nexus tests preserve previously loaded history across commits and fetch only
  `after` rows while continuing `before` from the oldest settled cursor. Nexus
  uses the same one-shot stale/missing-anchor rebase and clears its surface error
  only after the replacement PACT page succeeds. A cold/latest hydrate may evict
  unchanged, previously canonical rows outside the latest window, while keeping
  concurrent open rows and unconfirmed live content (including completed rows).
  Tests cover a canonical partial before/after live final, repeated refreshes,
  failed/empty tail reads, later exact-content confirmation and root isolation.
- Real Electron ocular: navigate away/back and paginate older rows against a
  canonical multi-page PACTBIN2 fixture; verify cached paint without a blank
  frame, strict adjacent-page identity, preserved scroll anchor, and no
  duplicate, missing, or visually overlapping rows. Incremental append/after
  behavior remains a deterministic engine/backend fixture gate so the ocular
  never needs to send a harness turn.

## Out of scope

- Persisting transcript rows or restoring exact pixel scroll position.
- Treating the viewport cache as context/model input.
- Provider-native thread identity as a Lens cache key.
- Pinned historical-snapshot cursor identity; v0.1 addresses the loaded head.

## Historical Lens-local Nexus boundary (superseded 2026-10-06)

The remaining Nexus-local recording sections document the retired implementation.
They do not authorize a selectable local mode, native history fallback or file
adoption. Current Nexus recording and reads follow the Gateway-only section above;
existing local files are left untouched. Pure live/control projection helpers may
remain without granting Lens native recording authority.

### OpenCode display fidelity (September 16 paired consumer)

Reasoning remains an agent message with `channel: reasoning`, carried through
live rows, native message aux, indexed pages and the shared provider-reasoning
renderer. Equal reasoning and final text are different occurrences; channel is
part of displayed-content confirmation. No fourth PACT role is introduced.

Only explicitly marked Gateway-generated message origins permit fallback ID
normalization, under captured Gateway/agent/session/boot/channel and any
materialized block discriminator. A counter-shaped native ID is not such proof.
Existing unmarked historical aliases are not silently merged or rewritten.

Tool argument `append: false` events replace the full argument snapshot;
absent/true retains delta semantics. A partial result with nonterminal status
is not completion. Observation ending without a native terminal result yields
`unknown` / “Result unavailable”, retains partial bytes, and must not create a
successful native result. An explicit completed empty result remains success.
An exact still-open occurrence may receive a late terminal result; a reused
native ID after run closure alone cannot authorize rewriting a committed row.

Activation must pair these consumers with the Gateway provenance/snapshot and
OpenCode single-display-source changes. Source tests do not repair old history
or certify a running provider session has loaded its regenerated plugin.

Nexus transcript reads use `pactree.open_handle().stream(mode="message_surface")`.
The native page supplies complete message subtrees; Lens does not rehydrate them
through `component`, `project`, `ContextTree.from_file`, or `open_head_fast`.
Those APIs can replay historical state on the installed native implementation.

On Linux, indexed transcript reads are independent of the old 8 MiB file-size
guard. Each disposable worker is limited to 768 MiB address space, 30 CPU seconds,
and 30 wall-clock seconds. Address space includes the mmap, so this is not a
promise to read arbitrarily large files. Responses are limited to 16 MiB of
estimated Python object memory and each backend projection cache to 64 MiB, in
addition to existing page-count limits. Oversized results fail rather than
silently truncate. A terminated worker is replaced on retry; failure is never
cached as empty history. Platforms without these resource limits retain the
file-size guard.

Failed initial/retry reads retain verified cached rows and live overlays and
show a lane-local error with Retry history. A later successful read clears it;
stale session/Gateway responses cannot paint another lane's error.

Artifact discovery uses native `search_selector_eligibility` and ordinal source
metadata pages, with bounded field reads only for selected tool calls. Failed
tool results are excluded by their exact parent/tool identity. Latest grouping
uses the native `current_surface` MessageOrder metadata tail, not component-id
order and not hydrated messages. File search remains case-insensitive name/path
matching over qualified artifact facts; it is not transcript prose search.

Linux artifact reads now share the process/response/cache budgets above instead
of the old session-size guard. Each requested artifact field has a 1 MiB budget;
incomplete fields fail visibly, never become truncated artifact facts. Selector
eligibility can traverse metadata when native indexes require it; this does not
promise constant-time queries. Missing indexed Python bindings and unsupported
current snapshots fail instead of falling back to a replayed ledger.

Recording has no lifetime file-size ceiling (September 12). Lens passes finalized
batches through the existing native writer, retaining process isolation, bounded
handoff queues, writer exclusion, native validation, and post-commit cursor
handling. A real disposable file above 8 MiB passes append/reopen/replay-dedup
tests. This does not promise history-independent native memory or time: opening
the existing Reviewer ledger still exceeds the bounded diagnostic CPU budget.
Workers are created lazily per recording session so a slow native open cannot
hold up another session's queue/commit. Admission is serialized with shutdown;
all worker shutdown budgets begin concurrently. Queue bounds are per session,
not a global memory guarantee; native working-set costs remain engine-owned.

Any native seal exception invalidates that recorder's in-memory tree, even
when `has_staged()` remains true: retained staging does not certify rollback of
the native head. The failed lane stops accepting writes, preserves its durable
cursor, and reports failure to the parent once. Flush must not acknowledge that
fatal state as success. The existing session PACT invalidation wakes the
viewport; its next transcript request still attempts a bounded durable read and
reports recording health separately from read success. Other recording lanes
remain independent.
Logs identify the failed session/batch, not entire transcript payloads.

Recovery must reopen durable state in a fresh recorder, never rebase a poisoned
head or overwrite the file. Disposable small-file failure/reopen tests verify
this boundary. Recovery of the existing 51 MB Reviewer history is not certified:
a September 13 copy-only native-open probe exited 137 before reaching an
append under a 4 GiB / 90 CPU-second / 120 wall-second diagnostic budget;
the termination cause was not established and the original file was unchanged.

The read-path repair and cap removal do not certify recovery of unrecorded native
transcripts. No PACT format changes, sidecar history substitutes, or rewrites of
existing session files are authorized by those changes. The non-Linux read-only
fallback size guard remains separate from recording.

## Task14 admission boundary

### Nexus source occurrence identity (September 15)

A native message/item ID is provenance, not necessarily a unique immutable
recording row: the same native item can produce multiple terminal source
segments. For exactly bound Nexus text/tool rows, `occurrenceId` is a versioned hash
of Gateway/agent/session, authenticated boot, kind/channel when supplied,
native ID and first source event. It is frozen at START or the first available content/arguments frame;
later chunks, END, receive time, text and mutable `sourceSeq` cannot change it.
An active marked row rejects continuation from an unproven or different
source/boot. Generated `:msg:<counter>` and `:user:<counter>` fallback identities
retain their separately tested source/content normalization, not counter-based
occurrence authority.

Tool occurrences retain `tool.id`/`toolCallId` as native provenance. END,
placeholder START and RESULT for an active call remain one observation until
the terminal boundary. A later source segment has a separate occurrence;
tool chip/group presentation keys must preserve that distinction too.

Recording IDs, live mutations, canonical page dedupe and renderer merging
prefer the explicit occurrence marker. Native `messageId` remains provenance.
Marked occurrences never undergo legacy normalized-text collapse: different
anchored occurrences survive even when their native ID or text is identical.
Canonical hydration replaces an equal/older matching partial overlay; only
proved newer live state may overlay it. Unknown legacy aliases are not merged
by native ID alone. Existing histories are neither rewritten nor relabelled.

Native whole-batch and exact-retry protections remain unchanged. A genuinely
changed request with the same batch ID still fails; occurrence identity is not
a bypass for missing predecessors or an across-boot recovery mechanism.
Evidence and activation: `../superpowers/plans/2026-09-15-nexus-message-occurrence.md`.

The bounded append integration defines completed-turn admission explicitly:
`record_batch(...) is True` transfers responsibility for retaining that whole
batch to the recorder; it does not certify a durable commit. Literal `False`
means unadmitted: the observer retains A and cannot offer B ahead of it.
Missing batch support, any other return, or an exception does not establish safe
retry. Recording stalls with A retained, without per-row fallback or repeated
handoff. The native adapter must reconcile ambiguous outcomes using the frozen
batch identity before it can report a settled result. Native receipts, never
admission, remain checkpoint authority.

The source and native append capability were paired on September 14. Source and
native capability must remain compatible; the source fragment must not be
activated independently. Evidence and remaining live acceptance are tracked in
`../superpowers/plans/2026-09-14-nexus-bounded-recorder-integration.md`.

The isolated cursor/gap slice additionally preserves opaque `after` checkpoints
and terminal-group cursor metadata. Numeric legacy checkpoints do not prove
cross-boot continuity. Except for the explicit restart continuation below, a
canonical resync or observed epoch change latches a recording failure through
the recorder error callback, without adopting the resync cursor or changing
live execution state.
Recording-only replay is reconstructed before display dedupe, without replaying
input, steer, command, queue or visible turn-state effects. Exact captured
Gateway/agent/runtime identity binds the native source namespace independently
of the display name. Existing history with no matching native receipt fails
closed until an explicit continuity transition; it is never relabelled.

The candidate requires `pact.append.v1` plus `latest_receipt(source)`. A null
checkpoint in a receipt differs from no source receipt. A bounded pinned-page
read proves parent-side checkpoint state; sidecar metadata is a disposable
cache only. Invalid or unsupported rows reject their entire frozen batch.
An explicitly empty user/assistant text string is valid content, not an invalid row:
retain the source identity, role and empty text leaf in the whole native batch.
Native canonical serialization may omit the empty leaf's `content` field; its
zero-character text meaning and message identity remain. Missing/non-string
text without another supported component still rejects the whole batch. Empty
system rows retain their previous rejection; their native lowering differs.
Exact native retries prove full content equality, never subset membership.
Version refresh may change only `expected`, with unchanged native predecessor
receipt and file/branch identity. No source checkpoint is rebased.

At most two writer processes receive complete batches. Each holds at most one
pending handoff; later turns remain in the observer until admission succeeds.
Waiting sessions have bounded fair admission. Idle handles retire after thirty
seconds, or yield idle capacity to a waiting source, only after confirmed child
exit. Failed sources remain quarantined and visible even after worker retirement.

The isolated combined gate passed 342 tests, including native spawned recording
and replay. It is not mounted/live acceptance, an operator-history repair, or a
native memory-budget pass. Derived-depth file marking was off at that checkpoint.

### Derived-depth recording (September 15 paired upgrade)

The Nexus recorder opens native append writers with `derived_depth=True`.
This is paired with the D-7 engine optimization that avoids repeated root child
lists, retaining the indexed read-handle search bindings used by artifact reads.
The native derived-depth mark is sticky per branch; changing a Python flag back
does not unmark history. Every affected backend, MCP host and spawned reader or
writer must load a compatible engine before recording reopens.

The upgrade does not rewrite or delete saved history, raise the native trace cap,
drop rows, alter batch identity or rebase a checkpoint. A stalled lane resumes
only by exact retained-source replay after its original native checkpoint; a
missing retained predecessor remains a gap, not permission to skip it. Success
requires a new native receipt/commit and compatible bounded reads, not merely
absence of a warning. Live verification is separate from copy-only cost probes.

## Recording backpressure (September 14 correction, implementation in progress)

History replay exceeding writer throughput is capacity pressure, not corruption.
The observer must stop taking recording frames before its completed-turn queue
exceeds its existing bound. It retains the complete unadmitted predecessor and
retries admission as capacity becomes available, even without another frame.
Only explicit admission releases that predecessor; only native commit advances
the durable checkpoint. No limit increase, row eviction, checkpoint rebase or
new persistent transcript queue implements this rule.

Recording uses a separate read-only subscription to the same Nexus stream under
the same captured Gateway, credentials, agent and session. Its bounded intake
may pause without pausing the live/control subscription. Recording frames may
only validate binding/cursors and reconstruct recording rows. They cannot send
commands, recover/requeue input, update visible turn/model/status state or emit
duplicate display rows. Display high-water and durable recording checkpoint are
independent. A recording reconnect never cancels the control connection.

The recording task is owned and cancelled by the observer lifecycle. Waiting for
capacity is cancellable. Native rejection, missing predecessor, foreign binding
and unproved epoch mismatch remain explicit failures; capacity pressure alone
must not latch a permanent recording failure. If upstream cannot supply the
missing predecessor, the lane retains its checkpoint and reports a gap.

Required regressions: more than twenty completed replay turns against a slow
writer, progress after capacity returns without new frames, responsive control
ACKs during that wait, cancellation while waiting, and foreign-binding/resync
fences. Real recording catch-up remains an acceptance gate after focused tests.

## Saved history during recording failure

A recorder failure must not prevent reading already committed PACT pages.
Successful `nexus.session_transcript` results carry `recording_warning` as a
string or explicit null separately from native rows/cursors/head. Actual native
read errors still reject and retain the existing read-failure behavior.

The plugin projects that warning under the exact captured lane/generation,
including pagination, and replays it to newly mounted consumers. Explicit null
clears a warning; a missing field from a legacy response does not. The existing
banner style presents “Recording paused”; it must not call a successful saved
page “Could not load history” or emit a command-failure toast for the warning.
No warning is evidence of cursor advancement, recovery or completeness.

## Retained source replay (September 14 recording correction)

The recording-only socket explicitly requests `replay=retained` under the
existing authenticated exact-agent/session route. Its source must acknowledge
`nexus.recording.source` version 1, mode `retained-agent`, with the exact session
and authenticated daemon boot before content is accepted. A legacy Gateway
silently ignoring the option is not an accepted replay source.

Gateway reads the daemon's retained agent lane on an independent connection,
not its 512-frame fanout or the shared connection's display high-water. For a
positive saved opaque cursor it positions just before the original event and
must witness that exact event in the same boot before forwarding successors.
The transport position is not a new checkpoint. Missing anchors, foreign
sessions and boot changes remain explicit gaps with the native predecessor
unchanged. Empty connection readiness is not an `empty_ring` gap.

Fresh recording begins at the oldest available current-boot source event. This
does not assert native genesis or durable history across daemon restarts. The
active split-authority Nexus path does not populate the old finalized-turn
tables; those tables cannot repair lost content. Existing PACT files, source
namespaces, whole-batch retries and read-only history remain unchanged.

Acceptance requires replay beyond 512 source frames, exact anchor and boot
fences, native commit/reopen checkpoints, no duplicate rows on reconnect, and
no input/control or visible-state side effects. Source tests alone do not
establish installed Gateway or live recording recovery.

## Explicit restart continuation (September 18 candidate)

A proved daemon restart may begin a new recording segment in the same PACT
file and exact Gateway/agent/runtime source. This is forward continuation with
an unknown missing interval, not replay or repair of the old daemon's history.
An arbitrary changed content cursor does not prove a restart. Only an
exact-bound retained-source restart response can initiate the transition, and
the new connection must confirm its own source capability, binding and boot.

Before reconnecting without the obsolete `after`, close old recording intake,
drain completed FIFO batches unchanged, and await their native receipts.
Admission is insufficient. Preserve evidence of an unfinished old turn across
reconnect: neither an open row nor ended rows awaiting RUN_FINISHED may be
discarded or completed using new-boot events. Native failure, ambiguous pending
work, missing source receipt, foreign binding and same-boot missing anchors
still fail closed. Other lanes and the live/control socket remain independent.

Freeze the full exact-source predecessor receipt identity. The first real
new-boot batch carries a bounded `lens.recording.gap.v1` aux fact on its first
row, atomically with the content and append receipt. The fact names the old and
new boots, predecessor identity and first genuine retained cursor. It does not
invent a transcript message, timestamp, recovered range or number of missing
rows. The native adapter checks the frozen predecessor for new batches;
already-committed exact retries retain their original predecessor and digest
even after subsequent commits. Same-checkpoint intervening commits are not
equivalent predecessors.

The first new-boot replay anchor and gap bytes stay immutable until the matching
gap-batch native receipt. Reconnect must witness that same anchor; eviction or a
second boot change before commit cannot silently replace it. Resync cursors,
display high-water and sidecars never advance recording authority.

Indexed saved pages retain the gap fact. The plugin displays a historical-gap
notice separately from current recording failure on its first active transcript
presentation. The notice expires after eight seconds or earlier dismissal;
plugin-scoped UI storage remembers each exact-source gap across remounts and
Lens restarts. Inactive, unresolved and brief-only surfaces must not consume it.
Acknowledgment identity includes the exact Gateway/agent/session and committed
gap predecessor/file, boots and first source cursor, never the display name or
one global/lane-only boolean. A different gap remains eligible. Storage failure
is reported without promising persistent acknowledgment.

Acknowledgment changes only notification visibility, not the PACT fact or
recorder state. Current recording failures remain separately visible. Continuing
does not clear unrelated failures or imply complete historical capture. No
history deletion, namespace rebinding, engine change or persistent UI transcript
queue implements this boundary.

Candidate and activation evidence: `../superpowers/plans/2026-09-18-nexus-recording-restart.md`.
One-time notice follow-up: `../superpowers/plans/2026-09-18-history-gap-notice-once.md`.

## Queued prompts inside a display item

Keep a queued prompt after the reply it interrupted when consecutive live
blocks have the same session, author, turn and positive time and carry a
producer ID followed by its next numbered suffix. Preserve both live keys.
On reload a prompt can fall between two consecutive parts of one item in a
single recording revision. Join those parts only when they immediately flank
the prompt, their item ID and positive producer creation time match, and
turn and occurrence evidence agree. Never cross an unread gap. Keep every
source record and the relative order of distinct items.

## Producer-identity saved/live merge (December 2)

A recorded text item can span a late delta after `turn_end`. Two adjacent live
brackets may represent that one item only with the same stable text producer
ID, a closed first bracket, a unique saved anchor in order, no conflicting
occurrence or gap, and exact agreement on both the split and the entire body.
Retain the first live key; its shorter Markdown settlement is not proof for
the combined reply. Never rewrite source events.

Every producer-emitted renderable item (`user_input` via `clientMessageId`, assistant `text` and `thinking` via `itemId`, `tool_call` via `id`/`toolCallId`) carries one stable producer ID identically on both the live AG-UI stream and the saved `nexus.recording.hook.v1` record. `observe.py` preserves `row["messageId"]` / `row["mid"]` verbatim (never overwriting them with `nexus-occurrence:v1:...`, while keeping `occurrenceId` solely for PACT replay deduplication), and `sessionStreamStore` rejects synthetic prefixes (`nexus-occurrence:v1:`, `legacy:`, `legacy-block:`).

`sessionConversationRows` anchors live and saved rows strictly by `(kind, producerId)` with zero text-overlap heuristics:
- Monotone ID matches delimit ordered intervals; non-monotone ID matches suppress the duplicate saved copy so no producer ID renders twice.
- Within each mixed interval, emitted saved rows and live rows are merged stably preserving each source's internal order and provable cross-source chronology (`when > 0`) rather than forcing later saved rows ahead of earlier live rows.
- At a shared non-tool anchor, the live representative (`key`, `messageId`, `occurrenceId`, `projection`) is always preserved; when the saved projection has longer text (or equal/longer text for a settled live row), only the body (and unknown `when`) is attached to that live row so item-level reply affordances and keyed UI state remain intact. Affirmative `markdownSettled` proof is bound to exact bytes: it carries over from the live row only when the saved body is byte-identical, and otherwise requires fresh affirmative proof on the saved row itself.
- Unread history gaps (`historyBreaks`) carried past invisible, suppressed, or hidden evidence saved records (such as `turn_end`, `commands`, or `plan`) propagate forward to the next actually drawn saved row, shared anchor (including live tool rows), or drawn live continuation on an invisible right-window tail without moving backwards across content.

## Slash commands and compaction folding
- **Producer-phase status authority:** Slash-command transcript dividers (`SlashCommandMarker`) derive execution status solely from a recognized producer `phase` (`requested`, `running`, `done`, or `failed`). Text-only operator slash commands (such as `/clear` or `/model` echoed without a typed command result) and command rows carrying an unrecognized or missing `phase` render in the neutral `sent` phase and never manufacture `done` or `"Context cleared"`. Explicit `failed` rows without a `detail` string render non-success `"Failed"` copy.
- **Read-only command denylist:** Harness commands whose information Lens already surfaces natively (`/usage`, `/status`, `/context`, `/cost`, etc.) are filtered out of the composer `/` catalog (`HIDDEN_READONLY_COMMANDS`) so the menu exposes actionable commands, skills, and custom commands.
- **Bare `/compact` folding boundary:** `foldBareCompactBubbles` folds a bare `/compact` operator bubble only into an immediately following, affirmatively-matched manual compaction row (`compaction.trigger === "manual"`) within the same gap-free window, carrying any `gapBefore` unread-history divider onto the compaction row. Folding never crosses an unread gap, never absorbs `trigger: "auto"` or unlabelled compactions, never invents `trigger: "manual"` from adjacency alone, and never folds `/compact <note>` bubbles.
- **Request-witness correlation:** When a manual compaction episode carries a producer `clientMessageId` request witness (parsed from `clientMessageId` / `client_message_id` / `requestId` / `request_id` on live `observe.py` events or saved recording hooks and preserved across `started -> ended` merges), folding requires an exact `clientMessageId` match with the bare `/compact` bubble. A mismatched witness or an unwitnessed `/compact` bubble before a witnessed manual compaction keeps both rows visible so an adjacent manual compaction started from another console cannot absorb an unrelated `/compact` request. When the producer does not emit a compaction request witness, adjacent affirmative manual folding applies within the gap-free window.

## Retired live row placement
When a heuristic retires a live overlay, retain its ID and the next surviving
canonical row ID in that session for up to one row window of hints. If the
same live row returns alone, prefer its previous slot before that neighbour.
Canonical order and fresh explicit observations take precedence. A hint
cannot restore content or establish delivery. Drop hints on ledger change,
session eviction and viewer or source replacement.

## Index-only placement
A native position can carry an index without a timestamp. For placement
against live replies, use the positive native timestamp when available,
then the row’s positive `when`. Keep native index ordering between prompts
and shared PACT coordinates between saved rows.

### Reconnect occurrence matching
When a live row arrives during a transcript read, the projection uses the same
occurrence identifier for indexing, matching and detecting ambiguous matches.
An explicit `occurrenceId` takes precedence. If absent, a scoped
`nexus-occurrence:v1:<id>` in `messageId` supplies that identifier. Preserve
both source records. Render a single reply for a unique compatible match within
the same lane and kind. Equal text alone never proves a match.

A settled assistant reply may arrive with only its stable producer ID before
the recording supplies an occurrence. Project one reply only if that producer
is unique on both sides within the same lane and kind, both timestamps are
positive and identical, the nonblank bodies match byte for byte and known
turn IDs agree. A live occurrence peer takes precedence over this fallback.

## Live text previews

An exact local agent session may opt into Gateway live text previews on its
display socket. The reader validates both identities after binding. Unicode
code point offsets must be contiguous from zero. A gap discards that preview.
The renderer may show the text only alongside the live tail, with ordinary
assistant typography and without message actions. The first real assistant
text replaces it in the same render, even if the canonical clear is lost.
An empty message start or a canonical clear alone cannot remove visible text.
An abort, turn end, disconnect, source change or inactivity retires it.

Preview frames have no cursor, replay, activity, unread, transcript, recording,
copy or cache semantics. Gateways without this optional stream continue
delivering the ordinary transcript.
