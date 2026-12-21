# PanePromotion Contract - standard-contract spec

Status: DRAFT (2026-07-08) · author designer · review Integrator (+ Architect/Implementer)
Tracker row: C22 in ./00-index.md
Origin: Operator 2026-07-08 — every browser tab needs a visible "open in new pane" affordance. Promotion must ride existing placement doors, not invent one.
> Hub: [00-index.md](./00-index.md)

## 0. Decision - what owns this seam

Promoting tab content to its own pane is a normal C8 `SurfaceOpenInput` through
the EXISTING placement paths (split / float / dock). No new placement
mechanism, no tab-specific window code. The tab strip only renders the
affordance; the workbench owns the open.

## 1. The derived record

Promotion input = a standard `SurfaceOpenInput` derived from the tab:
surface kind from the tab's category viewer; bindings copied per the
pass-through law (C13/C16/C17/C21 travel with the surface); title from the tab.

## 2. Derivation rules

- The affordance is rendered per tab (C20 I4), enabled whenever the category's
  viewer is pane-hostable.
- Main-region placement goes ONLY through the L2 navigation door (ViewRef +
  nav-driven); split/float need no nav provenance.
- After promotion the origin tab closes or links to the pane (single instance
  per dedupe law) — never two live copies of one stateful guest (C21 I5).

## 3. Invariants

- I1: no promotion path calls `layout.openSurface` with main affinity directly.
- I2: bindings survive promotion byte-identical (pass-through law).
- I3: a stateful guest (C21) is reattached, not recreated, on promotion.
- I4: the affordance is keyboard-reachable and present on every C20 tab.

## 4. Silent-violation mode this kills

Tab-strip-specific window spawning (the "per-feature browser" proliferation the
spec bans), main-region nav-gate bypass, and guest teardown on promotion.

## 5. Out of scope

Tab strip layout (C19/C20), placement UI chrome, detached-window provider stack.
