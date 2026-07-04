# Lens Contracts — the registry

**This document is the basis for all of Lens's contracts** (Earl's mandate,
egregore-lens-contgracts, 2026-07-05). The operator and every lead OPERATE on
the assumption that main behaves according to the contracts listed here.

**THE PRIME LAW (Earl, 2026-07-05):** extensions NEVER touch core code and
must operate independently. An extension may manipulate core behavior ONLY
through its own declared contracts (manifest contributions + the ctx door +
registered renderers/seats). The inverse binds core equally: core code never
names a specific extension — it exposes contract seats extensions fill.
Both directions are enforced, not conventional:
- extension→core: the plugin gate (declared↔bound, capability-gated ctx,
  auto-namespaced backend) + `npm run check:ui-architecture` import-boundary
  audit (currently failing = open violations; fixing + promoting it to a
  hard gate is row E3/L8 work).
- core→extension: no extension id, render kind, or behavior branch in
  `src/` outside registries (the #33 `channel_message` precedent: found in
  core, evicted to `plugins/lens.nexus/`).
- failure isolation: an extension failure is ISOLATED and LOUD — it can
  never take the kernel or a sibling down (per-plugin failure isolation,
  plugin-system plan).
- door symmetry: core honors the same doors it imposes on extensions —
  `docs/contracts/door-symmetry.md` (L8, ratified).
Every contract row below is subordinate to this law.

**Operating rules:**
1. Any observed behavior that violates a listed contract is a BUG, filed
   against the contract row — never "just how it works".
2. Any commit that lands, changes, or implements a contract **updates this
   index in the SAME commit**. A stale index is itself a contract violation.
3. New load-bearing seams get a contract BEFORE they ship (definition first;
   gate per the plugin-system plan's enforcement law: at registration,
   fail-safe, never at render).
4. Curators: liv (surface plane + gate) and cara (backend/sidecar/manifest
   planes + port line). Cross-review: cara ratifies L-rows, liv ratifies
   C-rows. Parent plan: `internal/plans/lens-plugin-system.md` (kernel bet,
   six gate invariants, waves). Evidence tracker:
   `internal/trackers/missing-contracts-hunt.md`.


**Prod-readiness burn-down:** `PROD-READINESS.md` (same dir) — the
distance-to-all-🟩 view, same maintenance law.

**Status legend:**
🟩 ENFORCED on main (definition + gate/tests live) ·
🟦 DEFINED (spec ratified; gate pending — the definition is still binding:
violations are bugs) · 🟠 IN BUILD · 🔴 SPEC IN PROGRESS

Reference implementation of the pattern: the **header contract**
(spec → cross-review → ratify → build → conformance tests + pixel gate).

## Enforced on main 🟩

