---
date: 2026-05-31
status: draft
topic: Extension migration over ports and workbench panes
---

# 06 - Extension Migration

## Goal

Make extensions first-class workbench contributors without letting them
import private app internals or create a second runtime.

## ExtensionHost

Extensions receive:

```ts
type ExtensionHost = {
  meta: ExtensionMeta;
  surfaces: SurfaceRegistry;
  commands: CommandRegistry;
  modes: ModeRegistry;
  themes: ThemeRegistry;
  tools: ToolRegistry;
  scaffolds: ScaffoldRegistry;
  events: EventBus;
  ports: ExtensionPorts;
  ui: ExtensionUi;
  storage: ExtensionStorage;
  dispose(): Promise<void>;
};
```

## Contribution Types

| Contribution | Lens Owner | Egregore Owner |
|---|---|---|
| Surface | yes | no |
| Command | yes | no |
| Workbench mode | yes | no |
| Theme | yes | no |
| Tool declaration | host registry | tool execution record |
| Scaffold declaration | host registry | scaffold runtime |
| Assistant widget | UI wrapper | session runtime |

## Surface Contributions

An extension surface becomes a pane:

```ts
host.surfaces.register({
  id: "action-board",
  label: "Action Board",
  preferredSlot: "main",
  preferredChrome: "main",
  Render: ActionBoardSurface,
});
```

The workbench opens it as:

```ts
{
  kind: "extension",
  extensionId: "lens.action-board",
  surfaceId: "action-board",
  slot: "main",
  chrome: "main"
}
```

Extension surfaces can be:

- docked,
- tabbed,
- split later,
- floated,
- pinned,
- restored.

Extensions may contribute surfaces to any workbench slot:

| Preferred Slot | Preferred Chrome | Typical Extension Use |
|---|---|---|
| `left` | `rail` | navigation, project/source lists, extension-specific side nav |
| `main` | `main` | full workspace, boards, canvases, notebooks, artifact viewers |
| `right` | `inspector` | selected item details, file/object inspectors, tool detail |
| `bottom` | `dock` | consoles, logs, timelines, background task monitors |

All of these are normal panes. The host grants placement, but the
workbench owns geometry, focus, tabbing, floating, and persistence.

## Rail Contributions

The left rail is a generic workbench slot. Extensions can contribute
rail panes without becoming special-cased sidebar code.

Example:

```ts
host.surfaces.register({
  id: "notes-nav",
  label: "Notes",
  preferredSlot: "left",
  preferredChrome: "rail",
  Render: NotesRailSurface,
});
```

The workbench opens it as:

```ts
{
  kind: "extension",
  extensionId: "com.example.notes",
  surfaceId: "notes-nav",
  slot: "left",
  chrome: "rail"
}
```

Rules:

- rail extensions render inside the same rail chrome as native panes,
- rail extensions use the public UI kit,
- rail extensions may open main/right/bottom/floating sibling panes through
  `WindowPort`,
- rail extensions must not import the native Projects rail,
- rail extensions must not own the rail width, collapse state, or pane
  ordering directly.

## Inspector, Dock, And Main Contributions

Extensions should use the same protocol for non-rail surfaces.

Inspector example:

```ts
host.surfaces.register({
  id: "issue-inspector",
  label: "Issue",
  preferredSlot: "right",
  preferredChrome: "inspector",
  Render: IssueInspectorSurface,
});
```

Dock example:

```ts
host.surfaces.register({
  id: "sync-console",
  label: "Sync Console",
  preferredSlot: "bottom",
  preferredChrome: "dock",
  Render: SyncConsoleSurface,
});
```

Main example:

```ts
host.surfaces.register({
  id: "research-board",
  label: "Research Board",
  preferredSlot: "main",
  preferredChrome: "main",
  Render: ResearchBoardSurface,
});
```

Rules:

- right-slot extensions must not own side panel width or collapse state,
- bottom-slot extensions must not own dock height or collapse state,
- main-slot extensions must not own global routing,
- all extension surfaces may request focus/open/close/floating through
  `WindowPort`,
- no extension surface may bypass `WindowPort` to mutate layout.

## Extension UI Kit

Extensions may use the public kit:

```text
@egregore/lens-ui
  Button
  IconButton
  Surface
  Toolbar
  WindowFrame
  ModalFrame
  PopoverFrame
  Toast
  Chip
  Pill
  PillGroup
  ExtensionSurfaceFrame
  ExtensionAssistantComposer
```

Extensions must not import:

- `src/workspace/*`,
- `src/ui/features/chat/*` internals,
- `src/stores/*` internals,
- raw bridge modules,
- private workbench files.

## Extension Ports

```ts
type ExtensionPorts = {
  chat: ChatPortRegistry;
  windows: WindowPort;
  commands: CommandPort;
  projects: ProjectPort;
};
```

Rules:

- Full chat experiences open normal Lens sessions.
- Compact assistant widgets use `ExtensionAssistantComposer`.
- Extension surfaces open sibling panes through `WindowPort`.
- Extension state that is model-visible must go through Egregore.

## Tool Contributions

Tool flow:

```text
extension registers tool
  -> Lens validates capability
  -> Lens sends tool declaration to Egregore
  -> Egregore exposes tool to agent
  -> model calls tool
  -> Egregore commits tool call event/node
  -> Lens routes invoke to extension implementation
  -> extension returns result
  -> Egregore commits tool result
  -> chat renders normal tool row
```

The durable tool call/result belongs to Egregore. The implementation may
live in Lens.

## Scaffold Contributions

Scaffold flow:

```text
extension registers scaffold
  -> Lens validates capability
  -> Lens sends scaffold declaration to Egregore
  -> Egregore mounts remote scaffold
  -> Egregore requests render/invoke
  -> Lens routes to extension
  -> extension returns projection/result
  -> Egregore commits scaffold state/projection
```

## Migration Steps

1. Move current bundled extension registry into `stores/extensions`.
2. Define `ExtensionHost` types.
3. Implement surface contributions against `WindowPort`.
4. Reimplement Action Board as a bundled extension.
5. Move extension assistant wrapper onto `ChatPort`.
6. Add tool/scaffold contribution routes through Egregore.
7. Add local extension loading after bundled extensions prove the API.

## Migration Branch Status

- Bundled extension metadata lives in `src/stores/extensions`.
- Extension surfaces are opened as workbench panes through `WindowPort`.
- Action Board is mounted by the extension pane resolver and stores route
  state in `pane.params`.
- The old chat-contained `extension-surface` page route has been removed.
- The assistant widget no longer depends on private chat composer internals.
- Public extension contracts now live in `src/ports/ExtensionPort.ts`.
- Bundled extensions register through a host-backed installer path instead
  of being declared directly in the extension store.
- Action Board registers its surface through
  `src/extensions/action-board/register.ts`.
- Extension rail UI now registers through `ExtensionHost.rail`; the left rail
  no longer imports Action Board or owns its counts/filter navigation.

Still pending:

- external `ExtensionHost` lifecycle and disposal for dynamically loaded
  extensions,
- command registry integration,
- tool/scaffold contribution routing through Egregore,
- local extension loading.

## Validation

- Action Board opens as a normal pane.
- Action Board can float.
- Action Board assistant uses normal session runtime.
- Extension command appears in command registry.
- Extension tool call renders as a normal chat tool row.
- Extension code does not import private app internals.
