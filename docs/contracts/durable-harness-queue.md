# Durable Harness Queue (C26)

**Status:** 🟦 DEFINED · **Authority:** Operator, 2026-07-11 · **Scope:** every
Nexus/Egregore harness lane exposed through Lens

Lens renders and controls a durable runtime queue. It never creates a second,
client-only queue for a harness lane. The daemon/session runner is the sole
queue authority; React state is an optimistic, rebuildable projection.

## Canonical state machine

```text
Draft (local) → Enter → one boundary prompt
                         → saving → queued → claimed → started → completed
                                      ├─ cancel
                                      ├─ edit
                                      ├─ reorder
                                      └─ explicit redirect_now
```

Terminal queue states are `completed`, `failed`, and `cancelled`. `saving` and
`sending` are local presentation states only; every other state is a runtime
fact keyed by stable identity.

## Invariants

- **I1 — One authority.** Queue membership, order, claims, edits, cancellation,
  and terminal state live in the runtime command/session queue. Lens may show a
  draft or an optimistic receipt, but may not retain a separate executable
  queue.
- **I2 — Stable identity.** A queue receipt carries `commandId`,
  `clientMessageId`, `sessionId`, and `state: "queued"`. Retries with the same
  client identity converge on the same durable command.
- **I3 — Ordered live facts.** `queued`, `claimed`, `started`, `completed`,
  `failed`, and `cancelled` transitions are pushed over the lane WebSocket with
  a monotonic sequence. Reconnect hydrates the current non-terminal queue and
  resumes after that sequence. The observer binding is
  `(agentId, sessionId, gateway)`; a runtime-session or gateway change replaces
  the old socket, and the mount-time daemon snapshot replaces stale queue rows.
  Command facts reconcile by their own sequence, not solely the lane cursor:
  a receipt for B cannot discard an older but still-new update for A. Snapshot
  membership is a bounded viewport, not terminal proof. Equal snapshots can
  repair membership; a newer command fact survives an older snapshot item.
  Queue sequence does not version native activity. Local unsequenced errors
  cannot overwrite retained sequenced durable command evidence.
  An observation read captures a lane-local freshness fence before it starts.
  A later explicit activity event invalidates that read even when its Boolean
  value is unchanged; discarded/rebound lanes invalidate it as well. History
  loading and queue payloads cannot bypass this fence. An absent activity field
  is not an idle event. This is projection ordering, not native admission proof.
  Adapter observations carry an exact session, an opaque binding owner and an
  evidence revision when available. Compare revisions only within one owner;
  replacement ownership comes from a current captured read/connection, not lexical
  ordering. An equal conflicting observation cannot establish idle. Queue facts
  and activity refresh independently, including empty transition pages.
- **I4 — Subscribe on mount.** A lane subscribes and hydrates when it mounts.
  Posting is never what starts observation.
- **I5 — Optimistic reconciliation.** An explicit Queue submission renders
  immediately in the durable queue projection, then reconciles by
  `clientMessageId` to the durable `commandId` receipt and subsequent
  transition facts. A rejection remains visible and editable.
- **I6 — Atomic durable redirect.** `redirect_now` converts the same pending
  command under one server-side compare-and-set, or changes nothing. The receipt
  proves that durable mutation, not native steering or replacement completion.
  The worker then executes that exact intent and publishes its outcome. Lens
  must never compose cancel + steer/interrupt client-side.
- **I7 — Pending-only mutation.** Edit, reorder, cancel, and promotion require
  the expected queue revision and only apply before claim. Races return the
  current durable state; they never duplicate execution. Dismissing a
  read-only or terminal row is explicitly Lens-owned viewport cleanup, never a
  runtime cancellation claim. Explicit dismissal is persisted for the exact
  authenticated source, Gateway, agent and session; restarting Lens restores
  it without deleting command facts or granting another send. A failed write
  must leave the row visible and surface an error.
  A queue editor closes when runtime facts revoke edit eligibility; Save has
  the same eligibility guard. Opening an editor uses current durable text, but
  remote updates do not overwrite an active editable draft. Failed edits retain
  that draft while still eligible; successful edits close only after settlement.
