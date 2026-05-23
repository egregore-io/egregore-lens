# Project Object Upgrade Plan

Projects in Lens already exist. This plan upgrades the current project bucket
into a richer operational project object without breaking the rail, sessions,
or Action Board links that already depend on it.

The north star:

> A Lens project defines what belongs together for a real effort.

That effort may include multiple repos, loose folders, downloaded assets,
artifacts, chats, agents, workflows, and action items. A project is not a chat
folder and not a single filesystem root. It is the durable context boundary
Lens uses to help a human and Egregore operate across related material.

## Existing Lens Substrate

Do not rebuild this from scratch. Preserve and extend it.

Current project machinery:

- `projects` table in `cache/ui-cache.sqlite3`
- `session_ui.project_id` as the hot session grouping field
- Python `ProjectMeta` with `id`, `name`, `created_at`, `updated_at`,
  `session_count`
- TypeScript `ProjectMeta` with the same shape
- IPC commands:
  - `list_projects`
  - `create_project`
  - `set_session_project`
- Frontend APIs:
  - `listProjects()`
  - `createProject(name)`
  - `setSessionProject(session_id, ...)`
- Projects rail support for:
  - creating projects
  - assigning sessions to projects
  - moving sessions between projects
  - removing a session from a project
  - inheriting project assignment across some branch/fork paths
- Action Board already stores project linkage as `ActionItem.egregoreProjectId`
  and loads real Lens projects for its project picker.

Current persisted shape:

```sql
projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
)

session_ui (
  session_id TEXT PRIMARY KEY,
  title TEXT,
  title_source TEXT NOT NULL DEFAULT 'placeholder',
  project_id TEXT,
  archived_at REAL,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
)
```

This is enough for identity and session grouping. It is not enough for the
Project View we want.

## What Should Change

Upgrade the current project bucket into an operational context object:

```text
Project =
  existing identity/session grouping
  + project profile and purpose
  + trusted resource graph
  + runtime relationships
  + work relationships
  + policy/defaults
  + external source links
```

The key implementation rule:

> Existing project APIs stay cheap and stable. Rich project detail is added as
> a separate detail API and normalized child tables.

The rail should keep using `listProjects()` and `session_ui.project_id`.
Project dashboards, Action Board project views, agents, workflows, and future
connectors can opt into the richer detail object.

## Layer Ownership

Core Lens owns:

- project identity
- project metadata
- project resources
- trust policy
- project/runtime/work link tables
- IPC/storage APIs

Projects rail owns:

- lightweight project list
- session grouping
- session-to-project assignment
- fast navigation

Bundled Project View extension owns:

- project dashboard layout
- resources panel
- sessions/chats panel
- Action Board projection
- agents/workflows projection
- activity and artifact projection

Action Board extension owns:

- action item lifecycle
- list/kanban/calendar presentation
- review and execution fields
- local project-scoped work views

Egregore owns:

- session execution
- agents
- workflows
- PACT/context
- scaffold operations
- runtime events

Projects organize and steer runtime material. They do not become the runtime.

## Compatibility Contract

These behaviors must keep working while the object grows:

1. `listProjects()` remains a lightweight list call.
2. `ProjectMeta.id`, `name`, `created_at`, `updated_at`, and `session_count`
   remain available.
3. `createProject(name)` remains valid.
4. `setSessionProject(session_id, { project_id })` remains valid.
5. `setSessionProject(session_id, { project_name })` can still create by name.
6. `session_ui.project_id` remains the canonical hot field for session grouping.
7. Action Board can keep using `ActionItem.egregoreProjectId` until it has a
   real store and normalized work links.
8. Project detail APIs must be additive.

This keeps the current app usable while the richer Project View is built.

## Core Object

The existing `projects` table should be extended with metadata columns. Do not
replace it with a JSON blob.

```ts
interface Project {
  id: string;
  name: string;
  description: string;
  status: "active" | "paused" | "archived";
  color?: string | null;
  icon?: string | null;
  created_at: number;
  updated_at: number;

  purpose: string;
  instructions: string;

  default_profile_id?: string | null;
  default_scaffold_profile_id?: string | null;

  trust_policy: ProjectTrustPolicy;
  metadata: Record<string, unknown>;
}
```

