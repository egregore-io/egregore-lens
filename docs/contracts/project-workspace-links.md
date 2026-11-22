# Project workspace links

Status: Implemented in source; running-app verification pending.
Owner: Projects (storage, host verb, project page and rail entry points).
Registry: [00-index.md](./00-index.md) (row C44)

A project can name local directories it works in: repositories and plain
folders. They are rows of `project_resources` with `kind` `repo` or
`folder`. This contract fixes the one way the product links such a
directory, how the host decides repo or folder, and how the project page
shows them. Runtime links (Nexus agents and threads) are
[C35](./project-runtime-link-port.md), not this.

## Workspace resources

- A workspace resource is a `project_resources` row with `kind` `repo` or
  `folder` whose `role` is not `internal` or `session_internal` and whose
  `metadata.lens_internal` is not `true`. The host's own bookkeeping
  folders (the project nerve center, every session's `.internal`) are
  resources too but never workspaces, and are never shown or deduplicated
  against.
- Row fields used here: `id`, `kind`, `label` (the directory name), `path`
  (the absolute normalised path), `uri` (`file://<path>`), `role`
  (`supporting`), `trust_level` (the project's default resource trust when
  linked; `trusted`, `ask` or a read-only spelling) and `metadata` (`{}`).

## The link verb

`projects.link_project_folder {project_id, path}` (strict: both strings,
unknown fields refused) returns `{status: "linked" | "already_linked",
resource, detail}`; `lens/domains/projects/folders.py`.

1. The path is trimmed. Empty: `path cannot be empty`. Any control
   character: `path contains control characters`. Not absolute (no `~`
   expansion): `path must be absolute: <path>`.
2. It is normalised with `os.path.normpath` (duplicate and trailing
   slashes, `.` and `..`). Missing: `path does not exist: <path>`. Not a
   directory: `path is not a directory: <path>`. An unknown project:
   `project not found: <id>` (`invalid project id` for a malformed one).
   These refusals happen before any write and emit nothing.
3. Kind: `repo` when the directory has a `.git` entry (a directory, or the
   `.git` FILE a git worktree has; `os.path.lexists`), otherwise `folder`.
   Nothing else is read: no process is started, no git command runs, no
   remote is followed, nothing touches the network.
4. Duplicates: inside one `BEGIN IMMEDIATE` transaction the host compares
   the new directory's `os.path.realpath` with every workspace resource of
   the project. A match (the same path, a trailing slash, a symlink or a
   `.` segment) returns that row as `already_linked`: nothing is written and
   nothing is emitted. The same directory in another project is a separate
   link.
5. Nesting: a directory inside or around a linked one is allowed (no rule
   existed before this contract).
6. Otherwise one row is inserted (label = directory name, role
   `supporting`, trust = the project's `trust_policy.default_resource_trust`)
   and `projects_changed {id, resource_added}` is emitted after the commit.

The generic `projects.add_project_resource` is unchanged; it is not a
workspace link path for the product UI.

## Runtime and entry points

- Runtime: `projects.linkFolder(projectId, path)` (`linkProjectFolder` in
  `tauriDomains.ts`) sends exactly `{project_id, path}` and refuses a result
  that is not `linked`/`already_linked` with a `repo`/`folder` resource that
  has an id, or that lacks the detail (`invalid project folder link
  result`).
- Every product entry point links through it: the project Overview's Repos
  widget ("Link repo": typed path and Browse, the native folder dialog that
  replaced the old header strip's "+ attach folder") and the rail's "Add
  folder to <project>" (`SessionArchivePort.linkProjectFolder`).
  None of them runs git or writes a resource row directly.
- The project-creation dialog still adds its folders through
  `add_project_resource` (unchanged in this slice).

## Project page

- One place: the Overview's Repos widget (a rail widget, C35 "Overview
  widgets") renders the `isWorkspaceResource` rows of the project detail,
  one `WorkspaceChip` row each (kind by icon, named "Repository" or
  "Folder"; the directory name; a "read-only" mark only when the folder is
  read-only, since "trusted" and "ask" change no behaviour and are not
  shown; copy path and Detach hard right). There is no separate folder
  strip under the header any more. It re-reads the project detail after a
  link or a detach.
- The widget's heading is "Repos" with the count beside it (named "N
  linked"); it lists the rows (a list named "Linked repos and folders"),
  shows no trust sentence or trust button, and says "No repos or folders
  linked." in one quiet line when there are none.
- "Link repo" opens a form: a "Folder path" field (Enter links; Escape or
  Cancel closes and returns focus to Link repo), Link and Browse… (the
  native folder dialog, then the same link). The renderer checks only what
  it can: empty, and absolute (starting with `/`); a path equal to a listed
  row (ignoring a trailing slash) highlights and focuses that row with
  "Already linked: <name>" and asks nothing. The host's refusal is shown in
  the field's alert in its own words (transport prefixes removed), and the
  text stays. An `already_linked` answer highlights the existing row.

## Paths on the project page

The project page prints no raw absolute path as body text (the manual link
field's own text excepted). A path it needs is behind `CopyPathButton`
(`copyPathButton.tsx`): an icon button named "Copy <name> path", the full
path in its tooltip (hover and focus), copying through
`navigator.clipboard.writeText` as the other copy controls in Lens do, then
"Copied" (a check icon) or "Copy failed" (no clipboard, or the clipboard
refused) in its status for about 1.5 s.

- A workspace chip shows the directory name (the label, else the last path
  segment) and a copy of its path; the whole path is never printed.
- The Nerve center row is one compact line: "Nerve center", a copy of its
  path ("Copy nerve center path") and Open folder. Its sentence "Shared by
  the fleet and every session's .internal" is the label's hover and the
  copy button's description, not visible text.

## Not covered

- Linking by remote URL or cloning; branch, dirty state or last commit;
  per-repo trust changes; discovering repos automatically; linking one
  directory to several projects at once.
- Verification in the running desktop app.

## Tests

- `lens/domains/projects/tests/test_link_project_folder.py` (sandboxed
  launcher): folder and repo (`.git` directory and worktree file) without
  starting a process, normalisation, default trust, every refusal before
  any write, duplicates by real path with no write or event, another
  project, nesting allowed, strict arguments, wire registration.
- `src/runtime/implementations/tauriDomains.projectFolders.test.ts`: exact
  arguments, result checks, runtime routing.
- `src/ui/extensions/projects-dashboard/projectWorkspaces.test.tsx`: rows,
  empty state, the form (Enter, Escape, Cancel, focus), local refusals,
  duplicates, host refusals, Browse.
- `ProjectsDashboardSurface.navigation.test.tsx`: the Repos widget lists the
  rows with its count and there is no folder strip; Link and Browse go
  through the host link only; the Nerve center row copies its path and
  prints neither the path nor its sentence.
- `copyPathButton.test.tsx`: name, tooltip, the exact path copied, the
  confirmation and its reset, failure without a clipboard and on refusal.
