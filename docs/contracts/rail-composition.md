# Rail Composition Contract — standard-contract spec

Status: RATIFIED (editor, 2026-07-04) · authored author
Tracker row: L6
(merged with C7 — same seam). Origin: the band order lives hardcoded in
src/ui/features/projects/ProjectsRail.tsx:82-268;
a band can move or vanish and nothing fails.
> **Tracker** · row L6 · stage: **🟩 ENFORCED** · spec: author · build: reviewer
> 🟩 ENFORCED — WorkspaceRail and WorkspaceDock, plus legacy band-order gates
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## Workspace rail
The approved E4 v3 left rail belongs to the workbench. `ProjectsRail` collects
available contributions. `WorkspaceRail` owns selection and the active heading.
`WorkspaceDock` renders icon-only tabs along the bottom with accessible names,
keyboard controls and a More menu. The current tab stays identifiable even
when it falls into More. Selection changes only the rail body. Plugin launchers,
window placement, session authority and the right rail keep their existing
contracts.

New session opens only the main page from every entry point. It leaves the
right rail as it is. Opening Nexus itself still offers its roster.

Opening an agent session in main, including the first Send, leaves the right
rail alone. A visible Brief follows the active main chat. The side-panel
toggle hides the rail with its tabs intact. On an agent session it restores
the last selected regular tab, even if a Brief was in front when the user
closed the rail. The layout remembers this tab across restarts. With no
regular tabs the toggle opens the current agent's Brief. The Brief button
always requests the current chat directly.

### Selection

Use the active **Main** surface in this window. Focusing a side pane or another
window cannot redirect this rail. A plugin declares `railBehavior` per surface.

- **available** (default) makes a contributed tab selectable while preserving
  the last manual selection. Projects and Action Board use this policy.
- **follow** temporarily selects the matching visible tab. A Main-owned Files
  browser or document outline can supply a contextual Files or Contents tab
  through `RailCompanion`. Only the active owner's companion is available.
  Switching documents binds the new document's outline.
- **dedicated** reserves the rail for a specialized host such as Settings
  or Coding Mode. The host restores the ordinary workspace on exit.

A user can change automatic following for a surface. Manually choosing another
tab takes precedence for the current context. Entering a temporary context
never overwrites the last manual tab. Leaving restores that tab unless another
follow rule applies. If the desired tab is missing or hidden, show Workspace.
No global project selection is required.

### Customization

Workspace is always available. Its Edit action stays accessible even when
every section is hidden. The tab and section editors independently reorder,
hide, restore and reset their respective collections. Save stable IDs locally
under `lens.workspace-rail.v1`. Omit unavailable contributions from view but
retain their saved positions so temporary absence cannot erase preferences.
Sections draw on live workbench and plugin data. The footer remains an
independent contribution area. The body scrolls without pushing off the dock.

## Legacy band composition

The following numbered rules describe the legacy `buildRailComposition`
record and its tests. E4 supersedes its fixed order and whole-column takeover
for the ordinary workspace. Plugin slots render inside their own tabs.

## 1. The derived record

```ts
type RailBand =
  | { kind: "primary-nav" }                        // New chat · Search · exit affordance
  | { kind: "pinned-surfaces"; surfaceIds: string[] }
  | { kind: "extensions-group"; surfaceIds: string[] }   // listed extension surfaces
  | { kind: "app-pages-group" }                    // Agents · Profiles · Scaffolds
  | { kind: "inline-extension-sections"; sectionIds: string[] } // placement:"section"
  | { kind: "running-sessions" }
  | { kind: "pinned-sessions" }
  | { kind: "projects" }
  | { kind: "sessions" }
  | { kind: "settings-foot" };

type RailComposition =
  | { mode: "standard"; bands: RailBand[] }        // THE canonical order above
  | { mode: "takeover"; slot: string }             // a rail slot owns the column
  | { mode: "project-scope"; projectId: string };  // scoped morph
```

The canonical `standard` order is the record above, top to bottom — it is
DATA, testable, not an emergent property of JSX ordering.

## 2. Derivation rules

- Band membership comes from the same registries the wire enumerates:
  pinned state, `listExtensionSurfaces` (`listed: true`),
  `listExtensionRailContributions` (`placement: "section"`), session/project
  stores. The composition builder introduces NO new data source.
- `inline-extension-sections` render inside the bounded region
  (`.lens-rail-inline-region`) with extension-owned internal scroll — a long
  channel list may never displace the projects/sessions bands (pins the
  existing comment-level rule in ProjectsRail.tsx:166-171).
- `takeover` replaces ALL standard bands except the persistent new-chat
  affordance (pins the existing `activeRailSlot` behavior + the
  presentation:chat suppression contract already enforced).
- Prime law: core band kinds are generic; no band names a specific extension.

## 3. Invariants (conformance tests)

- **I1 order**: in `standard` mode the rendered band sequence equals the
  record's canonical order — a DOM-order test over band test-ids, red if any
  band moves, vanishes, or is injected outside the record.
- **I2 seats-exclusive**: nothing renders in the rail column that is not a
  band in the record (stub-composition render test, the header I1 analog).
- **I3 bounded inline region**: with N inline sections of unbounded content,
  the projects/sessions bands remain present and positioned (overflow stays
  inside the region).
