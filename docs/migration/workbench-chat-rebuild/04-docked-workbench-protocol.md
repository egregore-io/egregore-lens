---
date: 2026-05-31
status: draft
topic: Docked workbench slot and pane protocol
---

# 04 - Docked Workbench Protocol

## Goal

Replace page-centric shell state with a workbench that multiplexes four
docked slots:

```text
left
main
right
bottom
```

## Slot Layout

```text
+-------------+------------------------------+-------------+
| left        | main                         | right       |
| panel       | chat/window area             | panel       |
+-------------+------------------------------+-------------+
| bottom dock                                                |
+------------------------------------------------------------+
```

## Slot Semantics

| Slot | Purpose | Typical Panes |
|---|---|---|
| `left` | generic rail/navigation slot | projects, sessions, extensions, scaffold nav, extension nav |
| `main` | generic primary work slot | chat, editor, extension surface, workflow canvas |
| `right` | generic contextual/detail slot | inspector, context explorer, file preview, tool detail, extension inspector |
| `bottom` | generic operational dock slot | shell, logs, background agents, event timeline, extension console |

The `left` slot is generic. It is not synonymous with Projects. Projects
is only one pane contribution that prefers the `left` slot with `rail`
chrome.

The `right` slot is generic. It is not synonymous with Context Explorer
or file preview. Those are pane contributions that prefer the `right`
slot with `inspector` chrome.

The `bottom` slot is generic. It is not synonymous with shell. Shell,
logs, background tasks, event timelines, and extension consoles are pane
contributions that prefer the `bottom` slot with `dock` chrome.

The `main` slot is generic. It is not synonymous with chat. Chat,
editors, workflow canvases, artifact viewers, and extension surfaces are
pane contributions that prefer the `main` slot with `main` chrome.

## Slot Chrome

```ts
type SlotChrome =
  | "rail"
  | "main"
  | "inspector"
  | "dock"
  | "floating";
```

Chrome describes the visual and interaction treatment:

| Chrome | Usually Used By | Owns |
|---|---|---|
| `rail` | left slot panes | width, compact nav treatment, active rail pane |
| `main` | primary work panes | tab/content treatment, main focus |
| `inspector` | right slot panes | contextual detail treatment |
| `dock` | bottom panes | height, operational console treatment |
| `floating` | detached panes | bounds, z-index, drag/resize chrome |

Slot and chrome are separate so a feature can move without changing its
feature identity. For example, a `context` pane may live in the `right`
slot with `inspector` chrome, or detach into a floating window with
`floating` chrome.

## Pane Model

```ts
type WorkbenchSlot = "left" | "main" | "right" | "bottom";

type WorkbenchPane = {
  id: string;
  slot: WorkbenchSlot;
  chrome: SlotChrome;
  kind: PaneKind;
  title: string;
  active: boolean;
  pinned?: boolean;
  closable?: boolean;
  sessionId?: string;
  extensionId?: string;
  surfaceId?: string;
  params?: Record<string, unknown>;
};

type PaneKind =
  | "chat"
  | "projects"
  | "sessions"
  | "scaffolds"
  | "explorer"
  | "context"
  | "events"
  | "tool-detail"
  | "workflow"
  | "shell"
  | "settings"
  | "extension";
```

## Explorer Source Of Truth

The workbench protocol should mount an explorer pane through the feature
owner at `src/ui/features/explorer/*`. The implementation is based on
Parallax's explorer stack:

```text
egregore-parallax/src/features/explorer/ExplorerSurface.tsx
egregore-parallax/src/features/explorer/FileTreePane.tsx
egregore-parallax/src/features/explorer/FileViewer.tsx
egregore-parallax/src/features/explorer/EditorTabs.tsx
egregore-parallax/src/ports/ExplorerPort.ts
egregore-parallax/src/stores/explorer/explorerPortImpl.ts
```

The slot protocol must stay generic while this is copied over. The right
slot should not know that the pane is a file explorer; it only knows that
it is mounting a pane contribution with inspector chrome.

## Generic Rail Protocol

The rail is the `left` slot rendered with `rail` chrome. It should accept
any pane contribution whose preferred slot is `left`.

Example native rail panes:

```ts
[
  {
    id: "projects-nav",
    slot: "left",
    chrome: "rail",
    kind: "projects",
    title: "Projects",
    componentId: "projects-rail"
  },
  {
    id: "sessions-nav",
    slot: "left",
    chrome: "rail",
    kind: "sessions",
    title: "Sessions",
    componentId: "sessions-rail"
  },
  {
    id: "extensions-nav",
    slot: "left",
    chrome: "rail",
    kind: "extension",
    title: "Extensions",
    componentId: "extensions-rail"
  }
]
```

Rail chrome owns:

