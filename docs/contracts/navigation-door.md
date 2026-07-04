# Navigation Door Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored oscar · cara cross-review standing
Tracker row: L2 in `internal/trackers/missing-contracts-hunt.md`
Reference implementation of the pattern: `internal/design/header-contract.md`
Evidence: `internal/msg/liv/contract-enforcement-audit.md` row 4
> **Tracker** · row L2 · stage: **🟩 ENFORCED** · spec: oscar · build: percy
> 🟩 ENFORCED — branded NavProvenance + closed exemption set; main-region materialization door wired
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — what owns this seam

A new **nav-door gate** layered on the EXISTING navigation primitive, not a new
navigation system. `Navigation` (`NavigationProvider.tsx:47`: `to` / `record` /
`reconcile` / `back` / `forward`) stays the sole canonical record path.
`ViewRef` (`viewRef.ts:14`, primitive-only, structurally comparable) stays the
address type. The gate closes the bypass: every main-view-mutating surface open
MUST carry nav provenance — it routes through `navigation.to`/`record`/`reconcile`
OR declares itself nav-exempt (the marketplace `record`-without-`to` pattern). The
layout port main-region materialization paths (`layout.openSurface`,
`layout.replaceRegionSurface`, and reducer-owned derived materializations) are
nav-provenance-gated; non-main region writes (companion panes, docks) are out
of scope here (claimed by L4).

## 1. The derived record

```ts
declare const NAV_BRAND: unique symbol;
type BrandedNavProvenance = { readonly [NAV_BRAND]: true };

/** Provenance stamp a main-writing open carries. Minted, never hand-set by callers. */
export type NavProvenance =
  | { kind: "direct" }
  | ({ kind: "nav-driven"; op: "to" | "record" | "reconcile" } & BrandedNavProvenance)
  | ({ kind: "exempt"; reason: "marketplace-self-materialize" | "layout-bootstrap" | "reducer-structural" } & BrandedNavProvenance);

export function markNavDriven(op: "to" | "record" | "reconcile"): NavProvenance;
export const EXEMPT_LAYOUT_BOOTSTRAP: NavProvenance;
export const EXEMPT_MARKETPLACE_SELF_MATERIALIZE: NavProvenance;
export const EXEMPT_REDUCER_STRUCTURAL: NavProvenance;
```

The gate is not a render record (unlike the header contract); it is a
**registration + call-site guard**. `NAV_BRAND` is module-private; external
callers cannot mint accepted `nav-driven` or `exempt` values by structural
typing. The derived artifact is the decision the door makes: ALLOW (branded
nav-driven or one of the two branded exemptions) or REJECT (direct/forged
provenance, with a hard error naming the required fix).

## 2. Derivation rules

Inputs: the calling context (which API is being invoked) + the target region +
the active `ViewRef`.

- `navigation.to(ref)` / `navigation.record(ref)` / `navigation.reconcile()` →
  `markNavDriven("to" | "record" | "reconcile")` (ALLOW; these ARE the door).
- `layout.openSurface(input)` / `layout.replaceRegionSurface("main", input)`
  writing the **main** region from anywhere except the NavigationProvider
  internals or reducer-owned structural restore paths → the door checks for a
  nav-provenance capability on the call: branded nav-driven/exempt present →
  ALLOW; absent or forged → REJECT with the exact fix. `openSurface` also
  asserts before dedupe/refresh so an existing main surface cannot be silently
  refreshed without provenance.
- Non-main region writes (`right`/`left`/`bottom` companion panes, docks) →
  ALLOW without provenance (out of scope; L4).
- Marketplace self-materialize (manages its own tab state, calls `record` not
  `to`) → `exempt: marketplace-self-materialize`. Bootstrap (initial layout
  hydration) → `exempt: layout-bootstrap`. Reducer-owned structural
  materializations that transform an already-authorized main layout →
  `exempt: reducer-structural`. All exemptions are ENUMERATED and
  capability-scoped, not escape-hatches.

### The canonical-vs-bypass split (pinned, not implicit)

- **History-recording opens are CANONICAL**: they go through `Navigation`. The
  nav head (`navHeadInvariant.ts:18`) is the post-condition.