- **I4 takeover totality**: `mode: "takeover"` renders the slot + persistent
  new-chat only; returning to `standard` restores the full canonical order
  (round-trip test).
- **I5 derivation purity**: `buildRailComposition` is a pure function of
  (registries snapshot, pinned state, scope) — same inputs, same record.

## 4. Silent-violation mode this kills

A refactor reorders/drops a rail band (or an extension smuggles a rail row
outside the inline region) and every test stays green — the operator's most
used navigation surface changes silently. Also the un-tested "long channel
list shoves the projects column" regression class.

## 5. Out of scope

Rail REGION chrome/nesting/placement (already enforced —
`buildRailContract`/`buildRailNestingContract`/`buildRailPlacementContract`);
band-internal row anatomy (owned per feature/plugin); the right rail (header
sideStrip contract).

## Workspace rail

One list serves the open and the folded rail (`rail/WorkspaceRail.tsx`). Every
row has a strip, `--rail-strip` wide, for its face or icon, then its words.
Folding takes the words away: the saved sections keep their order, the agents
stay as faces, and the other sections show their icon and count. Pressing one
opens the rail at that section. The dock of places and Settings close the list
in both.

Agents (`plugins/lens.nexus/ui/components/RailSection.tsx`):

- The height of the window sets the number of seats: five at 768 px, eight at
  1080, twelve at 1440, never fewer than three. The open agent and those waiting
  on the operator always come first, then the ones online last talked to. With
  nobody online the seats go to the ones last talked to. Names keep their roster
  order, so opening an agent moves nothing.
- Pinned agents come first, in the order the person drags them or moves them from
  the menu, and stay when they are offline. The plugin's storage keeps them.
- **All agents** takes the middle of the rail while the places stay: a search
  field, everyone online, then the offline ones, and **Manage agents**. Opening
  an agent, Back or Escape returns to the seats. From the folded rail it also
  opens the rail.
- The magnifier in the Agents heading opens All agents with the cursor in its
  search field. The full Nexus roster shows the field at the top. Both search
  linked machines too. A section offers search with `useWorkspaceSectionSearch`.
- The program's logo sits in the corner cut out of the face. The colour of both
  is the state (`data-vigor`): `vivid` while the agent works or needs the
  operator, `rest` while it is idle, `off` while it is offline. Themes own the
  three looks: `--lens-agent-vivid`, `--lens-agent-rest`, `--lens-agent-off`.
- Words appear only for what needs the operator (Question, Sign in) and for a
  start, stop or failure under way.

One highlight marks the open row and glides to the next one. `rail/FoldMotion.tsx`
moves the faces and icons when the rail folds or opens. Neither moves when the
system asks for reduced motion.

### Blocks from plugins

A plugin offers a block with a `contributes.rail` entry whose `placement` is
`"workspace"`. Each entry is one block, known by `<plugin id>/<entry id>`.

- A block is offered under Add section with its plugin's name. It never enters the
  rail by itself.
- The person adds, moves and hides it like Lens's own sections. Its place is kept
  while the plugin is off or removed.
- It gets the same heading, fold and icon. Its body reports a count with
  `useWorkspaceSectionCount` and offers search with `useWorkspaceSectionSearch`.
- A block that fails says so in its own place, with Try again. The rest of the rail
  goes on.

The other places (Nexus, Action Board, Projects, Plugins) use the same strip, row
height and quiet headings (`rail/WorkspaceTheme.css`).

Colours come from theme tokens. A theme's own material, such as the depth of the
dock (`--lens-rail-dock-depth`), belongs in that theme's `theme.css`.

## Projects Center

With the Projects tab selected and the all-projects dashboard in Main,
the Projects index occupies the rail body. It retains project search and
creation. Archived projects are omitted. The rail reads project changes
through the global AG-UI project refresh event.

A project row toggles its Fleet in place. The row's context menu offers
**Go to project** through the existing dashboard navigation. Its PM avatar
is a separate button, available while the row is collapsed. Both the avatar
and the expanded Fleet use the project's current runtime-link identities.
The PM comes from its [designation](./project-manager-designation.md).
When a project change arrives, controls from the preceding read lose
permission to open a conversation. A fresh link read admits Fleet controls
again. The PM control also requires the matching designation read to succeed.
An available agent or channel opens in the provider's conversation side tab.
The expanded group folds positively offline members under **inactive**.
An online presence alone does not count as work. The home and project counts
come from the mounted dashboard's Needs you projection.

The scoped rail has a **Projects Center** entry that returns to this page.
The scoped project and default session rail keep their own navigation and
Fleet controls. Behaviour is exercised by `ProjectsRail.composition.test.tsx`,
`rail/projectDashboardReturn.test.tsx` and `rail/useProjectRailData.test.tsx`.

The first launch without a saved layout or legacy rail mode shows the folded rail. Restoring a layout preserves the saved rail mode.

 seats one Projects shortcut in the folded rail while Projects is available.
Its badge follows the [combined Needs you count](./project-runtime-link-port.md#agents-waiting)
even when the dashboard is closed. The Nexus roster and linked agent rows
mark waiting offers from the same exact-lane attention subscription as the
conversation header. The mark follows that offer's settlement independently
of the selected pane.