Keep `ProjectMeta` as the rail/list projection:

```ts
interface ProjectMeta {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
  session_count: number;

  // Additive fields, safe for older callers to ignore.
  description?: string;
  status?: "active" | "paused" | "archived";
  color?: string | null;
  icon?: string | null;
}
```

## Resource Graph

Resources describe what belongs to the project, not what happens to be open in
the UI.

```ts
type ProjectResourceKind =
  | "repo"
  | "folder"
  | "file"
  | "artifact"
  | "url"
  | "external_record";

interface ProjectResource {
  id: string;
  project_id: string;
  kind: ProjectResourceKind;
  label: string;
  uri: string;
  path?: string | null;
  external_source?: string | null;
  external_id?: string | null;
  role: "primary" | "supporting" | "reference" | "output" | "inbox";
  trust_level: "trusted" | "ask" | "readonly";
  created_at: number;
  updated_at: number;
  metadata: Record<string, unknown>;
}
```

Examples:

- `repo`: `/home/me/Projects/egregore-lens`
- `repo`: `/home/me/Projects/egregore-v2`
- `folder`: `/home/me/Downloads`
- `folder`: `/home/me/Documents/client-assets`
- `artifact`: `lens://sessions/<id>/artifacts/report.pdf`
- `url`: `https://linear.app/...`

### Resource Relations

Projects need edges, not just lists. These explain why resources belong
together.

```ts
interface ProjectResourceRelation {
  id: string;
  project_id: string;
  from_resource_id: string;
  to_resource_id: string;
  relation:
    | "depends_on"
    | "derived_from"
    | "moves_to"
    | "references"
    | "mirrors";
  created_at: number;
  metadata: Record<string, unknown>;
}
```

This is what lets Lens treat "grab the asset from Downloads and put it in the
site repo" as project-local work when both endpoints are trusted project
resources.

## Runtime Links

Runtime links connect the project to Lens/Egregore execution material.

```ts
interface ProjectRuntimeLink {
  id: string;
  project_id: string;
  kind: "session" | "agent" | "workflow" | "run" | "scaffold" | "profile";
  target_id: string;
  role: "primary" | "related" | "default" | "review" | "background";
  created_at: number;
  updated_at: number;
  metadata: Record<string, unknown>;
}
```

Initial mapping rules:

- `session_ui.project_id` remains the hot path for session grouping.
- `project_runtime_links(kind = "session")` is optional at first.
- Saved agents link through `kind = "agent"` once the agents page stabilizes.
- Workflows link through `kind = "workflow"` when the workflow GUI lands.
- Profile defaults live on the project record and may be mirrored as runtime
  links later.

## Work Links

Action Board remains a bundled extension, but project-aware work should be
queryable from the Project View.

```ts
interface ProjectWorkLink {
  id: string;
  project_id: string;
  source: "action_board" | "linear" | "ticktick" | "calendar" | "manual";
  target_id: string;
  role: "task" | "milestone" | "review" | "blocked" | "recurring";
  created_at: number;
  updated_at: number;
  metadata: Record<string, unknown>;
}
```

Initial implementation should continue reading `ActionItem.egregoreProjectId`.
Once Action Board moves from browser-local state to a real store, backfill
`project_work_links`.

## Trust Policy

Trust policy turns the resource graph into usable operating context.

```ts
interface ProjectTrustPolicy {
  default_resource_trust: "ask" | "trusted" | "readonly";
  allow_cross_resource_file_ops: boolean;
  allow_shell_in_trusted_repos: boolean;
  allow_network_connectors: boolean;
  require_review_for_external_write: boolean;
}
```

First version defaults:

- new resources default to `ask`
- trusted resources can be read
- writes inside trusted resources use normal Lens approval policy
- cross-resource file operations are project-local only when both endpoints are
  trusted resources
- external writes still require connector-specific review

## Storage Upgrade

Extend the existing `projects` table:

```sql
ALTER TABLE projects ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE projects ADD COLUMN color TEXT;
ALTER TABLE projects ADD COLUMN icon TEXT;
ALTER TABLE projects ADD COLUMN purpose TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN default_profile_id TEXT;
ALTER TABLE projects ADD COLUMN default_scaffold_profile_id TEXT;
ALTER TABLE projects ADD COLUMN trust_policy_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE projects ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';
```

