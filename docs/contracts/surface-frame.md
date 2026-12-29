# Surface frame

Status: IN BUILD. Frame, action list, items API, shortcuts and the four
first adopters are implemented in source with tests. Running-app check of
every placement pending a reviewer pass.
Owner: workbench layout. Registry: [00-index.md](./00-index.md) (row C46).
Related: [header-seating.md](./header-seating.md) (H0),
[surface-header-descriptor.md](./surface-header-descriptor.md) (C36),
[overlay-host.md](./overlay-host.md) (L7), [tabbed-surface.md](./tabbed-surface.md) (C19).
Approved design: surface header mock-ups version 2 (Operator, 2026-11-25:
"these are good"), direction A, one row.

## What it is

Every surface except the left rail wears ONE frame, in every placement:
main tile, split pane, right-rail tab, the expand layer, popped out
(overlay) and its own window. The frame owns the GENERAL header; the
surface supplies only its INDIVIDUAL items, as data. One row, about 36 px:

```
[mark crumb title] [items ...]              [tools ...] | [⤢ ⋯ ×]
 identity (frame)   individual, muted, always shown       general, revealed from the header strip
```

- The left rail is not a container and has no frame (it opens surfaces;
  its band order stays under L6).
- Work area: each desktop pane seats its tab strip in
  the frame row when the strip is visible. Tabs replace the title and mark.
  Tab items appear once. The leading control, details card, surface tools
  and window menu remain available. Double-click the selected tab to expand
  when available. Overflow uses the space left after controls and keeps
  the selected tab visible. Without a strip the normal identity remains.
  Phone and right rail retain their separate seating policies.
- v23 rail header: the right rail's tab strip is its header. A lone rail
  pane (no pair, not expanded) has its row seated at the end of the strip,
  without its identity (the tab names it): the pane's items, then the
  corner capsule. Mock-ups keeps its toolbar below the strip to preserve tab navigation.
  When two rail panes are paired in a split, each draws its own row.
- **A large side pane has one row**: the strip, with the pane's row at its end
  and the size button in sight. This holds for every rail pane, also one of a
  pair and one that declares nothing. The tabs stand at the left edge. Mock-ups
  brings its whole toolbar and name along; it folds by its own thresholds, so
  the size button never leaves the row. Only without a strip (the rail is
  closed, the narrow form) does a large side pane draw a row of its own, and
  the strip is not drawn above it: the row stands on the top line. In every width
  "Hide side panel" ends the large size and puts the pane away, and "Show side
  panel" brings the same pane back small. The size button keeps the keyboard
  wherever its row goes.
- **Choosing another tab while a pane is large** shows that tab, large too: in
  the rail any tab of the strip, in main any tab of the same pane
  (`focusSurface`). Opening something new, closing the large tab and moving a
  tab away end it as before.
- **A large pane of the centre has one row too**: its own, on the top line, with
  its tabs left and the size button right. It covers the rail, so the strip is
  not drawn and the title bar offers "Show side panel". The way back is the size
  button or that one, which ends the large size and shows the rail. Whatever
  else opens or chooses a rail pane (a link, an agent, a shortcut) ends it as
  well (`uncoverSide` in the layout reducer).
- **Escape** gives a large side pane its small size back, through the Escape
  coordinator, after dialogs, floating panes and a rail that a narrow window
  opened over the panes, and before a takeover. It does
  nothing for main, on a phone, from a terminal or a dialog, or when something
  used the key. A surface that uses Escape calls `preventDefault` before the
  event reaches the window.
- v23 rail pair: Split right / Split down in the right rail pair the pane
  with another open tab of its stack (the next, else the previous) instead
  of opening a copy; with no other tab the second pane is the New pane
  picker. The second pane (the companion) carries Swap (trade with the
  showing tab beside it) and × (back to the tab strip; it is not closed).
  The rail widens while the pair sits side by side.
- A surface never draws expand, split, pop out, dock or close.
- Files on a computer declares `growsInPlace` and no items: its file, its tools and its menu are
  one bar in its own body ([editor-plane.md](./editor-plane.md)), so the frame
  shows only the general header. On a phone it declares its items as before.
- Browser on a computer declares `growsInPlace` and one item, the host of the site in
  front, which brings its bar ([browser-content-tab.md](./browser-content-tab.md)).
  With the bar pinned, or on a new page, there is no item.

## Invariants

