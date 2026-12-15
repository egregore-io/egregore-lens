# Rail Composition Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored cara
Tracker row: L6 in /home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
(merged with C7 — same seam). Origin: the band order lives hardcoded in
/home/developer/Projects/egregore-lens/src/ui/features/projects/ProjectsRail.tsx:82-268;
a band can move or vanish and nothing fails.
> **Tracker** · row L6 · stage: **🟩 ENFORCED** · spec: cara · build: beatrice
> 🟩 ENFORCED — WorkspaceRail and WorkspaceDock, plus legacy band-order gates
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## Workspace rail (T-1470)

The approved E4 v3 left rail belongs to the workbench. `ProjectsRail` collects
available contributions. `WorkspaceRail` owns selection and the active heading.
`WorkspaceDock` renders icon-only tabs along the bottom with accessible names,
keyboard controls and a More menu. The current tab stays identifiable even
when it falls into More. Selection changes only the rail body. Plugin launchers,
window placement, session authority and the right rail keep their existing
contracts.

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

T-480 seats one Projects shortcut in the spine while Projects is available.
Its badge follows the [combined Needs you count](./project-runtime-link-port.md#agents-waiting-t-480)
even when the dashboard is closed. The Nexus roster and linked agent rows
mark waiting offers from the same exact-lane attention subscription as the
conversation header. The mark follows that offer's settlement independently
of the selected pane.