Add normalized child tables:

```sql
CREATE TABLE IF NOT EXISTS project_resources (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  uri TEXT NOT NULL,
  path TEXT,
  external_source TEXT,
  external_id TEXT,
  role TEXT NOT NULL DEFAULT 'supporting',
  trust_level TEXT NOT NULL DEFAULT 'ask',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS project_resource_relations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  from_resource_id TEXT NOT NULL,
  to_resource_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS project_runtime_links (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'related',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS project_work_links (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  source TEXT NOT NULL,
  target_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'task',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
```

Add indexes:

```sql
CREATE INDEX IF NOT EXISTS idx_project_resources_project_kind
  ON project_resources(project_id, kind);
CREATE INDEX IF NOT EXISTS idx_project_resources_project_trust
  ON project_resources(project_id, trust_level);
CREATE INDEX IF NOT EXISTS idx_project_resources_path
  ON project_resources(path);
CREATE INDEX IF NOT EXISTS idx_project_runtime_links_project_kind
  ON project_runtime_links(project_id, kind);
CREATE INDEX IF NOT EXISTS idx_project_runtime_links_target
  ON project_runtime_links(kind, target_id);
CREATE INDEX IF NOT EXISTS idx_project_work_links_project_source
  ON project_work_links(project_id, source);
CREATE INDEX IF NOT EXISTS idx_project_work_links_target
  ON project_work_links(source, target_id);
```

## API Upgrade

Keep the existing lightweight APIs:

```ts
listProjects(): Promise<ProjectListResult>
createProject(name: string): Promise<ProjectMeta>
setSessionProject(
  session_id: string,
  options: { project_id?: string | null; project_name?: string | null },
): Promise<SessionMeta>
```

Add rich APIs:

```ts
getProject(project_id: string): Promise<ProjectDetail>
updateProject(project_id: string, patch: ProjectPatch): Promise<Project>
archiveProject(project_id: string): Promise<Project>

addProjectResource(
  project_id: string,
  input: ProjectResourceInput,
): Promise<ProjectResource>
updateProjectResource(
  resource_id: string,
  patch: ProjectResourcePatch,
): Promise<ProjectResource>
removeProjectResource(resource_id: string): Promise<boolean>

linkProjectRuntime(
  project_id: string,
  input: ProjectRuntimeLinkInput,
): Promise<ProjectRuntimeLink>
unlinkProjectRuntime(link_id: string): Promise<boolean>

linkProjectWork(
  project_id: string,
  input: ProjectWorkLinkInput,
): Promise<ProjectWorkLink>
unlinkProjectWork(link_id: string): Promise<boolean>
```

`ProjectDetail` should include:

- core project record
- resources
- resource relations
- runtime links
- work links, when backed by a real store
- current sessions using `session_ui.project_id`
- counts for rail/dashboard projection
- recent project events, once event linkage exists

## Project View Shape

The bundled Project View should be an extension over the core object.

Initial panels:

- **Overview:** purpose, status, default profile, recent activity
- **Resources:** repos, folders, files, assets, artifacts, URLs
- **Sessions:** related chats and branches grouped by current project
- **Action Board:** project-scoped action items
- **Agents:** saved agents linked to the project
- **Workflows:** workflow definitions/runs linked to the project
- **Artifacts:** outputs from sessions/runs/resources

The Projects rail remains navigation. The Project View is the dashboard.

## Migration Strategy

1. Add columns to `projects` with safe defaults.
2. Add child tables and indexes.
3. Keep existing `ProjectMeta` fields stable.
4. Add optional fields to `ProjectMeta`, but do not require callers to use them.
5. Add `ProjectDetail` schemas and backend read path.
6. Add project resource CRUD.
7. Add runtime/work link CRUD.
8. Keep `session_ui.project_id` as the source for session grouping.
9. Add a Project View extension that reads `getProject(...)`.
10. Move Action Board to a real persisted store before backfilling
    `project_work_links`.

## Task Ledger

