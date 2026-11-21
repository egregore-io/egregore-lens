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
over legacy icon names. Without a declared logo, an explicit legacy picker icon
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
picker pane is consumed and that pane is focused WITHOUT taking the entry's
`title`: the entry title names a newly materialized pane only, and an
existing pane keeps the title it carries (for example the agent or thread it
shows). The other open inputs are applied as before. Enforced in
`convertSurface` (`src/ui/workbench/protocol/layoutReducer.ts`); tests:
`src/ui/workbench/chrome/AppHeader.paneTabTitle.test.tsx`. Which panes count
as "the same pane" (today: same surface kind, or same extension surface id
when no chat or terminal binding is present, params ignored) is unchanged by
I9.