- **I8 — Harness neutral.** The queue state machine and wire contract are the
  same for Codex, Claude, OpenCode, Hermes, and future harnesses. Each lane
  advertises `native_steer`, `interrupt_and_send`, or `none`. Codex uses native
  steer when its live transport supports it. OpenCode and other non-steer
  transports may use the daemon's atomic interrupt-and-send adapter. Claude
  advertises only a mode proven safe by its active transport.
- **I9 — Runtime-owned delivery; boundary compatibility.** Typing stays a
  local draft. Ordinary Enter submits one `harness.prompt` through the existing
  durable boundary queue, whether the displayed lane is idle, active, or in a
  tool loop. Pushed activity is display information, not native admission
  authority. `native_steer` or `interrupt_and_send` alone authorizes only an
  explicit redirect, never automatic selection of strict steer on Send.
  Future automatic admission requires an exact-session daemon capability and
  a separately verified wire/worker/native path; this compatibility slice
  does not enable it. Lens does not poll on submit or render a pre-send chooser.
  The generic composer `defaultSubmitMode: "submit"` delegates ordinary Send
  to its submit callback while retaining explicit steering. Omission preserves
  other surfaces' existing steer-if-available behavior.
- **I10 — Presence is orthogonal.** `busy` is live, not offline. Busy lanes keep
  their queue, stream, and status subscriptions.
- **I11 — Ownership.** Every operation carries the runtime `sessionId` that owns
  the turn. UI selection or a renamed display label cannot move queue
  authority. A display name alone may locate a lane, but may not reuse an
  observer or authorize a mutation across a runtime-session rollover.
- **I12 — Bounded projection.** Lens keeps a bounded viewport of durable queue
  rows and transition ids. Full command payloads remain in runtime storage;
  reconnect can rebuild the projection.
- **I13 — Accepted receipt wins immediately.** Lens applies a successful queue
  mutation receipt to that same `commandId` before another row action is
  enabled. An accepted `redirect_now` is projected as `mode: "redirect"` and
  becomes read-only; a later stale-revision rejection cannot replace that
  success with a false failure.
  Reorder receipts without a command ID are reconciled by an explicit ordered
  snapshot at or beyond the receipt sequence. An older read cannot confirm the
  reordered viewport. A refresh failure after acceptance is not mutation
  rejection and never triggers an automatic repeat of the accepted mutation.
- **I14 — Submit-shaped composer.** A busy lane shows Stop until draft or
  attachment intent exists. Enter submits exactly once through the ordinary
  submit callback, clears an accepted draft immediately, permits only
  one in-flight submit, and restores the text on rejection without overwriting
  a newer draft. An explicit Steer rejection (`ACTIVE_TURN_REQUIRED`) refreshes
  runtime state and retains the draft; it never silently converts that steer
  into a new prompt. No timeout or uncertain result triggers a second send.
  Pending Send keeps its disabled Send control until settlement; clearing the
  submitted text must not turn a second click into Stop. Stop has its own
  in-flight guard and surfaces rejection without disabling later attempts.
  Pointer and keyboard share availability checks. Successful submission removes
  only its captured attachments; later text, images, and deliberately blank
  drafts remain owned by the next draft, including after rejection.
