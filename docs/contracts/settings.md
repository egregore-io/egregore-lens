# Settings Contract

Status: SPEC IN BUILD
Tracker row: C15 in ./00-index.md
Origin: Settings sections were bespoke pages; settings navigation must be a real workbench left rail, not content-owned sidebar chrome.
> Hub: [00-index.md](./00-index.md)

## Decision

Settings is a two-surface workbench view:

- `settings_nav` is a left rail surface.
- `settings` is the main content surface.

Settings contributions declare navigation metadata, route identity, data boundary, and render target. The workbench owns the settings shell, left rail rendering, route selection, loading/error/dirty state conventions, and plugin contribution gate.

## Types

`PaneContextRequirement` and `PaneContextBinding` are defined by C16
([pane-context-binding.md](./pane-context-binding.md)).

```ts
type SettingsContribution = Readonly<{
  id: string;
  owner: "core" | `plugin:${string}`;
  title: string;
  description?: string;
  category: string;
  keywords?: readonly string[];
  route: SettingsRoute;
  rail: SettingsRailEntry;
  dataBoundary: SettingsDataBoundary;
  requiresContext?: PaneContextRequirement;
  paneContext?: PaneContextOpenSpec;
  render: SettingsRenderRef;
}>;

type SettingsRoute = Readonly<{
  pageId: string;
  sectionId?: string;
}>;

type SettingsRailEntry = Readonly<{
  label: string;
  icon?: string;
  group?: string;
  order?: number;
}>;

type SettingsDataBoundary = Readonly<{
  kind: "local" | "runtime" | "profile" | "plugin";
  readOnly?: boolean;
}>;

type SettingsRenderRef = Readonly<{
  componentId?: string;
  surfaceId?: string;
}>;
```

## Laws

I1. Settings navigation renders in the left rail surface, not inside the main content pane.

I2. Settings content renders in the main settings surface selected by route.

I3. Every settings page shown in the settings view is registered as a `SettingsContribution`.

I4. Plugin settings enter through the settings contribution door; core must not hard-code plugin settings pages.

I5. Each contribution declares a data boundary: local, runtime, profile, or plugin.

I6. Loading, empty, dirty, disabled, and error states must surface through settings shell conventions.

I7. Contextual settings pages declare `requiresContext` and materialize context
through `PaneContextOpenSpec`; settings code must not infer subject/scope from
ambient active chat or plugin globals.

I8. Settings context is generic pane provenance, not chat identity. A settings
page that is about a chat target may display that context, but it must not
retarget chat execution through `paneContextBinding`.

## Addendum: Sections, search and deep links (T-1768)

Status: BUILT (T-1768 phase 1). Extends `SettingsContribution` above; every
new field is optional, so v6-shaped pages keep working unchanged.

### Contribution fields

```ts
type SettingsContribution = Readonly<{
  // ...all C15 fields above...
  sections?: readonly SettingsSectionDef[]; // display order
  rows?: readonly SettingsRowDef[];         // searchable rows
  sectionTabs?: boolean;  // host draws the v9 section tab bar ("Section" select when narrow)
  scope?: "workspace" | "project";          // default "workspace"
}>;

type SettingsSectionDef = Readonly<{ key: string; title: string; keywords?: readonly string[] }>;
type SettingsRowDef = Readonly<{
  id: string;        // unique within the page
  label: string;     // what search shows and matches
  section: string;   // key of a declared section
  keywords?: readonly string[];
}>;
```

Registration fails loud when a row names an undeclared section, a section key
or row id repeats, a key or id is not one path segment (no `/`, `?`, `#` or
spaces), or `sectionTabs` is set with no sections.

### Rail grouping

`owner: "core"` pages render under **Lens**, sorted by `rail.order`. Every
`owner: "plugin:<id>"` page renders below a divider under **Plugins** with a
count, sorted by `rail.label` (display name). `rail.order` does not reorder
plugin pages. The Plugins group is omitted when it is empty.

`rail.hidden: true` keeps a page out of the rail (and out of the Plugins
count). It stays reachable through search, the command palette and deep links;
while it is open the rail marks the owner's first listed page. Use it for a
page that other pages link to, such as a project-scoped page.

`rail.icon` takes a host icon name: `Palette`, `FileSearch`, `Archive`,
`FlaskConical`, `Puzzle`, `job-roles`, and the v9 plugin icons `Layers`
(Projects), `ClipboardList` (Action Board) and `Clapperboard` (Video).
Unknown names fall back to `Palette`.