1. **One action list.** `surfaceFrameActions(input)`
   (`src/ui/workbench/frame/surfaceFrameActions.ts`) returns every general
   action with `enabled`, a one-line `reason` when it cannot apply, its
   key, and whether it is drawn in the row. The row's icons, the ⋯ menu, a
   right-rail tab's right-click menu and the keyboard shortcuts all come
   from it.
2. **Placements differ only by policy.**

   | Action | main | split | rail | popped out | window |
   | --- | --- | --- | --- | --- | --- |
   | Expand (Restore while expanded) | row | row | row | – | OS |
   | Split right | row | row | row | – | – |
   | Split down | menu | menu | menu | – | – |
   | Move to center | – | menu | menu | – | – |
   | Move to the right side | menu | menu | – | – | – |
   | Open in its own window | row | row | row | here | – |
   | Move to … window (one row per other OS window) | menu | menu | menu | – | – |
   | Copy link | menu | menu | menu | – | – |
   | Keep tab open | – | – | menu | – | – |
   | Close | row | row | row | row (puts it back) | OS |
   | Close the others | menu | menu | menu | – | – |

   "row" = drawn in the corner capsule as well as listed in ⋯. The v23
   capsule order is the same everywhere: Split right, Expand, Open in its own window, ⋯,
   Close; an action that cannot apply here is left out of the capsule.

   Builds do not split panes (`paneSplittingEnabled`, on in the dev server or
   with `LENS_PANE_SPLITTING=1`). Split right, Split down, Dock left and their
   keys are not offered then, and whatever asks for a second pane gets a tab in
   the pane that is there. Only the terminals keep a pane at the bottom of main.

   What cannot apply now is not in the menu and its row icon is not drawn;
   `surfaceFrameActions` still carries the reason ("main lane stays open",
   "one ticket per rail"). The menu has no heading: the surface's title is
   its accessible name.
3. **No dock.** No action, label or control is a dock. A popped-out
   surface only closes, and closing (or Esc) puts it back in the region it
   came from: into the right rail as a tab of the rail again, into main or
   bottom beside the active tile. A surface reaches the rail by opening
   there or via Move to the right side from main/split (disabled and refused for
   exclusive surfaces, exclusive destination claims, or views that lock the
   right rail closed); dragging is a later step. Moving an expanded pane
   restores it into its destination region, and moving the selected center
   pane reconciles main navigation to the surviving center selection. Splitting
   an expanded pane reveals the split. A singleton keeps its slot while popped out; the frame disables
   splits and moves that would duplicate it. If an older layout already
   parked a second singleton in the origin, a spare region takes the
   displaced tile. At full capacity it stays open as an extra popup; its
   explicit Close dismisses it. A locked occupant keeps its slot.
   Open in its own window makes the floating pane active and focuses its frame. Escape
   or Ctrl+W there returns the pane and focuses its frame in the origin.

   ** (Operator 2026-12-09: popping out means a real OS window).** In the
   desktop app, Open in its own window (the capsule, ⋯, the tab's right-click
   menu, Ctrl+K Ctrl+F) and dragging a tab out of the window move the tab,
   with its state (draft, queue, scroll, surface state, unsaved file edits
   as kept drafts), to a new OS window; "Move to … window" moves it to
   another open window. Each OS window has its own layout, saved under its
   own key and mirrored in Lens main, and restored on the next start. A
   pop-out's title-bar × and the OS close return its tabs to the main window;
   Esc never closes it. The in-window float
   above stays only where native windows are not available (the browser
   build, the phone layout). The ticket's own Pop out stays its modal
   pop-up; the main chat lane (Workspace), the Brief and takeovers never
   leave their window.

   **.** On desktop, Float in an agent row’s context menu uses
   `nav.openSurface` with `floating: true` and the exact conversation binding.
   The host admits this placement on chat surfaces only. It focuses a
   matching float first, detaches a matching tile with its return position
   (including a parked rail), or creates a fresh floating conversation if
   none is open. A same-name session with a different binding stays in place.
   No companion pane opens. Phone rows omit this desktop action.