- **Direct layout writes are BYPASSES** (today: `ActionBoardRail.tsx:309`
  `contract.capabilities.layout.openSurface(input)`,
  `ProjectWikiSurface.tsx:541`): the surface materializes WITHOUT recording,
  so `assertNavHeadMatchesView` fires (dev-only) and Back/Forward desync from
  the live main view. The door makes these impossible-to-EXPRESS by closing
  `layout.openSurface` to nav-provenance carriers.

## 3. Invariants (testable statements — each becomes a conformance test)

- **I1 canonical-carries-head**: after `navigation.to(ref)`, the nav history
  head equals `ref` (`viewRefEquals`) and `assertNavHeadMatchesView` is silent.
- **I2 bypass-rejected**: a direct `layout.openSurface({ region:"main", ... })`
  or `layout.replaceRegionSurface("main", ...)` without nav provenance throws
  at the door (TEST mode) / logs a hard violation (DEV) — it never produces a
  main view. Regression fixtures:
  `ActionBoardRail.tsx:309` + `ProjectWikiSurface.tsx:541` patterns.
- **I3 exempt-enumerated**: the only ALLOWED non-`navigation` main writes are the
  two enumerated exemptions; any other source is a gate error.
- **I4 back-forward-roundtrip**: a main change made through the door round-trips
  through Back then Forward to the same `ViewRef` (kills the desync class).
- **I5 dev-invariant-promoted**: `assertNavHeadMatchesView` today is DEV/test-only
  (`navHeadInvariant.ts:14-16`). With the door in place the equivalent check is a
  REGISTRATION/call-site gate (fail-loud at the door, not a render-time assert).

Hard-error gate location: a nav-door assert in the layout port's main
materialization path (registration-time for declared open-input consumers;
call-time for the raw port), shaped like `assertNavProvenance(target, callContext)` in
`conformanceGate.ts` (sibling of `assertSurfaceDeclaresHeaderInset`).

## 4. Silent-violation mode this kills

The class: **main-view changes that bypass navigation history.** A surface
materializes via direct `layout.openSurface`; Back/Forward no longer return to
it (or skip past it); `assertNavHeadMatchesView` catches it only in DEV and only
after the fact. Historical incident: the nav-invariant crash fix that motivated
`navHeadInvariant.ts` — and the live Action Board / Project Wiki self-open paths
that still bypass today (`ActionBoardRail.tsx:309`, `ProjectWikiSurface.tsx:541`).
Same family as C8 (open-input smuggling contribution-truth fields): here the
smuggled truth is "this open belongs in history."

## 5. Out of scope

- Non-main region writes + split/dock/float claims (→ L4).
- The takeover/exit lifecycle (already contracted: `assertWorkbenchViewHasExit`).
- Market internals beyond the `record`-without-`to` exemption.
- Wire/backend nav doors (→ L8 door-symmetry).

## 6. Post-ratification rulings (recorded at merge, liv 2026-07-04)

- **Structural-path exemption reading — RATIFIED (cara), follow-up closed.**
  The reducer stamps `EXEMPT_REDUCER_STRUCTURAL` on three reducer-owned
  structural paths when the
  caller passes no provenance: `convertSurface` (in-place kind conversion),
  `splitSurface`, and `closeSurface`'s replace-with-empty-chat. Deciding
  evidence: the extension-facing `LayoutCapability`
  (`src/ui/workbench/contracts/types.ts`) exposes ONLY
  `openSurface`/`updateSurfaceParams`/`focusSurface` — the exempted paths are
  not expressible from extension code at the type level, so the widened
  reading cannot become an extension escape. These paths transform an
  already-authorized main layout; navigation enters only through the doors
  that assert.
- **Tracked follow-up (non-blocking) — CLOSED (percy, 2026-07-05):** the
  structural reducer paths now use the named `EXEMPT_REDUCER_STRUCTURAL`
  constant; `EXEMPT_LAYOUT_BOOTSTRAP` is reserved for initial layout
  bootstrap.
- **Gate record:** liv probes 3/3 decisive on merge head `c7dbc3a`
  (forge-resistance brand knockout → exactly the 2 forged tests red;
  closed-set `markExempt` injection → exactly the structural test red;
  door-disable at both reducer call sites → exactly the 2 I2 wiring tests
  red). The door-disable probe FAILED on the first head (zero wiring
  conformance coverage — the door could be silently unwired); closed by the
  I2 wiring-conformance tests in
  `src/ui/workbench/protocol/__tests__/layoutReducer.test.ts`.
