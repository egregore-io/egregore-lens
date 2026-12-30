# Nerve Center: local document history (Story 1)

Status: 🟦 RATIFIED by Reviewer on 2026-11-24 at 737477d4 as the contract and
fixture baseline, not a working feature. (Earlier holds: 562f0085,
2fc128fe, e051ac72, 234b95f0.) No implementation exists at ratification;
later slices implement it one reviewed pin at a time, starting with the
read-only pre-enrollment inventory (passed by Reviewer at 07df00f9). Second pin:
set-up and enrollment with the restricted runner (section 4, "How it is
built"), passed by Reviewer at d14372fc. Third pin in build: the writer
(`save_base`, `capture_save`, `capture_pending`; section 5.5a).
Owner: Projects (manager). Reviewer: Reviewer. Date: 2026-11-24.
Registry: [00-index.md](./00-index.md) (row C45, reserved by this proposal).
Plan: `/home/user/.local/state/lens-projects-dev/projects/00000000000000000000000000000002/plans/nerve-center-build-plan.md`
(Story 1, and the section "Reviewer boundaries (Reviewer, 2026-11-24)").

This contract covers Story 1 only: git as the local history of one
project's documents, and that history shown as a diff behind "updated" on a
page.

## What Story 1 does NOT do

- **No adoption of an existing repository.** Story 1 enrolls only a folder
  that has no `.git` (Lens creates the repository). A folder that already is
  a git repository Lens did not create is refused unchanged; adopting one is
  a later story.
- **No automatic repair.** Lens never removes a lock it did not create in
  the same run, never removes or publishes another process's `index.lock`
  (bytes prove contents, not ownership or abandonment), never finishes
  another process's interrupted operation, and never cleans up a leftover
  from an interrupted enrollment. Interrupted work is reported `partial` or
  `unknown` and finished only by an explicit, conditional local human action.
- **No guessing of order.** When Lens cannot prove that a save was made on
  the version now at the tip, it publishes nothing and says so.
- **No repair on reads.** Reads never capture, retry, recover, remove or
  publish anything.
- **No atomic `HEAD` guarantee.** Lens checks `HEAD` under git's index lock,
  which stops git commands that take that lock; plumbing that rewrites
  `HEAD` without it can still race, and Lens reports that as `unknown`
  rather than promising more than git gives.
- Not in Story 1 at all: sections, the home, typed blocks, templates as a
  feature, decision blocks, the agents' command, migration.

## 0. Decision: what owns this seam

Projects owns a new, separate seam: the local document history of a
project's own Lens folder. It is not the agent workspace, not file version
recovery ([file-version-recovery.md](./file-version-recovery.md), C29), and
not a backup of the data home. It changes no existing contract.

The repository is an ordinary git repository: a plain `.git` at the root of
the project's folder, which Operator, people and agents open in a terminal with
`git log` and `git diff`. Operator chose this on 2026-11-24 over a hidden
repository kept to one side: "no, it should be A". People and agents may
stage, commit, switch branches, merge, rebase, hold locks and install hooks
there; Lens works around all of it and never fixes, undoes or overwrites it.

Terms:

- **Home**: `<LENS_DATA_HOME>/projects/<project_id>/`, a host bookkeeping
  folder, never a workspace
  ([project-workspace-links.md](./project-workspace-links.md), "Workspace
  resources").
- **Repository**: `<home>/.git`, a directory, not bare, top level the home,
  created by Lens. Its **identity** is (repository id, real path of `.git`,
  device and inode of `.git`); the repository id is a random id Lens writes
  into `lens/format` next to the marker `lens.nerve_history.v1` BEFORE the
  repository is published (section 4). A `.git` without that marker is not
  Lens's.
- **History branch**: `main`, recorded in `.git/lens/branch`.
- **Eligible checkout**: `HEAD` is the symbolic ref `refs/heads/main`, and
  no merge, rebase, cherry-pick, revert, bisect or sequencer state exists.
  **Checkout identity**: (repository identity, `HEAD`'s target, the
  branch's commit, operation state).
- **Index entry** of a path: every index row for it as (stage, mode, blob);
  equal only when all rows match. **Tree entry**: (mode, blob) at a commit,
  or none.
- **Page**: a file in the tracking set (section 2). **Version**: one commit
  on the history branch changing exactly one page.
- **Lens's records**, all under `.git/lens/`: marker and branch; the queue
  (`queue/`); operation evidence (`ops/`); the ledger (`ledger.jsonl`, one
  line per commit Lens made); held saves (`held/`); temporary files
  (`tmp/`).
- **Publication exclusion**: an advisory `flock` on the `.git/lens` folder
  (for capture, finish and the observer) and on the home folder (for set-up
  and enrollment), taken without waiting. The kernel releases it when its
  process dies, so a paused process that is alive still holds it and no
  other Lens process can publish or finish in that project meanwhile. The
  agents' command takes the same lock.

## 1. The records

Python, host only (`lens/domains/projects/nerve_history.py`; the
inventory, set-up, enrollment, the runner and the writer are built;
`finish_partial`, the observer and the history reads are not yet). The tests in section 15 call exactly these names.

```python
GIT_DIR = ".git"
DEFAULT_BRANCH = "main"
TRACKED_FOLDERS = ("plans", "docs", "reports", "templates")
MAX_PAGE_BYTES = 2 * 1024 * 1024
SETTLE_MS = 2000
IGNORED_BY_GIT = "ignored_by_git"
EXCLUDE_BEGIN = "# lens-nerve-center:begin"
EXCLUDE_END = "# lens-nerve-center:end"

class Classification:          # classify(home, rel_path)
    tracked: bool
    reason: str | None         # one of EXCLUSION_REASONS when not tracked

class Writer:                  # Writer(kind, claim=None)
    kind: Literal["local_user", "unknown", "claimed"]
    claim: str | None          # claimed only: 1-64 characters, one line

class SaveBase:                # save_base(home, rel_path): read-only, taken BEFORE the save publishes
    repository: str | None     # repository identity (the id in .git/lens/format, the device and inode of
                               # .git and its real path), or None when not enrolled
    checkout: str | None       # checkout identity
    eligible: bool
    tip: str | None            # the history branch's commit (None when unborn)
    entry: tuple[str, str] | None   # the page's tree entry at tip
    queued: list[tuple[str, int, str]]   # this page's queued saves then: (action id, queue seq, SHA-256 or "deletion")
    source: Literal["git", "ledger", "none"]   # ledger: git was unavailable
    reason: str | None         # why the checkout was not eligible (held reasons), or why there is no base

CaptureState = Literal[
    "recorded",       # HISTORICAL fact: a commit reachable from main, made by this capture (ledger), holds exactly
                      # these bytes (or this deletion) for the page; git's index is reported separately
    "pending",        # queued; waiting on a stated condition; capture_pending retries it
    "failed",         # a known failure (git said no); queued; capture_pending retries it
    "partial",        # recorded in history, but this capture's own index update did not finish: the index
                      # still holds the older page as a staged reversal; finished only on request
    "unknown",        # whether the commit was published is not proved; evidence kept; never retried automatically
    "held",           # saved while the checkout was not eligible; kept; never published by Lens
    "not_queued",     # nothing queued (queue unwritable, or an action id reused for a different save): nothing to retry
    "not_enrolled",
    "not_tracked",
]

class CaptureOutcome:          # also the receipt: a repeated action returns its original receipt
    state: CaptureState
    commit: str | None         # recorded and partial
    reason: str | None         # every state but recorded

class RepositoryState:         # a report; nothing is fixed
    repository: Literal["absent", "lens", "foreign", "invalid", "unknown"]
                               # absent: confirmed no .git; lens: Lens's full identity proved;
                               # foreign: a .git without .git/lens; invalid: Lens markers incomplete
                               # or reached through a link; unknown: not inspected, or the
                               # observations conflict. unknown is not absence and grants no
                               # enrollment authority.
    history_branch: str | None
    head_branch: str | None
    detached: bool
    head_commit: str | None
    history_tip: str | None
    operation: str | None
    index_locked: bool
    publisher_active: bool     # another Lens process holds the publication exclusion
    staged_paths: list[str]    # index against HEAD, the actual checkout
    differs_from_history: list[str]   # tracked pages whose HEAD entry differs from the history tip's
    modified_pages: list[str]
    unreadable_pages: list[str]       # from the observer's latest samples
    interrupted: list[str]     # action ids, or "enrollment", with evidence or leftovers
    hooks: list[str]
    signing_configured: bool
    identity_configured: bool

class Inventory:
    state: Literal["not_enrolled", "enrolled", "enrollment_interrupted", "refused"]
    reason: str | None         # why enrollment would be refused
    git_available: bool
    enclosing_repository: str | None
    linked_paths: list[str]
    repository: RepositoryState
    tracked: list[tuple[str, int, str]]       # (path, size, sha256)
    excluded: list[tuple[str, str]]           # (path, reason); .gitignore files with their sha256 in the digest
    truncated: bool
    digest: str

class SetUpResult:
    status: Literal["set_up", "refused"]
    reason: str | None

class EnrollResult:
    status: Literal["enrolled", "refused"]
    reason: str | None
    baseline_commit: str | None
    deferred: list[str]        # pages left out: ignored by git

class HistoryEntry:
    commit: str
    parent: str | None
    recorded_at: int           # committer time (a claim unless in the ledger)
    claimed_at: int            # author time (always a claim)
    saved_at: int | None       # from Lens's ledger only
    source: Literal["save", "observed", "baseline", "outside_commit"]
    writer_kind: Literal["local_user", "unknown", "claimed"]
    writer_label: str
    summary: str
    recorded_by_lens: bool     # the commit is in Lens's ledger; commit text proves nothing

class PendingEntry:
    action_id: str
    seq: int
    path: str
    saved_at: int
    source: Literal["save", "observed"]
    state: Literal["pending", "failed", "partial", "unknown", "held"]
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

class EnrollmentReceipt:       # kind "enrollment": exactly one per enrollment, also with zero pages
    enrollment_id: str         # 32 hex; never a save's action id
    repository: str
    ref: str
    commit: str                # the baseline commit
    parent: None
    tree: str
    source: Literal["baseline"]
    writer: Literal["unknown"]
    recorded_at: int           # when Lens recorded the baseline; a baseline has no save time
    pages: int                 # how many pages the commit holds
    deferred: list[str]        # pages left out: ignored by git

class BaselinePage:            # kind "baseline_page": one per committed page, a supplement to the receipt
    enrollment_id: str
    repository: str
    commit: str
    path: str
    mode: str
    blob: str
    sha256: str

class LedgerEntry:             # kind "save": one line of .git/lens/ledger.jsonl, read back by ledger(home)
    repository: str
    ref: str
    commit: str
    parent: str | None
    path: str
    action_id: str
    seq: int                   # the queue sequence allocated to this save, kept after the queue entry is gone
    sha256: str                # of the bytes, or "deletion"
    mode: str | None           # None for a deletion
    blob: str | None           # the page's object, None for a deletion
    writer: str                # the Writer kind
    claim: str | None          # the claimed writer's label
    saved_at: int
```

Functions: `classify(home, rel_path)`, `GitRunner(home, *, path_env=None)`,
`repository_state(home, *, runner)`, `inventory(home, *, runner)`,
`set_up_new(home, *, runner)`, `enroll(home, *, digest, confirmed, runner)`,
`save_base(home, rel_path, *, runner)`,
`capture_save(home, rel_path, content, *, action_id, saved_at_ms, writer, base, runner)`
(`content=None` saves a deletion), `capture_pending(home, *, runner)`,
`finish_partial(home, action_id, *, confirmed, runner)`,
`observe(home, *, now_ms, runner, read_page=None)`,
`history(home, rel_path, *, runner, limit=50, before=None)`,
`diff(home, rel_path, commit, *, runner)`, `ledger(home)` (read-only; the
ledger's lines in order). Errors: `ForbiddenGitCommand`,
`GitFailed` (also `GitFailed("<message>")`), `HistoryRefused`. Only `Exception` subclasses become outcomes;
a process that dies (simulated by a `BaseException`) leaves its evidence.

`GitRunner`: `available`, `argv(subcommand, *args, index_file=None,
git_dir=None)`, `env(index_file=None, *, author=None, author_time_ms=None,
committer=False)`, `run(subcommand, *args, input=None, index_file=None,
git_dir=None, author=None, author_time_ms=None) -> bytes` (`author` is a
`(name, email)` pair, given to `commit-tree` and nothing else). `git_dir` may name only
`<home>/.git` (the default) or a Lens temporary sibling
`<home>/.git.lens-tmp-*`. Set-up, enrollment, capture and finish make every
git call through the runner they are given.

Wire verbs (domain `projects`, strict, `extra="forbid"`):
`projects.nerve_history_inventory {project_id}`,
`projects.nerve_history_enroll {project_id, digest, confirmed}`,
`projects.nerve_history_state {project_id}`,
`projects.nerve_history_list {project_id, path, limit?, before?}`,
`projects.nerve_history_diff {project_id, path, commit}`,
`projects.nerve_history_capture_pending {project_id}`,
`projects.nerve_history_finish_partial {project_id, action_id, confirmed}`.

## 2. The tracking set

Positive. A path relative to the home is tracked only when all of these
hold, in order:

1. Exactly two segments, `<folder>/<name>`, `<folder>` one of `plans`,
   `docs`, `reports`, `templates`.
2. `<name>` does not start with `.`.
3. `<name>` ends in `.md`.
4. `<name>` matches `^[a-z0-9][a-z0-9-]*\.md$`, at most 128 characters.
5. It is not `plans/index.md`.
6. `lstat`: neither the home, its parent `projects/`, the `<folder>` nor the
   file is a symbolic link; the file is regular, has one hard link, at most
   `MAX_PAGE_BYTES`.
7. Its bytes are UTF-8 with no NUL.

Excluded otherwise, with the first failing reason: `outside_tracked_folders`,
`nested`, `hidden`, `not_markdown`, `name_rule`, `generated`, `link`,
`not_regular`, `hard_linked`, `too_large`, `not_text` (`EXCLUSION_REASONS`,
in that order). Also excluded, as `ignored_by_git`: a page matched by a
person's own ignore rules (a `.gitignore` in the home, or a line of
`.git/info/exclude` outside Lens's block), checked with `git check-ignore
--no-index`, so a page that is already tracked and later ignored is not
recorded either. In a folder that is not yet a repository, the inventory
lists each `.gitignore` (hidden, its SHA-256 in the digest) and enrollment
applies them inside the temporary sibling; ignored pages are left out and
listed in `deferred`. Lens never force-adds a page.

Never recorded: `inbox/`, `artifacts/`, `logs/`, `notes/`, `scripts/`,
`ui/`, `sessions/`, `decisions/`, other folders, top-level files,
`plans/.index.json`, `plans/.comments/`, `.lens-save-*` files, links,
anything outside the home.

History Lens reads is bounded the same way: an entry is shown as a page
version only when its path passes rules 1 to 5, its mode is `100644` or
`100755`, its object is a blob of at most `MAX_PAGE_BYTES`.

## 3. The repository and its ignore list

- Lens commits only to `main`, only from an eligible checkout. It never
  creates, deletes, renames, switches or resets a branch, never moves
  `HEAD`, and never rewrites a commit.
- At set-up and enrollment only, Lens writes this block into
  `.git/info/exclude` (not a `.gitignore`), so `git status` stays quiet
  about everything outside the tracking set that the block can express
  (see the note after it):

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

  Lens never deletes, moves or adds an excluded file. The block cannot
  express rules 4, 6 and 7: a `.md` in a tracked folder that fails them
  (for example `docs/Upper.md`, or a link) shows in `git status` as
  untracked. Lens never records it.

## 4. Setting up and enrolling (a folder with no `.git` only)

Nothing is created, written, committed, queued, removed or moved as a side
effect of opening a project, listing pages or any read.

Set-up (`set_up_new`, only as a named step of the explicit project-creation
action) and enrollment (`enroll`, a confirmed local human action, C30 facts)
both:

1. take the home folder's publication exclusion without waiting; if another
   Lens process holds it: refused, "another Lens process is setting up this
   project";
2. refuse, writing nothing, when: git is unavailable; any folder above the
   home has a `.git` entry (found by the filesystem; no git command runs
   there): "the project folder is inside another git repository: <path>";
   the home or a tracked folder is reached through a link; `<home>/.git`
   exists and is Lens's ("already enrolled"); `<home>/.git` exists and is
   not Lens's: "this folder is already a git repository; Lens does not adopt
   existing repositories yet", leaving it untouched; or a leftover
   `<home>/.git.lens-tmp-*` exists: "an interrupted set-up left <path>;
   remove it to try again" (Lens never removes it);
3. build everything inside a new temporary sibling `<home>/.git.lens-tmp-<random>`:
   `init`, `symbolic-ref HEAD refs/heads/main`, `lens/format` with the new
   repository id, `lens/branch`, the ignore block; for enrollment, one
   baseline commit of exactly the inventoried pages (their bytes must still
   match the inventory) and an index holding exactly those pages;
4. publish with one atomic no-replace rename of the sibling to `<home>/.git`
   (`renameat2` with `RENAME_NOREPLACE`). If anything has appeared at
   `<home>/.git` since step 2, even an empty folder, the rename fails:
   refused, "something appeared at .git during set-up; nothing was
   published"; what appeared is left untouched, and Lens removes the
   temporary sibling it created in this run. On a host or filesystem
   without a no-replace rename, set-up and enrollment are refused before
   anything is built: "this system cannot publish the repository without
   risking replacing something".

Set-up makes no commit and no index; the branch is unborn until the first
capture. Enrollment additionally requires a fresh inventory whose digest
equals the approved one: "the folder changed since the inventory; review it
again". The digest binds the tracked pages with SHA-256, the excluded
entries and reasons, the `.gitignore` files with SHA-256, and the absence of
`.git` and of any leftover sibling. The baseline's writer is `unknown`,
source `baseline`.

**How it is built (second implementation pin, revised after Reviewer's hold at aa05b964).**

- The approval is for one folder. The digest (schema
  `lens.nerve_history.inventory.v4`) also binds the home's absolute path,
  device, inode, birth time (`statx`) and inode generation (`FS_IOC_GETVERSION`,
  where the file system exposes one), each tracked folder's device, inode,
  birth time and inode generation, and each page's mode, so an identical copy
  elsewhere, a replacement at the same path (also one deleted and rebuilt
  within a single coarse birth-time tick, which ext4 gives the same inode) or
  a changed executable bit voids it.
  `confirmed` must be exactly `True`. A refused, `unknown`, contradictory,
  truncated or failed inspection authorises nothing.
- Birth time unsupported is not a failure, and a failure is not
  "unsupported". A `statx` error other than "no such call" or "not
  supported" is an inspection failure: the inventory refuses. Where the
  file system keeps no birth time for the home or a tracked folder, the
  inventory refuses with that reason ("this file system keeps no birth
  time for <folder>, ... Lens declines to enroll it"), and enrollment is
  declined before anything is built: there is no proof that the folder
  is the one reviewed. Set-up binds no approval and may proceed.
- The home's exclusion is a non-blocking `flock` on the home folder's own
  descriptor (it writes nothing). The runner given must be for this home.
- The no-replace call is probed before anything is built (`ENOSYS`:
  refused, nothing built). A file system that rejects the flag at
  publication (`EINVAL`) is refused the same way, after Lens removes its
  own sibling.
- The sibling is opened by name right after it is made, checked once
  against the name, and that descriptor is held until the run ends. The
  descriptor identifies the folder it acquired, not who created it: if the
  name was replaced between mkdir and the open, it pins the replacement,
  and nothing later proves otherwise. From acquisition on, the folder's
  inode cannot be reused while the descriptor is open, so device and inode
  read through it identify that folder through publication and clean-up;
  Lens's own writes go through it, and what git writes by path is read
  back through it and through git. If it cannot be opened, the result
  names the folder, says it is left for a person, and stops; it never says
  nothing was written.
- Inside the sibling: `init -q --template=` (no hooks, samples or
  template excludes); `core.worktree`, which git writes for a git dir
  outside `<home>/.git`, is dropped so the published repository is an
  ordinary one; `symbolic-ref HEAD refs/heads/main`; `lens/format`,
  `lens/branch` and `info/exclude` holding exactly the block of section 3.
  Enrollment then asks `check-ignore --no-index` which pages the person's
  own rules ignore (deferred), reads every other page again, refuses unless
  its bytes, size and mode are the approved ones, hashes those bytes with
  `hash-object -w --no-filters --stdin` and checks the object id against
  the bytes, builds the index from object ids in `lens/`, refreshes its
  stat data in that private index only (entries and bytes never change),
  writes the tree, one root commit (author `Unknown writer
  <unknown@lens.invalid>`, committer `Lens <lens@lens.invalid>`, a bounded
  message: "Baseline at enrollment", `Lens-Source: baseline`,
  `Lens-Writer: unknown`, `Lens-Pages: <count>`), moves `main` to it from
  absent, moves the index into place, and writes the enrollment receipt
  (section 11). Path lists go to git in bounded chunks (at most 256 paths
  per call), so any accepted inventory fits the argument limits.
- Just before the rename: no `.git` (else "something appeared at .git
  during set-up; nothing was published"); a fresh inventory, leaving out
  only this run's own sibling, with the same digest (set-up: still
  enrollable); the home path still naming the locked folder; and proof of
  the promised result, read through the held descriptor and through git
  in the sibling. Set-up: HEAD names `main`, `main` is unborn, no index,
  no receipt. Enrollment: HEAD names `main`, `main` is the baseline
  commit, whose tree, parents (none) and identities are the promised ones;
  the tree and the stage-0 index hold exactly the approved entries; every
  distinct approved blob, read back by git as a blob (`cat-file blob`),
  hashes to its object id and to the approved SHA-256 (a blob two pages
  share is read once); the receipt is a regular file holding exactly what
  was written. For set-up, nothing may exist at the receipt's path: only
  a confirmed absence counts, and a folder, link or fifo there is
  incomplete.
  Anything less is incomplete and never published. An edit after this
  last look and before the rename is not prevented: the baseline still
  holds the approved bytes, and git reports the page as modified.
- After the rename, `.git` must be the held folder; if it is not, the
  result says so and Lens leaves what was published as it is.
- A failure that is an `Exception` removes only this run's own sibling,
  and only while its name still names the held folder: the contents are
  removed through the held descriptor; the folder itself is removed by
  name after one more check, and that last `rmdir` is not conditional on
  identity at the instant it runs, so an unrelated rename that puts
  another empty folder under the name between the check and the `rmdir`
  loses that empty folder. This is accepted only under the cooperative
  model of I3 (Lens never acts on a replacement it detects); it is not
  atomic identity-conditional clean-up. A process that dies leaves the
  sibling.

**Failure model.** Before step 4 nothing is published: a process that dies
leaves only the sibling, which is no one's repository. The inventory then
reports `enrollment_interrupted` and refuses with the reason above until a
person removes the sibling. After step 4 the repository exists whole. Lens
does not `fsync` before the rename: these are process-death guarantees,
not claims about power loss.

## 5. Capture: the save comes first

A page save and its history are separate facts. A missing git, a busy
repository, a staged change, an unproved order or a failed commit never
loses or changes the page and never claims history.

### 5.1 Order is bound when the page is saved

The host's save path (the Files project-document admission, and later the
agents' command) calls `save_base(home, rel_path)` BEFORE it publishes the
file, and passes the result to `capture_save`. `save_base` is read-only. It
records the repository and checkout identity, whether the checkout is
eligible, the history tip, the page's tree entry there, and the action ids
of this page's saves already queued (read from bounded entry headers). A
base proves nothing in any other repository, an identical copy at the same
path included: every attempt re-validates the identity. Without git the tip
and entry come from ONE confirmed receipt of this page (its last save
receipt or baseline line; for a page absent from the baseline, the
enrollment receipt), so plain git shows that entry at that tip and the
traversal never starts past an unaccounted same-page commit
(`source="ledger"`); with no such receipt, `source="none"`. The ledger is
parsed once; a save receipt is confirmed when its repository and ref are
this one's and its sequence is no longer queued.

A save's **order is proved** only when both hold, on every attempt:

1. the base's tip is an ancestor of the current `main` (`merge-base
   --is-ancestor`), or the base saw `main` unborn; a `main` rewound behind
   the base or replaced by other history is not proof, even when the range
   between them looks empty;
2. the range `<base tip>..main` contains no merge commit (`rev-list
   --merges <base tip>..main` prints nothing); a merge anywhere in the
   range declines the proof, since a path log follows only one side of a
   merge (Y, then Z on `main`, then a merge that takes a side branch's Y
   leaves the path log empty); a traversal that fails or times out is not
   an empty range;
3. every commit in `<base tip>..main` that changed the page is a commit
   Lens's ledger records for one of the base's queued saves, matching its
   action id, queue sequence AND payload digest (the ledger keeps the
   sequence after the queue entry is gone).

Then the save was made on the version now at the tip. In every other case
(no base, `source="none"`, a rewind, a replacement, a commit by anyone else
to the page, a save published but queued after this one's base was taken),
order is not proved: Lens publishes nothing and reports `pending`, "order
unproved: the page changed in history after this save was begun". So an
older save never lands on top of a newer one, whatever order the capture
calls arrive in.

An action id names one save only. `capture_save` rejects, writing nothing,
an action id already queued or in the ledger for a different path or
payload: `not_queued`, "this action id already names a different save".

### 5.2 The queue

`capture_save(home, rel_path, content, action_id, saved_at_ms, writer, base)`:

1. Not enrolled: `not_enrolled`. Not tracked, or `ignored_by_git`:
   `not_tracked`. Nothing written. (Both are checked again on every attempt,
   5.3 and 5.4.3.)
2. An action id already in Lens's ledger with the same repository, ref,
   path and bytes, its commit reachable from `main`: return the original
   receipt (`recorded`, that commit). Commit text is never consulted.
3. If the base's checkout was not eligible when the page was saved: `held`,
   kept in `held/` with its reason, never published by Lens. If the held
   bytes stay on disk once `main` is back, the observer may record that disk
   content as an outside change, never as this save.
4. Otherwise write ONE queue file `queue/<seq>.entry` (a JSON header with
   the action, path, SHA-256 or deletion, `saved_at_ms`, writer, source and
   base, then the exact bytes) via `tmp/`, synced, renamed, folder synced;
   `seq` by exclusive creation. A reader sees a whole entry or none; a
   leftover temporary file is never an entry. The action id (step 2 and
   the reuse rule of 5.1), the bound (at most 256 entries in `queue/` and
   `held/` together, and 64 MiB of entry bytes) and the write are decided
   in one step across callers, under the admission lock (a `flock` on
   `queue/`, waited for at most 2 s); the lookup reads the queue, then
   `held/`, then the confirmed receipts. Beyond the bound: `not_queued`,
   "history could not be queued: the queue is full ...". If the write
   fails before the entry is visible: `not_queued`, "history could not be
   queued: <reason>"; the page stands, and there is nothing to retry from
   the queue. Once the entry is linked it is visible and runnable: a
   failing folder sync after that is reported in the outcome's reason
   (queued, durability unconfirmed), never as `not_queued`.
5. Attempt the capture (5.3, 5.4) once now; `capture_pending` attempts the
   queued entries later, oldest first. Neither runs from a read.

### 5.3 Preconditions, checked without the git lock

Checked on EVERY attempt, the first and every retry and rebuild. The page
must still be tracked and not ignored by git: if a person has since added an
ignore rule for it, or it has become a link, the current exclusion wins: the
entry ends `not_tracked` with its reason, is moved to `held/`, and its bytes
are never written into history. Entries in `unknown` or `partial` are never
attempted again. Otherwise the first check that fails leaves the entry
`pending` with its reason and changes nothing in the repository: the
publication exclusion (`flock` on
`.git/lens`, without waiting; "another Lens process is publishing in this
project"); git available; an eligible checkout ("another branch is checked
out: <name>", "HEAD is detached", "a merge is in progress", and so on); no
`index.lock` ("git is busy: index.lock is held"; Lens leaves it alone,
whoever left it); no lock on `refs/heads/main`; the page's tip entry is a
regular page entry or none; order proved (5.1); and the **staged-change
rule**: the page's index entry equals the stage-0 row of its tip entry
(same mode and blob), or both are empty, so a staged change, a mode-only
staged change, an added page or a conflict defers the capture with "this
page has a change staged in git", index and `HEAD` untouched.

### 5.4 Publication: index prepared, ref moved, index published

1. **Build** without touching the real index: `hash-object -w --no-filters
   --stdin`; a private index under `tmp/` filled by `read-tree <tip>` (empty
   when unborn); `update-index --add --cacheinfo <mode>,<blob>,<path>` with
   the tip's mode for the page (an executable bit is kept) or `100644`, or
   `--force-remove`; `write-tree`; `commit-tree --no-gpg-sign` with parent
   `<tip>` (none when unborn).
2. **Lock**: create `.git/index.lock` exclusively and keep its file
   descriptor open. If it exists: `pending`, busy.
3. **Re-check under the lock**: checkout identity unchanged since step 1
   (same `HEAD` target, same branch commit, same operation state, same
   repository identity), so a switch to a branch at the same tip is caught;
   the page still tracked and not ignored; order still proved (ancestry
   included); the page's full index entry still satisfies the staged-change
   rule. On any difference Lens removes its own lock (the one
   it holds open) and returns to 5.3.
4. **Prepare and record evidence**: copy `.git/index` (or an empty index) to
   `ops/<op>.index`, change only the page's row, write the copy's bytes into
   the held lock and sync. Then write `ops/<op>.json` durably: repository
   identity, ref, old tip, new commit, path, action, queue sequence, old
   and new index entry, the bytes' SHA-256 or deletion, the base, phase
   `prepared`.
5. **Move the ref**: `update-ref -m "lens: capture <path>" refs/heads/main
   <new> <old>`. If git reports that the old value did not match, the ref
   did not move: Lens removes its own lock and evidence, and on rebuild
   (at most three) repeats 5.3 in full, including order and the
   staged-change rule, so a same-page commit that arrived meanwhile stops
   it. If the result is lost (an error that is not that refusal, a timeout),
   Lens reads the branch once. The new commit proves the move happened
   (continue to step 6). Anything else, the old tip included, proves
   nothing (the branch may have moved and been moved back by plumbing): the
   capture is `unknown`, its evidence is kept, it is never retried
   automatically, the index is not touched, and Lens removes only the lock
   it holds open, and only if the path still names that file.
6. **Publish the index**: if the file at `.git/index.lock` is still the one
   Lens holds open (same device and inode), rename it over `.git/index` and
   sync the folder; otherwise Lens touches nothing and the capture is
   `unknown` ("git's lock was replaced during capture"). The check and the
   rename by name hold under git's cooperative lock model only (I3).
7. **Close**: re-read `HEAD`; if it no longer names `refs/heads/main`,
   `unknown`, "HEAD changed during capture; check git status" (plumbing
   that rewrites `HEAD` without the index lock is not excluded). Otherwise
   append the commit to `ledger.jsonl` (repository identity, ref, commit,
   parent, path, action, queue sequence, SHA-256 or deletion, mode, writer,
   `saved_at_ms`) as one whole line, synced, BEFORE removing the queue entry
   and the evidence, and return `recorded`. A short or failed write, or a
   failed sync, is `partial`: the evidence stays. A torn line left by an
   earlier failure is ended before the next line is appended, so it never
   swallows a later receipt; readers take whole lines only. Removing the
   queue entry is what confirms the receipt: a readable line whose queue
   entry remains is neither a receipt on retry nor proof of a
   predecessor.

The index lock stops git commands that take it (staging, committing,
checking out, switching, merging) between steps 2 and 6. It does not stop
plumbing that moves refs; the branch compare-and-swap in step 5 is what
protects `main` itself.

### 5.5 Interrupted captures: reported, finished only on request

If a process dies after step 2, its `index.lock` stays where it is. Lens
never removes or publishes it, even when its bytes equal a prepared index
(under git's cooperative lock model, I3):
a paused publisher that is still alive holds the publication exclusion, and
a dead one cannot prove the lock is abandoned rather than reused. What the
next capture, the state report and the history view show:

| Dies after | Left behind | Reported |
|---|---|---|
| 1 build | queue entry; unreachable objects | `pending`, retried normally |
| 2 or 3, no evidence yet | queue entry; `index.lock` | `pending`, "git is busy: index.lock is held (an interrupted capture may have left it)"; once a person removes the lock, retried normally |
| 4 or 5, evidence written, the commit not reachable from `main` | evidence; maybe `index.lock` | `unknown`: the move may have happened and been undone; kept, never retried automatically |
| 5, the commit reachable from `main` | evidence; `index.lock`; the old page still in `.git/index`, reading as a staged reversal | `partial`, "committed as <commit>; git's index still holds the earlier version of this page" |
| 6 | evidence | `partial` until `finish_partial` |

`finish_partial(home, action_id, confirmed=True)` is the only way to
complete one, and does nothing unless, under the publication exclusion and
a NEWLY created `index.lock` (so any stale lock has first been removed by a
person), all of these hold: the evidence names this repository identity and
`refs/heads/main`; its commit is an ancestor of `main`; the checkout is
eligible; historical continuity is proved, meaning the range
`<commit>..main` contains no merge (`rev-list --merges` prints nothing) and
no commit in it changed the page (`log <commit>..main -- <page>` prints
nothing); an equal entry at the tip is not enough (Y, Z, Y), a merge in the
range declines the proof (a merge taking a side branch's Y hides Z from the
path log), and a traversal that fails or times out proves nothing; and the
page's full index entry is exactly the evidence's old entry. Then it
changes only that row, publishes the index, closes as in step 7 (the ledger
line carries the queue sequence from the evidence) and returns
`recorded`. If the page's index entry is the new entry, or
something newer a person staged, it changes nothing, keeps that staging and
returns `recorded` (the historical fact), with the reason "your staged
change to this page was kept". If continuity cannot be proved, or any other
condition fails, it returns `partial` or `unknown` with the reason and
changes nothing. `confirmed=False` changes nothing. `unknown` captures are
reported only; Story 1 does not resolve them.

### 5.5a Non-success stops; how the writer is built (third implementation pin)

Any state short of `recorded` stops without further publication or
repair. It does not mean nothing happened: `pending` may already have a
durable queue entry and unreachable objects; `partial` can mean `main`
moved; `unknown` can mean it moved and moved back. Lens never undoes the
page, resets the ref, tidies another process's lock, or automatically
replays a `partial` or `unknown` capture.

- **Records under `.git/lens/`.** `queue/<seq>.entry`: one JSON header
  line (action, path, SHA-256 or `deletion`, `saved_at_ms`, writer, source,
  base, `seq`) then the exact bytes, written under `tmp/`, synced, linked
  exclusively into `queue/`, folder synced. `seq` is higher than every
  sequence in `queue/`, `held/`, `ops/` and the ledger, read in that order
  (an entry leaves the queue only after its ledger line), and a clash on
  the exclusive link takes the next one. `held/<seq>.entry` (with
  `held_reason` in the header, or `held/<seq>.reason` when a queued entry
  became untracked or ignored). `ops/<seq>.index`, the prepared copy of
  git's index, and `ops/<seq>.json`, the evidence (phase `prepared`, or
  `unknown` with its reason once Lens has decided so).
- **`capture_pending`** takes the publication exclusion first; when another
  Lens process holds it, every queued entry is reported `pending` and none
  is inspected. An entry with evidence is report-only: never attempted,
  upgraded or cleaned up; `unknown` when the evidence says so, `partial`
  when its commit is proved an ancestor of `main`, else `unknown`, whatever
  the ledger holds. `capture_save` with an action already queued for the same
  path and payload attempts or reports that entry and queues nothing new.
- **The compare-and-swap.** git's refusals that prove the ref did not move
  ("is at ... but expected ...", "reference already exists", "unable to
  resolve reference") are a mismatch: Lens removes its own evidence and
  lock and rebuilds (5.3 in full; at most three rebuilds, then `pending`,
  "main kept moving while Lens published; the save stays queued"). A held
  ref lock reported by git is `pending`, busy, evidence removed. Anything
  else, the runner's own errors included, is a lost reply: Lens reads the
  branch once (step 5).
- **The repository.** Every attempt checks that the home's path and its
  `.git` still name the folders it opened, and a base binds the repository
  identity, so a repository replaced by a copy at the same path is
  `pending` (order unproved, or "the project folder or its .git was
  replaced").
- **Descriptors, not names.** Every git call the doors make while they
  hold folders open (the writer's home and `.git`; set-up and enrollment's
  temporary sibling) runs on those descriptors through `/proc/self/fd`
  (Linux, like `renameat2`), and so does each private index: a folder
  renamed or replaced meanwhile is never the one written, and the ref, the
  index and the receipt always land in the same repository. A runner's
  home only names the folder the caller meant. Renames and removals by
  name inside a held folder (publishing or removing `index.lock`, the
  stage's last `rmdir`) follow an identity check and are not conditional
  at the instant they run: they are accepted only under git's cooperative
  lock model (I3), never as atomic identity-conditional clean-up.
- **Decided under the exclusion.** Every attempt reads its entry again
  under the publication exclusion, and `capture_pending` lists the queue
  only under it, so no snapshot taken before decides anything: an entry
  closed meanwhile answers with its confirmed receipt (never a second
  publication), a held one stays held, a changed one is left as it is.
- **One rule for receipts, one for results.** Every consumer of receipts
  (admission, the order proof, the result of a save, `save_base`) uses the
  same confirmation: the ledger's whole lines are read first, then each
  save line is tested by its own sequence, confirmed only once that
  sequence is no longer queued; a line written between two reads never
  counts. Every entry point turns a save's key into its result by the same
  rule: its live queue entry (attempted only under the publication
  exclusion), else its confirmed receipt counted only while its commit is
  reachable from `main` (5.2 step 2: otherwise `unknown`, or `pending`
  without git), else held, else gone. `capture_save` resolves an admitted
  key only under the exclusion; a receipt found at admission is resolved
  on immutable lines by the same rule.
- **The private index.** git changes the prepared copy, and Lens reads it
  back, through the same held descriptor of its folder (`ops/`; the build
  index's `tmp/`, the baseline's `lens/`), and before the ref moves Lens
  verifies that the copy holds exactly the page's new row (or no row for a
  deletion) and that the bytes it puts in the lock are those it verified.
- **What a partial says.** The commit, and that its close is not
  confirmed; what git's index holds only when it was read and matches the
  evidence's new entry (deletion included) or old entry.
- **The real index.** The page's row in the published index is made from
  its object id and carries no stat data; git re-reads the page on its
  next status. No other row changes.

### 5.6 Commit content

Author as in section 11; author time `saved_at_ms`; committer `Lens
<lens@lens.invalid>`; one summary line and the trailers `Lens-Source`,
`Lens-Writer`, `Lens-Path`, `Lens-Action`, for people reading `git log`.
Lens never reads them back as evidence.

**Relation to the Files save.** Reviewer ruled (2026-11-24) that Files may save
existing user-authored Markdown pages under `plans/`, `docs/` and `reports/`
of a project's verified home through a host-owned project-document admission
(in build on `fix/file-save-without-live-agent-20261124`). That save is
primary. It takes `save_base` before it publishes the file; capture follows
and can be anything short of `recorded` without losing the page. The C30
rename is not compare-and-set against other programs.

## 6. Outside changes and outside commits

The observer, for enrolled projects while Lens runs, samples each tracked
page as `(checkout identity, size, mtime_ns, sha256)`, read with `read_page`
(an `OSError` means unreadable). Samples count only from an eligible
checkout; others are discarded, so conflict markers and other branches'
trees are never edits. A version is observed when two samples at least
`SETTLE_MS` apart are identical under the same checkout identity and differ
from the page's tip entry and newest queued entry; the identity is checked
again immediately before enqueue. The observer takes a `save_base` at that
moment and queues the version with writer `unknown`, source `observed`, so
the same order and staged-change rules apply. Switching to a different tree
and back with no edit records nothing.

A page missing for the settle window is a deletion; an empty file is an
empty version; an unreadable page is neither (nothing queued, listed in
`unreadable_pages`). The observer reads only tracked paths, writes only
under `.git/lens/`, and is not run by any read.

Commits that people or agents make directly are part of history, shown
with their author as a claim, never amended, reverted or overwritten. A C29
restore is an outside change like any other.

## 7. What agents may do

- **Write pages through Lens's command** (shipped later with the agent
  skill): it takes `save_base`, writes the page, and captures with writer
  `claimed`, author `<name> (claimed) <claimed@lens.invalid>`, under the
  same publication exclusion.
- **Read with ordinary git**: `git log`, `git diff`, `git show`, `git blame`.
- **Commit directly**: part of history, shown as claimed; not Lens's
  captures.

## 8. Reads

`history`, `diff`, `repository_state`, `inventory` and `save_base` are
read-only. They run only `rev-parse`, `symbolic-ref -q HEAD`, `log` (one
path, on `main`), `rev-list --merges <a>..<b>`, `merge-base --is-ancestor`,
`cat-file -e`, `cat-file -t`,
`cat-file -s`, `ls-tree <commit> -- <path>`, `ls-files -s -- <paths>`,
`check-ignore --no-index -- <paths>`, `diff-files --name-only -- <paths>`,
`diff-index --cached --name-only HEAD --`, `diff --name-only <a> <b> --
<paths>`, and `diff --no-ext-diff --no-textconv --no-color --unified=3
<first parent or empty tree> <commit> -- <path>`, with
`GIT_OPTIONAL_LOCKS=0`; they read Lens's records (never queued bytes) and
the files under `.git` that state git's condition. They write nothing,
take no lock and never retry, recover or publish.

- `history` reads `main` whatever is checked out; it refuses a path failing
  rules 1 to 5, a `limit` outside 1 to 100, or a `before` not on `main`.
  Lens's records are listed with their states and reasons.
- Not enrolled: `not_enrolled`. Git unavailable or the repository invalid:
  `unavailable`, no entries, Lens's records listed.
- `diff` refuses a commit not reachable from `main` or not changing the
  path, a version whose entry is not a regular page blob within
  `MAX_PAGE_BYTES` on either side, and when not enrolled or unavailable.
  Output over 2 MiB is cut and `truncated`.
- `repository_state` reports staged paths against `HEAD` (the actual
  checkout), separately from how `HEAD` differs from `main`; and the rest of
  `RepositoryState`. It fixes nothing.

## 9. Git safety

- Git from the given `PATH`, absolute. Argv, no shell: `git
  --git-dir=<git dir> --work-tree=<home> --no-pager --no-optional-locks -c
  core.hooksPath=/dev/null -c commit.gpgSign=false -c core.fsmonitor=false
  -c protocol.allow=never -c gc.auto=0 -c core.autocrlf=false -c
  core.splitIndex=false -c core.untrackedCache=false <subcommand> ...`,
  `cwd` the home, stdin closed except `hash-object --stdin`.
- Environment from scratch: `PATH`, `LC_ALL=C`, `GIT_CONFIG_NOSYSTEM=1`,
  `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`,
  `GIT_OPTIONAL_LOCKS=0`, `GIT_CEILING_DIRECTORIES=<home's parent>`,
  `GIT_INDEX_FILE` only for a file under the git dir's `lens/`,
  `GIT_AUTHOR_*`/`GIT_COMMITTER_*` for `commit-tree`, and
  `GIT_COMMITTER_*` (Lens) for `update-ref`, whose reflog line names the
  committer. Nothing else of the caller's environment is passed.
- The runner also refuses before any process starts: an author on any call
  but `commit-tree`, or none on it; stdin for anything but `hash-object`;
  `-c`, `--output`, `--ext-diff`, `--textconv`, `--no-index` (except
  `check-ignore`), `--stdin` and pathspec magic on reads; a path that is
  not a page under rules 1 to 5; a `GIT_INDEX_FILE` that does not belong to
  the git dir named; more than one parent on `commit-tree`.
- Allowed: set-up and enrollment (in the temporary sibling only): `init -q
  --template=`, `symbolic-ref HEAD refs/heads/main`, and the capture
  plumbing for the baseline, where one `update-index --add` may carry
  several `--cacheinfo` page entries (at most 256 per call) and
  `update-index -q --refresh` may record stat data in the index being
  built, and Lens's proof of the result may read the sibling whole
  (`ls-tree -r -z --full-tree <tree>`, `ls-files -s -z`, `log
  --max-count=1 --format=... <commit>`, `cat-file blob <id>`); capture and
  finish:
  `hash-object -w --no-filters --stdin`,
  `read-tree`/`write-tree` (a Lens index file only), `update-index --add
  --cacheinfo` and `update-index --force-remove` (a Lens index file, one
  tracked path), `commit-tree --no-gpg-sign`, `update-ref -m <message>
  refs/heads/main <new> <old>`; reads as in section 8. Anything else raises
  `ForbiddenGitCommand` before a process starts, including a caller-given
  `--git-dir`, `--work-tree` or `-C`, `update-index` on the real index or on
  a path outside the tracking set, `update-ref -d` or another ref, and every
  porcelain command (`add`, `commit`, `status`, `checkout`, `switch`,
  `restore`, `reset`, `stash`, `rm`, `mv`, `clean`, `merge`, `rebase`,
  `cherry-pick`, `revert`, `am`, `apply`, `branch`, `tag`, `notes`, `gc`,
  `prune`, `repack`, `config`, `remote`, `fetch`, `pull`, `push`, `clone`,
  `worktree`).
- **Locks.** Lens creates `.git/index.lock` only in step 5.4.2, holds it
  open, and removes or renames only that file, and only while the path still
  names it. It never removes, renames or publishes any other lock, including
  one whose bytes match its own evidence, and never waits on a lock
  indefinitely.
- **Publication of a new repository** is one `renameat2` with
  `RENAME_NOREPLACE`; never a plain rename that could replace something.
- **Exclusion.** Capture, finish and the observer run only under the
  `.git/lens` publication exclusion; set-up and enrollment only under the
  home's. Each is taken without waiting; a held one leaves the work
  `pending` or refused, never forced.
- **Hooks** are disabled for Lens's own captures only. Lens's commits are
  unsigned even when signing is configured. Lens passes author and
  committer explicitly and never reads `user.*`.
- Bounds: 4 s per call, 8 s per operation, 2 MiB of output; at most 256
  queued entries or 64 MiB per project (beyond: `not_queued`).

## 10. States Lens tolerates and reports

| Situation | Page | History | Lens does not |
|---|---|---|---|
| dirty tree | saved | recorded for this page only | touch other files |
| another page staged | saved | recorded; that row copied unchanged | include or unstage it |
| this page staged, mode-only, added or conflicted | saved | `pending` | commit, or touch the index or `HEAD` |
| a commit by anyone else to this page after the save was begun | saved | `pending`, order unproved | publish over it |
| saved while another branch, detached or mid-operation | saved | `held` | record it on `main` |
| a save queued, then a branch switch or an operation begins | saved | `pending` until `main` is back | switch back or abort |
| `index.lock`, the ref lock or another Lens publisher | saved | `pending` | remove, publish or wait |
| crash after the ref moved | saved | `partial` | finish without a request |
| lost `update-ref` result, replaced lock, `HEAD` rewritten by plumbing | saved | `unknown` | guess |
| hooks, signing, no identity | saved | recorded without them | run them, sign or read `user.*` |
| no git | saved | `pending` | claim a version |
| the queue cannot be written | saved | `not_queued` | pretend it will retry |
| an existing repository Lens did not create | saved | not enrolled | adopt or change it |
| a parent repository, or a link on the way | saved | not enrolled | run git there |

## 11. Writer labels are claims

- `local_user`: the host performed the save from a local human action;
  author `Local user <local-user@lens.invalid>`.
- `unknown`: observed versions and the baseline; author `Unknown writer
  <unknown@lens.invalid>`.
- `claimed`: an agent's save through the command (`<name> (claimed)`), and
  any commit not in Lens's ledger (`<its git author name> (claimed)`, or
  `unknown` when empty).

Whether Lens made a commit comes only from the ledger: a save receipt
(`kind` `save`, with its `action_id`, `seq` and `saved_at`) or the enrollment
receipt (`kind` `enrollment`, keyed by `enrollment_id`, with `recorded_at`;
a baseline has no save time, and its `baseline_page` lines are detail, not
receipts). A save time comes only from a save receipt.
Git authors, dates, messages and trailers (copied ones included), command
names, file names and header fields are claims: never proof that Lens made
a save, who wrote it or when; never a person, a C35 identity, a comment
recipient or a permission. History never attributes lines.

## 12. Neighbours

C29, C30, C35, C39, C40, C43 and the two contracts numbered C44
([project-workspace-links.md](./project-workspace-links.md),
[interactive-chat-elements.md](./interactive-chat-elements.md)) are
unchanged. A C29 restore stays a session action yielding a working-tree
change, never a commit; history never subscribes, adds a recipient or
sends (C39/C40); C35 is not widened; the home stays a host bookkeeping
folder and the runner keeps project-workspace-links.md's read-safety rules
and adds section 9's for the home's own `.git` only.

## 13. The page in Lens (Story 1 UI)

- The history view is a mode of the existing project-document tab (params
  `projectId`, `kind`, `slug`); old links and tabs keep working; no new
  surface, rail band or tab kind.
- Byline: recorded, "updated <time>" (opens history); pending, "saved <time>
  · history pending"; failed, "saved <time> · history not recorded";
  partial, "saved <time> · history needs you" (opens Finish); unknown,
  held and not_queued, "saved <time> · not in history"; unavailable, "saved
  <time> · history unavailable"; not enrolled, "saved <time>". Each with its
  reason; nothing short of recorded reads as recorded.
- History view: Back to page; Lens's records with reasons; versions newest
  first with time, writer label and summary; a unified diff of this page.
  No per-line attribution, no "author" wording. At 630 to 740 px nothing is
  clipped and nothing scrolls sideways.
- Model and presentation are in `src/ui/extensions/project-wiki/nerveHistoryModel.ts`
  and `PageHistory.tsx`.

### 13.1  page presentation

The Nerve Center tab holds the project’s pages. The Control Center handles
active work and the Board. Frame review and closing work stay outside the
page library. The seven default sections are Plans, Specs, Briefs, Reports,
Documents, Decisions and RCAs. Section counts, contributor names, edits and
the featured page come from project documents. A theme changes presentation
only. Empty and unavailable states must not introduce sample documents.

- Search uses the selected project. A result with a hash and a different
  indexed revision cannot introduce its snippet on the current page. Page
  drafts belong to the project and absolute file path. A write carries its
  base digest. A refusal preserves the draft and offers to compare it with a
  fresh read.
- History opens on the current document. A person explicitly confirms the
  shown inventory before recording a baseline. Changing projects or pages
  invalidates earlier reads. The diff must identify the requested commit
  and relative file. Old versions render inert text. A decision annotation
  uses the same project’s events up to the save time or recorded time. If
  history is missing or incomplete, show that and link to today's record.
  Only current pages use the live Decisions controls under C43.
- Review drafts reuse the page draft store and C40 file subjects. Keep
  the revision and original passage, validate both before submitting,
  and require a new selection after edits. A sender can change the
  recipient or discard an unsaved note. Human ownership defaults to local
  save. Unassigned pages require a choice. On submission, record each
  note once and use the normal C40 sending path. A partial failure keeps
  the note and its recorded identity. Only an explicit retry can submit
  to the previously selected recipients without a successful receipt.
  There is no background delivery queue. Pending review notes, like edits,
  survive switching tabs within the same app session.
- **Save here** records the file comment without addressing or sending it.
  The page shows the saved body, current line or drift status and a link to
  the loaded thread. Choosing an owner separately leaves the note local.
  Only an explicit Send can deliver waiting notes through C40. The plan
  review round counts only its own quote threads.
- The component palette inserts text into Markdown. A reviewed project
  component is a declarative fragment made of supported tags. Re-check
  approval and the exact digest on insertion. Neither a project template
  nor a page can install or execute code. Approval of one digest grants
  no rights to later edits. Missing plugins preserve readable content.
- Generate reports only on request. A report records its time window,
  available facts and known gaps. Project usage remains unknown without
  attributed proxy measurements.

## 14. Invariants

- **I1** Only the tracking set is recorded; pages ignored by git (tracked or
  not) and pages through a link are not, checked on every attempt, so an
  ignore rule added while a save is queued wins.
- **I2** Reads write nothing, take no lock and never retry, recover or
  publish.
- **I3** Lens never removes, renames or publishes a lock it did not create
  and hold open in the same run, under git's cooperative lock model: it
  checks the lock by device and inode before renaming or removing it by
  name, never acts on a replacement it detects and never recovers a stale
  lock, but that rename or removal is not atomic against a concurrent
  rename of the name. No promise here is of atomic identity-conditional
  clean-up, and none authorises live use.
- **I4** Set-up creates a plain repository with no commit and no index, only
  in the creation action.
- **I5** Enrollment: a folder with no `.git` only; a confirmed action
  matching a fresh inventory of the same folder (declined where no birth
  time can bind it); baseline labelled `unknown`, with one enrollment
  receipt; `git status` shows nothing of the tracking set or of what the
  block of section 3 can express (a `.md` failing rules 4, 6 or 7 may show
  as untracked; Lens never changes user files or the ignore policy to
  hide it).
- **I6** An existing repository Lens did not create, a parent repository, a
  link on the way or a leftover sibling: refused, everything byte-identical;
  publication never replaces anything that appears at `.git`.
- **I7** A staged change to another page stays staged and out of the
  commit; other rows copied unchanged.
- **I8** A staged change to the same page, mode-only included, defers the
  capture: page saved, no commit, index and `HEAD` untouched.
- **I9** A commit made outside Lens before the save began is the parent of
  the capture, never rewritten.
- **I10** Saves made off `main` are held; a switch after the save, even to
  the same tip, makes the capture wait.
- **I11** During an operation, capture waits and touches nothing.
- **I12** Held `index.lock`, ref lock or publication exclusion: `pending`,
  the lock untouched.
- **I13** Captures run without hooks, unsigned, with an explicit identity,
  and keep a page's mode.
- **I14** Index prepared and evidence recorded before the ref moves; an
  interrupted capture is reported `partial` or `unknown`; only `partial`
  with proved historical continuity is finished, by a confirmed request
  under a newly valid lock; `recorded` is the historical fact.
- **I15** A paused publisher, before or after its ref update, is never
  finished, unlocked or overtaken by another Lens process.
- **I16** A lost `update-ref` result counts as moved only when the branch
  reads the new commit; anything else, the old tip included, is `unknown`,
  evidence kept, never retried automatically.
- **I17** Without git the page is kept, the capture pending, no version
  claimed.
- **I18** Order is bound at save: an older save never lands over a newer
  version, whatever order captures arrive in or rebuilds happen; the base
  must be an ancestor of `main`, the range must hold no merge, and
  predecessors are bound by action, sequence and payload digest, the
  sequence kept in the ledger after close; unproved order publishes
  nothing; a reused action id is rejected.
- **I19** Retry evidence is Lens's ledger, bound to repository, ref, path,
  action, bytes and commit; a repeated action returns its original receipt;
  commit text is never evidence.
- **I20** Queue entries are atomic; a failed queue write is `not_queued`.
- **I21** The observer counts only settled content from an eligible
  checkout; deletion, empty and unreadable are told apart.
- **I22** A save's capture records the published bytes.
- **I23** Only listed git subcommands run, in a scrubbed environment.
- **I24** Reads are path- and branch-scoped and bounded to regular page
  blobs.
- **I25** Writer labels, dates and trailers are claims; Lens's own commits
  are known from its ledger.
- **I26** File version recovery and document history do not call each
  other; history never routes comments.
- **I27** Capture returns an outcome for every `Exception`.
- **I28** The state report describes the checkout without changing it,
  staged paths against `HEAD`.
- **I29** The UI keeps the states apart and never says "author".

## 15. Required fixtures and tests (before any implementation)

Fixtures: `src-tauri/src-python/lens/domains/projects/tests/nerve_history_fixtures.py`
and `src/testing/fixtures/nerveCenter/tracking-set-cases.json`. Tests:
`src-tauri/src-python/lens/domains/projects/tests/test_nerve_history_story1.py`,
`src-tauri/src-python/lens/domains/projects/tests/test_nerve_history_setup_enroll.py`
(the set-up and enrollment gate Reviewer set after the inventory pin: independent
git reads of tree and index, approval bound to the folder, a real second
process holding the home lock, SIGKILL before and right after publication,
the restricted runner against a poisoned caller; after his hold at aa05b964
also birth time failed or unsupported, a stage that cannot be opened, the
proof before the rename, one receipt per enrollment, the largest accepted
enrollment), Reviewer's controls `test_cp2_review_local.py` and
`test_cp2_identity.py`,
`src-tauri/src-python/lens/domains/projects/tests/test_nerve_history_capture.py`
(the writer gate Reviewer set after CP2: save identity and order, one page one
receipt, publication and contention, what survives an interruption), and
`src/ui/extensions/project-wiki/nerveHistoryModel.test.ts`.

Each Python rule test is expected to fail only because its door does not
exist yet (`pytest.mark.xfail(strict=True, raises=ModuleNotFoundError)`;
the import helper refuses any other missing module). The vitest tests use
`it.fails`. Fixture self-tests and the C29 guard run green now. A crash is
`fx.SimulatedCrash`, a `BaseException`. A paused publisher is a real second
Python process (`fx.start_paused_publisher`) holding the project's
exclusion and paused before or after its ref update.

| Fixture | Self-test (green now) | Rule tests |
|---|---|---|
| paused publishers in a second process | `test_fixture_paused_publisher_pauses_and_resumes` | `test_a_publisher_paused_before_its_ref_update_excludes_every_other`, `test_a_publisher_paused_after_its_ref_update_is_never_finished_by_another` (I15) |
| a merge on `main` that restores the side's Y | `test_fixture_merge_hiding_a_change_from_the_path_log` | `test_a_merge_in_the_range_declines_the_continuity_proof` (I14, I18) |
| the queue sequence after close | `test_fixture_locks_block_git` | `test_the_ledger_keeps_the_queue_sequence_after_close` (I18) |
| crash before and after the ref moved; Y, Z, Y on the page | `test_fixture_runner_wrappers_fail_crash_and_move_the_tip`, `test_fixture_crash_before_and_lost_result_wrappers` | `test_crash_before_evidence_waits_and_crash_after_evidence_stays_unknown`, `test_crash_after_the_ref_update_is_partial_and_left_alone`, `test_finishing_is_explicit_and_conditional`, `test_finish_never_repairs_over_a_newer_same_page_commit`, `test_finish_needs_proved_continuity_not_an_equal_entry` (I14) |
| a lost `update-ref` result, read back new, or moved and reset to old | `test_fixture_crash_before_and_lost_result_wrappers`, `test_fixture_lost_result_after_a_reset_and_a_sentinel` | `test_a_lost_ref_update_result_is_reconciled_not_discarded`, `test_a_lost_ref_update_result_reset_to_old_stays_unknown` (I16) |
| reverse arrival of two saves | (save_base) | `test_reverse_arrival_never_puts_an_older_save_on_top` (I18) |
| `main` rewound behind a base; a reused action id | `test_fixture_outside_commit_is_on_the_branch` | `test_a_rewound_main_makes_order_unproved`, `test_a_reused_action_id_for_a_different_save_is_rejected` (I18) |
| an ignore rule added while a save is queued | `test_fixture_locks_block_git`, `test_fixture_page_ignored_by_git` | `test_an_ignore_rule_added_while_queued_wins_on_retry` (I1) |
| a folder appearing at `.git` just before publication | `test_fixture_lost_result_after_a_reset_and_a_sentinel` | `test_publication_never_replaces_a_git_folder_that_appears` (I6) |
| an outside same-page commit during rebuild | `test_fixture_runner_wrappers_fail_crash_and_move_the_tip` | `test_an_outside_same_page_commit_during_rebuild_publishes_nothing` (I18) |
| queued saves of one page | `test_fixture_locks_block_git` | `test_queued_saves_of_one_page_keep_their_order` (I18) |
| more than 200 commits on the target page | `test_fixture_many_intervening_commits` | `test_a_repeated_action_returns_its_original_receipt_after_250_commits` (I19) |
| a copied trailer on the target page | `test_fixture_copied_trailer_commit` | `test_a_copied_trailer_is_not_evidence_of_a_recorded_save`, `test_outside_commit_with_a_copied_trailer_is_a_claim` (I19, I25) |
| a queue write failure, a leftover temporary file | (none needed) | `test_capture_never_raises_and_a_failed_queue_write_is_not_queued` (I20, I27) |
| an existing repository at the folder | `test_fixture_staged_change_is_staged` | `test_an_existing_repository_is_refused_unchanged` (I6) |
| a parent repository with staged work | `test_fixture_parent_repository_has_staged_work` | `test_setup_and_enrollment_refuse_inside_a_parent_repository_and_leave_it_untouched` (I6) |
| a linked kind folder | `test_fixture_linked_kind_directory` | `test_a_linked_kind_directory_is_never_recorded_and_enrollment_refuses` (I1, I6) |
| interrupted enrollment | `test_fixture_runner_wrappers_fail_crash_and_move_the_tip` | `test_interrupted_enrollment_is_reported_and_left_for_a_person` (I6) |
| pages ignored by git, tracked or not | `test_fixture_page_ignored_by_git` | `test_pages_ignored_by_git_are_not_recorded`, `test_a_tracked_page_later_ignored_is_not_recorded` (I1) |
| staged changes (other page, same page, mode only) | `test_fixture_staged_change_is_staged`, `test_fixture_executable_page_and_mode_only_staging` | `test_capture_leaves_a_staged_change_to_another_page_staged_and_out_of_the_commit` (I7), `test_staged_change_to_the_same_page_defers_capture_and_touches_nothing`, `test_mode_only_staged_change_defers_capture` (I8) |
| executable page; unborn branch with no index | `test_fixture_executable_page_and_mode_only_staging` | `test_tracked_executable_bit_is_preserved` (I13), `test_first_capture_on_an_unborn_branch_with_no_index` (I4) |
| a commit made outside Lens | `test_fixture_outside_commit_is_on_the_branch` | `test_commit_made_outside_lens_before_the_save_is_kept_as_parent` (I9) |
| branch switched, same tip, detached; different tree | `test_fixture_branch_switch_and_detach` | `test_a_save_made_on_another_branch_is_held_not_recorded`, `test_branch_switch_to_the_same_tip_before_publication_defers` (I10), `test_switching_to_a_different_tree_and_back_records_nothing` (I21) |
| merge or rebase in progress | `test_fixture_merge_and_rebase_in_progress` | `test_capture_waits_during_a_merge_or_rebase_and_touches_nothing` (I11), `test_merge_conflict_bytes_are_not_outside_edits` (I21) |
| locks held | `test_fixture_locks_block_git` | `test_held_index_or_ref_lock_leaves_capture_pending_and_the_lock_untouched` (I12), `test_reads_never_retry_recover_or_touch_locks` (I2) |
| hooks, signing, no identity | `test_fixture_hooks_signing_and_missing_identity_are_live` | `test_captures_run_without_hooks_unsigned_and_with_an_explicit_identity` (I13) |
| save success, commit failure | `test_fixture_runner_wrappers_fail_crash_and_move_the_tip` | `test_commit_failure_keeps_the_saved_page_and_reports_capture_failed`, `test_retry_after_failure_records_the_save_exactly_once` (I19) |
| missing git | `test_fixture_missing_git_hides_git` | `test_missing_git_keeps_the_page_and_the_capture_pending`, `test_history_read_without_git_claims_nothing` (I17) |
| concurrent saves of different pages; moved tip | `test_fixture_runner_wrappers_fail_crash_and_move_the_tip` | `test_concurrent_captures_of_different_pages_serialise_and_lose_nothing`, `test_moved_tip_on_another_page_is_built_on` (I18) |
| outside edits, deletion, empty and unreadable | `test_fixture_outside_write_sets_its_time` | `test_observer_records_one_settled_version_with_unknown_writer`, `test_deletion_is_not_confused_with_an_empty_or_unreadable_page` (I21), `test_save_capture_records_published_bytes_not_later_disk_bytes` (I22) |
| historical blobs out of bounds | `test_fixture_out_of_bounds_history` | `test_historical_blobs_are_bounded_by_path_type_and_size` (I24) |
| staging against another checkout | `test_fixture_staged_change_is_staged` | `test_repository_state_reports_a_dirty_tree_without_fixing_it`, `test_staged_changes_are_reported_against_the_checkout_apart_from_divergence` (I28) |

The other rules: `test_fixture_tracking_cases_are_well_formed`,
`test_tracking_set_tracks_only_pages_and_templates` (I1),
`test_reads_on_unenrolled_home_create_and_change_nothing` (I2),
`test_new_project_setup_creates_a_plain_repository_without_a_commit` (I4),
`test_enrollment_requires_the_current_inventory_and_records_a_labelled_baseline`,
`test_enrollment_approval_binds_the_reviewed_folder`,
`test_status_is_quiet_after_enrollment_and_excluded_files_stay_untouched` (I5),
`test_git_runner_refuses_unlisted_commands_and_scrubs_the_environment` (I23),
`test_history_reads_are_path_and_branch_scoped_and_bounded` (I24),
`test_writer_labels_are_claims_not_identities` (I25),
`test_file_version_recovery_modules_do_not_reference_document_history`,
`test_document_history_does_not_reach_file_version_recovery`,
`test_document_history_never_reaches_comment_routing` (I26), and in vitest
"C45 Story 1 history model" (I29).

Not expressible as a unit test: that `local_user` is a human at this
machine; a writer pausing longer than `SETTLE_MS` mid-edit; an outside
write lost in the C30 rename window; a power loss between a write and its
sync; plumbing that rewrites `HEAD` between the lock re-check and the ref
move (reported `unknown` afterwards, not prevented); what people's hooks do
on their own commits; narrow-pane layout (checked in the app at 630 and 736
px on a disposable project, never Operator's real folder).

## 16. Silent-violation mode this kills

A history that records more than documents, adopts or changes someone
else's repository, repairs or creates things when someone only looks,
removes or publishes another process's lock (under git's cooperative lock
model, I3), finishes another process's
work, commits a person's staged work or leaves a reversion staged without
saying so, records an older save over a newer version, takes a copied
trailer as proof, records another branch's tree as an edit, reports "saved"
as "recorded", or turns a git author into a person who receives messages.

##  page commands and templates

Lens keeps editable Markdown in the project's own `plans`, `docs` and
`reports` folders. A section is a label on a page. Sections and templates
never select arbitrary filesystem destinations. The library also lists
read-only critique reports from explicitly linked sources. Their page
identifiers include a digest of the source path. Unlinking a repository
removes its reports from searches and new reads.

- `projects.project_docs_search` searches a single project's pages. A
  truncated scan says so and a partial page has no revision hash. A local
  read mark records the path and SHA-256 of the version read.
- `projects.project_doc_write` accepts `create_only` for new documents and
  `expected_sha256` for edits. A stale edit returns `page_changed` before
  publication. Existing callers may still submit unguarded writes. Page
  creation never replaces an existing file. The local writer captures
  the pre-save base before publishing to the project home. A saved file
  can have a pending history entry.
- `projects.project_page_inventory` is read-only. Enrollment requires a
  matching digest and explicit confirmation through
  `projects.project_page_enroll`. A history read never enrolls the project.
- `projects.project_page_history` lists at most 100 commits on one page
  under main, optionally before a full commit ID from that page. Pending,
  failed, partial and held records stay separate. A baseline label requires
  the enrollment receipt and its matching page record. An outside commit
  reports a claimed Git author. Only a confirmed save has a save time.
- `projects.project_page_diff` checks the path, branch ancestry, changed
  revision, file modes and blob sizes. It returns a bounded first-parent
  patch. Historical text is available only if the reconstructed bytes
  match the Git blob ID. Read failures do not retry or repair a capture.

### Validating pages

Project templates live under `templates/<id>.md`. Use a lowercase letter
or digit first, then lowercase letters, digits and hyphens, at most 64
characters total. The maximum template size is 256 KiB. A project
template requires explicit review of its exact bytes through
`projects.project_page_template_review`. A changed template needs a new
review. An approved `component-*` starter can supply an insertable snippet
made of existing renderers. Review cannot authorize script execution.

The parser in `lens.project_document_rules` reads Markdown and a
declarative subset of MDX. `template` selects required and optional
headings. `required_sections` can add requirements and
`allowed_components` can narrow the renderer set. Version 1 supports
`BottomLine`, `StageTrack`, `WhatChanged`, `Flowchart`, `Timeline`, `Diff`
and `CodeTrace`. Declare `plugins: [action-board]` for `Ticket` and
`Decision`. Lens resolves their IDs within the project. Plain Markdown
and fenced examples remain readable. With the matching provider in
`plugins`, the parser accepts `NerveCenter.Steps`, `NerveCenter.Reference`
and the illustration `Nexus.IdentityMap` (requires `example: true`).
These three accept brace-wrapped JSON strings and arrays across lines.
The preview is read-only. Example identities never establish ownership. No JavaScript expressions, module
imports or arbitrary components run. A code trace identifies a linked
root, a relative path and inclusive positive line numbers. When multiple
roots share a basename, identify the root by its full path.

Use the same parser for writing and checking. All of these checks can
run from the command line.

```sh
lens-cmd projects page check --starter plan
lens-cmd projects page check --source ../app --source ../api plans/design.md
lens-cmd projects page check --message update < update.txt
lens-cmd projects page save PROJECT_ID plans design --create-only < design.md
lens-cmd projects page save PROJECT_ID plans design --expected-sha256 SHA < design.md
```

A harness can invoke `lens-cmd projects page check --post-write` with a JSON
event on stdin containing `tool_input.file_path`, or pass the changed
path explicitly. Diagnostics identify the rule, line and correction.
This check cannot undo a completed write. A repository pre-commit hook
can invoke `lens-cmd projects page check --staged` from the repository root
to reject invalid staged Markdown, even if the working copy is already
corrected. Pass `--source` once per source root. Both commands work
offline and check reference syntax. The Lens write command additionally
checks project membership of referenced records. Installing either hook
requires configuration in the owning repository or harness.

### Checking changes without tool events

Run `lens-cmd projects page check --watch-home PROJECT_HOME` to check a
single explicitly selected project home until interrupted. A harness can
start the command once while editing. This independent, read-only check
uses the same parser and optional `--source` roots as the one-file check.
It reads regular, single-link Markdown files matching the C45 naming
rules in the immediate plans, docs, reports and templates folders. It
skips generated plans/index.md, hidden names and nested paths. It needs
no Git enrollment, writer identity or event from the editing tool.

The first sweep includes existing files. Later sweeps detect new files
and replacements, including untracked ones. A revision must have the
same file identity, size, modification and change timestamps and SHA-256
in two samples at least two seconds apart. Unchanged settled files need
only a metadata check. Errors go to stderr with the relative path and
line. Successful checks go to stdout. A replaced home requires a fresh
selection. The command never edits a page, records history, updates a
ticket or sends a message.

With `--json-lines`, stdout contains one object per checked revision.
It includes the relative `path`, `base_sha256`, `truncated` and up to
20 issues. An issue has a rule, level, line, correction (up to 512
characters), guide reference and optional syntax example. An empty
issue list clears earlier findings for the same file. Output has no
recipient. It cannot establish who wrote a revision.

### Reports

Requesting a page with the 24-hour report template reads the project's
Board activity in a consistent snapshot. It distinguishes events in the
specified window from open items and decisions at generation time,
discloses row limits and reports unmeasured usage as unknown. Nothing
schedules report generation.

### Writer feedback and review questions

A direct PostToolUse consumer of `projects page check --feedback-home` receives advisory output on its own stdout only. Require one successful patch receipt, a fresh complete matching postimage, the same approved project home and a previously unseen session, path and revision. Partial or ambiguous results cannot select a recipient. The independent watcher retains diagnostics for all supported writes.

For saved plans, the [author guide](../nerve-center/README.md#link-review-questions) defines review tables. The checker reports unlinked rows. `projects page link-decisions` uses only existing C43 reads and insertions and a C45 hash-guarded save. A project, plan slug and normalized question identify a row across reordering. The frozen context names the plan. The CLI serializes corrections within the profile and refuses stale source, duplicate matches and mismatched aliases. A failed save can leave open decisions. Reconciliation reuses them and never answers, reopens or edits a ruling. Directory opens in reading mode. The Review button reveals plan discussion and selection comments remain available.

### Installed page handles

The opening line `:::lens.plugins.nexus.agent-activity` selects the versioned
agent activity projection declared by the installed Nexus project integration.
Use `plugins: [lens.nexus]` on the page. The closing line is `:::`.
The block requires `version: 1` and accepts only scalar `limit` (1–20),
`state` (all, online, working, idle or waiting) and `period: now`.
[The Fleet contract](./project-runtime-link-port.md#page-components-from-fleet)
governs reads. The host binds the project. A page cannot name a different
source or request permissions. The source preview cannot initiate live reads.

### Page-local components

A top-level `PageComponent` declares a named version-1 composition with
`source="page"` and 1–8 named text inputs. A `Local` instance pins
the same version and supplies exactly those inputs. Its only children
come from the matching definition. Admit at most eight static BottomLine
and StageTrack children. Fill text props after parsing, never reparse
an argument as markup. Disallow scripts, live plugin reads and write
actions. Names and definitions are scoped to the parsed page. The same
checked source can be submitted to the existing template approval process.
The palette inserts shared content only from an approved template revision.

### Operator review of a page revision

`projects.project_page_review` reads the approval of one current page.
`projects.project_page_approve` also requires `confirmed: true` and a host
operator session (Electron or PyTauri). The transport supplies the host
handle. No caller field, page author, agent claim or Git identity can
supply a reviewer. Agent tools and CLI handles cannot approve a page.

Both requests identify the exact project by `project_id`, a `kind` of
`plans`, `docs` or `reports`, the canonical `slug`, and the lowercase
64-character `sha256` of the complete bytes from the page read. Use C45's
bounded file inspection with no link following or Git enrollment. Refuse
generated indexes, linked reports and templates. Return the same four
fields plus `approved`, `approved_at` (Unix milliseconds) and `approved_by`
(the local reader ID). Both receipt fields are null until approved.

Keep one receipt per project, relative page path and digest in the Lens
product store alongside page read receipts. Serialize approval with page
writes. Check the disk revision under that lock and again before committing
a new receipt. A stale request fails with `page_changed` and cannot approve
replacement bytes. External writers do not share that lock. Every later
lookup checks current bytes, so a subsequent external change cannot inherit
approval. Restoring identical bytes at the same path restores the matching
receipt. A different path or project has its own review.

Emit `projects_changed` with `id` and relative `page_review` only after a new
receipt commits. Reads, retries and refusals produce no event. Review never
edits Markdown, grants template or component permission, changes a Board
ruling, resolves discussion or publishes a document.

### Reading existing Markdown in the Nerve Center

 uses the same document pane in the project and in a separate tab.
The cover groups status, linked records, ownership and the revision date.
The owner declared in a page can label the byline when the file has no
assignment. An explicit clearing wins. The label never assigns a recipient
or changes how file comments are routed.

Reading is a projection of the saved source. A heading opens its chapter,
and the outline can search headings independently of folded subsections.
Long paragraphs may break at sentence boundaries without changing their
words. A reference list preceding the first chapter can follow it in the
reader. Keep the original source available and use its line ranges for
comments. Tables retain the same cells and links in stacked and column
views. Git citations use the [linked workspace contract](project-workspace-links.md).
A citation is independent of the document's own revision history.

The operator opens Review to see plan threads and approve the saved
revision. Reading, inspecting components, opening a citation, editing or
marking read never approves a revision or answers a decision.

A numbered verification list may offer temporary personal checks. These
never update project tasks. Plain lettered options under a bold question
in a draft plan may prefill a quoted review comment. Posting requires a
separate action. Only the decision component can act on a linked decision.

### Reader HTML blocks

The document reader projects complete top-level `html-lens` fences into
individual sandboxed frames. Standard HTML code examples stay literal.
The saved Markdown and comment ranges remain authoritative. Sanitized
structure, inline CSS and SVG shapes are local to each frame. Page code,
network resources, navigation and forms are unavailable. Only the reader
binds search, tag selection, count and empty-state attributes as described
in the [authoring guide](../nerve-center/README.md#add-a-responsive-html-block).
These controls affect visibility within the block and have no persistent
state or plugin access. Use a registered component for project operations.

### Project-level Git repository initialization and takeover

Every project home (`<LENS_DATA_HOME>/projects/<project_id>/`) gets an
ordinary `.git` repository on by default (`project_git.py`):

- **Initialization**: new projects initialize `.git` on `main` automatically
  when their internal workspace is created; existing projects without `.git`
  are initialized once at startup with a baseline commit of eligible files,
  leaving every working-tree file byte-for-byte untouched.
- **Takeover**: an existing `.git` repository (hand-made or previously
  enrolled) is taken over in place rather than refused. Existing branches,
  commits, remotes, working-tree files, user `.git/info/exclude` lines, and
  unrelated user-staged index entries are preserved.
- **Tracking scope (default deny in Lens Python staging, never `/*` in
  `.git/info/exclude`)**:
  - Nerve Center pages: top-level `*.md` in `plans/`, `docs/`, `reports/`,
    `templates/`, `notes/` (excluding generated `plans/index.md`).
  - Roles: `skills/lens-projects/SKILL.md`, `skills/role-<slug>/SKILL.md`,
    `roles.json`, `team-roles.json` (excluding `**/.versions/`).
  - Onboarding: `onboarding.md` and `onboarding/**/*.md` (non-hidden `.md`).
  - Mock-ups remain separate pending scope confirmation.
- **Hard exclusions**: secrets and sign-in files (`.env*`, `*.pem`, `*.key`,
  `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.netrc`, `*secret*`, `*token*`,
  `*credential*`, `auth*.json`, `oauth*.json`, `id_rsa*`, `id_ed25519*`),
  databases, WAL files, and locks (`*.db`, `*.sqlite*`, `*-wal`, `*-shm`,
  `*.lock`, `*.pid`), caches, logs, runtime folders, and generated outputs
  (`/logs/`, `/inbox/`, `/artifacts/`, `/scripts/`, `/assets/`, `/cache/`,
  `/.cache/`, `**/.versions/`, `**/node_modules/`, `**/__pycache__/`,
  `/plans/index.md`, `*.tmp`, `*.bak`, `*.swp`), large media, archives, and
  binaries (`*.mp4`, `*.mov`, `*.mkv`, `*.webm`, `*.avi`, `*.m4v`, `*.gif`,
  `*.wav`, `*.mp3`, `*.flac`, `*.zip`, `*.tar`, `*.gz`, `*.zst`, `*.7z`,
  `*.iso`, `*.qcow2`, `*.pdf`, `*.exe`, `*.dll`, `*.so`, `*.dylib`, files
  over 2 MiB, or binary/non-UTF-8 content), dotfiles, symlinks, and nested
  `.git` directories.
- **Exclude block migration**: `.git/info/exclude` holds only a denylist
  block (`# lens-project-git:begin` ... `# lens-project-git:end`), never
  `/*`, so unrelated user files in a taken-over repository remain visible in
  `git status`. Any legacy `# lens-nerve-center:begin` ...
  `# lens-nerve-center:end` block is migrated in place while preserving all
  surrounding user rules. Lens never writes `.gitignore`.
- **Staging isolation, locking, and persistence**: baseline/adoption commits
  hold `.git/index.lock` exclusively across the final staged recheck,
  private temporary `GIT_INDEX_FILE` tree/commit build, prepared real-index
  write, branch compare-and-swap (`update-ref`), and atomic `.git/index`
  publication (`os.replace`), skipping git-ignored pages
  (`git check-ignore --no-index`) and deferring same-path user-staged
  conflicts (including entries staged concurrently before lock acquisition).
  If branch compare-and-swap succeeds but atomic index publication fails,
  Lens reports `partial_failure` explicitly without marking adoption done.
  Successful one-time initialization/adoption persists
  `lens.projectGitInitialized = true` in local `.git/config` so subsequent
  restarts or workspace reopens never re-run baseline adoption against dirty
  working-tree edits. Detached `HEAD`, unmerged index entries, bare
  repositories, `index.lock`, and active git operations defer cleanly.
- **Event-driven debounced save commits**: tracked saves capture exact UTF-8
  bytes (or deletion), author, and checked-out repository/branch at save time
  and enqueue into one sequential per-project queue (`schedule_project_git_commit`)
  with a short quiet-window debounce (2 s default, flushed cleanly on shutdown).
  Wired save hooks cover Nerve Center pages (create/write/auto-rename/rename/promote),
  Files-tab project document saves (serialized with Nerve Center page writes
  and skipping replayed receipts), and role definitions (`team-roles.json`,
  `roles.json`, `skills/*/SKILL.md`). Onboarding paths (`onboarding.md` and
  `onboarding/**/*.md`) are accepted by the allowlist and scheduler so a
  dedicated onboarding save writer can call `schedule_project_git_commit` once
  implemented. Git itself is the only durable state: there is no background
  polling and no on-disk diary beside `.git`.
- **Per-author attribution and coalescing**: rapid saves by the same author on
  the same repository and branch coalesce into one commit after the quiet
  window; a save by a different author or after a branch/repository change
  seals the earlier captured batch immediately so edits are never conflated or
  committed onto the wrong branch.
- **Non-blocking failure**: a missing or failing `git` executable, held
  `index.lock`, detached `HEAD`, branch/repository switch before flush, or
  user-staged path conflict never blocks or reverts a save. Plain-git history
  and diff readers serve ordinary project `.git` repositories directly
  alongside legacy enrolled repositories.
