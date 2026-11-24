# Nerve Center: local document history (Story 1)

Status: ⚪ DRAFT, proposed as C45 for review. No implementation exists; the
fixtures and expected-fail tests listed in "Required fixtures" come first.
Owner: Projects (trisha). Reviewer: Bob. Date: 2026-11-24.
Registry: [00-index.md](./00-index.md) (row C45, reserved by this proposal).
Plan: `/home/user/.local/state/lens-projects-dev/projects/a1e99d5f62ff425297dff6ae99a220c3/plans/nerve-center-build-plan.md`
(Story 1, and the section "Reviewer boundaries (Bob, 2026-11-24)").

This contract covers Story 1 only: git as the local history of one
project's documents, and that history shown as a diff behind "updated" on a
page. Sections, the home, typed blocks, templates as a feature, decision
blocks and migration are later stories with their own reviews.

## 0. Decision: what owns this seam

Projects owns a new, separate seam: the local document history of a
project's own Lens folder. It is not the agent workspace, not file version
recovery ([file-version-recovery.md](./file-version-recovery.md), C29), and
not a backup of the data home. It changes no existing contract.

The repository is an ordinary git repository: a plain `.git` at the root of
the project's folder, which Earl, people and agents open in a terminal with
`git log` and `git diff`. Earl chose this on 2026-11-24 over a hidden
repository kept to one side: "no, it should be A". Because the folder is an
ordinary repository that others also use, every rule below assumes that
people and agents may stage, commit, switch branches, merge, rebase, hold
locks and install hooks there, and Lens works around all of it without
fixing, undoing or overwriting any of it.

Terms:

- **Home**: `<LENS_DATA_HOME>/projects/<project_id>/`, the folder
  `_ensure_project_internal_workspace` creates; a host bookkeeping folder,
  never a workspace ([project-workspace-links.md](./project-workspace-links.md),
  "Workspace resources").
- **Repository**: `<home>/.git`, a directory (not a git file pointing
  elsewhere, not bare), whose top level is the home.
- **History branch**: the branch Lens records on, `main` for a repository
  Lens creates, else the branch checked out at enrollment. Stored in
  `<home>/.git/lens/branch`. Lens's own state lives only under
  `<home>/.git/lens/` (format marker `lens.nerve_history.v1`, queue,
  temporary index files).
- **Page**: a file in the tracking set (section 2).
- **Version**: one commit on the history branch that changes exactly one
  page. Lens's captures and baselines are its only commits; commits made
  by anyone else are versions too.

## 1. The records

Python, host only (`lens/domains/projects/nerve_history.py`, not yet
written). The tests in section 15 call exactly these names.

```python
GIT_DIR = ".git"
DEFAULT_BRANCH = "main"
TRACKED_FOLDERS = ("plans", "docs", "reports", "templates")
MAX_PAGE_BYTES = 2 * 1024 * 1024
SETTLE_MS = 2000
EXCLUDE_BEGIN = "# lens-nerve-center:begin"
EXCLUDE_END = "# lens-nerve-center:end"

class Classification:          # classify(home, rel_path)
    tracked: bool
    reason: str | None         # one of EXCLUSION_REASONS when not tracked

class Writer:                  # Writer(kind, claim=None)
    kind: Literal["local_user", "unknown", "claimed"]
    claim: str | None          # claimed only: 1-64 characters, one line

class CaptureOutcome:
    state: Literal["recorded", "pending", "failed", "not_enrolled", "not_tracked"]
    commit: str | None         # recorded only
    reason: str | None         # every state but recorded

class RepositoryState:         # a report; nothing is fixed
    repository: Literal["absent", "present", "invalid"]
    history_branch: str | None
    head_branch: str | None    # None when HEAD is detached
    detached: bool
    operation: str | None      # "merge", "rebase", "cherry-pick", "revert", "bisect"
    index_locked: bool
    staged_paths: list[str]    # index differs from the history branch tip
    modified_pages: list[str]  # tracked pages whose file differs from the index
    hooks: list[str]
    signing_configured: bool
    identity_configured: bool

class SetUpResult:             # set_up_new(home)
    status: Literal["set_up", "refused"]
    reason: str | None

class EnrollResult:            # enroll(home, digest, confirmed)
    status: Literal["enrolled", "refused"]
    reason: str | None
    baseline_commit: str | None   # None when no page differed from the tip
    deferred: list[str]           # pages left out of the baseline: a staged change

class Inventory:
    state: Literal["not_enrolled", "enrolled"]
    git_available: bool
    enclosing_repository: str | None
    repository: RepositoryState
    tracked: list[tuple[str, int, str]]       # (path, size, sha256)
    excluded: list[tuple[str, str]]           # (path, reason)
    truncated: bool
    digest: str

class HistoryEntry:
    commit: str
    parent: str | None         # first parent
    recorded_at: int           # committer time, ms
    saved_at: int              # author time, ms
    source: Literal["save", "observed", "baseline", "outside_commit"]
    writer_kind: Literal["local_user", "unknown", "claimed"]
    writer_label: str
    summary: str
    recorded_by_lens: bool     # carries Lens's trailers (text, not proof)

class PendingEntry:
    action_id: str
    saved_at: int
    source: Literal["save", "observed"]
    state: Literal["pending", "failed"]
    reason: str

class HistoryPage:
    state: Literal["ok", "not_enrolled", "unavailable"]
    reason: str | None
    entries: list[HistoryEntry]
    pending: list[PendingEntry]
    has_more: bool
    next_before: str | None

class HistoryDiff:
    commit: str
    parent: str | None
    path: str
    text: str
    added: int
    removed: int
    truncated: bool
```

