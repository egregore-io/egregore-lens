# C47 — Mock-ups pane (T-332)

Status: 🟠 IN BUILD. Design approved by Operator on 2026-12-06 (`mockups-v1b.html`). Builder: box.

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
  decides whether a mock-up's own scripts run (Operator, 2026-12-06: `true`). Inline and same-origin
  `.js`/`.mjs` scripts run inside the sealed `lens-mockups` session with `connect-src 'none'`, no
  network, no navigation, and `disableDialogs: true`. Lens's isolated-world picker captures on
  `window` with `stopImmediatePropagation()` while picking is active and yields clicks back to the
  page when `picking: false`.
- **H6. Sealed session.** No permissions, downloads, new windows, nested webviews, navigation
  away from the document, or network. Only the host's own origin and `data:` images and fonts
  leave the session (`isAllowedMockupRequest`).
- **H7. Who may open.** `lens:mockup-open` and `lens:mockup-close` answer only the main frame of a
  Lens workbench window. A mock-up `<webview>` may attach only on the `lens-mockups` partition,
  hardened as browser guests are, and its guest is guarded per H6.

Enforcement: `electron/mockupHostCore.test.cjs` (node:test) and `electron/mockupHost.test.cjs`
(Electron: styles and scripts load; navigation, dialogs and network do not).

## Pane (P)

- **P1. Native kind `mockups`**, with cardinality 1 per region. Opening a mock-up while one is
  showing switches that pane, as Browser and Files do.
- **P2. Not in New pane.** No picker contribution is registered. The pane opens only by opening a
  mock-up: a chat attachment, a ticket's document link, Files ("Open in Mock-ups"), or the
  pane's own name menu.
- **P2a. Links route here.** `openFileInApp` and `openChatFileInRail` send an `.html` file under a
  `mockups/` or `<topic>-mockups/` folder (`isMockupPath`) to this pane instead of Files. Files offers
  "Open in Mock-ups" in its header for any HTML file.
  A link to a `<topic>-mockups` folder itself opens that folder's `index.html` in this pane
  (`mockupEntryPath`, T-1172), never Files' "a folder, not a file" error. This includes the Nerve
  Center mock-ups in internal-docs (under `.git`): H2/H3 root the mock-up at its own folder, so
  the `.git` segment above that root is never checked and nothing else under `.git` is served.
