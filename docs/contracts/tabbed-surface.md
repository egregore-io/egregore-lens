# Tabbed Surface Contract - standard-contract spec

Status: PLANNED (2026-07-08)
Tracker row: C19 in ./00-index.md
Origin: right rail already behaves like a tabbed surface; bottom and future main workbench tabbing need the same generic contract.
> Hub: [00-index.md](./00-index.md)

## 0. Decision

A tabbed surface is a layout container that can host multiple independent
surfaces in the same region without changing each surface's binding identity.
Right rail is the current implementation pressure. Bottom and main tabbing are
future consumers.

## 1. Boundary

- Tabs select which surface is visible.
- Tabs do not create, mutate, merge, infer, or resolve `ContextScopeBinding`.
- A surface's `ContextScopeBinding`, `PaneContextBinding`, `chatBinding`,
  associations, and params travel with the surface, not with the tab container.
- Tab titles are display state only. They are not routing, context, or dedupe
  authority.
- A tab item is one visual shell containing its tab activation button and its
  optional action button. A close action remains separately accessible but is
  visually inside that shell.
- `TabStrip` owns a trailing-action seat immediately after the final tab.
- Tab selection changes visibility only. It never owns or initializes pane
  state.