Functions: `classify(home, rel_path)`, `GitRunner(home, *, path_env=None)`,
`repository_state(home, *, runner)`, `inventory(home, *, runner)`,
`set_up_new(home, *, runner)`, `enroll(home, *, digest, confirmed, runner)`,
`capture_save(home, rel_path, content, *, action_id, saved_at_ms, writer, runner)`,
`capture_pending(home, *, runner)`, `observe(home, *, now_ms, runner)`,
`history(home, rel_path, *, runner, limit=50, before=None)`,
`diff(home, rel_path, commit, *, runner)`. Errors: `ForbiddenGitCommand`
(raised before any process starts), `GitFailed`, `HistoryRefused` (its text
is the user's sentence).

`GitRunner` is the only door to git and is injectable: `available`,
`argv(subcommand, *args, index_file=None)`, `env(index_file=None)`,
`run(subcommand, *args, input=None, index_file=None) -> bytes`.

Wire verbs (domain `projects`, strict, `extra="forbid"`):
`projects.nerve_history_inventory {project_id}`,
`projects.nerve_history_enroll {project_id, digest, confirmed}`,
`projects.nerve_history_state {project_id}`,
`projects.nerve_history_list {project_id, path, limit?, before?}`,
`projects.nerve_history_diff {project_id, path, commit}`,
`projects.nerve_history_capture_pending {project_id}`. No wire verb captures
a given path or content; capture is called by the host's save path, the
observer and the agents' command (section 7).

## 2. The tracking set

Positive. A path relative to the home is tracked only when all of these
hold, checked in this order (string rules, then `lstat`, then bytes):

1. It has exactly two segments, `<folder>/<name>`, with `<folder>` one of
   `plans`, `docs`, `reports`, `templates`.
2. `<name>` does not start with `.`.
3. `<name>` ends in `.md`.
4. `<name>` matches `^[a-z0-9][a-z0-9-]*\.md$` and is at most 128
   characters.
5. It is not `plans/index.md` (Lens generates it).
6. `lstat`: not a symbolic link; a regular file; exactly one hard link; at
   most `MAX_PAGE_BYTES`.
7. Its bytes are UTF-8 with no NUL.

Everything else is excluded, with the reason of the first rule it fails:
`outside_tracked_folders` (one segment, or a first segment that is not a
tracked folder), `nested` (a tracked folder, then three or more segments),
`hidden`, `not_markdown`, `name_rule`, `generated`, `link`, `not_regular`,
`hard_linked`, `too_large`, `not_text`. These are `EXCLUSION_REASONS`, in
that order.

Lens never records anything else: `inbox/`, `artifacts/`, `logs/`,
`notes/`, `scripts/`, `ui/`, `sessions/`, `decisions/` and any other folder
(private records, agent drops, machine output, layout state); `.links.json`
and other top-level files; `plans/.index.json`; `plans/.comments/` (comment
data); `.lens-save-*` staging files; editor swap files; links; anything
outside the home. Commits that people or agents make themselves may hold
other files; those are theirs, and Lens neither adds to nor removes them.

## 3. The repository and its ignore list

- Lens's commits go only to the history branch, and only when `HEAD` is the
  symbolic ref `refs/heads/<history branch>` (section 5). Lens never
  creates, deletes, renames, switches or resets a branch, never moves
  `HEAD`, and never rewrites, amends, rebases or squashes a commit.
- Lens writes an ignore block into `<home>/.git/info/exclude` at set-up and
  enrollment only, between `EXCLUDE_BEGIN` and `EXCLUDE_END`, keeping every
  other line of that file. Not a `.gitignore`: that would itself be an
  untracked file outside the tracking set. The block:

  ```text
  # lens-nerve-center:begin
  /*
  !/plans/
  !/docs/
  !/reports/
  !/templates/
  /plans/*
  /docs/*
  /reports/*
  /templates/*
  !/plans/*.md
  !/docs/*.md
  !/reports/*.md
  !/templates/*.md
  /plans/*.md/
  /docs/*.md/
  /reports/*.md/
  /templates/*.md/
  /plans/.*
  /docs/.*
  /reports/.*
  /templates/.*
  /plans/index.md
  # lens-nerve-center:end
  ```

  So `git status` stays quiet about logs, artifacts, inbox, notes, scripts,
  ui, sessions, decisions, generated indexes, comment data and staging
  files. A page-like file the tracking set leaves out for another reason (a
  link, a name outside the rule, too large) still shows as untracked, and
  the inventory says why. Lens never deletes, moves or adds an excluded
  file, and a person's own `.gitignore` files are respected and untouched.

## 4. Setting up history

Nothing creates a repository, writes the ignore block, makes a commit,
queues or records a capture, removes a lock, or creates, moves or deletes
`.git` as a side effect of opening a project, listing pages, reading a page,
reading the inventory or state, or reading history.

**Parent repository.** If any folder ABOVE the home has a `.git` entry
(found by the filesystem alone; no git command runs in that repository), set-up
and enrollment refuse, writing nothing: "the project folder is inside
another git repository: <path>". Every Lens git call also sets
`GIT_CEILING_DIRECTORIES` to the home's parent and passes `--git-dir` and
`--work-tree` explicitly, so git never walks up.

**New projects.** `set_up_new(home)` runs only as a named step of the
explicit project-creation action, after the project row commits: `init`
into a temporary sibling `<home>/.git.lens-tmp-<random>`, `symbolic-ref
HEAD refs/heads/main`, the ignore block, `.git/lens/` with its marker and
branch, then one rename to `<home>/.git`. No commit; the branch is unborn
until the first capture. It refuses, and the project is still created, when
git is unavailable, `.git` exists, or a parent repository exists.

**Existing projects** enroll deliberately:

1. `inventory(home)` is read-only: tracked pages with size and SHA-256,
   excluded entries with reasons (an entry directly in the home that is not
   a tracked folder listed once as `outside_tracked_folders`, a folder
   inside a tracked folder once as `nested`, folders with a trailing `/`;
   `.git` and Lens's temporary siblings never listed; at most 2,000 entries,
   else `truncated`), git availability, the parent repository if any, and
   the `RepositoryState`. The digest covers both lists, sorted.
2. `enroll(home, digest, confirmed=True)` is a local human action (C30
   facts). It refuses, writing nothing, when: `confirmed` is not true; a
   fresh inventory's digest differs ("the folder changed since the
   inventory; review it again"); the inventory is truncated; a parent
   repository exists; git is unavailable; history is already enrolled
   (`.git/lens/` exists); or, for a repository already at the home, it is
   invalid (a git file, bare, or its top level is not the home), `HEAD` is
   detached, an operation is in progress, or `index.lock` is held.
3. With no repository: as set-up, then one baseline commit of exactly the
   inventoried pages (bytes matching the inventory's SHA-256, else the whole
   enrollment refuses), built in the temporary sibling before the rename;
   the index then holds exactly those pages.
4. With a repository at the home: the checked-out branch becomes the
   history branch; the ignore block and `.git/lens/` are added; one baseline
   commit records, through the capture procedure of section 5, only the
   inventoried pages whose bytes differ from the tip, with the same
   staged-change rule (a page with a staged change is left out of the
   baseline and reported). Earlier commits stay as they are.
5. The baseline's writer is `unknown`, its source `baseline`. A failure at
   any step removes only what this call created and leaves the home as it
   was.

## 5. Capture: the save comes first

A page save and its history are separate facts:

- **page saved**: the save door's outcome (C30 workspace route, or the
  project-document admission below);