- **P3. Open by file and ticket.** `requestMockupOpen(path, {ticketId?, sourceAgent?})` is a one-shot
  request the mounted pane consumes, after `requestPaneActivation`. `sourceAgent` (T-1172) is the
  agent whose chat message held the link: `ChatTurn` provides it per agent row
  (`ChatFileSourceAgentContext`, `chatRowSourceAgent`: the row's agent byline, else its session
  lane's agent, never the operator), and the chat's file chips and attachment cards pass it through
  `openChatFileInRail` → `openMockupInPane`. The pane hands it to `MockupReviewHost` and keeps it
  across sibling-version switches.
- **P4. Frame.** The pane follows the surface frame (C46). It declares its controls unconditionally
  through `useSurfaceHeader(header)` (regardless of global `active` focus, so switching focus to
  Chat in `main` keeps the right-rail Mock-ups header intact without reverting to a duplicate canvas
  toolbar), exposing All mock-ups list toggle, Switch mock-up menu, version, Look/Note canvas tool,
  Compare when ≥ 2 versions exist, Edit text, Notes with open count, Approve, and info card, and
  never draws expand, split, pop out, dock or close. Only zoom/Fit and `Sandboxed` float
  bottom-left on the canvas (hidden while the All mock-ups list is open), keeping the mock-up
  artboard unobstructed; Notes opens as a floating top-right panel stopping above the bottom-right
  corner. The All mock-ups list (`MockupsListView`) scans the
  project's workspace resources (skipping internal resources and `node_modules`/`.git`) plus
  ticket-linked HTML mock-ups from the bundled Action Board’s shared C38
  integration snapshot, groups `-vN`/`_vN` siblings, filters by `All` / `In review` /
  `Approved` / `Superseded`, and switches projects cleanly.

## Notes, versions, approval (N)

- **N1. Element notes** use the file review's store and layer: `comments.review` (open, content,
  note, keep, remove, edit) and `ReviewLayer`, hosted by `MockupReviewHost` as `FileReviewHost` hosts
  Files. There is no second note store. A note carries the element key, rect and quote; a text
  edit saves a new version, as in Files. Only the canvas differs: `MockupCanvas` shows the shown
  version live (served from memory, H4) at its full page height, so the canvas scrolls rather than
  the page, and pins and marks sit over it in page fractions.
  - **Side-panel-owns-thread:** While the Notes side panel is open (`hideFloatingCardWhenNotesOpen`),
    the floating `ReviewNoteCard` over the canvas is suppressed while numbered pins remain on the
    artboard; the active thread or draft composer renders inline inside `ReviewNotesRail` with
    unsent draft/reply text preserved across panel open/close toggles. When the Notes side panel is
    closed, `ReviewNoteCard` floats on the canvas as usual.
  - **Mentions, status & operator identity:** Both draft and reply composers support `@mention`
    autocomplete from the recipients Files offers for the same file (`buildReviewMentionControl`):
    the project's linked agents (`useProjectCommentDelivery`), or, for a mock-up in no project
    (Downloads, internal-docs), the connected roster (`useCrossProjectCommentDelivery` with
    `includeRoster`), live mention chips, and the `"To send to an agent, type @"` hint. A note or
    reply that names an agent is sent to that agent at once through N2's batch path
    (`resolveReviewMentionTarget`, the exact entry, `mentionTriggered`; `directWithoutOwner` for a
    roster agent), as in Files (T-1172). Saved notes with `@mentions` display mention
    chips and a `"Not sent yet"` badge while `state === "unsent"` (plain notes without `@mentions`
    stay plain saved notes without `"Not sent yet"` noise). Local human entries use
    presentation-only operator attribution via `useOperatorIdentity({ projectId })` (notes are
    written without stamping a provider label, and generic local user entries resolve live for
    display from the exact-current trusted Nexus authority when linked and proved, falling back
    to `"You"` while unproved, never `"User"`) and a circular human initials/glyph avatar
    (`data-avatar="human"`), while agent entries keep `<Identicon>`.
- **N1a. Picking.** `lens:mockup-pick {webContentsId, picking}` arms Lens's script in an isolated
  world of a mock-up guest that this window hosts (`electron/mockupPicker.cjs`). The page can't see
  or call it, and it works whether scripts are on or off. Once armed it reports the page size
  (`{type: "size", width, height}`). Look (`V`, `picking: false`) yields clicks to the page so the
  user can interact with a scripted mock-up; Note (`N`, `picking: true`) and Edit text
  (`picking: true`) outline the element under the pointer (the outline sits outside `<body>`, so no
  key shifts) and on click report `{type: "pick", key, label, quote, rect}`. Both arrive as
  `lens:mockup-report`. The key is the review capture's child-index path (`element:0.3.1`). Reports
  carry a per-page nonce the page can't read, and malformed ones are dropped (`parseReport`). Note
  picks an element for a note; Edit text opens the element's text run, if the capture has one.
- **N1b. Versions and Compare.** Version switching supports both stored review versions in
  `comments.review` (e.g. text-edit revisions `v1`, `v2`, …) and sibling `-vN` / `_vN` HTML files in
  the same folder discovered via `workspace.readTree` (e.g. `mockups-v1a.html`, `mockups-v1b.html`).
  Stored review versions take precedence when more than one exists; otherwise sibling files populate
  the header version switcher. When at least two versions exist (stored or sibling), the header
  offers `Compare`, which opens `MockupCompareView` side-by-side: both artboards are served under
  independent Lens tokens (`picking: false` so both remain interactive), resize to their full page
  height via their own `guestId` size reports, share the pane zoom, show changed text-run counts
  when comparing stored versions, allows independent left/right pane selection when 3+ versions
  exist, contains zoomed artboard overflow within each pane, and exits cleanly via `Compare` or
  `Escape` (releasing compare tokens while retaining the primary token).
