# BACKLOG — Nexus UI / PACT synchronization separation

**Status:** BACKLOG — approved direction, not implemented or scheduled.
**Scope:** Nexus-backed Lens conversations only.
**Current contract:** [PACT viewport stream](../contracts/pact-viewport-stream.md).

## Decision

PACT must become a background persistence and indexing consumer of Nexus
events, never a prerequisite for rendering or operating the Nexus UI.

For a Nexus-backed conversation, Gateway durable history plus the live Nexus
event stream is the canonical event source. The visible UI and the PACTBIN2
synchronizer are independent consumers with independent cursors:

```text
                    +--> UI consumer
Nexus events -------+    bounded REST frame + WebSocket tail
                    |
                    +--> PACT sync worker
                         durable REST backfill + WebSocket tail
```

- `uiCursor` records the last event reconciled into the disposable visible
  projection.
- `pactCursor` records the last event durably committed into PACTBIN2.
- Neither consumer waits for, advances, or repairs the other consumer's
  cursor.

This is a scoped successor to C28 for Nexus-backed lanes. It does not change
Egregore's ownership of native runtime PACT or make a Lens UI cache into
context truth.

## Current state verified on main (2026-07-22)

The current implementation is only partially isolated:

1. `ObserveReader` serves both the visible transcript and `PactRecorder`.
   The recorder's durable cursor seeds that shared socket's `afterId`.
2. PACT writes already run in a child process, so `seal_staged` and file I/O
   do not hold the Lens backend's GIL. The recorder sidecar advances its cursor
   only after accepted rows are committed.
3. The renderer starts `observe_tail` and `session_transcript` concurrently,
   but `hydrateLatestSessionPage()` waits for `Promise.allSettled([pact,
   observe])` before seeding the visible lane. A slow PACT read can therefore
   delay first paint even when the Nexus tail is ready.
4. Older session history is currently exposed to the plugin UI through
   `session_transcript`, which reads the plugin's PACTBIN2 projection. There is
   no UI fallback to bounded Gateway durable history while PACT catches up.
5. Every recorder commit emits `nexus:pact` into the renderer. Runtime and
   agent-brief consumers use that event to invalidate/refetch PACT-backed
   projections, so recorder progress can still cause React work.
6. There is no dedicated PACT backfill worker. Typed Nexus replay gaps exist,
   but recorder recovery still rides the shared observe path rather than a
   durable REST backfill followed by an independent socket resume.
7. The claimed `historyTurns=0` mitigation is **not present on main**. A
   cursor-less shared reader currently requests `historyTurns=20`; when a
   durable recorder cursor exists it sends `afterId` and omits
   `historyTurns`. Tail-only recorder subscription remains an implementation
   item in this backlog.

## Required runtime flow

### Lens open / lane mount

1. UI fetches one bounded newest Gateway history frame.
2. UI opens or resumes its WebSocket from `uiCursor` immediately.
3. UI paints without opening PACTBIN2 or waiting for the PACT worker.
4. Lens backend independently starts or resumes PACT synchronization.
5. UI receives only bounded worker state: `synced`, `syncing`, or `degraded`,
   plus optional lag counts/timestamps. Per-row backfill traffic never enters
   Electron or React.

### PACT batch commit

```text
fetch durable Nexus events after pactCursor
  -> append idempotently to PACTBIN2 by stable event id
  -> seal/checkpoint and make the batch durable
  -> atomically publish the new pactCursor
```

If the worker crashes before cursor publication, it resumes from the old
cursor and safely replays the batch. Cursor advancement without the matching
durable PACT checkpoint is forbidden.

### Gap recovery

If Nexus reports that `pactCursor` is outside the WebSocket replay window:

1. mark only PACT sync as `syncing` or `degraded`;
2. request bounded durable history pages from Gateway after `pactCursor`;
3. commit each page with the batch protocol above;
4. obtain the new durable snapshot cursor;
5. reopen the PACT worker socket from that cursor.

The visible transcript, composer, and UI socket remain live throughout.

## History routing

- Current/latest UI always comes from Gateway REST + WebSocket.
- Older pages may come from PACT only when the worker proves that the requested
  range is indexed.
- If the range is not indexed, Lens requests canonical durable history from
  Gateway while PACT continues catching up.
- Rows from both sources must use the same stable event/message identity so a
  later PACT page replaces rather than duplicates an existing Gateway row.

## UI prohibitions

The Nexus UI must never:

- wait for complete PACT hydration before first paint;
- replay an unbounded PACT ledger to show the current conversation;
- write PACT directly;
- stall live output, sending, steering, interruption, or compaction while PACT
  seals or backfills;
- treat PACT failure as Gateway/Nexus communication failure;
- render PACT backfill events or use React/Electron as a synchronization hop.

## Implementation slices

1. **Contract revision:** revise C28 for Nexus lanes and freeze a bounded
   Gateway history-frame/cursor contract. Keep native Egregore PACT authority
   unchanged.
2. **UI cutover:** seed current conversations from Gateway durable history and
   live WS only; remove PACT from the lane-mount completion barrier.
3. **Independent worker:** give `PactSyncWorker` its own subscription,
   `pactCursor`, bounded queues, lifecycle, and status projection. Initial
   live subscription is tail-only after REST catch-up.
4. **Durable backfill:** add batched Gateway history reads, typed gap recovery,
   idempotent stable-event append, and checkpoint-before-cursor publication.
5. **History router:** choose PACT only for proven-indexed ranges and Gateway
   otherwise, preserving stable row identity and scroll anchors.
6. **Bounded status projection:** replace per-commit renderer invalidation with
   coalesced worker status and explicit user-requested historical refresh.
7. **Remove the shared-reader coupling:** the UI cursor must never be seeded
   from or advanced by `PactRecorder.cursor()`.

## Acceptance gates

- With the PACT worker paused, crashed, corrupt, or days behind, UI first paint,
  live receive, Send, Steer, Stop, and Compact remain functional and bounded.
- A multi-day backlog catches up in bounded pages without sending its rows to
  the renderer or causing React commits.
- Kill after PACT checkpoint but before cursor publication; restart produces
  zero duplicate PACT rows and advances from the old cursor.
- Force a WS replay gap; worker performs REST backfill and resumes from the new
  cursor while the UI socket remains uninterrupted.
- PACT status transitions are truthful and lane-scoped; one broken lane does
  not degrade another lane or global Nexus connectivity.
- Older history is available from Gateway before indexing completes and from
  PACT afterward with identical stable row IDs and no visible duplication.
- Memory, batch size, retry cadence, and retained worker status are bounded.

## Dependencies / open contract decisions

- Gateway must expose a bounded durable session-history frame with an opaque,
  restart-stable cursor suitable for both UI paging and worker backfill. The
  volatile WS replay ring alone is insufficient.
- Decide whether `pactCursor` is embedded in the PACT checkpoint or published
  in a separately fsynced sidecar. Either shape must preserve
  checkpoint-before-cursor crash semantics.
- Define how Lens proves that a requested historical range is fully indexed
  before routing that page to PACT.