- **history recorded**: a commit on the history branch holds exactly the
  bytes of that save for that path;
- **capture pending or failed**: the version is queued with a reason;
  `pending` waits on a condition, `failed` was attempted and errored. Both
  stay queued and retryable.

A missing git, a busy repository, a staged change or a failed commit never
loses or changes the page and never claims history. Capture never changes
the save's result and never raises for a history failure.

`capture_save(home, rel_path, content, action_id, saved_at_ms, writer)`:

1. Not enrolled: `not_enrolled`. Not in the tracking set: `not_tracked`.
   Nothing written.
2. Queue first: `.git/lens/pending/<action_id>.json` (path, SHA-256, size,
   `saved_at_ms`, writer, source, attempts, last reason) and
   `<action_id>.bytes` (the exact saved bytes), each via a temporary file
   and a rename. If queuing fails: `failed`, "history could not be queued:
   <reason>".
3. Preconditions, checked read-only; the first that fails leaves the
   capture `pending` with its reason, and nothing in the repository
   changes: git available ("git is not available"); `HEAD` is the history
   branch ("another branch is checked out: <name>", "HEAD is detached"); no
   operation in progress, judged by `MERGE_HEAD`, `CHERRY_PICK_HEAD`,
   `REVERT_HEAD`, `BISECT_LOG`, `rebase-merge/`, `rebase-apply/`,
   `sequencer/` ("a merge is in progress", and so on); no `index.lock`
   ("git is busy: index.lock is held"); no lock on the branch ref ("history
   is busy").
4. **The page's staged-change rule.** If the index entry for this path
   differs from the tip's blob for it (a person or agent staged a change to
   this page, `git add` of a new page, or a conflict), Lens cannot keep that
   staged change meaning what its author meant after committing a newer
   version under it: the entry would then read as a staged reversion of
   Lens's change. So the capture is deferred: `pending`, "this page has a
   change staged in git; commit or unstage it and history will catch up",
   no commit, and the index and `HEAD` untouched. The save stands.