### What the host passes to a page

- Native pages (`render.componentId`) receive
  `{ sectionId?, rowId?, focusSeq?, onSectionChange? }`. A page that owns its
  own section UI (Appearance: Layout / Typography / Colors) switches to
  `sectionId` when it changes or `focusSeq` bumps, and reports user picks
  through `onSectionChange`.
- Plugin surfaces (`render.surfaceId`) receive the same through
  `contract.params`: `sectionId` (the section key), `rowId` (optional, the row
  being revealed) and `projectId` (project-scoped pages only). Calling
  `updateParams({ sectionId })` switches section; on a project page
  `updateParams({ projectId })` switches project.
- With `sectionTabs: true` the host draws the tab bar above the page and the
  page renders only the content of `sectionId`. Without it, the page draws its
  own section UI (or none).
- The host remembers the last section per page in local storage, and per
  project for `scope: "project"` pages.

### Row anchors

Each searchable row renders `data-settings-row="<row id>"` on its element. Do
not use a DOM `id` (ids collide across pages). Search, the command palette and
deep links select the page and section, then find
`[data-settings-row="<id>"]` inside the settings content, scroll it to the
centre, flash it with the accent (1.6 s; a static outline under reduced
motion) and focus its first control. If the section has not rendered the row
yet, the host retries each frame for up to 1.5 s.

Native `SettingRow` (and the controls built on it) anchor themselves with
`settingsRowId(label)`, a slug of the label (`"Translucent sidebar"` ->
`"translucent-sidebar"`); native pages register the same ids.

### Search

- **Command palette (primary).** Every row is a palette item labelled
  `Settings: <row label>` with the page name as its hint. Items are
  `searchOnly`, so they appear once the user types and never flood the empty
  palette. Ctrl/⌘K stays the global palette; Settings binds no other key.
- **Find a setting.** The rail's "Find a setting" control (and the phone
  search button) opens a dialog over the same index: rows, section titles and
  page titles, ranked by label (exact, prefix, word start, substring), then
  keywords. Enter jumps to the top hit.

### Deep links

```
lens://settings/<page>[/<section>[/<row>]][?project=<projectId>]
```

`<page>` is `route.pageId` (`:` and `.` stay literal). A row without a section
takes its declared section; unknown sections and rows are dropped; an unknown
page is refused.

```ts
import {
  formatSettingsLink,
  openSettingsLink,
  parseSettingsLink,
  registerSettingsContribution,
} from "@/ui/extensions/host"; // features may import from settings/settingsLinks directly

openSettingsLink("lens://settings/appearance/typography/font-size"); // -> boolean
openSettingsLink({ pageId: "plugin:lens.projects:preferences", row: "projects-sync" });
formatSettingsLink({ pageId: "plugin:lens.projects:preferences", section: "sync" });
// "lens://settings/plugin:lens.projects:preferences/sync"
```

`openSettingsLink` returns `false` when the link does not parse, the page is
not registered, or no workbench is mounted. It opens the Settings view, selects
the page, section and project, and reveals the row.

### Project-scoped pages

