# Workbench Contract Addenda Holding Note

Status: DISCUSSION HOLDING NOTE (2026-07-07)
Owner: Integrator
Hub: `../00-index.md`

This note parks contract shapes that are not ready to be ratified as standalone
contract rows yet. It is intentionally not an implementation plan. Each lane
below must graduate into its own contract document, index row, tests, and gates
before code relies on it.

## Why this exists

The chat pane binding discussion exposed a larger problem: Lens needs a few
adjacent contracts, not just one field on `ChatPaneBinding`.

- Chat panes need a generic, parseable way to say what they are bound to.
- Plugin pane creation needs a contract so plugin panes are offered and opened
  through a stable workbench door, independent of today's picker UI.
- Settings pages need a contract so settings routes, sections, data ownership,
  persistence, and plugin contributions do not become one-off app pages.

These are separate seams. They should be discussed together enough to align
vocabulary, then written as separate contracts.

## Addendum A: Chat Pane Binding Reference

Graduation target: `../chat-pane-binding.md` C13.

### Current problem

`ChatPaneBinding` currently carries `resolverId` and provider-owned `target`.
That is enough for the resolver to open data, but not enough for the workbench
to answer a generic question:

> What is this pane currently bound to?

The workbench needs that answer without understanding Nexus targets, Egregore
runtime internals, or future plugin target shapes.

### Direction

Keep `target` opaque. Add a generic `bindingRef` and a durable `metadata` bag.

```ts
type ChatPaneBinding = Readonly<{
  resolverId: string;
  target: Readonly<Record<string, unknown>>;
  bindingRef?: ChatBindingRef;
  metadata?: Readonly<Record<string, unknown>>;
}>;

type ChatBindingRef = Readonly<{
  scope?: BindingRefNode;
  subject: BindingRefNode;
  title?: string;
}>;

type BindingRefNode = Readonly<{
  kind: string;
  id: string;
  role?: string;
  label?: string;
}>;
```

### Field rules

- `resolverId` remains the owner of target interpretation and resolution.
- `target` remains durable resolver input. Core must not branch on provider
  fields inside it.
- `bindingRef` is the generic descriptor for display, inspection, debugging,
  and future cross-pane policies. Core may parse its shape, but not plugin
  semantics.
- `metadata` is durable advisory context. It is not pane identity unless a
  future contract explicitly promotes a field.
- Pane identity and dedupe should continue to use `resolverId + target`, not
  `bindingRef.title` or `metadata`, so title/label changes do not duplicate
  panes.

### Namespaced kinds

`kind` is an escape hatch, not a closed enum. Values must be namespaced.

Current Lens-level examples:

```ts
"lens.main"
"lens.auxiliary"
"lens.draft"
```

Current Nexus examples:

```ts
"lens.plugins.nexus.dm"
"lens.plugins.nexus.thread"
"lens.plugins.nexus.agent"
```

Important: `agent`, `dm`, `thread`, and `transcript` are Nexus abstractions, not
core Lens abstractions. Core code may store and display these namespaced values,
but must not branch on them.

Future Egregore examples may use Egregore-owned names such as
`"egregore.session"` for a high-level runtime scope. Egregore session must not
be treated as "just a conversation"; in Egregore v2, session is a higher runtime
container that can own lanes, agents, tools, context, and scoped registries.

### Example: Nexus thread

```ts
const binding: ChatPaneBinding = {
  resolverId: "lens.nexus.conversation",
  target: { mode: "thread", target: "egregore-lens" },
  bindingRef: {
    subject: {
      kind: "lens.plugins.nexus.thread",
      id: "egregore-lens",
      label: "#egregore-lens",
    },
    title: "#egregore-lens",
  },
  metadata: {
    mode: "thread",
  },
};
```

### Example: Nexus agent

```ts
const binding: ChatPaneBinding = {
  resolverId: "lens.nexus.conversation",
  target: { mode: "session", target: "editor" },
  bindingRef: {
    subject: {
      kind: "lens.plugins.nexus.agent",
      id: "editor",
      label: "editor",
    },
    title: "editor",
  },
  metadata: {
    mode: "session",
  },
};
```

### Questions still open

- Whether `lens.auxiliary` should be emitted by core now or held until the
  Egregore auxiliary/subagent story is ready.
- How a side rail chat should represent origin context. Operator's current rule:
  a side chat must be independent of the main chat but aware of where it
  spawned from.
- Whether origin belongs inside `bindingRef.scope`, inside `metadata`, or in a
  separate `spawnRef` contract. Do not implement this until discussed.