5. Build the commit without touching the real index: `hash-object -w
   --no-filters --stdin` of the queued bytes; a private index file under
   `.git/lens/tmp/` (`GIT_INDEX_FILE`) filled by `read-tree <tip>` (empty
   when unborn); `update-index --add --cacheinfo 100644,<blob>,<path>`;
   `write-tree`; `commit-tree --no-gpg-sign -p <tip>` with the explicit
   author and committer of section 11 and the message and trailers below.
6. Publish under git's own index lock, taken by Lens:
   - create `.git/index.lock` exclusively; if it exists, step 3's busy
     reason, nothing published;
   - re-read this path's entry from `.git/index`; if it no longer equals the
     tip's blob, release the lock and defer as in step 4;
   - copy `.git/index` to `.git/lens/tmp/` and, in the copy, set only this
     path's entry to the new blob (`update-index --add --cacheinfo`, or
     `--force-remove` for a deletion);
   - `update-ref -m "lens: capture <path>" refs/heads/<history branch>
     <new> <tip>` (compare-and-swap; the all-zero id when unborn);
   - write the copy's bytes into the held `index.lock` and rename it over
     `.git/index`.
   If the compare-and-swap fails (someone committed meanwhile), Lens
   removes its own lock, rebuilds on the new tip (steps 3 to 6, at most
   three times), then leaves the capture `pending`, "history moved during
   capture". Lens removes only an `index.lock` it created in this step,
   never one it found. Every other index entry, staged or not, is copied
   unchanged.
7. Success removes the queue entry and returns `recorded` with the commit.
   A git error returns `failed` with git's first error line and keeps the
   entry.

Lens's commit always has the current tip as its parent, so a commit made
outside Lens between opening and saving a page stays in history as its
ancestor; Lens never overwrites it.

Capture records the bytes the save published, never a re-read of the file;
later disk content is a separate observed version (section 6). A working
tree with other modified or staged pages is left exactly as it is.

Idempotence: a queued `action_id` already on the history branch (a commit
with `Lens-Action: <action_id>` among the last 200 commits touching the
path) is not recorded again; its queue entry is removed. Bytes equal to the
tip's blob make no commit and return `recorded` with the existing commit.

`capture_pending(home)` retries queued entries oldest first after a later
capture in the same project, after the observer, and on the explicit user
action `projects.nerve_history_capture_pending`; never from a read.

