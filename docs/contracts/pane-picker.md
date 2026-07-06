# Pane Picker Contract

Status: SPEC IN BUILD
Tracker row: C14 in ./00-index.md
Origin: `NewPanePicker` was hard-coded to native cards; plugins had no contract to expose openable pane entries.
> Hub: [00-index.md](./00-index.md)

## Decision

The pane picker is a presentation of openable pane contributions. Contributors declare pane actions; the picker decides whether those actions appear as cards, rows, menu items, command palette entries, or another UI.

The contract is not a UI layout contract.

## Types

```ts
type PanePickerContribution = Readonly<{
  id: string;
  owner: "core" | `plugin:${string}`;
  title: string;
  description?: string;
  icon?: string;
  category?: string;
  capabilities?: readonly string[];
  open: PanePickerOpenSpec;
}>;

type PanePickerOpenSpec = Readonly<{
  surfaceId: string;
  defaultRegion?: "main" | "right" | "floating";
  defaultPlacement?: "tab" | "split";
  params?: Readonly<Record<string, unknown>>;
  chatBinding?: ChatPaneBinding;
}>;
```

## Laws

I1. Picker UI renders from `PanePickerContribution` records, not a hard-coded native list.

I2. A contribution's `open.surfaceId` must reference a registered native surface or a manifest-declared plugin surface owned by the contributor.

I3. `params` and `chatBinding` must be durable before a contribution can be registered.

I4. Selecting a contribution produces a `SurfaceOpenInput`; picker rendering never branches on plugin-specific behavior.

I5. The same contribution record must be valid if the picker is rendered as a grid, list, command palette, or menu.

I6. Context-dependent contributions must declare their context requirement and fail hidden or disabled when the context is absent; they must not read ambient globals.
