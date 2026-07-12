# Durable Harness Queue (C26)

**Status:** 🟦 DEFINED · **Authority:** Earl, 2026-07-11 · **Scope:** every
Nexus/Egregore harness lane exposed through Lens

Lens renders and controls a durable runtime queue. It never creates a second,
client-only queue for a harness lane. The daemon/session runner is the sole
queue authority; React state is an optimistic, rebuildable projection.

## Canonical state machine

```text
Draft → submit → staged
                  ├─ Redirect now → sending → redirected / started / failed
                  └─ Queue → saving → queued → claimed → started → completed
                                              ├─ cancel
                                              ├─ edit
                                              ├─ reorder
                                              └─ redirect_now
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
  resumes after that sequence.
- **I4 — Subscribe on mount.** A lane subscribes and hydrates when it mounts.
  Posting is never what starts observation.
- **I5 — Optimistic reconciliation.** Draft submission renders immediately in
  the durable queue projection, then reconciles by `clientMessageId` to the
  durable `commandId` receipt and subsequent transition facts. A rejection
  remains visible and editable.
- **I6 — Atomic redirect.** `redirect_now` is one server operation. It removes
  a still-queued command and redirects the active lane atomically, or does
  neither. Lens must never compose cancel + steer/interrupt client-side.
- **I7 — Pending-only mutation.** Edit, reorder, cancel, and promotion require
  the expected queue revision and only apply before claim. Races return the
  current durable state; they never duplicate execution.
- **I8 — Harness neutral.** The queue state machine and wire contract are the
  same for Codex, Claude, OpenCode, Hermes, and future harnesses. Each lane
  advertises `native_steer`, `interrupt_and_send`, or `none`. Codex uses native
  steer when its live transport supports it. OpenCode and other non-steer
  transports may use the daemon's atomic interrupt-and-send adapter. Claude
  advertises only a mode proven safe by its active transport.
- **I9 — Active-turn delivery choice.** Typing stays a local draft and exposes
  no delivery affordance. Submitting during an active redirect-capable turn
  stages that message locally, then exposes the immediate action and **Queue**
  as explicit choices. Lens labels the immediate action **Steer** for
  `native_steer` and **Interrupt & send** for `interrupt_and_send`; it never
  presents the latter as native steering. Without a redirect capability, Queue
  is the only action.
- **I10 — Presence is orthogonal.** `busy` is live, not offline. Busy lanes keep
  their queue, stream, and status subscriptions.
- **I11 — Ownership.** Every operation carries the runtime `sessionId` that owns
  the turn. UI selection or a renamed display label cannot move queue
  authority.
- **I12 — Bounded projection.** Lens keeps a bounded viewport of durable queue
  rows and transition ids. Full command payloads remain in runtime storage;
  reconnect can rebuild the projection.
- **I13 — Accepted receipt wins immediately.** Lens applies a successful queue
  mutation receipt to that same `commandId` before another row action is
  enabled. An accepted `redirect_now` is projected as `mode: "redirect"` and
  becomes read-only; a later stale-revision rejection cannot replace that
  success with a false failure.
- **I14 — Submit-shaped composer.** A busy lane shows Stop until draft or
  attachment intent exists, but typing alone never reveals Queue/Steer.
  Submission creates one local, non-executable staged message and only then
  reveals the delivery choice. Choosing Queue or redirect clears the accepted
  draft immediately, permits only one in-flight submit, and restores the text
  on rejection without overwriting a newer draft.
- **I15 — Queue is not transcript.** `saving`, `queued`, and `claimed` commands
  render only in the queue projection. Queue state never synthesizes a chat
  row, including historical `started`/`completed` ledger entries. Human
  transcript rows come only from canonical WebStream/PACT facts keyed by stable
  `clientMessageId`; a canonical row received before execution is withheld
  until `started`. `failed` and `cancelled` commands never render as sent chat
  bubbles. A queue receipt is durable acceptance, not delivery. `claimed`
  remains an internal runtime lease state and is presented as **Queued**; only
  `started` or `completed` may be presented as **Sent** in the queue affordance.

## Required UI

The auxiliary chat bar renders the durable queue above the composer. Pending
rows expose Edit, Cancel, Reorder, and—when the lane advertises a redirect
mode—the corresponding **Steer now** or **Interrupt & send** action.
Claimed/started rows are read-only. The presentation stays **Queued** through
claim and changes to **Sent** at start; the internal word `claimed` is never
shown to the user. An accepted redirect row is shown as **Steering** and
exposes no further mutation controls.

## Gates

- Duplicate submit/reconnect produces one `commandId` and one execution.
- A queue transition received before hydration wins over the older snapshot.
- Redirect racing claim either redirects once or executes once; never both or
  neither after a reported success. The interrupt-and-send adapter cancels the
  active turn and starts the promoted command inside that same daemon
  transaction.
- Every harness passes the same queue contract suite; steer-specific cases are
  capability-gated.
- A busy lane remains subscribed and renders `busy` while queue transitions
  continue.
- Unmount/remount rehydrates server queue state with no client residue.
- Double-clicking one row action emits one mutation. Its successful receipt is
  visible before controls re-enable, and a stale retry cannot surface a false
  error.
- Empty busy composer shows Stop only. Drafting reveals no delivery choice;
  submitting stages once and reveals Queue/redirect. The chosen accepted action
  clears immediately and a rejected action restores the draft.
- A queued/claimed command is visible in the durable queue and absent from the
  transcript; `started` alone does not fabricate a bubble, a canonical
  WebStream/PACT row appears exactly once once started, and terminal queue
  history without a canonical row stays out of chat.