- **I14a — Uncertainty is not rejection.** A lost acknowledgement can leave the
  original input pending in the transport. Retain its exact client identity and
  frozen payload; do not restore that submitted operation as a fresh-ID retry.
  Preserve any newer draft and attachments. A handled uncertain disposition
  consumes only the captured submission and leaves an inspectable notice, not
  a delivery claim. After a socket send attempt, reconnect only inspects that
  original identity; it does not resend the retained input or steer frame. A validated
  exact terminal receipt retires transport pending, including delivery-uncertain
  failure, but does not establish nonacceptance, model application, or permission
  to retry. Uncertain notices do not auto-dismiss or populate model retryDraft.
  The [Nexus composer `/compact` request](./chat-pane-binding.md#composer-command-catalog)
  uses compaction episodes as its outcome authority. A failed prompt before any
  such episode releases the composer request for explicit retry and keeps its
  original queue evidence available for inspection.
  Inspection is bounded and restart-safe: the plugin backend records the original
  client ID, exact Gateway/agent/session, operation, and text before enqueue in
  its transactional `submission-inspection.sqlite3` journal (128 retained entries,
  at most 1 MiB text each). This is not an execution queue. An auth-tuple digest is
  a private exclusion key only, never public caller authority or UI data; complete
  captured credentials are not stored in this journal. Credential rotation leaves
  old entries non-actionable, even if the human principal is unchanged. Current
  daemon `correlationOwned` proof is mandatory for every recovery. Dismissal never
  sends anything. Full/corrupt/unwritable journal refuses a new local enqueue.
  Missing lookup remains unknown, including a crash after journal write but before
  enqueue. A crash after durable acceptance but before ACK recovers from the same
  original-client-ID read, independent of the bounded queue viewport. Exact
  inspection adds only its selected command; it does not replace the full queue.
  Stable command mapping and operation are checked. For an original prompt whose
  first recovered command is now redirect, current mode alone is insufficient:
  an authenticated immutable `queue/queued` event must prove the same original
  command/client/session, with positive sequence/revision strictly before the
  current owned redirect lookup. Historical `commandKind` is not origin proof.
  The read uses at most eight 500-event pages inside the existing lookup budget;
  missing/pruned/out-of-budget evidence remains uncertain. Historical events
  never enter live snapshot/receipt reducers or dispatch input.
  Accepted queued/claimed/started
  facts prove daemon admission only. A consumer acknowledgement retires only a
  previously proved exact journal mapping; terminal `-32011` remains unresolved.
  Each mounted lane uses seven read-only attempts with 0/1/2/5/10/30/30-second
  delays; reconnect/sign-in and a new submission rearm inspection, never dispatch.
  A new submission during an in-flight empty read retains its wakeup. Each backend read
  has an eight-second lookup budget and two-second per-query bound. SQLite/local
  filesystem operations are synchronous and are not a hard filesystem deadline.
  A persisted per-scope/target cursor rotates bounded reads so early timeouts cannot
  starve later commands. Direct Interrupt & send uses the same journal with operation
  `steer`; known-command queue redirect remains its existing mutation, not a fresh input.
  An owned nonterminal steer read may retire local pending bookkeeping without creating
  a native success receipt. Post-attempt redirect errors are inspection outcomes, not
  automatic draft restoration. Credential-rotated unresolved entries still count toward
  the 128-entry cap; no automatic archival or outcome-resolution UI is provided yet.
  Explicit Dismiss persists only the user's acknowledgement, in the same private
  journal's `queue_dismissal_acks` table, keyed by WHO dismissed: the Gateway and
  the proved local operator (login and whoami: name, project), so it survives
  Lens restarts and the operator token minted on each start. Explicit
  credentials, or an operator whose identity is not proved, keep the narrower
  credential digest, which never matches a proved operator (2026-11-25: the
  credential-keyed `queue_dismissals` table made every dismissed Unconfirmed
  row return on restart; it is no longer read or written). At most 512
  dismissals per viewer, oldest out. The click sends what it acknowledged
  (`unconfirmed` for an Unconfirmed or Reconnecting row, else `other`); a row
  dismissed as unconfirmed shows its real state again once it has real
  evidence (held by the daemon, completed, or failed for certain). Matching is
  for the same submission only: its command id with no conflicting client id,
  or its client id where one side is still the local alias (command id equal to
  the client id); another command reusing a client id, or a command id with
  another client id, is another submission. Inspections and original-ID
  duplicate guards remain intact. Recovery returns only dismissal matches for
  its bounded current viewport and retained inspection selectors, not the
  lifetime ledger, and always says which (never omitted). Client-ID aliases
  hide later mapped rows only with current caller-owned/local correlation.
  The UI shows **Reconnecting** during inspection and retains **Unconfirmed** when
  that budget cannot establish acceptance. A typed local pre-enqueue rejection is
  distinct from generic invoke or post-enqueue failure.
  Unconfirmed errors after enqueue, including HTTP conflict/authentication errors,
  do not prove that a prior attempt was rejected. A generic renderer invoke
  rejection also lacks phase proof: after invocation, retain the original
  operation as unconfirmed rather than assuming the backend never received it.
  Renderer validation before invocation may still reject and restore its draft.
  A failed durable terminal by
  itself is not permission to allocate a fresh retry ID. Correlation requires
  exact session and command identity, or current authenticated-source ownership;
  another caller's matching client ID cannot settle the operation. Replacing
  the authenticated source revokes previously installed caller correlations,
  not just delayed callbacks. Retained queue facts remain inspectable but may
  not hide or settle a new caller's same-client-ID submission.
- **I15 — Queue is not transcript.** Queue state never synthesizes a chat
  row, including historical `started`/`completed` ledger entries. Canonical
  human transcript rows come from WebStream/PACT facts keyed by stable
  `clientMessageId`; without an exact local submission, a canonical row
  received before execution is withheld until `started`. T-606 separately
  projects an exact-lane local Sent bubble from the operator's own submit,
  without writing to canonical history or marking a turn active. Its key and
  position are kept when the canonical echo arrives. Only the matching
  committed harness input (same Gateway, agent, session, client ID and text)
  marks the bubble Delivered. Queue and ambiguous receipt status may decorate
  the same bubble; no fresh send is available to retry an uncertain result.
  When a later fresh Send triggers a retry of an older Stop-interrupted prompt,
  Lens invokes the older retry first but dispatches the fresh prompt without
  awaiting its receipt. A late refusal applies only to the older retry on
  its original source; runtime admission and execution order remain Nexus-owned.
  Failed
  and cancelled commands never become delivered bubbles. `claimed`
  remains an internal runtime lease state and is presented as **Queued**;
  `started` is **Dispatching**, not native acceptance. Only `completed` may be
  presented as **Sent** in the queue affordance, with the adapter's documented
  completion/acceptance boundary rather than an inference-complete promise.
  T-1897: an exact Nexus delivery confirmation on the owning lane supersedes
  stale saving, queued, claimed, started and native-queued projections, including
  replayed operator tray and overflow mirrors. Only Nexus may recover a missing
  ID from verified FIFO and request evidence. Lens never promotes an input on
  session-wide success alone. PACT recording remains final.
  Without that confirmation an owned `completed` command with `nativeQueued: true` stays **Queued** until
  its lane observes a native `user_input` with the exact client message ID and
  text. Lens retains that observation while the command remains in the bounded
  queue projection, including across transcript removal, eviction and reconnect.
  On load and after restart, Lens reconciles unresolved owned `nativeQueued`
  commands against Nexus's committed Gateway `user_input` history (matching exact
  gateway, agent, session, `clientMessageId`, and text across hook, occurrence,
  and processing records) and persists verified delivery proofs per viewer so
  already-delivered rows never linger across restarts or pagination. Waits of
  an hour or more display in hours and minutes (`1h 0m`, `21h 35m`).
  Dismissal filters the status viewport without deleting retained command facts
  used for transcript withholding. Hidden facts still reconcile receipts and
  snapshots; stable client correlation carries dismissal to the durable command
  identity. A later ordered delivery-state fact, not dismissal or snapshot
  omission, may release an existing canonical row. Projection retention remains
  bounded; eviction is not proof of acceptance or an indefinite history guarantee.

