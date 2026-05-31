---
date: 2026-05-31
status: draft
topic: Floating workbench window protocol
---

# 05 - Floating Window Protocol

## Goal

Floating windows are detachable workbench panes. They should use the
same pane identity and feature ownership as docked panes.

Do not build a separate floating-window feature system.

## Model

```ts
type FloatingWindow = {
  id: string;
  paneId: string;
  title: string;
  bounds: WindowBounds;
  state: FloatingWindowState;
  zIndex: number;
  alwaysOnTop?: boolean;
  minimized?: boolean;
  maximized?: boolean;
};

type WindowBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type FloatingWindowState =
  | "normal"
  | "minimized"
  | "maximized"
  | "snapped";
```

## Relationship To Panes

A floating window references a pane:

```text
WorkbenchPane
  id: "pane-chat-123"
  kind: "chat"
  sessionId: "session-abc"

FloatingWindow
  id: "float-1"
  paneId: "pane-chat-123"
```

The pane remains the owner of feature identity. The floating window
owns only screen placement and chrome.

## Float/Redock Protocol

Float:

```text
WindowPort.floatPane(paneId, bounds?)
  -> remove pane from docked slot list
  -> create FloatingWindow referencing paneId
  -> focus floating window
```

Redock:

```text
WindowPort.dockFloatingWindow(windowId, slot, index?)
  -> remove FloatingWindow
  -> insert pane into target docked slot
  -> focus pane
```

Close:

```text
WindowPort.closeFloatingWindow(windowId)
  -> if pane is closable, close pane
  -> if pane is not closable, redock or minimize depending policy
```

Minimize:

```text
WindowPort.minimizeFloatingWindow(windowId)
  -> keep pane alive
  -> hide floating frame
  -> expose restore affordance in bottom dock or window switcher
```

## Floating Window Port Additions

```ts
export type FloatingWindowPort = {
  readonly floatingWindows: FloatingWindow[];

  floatPane(paneId: string, bounds?: Partial<WindowBounds>): string;
  dockFloatingWindow(windowId: string, slot: WorkbenchSlot, index?: number): void;
  focusFloatingWindow(windowId: string): void;
  moveFloatingWindow(windowId: string, bounds: WindowBounds): void;
  minimizeFloatingWindow(windowId: string): void;
  maximizeFloatingWindow(windowId: string): void;
  closeFloatingWindow(windowId: string): void;
};
```

`WindowPort` may include these methods directly, or compose
`FloatingWindowPort`.

## Focus Protocol

Focus stack:

```text
focus docked pane
focus floating window
focus modal
focus popover
```

Rules:

- Floating windows sit above docked slots.
- Modals sit above floating windows.
- Popovers belong to their owner window/pane.
- Escape closes the topmost dismissible layer.
- Keyboard shortcuts target the focused pane/window.

## Bounds Rules

- Clamp floating windows to the visible app viewport.
- Restore offscreen windows into the nearest visible area.
- Store bounds in CSS pixels.
- On app resize, preserve relative position when possible.
- On monitor/display changes, re-clamp before rendering.

## Floating Window Types

Allowed first:

- chat,
- context explorer,
- file preview,
- extension surfaces,
- tool details.

Avoid first:

- settings,
- marketplace,
- extension management,
- full project rail.

## Validation

- Float a chat pane while it streams.
- Move and resize the floating chat.
- Switch focus to a docked pane and back.
- Redock the floating chat into `main`.
- Reload restores floating bounds.
- Floating extension surface uses the same chrome and focus rules.

## Migration Branch Status

- `WindowPort` exposes floating operations for float, redock, focus,
  move, minimize, maximize, and close.
- Docked workbench slots expose generic float/close controls for the
  active pane instead of feature-specific detach buttons.
- `FloatingWindowLayer` renders floating panes through the same pane
  resolver as docked slots.
- Floating windows can be dragged, minimized with a restore affordance,
  maximized, redocked to their source slot, and closed.
- Pinned or non-closable floating panes redock instead of deleting the
  backing pane.
