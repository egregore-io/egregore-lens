# Project workspace links

Status: Implemented in source; running-app verification pending.
Owner: Projects (storage, host verb, project page and rail entry points).
Registry: [00-index.md](./00-index.md) (row C44)

A project can name local directories it works in: repositories and plain
folders. They are rows of `project_resources` with `kind` `repo` or
`folder`. This contract fixes the one way the product links such a
directory, how the host decides repo or folder, and how the project page
shows them, including every linked repo's branches and who owns each.
Runtime links (Nexus agents and threads) are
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

## Files browser

The Files browser face lists projects and browses the same linked
folders as the Overview's Folders panel. It expands projects and directories
on request through the existing Projects reads and bounded workspace-tree
read. Internal resources are not shown. Selecting a file changes the same
pane to Editor using the normal file-open path and unsaved-edit guard.
Browsing adds no file-write authority and does not switch the workbench's
project.

## Runtime and entry points

- Runtime: `projects.linkFolder(projectId, path)` (`linkProjectFolder` in
  `tauriDomains.ts`) sends exactly `{project_id, path}` and refuses a result
  that is not `linked`/`already_linked` with a `repo`/`folder` resource that
  has an id, or that lacks the detail (`invalid project folder link
  result`).
- Every product entry point links through it: the selected project's Overview
  Folders panel ("Link folder": typed path and Browse, the native folder
  dialog that replaced the old header strip's "+ attach folder") and the rail's "Add
  folder to <project>" (`SessionArchivePort.linkProjectFolder`).
  None of them runs git or writes a resource row directly.
- The project-creation dialog still adds its folders through
  `add_project_resource` (unchanged in this slice).

## Project page

- One panel per layout: Folders in the default At a glance view and the
  rail's Folders widget in Widget layout (C35) render the
  `isWorkspaceResource` rows of the selected project's detail,
  one `WorkspaceChip` row each (kind by icon, named "Repository" or
  "Folder"; the directory name; a "read-only" mark only when the folder is
  read-only, since "trusted" and "ask" change no behaviour and are not
  shown; copy path and Detach hard right). There is no separate folder
  strip under the header any more. It re-reads the project detail after a
  link or a detach.
- The panel's heading is "Folders" with the count beside it (named "N
  linked"); it lists the rows (a list named "Linked repos and folders"),
  and keeps the empty state on the heading line. At a glance shows the
  Link folder text label even when empty. The empty Widget layout
  panel uses the compact icon with the same accessible name.
  A missing project detail shows a dash until a count is available.
- "Link folder" opens a form: a "Folder path" field (Enter links; Escape or
  Cancel closes and returns focus to Link folder), Link and Browse… (the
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
- The Nerve center footer groups its label, "Copy nerve center path" and
  Open folder together at the left content edge. Its sentence "Shared by
  the fleet and every session's .internal" is the label's hover and the
  copy button's description, not visible text.

## Repo branches (read)

`projects.repo_branches {project_id, resource_id}` (strict: both strings,
unknown fields refused; `lens/domains/projects/repo_branches.py`) reads one
linked resource of kind `repo` and writes nothing. It returns
`{project_id, resource_id, path, default_branch, head_branch, head_commit,
branches, truncated, branch_limit, ahead_behind_partial, worktrees, clones,
worktree_of, assigned, read_at}`:

- `branches`: the local branches (`refs/heads/`), most recent commit first,
  at most `branch_limit` (500); `truncated` when there are more. Each:
  `name` (verbatim, any valid ref name, including Unicode and a leading
  dash), `commit` (short id), `committed_at` (the head commit's committer
  date, epoch ms), `author_name` (the head commit's author NAME, control
  characters removed, at most 200 code points; never the email), `is_head`
  (checked out in the linked directory itself), and `ahead`/`behind`
  relative to the default branch, or null.
- `default_branch`: the local branch `refs/remotes/origin/HEAD` points at,
  else `main`, else `master`, else the main worktree's branch, else null.
  The default branch itself is 0/0. Counts come from
  `git rev-list --left-right --count refs/heads/<default>...refs/heads/<name>`
  for at most 30 branches (those checked out in a worktree first, then the
  most recent) within 1.5 s; the first failure or timeout stops them;
  `ahead_behind_partial` says some branches have none.
- `worktrees`: every `git worktree list --porcelain` entry (at most 200),
  main first: `path`, `name` (the directory name), `branch` or null,
  `commit`, `detached`, `bare`, `locked`, `prunable`, `missing` (the
  directory no longer exists), `is_main`, `is_self`, `resource_id` (the
  project's linked resource at that directory, matched by real path, or
  null) and `assigned`. A worktree shows whether or not it is linked; a
  linked folder that is one of them is that same entry, never a second one.
- `clones`: the project's OTHER linked directories that have a `.git`
  directory, are not one of these worktrees, and are a separate clone of
  this repo: their `remote.origin.url` is this repo (its top level or common
  directory, as a local path or `file://` URL), this repo's origin is them,
  or both have the same origin URL. At most 8 directories are examined.
  Each: `path`, `name`, `resource_id`, `branch`, `commit`, `detached`,
  `assigned`.
- `worktree_of`: `{resource_id, label}` when this linked directory is one
  of the worktrees and another linked resource of the project is where the
  list lives (the linked main worktree, else the earliest linked of them);
  otherwise null.
- `assigned`: the assignment on this resource itself (below).

**Safety.** The stored path is re-validated on every read: it exists and is
a directory, it has a `.git` entry, and git's own top level
(`rev-parse --show-toplevel`) is that directory. Git is found on `PATH` and
must resolve to an absolute path (a relative `PATH` entry never runs a `git`
planted in the repo). Every call is a fixed argv with no shell, stdin
closed, `cwd` the directory, a 4 s timeout inside an 8 s budget for the
whole read, and a 2 MiB output cap. The environment drops every `GIT_*`
variable of the host (nothing redirects the repository, work tree, index,
object store or config) and sets `GIT_TERMINAL_PROMPT=0`,
`GIT_OPTIONAL_LOCKS=0`, `GIT_NO_LAZY_FETCH=1`, `GIT_CEILING_DIRECTORIES` =
the directory's parent (git never walks up into a parent repository) and
`LC_ALL=C`. Every call carries `--no-pager --no-optional-locks
-c core.fsmonitor=false -c protocol.allow=never`: no index refresh or lock,
no fsmonitor hook, no transport (no fetch, even lazily). Only these run:
`rev-parse --show-toplevel --git-common-dir`, `for-each-ref
--sort=-committerdate --count=<limit+1> --format=<NUL-separated fields>
refs/heads/`, `worktree list --porcelain`, `symbolic-ref -q
refs/remotes/origin/HEAD` and `symbolic-ref -q HEAD`, `rev-parse -q
--verify HEAD`, `config --get remote.origin.url`, and `rev-list
--left-right --count`. Branch names reach argv only as full `refs/heads/...`
names, so none is read as an option. Nothing writes: no gc, no index, no
lock, no hook.

**Refusals** (stable texts, the user sees them as they are): `invalid
project id`, `project not found: <id>`, `project resource not found: <id>`
(unknown, another project's, or a host bookkeeping folder), `resource is not
a repo: <id>`, `path does not exist: <path>`, `not a git repository:
<path>` (no `.git`, a broken one, or git's top level is elsewhere), `git is
not available`, `git timed out`, `git output too large`, `git could not be
started`, `git failed: <git's first error line>`.

## Document commit references

The Nerve Center uses two read-only C44 calls for citations. A citation
describes a commit in a linked repository. It grants no page history,
writer identity, merge status or approval.

- `projects.resolve_commits {project_id, prefixes}` accepts at most 64
  hexadecimal IDs of 7 to 40 digits. For each project repository available
  locally, validate the stored root and use one `rev-parse --disambiguate`
  batch. Require exactly one distinct matching object across repositories.
  Identical copies of the same object count once. A no-walk `rev-list`
  must return that exact commit ID. Omit unknown, ambiguous and non-commit
  matches. Return the project ID and matching rows with lower-case prefix,
  full object ID, subject, author date, repository label and resource ID.
  Recheck prefixes on every request. Only immutable subject and date
  metadata may be reused by repository and full ID.
- `projects.read_commit {project_id, resource_id, oid}` accepts only a full
  commit ID for a currently linked repository of this project. Recheck the
  object and return the project ID, commit fields, up to 60 first-parent
  file changes with line counts (null for binary), a 12 KiB patch excerpt
  and a truncation flag. This read happens on demand.

Both use the repo branch command's local Git fences, disable replacement
objects and accept no user paths or revision expressions. Preview reads
use `diff-tree` with external diff and text conversion disabled. Only the
stored repository root is used. Unavailable links never trigger discovery
outside the project, setup, fetching or writes. Ordinary document text,
including code examples and dates, remains readable without these calls.

## Branch ownership

A branch's owner is decided for the DIRECTORY it is checked out in (a
worktree, the main checkout, or a linked clone), in this order:

1. (a1) **Detected agent**: a linked agent whose working directory, as its
   provider reports it, is that directory or inside it (renderer-side
   lexical normalisation of both paths; with nested directories the
   innermost wins; a symlinked spelling does not match). Reported through
   the Fleet source's optional `workdirs` ([C35](./project-runtime-link-port.md)
   "Agent working directories"). The agent's identicon carries its name on
   hover and for assistive technology. Wider rows also show the name inline.
2. (a2) **Assigned agent**: the agent the user assigned to that directory,
   while it is still linked to the project. Shown as the same agent identity
   with an "assigned" mark (a user-check icon), distinct from a detected one.
3. (b) **Worktree**: the directory's name with a folder icon ("Worktree",
   "Main checkout" or "Clone"; a folder-x icon when the directory is gone).
