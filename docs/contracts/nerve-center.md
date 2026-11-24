# Nerve Center: local document history (Story 1)

Status: ⚪ DRAFT, proposed as C45 for review; ratification held by Bob at
562f0085, this revision answers that hold. No implementation exists; the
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
repository kept to one side: "no, it should be A". People and agents may
stage, commit, switch branches, merge, rebase, hold locks and install hooks
there; Lens works around all of it and never fixes, undoes or overwrites
any of it.

Terms:

- **Home**: `<LENS_DATA_HOME>/projects/<project_id>/`, the folder
  `_ensure_project_internal_workspace` creates; a host bookkeeping folder,
  never a workspace ([project-workspace-links.md](./project-workspace-links.md),
  "Workspace resources").
- **Repository**: `<home>/.git`, a directory (not a git file pointing
  elsewhere, not bare), whose top level is the home. Its **identity** is
  the triple (repository id, real path of `.git`, device and inode of
  `.git`); the repository id is a random id Lens writes once into
  `.git/lens/format` next to the marker `lens.nerve_history.v1`.
- **History branch**: the branch Lens records on (`main` for a repository
  Lens creates, else the branch checked out at enrollment), stored in
  `.git/lens/branch`.
- **Eligible checkout**: `HEAD` is the symbolic ref
  `refs/heads/<history branch>`, and no merge, rebase, cherry-pick, revert,
  bisect or sequencer state exists (`MERGE_HEAD`, `CHERRY_PICK_HEAD`,
  `REVERT_HEAD`, `BISECT_LOG`, `rebase-merge/`, `rebase-apply/`,
  `sequencer/`). Its **checkout identity** is (repository identity, `HEAD`'s
  target ref, that ref's commit, operation state).
- **Index entry** of a path: every index row for it, each as (stage, mode,
  blob). Two entries are equal only when all rows match; a path with no rows
  has the empty entry. A **tree entry** is (mode, blob) at a commit, or none.
- **Page**: a file in the tracking set (section 2).
- **Version**: one commit on the history branch that changes exactly one
  page. Lens's captures and baselines are its only commits; commits made by
  anyone else are versions too, recorded as claims.
- **Lens's records**, all under `.git/lens/`: the marker and branch; the
  queue (`queue/`); operation evidence (`ops/`); the ledger
  (`ledger.jsonl`, one line per commit Lens made); kept entries (`held/`,
  `superseded/`); temporary files (`tmp/`).

## 1. The records

Python, host only (`lens/domains/projects/nerve_history.py`, not yet
written). The tests in section 15 call exactly these names.

```python
GIT_DIR = ".git"
DEFAULT_BRANCH = "main"
TRACKED_FOLDERS = ("plans", "docs", "reports", "templates")
MAX_PAGE_BYTES = 2 * 1024 * 1024
SETTLE_MS = 2000
IGNORED_BY_GIT = "ignored_by_git"   # inventory and capture only; classify cannot see it
EXCLUDE_BEGIN = "# lens-nerve-center:begin"
EXCLUDE_END = "# lens-nerve-center:end"

class Classification:          # classify(home, rel_path)
    tracked: bool
    reason: str | None         # one of EXCLUSION_REASONS when not tracked

class Writer:                  # Writer(kind, claim=None)
    kind: Literal["local_user", "unknown", "claimed"]
    claim: str | None          # claimed only: 1-64 characters, one line

CaptureState = Literal[
    "recorded",                # a commit holds these bytes (or this deletion) for this path
    "pending",                 # queued, waiting on a condition shown in reason
    "failed",                  # attempted, errored, still queued
    "partial",                 # committed, but the index still shows the earlier version staged
    "unknown",                 # interrupted; the evidence cannot decide; nothing done automatically
    "superseded",              # a newer version of the page reached history first; kept, not committed
    "held",                    # saved while the checkout was not eligible; kept, never committed by Lens
    "not_enrolled",
    "not_tracked",
]

class CaptureOutcome:
    state: CaptureState
    commit: str | None         # recorded and partial
    reason: str | None         # every state but recorded

class RepositoryState:         # a report; nothing is fixed
    repository: Literal["absent", "present", "invalid"]
    history_branch: str | None
    head_branch: str | None    # None when HEAD is detached
    detached: bool
    head_commit: str | None
    history_tip: str | None
    operation: str | None      # "merge", "rebase", "cherry-pick", "revert", "bisect"
    index_locked: bool
    staged_paths: list[str]    # index differs from HEAD, the actual checkout
    differs_from_history: list[str]   # tracked pages whose HEAD tree entry differs from the history tip's
    modified_pages: list[str]  # tracked pages whose file differs from the index
    unreadable_pages: list[str]   # from the observer's latest samples (Lens's records)
    interrupted: list[str]     # action ids or "enrollment" with operation evidence left over
    hooks: list[str]
    signing_configured: bool
    identity_configured: bool

class Inventory:
    state: Literal["not_enrolled", "enrolled", "enrollment_interrupted"]
    git_available: bool
    enclosing_repository: str | None
    linked_paths: list[str]    # the home or a tracked folder reached through a link
    repository: RepositoryState
    tracked: list[tuple[str, int, str]]       # (path, size, sha256)
    excluded: list[tuple[str, str]]           # (path, reason)
    truncated: bool
    digest: str                # binds everything above that enrollment relies on (section 4)

class SetUpResult:
    status: Literal["set_up", "refused"]
    reason: str | None

class EnrollResult:
    status: Literal["enrolled", "refused", "partial", "unknown"]
    reason: str | None
    baseline_commit: str | None
    deferred: list[str]        # pages left out of the baseline: a staged change

class HistoryEntry:
    commit: str
    parent: str | None         # first parent
    recorded_at: int           # committer time, ms (a git field: a claim unless in the ledger)
    claimed_at: int            # author time, ms (always a claim)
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
    state: Literal["pending", "failed", "partial", "unknown", "superseded", "held"]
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
`capture_save(home, rel_path, content, *, action_id, saved_at_ms, writer, runner)`
(`content=None` saves a deletion), `capture_pending(home, *, runner)`,
`finish_partial(home, action_id, *, confirmed, runner)`,
`observe(home, *, now_ms, runner, read_page=None)`,
`history(home, rel_path, *, runner, limit=50, before=None)`,
`diff(home, rel_path, commit, *, runner)`. Errors: `ForbiddenGitCommand`
(raised before any process starts), `GitFailed`, `HistoryRefused` (its text
is the user's sentence). Only `Exception` subclasses are turned into
outcomes; a process that dies (simulated by a `BaseException`) leaves its
evidence for the next run (section 5).

`GitRunner` is the only door to git and is injectable: `available`,
`argv(subcommand, *args, index_file=None, git_dir=None)`, `env(index_file=None)`,
`run(subcommand, *args, input=None, index_file=None, git_dir=None) -> bytes`.
`git_dir` may name only `<home>/.git` (the default) or a Lens temporary
sibling `<home>/.git.lens-tmp-*`; set-up, enrollment, capture and recovery
make every git call through the runner they are given.

Wire verbs (domain `projects`, strict, `extra="forbid"`):
`projects.nerve_history_inventory {project_id}`,
`projects.nerve_history_enroll {project_id, digest, confirmed}`,
`projects.nerve_history_state {project_id}`,
`projects.nerve_history_list {project_id, path, limit?, before?}`,
`projects.nerve_history_diff {project_id, path, commit}`,
`projects.nerve_history_capture_pending {project_id}`,
`projects.nerve_history_finish_partial {project_id, action_id, confirmed}`.
No wire verb captures a given path or content.

## 2. The tracking set

Positive. A path relative to the home is tracked only when all of these
hold, checked in this order:

1. It has exactly two segments, `<folder>/<name>`, with `<folder>` one of
   `plans`, `docs`, `reports`, `templates`.
2. `<name>` does not start with `.`.
3. `<name>` ends in `.md`.
4. `<name>` matches `^[a-z0-9][a-z0-9-]*\.md$` and is at most 128
   characters.
5. It is not `plans/index.md` (Lens generates it).
6. `lstat`: neither the home, its parent `projects/`, the `<folder>` nor
   the file is a symbolic link; the file is regular, has exactly one hard
   link and is at most `MAX_PAGE_BYTES`.
7. Its bytes are UTF-8 with no NUL.

Everything else is excluded, with the reason of the first rule it fails:
`outside_tracked_folders` (one segment, or a first segment that is not a
tracked folder), `nested` (a tracked folder, then three or more segments),
`hidden`, `not_markdown`, `name_rule`, `generated`, `link`, `not_regular`,
`hard_linked`, `too_large`, `not_text`. These are `EXCLUSION_REASONS`, in
that order. In addition, a page that a person's own ignore rules match (a
`.gitignore` anywhere in the home, or a line of `.git/info/exclude` outside
Lens's block, checked with `git check-ignore`) is excluded as
`ignored_by_git`: Lens never records it and never force-adds it. In a
folder that is not yet a repository, the inventory lists each `.gitignore`
(a hidden file, with its SHA-256 in the digest), and enrollment decides
which pages they ignore inside the temporary sibling, before the baseline;
those pages are left out and listed in `deferred`.

Lens never records anything else: `inbox/`, `artifacts/`, `logs/`,
`notes/`, `scripts/`, `ui/`, `sessions/`, `decisions/` and any other folder
(private records, agent drops, machine output, layout state); `.links.json`
and other top-level files; `plans/.index.json`; `plans/.comments/` (comment
data); `.lens-save-*` staging files; editor swap files; links; anything
outside the home. Commits people or agents make themselves may hold other
files; those are theirs.

The same bounds apply to history Lens reads (section 8): a historical entry
is shown as a page version only when its path passes rules 1 to 5, its mode
is `100644` or `100755`, its object is a blob, and its size is at most
`MAX_PAGE_BYTES`.

## 3. The repository and its ignore list

- Lens's commits go only to the history branch, and only from an eligible
  checkout. Lens never creates, deletes, renames, switches or resets a
  branch, never moves `HEAD`, and never rewrites, amends, rebases or squashes
  a commit.
- Lens writes an ignore block into `.git/info/exclude` at set-up and
  enrollment only, between `EXCLUDE_BEGIN` and `EXCLUDE_END`, keeping every
  other line. Not a `.gitignore`: that would itself be an untracked file
  outside the tracking set. The block:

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

  `git status` stays quiet about everything outside the tracking set. A
  page-like file left out for another reason still shows as untracked and
  the inventory says why. A person's `.gitignore` takes precedence (git's own
  rule) and is respected. Lens never deletes, moves or adds an excluded file.

## 4. Setting up and enrolling

Nothing creates a repository, writes the ignore block, makes a commit,
queues or records a capture, removes a lock, or creates, moves or deletes
`.git` as a side effect of opening a project, listing pages, reading a page,
reading the inventory or state, or reading history.

**Refusals common to set-up and enrollment**, each writing nothing: a parent
repository (any folder above the home with a `.git` entry, found by the
filesystem alone): "the project folder is inside another git repository:
<path>"; a link on the way to the home or a tracked folder that is a link:
"<path> is a link; Lens records only pages inside the project folder"; git
unavailable. Every Lens git call passes `--git-dir` and `--work-tree`
explicitly and sets `GIT_CEILING_DIRECTORIES` to the home's parent.

**New projects.** `set_up_new(home)` runs only as a named step of the
explicit project-creation action: everything is built in a temporary
sibling `<home>/.git.lens-tmp-<random>` (with `lens/enrolling` naming this
attempt), then published with one rename to `<home>/.git`. No commit and no
index: the branch is unborn until the first capture. It refuses when `.git`
exists.

**Existing projects** enroll deliberately:

1. `inventory(home)` is read-only. Its digest binds what the approval is
   about: the tracked pages with size and SHA-256 and the excluded entries
   with reasons; the repository identity, history branch candidate (the
   checked-out branch, or `main` for a new repository), its tip (or unborn),
   detachment and operation state; and the full index entry of every
   tracked page plus the list of other staged paths. Excluded entries are
   not descended into (an entry of the home that is not a tracked folder
   listed once as `outside_tracked_folders`, a folder inside a tracked
   folder once as `nested`, folders with a trailing `/`); `.git` and Lens's
   temporary siblings are never listed; at most 2,000 entries, else
   `truncated`.
2. `enroll(home, digest, confirmed=True)` is a local human action (C30
   facts). It refuses, writing nothing, when `confirmed` is not true, the
   inventory is truncated, a common refusal applies, history is already
   enrolled, a repository at the home is invalid, detached or mid-operation,
   `index.lock` is held, or a fresh inventory's digest differs: "the folder
   or its repository changed since the inventory; review it again". A new
   branch tip, a branch switch or new staging after the review all change
   the digest.
3. With no repository: as set-up, plus one baseline commit of exactly the
   inventoried pages (bytes matching the inventory, else refused) and an
   index holding exactly those pages, all inside the temporary sibling
   before the rename.
4. With a repository at the home: Lens writes `.git/lens/enrolling` (the
   approval digest, the branch and tip it binds) first, then the ignore
   block, then one baseline commit of the inventoried pages whose bytes
   differ from the tip through the publication procedure of section 5 (its
   failure model included; a page with a staged change is left out and
   listed in `deferred`), and last `.git/lens/format`. Earlier commits stay
   as they are.
5. The baseline's writer is `unknown`, its source `baseline`.

**Failure model.** A process that dies inside a new-repository enrollment
leaves only the temporary sibling, which is not a repository anyone uses:
the next inventory reports `enrollment_interrupted`, and the next confirmed
enrollment (fresh inventory, fresh approval) removes that sibling only if
its `lens/enrolling` names an attempt of this home, then starts again. A
process that dies inside an adoption leaves `.git/lens/enrolling` without
`format`: the inventory reports `enrollment_interrupted`, history stays not
enrolled, and only a fresh confirmed enrollment continues, recovering the
baseline's operation evidence exactly as section 5 recovers a capture (a
truthful `partial` or `unknown` when the evidence cannot decide).

## 5. Capture: the save comes first

A page save and its history are separate facts:

- **page saved**: the save door's outcome (C30 workspace route, or the
  project-document admission below);
- **history recorded**: a commit on the history branch holds exactly the
  bytes of that save (or that deletion) for that path, and the index entry
  for the path agrees;
- **capture not complete**: `pending`, `failed`, `partial`, `unknown`,
  `superseded` or `held`, always with its reason. A missing git, a busy
  repository, a staged change or a failed commit never loses or changes the
  page and never claims history.

### 5.1 The queue: atomic entries in per-page order

`capture_save(home, rel_path, content, action_id, saved_at_ms, writer)`:

1. Not enrolled: `not_enrolled`. Not in the tracking set (or
   `ignored_by_git`): `not_tracked`. Nothing written.
2. Record the save's **checkout identity** and **base**: the page's tree
   entry at the history tip when git is available, else the last entry
   Lens's ledger holds for the page. If the checkout is not eligible at the
   moment of the save (another branch, detached, mid-operation), the save is
   `held`: written to `.git/lens/held/` with its reason ("saved while branch
   other was checked out; Lens records on main only saves made on main") and
   never committed by Lens. Explicit saves never cross silently to another
   branch. If the held bytes are still on disk once the history branch is
   checked out again, the observer may record that disk content as an outside
   change (writer `unknown`); it is never recorded as this save.
3. Otherwise queue it as ONE file: `.git/lens/queue/<seq>.entry`, a JSON
   header line (sequence, action id, path, SHA-256 and size, or deletion,
   `saved_at_ms`, writer, source, checkout identity, base, attempts, last
   reason) followed by the exact bytes; written to `tmp/`, synced, renamed
   into place, folder synced. A reader sees a whole entry or none; a
   leftover temporary file is never an entry. `seq` is the next free number,
   taken by exclusive creation, so two writers never share one. If queuing
   fails: `failed`, "history could not be queued: <reason>"; the page stands.
4. Entries are captured per page in `seq` order: an entry is attempted only
   when no lower `seq` for the same page is still queued. Before committing,
   the page's tree entry at the tip must equal the entry's base, or the entry
   just recorded from the previous `seq` of the same page. Otherwise a newer
   version reached history first (someone committed the page), and the entry
   is `superseded`: moved to `.git/lens/superseded/`, shown in the history
   view, never committed over the newer version. An older save never becomes
   the tip after a newer one.

### 5.2 Preconditions (read-only)

The first that fails leaves the entry `pending` with its reason and changes
nothing in the repository: git available ("git is not available"); an
eligible checkout ("another branch is checked out: <name>", "HEAD is
detached", "a merge is in progress", and so on); no `index.lock` ("git is
busy: index.lock is held"); no branch ref lock ("history is busy"); the
page's tip entry is a regular page entry (`100644` or `100755` blob, or
none); and the **staged-change rule**: the page's index entry equals the
stage-0 row of its tip entry (same mode and blob), or both are empty. A
staged change to this page, a mode-only staged change, an added new page or a
conflict defers the capture: `pending`, "this page has a change staged in
git; commit or unstage it and history will catch up". Lens cannot keep a
same-page staged change meaning what its author meant once a newer version
is committed under it, so it waits; the index and `HEAD` are untouched.

### 5.3 Publication: index prepared first, ref second, index published third

1. **Build** the commit without touching the real index:
   `hash-object -w --no-filters --stdin` of the queued bytes; a private index
   under `tmp/` filled by `read-tree <tip>` (empty when unborn);
   `update-index --add --cacheinfo <mode>,<blob>,<path>` with the tip's mode
   for the page (so a tracked executable bit is kept) or `100644` for a new
   page, or `--force-remove` for a deletion; `write-tree`; `commit-tree
   --no-gpg-sign` with parent `<tip>` (none when unborn), the explicit
   author and committer of section 11, and the message and trailers below.
   Only unreachable objects exist so far.
2. **Lock**: create `.git/index.lock` exclusively. If it exists, the entry
   stays `pending`, busy. From here until step 6 Lens holds git's index lock,
   which keeps git commands that write the index (staging, committing,
   checking out, switching) from running.
3. **Re-check under the lock**: the checkout identity equals the one read
   at step 1 (same `HEAD` target, same branch ref value, same operation
   state, same repository identity), so a branch switch to the same tip is
   caught; and the page's FULL index entry (stage, mode, blob) still
   satisfies the staged-change rule. On any difference Lens removes the lock
   it just created and returns to 5.2.
4. **Prepare and record evidence**: copy `.git/index` (or an empty index
   when there is none) to `ops/<op>.index`, change only this page's row in
   the copy, write the copy's bytes into the held `index.lock` and sync it.
   Then write `ops/<op>.json` durably: repository identity, ref, old tip,
   new commit, path, action id, the old and new index entry, the queued
   bytes' SHA-256 or deletion, the SHA-256 of `.git/index` as read
   (`base_index`) and of the prepared bytes (`prepared_index`), phase
   `prepared`.
5. **Move the ref**: `update-ref -m "lens: capture <path>"
   refs/heads/<history branch> <new> <old>`, a compare-and-swap (the
   all-zero id when unborn). If it fails, Lens removes its lock and its
   evidence and returns to 5.2 (at most three rebuilds, then `pending`,
   "history moved during capture").
6. **Publish the index**: rename the held `index.lock` over `.git/index`
   and sync the folder.
7. **Close**: append the commit to `ledger.jsonl` (repository identity,
   ref, commit, parent, path, action id, SHA-256 or deletion, mode, writer,
   `saved_at_ms`), remove the queue entry and the operation evidence, and
   return `recorded`.

Every other index row is copied byte for byte. Lens removes only a lock it
created in this run, or (section 5.4) one whose bytes prove they are its
prepared index.

### 5.4 What survives a crash, and recovery

A process can die between any two steps. What is left, and what the next
`capture_pending` (or a capture, or the observer; never a read) does:

| Dies after | Left behind | Recovery |
|---|---|---|
| 1 build | queue entry; unreachable objects | the entry is captured afresh |
| 2 lock, before 4 | queue entry; an `index.lock` Lens cannot prove is its own | reported `pending`, busy; a person removes the lock, as after any git crash |
| 4 evidence | queue entry; evidence `prepared`; `index.lock` holding the prepared bytes; ref unchanged | if the lock's bytes hash to `prepared_index`, `.git/index` hashes to `base_index` and the ref is still the old tip, Lens removes its proven lock and evidence and captures afresh |
| 5 ref moved | as above, but the ref is the new commit: a real commit, and `.git/index` still holds the old page, which reads as a staged reversal | publish (step 6) only when the lock's bytes hash to `prepared_index`, `.git/index` hashes to `base_index`, the checkout is eligible on the same branch, the commit is reachable from the branch and the tip's entry for the page is still the new one; then close (step 7) |
| 6 published | queue entry; evidence; `.git/index` equal to the prepared bytes | close (step 7) |

When the conditions of row 5 do not all hold (a person removed the stale
lock, staged or committed since), Lens never publishes and never touches
the index:

- the page's index entry equals the NEW entry: the commit and index agree;
  close, `recorded`;
- the page's index entry equals the OLD entry exactly (stage, mode, blob):
  `partial`, "committed as <commit>; git's index still holds the earlier
  version of this page as staged"; only `finish_partial(home, action_id,
  confirmed=True)`, a local human action, completes it, by the steps 2, 3
  and 6 above with the old entry as the condition, never if it changed;
- the page's index entry is anything else: someone staged something newer;
  their staging is kept; close as `recorded` with that note;
- the commit is not reachable from the branch, or the evidence is missing,
  unreadable or for another repository identity: `unknown`, the evidence
  shown, nothing done.

Retry evidence is the operation evidence and the ledger, bound to the
repository identity, the ref, the path, the action id, the exact bytes (or
deletion) and the commit. A queued action is already recorded only when the
ledger holds that action with the same identity, ref, path and bytes, and
that commit is reachable from the branch. Commit messages and trailers are
never evidence, however many commits back: a trailer copied into someone
else's commit makes nothing recorded, and a recorded action stays recorded
after any number of later commits.

Capture records the bytes the save published, never a re-read of the file;
later disk content is a separate observed version (section 6).

Commit content: author as in section 11; author time `saved_at_ms`;
committer `Lens <lens@lens.invalid>` at capture time; one summary line and
the trailers `Lens-Source`, `Lens-Writer`, `Lens-Path` and `Lens-Action`,
for people reading `git log`; Lens itself never reads them back as proof.

**Relation to the Files save.** Bob ruled (2026-11-24) that Files may save
existing user-authored Markdown pages under `plans/`, `docs/` and `reports/`
of a project's verified home through a host-owned project-document
admission (in build on `fix/file-save-without-live-agent-20261124`). That
save is primary; capture follows it. The C30 rename is not compare-and-set
against other programs: a write another program made in the window before
the rename is replaced, is not in history, and history never claims
otherwise.

## 6. Outside changes and outside commits

The observer, for enrolled projects while Lens runs, takes samples of each
tracked page: `(checkout identity, size, mtime_ns, sha256)`, read with
`read_page` (an `OSError` means unreadable). A sample is valid only from an
eligible checkout; samples taken on another branch, detached or during an
operation are discarded, so conflict markers and other branches' trees are
never outside edits. A version is observed when two valid samples at least
`SETTLE_MS` apart are identical, with the same checkout identity, and differ
from the page's latest known version (its tip entry, or its newest queued
entry). The checkout identity is checked once more immediately before
enqueue; any change starts a new settle window. Switching to a different
tree and back with no edit records nothing.

- A page missing for the settle window is a deletion (queued with
  `content=None`); an empty file is an empty version, not a deletion; an
  unreadable page is neither: nothing is queued, and the state report lists
  it in `unreadable_pages`.
- An observed version is queued with writer `unknown`, source `observed`,
  and captured by section 5, staged-change rule included.
- The observer reads only tracked paths, writes only under `.git/lens/`,
  and is not run by any read.

Commits that people or agents make directly in the folder are part of
history: shown with their author as a claim (section 11), counted as the
tip for Lens's next capture, and never amended, reverted or overwritten. A
C29 restore is an outside change like any other.

## 7. What agents may do

- **Write pages through Lens's command.** The Nerve Center command, shipped
  later with the agent skill, writes the page and runs this capture with
  writer `claimed` and the agent's name as the claim, so the commit's author
  reads `<name> (claimed) <claimed@lens.invalid>`. The name is a claim.
- **Read with ordinary git**: `git log`, `git diff`, `git show`, `git blame`.
- **Commit directly** if they choose: such commits are part of history,
  shown with their author as claimed. They are not Lens's captures.

## 8. Reads

`history`, `diff`, `repository_state` and `inventory` are read-only. They
run only `rev-parse`, `symbolic-ref -q HEAD`, `log` (one path, on the
history branch), `merge-base --is-ancestor`, `cat-file -e`, `cat-file -t`,
`cat-file -s`, `ls-tree <commit> -- <path>`, `ls-files -s -- <paths>`,
`check-ignore -- <paths>`, `diff-files --name-only -- <paths>`, `diff-index
--cached --name-only HEAD --`, `diff --name-only <a> <b> -- <paths>` and
`diff --no-ext-diff --no-textconv --no-color --unified=3 <first parent or
empty tree> <commit> -- <path>` (commit to commit, never the index or
working tree), with `GIT_OPTIONAL_LOCKS=0`. They also read Lens's records
(never queued bytes) and the files under `.git` that state git's own
condition. They write nothing anywhere.

- `history` reads the history branch whatever is checked out. It refuses
  (`HistoryRefused`) a path failing rules 1 to 5, a `limit` outside 1 to
  100, and a `before` that is not a commit on the history branch; with
  `before` it lists older versions; `has_more` and `next_before` page on.
  Queued, partial, unknown, superseded and held entries are listed with
  their reasons.
- Not enrolled: `not_enrolled`, nothing created. Git unavailable or the
  repository invalid: `unavailable`, no entries, Lens's records listed; a
  version is never claimed.
- `diff` refuses a commit not reachable from the history branch or not
  changing the path, a version whose entry is not a regular page blob
  (`100644` or `100755`) or exceeds `MAX_PAGE_BYTES` on either side, and
  refuses when not enrolled or unavailable. The first version diffs against
  the empty tree. Output over 2 MiB is cut and `truncated`.
- `repository_state` reports staged paths against the actual checkout
  (`HEAD`), separately from how the checkout differs from the history
  branch; and a dirty tree, unreadable pages, a detached `HEAD`, another
  branch, an operation, a held `index.lock`, interrupted operations, hooks,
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
  `GIT_OPTIONAL_LOCKS=0`, `GIT_CEILING_DIRECTORIES=<home's parent>`,
  `GIT_INDEX_FILE` only for a file under `.git/lens/`, and `GIT_AUTHOR_*` and
  `GIT_COMMITTER_*` for `commit-tree`. No other `GIT_*` variable of the host
  passes. The `-c` overrides win over the repository's own config.
- Allowed: set-up and enrollment: `init`, `symbolic-ref HEAD
  refs/heads/<branch>`; capture: `hash-object -w --no-filters --stdin`,
  `read-tree` and `write-tree` (a private index only), `update-index --add
  --cacheinfo` and `update-index --force-remove` (a private index or a
  prepared copy, for one tracked path), `commit-tree --no-gpg-sign`,
  `update-ref -m <message> refs/heads/<history branch> <new> <old>`; reads as
  in section 8. Anything else raises `ForbiddenGitCommand` before a process
  starts: a caller-given `--git-dir`, `--work-tree` or `-C`; `update-index`
  naming a path outside the tracking set, or without an index file under
  `.git/lens/`; `update-ref -d` or another ref; and never `add`, `commit`,
  `status`, `checkout`, `switch`, `restore`, `reset`, `stash`, `rm`, `mv`,
  `clean`, `merge`, `rebase`, `cherry-pick`, `revert`, `am`, `apply`,
  `branch`, `tag`, `notes`, `gc`, `prune`, `repack`, `config`, `remote`,
  `fetch`, `pull`, `push`, `clone`, `worktree`.
- **Hooks**: Lens's own captures run with hooks disabled
  (`core.hooksPath=/dev/null`): a failing or slow hook never blocks or
  delays a capture. Hooks people install still run for their own commits.
- **Signing**: Lens's commits are unsigned (`--no-gpg-sign`) even when
  signing is configured; the state report says signing is configured.
- **Identity**: Lens passes author and committer explicitly and never reads
  `user.name` or `user.email`.
- Bounds: 4 s per call, 8 s per operation, 2 MiB of output; at most 256
  queued entries or 64 MiB per project (beyond: `failed`, "history queue is
  full"). One in-process lock per project for set-up, enrollment, capture,
  recovery and the observer; reads take none; across processes the ref
  compare-and-swap and git's index lock decide.

## 10. States Lens tolerates and reports

| Situation | Page | Capture | Lens does not |
|---|---|---|---|
| dirty tree | saved | recorded for this page only | include, stage or revert other files |
| another page staged | saved | recorded; that row copied unchanged | include or unstage it |
| this page staged, mode-only staged, added, or conflicted | saved | `pending`, staged-change reason | commit, or touch the index or `HEAD` |
| a commit to another page since the page was opened | saved | recorded on top of it | rewrite it |
| a commit to this page after the save was queued | saved | `superseded`, kept | commit the older save over it |
| saved while another branch or detached `HEAD` was checked out | saved | `held`, kept | record it on the history branch |
| branch switched after the save, before publication | saved | `pending` until the history branch is back | switch back |
| merge, rebase, cherry-pick, revert or bisect in progress | saved | `pending`, naming it | continue, abort or touch its state |
| `index.lock` or the branch ref lock held | saved | `pending`, busy | wait indefinitely or remove the lock |
| hooks, signing, no identity | saved | recorded, hooks off, unsigned, explicit identity | run them, sign, or read `user.*` |
| git not installed | saved | `pending` | claim a version |
| commit or ref update fails | saved | `failed`; queued | lose the page |
| crash after the ref moved | saved | recovered, or `partial` or `unknown` | publish over newer staging |
| folder inside a parent repository, or reached through a link | saved | not enrolled | run git there or change it |

## 11. Writer labels are claims

- `local_user`: the host performed the save from a local human action
  (Files' project-document admission, or a later Lens editor). Author
  `Local user <local-user@lens.invalid>`.
- `unknown`: observed versions and the baseline; author `Unknown writer
  <unknown@lens.invalid>`.
- `claimed`: an agent's save through the command, author `<name> (claimed)
  <claimed@lens.invalid>`; and any commit not in Lens's ledger, shown as
  `<its git author name> (claimed)` (`unknown` when the name is empty).

Whether Lens made a commit, and its `saved_at`, come only from Lens's
ledger. Git author names and emails, author and committer dates, commit
messages, trailers copied from Lens's own commits, a command-line name, file
names and header fields are claims: never proof that Lens made the save, who
wrote it or when, and never an authenticated person, a C35 runtime-link
identity, a comment recipient or a permission. History records who wrote a
version, never who wrote a line.

## 12. Neighbours

- **C29** ([file-version-recovery.md](./file-version-recovery.md)):
  unchanged. A restore stays a session action that yields a working-tree
  change; C29 makes no commit or ref, and C45 makes none as part of it. The
  observer may later record a restored page as a separate version.
- **C30** ([user-action-facts.md](./user-action-facts.md)): unchanged; no
  new fact field in Story 1.
- **C39** ([comment-threads.md](./comment-threads.md)) and **C40**
  ([comment-threads-ui.md](./comment-threads-ui.md)): unchanged; history
  never subscribes, adds a recipient or sends.
- **C35** ([project-runtime-link-port.md](./project-runtime-link-port.md)):
  unchanged and not widened.
- The two contracts numbered C44:
  [project-workspace-links.md](./project-workspace-links.md) (the home stays
  a host bookkeeping folder; C45 links nothing; its runner keeps that
  contract's read-safety rules and adds section 9's write rules for the
  home's own `.git` only) and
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
  history); pending, "saved <time> · history pending" with the reason;
  failed, "saved <time> · history not recorded"; partial, "saved <time> ·
  history needs you" (opens Finish); unknown, superseded and held, "saved
  <time> · not in history" with the reason; unavailable, "saved <time> ·
  history unavailable"; not enrolled, "saved <time>". Anything short of
  recorded never reads as recorded.
- The history view: Back to page; Lens's records with their reasons above
  the versions; versions newest first with time, writer label and summary;
  the selected version as a unified diff of this page. No per-line
  attribution and no "author" wording.
- At 630 to 740 px nothing is clipped and the page does not scroll
  sideways; a long diff line scrolls inside the diff box.
- Model (to be written): `src/ui/extensions/project-wiki/nerveHistoryModel.ts`
  with `historyByline(state)`, `historyEntryLabel(entry)`, `diffLines(diff)`.

## 14. Invariants

- **I1** Only the tracking set is ever recorded by Lens; pages ignored by
  git and pages reached through a link are not.
- **I2** Opening, listing, reading, inventory, state and history reads write
  nothing.
- **I3** Reads never capture, recover, drain the queue, remove a lock or
  touch the index.
- **I4** New-project set-up creates a plain repository with the ignore block,
  no commit and no index, only inside the creation action.
- **I5** Existing projects enroll only by a confirmed action matching a fresh
  inventory that binds the repository, branch, tip and staged state; the
  baseline is labelled `unknown`; `git status` is quiet afterwards.
- **I6** Set-up and enrollment refuse inside a parent repository or through
  a link, leaving everything byte-identical.
- **I7** A staged change to another page stays staged and out of Lens's
  commit; every other index row is copied unchanged.
- **I8** A staged change to the same page, mode-only included, defers the
  capture: page saved, no commit, index and `HEAD` untouched.
- **I9** A commit made outside Lens is kept as the parent of the next
  capture, never rewritten.
- **I10** A save made while another branch or a detached `HEAD` was checked
  out is held and never recorded on the history branch; a switch after the
  save, even to the same tip, makes the capture wait.
- **I11** During a merge, rebase, cherry-pick, revert or bisect, capture
  waits and touches nothing.
- **I12** A held `index.lock` or ref lock leaves the capture pending and the
  lock untouched.
- **I13** Lens's captures run without hooks, unsigned, with an explicit
  identity, and keep a tracked page's mode.
- **I14** The index is prepared and evidence recorded before the ref moves;
  after any crash the next run recovers only on proof, else reports
  `partial` or `unknown`, and never touches newer staging.
- **I15** Without git the page is kept, the capture is pending, and reads
  claim no version.
- **I16** Concurrent captures serialise; a moved tip is built on, never
  overwritten.
- **I17** Queue entries are atomic and captured in per-page order; an older
  save never becomes the tip after a newer version.
- **I18** Retry evidence is Lens's own, bound to repository, ref, path,
  action, bytes and commit; commit text is never evidence.
- **I19** The observer records only settled content seen from an eligible
  checkout; other trees and conflict markers are never versions; deletion,
  empty and unreadable are told apart.
- **I20** A save's capture records the published bytes, not later disk
  content.
- **I21** Only listed git subcommands run, in a scrubbed environment.
- **I22** Reads are scoped to one path and to the history branch, bounded,
  and show only regular page blobs within the size bound.
- **I23** Writer labels, dates and trailers in commits are claims; whether
  Lens made a save comes from its ledger.
- **I24** File version recovery and document history do not call each
  other.
- **I25** Document history never routes, subscribes or sends comments.
- **I26** Capture returns an outcome for every `Exception`; a failed queue
  write leaves no entry and the page saved.
- **I27** The state report describes the checkout and git's condition
  without changing anything; staged paths are reported against `HEAD`,
  apart from divergence from the history branch.
- **I28** The UI keeps the states apart and never says "author".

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
and the C29 guard run green now. Crashes are simulated by
`fx.SimulatedCrash`, a `BaseException` raised by a runner wrapper after a
git step completes.

| Fixture | Self-test (green now) | Rule tests |
|---|---|---|
| a parent repository with staged work | `test_fixture_parent_repository_has_staged_work` | `test_setup_and_enrollment_refuse_inside_a_parent_repository_and_leave_it_untouched` (I6) |
| a linked kind directory | `test_fixture_linked_kind_directory` | `test_a_linked_kind_directory_is_never_recorded_and_enrollment_refuses` (I1, I6) |
| a page ignored by git | `test_fixture_page_ignored_by_git` | `test_pages_ignored_by_git_are_not_recorded` (I1) |
| a staged change (another page, the same page, mode only) | `test_fixture_staged_change_is_staged`, `test_fixture_executable_page_and_mode_only_staging` | `test_capture_leaves_a_staged_change_to_another_page_staged_and_out_of_the_commit` (I7), `test_staged_change_to_the_same_page_defers_capture_and_touches_nothing`, `test_mode_only_staged_change_defers_capture` (I8) |
| a tracked executable page | `test_fixture_executable_page_and_mode_only_staging` | `test_tracked_executable_bit_is_preserved` (I13) |
| the unborn branch with no index | (set-up) | `test_first_capture_on_an_unborn_branch_with_no_index` (I4, I14) |
| a commit made outside Lens | `test_fixture_outside_commit_is_on_the_branch` | `test_commit_made_outside_lens_between_open_and_save_is_kept_as_parent` (I9), `test_queue_keeps_per_page_order_and_never_puts_an_older_save_on_top` (I17) |
| a copied trailer | `test_fixture_copied_trailer_commit` | `test_a_copied_trailer_is_not_evidence_of_a_recorded_save` (I18), `test_outside_commit_with_a_copied_trailer_is_a_claim` (I23) |
| more than 200 intervening commits | `test_fixture_many_intervening_commits` | `test_retry_evidence_survives_more_than_200_intervening_commits` (I18) |
| branch switched, same tip, or detached | `test_fixture_branch_switch_and_detach`, `test_fixture_runner_wrappers_fail_crash_and_move_the_tip` | `test_a_save_made_on_another_branch_is_held_not_recorded`, `test_branch_switch_to_the_same_tip_before_publication_defers` (I10) |
| a different tree checked out and back | `test_fixture_branch_switch_and_detach` | `test_switching_to_a_different_tree_and_back_records_nothing` (I19) |
| merge or rebase in progress | `test_fixture_merge_and_rebase_in_progress` | `test_capture_waits_during_a_merge_or_rebase_and_touches_nothing` (I11), `test_merge_conflict_bytes_are_not_outside_edits` (I19) |
| `index.lock` or ref lock held | `test_fixture_locks_block_git` | `test_held_index_or_ref_lock_leaves_capture_pending_and_the_lock_untouched` (I12), `test_reads_never_drain_pending_or_touch_locks` (I3) |
| hooks, signing, no identity | `test_fixture_hooks_signing_and_missing_identity_are_live` | `test_captures_run_without_hooks_unsigned_and_with_an_explicit_identity` (I13) |
| crash after the ref moved, then restart | `test_fixture_runner_wrappers_fail_crash_and_move_the_tip` | `test_crash_after_ref_update_is_recovered_on_restart_from_proof`, `test_crash_after_ref_update_with_later_staging_never_touches_it`, `test_finishing_a_partial_capture_is_explicit_and_conditional` (I14) |
| crash inside enrollment | `test_fixture_runner_wrappers_fail_crash_and_move_the_tip` | `test_interrupted_enrollment_is_reported_and_continued_only_by_enrolling_again` (I5, I14) |
| save success, commit failure | `test_fixture_runner_wrappers_fail_crash_and_move_the_tip` | `test_commit_failure_keeps_the_saved_page_and_reports_capture_failed`, `test_retry_after_failure_records_the_save_exactly_once` (I14, I18), `test_capture_never_raises_and_a_failed_queue_write_leaves_no_entry` (I26) |
| missing git | `test_fixture_missing_git_hides_git` | `test_missing_git_keeps_the_page_and_the_capture_pending`, `test_history_read_without_git_claims_nothing` (I15) |
| concurrent edits | `test_fixture_runner_wrappers_fail_crash_and_move_the_tip` | `test_concurrent_captures_in_one_project_serialise_and_lose_nothing`, `test_moved_tip_is_built_on_not_overwritten` (I16) |
| outside edits, deletion, empty and unreadable pages | `test_fixture_outside_write_sets_its_time` | `test_observer_records_one_settled_version_with_unknown_writer`, `test_deletion_is_not_confused_with_an_empty_or_unreadable_page` (I19), `test_save_capture_records_published_bytes_not_later_disk_bytes` (I20) |
| historical blobs out of bounds | `test_fixture_out_of_bounds_history` | `test_historical_blobs_are_bounded_by_path_type_and_size` (I22) |
| a dirty tree, staging against another checkout | `test_fixture_staged_change_is_staged` | `test_repository_state_reports_a_dirty_tree_without_fixing_it`, `test_staged_changes_are_reported_against_the_checkout_apart_from_divergence` (I27) |

The other rules: `test_fixture_tracking_cases_are_well_formed`,
`test_tracking_set_tracks_only_pages_and_templates` (I1),
`test_reads_on_unenrolled_home_create_and_change_nothing` (I2),
`test_new_project_setup_creates_a_plain_repository_without_a_commit` (I4),
`test_enrollment_requires_the_current_inventory_and_records_a_labelled_baseline`,
`test_enrollment_approval_binds_repository_branch_tip_and_staged_state`,
`test_status_is_quiet_after_enrollment_and_excluded_files_stay_untouched`,
`test_enrollment_adopts_a_repository_at_the_home_without_rewriting_it` (I5),
`test_git_runner_refuses_unlisted_commands_and_scrubs_the_environment` (I21),
`test_history_reads_are_path_and_branch_scoped_and_bounded` (I22),
`test_writer_labels_are_claims_not_identities` (I23),
`test_file_version_recovery_modules_do_not_reference_document_history` and
`test_document_history_does_not_reach_file_version_recovery` (I24),
`test_document_history_never_reaches_comment_routing` (I25), and in vitest
"C45 Story 1 history model" (I28).

Not expressible as a unit test, kept as review or acceptance checks: that
`local_user` is a human at this machine; a writer pausing longer than
`SETTLE_MS` mid-edit leaves an in-between version; an outside write lost in
the C30 rename window; a real power loss between a write and its sync (the
fixtures simulate a process death, not lost writes); two real Lens processes
and real concurrent git commands (simulated by a moved tip and held locks);
a stale lock that Lens cannot prove is its own needs a person; what people's
hooks do on their own commits; narrow-pane layout (checked in the app at 630
and 736 px on a disposable project, never Earl's real folder).

## 16. Silent-violation mode this kills

A history that records more than documents, runs git in the wrong
repository, repairs or creates things when someone only looks, commits a
person's staged work or turns it into a reversion, leaves a reversion staged
after a crash, records an older save over a newer version, takes a copied
trailer as proof, records another branch's tree as an edit, switches or
rewrites a branch, reports "saved" as "recorded", or turns a git author into
a person who then receives messages.

## 17. Later stories (out of scope here)

Sections and the home, typed blocks, templates as a feature, comment
suggestions, decision blocks (C43 stays the single decision authority), the
agents' command itself, and the inventory of existing records each need
their own proposal and review, under the plan's "Reviewer boundaries (Bob,
2026-11-24)".