| Contract | Definition | Enforcement (code + tests) |
|---|---|---|
| Header seating/title/side-strip | `internal/design/header-contract.md` (I1–I8) | `buildHeaderContract.ts` + tests; both-door gate `assertHeaderRightControlsMainSurface` |
| Chrome geometry (insets/widths) | code-as-spec | `buildChromeContract.ts` |
| Rail region/nesting/placement | superpowers specs 2026-06-23 | `buildRailContract` / `buildRailNestingContract` / `buildRailPlacementContract` + tests |
| Region claims (exclusive/shared) | tiling protocol | `SurfaceRegionClaim` + conformance gates |
| Region exits | plan §escapability | `assertWorkbenchViewHasExit` (registration hard-error) |
| headerInset resolve-from-source | superpowers 2026-06-22 | `assertSurfaceDeclaresHeaderInset` |
| Window placement/composition | superpowers 2026-06-23 | `buildWindowPlacementContract` / `buildWindowCompositionContract` + tests |
| Takeover rail + Back-to-chat suppression | presentation:chat | invariant tests (instance + contribution paths) |
| Detachable surfaces | contribution flag | gate-checked |
| View slot locks | views protocol | `viewSlotPolicies` + header I4 |
| ViewRef address space + restorableParams | `viewRef.ts` (typed, fail-closed) | type-level + `restorableParams.ts` tests |
| Nav head invariant | record-at-navigation | `navHeadInvariant` (DEV assert, test-mode throw) |
| ChatContract | `buildChatContract` | contract type + adapter tests |
| Titlebar chip | `docs/contracts/titlebar-chip.md` (I1–I7) | `buildTitlebarContract.ts` + tests; `TitleBar` consumes `TitlebarContract` only |
| Presentation (conversation/thread) | workbench contracts types | typed + invariant tests |
| Row-renderer registration | #33 registry | `registerChatRowRenderer` + declared↔bound gate |
| Plugin manifest schema | `internal/design/plugin-contracts-v1.md` | generated shared schema, extra=forbid BOTH sides (P1-6/P1-9) |
| Plugin activation cross-check | plugin gate | per-plugin fail-loud, declared↔bound both directions |
| Sidecar lifecycle state machine | contract §4 | `sidecar.py` supervisor (single-instance adoption: 🟠 see below) |
| Projection/stream schema | `pact.projection.v1` / `pact.stream.v1` | versioned + engine-pinned (piper's lane) |
| Tiling / slot locks / regionClaim (was L4) | tiling protocol + views | FLIPPED 🟢 by liv's enforcement audit 2026-07-05 (`/home/user/Projects/egregore-lens/internal/msg/liv/contract-enforcement-audit.md` row 7): typed source `src/ui/workbench/protocol/tiling.ts` + registry/resolver + gates `conformanceGate.ts:84`, `layoutReducer.ts:397`, `viewSlotLocks.ts:65` + tests |

## In definition / in build (the 2026-07-05 push — ALL defined this pass)

| Row | Contract | Owner | Status | Target file |
|---|---|---|---|---|
| C1 | SurfaceInstance rehydration/backfill schema | percy | 🟩 ENFORCED — `/home/user/Projects/egregore-lens/src/stores/workbench/layout/surfaceRehydrationSchema.ts` + drift/backfill gates | `/home/user/Projects/egregore-lens/docs/contracts/surface-rehydration.md` |
| C2 | Silent-failure surfacing (catch-site gate) | ellie | 🟦 DEFINED (ratified liv + countersigned cara 2026-07-04) — exemption-record design; toast-alone insufficient for visible content (#34 law) | `docs/contracts/failure-surfacing.md` |
| C3 | Chat row-renderer registry boundary (incl. height estimation) | cara | 🟦 DEFINED (ratified liv 2026-07-04) — height-estimation boundary pinned | `docs/contracts/chat-row-renderer-registry.md` |
| C4 | Wire command naming `<domain>.*` hard gate | liv+cara | 🟦 DEFINED (ratified liv + countersigned cara 2026-07-04); gate build: liv — landing note: the one live bare FE call (tauriCommands.ts:394) fixes WITH the gate, same commit | `docs/contracts/wire-naming.md` |
| C5 | Design-token binding (DS ↔ app) | ellie | 🟦 DEFINED (ratified liv + countersigned cara 2026-07-04) — one typed token registry; audit script can no longer diverge | `docs/contracts/design-token-binding.md` |
| C6 | Gateway/sidecar resolution | cara | 🟦 DEFINED (ratified liv 2026-07-04) · gate 🟠 IN BUILD on cara/gateway-resolution — reference pattern for discovered-service seams | `docs/contracts/gateway-resolution.md` |
| C8 | Open-input vs contribution-truth audit | cara | 🟦 DEFINED (ratified liv 2026-07-04) — exhaustiveness family with C1/C9 | `docs/contracts/surface-open-input.md` |
| C9 | Extension→pane adapter completeness | percy | 🟩 ENFORCED — `/home/user/Projects/egregore-lens/src/stores/extensions/extensionPaneAdapterContract.ts` + forwarding fixtures | `/home/user/Projects/egregore-lens/docs/contracts/extension-pane-adapter.md` |
| C10 | Session-lane purity | cara | 🟦 DEFINED (ratified liv 2026-07-04) — prime-law generic: built-in-set membership | `docs/contracts/session-lane-purity.md` |
| C11 | Composer attachment core | ellie | 🟦 DEFINED (ratified liv + countersigned cara 2026-07-04) — B/E/F bug-family turned law: onSubmit second-arg, restore-on-failure, revoke-once | `docs/contracts/composer-attachments.md` |
| C12 | Wire snapshot fixture schema | percy | 🟩 ENFORCED — shared schema consumed by producer/resolver + fixture validation gate | `/home/user/Projects/egregore-lens/docs/contracts/wire-snapshot-fixture.md` |
| L1 | Titlebar chip | beatrice | 🟦 DEFINED (ratified liv 2026-07-04); build: buildTitlebarContract + TitleBar prop-shape gate | `docs/contracts/titlebar-chip.md` |
| L2 | Navigation door provenance | oscar | 🟦 DEFINED (ratified liv 2026-07-04) — nav-door gate; bypass fixtures ActionBoardRail:309/ProjectWiki:541 | `docs/contracts/navigation-door.md` |
| L3 | Footer/status-bar seating | beatrice | 🟦 DEFINED (ratified liv 2026-07-04); build: buildFooterStatusContract + ChatPanel slot removal | `docs/contracts/footer-seating.md` |
| L5 | Session lifecycle verbs (reserve/branch/rewind/fork) | wren | 🟦 DEFINED + resolver LANDED (I4/I5 implemented: RH4 rewind_targets-first with traces fallback, integer at/before targets, loud null reasons, first_seen forbidden-and-absent; liv ground-truth gate: user 0→1, assistant 1→2 exact) | `docs/contracts/session-lifecycle.md` |
| L6 | Rail composition (band order + seating) | cara | 🟦 DEFINED (ratified liv 2026-07-04) — ordered band record; header-I1 analog for the rail | `docs/contracts/rail-composition.md` |
| L7 | Overlay host (modal/toast layering) | oscar | 🟦 DEFINED (ratified liv 2026-07-04) — single-mount authority; direct createPortal bypasses killed | `docs/contracts/overlay-host.md` |
| L8 | Extension-host door symmetry (native vs plugin) | oscar | 🟦 DEFINED (ratified liv 2026-07-04) — native honors plugin-plane rules or enumerated exemption; adds ctx.nav declared-id gate | `docs/contracts/door-symmetry.md` |

## Update log

- 2026-07-05 — index created (cara); definitions push mobilized, both lanes.
- 2026-07-05 — L4 tiling/claims FLIPPED to enforced (liv's audit, row 7);
  removed from the definitions push.
- 2026-07-04 — L5 session lifecycle DRAFT added (wren): reserve/resolve/rewind
  states, target provenance, and half-created fork failure invariant.
- 2026-07-04 — L5 build started (wren): native PACT target resolver implements
  I4/I5 via `pact.rewind_targets.v1` feature-detect + trace fallback.
- 2026-07-05 — C4 wire-naming RATIFIED (first of the push): spec at
  `/home/user/Projects/egregore-lens/docs/contracts/wire-naming.md`.
- 2026-07-05 — C1/C9/C12 DRAFT definitions posted by percy at
  `/home/user/Projects/egregore-lens/docs/contracts/surface-rehydration.md`,
  `/home/user/Projects/egregore-lens/docs/contracts/extension-pane-adapter.md`,
  and `/home/user/Projects/egregore-lens/docs/contracts/wire-snapshot-fixture.md`.
- 2026-07-05 — C12 tightened per cara: `/home/user/Projects/egregore-lens/docs/contracts/wire-snapshot-fixture.md`
  now requires `identity` in every fixture and forbids consumer fallback shims.
- 2026-07-04 — C1 gate enforced by `/home/user/Projects/egregore-lens/src/stores/workbench/layout/surfaceRehydrationSchema.ts`
  and `/home/user/Projects/egregore-lens/src/stores/workbench/layout/__tests__/layoutPersistence.test.ts`.
- 2026-07-04 — C9 gate enforced by `/home/user/Projects/egregore-lens/src/stores/extensions/extensionPaneAdapterContract.ts`
  and `/home/user/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.test.tsx`.
- 2026-07-04 — C12 gate enforced by `/home/user/Projects/egregore-lens/src/testing/wire/wireSnapshotSchema.ts`,
  `/home/user/Projects/egregore-lens/src/testing/wire/wireSnapshot.schema.json`,
  `/home/user/Projects/egregore-lens/src/testing/wire/snapshot.test.ts`,
  and `/home/user/Projects/egregore-lens/scripts/nexus-wire-snapshot.mjs`.
