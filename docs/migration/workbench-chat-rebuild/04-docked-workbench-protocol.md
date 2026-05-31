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
| `left` | navigation and workspace tree | projects, sessions, extensions, scaffold nav |
| `main` | primary work | chat, editor, extension surface, workflow canvas |
| `right` | contextual detail | inspector, context explorer, file preview, tool detail |
| `bottom` | operational dock | shell, logs, background agents, event timeline |

## Pane Model

```ts
type WorkbenchSlot = "left" | "main" | "right" | "bottom";

type WorkbenchPane = {
  id: string;
  slot: WorkbenchSlot;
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
  | "explorer"
  | "context"
  | "shell"
  | "settings"
  | "extension";
```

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

