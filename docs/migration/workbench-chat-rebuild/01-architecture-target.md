---
date: 2026-05-31
status: draft
topic: Target architecture for the Lens migration
---

# 01 - Architecture Target

## Document Set

Read the migration plan in this order:

1. [Architecture Target](01-architecture-target.md)
2. [Design System Migration](02-design-system-migration.md)
3. [Chat And Session Migration](03-chat-session-migration.md)
4. [Docked Workbench Protocol](04-docked-workbench-protocol.md)
5. [Floating Window Protocol](05-floating-window-protocol.md)
6. [Extension Migration](06-extension-migration.md)
7. [Migration Sequence And Validation](07-migration-sequence-validation.md)
8. [Removal Ledger](08-removal-ledger.md)
9. [Phase Task Board](09-phase-task-board.md)
10. [UI Owner Index](10-ui-owner-index.md)

## Target Folder Shape

```text
src/
  design/
    foundations/
    primitives/
    patterns/

  transport/
    bridge/
    events/

  ports/
    ChatPort.ts
    AgentPort.ts
    WindowPort.ts
    ExtensionPort.ts
    ProviderPort.ts
    LayoutStatePort.ts
    AppChromePort.ts
    ProfilePort.ts
    ProfileManagerPort.ts
    SessionArchivePort.ts
    SessionChromePort.ts

  stores/
    agents/
    appChrome/
    profiles/
    profileManager/
    sessionArchive/
    sessionChrome/
    sessions/
    windows/
    ui/
    extensions/

  features/
    chat/
    extensions/
    explorer/
    context/
    settings/
    scaffolds/

  workbench/
    chrome/
    layout/
    routing/
    modes/
```

## Layer Ownership

| Layer | Owns | Must Not Own |
|---|---|---|
| `design/foundations` | tokens, base CSS, layout values, motion values | feature logic |
| `design/primitives` | small reusable visual elements | runtime or store imports |
| `design/patterns` | composed UI shell pieces | chat/session behavior |
| `transport` | typed bridge and normalized event envelopes | React state |
| `ports` | stable frontend capability contracts | implementation details |
| `stores` | product state, projection state, layout state | DOM rendering |
| `features` | user-facing product surfaces | raw bridge access |
| `workbench` | slots, panes, tabs, floating windows, focus | runtime execution |
| `extensions` | host API, manifests, contribution registry | private feature internals |

## Runtime Boundary

Lens should not grow runtime behavior that already belongs to Egregore.

Allowed in Lens:

- display row buffers,
- layout state,
- pane/window state,
- sqlite display indexes,
- local UI settings,
- extension UI storage,
- command palette registrations,
- projection caches.

Not allowed in Lens:

- provider loops,
- agent tool loops,
- scaffold execution semantics,
- canonical message history,
- PACT mutation semantics,
- model context construction.

## Transport Bridge

Raw renderer bridge imports are confined to `src/transport/bridge/*` and
legacy compatibility modules while the migration is in progress. Ports and
stores consume domain bridge facades instead of importing `src/lib/ipc.ts`
directly:

```text
transport/bridge/agentBridge.ts
transport/bridge/chatBridge.ts
transport/bridge/explorerBridge.ts
transport/bridge/profileBridge.ts
transport/bridge/providerBridge.ts
transport/bridge/sessionBridge.ts
```

This keeps the current IPC implementation replaceable by later normalized
transport/events modules without changing feature, workbench, or port code.

## Ports

Ports are the boundary between UI and stores.

Initial ports:

```text
ChatPort
  render and operate a chat session

WindowPort
  open, close, focus, dock, float, split, restore panes

ExtensionPort
  register and resolve extension contributions

ScaffoldPort
  read scaffold projections and invoke scaffold operations through a
  compatibility boundary while Egregore remains the runtime owner

ProviderPort
  expose provider/model catalog and quota usage to UI without feature
  components importing the raw bridge

ProfileManagerPort
  expose profile, overseer profile, scaffold profile, and provider catalog
  editing operations without settings or marketplace pages importing the raw
  bridge
```

Rules:

- Features consume ports.
- Stores implement ports.
- Workbench coordinates ports.
- Extensions receive restricted ports from `ExtensionHost`.
- Raw bridge calls stay in transport/stores, not feature components.

## Slot, Chrome, Pane

Workbench layout should separate where something lives from how it is
visually treated and what it renders.

```ts
type WorkbenchSlotId = "left" | "main" | "right" | "bottom";

type SlotChrome =
  | "rail"
  | "main"
  | "inspector"
  | "dock"
  | "floating";
```

