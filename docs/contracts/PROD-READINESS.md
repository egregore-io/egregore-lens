# Contracts → prod-ready burn-down

> Prod-ready = every load-bearing row 🟩 ENFORCED (definition + hard gate +
> conformance tests live on main) AND the gate suite runs in CI, not on-demand.
> Companion to `00-index.md` (the registry). Same maintenance law: status
> changes update this file in the same commit. Curators: liv + cara.

**Snapshot 2026-07-04 evening:**

| Bucket | Count | Rows |
|---|---|---|
| 🟩 ENFORCED (done) | **8 of 18** | C1 rehydration · C6 gateway-resolution · C9 adapter · C12 wire-fixture · L1 titlebar · L3 footer · L4 tiling/claims · L5 lifecycle |
| 🟠 gate IN BUILD (owner active now) | **1** | L2 nav-door (oscar, rebuild) |
| 🟦 DEFINED, gate build QUEUED | **9** | C4 wire-naming (liv) · C2/C5/C11 (ellie's — paused by her loan; percy overflow) · C3/C8/C10/L6 (cara's lane) · L7 overlay-host + L8 door-symmetry (oscar, after L2) |
| Pre-existing enforced inventory | 19 seams | see `00-index.md` §Enforced |

**% toward prod-ready (hunt rows): 8/18 enforced · 9/18 enforced-or-in-build
· 18/18 defined (definitions are BINDING now — violations are bugs even
before gates land).**

## Critical path to "prod-ready"

1. **The remaining in-flight gate lands** (L2) — the pattern is proven
   across L1/L3/L5 and the C1/C9/C12 gates.
2. **CI-ization** — the conformance suite + `check:ui-architecture`
   (prime-law boundary audit, currently failing = open violations) + style
   audit move into the CI command. Suite exit-code masking already fixed.
   Owner: liv, after C4's gate.
3. **The queued 10** — throughput observed today: ~6 specs authored + 3
   gates built per day across the two lanes. At current staffing (percy +
   beatrice + oscar + cara part-time; ellie/wren on loan): **~2–3 working
   days to all-🟩**, dominated by the C-row builds; recalling ellie
   compresses it ~half a day.
4. **Wave 2 (builtins→plugins)** is SEPARATE from contract prod-readiness —
   contracts make the kernel safe; Wave 2 ports surfaces onto it. Not
   blocking "operate on stable contracts."

## Risks to the estimate

- oscar's L2 is a rebuild (data loss); test file survived so ~half-day.
- check:ui-architecture has PRE-EXISTING failures that must be burned down
  before it can hard-gate (prime-law work, size unknown until triaged).