4. **Folded into the corner at rest (v23 corner capsule).** On a fine
   pointer the general controls are folded into three faint dots at the
   row's top-right corner. The pointer at that corner, keyboard focus on one
   of its controls, or its open More menu grows the dots into the capsule
   (a soft overshoot, the icons arriving one after another); it folds back
   when none of those holds. Hovering the rest of the header, or the pane
   body, does not open it. The controls stay in the tab order, so Tab
   reaches them. The same rule applies when the strip sits in the app
   header. Reduced motion keeps the states and drops the animation. Touch
   devices always show the capsule open, and a popped-out surface always
   shows its Close button.
   **A pane made for two sizes** declares `growsInPlace: true`
   (`SurfaceHeaderDeclaration`). It is opt-in for the small size; every other
   pane keeps the rules above and the plain Expand, and changes size without
   the motion. For such a pane:
   - The frame draws its own Expand (Restore while large) in the row at rest,
     beside the folded capsule and at every fold level. It is still the
     frame's action, never the surface's.
   - Alone in the right rail it grows out of its place over the whole centre,
     right to left, and shrinks back the same way. Its right edge stands
     still. Only the width of the one mounted element changes, so text, edit
     mode, cursor and scroll stay, and it lays itself out for every width on
     the way. Pressed again on the way, it turns round where it is. The centre
     keeps its width and is covered. Reduced motion changes size at once.
     While it moves, `--side-motion-end` on the centre is the width it will
     have, so a part with no room there can give way first.
   - The tab strip moves with it.
   - Its border has a visible grip in both sizes. Pulled over 84 percent of
     the centre the pane takes all of it. Pulled back from the large size it
     keeps the width it was let go at. A double click changes the size and
     goes back to the last width.
   - In main, on a phone and in the narrow form it expands like any other
     pane; in a rail pair it changes size without the motion.
5. **Items always shown, muted.** A surface's own items are never hidden
   at rest.
