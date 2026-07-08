# Workbench Glossary

Status: REFERENCE (2026-07-08)
Hub: [00-index.md](./00-index.md)

This glossary fixes the shared language for Lens workbench layout discussions.
It is naming guidance, not a new behavior contract. Behavior remains owned by
the relevant contract rows in `00-index.md`.

## Top-Level Terms

- **Workbench**: the full Lens application shell below/around the app chrome:
  header, main pane, left rail, right rail, bottom rail, floating surfaces, and
  native windows. The workbench is the layout system, not a specific pane.
- **Region**: a named workbench area that can host surfaces. Current region
  ids are `left`, `main`, `right`, and `bottom`.
- **Surface**: the addressable thing being opened, persisted, moved, split,
  docked, floated, or rendered. A chat, file explorer, Nexus chooser, settings
  page, or terminal can all be surfaces.
- **Pane**: the rendered instance of a surface in a region. In everyday
  discussion "pane" is the user-visible tile/tab/window; in code the durable
  identity is usually the `SurfaceInstance`.
- **Tab**: a selector for one surface among multiple surfaces in the same
  tabbed region. Tabs do not own context, routing, or identity; the surface does.

## Regions

- **Main pane / main region**: the central work area. Primary chats,
  full-page extension surfaces, settings content, and the initial Nexus terminal
  viewer open here unless a contract says otherwise.
- **Left rail / left region**: the left-side supporting region. It is for
  navigation or scoped support surfaces such as settings navigation or project
  files. It is not content-owned sidebar chrome.
- **Right rail / right region**: the right-side supporting region. It can host
  tabbed companion panes such as file explorer, Nexus contextual panes, side
  chats, or future support tools.
- **Bottom rail / bottom region**: the bottom supporting region. It can host
  lower-height tools such as shells, logs, terminals, or status-heavy panes.
- **Floating surface**: a surface detached from a region tree into an overlay.
  Floating changes placement only; it must not change the surface's bindings.
- **Native pane window**: a detached OS-level window for a surface. Like
  floating, it changes placement only and must not change bindings.

## Chrome

- **Header / app header**: the top application chrome controlled by the header
  contract. It seats global controls and context display; it is not a pane.
- **Title bar**: the application/window title area. It may display the active
  surface title or breadcrumbs, but it is not the source of surface identity.
- **Surface header / tile chrome**: chrome attached to a rendered pane/tile,
  such as a tab title, close button, split/dock affordance, or drag area.

## Binding Language

- **PaneContextBinding (C16)**: descriptive provenance/context. It can explain
  where a pane came from, but it is not execution authority.
- **ContextScopeBinding (C17)**: execution/read context for a surface. It tells
  scaffolds, explorers, terminals, and similar consumers what scoped resource
  they may read or act against.
- **Terminal pane (C18 planned)**: a normal surface that renders a terminal
  endpoint. The terminal is not a special rail or global dock; it is a pane.
- **Tabbed surface container (C19 planned)**: reusable tab behavior for regions.
  Tabs select surfaces; they do not own or mutate bindings.

## Usage Rules

1. Say **main pane** when discussing what the operator sees; say **main region**
   when discussing the layout protocol.
2. Say **surface** when discussing identity, persistence, bindings, routing, or
   reducer behavior.
3. Say **pane** when discussing the visible rendered unit.
4. Say **rail** only for the left, right, or bottom supporting regions.
5. Do not call extension-owned sidebars "rails" unless they are real workbench
   regions.