Commit content: author as in section 11; author time `saved_at_ms`;
committer `Lens <lens@lens.invalid>` at capture time; one summary line
("Saved in Lens", "Changed outside the editor", "Baseline at enrollment",
or the agent's line) and the trailers `Lens-Source`, `Lens-Writer`,
`Lens-Path` and, for saves, `Lens-Action`.

**Relation to the Files save.** Bob ruled (2026-11-24) that Files may save
existing user-authored Markdown pages under `plans/`, `docs/` and `reports/`
of a project's verified home through a host-owned project-document
admission (in build on `fix/file-save-without-live-agent-20261124`). That
save is primary; capture follows it and can be pending or fail without
losing the page. The C30 rename is not compare-and-set against other
programs: a write another program made in the window before the rename is
replaced, is not in history, and history never claims otherwise.

## 6. Outside changes and outside commits

The observer, for enrolled projects while Lens runs, samples each tracked
page as `(size, mtime_ns, sha256)`. A version is observed when two samples
at least `SETTLE_MS` apart are identical and differ from the latest known
version of that path (its tip blob, or its newest queued capture). Content
that changes again before it settles is not a version. A tracked page
missing for the settle window is observed as a deletion. An observed
version is queued with writer `unknown` and source `observed` and captured
by section 5, staged-change rule included. The observer reads only tracked
paths, writes only under `.git/lens/`, and is not run by any read.

Commits that people or agents make directly in the folder are part of
history: Lens shows them with their writer as claimed (section 11), counts
them as the tip for its next capture, and never amends, reverts or
overwrites them. A C29 restore is an outside change like any other.

## 7. What agents may do

- **Write pages through Lens's command.** The Nerve Center command, shipped
  later with the agent skill, writes the page and then runs this capture
  with writer `claimed` and the agent's name as the claim, so the commit's
  author reads `<name> (claimed) <claimed@lens.invalid>`. The name is a
  claim, never an identity (section 11).
- **Read with ordinary git**: `git log`, `git diff`, `git show`, `git
  blame` in the folder.
- **Commit directly** if they choose: such commits are part of history,
  shown with their author as claimed. Lens does not stop them, and they are
  not Lens's captures.

## 8. Reads

`history`, `diff`, `repository_state` and `inventory` are read-only. They
run only `rev-parse`, `symbolic-ref -q HEAD`, `log` (one path, on the
history branch), `merge-base --is-ancestor`, `cat-file -e`, `ls-files -s
-- <paths>`, `diff-files --name-only -- <paths>`, `diff-index --cached
--name-only <tip> --`, and `diff --no-ext-diff --no-textconv --no-color
--unified=3 <first parent or empty tree> <commit> -- <path>` (commit to
commit, never the index or working tree), with `GIT_OPTIONAL_LOCKS=0`. They
also read queue entry JSON (never the bytes) and the files under `.git`
that state git's own condition. They write nothing anywhere.

- `history` reads the history branch whatever is checked out. It refuses
  (`HistoryRefused`) a path failing rules 1 to 5, a `limit` outside 1 to
  100, and a `before` that is not a commit on the history branch; with
  `before` it lists older versions; `has_more` and `next_before` page on.
- Not enrolled: `not_enrolled`, nothing created. Git unavailable or the
  repository invalid: `unavailable`, no entries, queued entries listed; a
  version is never claimed.
- `diff` refuses a commit not reachable from the history branch or not
  changing the path, and refuses when not enrolled or unavailable. The first
  version diffs against the empty tree. Output over 2 MiB is cut and
  `truncated`.
- `repository_state` reports a dirty tree, staged paths, a detached `HEAD`,
  another branch, an operation in progress, a held `index.lock`, hooks,
  signing and a missing identity. It fixes none of them.

## 9. Git safety

- Git comes from the given `PATH`, as an absolute path.
- Argv, no shell: `git --git-dir=<home>/.git --work-tree=<home> --no-pager
  --no-optional-locks -c core.hooksPath=/dev/null -c commit.gpgSign=false
  -c core.fsmonitor=false -c protocol.allow=never -c gc.auto=0 -c
  core.autocrlf=false -c core.splitIndex=false -c core.untrackedCache=false
  <subcommand> ...`, `cwd` the home, stdin closed except `hash-object
  --stdin` (at most `MAX_PAGE_BYTES`).
- Environment from scratch: `PATH`, `LC_ALL=C`, `GIT_CONFIG_NOSYSTEM=1`,
  `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`,
  `GIT_OPTIONAL_LOCKS=0`, `GIT_CEILING_DIRECTORIES=<home's parent>`, and
  `GIT_INDEX_FILE` only for a private index under `.git/lens/tmp/`; plus
  `GIT_AUTHOR_*` and `GIT_COMMITTER_*` for `commit-tree`. No other `GIT_*`
  variable of the host passes. The repository's own config still applies,
  so the `-c` overrides above win over it.
- Allowed: set-up and enrollment: `init`, `symbolic-ref HEAD
  refs/heads/<branch>`; capture: `hash-object -w --no-filters --stdin`,
  `read-tree` and `write-tree` (private index only), `update-index --add
  --cacheinfo` and `update-index --force-remove` (a private index, or the
  copy of section 5 step 6, for one tracked path), `commit-tree
  --no-gpg-sign`, `update-ref -m <message> refs/heads/<history branch>
  <new> <old>` (always with the old value); reads as in section 8.
  Anything else raises `ForbiddenGitCommand` before a process starts: a
  caller-given `--git-dir`, `--work-tree` or `-C`; `update-index` naming a
  path outside the tracking set; `update-ref -d` or another ref; and never
  `add`, `commit`, `status`, `checkout`, `switch`, `restore`, `reset`,
  `stash`, `rm`, `mv`, `clean`, `merge`, `rebase`, `cherry-pick`, `revert`,
  `am`, `apply`, `branch`, `tag`, `notes`, `gc`, `prune`, `repack`,
  `config`, `remote`, `fetch`, `pull`, `push`, `clone`, `worktree`.
- **Hooks**: Lens's own captures run with hooks disabled
  (`core.hooksPath=/dev/null`): a failing or slow hook never blocks or
  delays a capture, and no hook runs because Lens committed. Hooks people
  install still run for their own commits.
- **Signing**: Lens's commits are unsigned (`--no-gpg-sign`) even when
  signing is configured; the state report says signing is configured.
- **Identity**: Lens passes author and committer explicitly and never reads
  `user.name` or `user.email`; a repository with no identity works.
- Bounds: 4 s per call, 8 s per operation, 2 MiB of output; at most 256
  queued entries or 64 MiB per project (beyond: `failed`, "history queue is
  full"). One in-process lock per project for set-up, enrollment, capture
  and the observer; reads take none; across processes, the ref
  compare-and-swap and git's index lock decide.
- Lens never waits indefinitely on, and never removes, a lock it did not
  create; a lock Lens left behind after a crash is reported as busy like
  any other and is removed by a person, as with any git crash.

## 10. States Lens tolerates and reports

| Situation | Page | Capture | Lens does not |
|---|---|---|---|
| dirty tree (other pages modified or untracked) | saved | recorded for this page only | include, stage or revert them |
| another page staged | saved | recorded; that entry copied unchanged | include or unstage it |
| this page staged (or added, or conflicted) | saved | `pending`, staged-change reason | commit, or touch the index or `HEAD` |
| commit made outside Lens since the page was opened | saved | recorded on top of it | rewrite or overwrite it |
| another branch checked out, or `HEAD` detached | saved | `pending`, with the branch or "detached" | switch, check out or move `HEAD` |
| merge, rebase, cherry-pick, revert or bisect in progress | saved | `pending`, naming the operation | continue, abort or touch its state |
| `index.lock` or the branch ref lock held | saved | `pending`, busy | wait indefinitely or remove the lock |
| hooks installed, failing or slow | saved | recorded with hooks disabled | run them |
| signing configured | saved | recorded unsigned | sign or fail |
| no identity configured | saved | recorded with Lens's explicit identity | read or set `user.*` |
| git not installed | saved | `pending`, "git is not available" | claim a version |
| commit or ref update fails | saved | `failed`, git's first error line; queued | lose the page |
| folder inside a parent repository | saved | not enrolled; enrollment refused | run git there or change it |

## 11. Writer labels are claims

- `local_user`: the host performed the save from a local human action
  (Files' project-document admission, or a later Lens editor). Author
  `Local user <local-user@lens.invalid>`. A host fact about the action, not
  an authenticated person.
- `unknown`: observed versions and the baseline; author `Unknown writer
  <unknown@lens.invalid>`.
- `claimed`: an agent's save through the command, author `<name> (claimed)
  <claimed@lens.invalid>`; and any commit Lens did not make, shown as
  `<its git author name> (claimed)` (`unknown` when the name is empty).

Git author names and emails, a command-line name, file names, header fields
and commit trailers are text: claims, never an authenticated person, a C35
runtime-link identity, a comment recipient or a permission. History records
who wrote a version, never who wrote a line, and never calls the last
writer the author.

## 12. Neighbours

- **C29** ([file-version-recovery.md](./file-version-recovery.md)):
  unchanged. A restore stays a session action that yields a working-tree
  change; C29 makes no commit or ref, and C45 makes none as part of it. If
  the file is a tracked page, the observer may later record it as a separate
  version labelled "Changed outside the editor".
- **C30** ([user-action-facts.md](./user-action-facts.md)): unchanged; no
  new fact field in Story 1. Section 5 says how capture follows a save.
- **C39** ([comment-threads.md](./comment-threads.md)) and **C40**
  ([comment-threads-ui.md](./comment-threads-ui.md)): unchanged. C39 stays
  the single store of file threads and anchors shared with Files; C40 owns
  audience, admission, removal and receipts. History never subscribes, adds
  a recipient or sends. A verified, currently linked writer offered as a
  named suggestion is a later C40 proposal, never from git.
- **C35** ([project-runtime-link-port.md](./project-runtime-link-port.md)):
  unchanged and not widened.
- The two contracts numbered C44:
  [project-workspace-links.md](./project-workspace-links.md) (the home
  stays a host bookkeeping folder, never a workspace; C45 links nothing;
  its runner keeps that contract's read-safety rules and adds section 9's
  write rules for the home's own `.git` only) and
  [interactive-chat-elements.md](./interactive-chat-elements.md)
  (unrelated).
- **C43** ([action-board-decisions.md](./action-board-decisions.md)):
  untouched by Story 1.

## 13. The page in Lens (Story 1 UI)

- The history view is a mode of the existing project-document tab; its
  params (`projectId`, `kind`, `slug`) and identity do not change, so old
  document links and tabs keep working. No new surface, rail band or tab
  kind.
- The byline: recorded, "updated <time of the latest version>" (opens
  history); pending, "saved <time> · history pending" with the reason on
  hover and in the history view; failed, "saved <time> · history not
  recorded"; unavailable, "saved <time> · history unavailable"; not
  enrolled, "saved <time>" with no history link. Pending or failed never
  reads as recorded.
- The history view: Back to page; queued entries (pending or failed, with
  the reason) above the versions; versions newest first with time, writer
  label and summary; the selected version as a unified diff of this page.
  No per-line attribution and no "author" wording.
- At 630 to 740 px nothing is clipped and the page does not scroll
  sideways; a long diff line scrolls inside the diff box.
- Model (to be written): `src/ui/extensions/project-wiki/nerveHistoryModel.ts`
  with `historyByline(state)`, `historyEntryLabel(entry)`, `diffLines(diff)`.

## 14. Invariants

- **I1** Only the tracking set is ever recorded by Lens.
- **I2** Opening, listing, reading, inventory, state and history reads
  write nothing.
- **I3** Reads never capture, drain the queue, remove a lock or touch the
  index.
- **I4** New-project set-up creates a plain repository with the ignore
  block and no commit, only inside the creation action.
- **I5** Existing projects enroll only by a confirmed action matching a
  fresh inventory; the baseline is labelled `unknown`; `git status` is
  quiet afterwards and excluded files are untouched.
- **I6** Set-up and enrollment inside a parent repository are refused, and
  that repository is left byte-identical.
- **I7** A staged change to another page stays staged and out of Lens's
  commit; its index entry is unchanged.
- **I8** A staged change to the same page defers the capture: page saved,
  no commit, index and `HEAD` untouched, reason shown.
- **I9** A commit made outside Lens is kept as the parent of the next
  capture, never rewritten.
- **I10** With another branch or a detached `HEAD`, capture waits; Lens
  switches nothing.
- **I11** During a merge, rebase, cherry-pick, revert or bisect, capture
  waits and touches nothing.
- **I12** A held `index.lock` or ref lock leaves the capture pending and
  the lock untouched.
- **I13** Lens's captures run without hooks, unsigned, with an explicit
  identity.
- **I14** A save whose commit fails stays saved; history says `failed`; a
  retry records it exactly once.
- **I15** Without git the page is kept, the capture is pending, and reads
  claim no version.
- **I16** Concurrent captures serialise; a moved tip is built on, never
  overwritten.
- **I17** The observer records one version per settled content, writer
  `unknown`.
- **I18** A save's capture records the published bytes, not later disk
  content.
- **I19** Only listed git subcommands run, in a scrubbed environment.
- **I20** Reads are scoped to one path and to the history branch, and are
  bounded.
- **I21** Writer labels are claims, never identities.
- **I22** File version recovery and document history do not call each
  other.
- **I23** Document history never routes, subscribes or sends comments.
- **I24** Capture returns an outcome; it never raises for a history
  failure.
- **I25** The state report describes a dirty tree and git's condition
  without changing anything.
- **I26** The UI keeps the three states apart and never says "author".

## 15. Required fixtures and tests (before any implementation)

Fixtures: `src-tauri/src-python/lens/domains/projects/tests/nerve_history_fixtures.py`
and `src/testing/fixtures/nerveCenter/tracking-set-cases.json`. Tests:
`src-tauri/src-python/lens/domains/projects/tests/test_nerve_history_story1.py`
and `src/ui/extensions/project-wiki/nerveHistoryModel.test.ts`.

Each Python rule test is marked expected-fail only because its door does
not exist yet (`pytest.mark.xfail(strict=True, raises=ModuleNotFoundError)`,
and the test's import helper refuses any other missing module): any other
failure is a real failure, and a test that starts passing fails the run
until its mark is removed. The vitest tests use `it.fails`, which accepts
any failure, so they only load the absent model and assert; when the model
lands, `.fails` comes off and they must pass as written. Fixture self-tests
and the C29 guard run green now.

| Fixture | Self-test (green now) | Rule test |
|---|---|---|
| a parent repository with staged work | `test_fixture_parent_repository_has_staged_work` | `test_setup_and_enrollment_refuse_inside_a_parent_repository_and_leave_it_untouched` (I6) |
| a staged change to another page | `test_fixture_staged_change_is_staged` | `test_capture_leaves_a_staged_change_to_another_page_staged_and_out_of_the_commit` (I7) |
| a staged change to the same page | `test_fixture_staged_change_is_staged` | `test_staged_change_to_the_same_page_defers_capture_and_touches_nothing` (I8) |
| a commit made outside Lens between open and save | `test_fixture_outside_commit_is_on_the_branch` | `test_commit_made_outside_lens_between_open_and_save_is_kept_as_parent` (I9) |
| branch switched or `HEAD` detached | `test_fixture_branch_switch_and_detach` | `test_capture_waits_while_another_branch_or_a_detached_head_is_checked_out` (I10) |
| merge or rebase in progress | `test_fixture_merge_and_rebase_in_progress` | `test_capture_waits_during_a_merge_or_rebase_and_touches_nothing` (I11) |
| `index.lock` or ref lock held | `test_fixture_locks_block_git` | `test_held_index_or_ref_lock_leaves_capture_pending_and_the_lock_untouched` (I12), `test_reads_never_drain_pending_or_touch_locks` (I3) |
| hooks present (failing), signing configured, no identity | `test_fixture_hooks_signing_and_missing_identity_are_live` | `test_captures_run_without_hooks_unsigned_and_with_an_explicit_identity` (I13) |
| save success, commit failure | `test_fixture_runner_wrappers_fail_and_move_the_tip` | `test_commit_failure_keeps_the_saved_page_and_reports_capture_failed`, `test_retry_after_failure_records_the_save_exactly_once` (I14), `test_capture_never_raises_for_history_failures` (I24) |
| missing git | `test_fixture_missing_git_hides_git` | `test_missing_git_keeps_the_page_and_the_capture_pending`, `test_history_read_without_git_claims_nothing` (I15) |
| concurrent edits | `test_fixture_runner_wrappers_fail_and_move_the_tip` | `test_concurrent_captures_in_one_project_serialise_and_lose_nothing`, `test_moved_tip_is_built_on_not_overwritten` (I16) |
| outside edits | `test_fixture_outside_write_sets_its_time` | `test_observer_records_one_settled_version_with_unknown_writer` (I17), `test_save_capture_records_published_bytes_not_later_disk_bytes` (I18) |
| a dirty tree | `test_fixture_staged_change_is_staged` | `test_repository_state_reports_a_dirty_tree_without_fixing_it` (I25) |

The other rules: `test_fixture_tracking_cases_are_well_formed`,
`test_tracking_set_tracks_only_pages_and_templates` (I1),
`test_reads_on_unenrolled_home_create_and_change_nothing` (I2),
`test_new_project_setup_creates_a_plain_repository_without_a_commit` (I4),
`test_enrollment_requires_the_current_inventory_and_records_a_labelled_baseline`,
`test_status_is_quiet_after_enrollment_and_excluded_files_stay_untouched`,
`test_enrollment_adopts_a_repository_at_the_home_without_rewriting_it` (I5),
`test_git_runner_refuses_unlisted_commands_and_scrubs_the_environment` (I19),
`test_history_reads_are_path_and_branch_scoped_and_bounded` (I20),
`test_writer_labels_are_claims_not_identities` (I21),
`test_file_version_recovery_modules_do_not_reference_document_history` and
`test_document_history_does_not_reach_file_version_recovery` (I22),
`test_document_history_never_reaches_comment_routing` (I23), and in vitest
"C45 Story 1 history model" (I26).

Not expressible as a unit test, kept as review or acceptance checks: that
`local_user` is a human at this machine; a writer pausing longer than
`SETTLE_MS` mid-edit leaves an in-between version; an outside write lost in
the C30 rename window cannot be detected; two real Lens processes and real
concurrent `git add` (simulated by a moved tip and held locks); a stale
`index.lock` left by a crashed Lens needs a person; what a person's own
hooks do on their own commits; narrow-pane layout (checked in the app at 630
and 736 px on a disposable project, never Earl's real folder).

## 16. Silent-violation mode this kills

A history that records more than documents, runs git in the wrong
repository, repairs or creates things when someone only looks, commits a
person's staged work or turns it into a reversion, switches or rewrites
their branch, reports "saved" as "recorded", or turns a git author into a
person who then receives messages.

## 17. Later stories (out of scope here)

Sections and the home, typed blocks, templates as a feature, comment
suggestions, decision blocks (C43 stays the single decision authority), the
agents' command itself, and the inventory of existing records each need
their own proposal and review, under the plan's "Reviewer boundaries (Bob,
2026-11-24)".
