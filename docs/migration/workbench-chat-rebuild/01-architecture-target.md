---
date: 2026-05-31
status: draft
topic: Target architecture for the Lens migration
---

# 01 - Architecture Target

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
    WindowPort.ts
    ExtensionPort.ts

  stores/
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
```

Rules:

- Features consume ports.
- Stores implement ports.
- Workbench coordinates ports.
- Extensions receive restricted ports from `ExtensionHost`.
- Raw bridge calls stay in transport/stores, not feature components.

## Store Split

`WorkspaceProvider` should become a compatibility shell while state is
moved out.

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

stores/ui
  toasts
  modals
  popovers
  command palette

stores/extensions
  extension manifests
  enabled state
  contribution registry
  extension settings/storage
```

## Architecture Validation

- No feature imports `src/lib/ipc.ts` directly.
- No design component imports `stores`, `features`, `workspace`, or
  `transport`.
- No extension imports private `src/features/chat/*` internals.
- `WorkspaceProvider` shrinks over time, never grows.
- Chat can render from a mocked `ChatPort`.
- Workbench can render from a mocked `WindowPort`.