4. (c) A branch checked out nowhere shows a muted avatar for its last commit
   author, with “by <first name>” when the table has room. Its accessible
   name and hover title read "Last commit by <author name>".

An agent is never guessed from a branch name or a commit author. An
assignment whose agent is no longer linked to the project is STALE: the row
falls to (b) and shows the stale name muted and struck through, with an
unlink icon ("no longer linked to this project") and a clear button; it is
never an owner. Several humans and agents may share one git identity, which
is why (c) is never called an owner.

## Workspace owner (write)

`projects.set_workspace_owner {project_id, resource_id, link_id, name?}`
(strict; `lens/domains/projects/workspace_owner.py`) returns `{status:
"assigned" | "cleared" | "unchanged", resource, assigned}`.

- The resource must be a workspace resource of the project: `project
  resource not found: <id>` otherwise (a host bookkeeping folder included),
  `resource is not a repo or folder: <id>` for another kind.
- `link_id` must be one of the project's runtime links with a source
  (`runtime link not found: <id>`, `runtime link has no source: <id>`,
  `runtime link id cannot be empty`). Core storage never interprets link
  kinds (C35); the project page offers only its Fleet's link members, the
  linked agents. `link_id: null` clears.
- Stored in the resource's `metadata.assigned_agent` as `{link_kind,
  source, target_id, name, assigned_at}`: the link's identity (so removing
  and re-adding the same agent keeps the assignment), the display name
  (`name` trimmed, 1 to 80 code points, `agent name contains control
  characters` refused; absent, the link's `metadata.label`, else its target
  id, bounded the same way) and the time. Other metadata keys are kept.
- Reads add `link_id`: the project's CURRENT link with that identity, or
  null (stale).
- One `BEGIN IMMEDIATE`; the same assignment again or clearing an absent one
  is `unchanged` (no write, no event); otherwise `projects_changed {id,
  resource_updated}` after the commit.
- A worktree that is not linked yet is linked first, by the card's own
  `projects.link_project_folder` (so it also appears as a chip), then
  assigned.

Runtime: `projects.repoBranches(projectId, resourceId)` and
`projects.setWorkspaceOwner(projectId, resourceId, {linkId, name} | null)`
send only their fields and check the result (`invalid repo branches
result`, `invalid workspace owner result`).

## Project page: branch list

Under each linked repo's chip in the REPOS card (`repoBranches.tsx`,
mounted by one marked line in `projectWorkspaces.tsx`; styles in
`repo-branches.css`):

- Collapsed (the default): one button, a chevron, a branch icon and the
  count ("12", "500+" when truncated, "…" while loading, "!" on a refusal),
  named "Branches of <repo>: <n> branches" and `aria-expanded`. The list is
  read once on mount for the count, again on open, and on Refresh (an icon
  button). It also re-reads while open when the card's set of linked
  folders changes. No polling, no new global listener. The project's
  runtime links and Fleet are read only while it is open.
- A linked repo that is a worktree of another linked repo shows, instead,
  a note "Worktree of <repo>, on <branch>; its branches are listed under
  <repo>".
- The table "Branches of <repo>" has five aligned columns. Branch shows
  the name in monospace with middle truncation that favors the final path
  segment, the full name on hover,
  the branch/detached/clone mark and the current-HEAD mark. Ahead / behind
  shows both available counts in separate numeric positions, with direction
  arrows and the full comparison on hover. Checkout shows the directory name,
  with all matching paths on hover and the linked-resource mark. Owner
  shows the identity above and any assignment controls. Age shows the
  relative last-commit time (`5m`, `2h`, `2d`, `3w`, `2mo`), with the absolute
  timestamp on hover.
- The badge, toggle name and disclosure count the same projected rows,
  including detached checkouts and linked clones. While filtering, the
  count reflects the matching rows. The first eight matching rows appear
  at a uniform height. “Show all N”
  expands the remaining rows into the page and “Show fewer” restores the
  preview. Agent-owned rows come first, then checked-out worktrees, then
  the rest, each by most recent commit. Detached worktrees and linked clones
  participate in the same groups.
- Assign: on a row checked out in a directory with no detected agent, an
  icon button "Assign an agent to <dir>" ("Change the agent for <dir>" when
  assigned) opens a menu of the project's linked agents (identicon, name,
  the state word when not online; "No agents linked to this project" when
  none) and "Clear assignment" when assigned. A refusal shows in the row's
  alert in the host's words.
- More than 15 rows enable "Filter branches of <repo>" across all branch,
  owner and directory names. "No branch matches." appears for zero matches.
- Loading is a spinner; a refusal is an alert with the host's text; a
  truncated list says "The 500 most recent branches".
- Everything is a native button or the menu primitive (keyboard operable);
  icons that carry meaning are named images; no state is colour only.
- The agent avatar is the shared Identicon seeded by the agent's name (as
  Nexus does for a member without a separate identity).

## Not covered

- Linking by remote URL or cloning; dirty state; per-repo trust changes;
  discovering repos automatically; linking one directory to several
  projects at once.
- Remote branches, fetching, and ahead/behind beyond the bounded set.
- Agent working directories from any provider that does not report them;
  for Nexus the reported path is the runtime's launch `cwd`, so an agent
  started elsewhere (for example in its own session directory) is not
  detected and needs an assignment.
- A worktree path that contains a newline (git 2.34 has no
  `worktree list -z`): it shows, but as a missing directory.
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
- `ProjectsDashboardSurface.navigation.test.tsx`: the Folders widget lists
  the rows with its count and there is no folder strip. In the default
  layout, Link and Browse reach the same host link for the selected project.
  The Nerve center row copies its path and prints neither the path nor its
  sentence.
- `copyPathButton.test.tsx`: name, tooltip, the exact path copied, the
  confirmation and its reset, failure without a clipboard and on refusal.
- `lens/domains/projects/tests/test_repo_branches.py` (sandboxed launcher,
  real repositories made in tmp_path): branch fields and order, author name
  only, a default branch that is not main and its ahead/behind, the branch
  cap, the ahead/behind bound, hostile names (Unicode, a leading dash,
  `--output=...`, an invalid loose ref with a space), linked and detached
  worktrees shown without being linked, a linked worktree is the same entry
  and points at its repo (`worktree_of`), a removed worktree directory, a
  linked clone, every refusal (unknown project or resource, a folder,
  another project's repo, `.git` removed, a broken `.git` inside a parent
  repository, the path removed, no git, a relative `PATH`, timeout), the
  fence (fixed argv and options, read-only subcommands, no shell, closed
  stdin, timeouts, `GIT_*` dropped, ceiling set, `.git` byte-identical
  after a read), and assignments (assign, unchanged, clear, survives a
  re-read, stale after unlink and revived by relinking, name defaults and
  bounds, other metadata kept, refusals before any write).
- `src/runtime/implementations/tauriDomains.repoBranches.test.ts`: exact
  arguments of both verbs, result checks, runtime routing.
- `repoBranchesModel.test.ts`: the ownership order, innermost directory,
  never by name, current agent name, stale assignment, sorting, detached
  and clone rows, path normalisation, working-directory admission, agents
  from Fleet link rows, the filter, refusal text, Unicode-safe middle
  truncation and the table's page-scroll layout.
- `repoBranches.test.tsx`: collapsed count and one read, open (five columns,
  eight-row preview and expansion, HEAD, owners, linked mark, ahead/behind,
  relative ages and absolute tooltips, order), Assign on an unlinked
  worktree (link first, then assigned mark), Clear (back to the worktree),
  a stale assignment, refusals, truncation and the filter, Refresh, a
  failing provider, `worktree_of`, re-read on a changed card, mounted only
  under repos.

## First visit and creation
Desktop Projects may run `projects.discover_project_setup` on a first visit
or when asked. Results are suggestions only. The host checks for a short
fixed list of launchers on PATH, without executing them or inspecting
logins. It samples visible, immediate, non-symlink directories under
`~/Projects`. Suggestions are ephemeral, never enrolled automatically,
and unavailable on a mobile connection. The local choice to skip setup
does not create a project, change settings or start an agent.

`projects.create_project` takes the required name plus optional purpose,
cover name, color and icon. The host checks normalized name uniqueness in
the insert transaction. The cover is stored as project metadata. Folders
chosen at creation are linked individually after creation by the link verb
above. A retry keeps the returned project ID and skips successful links.
The internal project library stays separate from the attached sources.

## Workspace Projects preferences
The bundled Projects extension registers its workspace page through
[C15](./settings.md). General edits the same device pins as Projects home
and opens the chosen project's Settings through the existing dashboard
sub-view. Appearance edits the shared overview column width (256–560 px,
reset to 416 px). Sync uses the existing `lens.projects` configuration
only. Neither a selected project nor an Action Board sync configuration
is required to identify the target. Project roles, theme overrides and Jira
routing remain project-specific. The page does not write proposed defaults.

## Center themes
Settings stores each tab’s selection in the current project's
`metadata.appearance`. Control Center defaults to Horizon, Nerve Center
to Horizon, Threads to Conversation and both Action Board and Jobs to Comfortable. Each
selection has a named layout, accent and card finish. Lens default uses
the current global theme tokens. Reset applies to the selected tab alone.

 adds optional `appearance.defaults` for accent and finish. Each tab's
`Inherit` fields follow the corresponding project default, falling back to Lens
Default and Solid. Existing explicit choices, including Default and Solid, remain
explicit. New and reset tabs inherit both fields. Layout and widget order stay
local to each tab. Imports and exports use the same validated names.

 adds optional `design` to `appearance.defaults` and each tab in v1
bundles. A tab overrides its project, which otherwise follows the loaded
Lens theme. Use `deco` for Obsidian Deco and `starlight` for Obsidian Starlight.
An omitted key inherits. Global `obsidian-starlight` wears the pictures of
Starlight, every other theme those of Deco. A design chooses pictures only:
the layouts are the same in all of them. A change of design preserves layout, accent, finish and widget
choices. The saved Horizon key remains `horizon`. Custom layouts and
explicit widget arrangements keep their structure. The resolved
`data-pc-design` travels with the verified target, including peeks.

Standard layouts place the work queue and activity beside a
project summary, and group documents around a featured page. The embedded
Board starts in Kanban unless a view was requested or saved. The project
job list includes a selected job inspector. Threads opens the newest
matching discussion when none is selected and uses a horizontal list on
narrow panes. Standalone plugins keep their own layout.

A confirmed ticket uses Board, a project document uses Nerve Center, a
discussion uses Threads and a decision uses the project default. A standalone
surface reads saved appearance through the owning runtime, isolated by project
ID. Preview changes stay in the dashboard. A project change refreshes live
visits without remounting them. Follow the [overlay scope contract](./overlay-host.md#theme-inheritance-across-placements).

The board layout changes the presentation of the existing Action Board
project view. Jobs styles the project-scoped Nexus schedule independently.
Earlier four-tab previews stored the board choice under `jobs`. When the
`board` key is missing that choice stays with Action Board.
An optional Control Center widget list includes each supported widget once
in reading order with a full or half width. Narrow panes use a single column.

A version 1 JSON bundle contains a name, an appearance and optional page
templates. Older bundles with only Control and Nerve selections leave
the receiving project’s Action Board, Jobs and Threads settings intact. Older stored
projects inherit Lens defaults for missing tabs. Only named choices are valid. Reject unknown fields, arbitrary
CSS, duplicate template slugs and incomplete widget lists. Imported data
stays in the current project's preview until explicit acceptance. Editing
the JSON requires a fresh preview before acceptance. Staging a template
is a separate create-only write subject to the Nerve Center review rules.

On apply, refresh the captured project. Refuse a changed revision, an
archived project or a departed visit. When writing appearance or cover,
`projects.update_project` also checks the supplied `expected_metadata`
against the stored object and the status revision in the same conditional
write. A concurrent change leaves the newer settings intact. Cancel
discards the preview and resetting one tab leaves the others unchanged.