6. **Folding by the row's own width**, not the window's: ≤520 the crumb
   goes; ≤440 the row icons fold into ⋯, with the same reveal rules (a
   rail tab keeps its close on the tab); ≤400 words become marks. An item
   leaves the row at the level its `fold` names (1: ≤520, 2: ≤440, 3: ≤400,
   4: ≤330) and is listed first in ⋯. A placement with no menu (popped out,
   window) folds nothing. The mark never goes; the identity shortens last,
   after an item marked `grow` (a ticket's title) has given up its room.
7. **Shortcuts** come from the same action table. `WorkbenchShell` registers
   them once through `useSurfaceFrameHotkeys`. A shortcut targets the surface
   that owns keyboard focus, including its header controls and menus. A focused
   right-rail tab owns Ctrl+W even while another tab is selected and its menu
   is closed. The Session tab targets its existing Brief inspector. The
   tabbed surface contract (C19) also governs focus on strip controls and
   tabs within a pane. Closing a background tab preserves the surviving
   selected surface and the body displayed in its stack. A fallback is selected only
   when the selected surface is removed. If the focused tab is locked, both
   tabs stay open. A chord
   started in a frame keeps that surface when the palette takes focus. Outside
   a surface, workbench shortcuts use the active pane.
   Ctrl+K Ctrl+M expand, Ctrl+\ split right, Ctrl+Shift+\ split down,
   Ctrl+K Ctrl+T move to center, Ctrl+K Ctrl+F pop out, Ctrl+K Ctrl+O own window, Ctrl+K Ctrl+L
   copy link, Ctrl+W close. Holding Ctrl+W or Cmd+W closes at most one
   tab, pane or ticket popup until W is released. Ctrl+K alone still toggles the command
   palette. Both chord strokes require Ctrl (or Cmd). Within 1.5 s the second
   modified stroke runs an available action and closes the palette. Plain
   letters continue to enter the focused query. Standalone frame shortcuts
   leave the palette and its background panes intact. While another modal
   is open, it owns the keyboard. A focused terminal receives control keys
   such as Ctrl+W (byte 23) and Ctrl+K (byte 11) through its PTY.
   Double-clicking the title expands; double-clicking a rail tab keeps it
   open.

## Agent session tools
The desktop Nexus session contributes a tools trigger to its frame row.
It opens the editable panel beneath the trigger. Pinning keeps it open during
outside interaction. Collapse, order and hidden tools persist independently
for each exact gateway, agent, session and optional remote node in this Lens
profile. The panel follows the session binding. A declaration with `inlineSessionTools` seats Agent details and Session brief inside the panel, preserving the shell’s existing brief action for the same surface. The pane still owns its Inbox
and Shell destinations. Phone keeps the bound agent sheet.

## The items API

A surface declares, from inside its render, with a memoised value:

```ts
useSurfaceHeader({
  identity?: { mark?, title?, crumb?, card?, phoneAgent? }, // phoneAgent: bound sheet identity, settings and inbox
  items?: [{ id, label, icon?, state?, tone?, kind?: "item" | "tool",
             display?: "chip" | "text" | "icon", onSelect?, pressed?,
             options?: [{ id, label, icon?, selected, onSelect, disabled? }],
             disabled?: reason, fold?: 1 | 2 | 3 | 4, grow?, content?, menuContent? }],
  link?,       // what Copy link copies
  popOut?,     // the surface's own pop-up, still drawn by the frame
  keepOpen?,   // { kept, onToggle } for a replaceable tab
}): boolean    // true when a frame draws it
```

- Hovering a details card preserves keyboard focus in the current field, including when the preview closes.
- An item with a dropdown can supply its existing menu rows as `menuContent`.
  When it folds, More hosts those rows in a submenu. The surface keeps its
  confirmation dialogs mounted independently of either menu trigger.
- Outside any frame the hook does nothing and returns false, so a surface
  may keep its own bar there (tests, standalone embeds).
- Declarations live in a keyed store (key = surface id) so every seat
  (pane row, rail strip seat, expand layer) draws the same declaration. Two mounts of one surface
  (the expand layer) publish to one key; the latest wins and retiring one
  never clears the other.
- Bundled code and plugins import it from
  `src/ui/workbench/frame/surfaceHeader.ts`.

## Relation to H0 and C36

- H0's main title seat now lives in each work-area pane's row.
  When the surface declares no identity the shell's row extras
  (`TileRowExtrasContext`: explicit `HeaderControls`, else the C36
  descriptor, else the generated chip; app pages get their page controls)
  are drawn as the frame's identity, and `HeaderRightControls` among the
  tools; a declaration replaces both. The chat's Brief button sits before
  the corner capsule of the tab the Brief follows.
- **The "occupies main" refusal is lifted** (2026-11-25):
  `assertSurfaceHeaderControlsDrawable` replaces
  `assertHeaderRightControlsMainSurface` and refuses only a seat that is
  not a component. Header items work in every placement.
- The panel-wide "Maximize side panel" in the app header is removed; the
  frame's expand is the one expand per pane.

## First adopters

| Surface | Identity | Items | Removed bespoke chrome |
| --- | --- | --- | --- |
| Nexus agent lane (`plugins/lens.nexus/ui/laneHeader.tsx`) | avatar, name, details card (harness, headed, state, model, folder, session; no attach) | harness mark, state (working + time, idle, waiting on you, held, offline), interrupt while working, Chat \| Terminal for a headed agent (runtimeCapabilities says attach), disabled with a reason offline | the C36 title chip and right zone in main are replaced by the declaration |
| Ticket, rail and pop-up (`actionBoardTicketHeader.tsx`) | status ring, number | title (folds first), owner picker, priority, update age, Edit | the ticket's own Pop out; the pop-up's Dock and Link; the body keeps its reading title, status and type chips. Its owner, priority, age and Edit appear only in the frame |
| File viewer (`FileViewer.tsx`) | path crumb, file name (in the Files rail: the pane's own "Files"; the path and owner move to the hover strip, ) | saved state while editing, Find opens the mounted source editor's search field in either keymap | frame-row Read \| Edit; the switch stays in the file pane, with accessible labels at narrow widths |

** / Files owns the editor.** The desktop project and
working-folder tree is a transient drawer inside Files. All files toggles it
and Up reveals the current file. Escape, the backdrop, choosing a document,
and the drawer close button dismiss it. Opening or closing it must never
reserve a column, resize or remount the editor. Old treeOpen preferences do
not pin a drawer. Folder expansion and document state remain pane-owned.
The desktop file tabs seat Read/Edit and the editor's compact tools trigger.
A seated editor may render that trigger inside the optional EditorTools
component supplied by Files. Files owns placement and lifetime. The editor
owns actions and must offer them locally where that seat is absent.
On phones All files and the selected file share the full width
in turn. Code, Markdown, PDF, contributed editors including Slides, and plain HTML
use the same Files header tabs. C47 mock-ups open in their own right drawer. The tree follows
the selected path on each visit without undoing later manual folder changes.
Files retains open paths, folder expansion and up to 32 recent tree and reader
scroll offsets in its surface snapshot. Reader offsets belong to a path and view.
The path (editable) and the file owner sit in a strip that
shows on hover under the sub-tabs and docks when pinned; the frame row keeps
the pane's own identity, "Files", with the file tools. The pane is always
titled Files; layouts saved with the old "Editor" title still restore to the
open file. Switching sub-tabs never closes a tab or loses a draft.
Opening a local file from chat selects that file's tab in Files in the right
rail without replacing the center chat. A refused rail admission does not
fall back to center. Files in center is explicit; moving the pane preserves
its identity, bindings, and drafts. Center participation in Back/Forward is
per pane, not per file or sub-tab. While that pane is elsewhere, an empty
right rail offers New pane instead of creating a duplicate.
The expanded left rail also has a primary **Files in center** shortcut,
including when a project replaces the Workspace band. It is pinned to the
collapsed rail by default and can be unpinned or restored from the expanded
shortcut's context menu.
| Nexus channel | # mark, name | member avatars with the same roster and Add/Remove under More when folded | the right-zone members control in main |

A linked channel shows Members only when the Gateway and channel in its binding
agree with its pane and the connected source. Roster reads and Add/Remove name
that Gateway. Changing the connection retires an open dialog, including after
a round trip to the same Gateway. An unlinked channel captures its current
Gateway for the same reads and writes. Each opening of Add waits for its own
roster before offering candidates or accepting submission. Closing a dialog
retires any remaining writes in its batch. Add and Remove move keyboard focus
into the dialog and keep Tab and Shift+Tab inside it. Closing the dialog
returns focus to the Members button or, in a narrow pane, to More.

The lane's Terminal face is the agent's daemon pty, the same endpoint as
the brief's "Open terminal" (`agentTerminalEndpoint`): "it is just a facet
of the terminal, like if I did nexus attach manager inside a terminal". The
chat stays mounted behind it. The header captures the connected Gateway,
agent ID and runtime session ID for both Terminal and Interrupt. Incomplete
or conflicting bindings have no controls. The backend verifies this tuple
before attaching to the session's PTY (Codex uses session-only `pty-attach`).
An explicitly reported waiting presence or pending interactive question takes
precedence over working until answered, dismissed or expired. An explicit held
presence or the daemon's delivery-wait notice on an attached terminal shows
held. The daemon's clear notice, disconnect or detach retires that observation.
The header never attaches just to discover state.

The ticket's pop-out keeps its approved look: the frame's Pop out calls
the ticket's pop-up (`declaration.popOut`). The exact source pane stays
mounted with its draft, placement and discussion. Close, Ctrl+W, Esc or a
click outside dismisses the modal and focuses that pane. A popup opened
directly over a board dismisses in place.

## Out of scope (later steps)

Dragging a tab to an edge or onto the rail; placement as a stored fact
(`placeSurface`); keeping a surface mounted across moves; a detached
window coming back to Lens when closed; the left rail. The frame disables
its native-window action until the host supports returning the pane.

## Tests

- `src/ui/workbench/frame/__tests__/surfaceFrameActions.test.ts`: the
  policy table, no dock, keys, reasons for what cannot apply.
- `src/ui/workbench/frame/__tests__/surfaceFrame.test.tsx`: the same
  general controls by policy in split, main seat, rail, expand layer,
  overlay and window; declared items in every placement; overlay close and
  Esc put it back; no dock anywhere; keyboard reachability and keys in the
  menu; the left rail unframed; the stylesheet's reveal rules.
- `src/ui/workbench/frame/__tests__/useSurfaceFrameHotkeys.test.tsx`.
- `plugins/lens.nexus/ui/laneHeader.test.tsx`,
  `src/ui/extensions/action-board/actionBoardTicketHeader.test.tsx`,
  `src/ui/features/explorer/FileViewer.frameHeader.test.tsx`.
- Gate: `conformanceGate.headerInset.test.ts`,
  `conformanceGate.pluginSwitchOn.test.ts`, `paneContributions.test.ts`.
- Chromium layout checks at 360, 420, 630 and 1400:
  `tests/browser/surface-frame-layout.mjs`.

Detached native-pane ticket references use the shared popup host, mounted in
that window. Their ephemeral structural layout is not a visible rail. The
window supplies the chat presentation preference without changing the pane's
session binding, instance state or main-window persisted layout.

 lookup-failure correction: host rail availability is explicit. Detached
panes do not offer a right-rail reference action for their structural layout.
A failed ticket lookup stays in a visible shared dialog with Retry; it does
not close the overlay into an invisible rail. Retry refreshes the alias cache.

## Focus

A pane, large, small or floating, and the root of what it shows take the focus
by a press or a command, never with Tab (`tabIndex={-1}`). They draw no focus
ring. Buttons, fields, links and rows inside keep theirs.