- **N2. Sending** uses T-1035's shared batch contract (`sendReviewSnapshot`, `reviewSnapshotItems`)
  with a delivery target from the T-660 file-owner path (`useFileOwnership`, `useMockupOwner`).
  There is no custom message path and no owner store. The Notes rail's Send ("Send N to <owner>")
  sends every unsent open note on the latest version in one marked batch; a mock-up in no project
  sends only its own (project-less) notes. The screenshot is the visible part of the artboard
  (`.mockups-canvas` / `.mockups-artboard`, `reviewSnapshotViewport`), captured with the pane's
  floating controls and Notes panel hidden. Capture references are same-machine only, and an
  off-machine send says that no image was delivered. Desktop check of the webview capture is
  still pending (T-1172).
  - **N2a. Owner (T-1172).** The owner chip (`FileOwnerChip`) sits in the pane header (or above the
    canvas without a frame) and changes the owner in Lens's store. The owner is, in order: the one
    stored in Lens (a cleared owner stays cleared); else the agent whose chat message opened the
    mock-up (P3 `sourceAgent`); else the nearest folder's legacy `.mockup-owner`, inside or outside a
    project. A default handle must name exactly one candidate (a local roster agent for a mock-up
    in no project, a linked agent of its project otherwise); it is then saved once with
    `setOwner`, never written to the mock-up's folder. In a project with no agent owner, Send goes
    to the project manager.
- **N3. Approve** records on the mock-up's project ticket via the bundled Action Board’s
  host-only `ticketReview.save` (writing flat primitive
  `mockup_approved_path`, `mockup_approved_version`, `mockup_approved_hash`, and
  `mockup_approved_at` metadata keys plus an `updateNote`, guarded by `expectedProjectId` and
  `expectedUpdatedAt`). The approval is bound to the displayed runtime visit and
  official integration. Cached or stale rows do not arm Approve: the ticket
  must match a successful current-visit C38 read and the current shared row.
  The shared C38 source supplies the saved item to both
  views. When open notes exist, Approve warns with the open-note count and still
  allows approval (keeping open notes saved). Both the header button and the All mock-ups list
  derive `in-review` / `approved` / `superseded` from that ticket record.

Enforcement (P): `src/ui/workbench/surfaces/__tests__/mockupsPane.test.ts` (a native kind with one pane
per region, not in New pane, not in the default layout), `mockupOpenRequests.test.ts`, and
`MockupsSurface.test.tsx` (no address in the pane's text, header controls, All mock-ups list toggle,
and Switch mock-up menu). Enforcement (N1): `MockupReviewHost.test.tsx`
(the shown version served from memory on the partition, a pick saved as a review note with key,
quote and rect, Send off and saying why, released on close; T-1172: default owner from the chat
agent, from `.mockup-owner` outside projects, a stored owner kept, the owner chip in the header,
Send all as one marked batch to the owner, and @mention candidates and delivery outside projects),
`openMockup.test.ts` (`sourceAgent` carried; `chatRowSourceAgent`), `MockupCanvas.test.tsx`, and the
picker's tests (`electron/mockupPicker.test.cjs`, and the Electron run in `mockupHost.test.cjs`).
Enforcement (N1b): `mockupVersions.test.ts` (stem parsing, numeric/suffix sibling sorting, changed
text-run count), `MockupCompareView.test.tsx` (dual webviews, independent size reports, shared
zoom, Escape exit, no rendered addresses), and `MockupReviewHost.test.tsx` / `MockupsSurface.test.tsx`
(header version switcher, Compare lifecycle, and 3+ version independent pane selection). Enforcement
(N3 / List): `mockupApproval.test.ts`, `mockupDiscovery.test.ts`, `MockupApproveControl.test.tsx`,
`MockupsListView.test.tsx`, and `MockupsSurface.test.tsx`.

Stages: H (with `MOCKUP_SCRIPTS = true`), P1–P4 (v23 pane header via `useSurfaceHeader` including
Look/Note, All mock-ups list view, Switch mock-up menu, and Approve; floating bottom-left zoom/Fit +
`Sandboxed`; and floating top-right Notes panel), N1, N1b (Versions & Compare), and N3 (Approve
recorded on ticket) are built and tested. N2 (Send all, @mentions, owner defaults; T-1172) is built
and unit-tested; the desktop check of the webview screenshot is pending.
