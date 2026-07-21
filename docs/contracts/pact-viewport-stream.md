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

The cache is never written to IndexedDB, SQLite, session metadata, or model
context. Losing the cache may cost a bounded cold read; it may not lose data.

## Invariants

1. PACT is the only durable row authority. WebStream/AG-UI events are live
   overlays and invalidation hints; Lens viewport rows are rebuildable shadows.
2. Every durable lane has an isolated cache key containing `session_id`, the
   exact `agent_id`/branch (or main-lane null), and stream mode. Rows, cursors,
   failures, and in-flight requests never cross keys.
3. A cold lane requests one bounded newest window. It never requests an
   anchorless full transcript.
4. A warm lane renders cached rows without a blank frame. Refresh and reconnect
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
15. Every successful bounded latest-page read replaces settled WebStream rows
    absent from that canonical page. Rows changed while the read was in flight
    and open live rows survive the merge; `before`/`after` pagination remains
    additive. If the PACT read fails, Lens retains the last verified viewport.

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
  only after the replacement PACT page succeeds. A cold/latest hydrate evicts a
  settled same-session replay row absent from PACT while retaining a concurrent
  open row.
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

## Successor backlog

[Nexus UI / PACT synchronization separation](../plans/nexus-pact-background-sync-backlog.md)
records the approved next boundary for Nexus-backed lanes: Gateway durable
history and live events feed the UI directly while an independent worker
backfills PACTBIN2 with its own durable cursor. Until that successor contract
is implemented and ratified, the invariants above describe current behavior.
