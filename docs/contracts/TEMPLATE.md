# <Seam> Contract — standard-contract spec

Status: DRAFT | RATIFIED (liv) · date · author
Tracker row: <C#/L#> in `internal/trackers/missing-contracts-hunt.md`
Reference implementation of the pattern: `internal/design/header-contract.md`

## 0. Decision — what owns this seam
(new builder vs extension of an existing contract; what stays untouched)

## 1. The derived record
(exact TS/Python types — the single record consumers render/act from)

## 2. Derivation rules
(inputs; the ONE registered source; fallback order; the instance-vs-registered
split pinned explicitly)

## 3. Invariants (testable statements — each becomes a conformance test)
(I1..In; plus the hard-error gate location(s) — enforce at REGISTRATION,
never at render)

## 4. Silent-violation mode this kills
(the bug class, with the historical incident that motivated the row)

## 5. Out of scope