- **Slot** is location: left, main, right, bottom.
- **Chrome** is treatment: rail, main, inspector, dock, floating.
- **Pane** is the mounted feature or extension surface.

Every workbench region is generic. The left side of the app is not
"the projects rail"; it is a generic `left` slot that usually uses
`rail` chrome. The right side is not "the context panel"; it is a
generic `right` slot that usually uses `inspector` chrome. The bottom is
not "the shell"; it is a generic `bottom` slot that usually uses `dock`
chrome. The main area is not "the chat"; it is a generic `main` slot
that usually uses `main` chrome.

Features and extensions contribute panes into these slots:

- left: projects, sessions, extensions, scaffolds, search, extension nav
- main: chat, editor, workflow canvas, extension surfaces
- right: context explorer, file preview, tool detail, extension inspectors
- bottom: shell, logs, running tasks, event timeline, extension consoles

Example:

```ts
{
  id: "projects-nav",
  slot: "left",
  chrome: "rail",
  kind: "projects",
  componentId: "projects-rail",
  title: "Projects"
}
```

An extension can contribute the same kind of rail pane:

```ts
{
  id: "notes-nav",
  slot: "left",
  chrome: "rail",
  kind: "extension",
  extensionId: "com.example.notes",
  surfaceId: "notes-nav",
  title: "Notes"
}
```

The same applies to right, bottom, and main panes:

```ts
{
  id: "linear-issue-inspector",
  slot: "right",
  chrome: "inspector",
  kind: "extension",
  extensionId: "com.example.linear",
  surfaceId: "issue-inspector",
  title: "Issue"
}
```

Slot chrome owns geometry and generic behavior: width or height,
collapsed/open state, active pane, ordering, resize behavior, focus,
pinning, and docking/floating transitions. It must not know what
projects, sessions, notes, files, issues, or tools mean.

## Source UI Decisions

Chat keeps the Codex-style surface as the only retained chat interface.
`CodexChatHistory` is the keeper. The old Lens `ChatHistory` and
`CanvasChatHistory` paths are not part of the target architecture.

Explorer does not keep the current Lens implementation. The target is the
Parallax explorer architecture copied as directly as possible:

```text
egregore-parallax/src/features/explorer/*
egregore-parallax/src/ports/ExplorerPort.ts
egregore-parallax/src/stores/explorer/explorerPortImpl.ts
```

The Lens explorer implementation now lives under
`src/ui/features/explorer/*` and is exposed through the workbench pane
contribution protocol. Legacy `src/surfaces/explorer/*` implementation paths
should not be restored.

## Store Split

The old `workspace/WorkspaceProvider` path has been removed. Remaining live
session orchestration is temporarily isolated in
`stores/session/sessions/runtime/SessionRuntimeProvider` while focused
session stores and ports continue taking over.

Target stores:

```text
stores/sessions
  one store per Egregore session
  live rows
  stream buffers
  pact validation metadata
  tool/thought projections

stores/windows
  docked panes
  floating panes
  focus stack
  layout persistence

stores/agents
  saved/running agent catalog adapter
  agent builder persistence adapter
  agent test-run adapter

stores/ui
  toasts
  modals
  popovers
  command palette

stores/layout
  session layout persistence adapter
  restored shell slot visibility
  maximized slot state bridge while shell chrome is still being migrated

stores/appChrome
  title bar profile label adapter
  session cycle label adapter
  shell metadata bridge while session runtime ownership is narrowed

stores/profiles
  active profile adapter
  profile list adapter
  profile refresh/switch commands

stores/profileManager
  profile bundle editor adapter
  overseer profile editor adapter
  scaffold profile editor adapter
  profile manager snapshot adapter

stores/sessionChrome
  active session metadata adapter
  session details adapter
  continue/load session header commands

stores/sessionArchive
  archived session list adapter
  archived transcript preview adapter
  archive/delete session commands

stores/extensions
  extension manifests
  enabled state
  contribution registry
  extension settings/storage

stores/providers
  provider/model catalog adapter
  subscription usage adapter
```

## Architecture Validation

- No feature imports `src/lib/ipc.ts` directly.
- No design component imports `stores`, `features`, `workspace`, or
  `transport`.
- No extension imports private `src/ui/features/chat/*` internals.
- `SessionRuntimeProvider` shrinks over time, never grows.
- Chat can render from a mocked `ChatPort`.
- Workbench can render from a mocked `WindowPort`.
