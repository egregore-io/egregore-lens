# Surface Open-Input Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored cara
Tracker row: C8 in /home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
Origin: the headerInset fail-open family (a contribution-truth value threaded
through open-input, dropped in one path, surface rendered under the header) —
generalized to every `SurfaceOpenInput` field. Family sibling of C1
(rehydration) and C9 (adapter): same disease, the OPEN axis.
> **Tracker** · row C8 · stage: **🟦 QUEUED** · spec: cara · build: cara
> 🟦 gate queued — exhaustiveness family with C1/C9
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — what owns this seam

`SurfaceOpenInput` (/home/developer/Projects/egregore-lens/src/ui/workbench/protocol/tiling.ts)
is a CARRIER, not a source of truth. Every field is classified: per-open
instance state, registered-truth carried (must byte-match the registered
contribution at open time), or forbidden. The layout store's `openSurface` is
the single enforcement door.

## 1. The derived record

```ts
type OpenInputFieldPolicy =
  | { class: "per-open" }              // caller-owned instance state
  | { class: "registered-carried" }    // copied FROM the registered contribution;
                                       // caller override is illegal
  | { class: "forbidden" };            // never rides an open

const openInputFieldPolicy = {
  // one row for EVERY key — exhaustiveness is the drift gate (C1/C9 pattern)
} satisfies Record<keyof SurfaceOpenInput, OpenInputFieldPolicy>;
```

Initial classification:

| Field | Class |
|---|---|
| `kind`, `title`, `params`, `sessionId`, `placement`, `regionAffinity`, `focus`, `surfaceId`, `associations`, `closePolicy`, `exit` | per-open |
| `headerInset`, `regionClaim`, `companionOf`, `detachable`, `ownsHeader`, `presentation`, `cardinality` | registered-carried (extension surfaces: from `ExtensionSurfaceContribution`; native: from `PaneContribution`). `presentation` classified at gate build (percy, ratified by cara): it is declared surface truth, and carrying it from registration hardens C10 — a caller cannot smuggle a thread presentation onto a plain chat open. `cardinality` is per-region registered truth under C31 and cannot be overridden by an opener. |
| anything else new | classify before ship (I1 makes omission uncompilable) |

Evidence for the carried set:
/home/developer/Projects/egregore-lens/src/stores/extensions/extensionStore.tsx
(`buildExtensionSurfaceOpenInput` copies headerInset/regionClaim/companionOf
from the REGISTERED surface — the compliant shape this contract makes law).

## 2. Derivation rules

- Registered-carried fields are COPIED from the registration at the open
  factory; any caller-supplied value that differs from registered truth is a
  DEV hard error at `openSurface` (fail-safe at the door, not at render —
  the headerInset lesson verbatim).
- Per-open fields are caller-owned; the contract says nothing about their
  values beyond their types.
- New fields on `SurfaceOpenInput` fail TypeScript until classified (I1).
- **Deliberate tab-in (T-910 r2.1/r2.2).** "Open as tab in main" is NOT a
  `SurfaceOpenInput` field and cannot be smuggled through one. It rides the
  open's placement: `OpenTabOptions.asTab` in the work-area door (`openTab`;
  `resolvePaneTarget` decides "tab" instead of "replace"), reached from a
  plugin only through `ctx.nav.openSurface(id, params, { asTab: true })`
  (L8 door) and from core through `openAsTabInMain(open)`. The resulting
  `SurfaceInstance.tabbedIn` is placement state the reducer stamps (C1:
  persisted, older builds ignore it), never a caller-supplied input.

## 3. Invariants (conformance tests)

- **I1**: `openInputFieldPolicy` is exhaustive over `keyof SurfaceOpenInput`
  (`satisfies` — a new field without classification does not compile).
- **I2**: for every registered-carried field, opening an extension surface
  yields a `SurfaceInstance` whose value equals the REGISTERED contribution's
  value — including when the caller attempts an override (DEV: hard error;
  the registered value wins in prod).
- **I3**: the open factories (`buildExtensionSurfaceOpenInput`, view-seed
  `surfaceOpenInputForViewSeed`) source carried fields from registrations
  only — audited by test fixtures per factory.
- **I4**: rehydration of carried fields follows C1's schema (this contract
  covers the OPEN axis; C1 covers the RELOAD axis; the value's single source
  is the same registration in both).
- **I5 (T-910 r2.2)**: a deliberate tab-in is expressed only by the open's
  placement (`asTab` / a named pane / a strip or dwell drop), never by a
  `SurfaceOpenInput` field; `tabbedIn` is stamped by the reducer
  (`markDeliberateTabIn`). Tests: `layoutRollback.test.ts`,
  `openInRail.manifest.test.tsx`, `openAsTabInMain.test.tsx`.
  Default placement (no target named) is the one table, paneTabs
  `DEFAULT_PANE_TARGET`. Owner's ruling of 2026-12-10 (T-910 railfix)
  overrides main-v3 for the window's two static tabs: the Files tab (a chat
  file link or chip, any untargeted file open) and the Browser open in the
  right rail (`"rail"`), focused where they already are if the user put them
  elsewhere. Center is reached only by a named placement ("Open as tab in
  main", Move to center). Chat, tickets, pages and plugin views keep main;
  terminals keep the bottom split. r2: an admitted open into the rail
  restores a maximize (Focus) held by another surface, so the opened surface
  is visible; a rail closed in the view or held by a takeover keeps its owner
  and the Files or Browser tab floats (r3: one check,
  `rightRailRefusesDefaultOpen`, for the pane door and the direct openTab
  route; a Files or Browser tab parked in such a rail floats as the same
  instance through one reveal, `revealRefusedRailSurface`, used by openTab
  and the pane door alike). A rail-default kind never takes over Center: a
  Center takeover leaves openTab's rail route in charge. r5: a direct openTab
  that floats a parked rail tab refreshes its per-open fields like any open
  (C8), while a visibility-only pane-door reveal (`revealOnly`) preserves the
  parked tab's bindings. Test:
  `filesBrowserRightRail.test.tsx`.

## 4. Silent-violation mode this kills

A per-open override (or a factory that forgets to copy) diverges from
registered truth on ONE path; the surface renders wrong (under the header,
un-detachable, claim ignored) only when opened through that path — the
class of bug that shipped as the projects-dashboard-under-header and
Detach-vanished incidents.

## 5. Out of scope

The adapter's field forwarding (C9); rehydration backfill (C1); which fields
SHOULD be contribution-truth in the future (adding one = reclassify + gate in
the same commit per the index law).