## Required UI

The auxiliary chat bar renders the durable queue above the composer. Pending
rows expose Edit, Cancel, Reorder, and—when the lane advertises a redirect
mode—the corresponding **Steer now** or **Interrupt & send** action.
Claimed/started rows are read-only. The presentation stays **Queued** through
claim, changes to **Dispatching** at start and **Sent** at completion when the
adapter reports delivery. A completion reporting native queue admission stays
read-only and follows I15. Its row reads **Queued** with how long it has waited.
While at least one such row is visible, the auxiliary chat bar offers one
**Send queued now** action for the lane. Its tooltip explains that it sends all
messages queued for the agent. The action calls the daemon's `send_now` for the
exact captured Gateway, agent and runtime session. Claude's Ctrl+X Ctrl+S and
agy's Alt+M release all inputs in that native queue. Concurrent requests for the
same exact lane across Lens windows await one result from the Nexus plugin
backend, which sends one command frame. Each row stays Queued until its own
matching native `user_input` arrives. The action is disabled with a reason when
the lane is offline, unbound, has no send-now key, or reports unavailable queue
authority. Lens rechecks the captured binding, available queue authority and
visible native queue evidence at the runtime boundary before invoking the
backend. The internal word `claimed` is never shown to the user.
An accepted redirect row is shown as **Steering** and
exposes no further mutation controls. Every read-only row exposes **Dismiss**
as projection-only cleanup. An ordinary confirmed failed row remains inspectable
for five seconds, then fades and dismisses automatically. Unconfirmed or uncertain
delivery remains inspectable and never auto-dismisses or offers an automatic retry.
If Cancel races a settled command,
Lens refreshes the authoritative daemon snapshot; an absent/non-pending command
is treated as already cancelled instead of producing an error toast.