This is the working task list for the project-object upgrade. Keep it in sync
with implementation work so the plan stays dogfoodable.

- [x] Reframe plan as an upgrade of existing Lens Projects, not a greenfield
  object.
- [x] Document compatibility requirements for `projects`, `session_ui.project_id`,
  current IPC, Projects rail, and Action Board `egregoreProjectId`.
- [x] Add storage migration for project metadata columns.
- [x] Add storage migration for project resource, relation, runtime-link, and
  work-link tables.
- [x] Extend Python and TypeScript wire schemas for project detail and resources.
- [x] Add backend project detail read API.
- [x] Add backend project metadata update API.
- [x] Add backend project resource add/update/remove APIs.
- [x] Create a Lens-owned internal project home folder for every project and
  attach it as a trusted internal resource.
- [x] Add basic Projects rail affordance for attaching a folder resource to an
  existing project.
- [x] Replace prompt-only project creation with a modal that can attach initial
  folder resources.
- [ ] Add tests for project creation, case-insensitive reuse, assignment, and
  clearing.
- [ ] Add tests for project metadata updates and resource CRUD.
- [ ] Remove stale ProjectsRail placeholder comments.
- [ ] Add Project View route/surface backed by `getProject(...)`.
- [ ] Replace prompt-based folder linking for existing projects with a proper
  picker/detail UI for current workspace/repo/folder resources.
- [ ] Add runtime link APIs for saved agents and workflows.
- [ ] Move Action Board to a real store.
- [ ] Backfill Action Board project links into `project_work_links`.
- [ ] Make Project View read project-scoped Action Board data from the real
  store.
- [ ] Add project trust policy checks to cross-resource operations.
- [ ] Expose project context to Egregore only through explicit runtime
  primitives.

## Implementation Slices

### Slice 1: Make Current Projects Honest

- Remove stale comments that call projects a placeholder.
- Add tests around:
  - create project by name
  - case-insensitive reuse
  - assign session to project
  - clear session project
  - branch/fork project inheritance where supported
- Confirm `projects_changed` and `sessions_changed` events fire consistently.

### Slice 2: Add Project Metadata

- Extend the `projects` table.
- Extend Python and TypeScript project schemas.
- Add `update_project`.
- Add a simple project edit drawer or modal in the Project View, not the rail.

### Slice 3: Add Resources

- Add `project_resources` and `project_resource_relations`.
- Add CRUD IPC and frontend wrappers.
- Add resource list UI in Project View.
- Support adding current workspace/repo/folder as a project resource.
- Create a Lens-owned project home under `$LENS_DATA_HOME/projects/<project-id>/`
  with `artifacts/`, `notes/`, and `inbox/` for internal dumps and generated
  project material.

### Slice 4: Add Project Detail

- Add `get_project`.
- Return project metadata, resources, current sessions, and counts.
- Route Project rail project clicks to the bundled Project View.

### Slice 5: Connect Work And Runtime

- Add runtime/work link tables.
- Link saved agents and workflow definitions when those surfaces are ready.
- Continue reading Action Board `egregoreProjectId` until Action Board has a
  real store.
- Backfill `project_work_links` after that store exists.

### Slice 6: Use Projects As Context Boundaries

- Teach file/resource operations to check whether both endpoints are inside the
  same trusted project resource graph.
- Expose project context to Egregore through explicit runtime primitives:
  scaffold context, workflow input, session queue metadata, or event/archive
  surfaces.
- Do not let Lens project state silently become model context.

## Non-Goals

- Do not replace the existing project table.
- Do not move session execution authority into Projects.
- Do not invent a second permission engine.
- Do not make Project View depend on Action Board existing.
- Do not make Action Board the source of project truth.
- Do not make a fake project dashboard over mock state.

## Open Questions

- Should project resources live in the UI cache DB long-term, or move to a
  dedicated Lens product-state DB when Action Board gets a real store?
- Should project instructions become a profile overlay, a scaffold/context
  contribution, or both?
- How should project-scoped event streams be indexed once Egregore `.pact`
  storage lands?
- Should external connector records be resources, work links, or both?

The practical move: keep the project machinery Lens already has, make it
richer in place, and build Project View as the first serious dashboard over
that upgraded object.
