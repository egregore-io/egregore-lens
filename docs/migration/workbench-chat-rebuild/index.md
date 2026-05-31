---
date: 2026-05-31
status: draft
topic: Whole migration plan for Lens workbench, chat, design system, windows, and extensions
---

# Workbench And Chat Rebuild

## Purpose

This plan describes the whole migration from the current Lens frontend to
a Parallax-style architecture:

- reusable design foundations, primitives, and patterns,
- a cleaner chat feature,
- session stores and live row buffering,
- four docked workbench slots,
- floating window protocols,
- extension contributions over the same workbench model,
- staged deletion of experimental paths.

The migration must keep Egregore as the runtime owner. Lens becomes the
workbench, display, projection, cache, and extension host layer.

## Document Set

Read in this order:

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

## Core Rule

The migration is not a rewrite into a new runtime. It is a frontend
ownership correction.

```text
Egregore:
  agents
  sessions
  providers
  tools
  scaffolds
  PACT
  canonical runtime events

Lens:
  workbench layout
  windows
  extension host
  UI display rows
  sqlite display indexes/cache
  renderer stores
  visual components
```

## Four Docked Slots

The docked workbench has four primary slots:

```text
+-------------+------------------------------+-------------+
| left        | main                         | right       |
| panel       | chat/window area             | panel       |
+-------------+------------------------------+-------------+
| bottom dock                                                |
+------------------------------------------------------------+
```

Each slot can multiplex panes. A pane is not necessarily a route. It is
a workbench item with an owner, lifecycle, focus state, and serialized
layout state.

## Floating Windows

Floating windows are not special feature code. They are panes detached
from docked slots into a floating layer. A floating window still has a
pane id, feature kind, owner, focus state, bounds, and restoration
rules.

## Extension Principle

Extensions contribute panes, commands, tools, scaffolds, modes, and
themes through the host. They do not import private workspace, chat,
or bridge internals.

Extension surfaces mount as workbench panes. Extension tools and
scaffolds register through Lens, but execute as Egregore-visible runtime
artifacts.
