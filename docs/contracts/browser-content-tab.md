# BrowserContentTab Contract - standard-contract spec

Status: DRAFT (2026-07-08) · author designer · review Integrator (+ Architect/Implementer)
Tracker row: C20 in ./00-index.md
Origin: the browser/preview surface (the design notes §2) routes every opened item to a content-category tab (pdf, spreadsheet, presentation, document, html, image, url/live). Operator: each category is its own tab type, natively contracted.
> Hub: [00-index.md](./00-index.md)

## 0. Decision - what owns this seam

A browser content tab is one open item inside a C19 tabbed-surface container,
typed by content category. The category decides the renderer and capabilities;
nothing else does. Core owns the category registry and the router
(`contentTypeFor`); viewers register per-category. The tab container stays C19:
tabs select visibility only.

## 1. The derived record

> **OWNERSHIP CORRECTION (Operator, 2026-07-08, second ocular): the split is by SOURCE,
> not content type. A PATH → FILES; a URL → BROWSER. ALL files are owned by Files —
> pdf, image, document, spreadsheet, presentation, AND .html files. The Browser is
> web-only. So the only Browser content categories are `url` and `live`; every
> path-backed view (including the PDF viewer) moves to the Files domain. A localhost
> dev-server URL still opens in the Browser because it is a URL, not a path.**
> This §1 record below is pre-correction and is being reshaped — the Browser tab is
> now url/live only; path-backed file tabs belong to a Files-domain contract.

```ts
// Browser (post-correction) — web only:
type BrowserContentCategory = "url" | "live";

// All path-backed categories (pdf, image, document, spreadsheet, presentation, html,
// code, markdown) are owned by FILES, not the Browser. The router sends every PATH
// source to the files domain; only URL sources open a Browser tab.

type BrowserContentTab = Readonly<{
  id: string;
  title: string;
  contentType: BrowserContentCategory;
  source: Readonly<{ kind: "url"; url: string }>;
  mode: "preview" | "source" | "edit";
  dirty: boolean;
  capabilities: Readonly<{ editable: boolean; annotatable: boolean; agentDrivable: boolean }>;
}>;
```

## 1.5 Surface shape (Operator, 2026-07-08 — CORRECTED same day)

- T-1550/T-1555. Browser has one strip of website tabs. File tabs live in Files.
  Resting the pointer on the website strip reveals the address bar over the page.
  Focus keeps it visible. Pinning reserves space below the tabs and persists locally
  across restarts, independently of the Files path bar. Empty and new tabs show
  the field without a hover. The phone drawer keeps its compact header and copy
  action. Tap the selected tab to edit the address.
- Ctrl/Cmd+L selects the address in the focused Browser. Electron forwards that
  shortcut from a website only to its owning window with the guest ID. Only
  the matching active guest's surface responds. Escape cancels editing.
- Browser website titles stay on one line, truncate with an ellipsis, and
  expose the full title and URL on hover. The `+` button stays visible beside
  the scrolling website strip and opens a blank URL draft without replacing
  the current website. A blank draft creates no guest until a valid HTTP(S)
  URL is submitted. Existing guests remain mounted while the draft is active;
  their background title/navigation updates do not change the selected tab.
- Website tabs, selection and the blank-draft flag belong to the surface's
  C31 instance-state record. The draft is UI state, not a content category or
  a synthetic `about:blank` guest binding.
- An external “Open in app” request selects the tab for an already-open target
  or appends and selects a new tab. It never navigates the currently selected
  tab away from its target. Browser targets use normalized URLs; Files targets
  use resolved paths. Explicit address-bar navigation still navigates the
  current website tab.
- Revealing Files or Browser for a link preserves the existing surface's
  context binding and instance state; it does not reopen it with a new context.
- An explicit “Open external” action accepts HTTP(S) URLs only. On Linux the
  desktop opener starts with the account's home and desktop XDG settings,
  excluding XDG directories supplied for a private Lens profile. The opener
  owns default-browser and `BROWSER` resolution. Lens keeps its own profile
  and environment.

Earlier "top = capability selector" wording is dead — Operator corrected it: the
top strip is the open documents themselves; websites are the only nested level.

Neither strip owns context or routing. The browser surface itself is NATIVE — a
registered pane contribution like the terminal, never a manifest plugin (Operator
2026-07-08; the spike's plugin form was scaffolding only).

## 2. Derivation rules

- `contentType` is derived ONLY by the registered Browser URL router
  (`browserContentTypeForUrl`). No caller may pin a category the router would
  not derive.
- Any path-backed source is rejected by the Browser open path and routed to the
  Files domain instead.
- Source ownership is absolute: Files owns path/artifact sources and may choose
  file viewers; Browser owns URL/live sources and may resolve a C21 guest. A
  file that happens to contain HTML is still Files; a localhost dev server is
  Browser because it is a URL.
- Localhost detection treats `localhost`, `127.0.0.1`, `::1`, AND bracketed
  `[::1]` as loopback (`live`), covering IPv6 forms.
- Capabilities come from the per-category viewer registration, never per-tab
  ad-hoc.

## 3. Invariants

- I1: every openable category has exactly one registered viewer; opening an
  unregistered category fails loud at registration/open, never a blank tab.
- I2: one tab per open item, typed by category — categories do not group items.
- I3: a tab is NOT context, routing, dedupe, or nav identity (C19 boundary);
  bindings (C13/C16/C17/C21) travel with the surface, not the tab.
- I4: every tab renders the open-in-new-pane affordance (C22).
- I5: `dirty` is derived from the viewer's edit state; a save from either side
  of a bidirectional pair clears it on both.

## 4. Silent-violation mode this kills

Type-by-caller drift: an open path hardcoding "this is html" and diverging from
the router (the `[::1]` → `url` misclassification integrator caught is the seed
incident); and blank-pane tabs for unregistered types.

## 5. Out of scope

Tab container mechanics (C19), guest webview lifecycle (C21), pane promotion
mechanics (C22), viewer implementations.
