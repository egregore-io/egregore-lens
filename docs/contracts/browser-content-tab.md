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

- On a computer the Browser is one pane in two sizes, on the shared body of the
  list panes (`src/ui/workbench/listPane`). With room (712 px) the sites are a
  list beside the page, otherwise a drawer over it. The list holds a search
  that also takes an address, the open sites, the pinned ones, the sites on
  this computer and, while something is searched, the visited ones.
- At rest the page has the whole pane. The bar (list, back, forward, address,
  reload, pin, more) lies over the page and moves nothing. It comes when the
  pointer rests on the row with the tabs or on the mark at the top of the page,
  with a press on the site's address in that row, and with Ctrl/Cmd+L. It stays
  while the address is typed, a menu or the drawer is open, or the keyboard
  stands in it. It stands above the page on a new page, on one that did not
  open, and when it is pinned, which is remembered across restarts. While it is
  away a thin line shows that a page loads.
- Whether the page is as narrow as on a phone is chosen in the bar where there
  is room, and always in its More menu. Nothing of Lens lies over the foot of a
  page: sites put their own buttons there.
- The tab row and the bar show the host, with its port, never the page's title
  alone: a page can call itself anything. With room the title follows, quieter.
  A long host loses its port, then its beginning, so whose it is stays in sight. The list shows
  titles, with the address in the tooltip.
- A page that came over http from outside this computer and its local network is
  marked "Not secure" beside the address.
- That host in the tab row is a declared header item
  ([surface-frame.md](./surface-frame.md)). It goes while the bar is pinned.
- Ctrl/Cmd+L selects the whole address. Alt+Left and Alt+Right (Cmd+[ and Cmd+]
  on a Mac) walk back and forward without the bar. Electron takes exactly these
  from a real key press inside a website (`electron/browserGuestShortcuts.cjs`)
  and tells only the owning window, with the guest ID. Only the surface whose
  active guest it is answers. Keys that a page makes up are never taken.
  Escape cancels editing.
- What is typed is read by `askedAddress` only: an HTTP(S) address or a host
  opens, a file or another scheme is refused with the reason, and words go to
  the search engine chosen in Settings (DuckDuckGo, or Brave Search). Nothing is
  sent before Enter, and there are no suggestions from outside.
- A new page (`draftOpen`) has one field, the sites on this computer and the
  last visited ones. It creates no guest until something valid is submitted.
  Existing guests remain mounted meanwhile; their background title and
  navigation updates do not change the selected site.
- "On this computer" shows only what Lens was told (`listLocalhost`). Lens never
  tries ports. With nothing known the heading is not there.
- Pinned and visited sites are kept in this profile's own storage
  (`lens.browser.places`), never in the instance state and never sent. Name and
  password, the part after "#", addresses that carry something secret in their
  query, and pages of search results are not kept. The person clears the visited
  ones on the new page or in Settings.
- A page that did not open says so in plain words with Try again, and Open over
  http for a local https address. The browser's own reason stands below.
- Sites keep their full title and address on hover. A mark with the first letter
  stands for each; Lens asks no site for its icon.
- Other sites sleep only when the person asks. A sleeping site is faded and loads
  again when it is opened, where it was left.
- A press inside a page shuts menus of Lens that stand open over it. Lens only
  sees that the keys went into the page; it learns nothing else.
- A page saves a file only right after the person pressed something in it
  (`DownloadItem.hasUserGesture()`), or once when the person gave its address:
  typed it, chose a pinned, visited or local site, or reloaded such a page. It
  goes only through the system's Save window, one at a time for each page. For a
  given address the Lens window names the guest it hosts, or the site's session
  before the webview is mounted, and the exact address
  (`lens:browser-typed-address`). Main keeps that for 10 seconds and for one
  download that begins at it. A page cannot say it, and a site restored at the
  start or opened by a link in Lens does not count. Any other download is refused, also of a `blob:`
  or `data:` address. The name is suggested without folders and invisible
  characters. Lens picks no place for the file and never opens it. Chromium
  counts a press for five seconds, so a script may ask in that time; the Save
  window still asks the person. One rule serves the common session and the one
  of each site (`electron/browserGuestDownloads.cjs`).
- A page gets no device (USB, HID, serial) and may not attach a `<webview>` of
  its own.
- On a phone the drawer and the page keep one strip of website tabs, the compact
  header and the copy action. Tap the selected tab to edit the address.
- The open sites, the selection and the blank-draft flag belong to the surface's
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
open documents themselves are what is listed; websites are the only nested level.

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
- I4: every open site offers "Open in a new pane" (C22), on its row's menu and, for
  the one in front, in the bar's menu.
- I5: `dirty` is derived from the viewer's edit state; a save from either side
  of a bidirectional pair clears it on both.

## 4. Silent-violation mode this kills

Type-by-caller drift: an open path hardcoding "this is html" and diverging from
the router (the `[::1]` → `url` misclassification integrator caught is the seed
incident); and blank-pane tabs for unregistered types.

## 5. Known limits

- An address typed over an open page of another site gets a webview of its own
  in that tab's place, with that site's session (C21). Back does not return to
  the site before; the last visited sites do.

- A link in a page that asks for a new window (`target=_blank`, `window.open`)
  opens nothing and downloads nothing.

## 6. Out of scope

Tab container mechanics (C19), guest webview lifecycle (C21), pane promotion
mechanics (C22), viewer implementations.
