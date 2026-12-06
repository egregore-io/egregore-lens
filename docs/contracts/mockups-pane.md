# C47 — Mock-ups pane (T-332)

Status: 🟠 IN BUILD. Design approved by Earl on 2026-12-06 (`mockups-v1b.html`). Builder: box.

A pane of its own for reviewing HTML mock-ups. Lens itself serves and renders the mock-up,
sandboxed, on a canvas. Notes on elements go to the file's owner. Versions can be compared, and
Approve records the decision on the mock-up's ticket. The person never sees a URL, host or port.
A mock-up is known by its file and its ticket.

## What is a mock-up

An `.html`/`.htm` file that is any of:
- under a folder named `mockups`, or named `<topic>-mockups`, or containing a `.mockup-owner` file;
- under a `mockups/` folder in a project;
- attached to a ticket as a document;
- opened with "Open in Mock-ups".

## Hosting (H) — Lens serves mock-ups in-process, with no server

- **H1. No server, no port.** Mock-ups are served by Lens's own protocol handler on a private,
  in-memory session (`lens-mockups`), registered with `protocol.handle` at app ready
  (`electron/mockupHost.cjs`). Nothing listens on a socket. The address is internal to the pane
  and is never rendered, copied or sent.
- **H2. Root.** A mock-up may load files only from its root. In order, the root is: the project
  root that holds it, else the nearest mock-up folder above it, else the file's own folder
  (`resolveMockupRoot`).
- **H3. Containment.** Requests are GET only. Paths are checked lexically and again after
  `realpath`, and never escape the root or touch a dot segment. Only the allow-listed types in
  `reviewHtmlPolicy.cjs` are served, with `nosniff` and `no-store`. Caps: 16 MiB per file, 64 MiB per
  shown document (413).
- **H4. One token per shown document.** Every shown document is registered under a random token
  path. A version can be served from memory, so two versions can be shown at once. Tokens belong
  to the window that opened them and are dropped when it closes or calls `lens:mockup-close`.
- **H5. Scripts: one switch.** `MOCKUP_SCRIPTS` in `mockupHostCore.cjs` is the only place that
  decides whether a mock-up's own scripts run. It is off: the CSP forbids script and `.js`/`.mjs`
  are refused. Lens's own element picking runs in an isolated world and does not depend on it.
- **H6. Sealed session.** No permissions, downloads, new windows, nested webviews, navigation
  away from the document, or network. Only the host's own origin and `data:` images and fonts
  leave the session (`isAllowedMockupRequest`).
- **H7. Who may open.** `lens:mockup-open` and `lens:mockup-close` answer only the main frame of a
  Lens workbench window. A mock-up `<webview>` may attach only on the `lens-mockups` partition,
  hardened as browser guests are, and its guest is guarded per H6.

Enforcement: `electron/mockupHostCore.test.cjs` (node:test) and `electron/mockupHost.test.cjs`
(Electron: styles load; scripts, navigation and network do not).

## Pane (P)

- **P1. Native kind `mockups`**, with cardinality 1 per region. Opening a mock-up while one is
  showing switches that pane, as Browser and Files do.
- **P2. Not in New pane.** No picker contribution is registered. The pane opens only by opening a
  mock-up: a chat attachment, a ticket's document link, Files ("Open in Mock-ups"), or the
  pane's own name menu.
- **P2a. Links route here.** `openFileInApp` and `openChatFileInRail` send an `.html` file under a
  `mockups/` or `<topic>-mockups/` folder (`isMockupPath`) to this pane instead of Files. Files offers
  "Open in Mock-ups" in its header for any HTML file.
- **P3. Open by file and ticket.** `requestMockupOpen(path, {ticketId?})` is a one-shot request the
  mounted pane consumes, after `requestPaneActivation`.
- **P4. Frame.** The pane follows the surface frame (C46). It declares its items through
  `useSurfaceHeader`, and never draws expand, split, pop out, dock or close.

## Notes, versions, approval (N)

- **N1. Element notes** use the review layer's element key, rect and quote (`comments.review.note`).
  There is no second note store.
- **N1a. Picking.** `lens:mockup-pick {webContentsId, enabled}` arms Lens's picker in an isolated
  world of a mock-up guest that this window hosts (`electron/mockupPicker.cjs`). The page can't see
  or call it, and it works with scripts off. It outlines the element under the pointer (the outline
  sits outside `<body>`, so no key shifts). On click it reports `{key, label, quote, rect}` as
  `lens:mockup-picked`. The key is the review capture's child-index path (`element:0.3.1`). Reports
  carry a per-page nonce the page can't read, and malformed ones are dropped (`parsePick`).
- **N2. Sending** uses T-1035's shared batch contract (`sendReviewSnapshot`, `reviewSnapshotItems`)
  with a delivery target from the T-1034 owner path, or the note's stored project link. There is
  no custom message path and no owner store. Capture references are same-machine only, and an
  off-machine send says that no image was delivered.
- **N3. Approve** records on the mock-up's ticket (an action-item update and the approved version
  in ticket metadata). The list derives in review / approved / superseded from that record.

Enforcement (P): `src/ui/workbench/surfaces/__tests__/mockupsPane.test.ts` (a native kind with one pane
per region, not in New pane, not in the default layout), `mockupOpenRequests.test.ts`, and
`MockupsSurface.test.tsx` (served on its own partition, no address in the pane's text, released on
close).

Stages: H and P1–P3 are built and tested. The frame header items (P4) wait on Earl's call between
header items and floating islands. N is in build.
