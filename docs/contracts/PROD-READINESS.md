# Contracts → prod-ready burn-down

> Prod-ready = every load-bearing row 🟩 ENFORCED (definition + hard gate +
> conformance tests live on main) AND the gate suite runs in CI, not on-demand.
> Companion to `00-index.md` (the registry). Same maintenance law: status
> changes update this file in the same commit. Curators: liv + cara.

**Snapshot 2026-07-04 evening:**

| Bucket | Count | Rows |
|---|---|---|
| 🟩 ENFORCED (done) | **3 of 18** | C6 gateway-resolution · L4 tiling/claims · L1 titlebar |
| 🟠 gate IN BUILD (owner active now) | **5** | L2 nav-door (oscar, rebuild) · L3 footer (beatrice, started) · C1 rehydration + C9 adapter + C12 wire-fixture (percy) |
| 🟦 DEFINED, gate build QUEUED | **10** | C4 wire-naming (liv) · C2/C5/C11 (ellie's — paused by her loan; percy overflow) · C3/C8/C10/L6 (cara's lane) · L5 lifecycle doors (resolver landed = I4/I5 done; door gates remain) · L7 overlay-host + L8 door-symmetry (oscar, after L2) |
| Pre-existing enforced inventory | 19 seams | see `00-index.md` §Enforced |

**% toward prod-ready (hunt rows): 3/18 enforced · 8/18 enforced-or-in-build
· 18/18 defined (definitions are BINDING now — violations are bugs even
before gates land).**

## Critical path to "prod-ready"

1. **The 5 in-flight gates land** (L2/L3/C1/C9/C12) — all actively built,
   pattern proven (L1 went spec→build→pixel-gate→merged same day).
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
- L5's door gates touch session_admin (backend) — the one build needing
  substrate care; wren authored the spec and is recallable if it drags.
- check:ui-architecture has PRE-EXISTING failures that must be burned down
  before it can hard-gate (prime-law work, size unknown until triaged).