- open/collapsed state,
- width,
- active rail pane,
- pane order,
- pinning,
- resize behavior,
- compact display rules.

Rail chrome must not own:

- project state,
- session state,
- extension state,
- scaffold state,
- command behavior for a specific pane.

Those belong to the mounted pane's feature or extension.

## Generic Inspector Protocol

The inspector is usually the `right` slot rendered with `inspector`
chrome. It should accept any pane contribution whose preferred slot is
`right`.

Example right-slot panes:

```ts
[
  {
    id: "context-explorer",
    slot: "right",
    chrome: "inspector",
    kind: "context",
    title: "Context",
    componentId: "context-explorer"
  },
  {
    id: "file-preview",
    slot: "right",
    chrome: "inspector",
    kind: "explorer",
    title: "File Preview",
    componentId: "file-preview"
  },
  {
    id: "tool-detail",
    slot: "right",
    chrome: "inspector",
    kind: "tool-detail",
    title: "Tool Detail",
    componentId: "tool-detail"
  }
]
```

Inspector chrome owns width, active pane, pane order, collapse state,
and resize behavior. It must not own the semantics of the selected file,
tool, context node, or extension object.

## Generic Dock Protocol

The dock is usually the `bottom` slot rendered with `dock` chrome. It
should accept any pane contribution whose preferred slot is `bottom`.

Example bottom-slot panes:

```ts
[
  {
    id: "shell",
    slot: "bottom",
    chrome: "dock",
    kind: "shell",
    title: "Shell",
    componentId: "shell"
  },
  {
    id: "event-timeline",
    slot: "bottom",
    chrome: "dock",
    kind: "events",
    title: "Events",
    componentId: "event-timeline"
  },
  {
    id: "extension-console",
    slot: "bottom",
    chrome: "dock",
    kind: "extension",
    title: "Console",
    componentId: "extension-console"
  }
]
```

Dock chrome owns height, active pane, pane order, collapse state, and
resize behavior. It must not own shell execution, event semantics, or
extension console behavior.

## Generic Main Protocol

The main slot is primary workspace rendered with `main` chrome. It
should accept native and extension panes.

Example main-slot panes:

```ts
[
  {
    id: "chat-session-a",
    slot: "main",
    chrome: "main",
    kind: "chat",
    title: "Cycle 12",
    sessionId: "session-a"
  },
  {
    id: "workflow-canvas",
    slot: "main",
    chrome: "main",
    kind: "workflow",
    title: "Workflow",
    componentId: "workflow-canvas"
  },
  {
    id: "action-board",
    slot: "main",
    chrome: "main",
    kind: "extension",
    title: "Action Board",
    extensionId: "lens.action-board",
    surfaceId: "action-board"
  }
]
```

Main chrome owns tabbing, active pane, pane order, split/floating
transitions, and focus. It must not own chat/session/editor/extension
semantics.

## WindowPort

```ts
export type WindowPort = {
  readonly slots: Record<WorkbenchSlot, WorkbenchPane[]>;
  readonly activePaneId: string | null;

  openPane(input: OpenPaneInput): string;
  closePane(paneId: string): void;
  focusPane(paneId: string): void;
  movePane(paneId: string, slot: WorkbenchSlot, index?: number): void;
  pinPane(paneId: string, pinned: boolean): void;
  updatePaneParams(paneId: string, params: Record<string, unknown>): void;
};
```

## Docked Pane Protocol

Opening a pane:

```text
feature/command/extension requests open
  -> WindowPort.openPane
  -> windows store creates or focuses pane
  -> workbench slot renders pane owner
```

Closing a pane:

```text
user closes pane
  -> WindowPort.closePane
  -> pane owner receives deactivate/unmount signal
  -> pane removed from layout
  -> underlying session/runtime remains unless explicitly deleted
```

Moving a pane:

```text
drag or command moves pane
  -> WindowPort.movePane
  -> windows store updates slot/index
  -> layout persists
```

## Persistence

Persist:

- slot membership,
- slot chrome,
- pane order,
- active pane per slot,
- panel sizes,
- collapsed state,
- selected pane params,
- pinned state.

Do not persist:

- raw runtime content,
- stream chunks,
- provider requests,
- scaffold internals.

## Validation

- Open multiple panes in each slot.
- Switch active pane in each slot.
- Move a pane between slots.
- Close a pane without deleting its backing session.
- Reload restores the docked layout.
- Extension panes use the same protocol as native panes.

## Migration Branch Status

The active shell now mounts `WorkbenchRoot`, backed by `WindowPort` and
`stores/windows`. The legacy `LayoutTree`, `SlotFrame`, `HeaderPortal`, and
old mode registry have been removed from the source path; remaining header
controls now drive workbench pane visibility directly.
