# Pane Picker Contract

Status: SPEC IN BUILD
Tracker row: C14 in ./00-index.md
Origin: `NewPanePicker` was hard-coded to native cards; plugins had no contract to expose openable pane entries.
> Hub: [00-index.md](./00-index.md)

## Decision

The pane picker is a presentation of openable pane contributions. Contributors declare pane actions; the picker decides whether those actions appear as cards, rows, menu items, command palette entries, or another UI.

The contract is not a UI layout contract.

## Types

`PaneContextRequirement` and `PaneContextBinding` are defined by C16
([pane-context-binding.md](./pane-context-binding.md)).

```ts
type PanePickerContribution = Readonly<{
  id: string;
  owner: "core" | `plugin:${string}`;
  title: string;
  description?: string;
  icon?: string;
  Icon?: ComponentType<{ className?: string }>;
  category?: string;
  order?: number;
  atFirst?: boolean;
  hue?: "blue" | "violet" | "amber" | "indigo" | "green" | "orange" | "rose";
  drawing?: string;
  wake?: () => void;
  capabilities?: readonly string[];
  requiresContext?: PaneContextRequirement;
  open: PanePickerOpenSpec;
}>;

type PanePickerOpenSpec = Readonly<{
  surfaceId: string;
  defaultRegion?: "main" | "right" | "floating";
  defaultPlacement?: "tab" | "split";
  params?: Readonly<Record<string, unknown>>;
  chatBinding?: ChatPaneBinding;
  paneContext?: PaneContextOpenSpec;
}>;
```

## Laws

I1. Picker UI renders from `PanePickerContribution` records, not a hard-coded native list.

Plugin entries inherit their manifest logo through the registered `Icon`
presentation component ([plugin-logo.md](./plugin-logo.md)); it takes precedence
over legacy icon names, except where one plugin has several entries: these are
told apart by their own icons. Without a declared logo, an explicit legacy picker icon
is preserved; otherwise the generic plugin placeholder is used. Native icon
names are unchanged. Components are registration-time presentation, not durable
open parameters.

I2. A contribution's `open.surfaceId` must reference a registered native surface or a manifest-declared plugin surface owned by the contributor.

I3. `params` and `chatBinding` must be durable before a contribution can be registered.

I4. Selecting a contribution produces a `SurfaceOpenInput`; picker rendering never branches on plugin-specific behavior.

I5. The same contribution record must be valid if the picker is rendered as a grid, list, command palette, or menu.

I6. Context-dependent contributions must declare their context requirement and fail hidden or disabled when the context is absent; they must not read ambient globals.

I7. `requiresContext` is evaluated against the active
`PaneContextBinding` using generic exact matching only. Picker code must not
branch on plugin-specific context kinds.

I8. Selecting a contribution materializes pane context through
`PaneContextOpenSpec`. If `requiresContext` matches and `open.paneContext` is
omitted, the active pane context is copied into the resulting
`SurfaceOpenInput`. If `open.paneContext` is present, C16's deterministic
materialization law applies. Context is not pane identity or dedupe unless a
future contract explicitly promotes it.

I9. When a selection resolves to a pane that already exists in the target
region (a cardinal occupant, or the region's existing-instance match), the
picker pane is consumed and that pane is focused. Its title then depends on
whether the selection retargets it:

- A selection is a RETARGET when it carries a target input whose value
  differs from the pane's current one: `params` (compared structurally, all
  keys), `sessionId`, `chatBinding` (resolver id + target, the dedupe
  identity) or `terminalBinding` (provider + endpoint id, the dedupe
  identity). A retarget is applied exactly as an ordinary reopen: every open
  input, the entry's `title` included, replaces the pane's (an absent title
  keeps the pane's, as before). The pane never keeps the previous subject's
  title over a new subject.
- Otherwise it is a GENUINE REFOCUS: the selection carries none of those
  inputs (a generic entry, e.g. "Nexus" with no params), or carries only the
  values the pane already has. The pane keeps the title it carries (for
  example the agent or thread it shows) and its target inputs; the other
  open inputs are applied as before.

Nothing else is reinterpreted: no input is discarded, no plugin-specific
field is read, and which panes count as "the same pane" (same surface kind,
or same extension surface id when no chat or terminal binding is present,
params ignored) is unchanged by I9. Enforced in `convertSurface`
(`src/ui/workbench/protocol/layoutReducer.ts`, `opensDifferentSubject`);
tests: `src/ui/workbench/protocol/reviewPickerRetargetTitle.test.ts`,
`src/ui/workbench/protocol/__tests__/convertSurface.test.ts`,
`src/ui/workbench/chrome/AppHeader.paneTabTitle.test.tsx`.

I10. The person chooses which entries stand on the page and in which order. The
choice holds for every project and window of this device. `order` and `atFirst`
only say where an entry stands before there is a choice. An entry that is
registered later waits under "Not on this page"; one whose owner is gone is left
out and keeps its place.

I11. An entry with `"live": true` in the manifest says more about itself through
`ctx.panePicker.bind(id, source)` (a built-in extension:
`host.registerPanePicker(entry, source)`). A `PanePickerSource`
(`src/ui/workbench/protocol/panePickerSource.ts`) gives rows, a number for the
tab, and what it finds for a typed text. It is read and listened to only while
the page is mounted, reads from stores its owner already has, and starts no
timer. The page shows at most three rows.

I12. Pressing a row asks its owner where it leads (`open()`); the pane then turns
into that window of the same owner. A bound chat that is open somewhere already
comes to this pane instead of being opened a second time.

I13. A source with `choosesOne` keeps its whole list on this page: its folder's
last line, or a second press on its tab, shows every row, and the pane turns into
the one that is pressed. The window itself opens from the typed line.