## Addendum B: Plugin Pane Picker Contract

Approval: Operator approved this direction on 2026-07-07. This lane should be
planned as a real contract next to the chat pane binding and settings contracts.
Graduation target: `../pane-picker.md` C14.

### Current problem

The current pane picker UI is an implementation detail. We may keep the grid
today or turn it into a list later. Plugins should not depend on that shape.

The contract should define the contribution model, not the visual layout.

### Approved direction

Create a pane action contract, not a picker UI contract. Plugins and native
features declare openable pane entries; the current picker may render them as
cards, but the contract must also work if the UI becomes a list, command
palette, hover menu, or some other launcher.

The contract answers:

- What can a plugin contribute as an openable pane?
- What stable fields describe that contribution?
- What placement choices are allowed: main, right rail, floating, split, or
  user-selected?
- What capabilities are required for a contribution to appear?
- How does a picker action produce a `SurfaceOpenInput` without hard-coding
  plugin behavior in core?
- How does a contribution say "this action needs context from the currently
  focused pane" without reading ambient globals?

### Likely shape

The contract is agnostic to the picker UI and exposes records like:

```ts
type PanePickerContribution = Readonly<{
  id: string;
  owner?: "core" | `plugin:${string}`;
  pluginId?: string;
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

Core validates that every contribution references a real native surface or a
declared plugin surface, that params and `chatBinding` are durable, and that no
plugin-specific behavior leaks into picker code. Selecting a contribution
produces a `SurfaceOpenInput`; picker rendering is not part of the provider
contract.

### Planning requirement

The implementation plan for this lane must include:

- A new `docs/contracts/pane-picker.md` contract and a `00-index.md` row.
- A typed registry for picker contributions.
- Native contribution records for the current hard-coded options in
  `NewPanePicker`.
- Plugin manifest/ctx support for plugin-owned pane picker entries.
- Tests proving the picker renders from contribution records, not from a
  hard-coded native list.
- Tests proving changing the picker UI shape would not change contribution
  semantics.

## Addendum C: Settings Page Contract

Approval: Operator approved the settings contribution direction on 2026-07-07, with
one required correction: settings navigation must be treated as the workbench
left rail.
Graduation target: `../settings.md` C15.

### Current problem

Settings already spans native pages, persistence, runtime commands, profile
settings, archived chats, appearance, and plugin-adjacent settings. Without a
contract, each new settings section risks becoming a bespoke app page.

The current workbench view already points in the correct direction:
`settings_nav` is a left-region surface and `settings` is a main-region surface.
The contract must preserve that split. Settings navigation is not a sidebar
owned by the settings content pane; it is a real left rail surface controlled by
the workbench rail/view contract.

### Approved direction

Create a settings contract that answers:

- What is a settings page, section, group, and row?
- Which settings are core-owned, runtime-owned, profile-owned, or plugin-owned?
- How does a settings contribution register navigation, title, search terms,
  permissions, load state, save behavior, and failure surfacing?
- What is persisted locally, what is read from runtime, and what is plugin
  sidecar state?
- How do archived chats, plugin settings, and profile/scaffold settings appear
  without each owning a custom navigation route?
- What is the contract for empty, loading, dirty, error, and disabled states?
- How are settings navigation entries mounted into the left rail, and how does
  selecting one focus/replace the main settings content?

### Left rail law

- Settings has two coordinated surfaces: a left rail surface and a main content
  surface.
- The left rail surface owns settings navigation, grouping, search/filter entry
  points, and exit/back affordances.
- The main settings surface owns the selected settings page content.
- Settings content must not render its own duplicate navigation sidebar when it
  is running inside the workbench settings view.
- A settings contribution may provide navigation metadata and content metadata,
  but the workbench decides how the left rail renders that navigation.
- Plugin settings contributions enter through the settings registry and appear
  in the settings left rail. Core must not hard-code plugin settings pages.

### Likely shape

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
  surfaceId?: string;
  componentId?: string;
}>;
```

### Likely lanes

- Native settings shell and navigation.
- Settings left-rail registry and route selection.
- Settings contribution registry.
- Runtime/profile persistence boundary.
- Plugin settings contribution door.
- Settings search/indexing.
- Archive/settings interaction, including restore and delete affordances.

This must become its own contract before settings work expands again.

## Immediate next documents

1. Revise `../chat-pane-binding.md` with Addendum A once Operator approves the
   shape.
2. Create a new pane picker contract document from Addendum B.
3. Create a new settings contract document from Addendum C.
4. Update `../00-index.md` when each addendum graduates into a real contract
   row.