`scope: "project"` adds a host **Project** picker under the page title (from
the runtime projects list; it defaults to the first project and remembers the
last one). Plugin surfaces get `contract.params.projectId`; native pages get
the `projectId` prop. The page keeps a separate last section per project.
Team rules and Board sync stay global for now (manager's working default (b));
job roles are per project since T-1769 (see below).

A deep link that names a project (`?project=<id>`) selects that project before
the target resolves. On a project-scoped page it keeps a row the registry does
not list yet, because a page may declare rows per project and that project's
rows may not be loaded; the reveal gives up quietly if the row never renders.

### Moved pages

A removed page id redirects to its replacement: deep links, palette entries
and a stale `setSection(<old id>)` land on the new page, and old row ids map to
new ones (`settingsLinks.ts`, `redirectLegacySettingsTarget`). The only entry
today is the global Job roles page: `job-roles` -> `project-job-roles`
(`job-roles` -> `roles`, `new-role` -> `add-role`, `reset-defaults` ->
`reset-defaults`). A project-scoped target keeps the current (last) project.

### Worked example: per-project Job roles (T-1768)

`core.project-job-roles` is a native Lens page (`owner: "core"`, rail "Job
roles" under Lens, `scope: "project"`, page id `project-job-roles`). One
section, `roles` ("Role library"), with rows `roles`, `add-role`,
`reset-defaults` and one `role-<id>` row per role of the picked project. The
row list re-registers when the picked project or its roles change, reading
only that project's cached roles. The page hydrates only the picked project
(`hydrateProjectJobRoles`) and writes through the per-project role API from
T-1769; `useJobRoles()` stays for non-project callers. Role assignment lives in
the project's Team (T-1770): deleting a role retires its id in that project, so
members holding it show as Unassigned there and nowhere else.

```ts
openSettingsLink(`lens://settings/project-job-roles/roles/role-designer?project=${projectId}`);
```

### Manifest sections and rows (T-1788)

A plugin may declare `sections`, `rows` and `sectionTabs` on a
`contributes.settings` entry. The Python manifest gate and TypeScript loader
validate unique section keys and row IDs, and each row must reference a
declared section. The host registers the metadata before activation, so the
rail and palette can find settings without loading the surface. The rail icon
`plugin` uses the owner's registered icon with a generic fallback.

With `sectionTabs: true` the host draws the section controls. The surface reads
`sectionId`, calls `updateParams({ sectionId })` for local navigation, and
marks each destination with `data-settings-row`. The plugin retains its own
data access and writes. For example, Nexus exposes its memory limits at
`lens://settings/plugin:lens.nexus:settings/memory/limits`.

`ctx.nav.openSettings?.(id, section)` opens a settings page declared by the
calling plugin. Unknown pages and undeclared sections return false. Older
hosts can omit the function, so shortcuts may retain their local fallback.

### Worked example: Projects preferences (T-1785)

```ts
// src/ui/extensions/projects-dashboard/register.ts
import { registerSettingsContribution } from "@/ui/extensions/host";

host.surfaces.register({
  id: "projects-preferences",
  label: "Projects preferences",
  preferredChrome: "main",
  preferredSlot: "main",
  headerInset: "offset",
  listed: false,
  Render: ProjectsPreferencesSurface,
});

registerSettingsContribution({
  id: "plugin:lens.projects:preferences",
  owner: "plugin:lens.projects",              // -> Plugins group, sorted as "Projects"
  title: "Projects",
  description: "Workspace preferences for Projects.",
  category: "Plugins",
  route: { pageId: "plugin:lens.projects:preferences" },
  rail: { label: "Projects", icon: "Layers", group: "Plugins", order: 220 }, // v9 icon
  dataBoundary: { kind: "plugin" },
  render: { surfaceId: "extension:lens.projects:projects-preferences" },
  scope: "workspace",
  sectionTabs: true,                          // host draws General / Appearance / Sync
  sections: [
    { key: "general", title: "General" },
    { key: "appearance", title: "Appearance" },
    { key: "sync", title: "Sync" },
  ],
  rows: [
    { id: "pinned-projects", section: "general", label: "Pinned projects" },
    { id: "project-links", section: "general", label: "Open Project Center" },
    { id: "overview-width", section: "appearance", label: "Overview column width" },
    { id: "projects-sync", section: "sync", label: "Projects sync" },
  ],
});

// The surface renders the host's section and anchors its rows:
export function ProjectsPreferencesSurface({ contract }: ExtensionSurfaceRenderProps) {
  const section = contract.params?.sectionId;        // "general" | "appearance" | "sync"
  return <ProjectsPreferences section={typeof section === "string" ? section : undefined} />;
}
// ...<h2 data-settings-row="projects-sync">Projects sync</h2>

// Deep link to the Sync row:
//   lens://settings/plugin:lens.projects:preferences/sync/projects-sync
// Palette entry: "Settings: Projects sync" (hint "Projects").
```

### Worked example: Action Board and Jira routing (T-1768 phase 2)

`lens.action-board` registers two pages from `register.ts`:

- `plugin:lens.action-board:settings` ("Action Board", workspace scope,
  `sectionTabs`): `views` (Default view, Group by, Show archived tickets;
  device-local prefs), `jira` (board-level Jira connections: site, account,
  token, health, "Used by") and `sync` (Board sync, global for now).
- `plugin:lens.action-board:jira-routing` ("Jira routing", `scope: "project"`,
  `rail.hidden`): one section `routing` with rows `jira-connection`,
  `jira-project` and `status-mapping`. Each connection's "Used by" chip, the
  project's own Settings > Integrations and search open it:

```ts
openSettingsLink({
  pageId: "plugin:lens.action-board:jira-routing",
  section: "routing", row: "jira-connection", projectId,
});
// lens://settings/plugin:lens.action-board:jira-routing/routing/jira-connection?project=<id>
```
