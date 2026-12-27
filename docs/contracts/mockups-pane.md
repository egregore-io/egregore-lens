# C47 — Mock-ups pane
The shared review banner separates delivery from the next revision. Only
an active send spins. Acknowledged delivery and waiting for the next version
are static; a refusal is an error. This applies to mock-ups, HTML and PDF.

Status: 🟠 IN BUILD. Design approved by Operator on 2026-12-06 (`mockups-v1b.html`). Builder: box.

A pane of its own for reviewing HTML mock-ups. Lens itself serves and renders the mock-up,
sandboxed, on a canvas. Notes on elements go to the file's owner plus the agents they @mention
(Operator's routing rule, 2026-12-10). Versions can be compared, and
Approve records the decision on the mock-up's ticket. The person never sees a URL, host or port.
A mock-up is known by its file and its ticket.

## What is a mock-up

An `.html`/`.htm` file that is any of:
- under a folder named `mockups`, or named `<topic>-mockups`, or containing a `.mockup-owner` file;
- under a `mockups/` folder in a project;
- attached to a ticket as a document;
- opened with "Open in Mock-ups".

## Hosting (H) — Lens serves mock-ups in-process, with no server

**Mobile viewer.** The Lens owner connection registers the document with
the same host core. Its existing authenticated /lens server returns only
inert bytes under /lens/mockup-data/<token>/, never an executable page.
The renderer resolves relative styles, scripts, images and fonts under that
token into a bounded, opaque-origin sandboxed frame. Closing the document
or peer retires the registration. Holding an element on the phone opens the
same N1 draft and N2 Save/Send flow. A private channel from the current opaque
frame reports only bounded geometry and element anchors. Reports are untrusted:
they cannot save, send, select recipients, edit text or approve. Scrolling cancels
the hold. Ordinary taps interact with the mock-up. Edit text remains desktop only.

**Native page menu.** In a folder with HTML siblings, reserve index.html or
menu.html (also .htm, case-insensitive) for navigation. Lens lists immediate
HTML pages by filename, excluding those entries, hidden files and paths outside
the folder. The menu has no Note, Edit or Approve controls. Direct page links
open that page; Back to menu returns to the list for multi-page sets. A single
page opens directly, including a lone index. A failed index listing offers Retry.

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
  For stored versions, the renderer passes `review: {version, sourceHash}` with the file path.
  The desktop or mobile host resolves that file, checks the review digest through C39, verifies
  the pinned blob bytes and decodes strict UTF-8 locally. An invalid version, digest mismatch,
  oversize file or malformed text must fail visibly. Never substitute the current disk file.
  Compare uses the same path for each stored version. Preserve the original root for assets.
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
  `mockups/` or `<topic>-mockups/` folder (`isMockupPath`) to this pane instead of Files.
  File-tree selections follow the same rule. Other HTML opens here if a parent has
  a `.mockup-owner` marker. A late lookup must not override a newer selection.
  Plain HTML stays in Files. Files offers
  "Open in Mock-ups" in its header for any HTML file.
  A link to a `<topic>-mockups` folder itself opens that folder's `index.html` in this pane
  (`mockupEntryPath`, ), never Files' "a folder, not a file" error. This includes the Nerve
  Center mock-ups in internal-docs (under `.git`): H2/H3 root the mock-up at its own folder, so
  the `.git` segment above that root is never checked and nothing else under `.git` is served.
- **P3. Open by file and ticket.** `requestMockupOpen(path, {ticketId?, sourceAgent?})` is a one-shot
  request the mounted pane consumes, after `requestPaneActivation`. `sourceAgent` is the
  agent whose chat message held the link: `ChatTurn` provides it per agent row
  (`ChatFileSourceAgentContext`, `chatRowSourceAgent`: the row's agent byline, else its session
  lane's agent, never the operator), and the chat's file chips and attachment cards pass it through
  `openChatFileInRail` → `openMockupInPane`. The pane hands it to `MockupReviewHost` and keeps it
  across sibling-version switches.
- **P4. Frame.** The desktop right rail keeps Mock-ups alongside the other tabs. The toolbar sits below
  the strip. Back from Mock-ups selects the displaced right tab, or hides the rail if none remains.
  Phone keeps its drawer header. The pane follows the surface frame (C46). It declares its controls unconditionally
  through `useSurfaceHeader(header)` (regardless of global `active` focus, so switching focus to
  Chat in `main` keeps the right-rail Mock-ups header intact without reverting to a duplicate canvas
  toolbar), exposing All mock-ups list toggle, Switch mock-up menu, version, Look/Note canvas tool,
  Compare when ≥ 2 versions exist, Edit text, Notes with open count, Approve, and info card, and
  never draws expand, split, pop out, dock or close. Only zoom/Fit and `Sandboxed` float
  bottom-left on the canvas (hidden while the All mock-ups list is open), keeping the mock-up
  artboard unobstructed. On desktop the Notes header switches between a split (default,
  reflows the guest) and an overlay, remembered per operator in the local profile.
  Both locate the selected element. On phones Notes is a bottom sheet inside the drawer.
  The All mock-ups list (`MockupsListView`) scans the
  project's workspace resources (skipping internal resources and `node_modules`/`.git`) plus
  ticket-linked HTML mock-ups from the bundled Action Board’s shared C38
  integration snapshot, groups `-vN`/`_vN` siblings, filters by `All` / `In review` /
  `Approved` / `Superseded`, and switches projects cleanly.

## Design runs (R)

One design effort is one **run**: a mock-up folder with `design-run.json` and immutable revision
folders. Operator approved the Design Runs V2 interface. The pane reproduces it one to one with
Lens tokens. Only fixture values and simulated actions change.

- **R1. Manifest** (`lens.design-run`, version 1, `src-tauri/src-python/lens/domains/design_runs/manifest.py`).
  The run has a permanent `id`, a `title`, an optional `ticket`, and a `generation` that every publish
  advances by one. It lists `screens` (id, label, optional icon from Lens's fixed set, one or more
  `states`), `viewports` (id, `desktop`/`phone`, width, height), `directions` (id, letter, name, optional `from: {revision, reviewVersions}` for a branch) and `revisions`
  (id, label, direction, title, one `parent` or none, optional `references`, `files` with sha256
  hashes, `boards` keyed by screen/state/viewport with an HTML `entry`). `order` is the deterministic
  display order. `default` names a revision and one of its boards. Labels and filenames can change
  independently of identity. Ancestry comes only from `parent`, never from file names.
- **R1a. The canvas is a flow chart** (`designRunFlow.ts`). A direction is a frame around its versions, and
  a round line joins every version to the one it grew from, also across directions. Versions run to the
  right and the next row comes back to the left, and so do the frames. Rows are as long as shows the whole
  flow largest in the pane. A line leaves and arrives on a side without a neighbour, or runs beside the row to
  the edge of its frame, and never crosses the other versions there. The chosen version's
  line stands out back to the first idea. Directions without a parent get their own place, and a loop or a
  missing parent never hides a version. Zoom 100% of "Fit to pane" shows everything; the buttons zoom around
  the chosen version, the wheel around the cursor.
  A direction can be dragged by its name; its lines follow, Undo and Redo step through the moves, and a
  double-click on the name puts it back. The place is kept in this window's profile only (`flowMoves.ts`).
  Shift+click on a second version compares the two, the earlier one on the left.
- **R1b. The rail** lists screens and directions on one strip. The chosen direction opens with its versions,
  newest on top and a saved edit under its version. Choosing a direction chooses its newest version.
- **R1c. Pictures.** A version on the canvas is a still picture. One hidden guest makes them one at a time, only
  for versions in or near view, and keeps them as JPEG. Far from view neither the picture nor a page is
  mounted. A page that is still empty after loading is pictured once more after its opening; one that breaks or
  never finishes gives way to the next. Only the version being noted or edited is a live page.
- **R2. Validation.** Lens refuses unsupported formats or versions, duplicate IDs (including across
  kinds and revision labels), unknown parents or references, lineage cycles, a missing default,
  non-HTML entries, paths that are absolute, hidden, `..` or outside `revisions/<id>/`, symlinks that
  resolve outside the run, files missing or larger than the H3 caps, and changed hashes. A malformed
  update never replaces a run: readers fall back to the newest valid `.design-run/generation-<n>.json`
  and show why (`last_valid`).
- **R3. Publish** (`publish`). It takes `expectedGeneration` (0 for a new run) and adds directions and
  revisions, each from a source folder copied into `revisions/<id>/` read-only. Under an exclusive
  lock it validates against the prior generation, stages bytes, checks every reference, writes the
  generation file and then renames the manifest into place. Retrying an identical publish is harmless.
  A changed payload for an existing revision, a stale generation or a concurrent writer is a conflict
  with reload guidance. A failed publish leaves the previous generation usable and its staging swept.
- **R4. Review binding.** Each board's entry is an ordinary file in the review store (C39). Its review
  versions (v1, v2 from text edits) are separate from revision labels (C1, C2) and from legacy
  `-vN` siblings. A branch copies a revision's current text into its own files, so feedback never
  leaks between branches through shared bytes.
- **R5. Legacy.** A folder without `design-run.json` keeps index/menu pages, `.mockup-owner`,
  sibling versions and single-file review. Lens never writes a manifest into it.
  A `versions.json` in the folder, written by whoever makes the mock-ups, may name its directions, say what
  changed in a version and which page it grew from (`folder.py`, format in `docs/design-runs.md`). Without
  it a version grew from the one before it, and directions that share a title are named by their files.
- **R6. Rollback.** The `designRuns` experimental setting (on by default) is the run reader. Off,
  every path is legacy and each board file opens in ordinary file review; nothing on disk or in the
  review store is removed. The author guide is `docs/design-runs.md`.

Enforcement (R1–R3): `lens/domains/design_runs/tests/test_manifest.py`, with the six-screen,
97-screen and legacy fixtures in `lens/domains/design_runs/fixtures.py`.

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
    closed in floating mode, the selected thread returns to its pin; in split or sheet
    mode closing dismisses a clean thread and selecting a pin reopens Notes.
  - **Mentions, status & operator identity:** Both draft and reply composers support `@mention`
    autocomplete from the recipients Files offers for the same file (`buildReviewMentionControl`):
    the project's linked agents (`useProjectCommentDelivery`), or, for a mock-up in no project
    (Downloads, internal-docs), the connected roster (`useCrossProjectCommentDelivery` with
    `includeRoster`), and live mention chips read by the shared tokenizer (`mentionSpans` in
    `src/ui/features/comments/CommentMentions.tsx`, with `MENTION_START`/`MENTION_END`: an "@" at
    the start or after whitespace or an opening bracket or quote, so "(@ray)" counts;
    case-insensitive, "@RAY"; not followed by more name characters, so an email or a dotted name
    like @reviewer.ops@other-computer is no mention and shows no chip). The owner's chip is always FIRST:
    while writing it leads the field (the first line indented by its width so the mirror stays
    aligned). The guidance `"Mention @agent to route this note; Send sends all waiting notes"` is
    the field's tooltip, not a line in the box. **Saving stores ( slices 1–2).** Saving a
    note or a reply never sends and never captures, whether or not it names an agent; the note
    waits for N2's Send island. The saved text leads with the owner's `@name` through the shared
    `withOwnerLead` ("@manager I need this to change"); text that already mentions the owner keeps
    it where written. Each known `@mention` renders in place as the agent's chip (`MentionText`),
    at the note text's size and on its line. The card head shows the version (`v3`). Every saved note
    still waiting shows a `"Not sent yet"` badge and an unsent dot on its rail row and pin, and
    `"Sent"` once Nexus accepted it for a recipient. Local human entries use
    presentation-only operator attribution via `useOperatorIdentity({ projectId })` (notes are
    written without stamping a provider label, and generic local user entries resolve live for
    display from the exact-current trusted Nexus authority when linked and proved, falling back
    to `"You"` while unproved, never `"User"`) and a circular human initials/glyph avatar
    (`data-avatar="human"`), while agent entries keep `<Identicon>`.
- **Orientation.** Re-measure keyed marks on guest reflow without changing saved anchors.
  Selection and opening a thread centre its element in the exposed viewport, outline it
  and pulse the pin. Missing targets have no pin and say “Not in this version” in Notes.
  Legacy coordinate-only marks retain their saved positions.
- **N1a. Picking.** `lens:mockup-pick {webContentsId, picking, targets?, focusKey?}` arms Lens's script in an isolated
  world of a mock-up guest that this window hosts (`electron/mockupPicker.cjs`). The page can't see
  or call it, and it works whether scripts are on or off. Once armed it reports the page size
  (`{type: "size", width, height}`). Look (`V`, `picking: false`) yields clicks to the page so the
  user can interact with a scripted mock-up; Note (`N`, `picking: true`) and Edit text
  (`picking: true`) outline the element under the pointer (the outline sits outside `<body>`, so no
  key shifts) and on click report `{type: "pick", key, label, quote, rect}`. Both arrive as
  `lens:mockup-report`. The key is the review capture's child-index path (`element:0.3.1`). Reports
  carry a per-page nonce the page can't read, and malformed ones are dropped (`parseReport`).
  Size is converted to workbench CSS units before canvas zoom, so a viewport-height
  page cannot feed the host zoom back into its next height. Pick fractions are unchanged. Note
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
- **N2. Sending** ( simplified, Operator 2026-12-10: "check how many are mentioned, send them
  all in nexus") uses the one comment send path (`sendComment`, C40 "Sending to an agent") with
  the owner from the file-owner path (`useFileOwnership`, `useMockupOwner`). There is no custom
  message path, no owner store, no batch and no Retry. The one Send control is the **Send island**
  (`ReviewSendIsland` with `useReviewSendIsland`, shared with Files HTML and PDF) at the bottom
  right of the page. A design run shows one page at a time, so its Notes panel carries the same
  control for every other page with waiting notes (`WaitingNotes`), one line per version. A page
  whose own island is on screen has no line there. Both show only while notes wait
  (or to confirm a send) and holds `"Send N"`, the recipients and a hover list.
  - **Each waiting note is sent on its own (Operator's routing rule, 2026-12-10).** Send sends every
    waiting open note on the latest version (a mock-up in no project, only its own project-less
    notes). At Send, from the host's CURRENT delivery (live roster and links), each note goes to
    the file's assigned owner (by exact id, if it is a live agent now) plus the agents THAT note's
    text @mentions, de-duplicated, owner first: one ordinary Nexus send each, the note's text only.
    A name that is not exactly one live agent is not sent ("@reviewer isn't a live agent"); an owner id
    that is not live gets nothing and is shown not reachable; never a name fallback. A reply that
    mentions @peer goes to peer plus the owner; the thread's earlier mentions do not route it.
    Nobody else is a default: the project manager receives only if mentioned. Mentioning an agent
    never makes it a standing recipient of the note's thread.
  - **Nexus's result, per recipient, is what is shown**: "Sent to @a @b", "Not sent to @c: <Nexus's
    error>". There is no Retry, replay, admission, batch or retarget in Lens.
  - **Notes on an old version cannot be sent.** The island is disabled and says
    `"Switch to the latest version to send."`. Other disabled reasons (no owner and no mention,
    delivery unavailable) replace the recipients the same way.
  - **No screenshot.** Screenshots are a separate ticket: the send carries no picture or
    attachment, and the island and comment-box cameras are not part of the send.  is to be
    rebuilt on top of this simple send.
  - **Sending and Sent.** `"Sending N…"` keeps its count until the send ends; then
    `"✓ Sent N to <chips>"` shows once nothing waits, or the per-recipient failures stay shown.
  - **The island is file-owned.** The island (its phase and any in-flight send) belongs to the
    file under review, identified by its path. Re-selecting the **same path** keeps the same
    review, and an in-flight send completes this island. The Explorer's selection counter
    (`fileVisit`) advancing does **not** start a new review. Switching to a **different path**
    retires the in-flight send's presentation: the new file's island starts idle, and the old
    send, when it settles, never changes the new island's phase. The old send's receipt is still
    recorded for its own file. Mock-ups and Files HTML hold this by keying the review by path
    (`MockupReviewVisit key={path}`, `FileReviewVisit key={path}`); the reused `PdfFileViewer`
    resets its island on a path change and gates completion with a send ticket
    (`useReviewSendIsland`).
  - **N2a. Owner.** The owner chip (`FileOwnerChip`) sits in the pane header (or above the
    canvas without a frame) and changes the owner in Lens's store. The owner is, in order: the one
    stored in Lens (a cleared owner stays cleared); else the agent whose chat message opened the
    mock-up (P3 `sourceAgent`); else the nearest folder's legacy `.mockup-owner`, inside or outside a
    project. A default handle must name exactly one candidate (a local roster agent for a mock-up
    in no project, a linked agent of its project otherwise); it is then saved once with
    `setOwner`, never written to the mock-up's folder. With no agent owner, a note goes only to the
    agents it mentions; the project manager is no fallback (retired 2026-12-10, Operator's routing
    rule), and an unmentioned note with no owner is not sent.
- **N3. Approve** records on the mock-up's project ticket via the bundled Action Board’s
  typed `documented_by` link (target document path and exact version, with
  `docType: "mockup"`, approval, source hash and time on the link), guarded
  by `expectedProjectId` and `expectedUpdatedAt`. Legacy metadata is not
  approval evidence on a link-aware projection. The approval is bound to the displayed runtime visit and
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
quote and rect, Send off and saying why, released on close; default owner from the chat
agent, from `.mockup-owner` outside projects, a stored owner kept, the owner chip in the header,
saving only stores, the Send island sending each waiting note to its owner plus its own mentions
resolved live at Send (one Nexus send each, text only, Nexus's error shown, no Retry), older-version
refusal, @mention candidates and delivery outside projects, and the file-owned island: a same-path
re-selection keeps a pending send's island, another path's island stays idle when the old send
settles),
`src/ui/features/comments/mentionRoutingEnforcement.test.tsx` (Operator's routing rule of 2026-12-10, Sender's
HOLD H1-H3 and the real-app bugs: owner plus mentions, the owner's chip first and leading the
saved text, one tokenizer, no sticky membership, a reply routed by itself, no PM default),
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
`Sandboxed`; and docked Notes panel), N1, N1b (Versions & Compare), and N3 (Approve
recorded on ticket) are built and tested. N2 (the Send island, owner-plus-@mention sends resolved
live at Send per the rule of 2026-12-10, owner defaults; ,  simplified) is built and
unit-tested. Screenshots on send are out of scope here (, to be rebuilt).
