# Contracts → prod-ready burn-down

> Prod-ready = every load-bearing row 🟩 ENFORCED (definition + hard gate +
> conformance tests live on main) AND the gate suite runs in CI, not on-demand.
> Companion to `00-index.md` (the registry). Same maintenance law: status
> changes update this file in the same commit. Curators: liv + cara.

**Snapshot 2026-07-04 (post C2/C5/C11 + L5 merges):**

| Bucket | Count | Rows |
|---|---|---|
| 🟩 ENFORCED (done) | **16 of 18** | C1 rehydration · C2 failure-surfacing · C3 render-registry · C4 wire-naming · C5 design-tokens · C6 gateway-resolution · C8 open-input · C9 adapter · C10 lane-purity · C11 composer-attachments · C12 wire-fixture · L1 titlebar · L3 footer · L4 tiling/claims · L5 lifecycle · (+header H0) |
| 🟠 gate IN BUILD (owner active now) | **2** | L2 nav-door (oscar, rebuild) · L6 rail-composition (beatrice) |
| 🟦 DEFINED, gate build QUEUED | **2** | L7 overlay-host + L8 door-symmetry (oscar, after L2) |
| Pre-existing enforced inventory | 19 seams | see `00-index.md` §Enforced |

**% toward prod-ready (hunt rows): 16/18 enforced · 18/18 enforced-or-in-build
· 18/18 defined (definitions are BINDING — violations are bugs even before
gates land). All 12 liv-gated on main: full suite 219 files / 1140 tests
green, tsc clean, style audit in test:ci, sessions pytest 68/68 (uv);
mutation probes decisive on C1/C2/C5/C11, kill-test on C6, pixel-identical
wire boots on L1/L3/header.**

## Critical path to "prod-ready"

1. **The remaining in-flight gate lands** (L2) — the pattern is proven
   across L1/L3/L5 and the C1/C9/C12 gates.
2. **CI-ization** — the conformance suite + `check:ui-architecture`
   (prime-law boundary audit, currently failing = open violations) + style
   audit move into the CI command. Suite exit-code masking already fixed.
   Owner: liv, after C4's gate.
3. **The queued 6** — observed throughput now ~6 gates/day across lanes
   (percy did six today). At current staffing (percy free + beatrice free +
   oscar on L2 + cara part-time): **~1 working day to all-🟩**, dominated
   by cara's C3/C8/C10/L6 lane.
4. **Wave 2 (builtins→plugins)** is SEPARATE from contract prod-readiness —
   contracts make the kernel safe; Wave 2 ports surfaces onto it. Not
   blocking "operate on stable contracts."

## Risks to the estimate

- oscar's L2 is a rebuild (data loss); test file survived so ~half-day.
- check:ui-architecture has PRE-EXISTING failures that must be burned down
  before it can hard-gate (prime-law work, size unknown until triaged).
