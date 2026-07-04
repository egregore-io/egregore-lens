# Contracts → prod-ready burn-down

> Prod-ready = every load-bearing row 🟩 ENFORCED (definition + hard gate +
> conformance tests live on main) AND the gate suite runs in CI, not on-demand.
> Companion to `00-index.md` (the registry). Same maintenance law: status
> changes update this file in the same commit. Curators: liv + cara.

**Snapshot 2026-07-04 (post L2 nav-door gate):**

| Bucket | Count | Rows |
|---|---|---|
| 🟩 ENFORCED (done) | **18 of 18** | C1 rehydration · C2 failure-surfacing · C3 render-registry · C4 wire-naming · C5 design-tokens · C6 gateway-resolution · C8 open-input · C9 adapter · C10 lane-purity · C11 composer-attachments · C12 wire-fixture · L1 titlebar · L2 nav-door · L3 footer · L4 tiling/claims · L5 lifecycle · L6 rail-composition · (+header H0) |
| 🟠 gate IN BUILD (owner active now) | **0** | — |
| 🟦 DEFINED, gate build QUEUED | **2** | L7 overlay-host + L8 door-symmetry (oscar, after L2) |
· 18/18 defined (definitions are BINDING — violations are bugs even before
gates land). All 12 liv-gated on main: full suite 219 files / 1140 tests
green, tsc clean, style audit in test:ci, sessions pytest 68/68 (uv);
mutation probes decisive on C1/C2/C5/C11, kill-test on C6, pixel-identical
wire boots on L1/L3/header.**

## Critical path to "prod-ready"

1. **The remaining in-flight gate landed** (L2) — the pattern is proven across
   L1/L3/L5 and the C1/C9/C12 gates.
2. **CI-ization — ✅ DONE (liv)** — `test:ci` now runs the FULL gate
   compound: tsc + vitest + style audit + ui-architecture + runtime
   boundary + fallback ledger + plugin schema. The compound's first-script
   exit-1 had been masking the other three scripts (8 never-seen runtime
   boundary violations, a never-run ledger). Pre-existing prime-law
   violations live in closed ratcheted burn-down lists (new violations
   fail; fixed entries must be deleted; lists only shrink): 11 in
   check-ui-architecture.mjs, 6 in check-runtime-boundary.mjs, ledger
   baseline 8. Burn-down of those 17 lines = Wave-2-flavored extension
   porting work, tracked but NOT blocking prod-ready.
3. **All load-bearing rows are now all-🟩**. L7/L8 remain defined/queued
   hardening rows, but they are no longer on the 18-row prod-readiness critical
   path.
4. **Wave 2 (builtins→plugins)** is SEPARATE from contract prod-readiness —
   contracts make the kernel safe; Wave 2 ports surfaces onto it. Not
   blocking "operate on stable contracts."

## Risks to the estimate

- check:ui-architecture has PRE-EXISTING failures that must be burned down
  before it can hard-gate (prime-law work, size unknown until triaged).
