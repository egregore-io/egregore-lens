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
6. PACT cursors include stable row identity and sequence. The engine validates
   the anchor against the addressed branch and revision lineage. A missing or
   stale anchor is explicit; it never silently aliases the oldest/newest page.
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
    canonical history.

## Enforcement

- PACTBIN2 engine fixture with more than one page: newest, repeated `before`,
  incremental `after`, branch isolation, stale/missing anchor, and bounded
  indexed-read counters.
- Lens viewport-store tests: A→B→A reuse, no blank cached re-entry, stable-id
  redraw dedupe, cursor singleflight/no-progress blocking, lane isolation, and
  bounded eviction.
- Main and durable-child chat contract tests expose runtime-owned pagination;
  ephemeral children perform no PACT read.
- Nexus tests preserve previously loaded history across commits and fetch only
  `after` rows while continuing `before` from the oldest settled cursor.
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
