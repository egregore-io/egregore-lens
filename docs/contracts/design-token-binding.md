# Design Token Binding Contract - standard-contract spec

Status: RATIFIED (liv, 2026-07-04) - authored ellie - countersigned cara
Tracker row: C5 in /home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
Reference implementation of the pattern: /home/developer/Projects/egregore-lens/internal/design/header-contract.md
> **Tracker** · row C5 · stage: **🟦 QUEUED** · spec: ellie · build: ⏸ paused (percy overflow)
> 🟦 gate queued — typed token registry + audit-in-CI
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision - what owns this seam

Design token binding is owned by one typed token registry consumed by both the
foundation CSS layer and the runtime appearance writer. The registry is the
single source for token names; CSS files define defaults, appearance code writes
dynamic values, and style audits enforce consumers against that same registry.

The seam runs across:

- /home/developer/Projects/egregore-lens/src/ui/design/foundations/
- /home/developer/Projects/egregore-lens/src/lib/appearance.ts
- /home/developer/Projects/egregore-lens/scripts/check-ui-styles.mjs
- /home/developer/Projects/egregore-lens/.github/workflows/test.yaml

This contract does not choose palette values. It binds names, ownership,
runtime writers, aliases, and audit coverage so app code cannot style against
a token that the design system does not define.

## 1. The derived record

```ts
type DesignTokenName =
  | `--lens-${string}`
  | `--app-${string}`
  | `--font-${string}`
  | "--default-font-family"
  | "--default-mono-font-family";

type DesignTokenKind =
  | "color"
  | "surface"
  | "text"
  | "border"
  | "font"
  | "font-size"
  | "space"
  | "radius"
  | "elevation"
  | "motion"
  | "z-index"
  | "alias";

type DesignTokenSource =
  | "foundation"
  | "appearance-runtime"
  | "foundation-and-runtime"
  | "alias";

type DesignTokenBinding = {
  name: DesignTokenName;
  kind: DesignTokenKind;
  source: DesignTokenSource;
  foundationFiles: readonly string[];
  appearanceKeys: readonly string[];
  runtimeWriter: false | {
    file: "/home/developer/Projects/egregore-lens/src/lib/appearance.ts";
    function: "applyAppearanceSettings";
  };
  aliases: readonly DesignTokenName[];
  consumerScope: "app-wide" | "foundation-only";
};

type DesignTokenRegistry = readonly DesignTokenBinding[];
```

Current producers:

- /home/developer/Projects/egregore-lens/src/ui/design/foundations/tokens.css:1
  defines base color, surface, border, status, project, syntax, scrollbar, and
  z-index tokens.
- /home/developer/Projects/egregore-lens/src/ui/design/foundations/typography.css:1
  and /home/developer/Projects/egregore-lens/src/ui/design/foundations/space.css:1
  define type and spacing tokens.
- /home/developer/Projects/egregore-lens/src/lib/appearance.ts:5 defines
  operator-facing appearance settings.
- /home/developer/Projects/egregore-lens/src/lib/appearance.ts:39 defines
  runtime palette keys.
- /home/developer/Projects/egregore-lens/src/lib/appearance.ts:212 writes
  runtime CSS variables and alias variables.
- /home/developer/Projects/egregore-lens/scripts/check-ui-styles.mjs:7
  defines the current audit roots.

## 2. Derivation rules

Inputs:

1. Every CSS custom property defined under
   /home/developer/Projects/egregore-lens/src/ui/design/foundations/.
2. Every CSS custom property written by
   /home/developer/Projects/egregore-lens/src/lib/appearance.ts:416.
3. Every legacy alias or literal-style exception known to
   /home/developer/Projects/egregore-lens/scripts/check-ui-styles.mjs.
4. The package and CI commands that decide whether style audits are required.

Rules:

1. Every `--lens-*`, `--app-*`, `--font-*`, and `--default-*` token defined,
   written, or consumed by app code must have one `DesignTokenBinding`.
2. Foundation CSS may define only tokens whose binding includes
   `source: "foundation"` or `source: "foundation-and-runtime"`.
3. `applyAppearanceSettings` may write only tokens whose binding has
   `runtimeWriter.function === "applyAppearanceSettings"`.
4. A token may be both foundation-defined and runtime-written only when the
   binding says `source: "foundation-and-runtime"`. Those tokens use the
   foundation value as the pre-hydration default and the runtime value after
   appearance settings apply.
5. Alias tokens such as the app/font defaults written at
   /home/developer/Projects/egregore-lens/src/lib/appearance.ts:254 must
   point at another registered token through `var(...)`; they may not hold
   independent literal values.
