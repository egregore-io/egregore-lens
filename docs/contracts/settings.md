# Settings Contract

Status: SPEC IN BUILD
Tracker row: C15 in ./00-index.md
Origin: Settings sections were bespoke pages; settings navigation must be a real workbench left rail, not content-owned sidebar chrome.
> Hub: [00-index.md](./00-index.md)

## Decision

Settings is a two-surface workbench view:

- `settings_nav` is a left rail surface.
- `settings` is the main content surface.

Settings contributions declare navigation metadata, route identity, data boundary, and render target. The workbench owns the settings shell, left rail rendering, route selection, loading/error/dirty state conventions, and plugin contribution gate.

## Types

`PaneContextRequirement` and `PaneContextBinding` are defined by C16
([pane-context-binding.md](./pane-context-binding.md)).

```ts
type SettingsContribution = Readonly<{
  id: string;
  owner: "core" | `plugin:${string}`;
  title: string;
  description?: string;
  category: string;
  keywords?: readonly string[];
  route: SettingsRoute;
  rail: SettingsRailEntry;
  dataBoundary: SettingsDataBoundary;
  requiresContext?: PaneContextRequirement;
  paneContext?: PaneContextOpenSpec;
  render: SettingsRenderRef;
}>;

type SettingsRoute = Readonly<{
  pageId: string;
  sectionId?: string;
}>;

type SettingsRailEntry = Readonly<{
  label: string;
  icon?: string;
  group?: string;
  order?: number;
}>;

type SettingsDataBoundary = Readonly<{
  kind: "local" | "runtime" | "profile" | "plugin";
  readOnly?: boolean;
}>;

type SettingsRenderRef = Readonly<{
  componentId?: string;
  surfaceId?: string;
}>;
```

## Laws

I1. Settings navigation renders in the left rail surface, not inside the main content pane.

I2. Settings content renders in the main settings surface selected by route.

I3. Every settings page shown in the settings view is registered as a `SettingsContribution`.

I4. Plugin settings enter through the settings contribution door; core must not hard-code plugin settings pages.

I5. Each contribution declares a data boundary: local, runtime, profile, or plugin.

I6. Loading, empty, dirty, disabled, and error states must surface through settings shell conventions.

I7. Contextual settings pages declare `requiresContext` and materialize context
through `PaneContextOpenSpec`; settings code must not infer subject/scope from
ambient active chat or plugin globals.

I8. Settings context is generic pane provenance, not chat identity. A settings
page that is about a chat target may display that context, but it must not
retarget chat execution through `paneContextBinding`.
