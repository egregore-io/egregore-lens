# Tabbed Surface Contract - standard-contract spec

Status: ENFORCED for the shipped tab-shell slice (2026-07-22)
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
- Ctrl+W (Cmd+W on macOS) in a strip uses the focused tab's identity. If
  focus is on another control in the strip, it uses the selected tab.
  Each physical press can close one tab. Repeated keydowns stay consumed
  even if closing the tab moves focus to its pane or the document body.
  Each strip calls its own close action. Fixed tabs, locked tabs, and a
  Session launcher without an open inspector leave the selection intact.
- Closing an inactive tab preserves the selected tab and its displayed
  content. Closing the selected tab lets the owning container choose a
  surviving tab.

## 2. Enforcement

The reusable tab-shell slice is enforced by
`src/ui/design/patterns/navigation/TabStrip.tsx` and `TabStrip.test.tsx`.
Files supplies the trailing `+` action and keeps each close action inside its
tab shell in `FileViewer.tsx` and `FileViewer.test.tsx`. Per-pane tab state is
owned through C31, not by this visual container. The shared keyboard rule
lives in `tabShortcuts.ts` alongside `TabStrip.tsx`. Workbench strips
pass pane IDs, file strips pass paths, and browser strips pass website IDs.