6. Style audits must consume the registry for allowed token names and audited
   roots. Hard-coded parallel lists in
   /home/developer/Projects/egregore-lens/scripts/check-ui-styles.mjs:7
   are temporary implementation detail until the gate lands.
7. Literal color/radius/spacing in audited app code is illegal unless the same
   line carries an explicit `lens-style-allow` note and the registry marks the
   token gap as intentional.
8. When the gate lands, CI must run the style audit. Current evidence shows
   /home/developer/Projects/egregore-lens/package.json:16 exposes the audit
   through `check:ui-architecture`, while
   /home/developer/Projects/egregore-lens/.github/workflows/test.yaml:39
   runs only `npm run test:ci`.

### Shared presentation

The adoption API is exported from `@/ui/design/patterns`.

| Surface element | Shared owner | Feature-owned behavior |
|---|---|---|
| Interactive row | `StyledRow` with `selected` and normal or compact `density`. Use `as="button"` for a native button. | Select and activate through handlers. Nested controls own their own input. |
| Ticket | `TicketPresenter` with `variant="row"` or `"card"`, `selected`, children, a forwarded div ref and div attributes. | Table columns, drag, selection, modifier gestures and routing. |
| Activity and ticket status | `activityTone(kind)` for `data-activity-tone`. The resulting `--activity-ink` and `--activity-wash` follow semantic theme tokens. Unknown kinds have a neutral tone. | Status text, glyph shape, counts and domain state. |
| Modal content | `DialogFrame` accepts the `ModalDialog` inputs and center or sheet `placement`. Frame elevation follows `--lens-shadow-popover`. | Content, dismiss action, return-focus target and placement requirements. |

## 3. Invariants (testable statements - each becomes a conformance test)

I1. The token registry is exhaustive over CSS variables defined in
/home/developer/Projects/egregore-lens/src/ui/design/foundations/.

I2. The token registry is exhaustive over CSS variables written in
/home/developer/Projects/egregore-lens/src/lib/appearance.ts:212.

I3. No app file under audited roots consumes an unregistered token name.

I4. No foundation file defines an unregistered token name.

I5. No runtime writer sets an unregistered token name.

I6. Alias tokens resolve only to registered token names and do not introduce
literal values.

I7. /home/developer/Projects/egregore-lens/scripts/check-ui-styles.mjs
reads the registry for roots, token names, legacy aliases, and literal-style
exceptions. Its audit cannot diverge from the design-system source by
maintaining its own unchecked token list.

I8. CI runs the token/style audit once this contract moves from definition to
gate. A token binding violation is a red build, not a polish note.

I9. Adding a new appearance setting, palette key, foundation token, or runtime
CSS variable in /home/developer/Projects/egregore-lens/src/lib/appearance.ts
requires a registry row and a test update in the same commit.

## 4. Silent-violation mode this kills

The current system has two authoritative-looking token sources: foundation CSS
in /home/developer/Projects/egregore-lens/src/ui/design/foundations/tokens.css
and runtime writes in /home/developer/Projects/egregore-lens/src/lib/appearance.ts.
The audit script in /home/developer/Projects/egregore-lens/scripts/check-ui-styles.mjs
then carries its own roots and literal-pattern rules. Those three can drift:
app code can be polished against a token name that is not foundation-defined,
runtime appearance can write a variable the design layer does not declare, or
CI can skip the only audit that would catch either.

The killed bug class is silent visual drift: a new surface ships with colors,
radii, or aliases that appear valid during review but are not bound to the
design system or runtime appearance model.

## 5. Out of scope

- This contract does not redesign the palette, typography scale, spacing
  scale, radius scale, or motion tokens.
- This contract does not forbid localized visual exceptions; it requires those
  exceptions to be explicit, commented, and auditable.
- This contract does not define component-level style APIs. It defines the
  token-name and audit boundary they consume.
- This contract does not replace
  /home/developer/Projects/egregore-lens/docs/contracts/door-symmetry.md or
  other plugin-host contracts.

### Shared project widget presentation (T-348 / T-360)

Project pages use the portable T-360 presentation API: `SectionHeaderCount`
`variant="widget"`, `PanelSurface` `variant="flush"`, and `Button`
`variant="quiet"`. The `lens-metrics-row` and `lens-metadata-signal` pattern
classes own type and semantic metadata paint. Feature CSS keeps layout.
`SectionHeader as="header"` retains native header attributes and semantics;
its default remains `div`. Dense Activity, worker and ticket-owner marks opt
into `Identicon tone="neutral"`; the default identity palette is unchanged.
Waiting activity uses warning ink and blocked activity uses danger ink.