## Gates

- Duplicate submit/reconnect produces one `commandId` and one execution.
- A queue transition received before hydration wins over the older snapshot.
- Out-of-order updates for different commands, equal-cursor membership repair,
  and non-atomic snapshot header/item ordering preserve per-command truth. A
  zero/unsequenced snapshot cannot wipe established sequenced state. A local
  failure with the same client identity cannot replace a retained durable row.
- Delayed observation/history responses cannot overwrite newer live busy/idle
  facts, including equal-valued events and lane replacement. Missing activity
  fields preserve the prior observation instead of inventing idle.
- Redirect racing claim has one durable winner. Successful promotion does not
  promise a native effect: native failure/uncertainty remains a separate terminal
  outcome. Database mutation and native interrupt-and-send are not one database
  transaction.
- Every harness passes the same queue contract suite; steer-specific cases are
  capability-gated.
- A stale `turn_active: true` followed by native completion before Enter still
  invokes exactly one prompt, no strict steer, interrupt, or submit-time poll.
- Absent, native-steer, and interrupt-and-send redirect capabilities all retain
  boundary prompt behavior until exact daemon auto support is integrated.
- Explicit steering remains strict; configured selection and captured exact
  identity survive the ordinary submit path without downgrade.
- A busy lane remains subscribed and renders `busy` while queue transitions
  continue.
- Unmount/remount rehydrates server queue state with no client residue.
- Runtime-session rollover replaces the old observer, clears its queue
  projection, and prevents a delayed old-session cleanup from stopping the new
  socket.
- A stale Cancel conflict refreshes daemon truth and removes an already-settled
  row without a false-positive toast; a genuinely pending row remains visible.
- Ordinary confirmed failed rows auto-dismiss after their inspection window;
  unconfirmed/uncertain rows do not. Claimed,
  started, failed, and redirected rows can be dismissed locally without
  sending an invalid queue mutation.
- Double-clicking one row action emits one mutation. Its successful receipt is
  visible before controls re-enable, and a stale retry cannot surface a false
  error.
- Multiple visible native-queued rows share one lane action. Concurrent sends
  from different seats for one exact lane share one command frame and result.
  Different lanes dispatch independently. Unavailable queue authority retains
  the rows, disables the action and prevents `send_now` dispatch.
- Empty busy composer shows Stop only. Drafting reveals no delivery chooser;
  Enter submits a boundary prompt regardless of pushed activity. An accepted
  action clears immediately and a rejected action restores the draft.
- While a submit is pending, a second click neither resubmits nor interrupts.
  Duplicate Stop clicks issue one interrupt; rejection is surfaced and retryable.
  Keyboard cannot bypass read-only/not-ready/disabled controls. Submission cleanup
  preserves attachments and blank/whitespace edits made for the next draft.
- A queued/claimed command is visible in the durable queue and absent from the
  transcript; `started` alone does not fabricate a bubble, a canonical
  WebStream/PACT row appears exactly once once started, and terminal queue
  history without a canonical row stays out of chat.
