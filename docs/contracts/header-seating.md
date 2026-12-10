# Header Contract — standard-contract spec

Status: SPEC v1 for beatrice to implement verbatim · 2026-07-04 · cara (consumer:
threads-redesign #38) · liv ratifies · Owner-directed
Companion brief: `internal/msg/beatrice/header-contract-brief.md` (constraints
there stand; this doc pins the SHAPE).
> **Tracker** · row H0 · stage: **🟩 DONE** · spec: cara · build: beatrice
> 🟩 ENFORCED — `buildHeaderContract` + both-door gate + I-tests; pixel-identical live gate. The reference implementation.
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision: new builder, not an extension

`buildHeaderContract` is a NEW module in `src/ui/workbench/contracts/`.
`buildChromeContract` stays untouched — it is pure GEOMETRY (insets, region
widths, safe-area classes). The header contract is CONTENT SEATING. It takes
the chrome contract + layout state as inputs; it does not replace them.
Precedent discipline: headerInset — "resolves from the surface's REGISTERED
CONTRIBUTION (single source of truth), never from threaded open-input state."

## 1. The derived record

```ts
export type HeaderTitleSource =
  | { kind: "contribution"; contributionId: string }        // HeaderControls overrides the pill
  | { kind: "chat"; sessionTitle: string; cycle: number | null } // chat fallback (menu included)
  | { kind: "plain"; text: string };                        // surface.title ?? contribution.title ?? ""

export type HeaderSideStrip =
  | { kind: "suppressed"; reason: "slot-locked-closed" }    // view locks right closed
  | { kind: "exclusive-chrome"; surfaceId: string }         // claim: window chrome — no tabs, no "+"
  | { kind: "tabs"; paneIds: string[]; activePaneId: string | null };

export type HeaderContract = {
  /** The three AppHeader render branches, as contract state — not code paths. */
  branch: "app-page" | "rail-only" | "workbench";
  /** branch === "app-page" payload (marketplace strip replaces the title layer). */
  appPage: { page: AppPageId } | null;
  /** Maximize behavior: chrome present but visually muted/hidden. */
  hidden: { conversationChrome: boolean };
  title: HeaderTitleSource;
  rightZone: {
    /** House items in FIXED order before any seat: spacer, then dev-lane (if set). */
    house: readonly ["spacer", ...("dev-lane" | never)[]];
    /** The contribution seat (HeaderRightControls) or null. */
    contribution: { contributionId: string } | null;
  };
  sideStrip: HeaderSideStrip;
};
```

`AppHeader` derives this record ONCE (per render) via `buildHeaderContract` and
renders ONLY from it. No feature reads layout/session state inside AppHeader
outside the builder.

## 2. Derivation rules

Inputs: `layout.state` (regions, surfaces, maximized), the resolved MAIN-region
surface + its contribution, slot locks, sessionChrome (title/cycle), DEV lane
env.

- `branch`: `app-page` when the main contribution maps to an AppPageId
  (`appPageFromContributionId`); `rail-only` when `sideIsMaximized`; else
  `workbench`.
- `title` fallback ORDER (first match wins):
  1. contribution.HeaderControls declared → `{kind:"contribution"}`
  2. main contribution is chat → `{kind:"chat", sessionTitle, cycle}`
  3. else `{kind:"plain", text: surface.title ?? contribution.title ?? ""}`
- `rightZone.contribution`: main contribution.HeaderRightControls declared →
  seat; else null. House items always precede the seat.
- `sideStrip`: slot lock `locked-closed` on right → `suppressed`; any right
  surface with `regionClaim === "exclusive"` → `exclusive-chrome` (panes list
  filtered to the exclusive surface); else `tabs`.
- `hidden.conversationChrome`: `layout.state.maximized != null`.

### The instance-vs-contribution split (pinned, not implicit)

- **Title TEXT is INSTANCE state**: `surface.title` / session title / params-
  driven updates flow through the layout/session stores and change the title
  WITHOUT touching seats. (RP-4 dynamic titles keep working.)
- **Seats are CONTRIBUTION statics**: which components sit in the title pill /
  right zone comes ONLY from the registered contribution
  (`resolvePaneContribution`), never from open-input state, never from
  instance params. A surface cannot smuggle a seat at open time.

## 3. Invariants (testable statements — implement as conformance tests)

- **I1 seats-exclusive**: nothing renders inside the title pill or right zone
  except what the contract record names. (Structural: AppHeader consumes the
  record; test renders AppHeader with a stub contract and asserts DOM.)
- **I2 instance/contribution split**: mutating `surface.title` changes the
  rendered title with the SAME contract seats; registering a contribution with
  seats never reads instance params to decide seating.
- **I3 exclusive-no-tabs**: `regionClaim: "exclusive"` in right ⇒ sideStrip is
  `exclusive-chrome` ⇒ NO `role="tablist"`, NO add-pane button.
- **I4 slot-lock suppression**: right slot `locked-closed` ⇒ sideStrip
  `suppressed` ⇒ the side cluster does not render at all.
- **I5 maximize hides chrome**: `maximized != null` ⇒ title layer + right zone
  carry `data-hidden="true"` (and rail-only branch when right is maximized).
- **I6 app-page is contract state**: marketplace/app-page header renders IFF
  `branch === "app-page"` — the marketplace strip is not reachable from the
  workbench branch.
- **I7 documented fallback**: a main surface with no contribution renders the
  chat fallback iff main is chat, else the plain title (never an empty pill
  with seats).
- **I8 house order**: right zone renders spacer → dev-lane → contribution seat,
  in that order, always.

Hard-error gate (registration time, conformanceGate.ts): a contribution
declaring `HeaderRightControls` whose `defaultPane.slot`/preferredSlot is not
"main" is rejected — right-zone seats belong to main-surface contributions
only.

## 4. Task 2 — ExtensionSurfaceContribution pass-through

- `ExtensionSurfaceContribution` gains
  `HeaderRightControls?: ComponentType<ExtensionHeaderControlsProps>`
  (same props type as its HeaderControls — do NOT invent a new props shape).
- The adapter (`extensionPaneContributions.tsx`) forwards it exactly like
  HeaderControls (incl. the headerInset-style provenance comment).
- Negative test: extension surface WITHOUT HeaderRightControls seats nothing
  (right zone = house items only).
- Immediate verifiable consumers: native chat (ChatHeaderRightControls — must
  keep rendering byte-identically) and any lens.projects surface (pick one for
  the positive test).

## 5. Manifest plugin bind seam

Status: ENFORCED on main path (Indigo integration, 2026-07-06).

The nexus channel meta (topic line + `◇ N members` + `● active` pills) is the
reference right-zone consumer. Manifest plugins expose this existing header seat
through two declared doors:

1. The manifest surface declares `headerRightControls: true`. This is a static
   contribution declaration, valid only for `slot: "main"` surfaces.
2. The plugin binds the actual component with
   `ctx.surfaces.bind(id, Render, { HeaderRightControls })`.

The manifest bridge registers a lazy `HeaderRightControls` wrapper only when the
manifest declares the seat. Plugin activation then must bind the component, or
the plugin gate fails loud in that plugin's surface. Binding a header-right
component without the manifest declaration is also a gate error.

Contract obligations THIS spec must satisfy so #38 lands with zero rework:
- The seat component receives the STANDARD props (`PaneContributionHeaderProps`
  / `ExtensionHeaderControlsProps`) — surface params (channel target) arrive
  via `pane`, plugin data (members/topic) via the plugin's own store. The
  contract must NOT require extra props plumbing.
- Seating stays contribution-static: when Task 3 lands, the bound component
  becomes the contribution's HeaderRightControls at registration — the
  CONTRACT RECORD SHAPE DOES NOT CHANGE.

Enforcement:
- Schema/gate: `src/plugin/schema/lens-plugin-manifest.schema.json`,
  `src/plugin/schema/generated.ts`, and
  `src-tauri/src-python/lens/plugin/generated_schema.py`.
- Manifest bridge: `src/plugin/registerManifestPlugins.tsx`.
- Tests: `src/plugin/__tests__/registerManifestPlugins.test.tsx` and
  `plugins/lens.nexus/ui/index.test.tsx`.

## 6. Surface header descriptor (C36)

Contract: [surface-header-descriptor.md](./surface-header-descriptor.md).

For an extension surface the `{kind: "contribution"}` title source is the
synthesized `HeaderControls` from `extensionPaneContributions.tsx`. The record
shape does not change. Inside that seat:

1. an explicit custom `HeaderControls` keeps precedence (unchanged);
2. otherwise a surface that declares `header: "descriptor"` (manifest or
   bundled) fills only the auto-generated chip with its live, bounded
   descriptor (title, glyph or identicon leading, subtitle, status), with
   field-level fallback to the instance title and the extension logo;
3. no descriptor, or an absent, invalid or throwing one: the generated chip
   exactly as before.

Seating stays contribution-static (the declaration is registration truth);
the descriptor is INSTANCE presentation state, read live, never written to
the layout, surface params or any title store. `HeaderRightControls` and the
right-zone record are unchanged. The right-region tab title and icon keep
their instance/contribution source in v1. A surface cannot declare both an
explicit `HeaderControls` and a descriptor (registration error).

## 7. Out of scope

Any AppHeader visual redesign; the wire (wire v2 renders the real AppHeader and
inherits this contract for free).

## Amendment (2026-11-25): the surface frame's row in the title seat

The title seat now holds the surface frame's row
([surface-frame.md](./surface-frame.md), C46) for a surface alone in main:
identity, the surface's own items, and expand, ⋯ and close on hover or
keyboard focus. While main is split each pane draws its own row under the
header and the title seat is empty. The side cluster's "Maximize side
panel" is removed (one expand per pane: the frame's). Right-region tabs
carry the frame's right-click menu. The `assertHeaderRightControlsMainSurface`
gate is replaced by `assertSurfaceHeaderControlsDrawable`, which no longer
refuses controls outside main.

## Amendment (2026-12-09, T-910 story 1): no app-header seat for main

The app header no longer seats main's row. Every work-area pane draws its
own tab strip and then its own frame row, alone or split
([surface-frame.md](./surface-frame.md)). What the title seat and
`rightZone.contribution` used to draw for main (`HeaderControls`, the C36
descriptor, app-page controls, `HeaderRightControls`, the chat's Brief
button) reaches every pane's row through `TileRowExtrasContext`, with the
same fallback order. The app header keeps its house items, navigation and
the right rail's tab strip.
