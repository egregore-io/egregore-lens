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
blocks and migration are later stories with their own reviews (see "Later
stories").

## 0. Decision: what owns this seam

Projects owns a new, separate seam: the local document history of a
project's own Lens folder. It is not the agent workspace, not file version
recovery ([file-version-recovery.md](./file-version-recovery.md), C29), and
not a backup of the data home. It changes no existing contract. Its
neighbours keep their rules (section 10).

Terms used below:

- **Home**: `<LENS_DATA_HOME>/projects/<project_id>/`, the folder
  `_ensure_project_internal_workspace` creates. It is a host bookkeeping
  folder and never a workspace
  ([project-workspace-links.md](./project-workspace-links.md), "Workspace
  resources").
- **Page**: a file in the tracking set (section 2).
- **History repository**: `<home>/.lens-history/`, a bare git repository.
  Its only branch is `refs/heads/history`, and `HEAD` points at it. A marker
  file `<home>/.lens-history/lens/format` holds `lens.nerve_history.v1`; a
  `.lens-history` without it is foreign and is never written.
- **Version**: one commit on `refs/heads/history` that changes exactly one
  page (the enrollment baseline, section 3, is the one commit that adds many).
- **Capture**: recording one version.
- **Writer label**: the recorded kind of writer of a version (section 9).

Why a bare repository addressed explicitly, rather than a `.git` in the
home: no git command an agent or tool runs anywhere under the home can
discover it, so it is never anyone's workspace; it has no index and no work
tree, so capture records known bytes and never stages, checks out or reads a
work tree; and nothing Lens does can touch another repository's index,
staged paths or locks.

## 1. The records

Python, host only (`lens/domains/projects/nerve_history.py`, not yet
written). The tests in section 13 call exactly these names.

```python
HISTORY_DIR = ".lens-history"
HISTORY_REF = "refs/heads/history"
TRACKED_FOLDERS = ("plans", "docs", "reports", "templates")
MAX_PAGE_BYTES = 2 * 1024 * 1024
SETTLE_MS = 2000

class Classification:          # classify(home, rel_path)
    tracked: bool
    reason: str | None         # one of EXCLUSION_REASONS when not tracked

class Writer:                  # Writer(kind, claim=None)
    kind: Literal["local_user", "unknown", "claimed"]
    claim: str | None          # claimed only: 1-64 characters, one line

class CaptureOutcome:
    state: Literal["recorded", "pending", "failed", "not_enrolled", "not_tracked"]
    commit: str | None         # recorded only
    reason: str | None         # pending, failed, not_enrolled, not_tracked

class Inventory:
    state: Literal["not_enrolled", "enrolled", "foreign"]
    git_available: bool
    enclosing_repository: str | None
    tracked: list[tuple[str, int, str]]       # (path, size, sha256)
    excluded: list[tuple[str, str]]           # (path, reason)
    truncated: bool
    digest: str                               # sha256 of the canonical lists

class HistoryEntry:
    commit: str
    parent: str | None
    recorded_at: int           # committer time, ms
    saved_at: int              # author time, ms
    source: Literal["save", "observed", "baseline", "unknown"]
    writer_kind: Literal["local_user", "unknown", "claimed"]
    writer_label: str
    summary: str
    recorded_by_lens: bool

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
    text: str                  # unified diff of this one path
    added: int
    removed: int
    truncated: bool
```

Functions: `classify(home, rel_path)`, `GitRunner(home, *, path_env=None)`,
`inventory(home, *, runner)`, `set_up_new(home, *, runner)`,
`enroll(home, *, digest, confirmed, runner)`,
`capture_save(home, rel_path, content, *, action_id, saved_at_ms, writer, runner)`,
`capture_pending(home, *, runner)`, `observe(home, *, now_ms, runner)`,
`history(home, rel_path, *, runner, limit=50, before=None)`,
`diff(home, rel_path, commit, *, runner)`. Errors: `ForbiddenGitCommand`
(raised before anything runs), `GitFailed` (a git call failed),
`HistoryRefused` (a read or enrollment request is refused; the text is the
user's sentence).

`GitRunner` is the only door to git and is injectable: `available`,
`argv(subcommand, *args)`, `env()`, and
`run(subcommand, *args, input=None, index_file=None) -> bytes`.

Wire verbs (domain `projects`, strict arguments, `extra="forbid"`), thin
wrappers that resolve the project's home:
`projects.nerve_history_inventory {project_id}`,
`projects.nerve_history_enroll {project_id, digest, confirmed}`,
`projects.nerve_history_list {project_id, path, limit?, before?}`,
`projects.nerve_history_diff {project_id, path, commit}`,
`projects.nerve_history_capture_pending {project_id}`. There is no wire verb
that captures a given path or content: capture is called by the host's own
save path and by the observer only.

## 2. The tracking set

Positive. A path relative to the home is tracked only when all of these
hold, checked in this order (string rules first, then `lstat`, then bytes):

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
`outside_tracked_folders` (rule 1: one segment, or a first segment that is
not a tracked folder), `nested` (rule 1: a tracked folder, then three or
more segments), `hidden`, `not_markdown`, `name_rule`, `generated`, `link`,
`not_regular`, `hard_linked`, `too_large`, `not_text` (rule 7). These are
`EXCLUSION_REASONS`, in that order.

So these are never in history: `inbox/`, `artifacts/`, `logs/`, `notes/`,
`scripts/`, `ui/`, `sessions/`, `decisions/` and any other folder (private
records, agent drops, machine output, layout state); top-level files such as
`.links.json`; `plans/.index.json`; `plans/.comments/`; the Files save
door's `.lens-save-*` staging files; editor swap files; links; anything
outside the home; any other project's home; the data home itself.

`templates/` is listed so a later story needs no change to this set; Story 1
creates no templates.

## 3. Setting up history

Nothing sets up history, makes a first commit, queues or records a capture,
removes a lock, or creates, moves or deletes `.lens-history` as a side
effect of opening a project, listing pages, reading a page, reading the
inventory or reading history.

**New projects.** `set_up_new(home)` runs only as a named step of the
explicit project-creation action, after the project row commits. It runs
`init --bare` into a temporary sibling (`<home>/.lens-history.tmp-<random>`),
`symbolic-ref HEAD refs/heads/history`, writes the marker, and publishes
the folder with one rename. No commit: the branch is unborn until the first
capture. If git is unavailable, or `.lens-history` exists, it refuses with
a reason, the project is still created, and history stays not enrolled.

**Existing projects** need a deliberate enrollment:

1. `inventory(home)` is read-only. It lists the tracked pages with size and
   SHA-256, the excluded paths with their reasons, whether git is available,
   and the enclosing repository: the nearest ancestor of the home, the home
   included, that has a `.git` entry, found by the filesystem alone (no git
   command runs in any other repository). Excluded entries are not
   descended into: an entry directly in the home that is not a tracked
   folder is listed once as `outside_tracked_folders` (`logs/`,
   `.links.json`), and a folder inside a tracked folder once as `nested`
   (`plans/.comments/`); a folder is written with a trailing `/`. Every
   other entry of a tracked folder is listed with its `classify` result.
   `.lens-history` and Lens's own
   temporary siblings are not listed. It lists at most 2,000 entries in all,
   else `truncated`. The digest covers both lists, sorted.
2. `enroll(home, digest, confirmed=True)` is a local human action (C30
   facts: intent, started, one terminal phase). It refuses, writing
   nothing, when: `confirmed` is not true; a fresh inventory's digest
   differs ("the folder changed since the inventory; review it again"); the
   inventory is truncated; there is an enclosing repository ("the project
   folder is inside another git repository: <path>"); `.lens-history`
   exists (enrolled, or foreign); git is unavailable.
3. On success it builds the repository in a temporary sibling, records ONE
   baseline commit holding exactly the inventoried pages with the bytes
   whose SHA-256 the inventory listed (a page that no longer matches
   refuses the whole enrollment), and publishes with one rename. The
   baseline's writer is `unknown` and its source `baseline`. A failure at
   any step removes the temporary sibling this call created and leaves the
   home as it was.

## 4. Capture: the save comes first

A page save and its history are separate facts, reported separately:

- **page saved**: the save door's own outcome (C30 workspace route, or the
  project-document admission below);
- **history recorded**: a commit on `refs/heads/history` holds exactly the
  bytes of that save for that path;
- **capture pending or failed**: the version is queued; `pending` waits on a
  condition (git unavailable, history busy, not yet run), `failed` was
  attempted and errored. Both stay queued and retryable.

A missing git, a busy history or a failed commit never loses or changes the
page and never claims history. The save result is never changed by capture,
and capture never raises for a history failure: it returns an outcome.

`capture_save(home, rel_path, content, action_id, saved_at_ms, writer)` is
called by the host after a save published (`saved` or `uncertain`):

1. Not enrolled: `not_enrolled`, nothing written. Not in the tracking set:
   `not_tracked`, nothing written.
2. Queue first: `<history>/lens/pending/<action_id>.json` (path, SHA-256,
   size, `saved_at_ms`, writer, source `save`, attempts, last reason) and
   `<action_id>.bytes` (the exact saved bytes), each written to a temporary
   file and renamed. If queuing fails: `failed`, "history could not be
   queued: <reason>".
3. Then one bounded attempt under the project's lock: git unavailable gives
   `pending` ("git is not available"); a held `refs/heads/history.lock` or
   `packed-refs.lock` gives `pending` ("history is busy"); otherwise
   `hash-object -w --stdin` of the queued bytes, a tree built in a private
   index file under `<history>/lens/tmp/` from the current tip with only
   this path changed, `commit-tree`, and
   `update-ref refs/heads/history <new> <old>`.
4. If the tip moved (the compare-and-swap failed) the tree is rebuilt on
   the new tip, at most three times, then `pending` ("history moved during
   capture"). Nothing is ever overwritten.
5. Success removes the queue entry and returns `recorded` with the commit.
   A git error returns `failed` with git's first error line and keeps the
   entry.

Capture records the bytes the save published, from the save request; it
never re-reads the page. If the page changed on disk after the save, that
later content is a separate observed version (section 5).

Idempotence: a queued `action_id` already recorded (a commit on
`refs/heads/history` carrying `Lens-Action: <action_id>`, found in at most
the last 200 commits that touch the path) is not recorded again; its queue
entry is removed. Content equal to the tip's blob for that path makes no
commit and returns `recorded` with the existing commit.

`capture_pending(home)` retries queued entries oldest first. It runs after
a later capture in the same project, after the observer, and on the
explicit user action `projects.nerve_history_capture_pending`; never from a
read.

Commit content: author name and email are the writer label (section 9)
with a `lens.invalid` address; author time is `saved_at_ms`; committer is
`Lens <lens@lens.invalid>` with the capture time; the message is one
summary line ("Saved in Lens", "Changed outside the editor", "Baseline at
enrollment") and the trailers `Lens-Source`, `Lens-Writer`, `Lens-Path`
and, for saves, `Lens-Action`.

**Relation to the Files save.** Bob ruled (2026-11-24) that Files may save
existing user-authored Markdown pages under `plans/`, `docs/` and
`reports/` of a project's verified home through a host-owned
project-document admission (in build on
`fix/file-save-without-live-agent-20261124`). That save is primary.
Capture follows its outcome and can be pending or fail without losing the
page. The C30 workspace rename is not compare-and-set against other
programs: a write another program made in the window before the rename is
replaced, is not in history, and history never claims otherwise.

## 5. Outside changes: the observer

For enrolled projects only, while Lens runs, the observer samples each
tracked page as `(size, mtime_ns, sha256)`. A version is observed when two
samples at least `SETTLE_MS` apart are identical and differ from the latest
known version of that path (its tip blob, or its newest queued capture).
Content that changes again before it settles is not a version: the observer
records versions, not every intermediate edit. A tracked page missing for
the settle window is observed as a deletion. An observed version is queued
with writer `unknown` and source `observed`, then captured as in section 4.

The observer reads only tracked paths (never `.lens-save-*` staging files),
writes only under `<history>/lens/`, and is not run by any read. After a
restart, its first sample starts a new settle window. `observe(home,
now_ms)` is one observer step with an injected clock.

## 6. Reads: history and diff

`history(home, rel_path, limit, before)` and `diff(home, rel_path, commit)`
are read-only. They run only `rev-parse --verify --quiet`, `log` (one path,
from `before` or the tip, `--max-count=limit+1`, NUL-separated fields),
`merge-base --is-ancestor`, `cat-file -e` and `diff --no-ext-diff
--no-textconv --no-color --unified=3 <parent or empty tree> <commit> --
<path>`, and read queue entry JSON (never the bytes). They write nothing:
no set-up, no capture, no queue drain, no lock removal, no file created,
moved or deleted, `GIT_OPTIONAL_LOCKS=0`.

- `rel_path` must pass tracking rules 1 to 5 (a deleted page's history
  stays readable). `limit` is 1 to 100, default 50.
- Not enrolled: state `not_enrolled`, no entries, nothing created.
- Git unavailable or the repository unreadable: state `unavailable`, no
  entries, the queued entries listed: a version is never claimed.
- `history` refuses (`HistoryRefused`) a path failing rules 1 to 5, a
  `limit` outside 1 to 100, and a `before` that is not a commit on
  `refs/heads/history`. With `before`, it lists the versions older than
  that commit. With `limit` entries and more behind them, `has_more` is
  true and `next_before` names the last entry.
- `diff` refuses a commit that is not reachable from `refs/heads/history`
  or does not change `rel_path`, and refuses when history is not enrolled
  or unavailable (`HistoryRefused`). The first version is diffed against
  the empty tree. Output over 2 MiB is cut and `truncated`.
- A commit without Lens trailers reads as source `unknown`, writer
  `unknown`, `recorded_by_lens` false.

## 7. Git safety

- Git is found on the given `PATH` and must resolve to an absolute path.
- Every call is a fixed argv, no shell: `git --git-dir=<home>/.lens-history
  --no-pager --no-optional-locks -c core.hooksPath=/dev/null -c
  commit.gpgSign=false -c core.fsmonitor=false -c protocol.allow=never -c
  gc.auto=0 -c core.autocrlf=false <subcommand> ...`, with `cwd` the
  history repository and stdin closed, except `hash-object -w --stdin`,
  which receives at most `MAX_PAGE_BYTES`.
- The environment is built from scratch: `PATH`, `LC_ALL=C`,
  `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`,
  `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`,
  `GIT_CEILING_DIRECTORIES=<home's parent>`, and `GIT_INDEX_FILE` only for
  capture's private index. No other `GIT_*` variable of the host passes.
- Allowed subcommands: set-up and enrollment `init --bare`, `symbolic-ref
  HEAD refs/heads/history`; capture `hash-object -w --stdin`, `read-tree`,
  `update-index --add --cacheinfo`, `update-index --force-remove`,
  `write-tree`, `commit-tree`, `update-ref refs/heads/history <new> <old>`
  (always with the old value, the all-zero id while the branch is unborn),
  `rev-parse`, `log`; reads as in section 6.
  Anything else, and any `--work-tree` or `update-ref -d`, raises
  `ForbiddenGitCommand` before a process starts. Never: `add`, `commit`,
  `checkout`, `reset`, `stash`, `rm`, `mv`, `gc`, `prune`, `repack`,
  `config`, `remote`, `fetch`, `pull`, `push`, `clone`, `worktree`.
- Bounds: 4 s per call, 8 s per operation, 2 MiB of output, at most 256
  queued entries or 64 MiB per project (beyond: `failed`, "history queue is
  full").
- Serialisation: one in-process lock per project for set-up, enrollment,
  capture and observing; reads take none. Across processes the ref
  compare-and-swap decides.
- Lens never creates, waits on indefinitely or removes a lock it did not
  take, never runs git in another repository, and never changes another
  repository's index, staged paths, refs or files.

## 8. Failure modes

| Situation | Page | History | What the user sees |
|---|---|---|---|
| git not installed | saved | `pending`, "git is not available" | saved, history pending |
| history lock held by another process | saved | `pending`, "history is busy"; lock untouched | saved, history pending |
| commit or ref update fails | saved | `failed`, git's first error line; queued | saved, history not recorded |
| queue cannot be written | saved | `failed`, "history could not be queued" | saved, history not recorded |
| tip moved during capture | saved | rebuilt on the new tip, else `pending` | as recorded or pending |
| page changed after the save | saved | the save's bytes recorded; the later content observed separately | two versions |
| repository unreadable or foreign | saved | reads `unavailable`; nothing written | history unavailable |
| home inside another repository | saved | enrollment refused | the reason, with that repository's path |

## 9. Writer labels are claims

- `local_user`: the host performed the save from a local human action
  (Files' project-document admission, or a later Lens editor). A host fact
  about the action, not an authenticated person.
- `unknown`: every observed version, the enrollment baseline, imports, and
  any commit without Lens trailers, unless the writer is independently
  proven (Story 1 proves none).
- `claimed`: reserved for later stories; the claim text is always shown as
  a claim ("neon (claimed)").

A git author name or email, a command-line `--who`, a file name and a
header field are claims. History never turns one into an authenticated
person, a C35 runtime-link identity, a comment recipient or a permission.
It records who wrote a version, never who wrote a line: there is no blame,
and the last writer is never called the author.

## 10. Neighbours

- **C29** ([file-version-recovery.md](./file-version-recovery.md)):
  unchanged. A restore stays a session action that yields a working-tree
  change. C45 creates no commit or ref as part of it, and C29 never writes
  `.lens-history`. If the restored file is a tracked page, the observer may
  later record it as a separate version labelled "Changed outside the
  editor".
- **C30** ([user-action-facts.md](./user-action-facts.md)): the save route
  and its facts are unchanged; C45 adds no fact field in Story 1. Section 4
  says how capture follows a save.
- **C39** ([comment-threads.md](./comment-threads.md)) and **C40**
  ([comment-threads-ui.md](./comment-threads-ui.md)): unchanged. C39 stays
  the single store of file threads and anchors shared with Files; C40 owns
  audience, admission, removal and receipts. History reads and writes no
  comment data and never subscribes, adds a recipient or sends. Offering a
  verified, currently linked writer as a named suggestion is a later C40
  proposal, never from git, never silent, never overriding a thread's
  choices.
- **C35** ([project-runtime-link-port.md](./project-runtime-link-port.md)):
  unchanged and not widened; no identity comes from history.
- The two contracts numbered C44:
  [project-workspace-links.md](./project-workspace-links.md) (the home
  stays a host bookkeeping folder, never a workspace; C45 links nothing and
  never runs git in a linked folder; its runner follows that contract's
  read-safety rules and adds the write rules of section 7 for
  `.lens-history` only) and
  [interactive-chat-elements.md](./interactive-chat-elements.md)
  (unrelated).
- **C43** ([action-board-decisions.md](./action-board-decisions.md)):
  untouched by Story 1.

## 11. The page in Lens (Story 1 UI)

- The history view is a mode of the existing project-document tab. Its
  params (`projectId`, `kind`, `slug`) and identity do not change, so old
  document links and tabs keep working. No new surface, rail band or tab
  kind.
- The byline: recorded, "updated <time of the latest version>" (opens
  history); pending, "saved <time> · history pending"; failed, "saved
  <time> · history not recorded"; unavailable, "saved <time> · history
  unavailable"; not enrolled, "saved <time>" with no history link. Pending
  or failed never reads as recorded.
- The history view: Back to page; queued entries (pending or failed, with
  the reason) above the recorded versions; versions newest first with
  time, writer label and summary; the selected version as a unified diff of
  this page only. No per-line attribution and no "author" wording.
- At 630 to 740 px pane widths nothing is clipped and the page does not
  scroll sideways; a long diff line scrolls inside the diff box.
- Model (to be written): `src/ui/extensions/project-wiki/nerveHistoryModel.ts`
  with `historyByline(state)`, `historyEntryLabel(entry)` and
  `diffLines(diff)`.

## 12. Invariants

- **I1** Only the tracking set is ever recorded; every other path is
  excluded with its reason.
- **I2** Opening, listing, reading, inventory and history reads write
  nothing.
- **I3** Reads never capture, drain the queue, remove a lock or touch
  `.lens-history` beyond reading.
- **I4** New-project set-up creates an empty repository and no commit, and
  only inside the creation action.
- **I5** Existing projects enroll only by a confirmed action matching a
  fresh inventory; the baseline is labelled `unknown`.
- **I6** Enrollment inside another repository is refused, and that
  repository is left byte-identical.
- **I7** Capture never reads, changes or commits another index's staged
  paths, including a stray index in `.lens-history`.
- **I8** A save whose commit fails stays saved; history says `failed`.
- **I9** A retried capture records a save exactly once.
- **I10** Without git the page is kept, the capture stays pending, and
  reads claim no version.
- **I11** A held history lock leaves the capture pending and the lock
  untouched.
- **I12** Concurrent captures in one project serialise; a moved tip is
  rebuilt on, never overwritten.
- **I13** The observer records one version per settled content, writer
  `unknown`.
- **I14** A save's capture records the published bytes, not later disk
  content.
- **I15** Only listed git subcommands run, in a scrubbed environment.
- **I16** Reads are scoped to one path and to commits reachable from
  `refs/heads/history`, and are bounded.
- **I17** Writer labels are recorded claims, never identities.
- **I18** File version recovery and document history do not call each
  other.
- **I19** Document history never routes, subscribes or sends comments.
- **I20** Capture returns an outcome; it never raises for a history
  failure.
- **I21** The UI keeps the three states apart and never says "author".

## 13. Required fixtures and tests (before any implementation)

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
lands, `.fails` comes off and they must pass as written. The fixture
self-tests and the C29 guard run green now (8 passed, 26 expected-fail;
vitest 4 expected-fail).

| Fixture Bob required | Test |
|---|---|
| unrelated staged work | `test_fixture_unrelated_staged_work_is_staged`, `test_fixture_stray_history_index_is_staged`, `test_enrollment_refuses_inside_another_repository_and_leaves_it_untouched` (I6), `test_capture_ignores_and_preserves_staged_work_in_the_history_repository` (I7) |
| concurrent edits | `test_fixture_runner_wrappers_fail_and_move_the_tip`, `test_concurrent_captures_in_one_project_serialise_and_lose_nothing`, `test_moved_tip_is_rebuilt_on_not_overwritten` (I12) |
| outside edits | `test_fixture_outside_write_sets_its_time`, `test_observer_records_one_settled_version_with_unknown_writer` (I13), `test_save_capture_records_published_bytes_not_later_disk_bytes` (I14) |
| missing git | `test_fixture_missing_git_hides_git`, `test_missing_git_keeps_the_page_and_the_capture_pending`, `test_history_read_without_git_claims_nothing` (I10) |
| busy git (lock held) | `test_fixture_busy_lock_is_held`, `test_held_history_lock_leaves_capture_pending_and_the_lock_untouched` (I11) |
| save success, commit failure | `test_fixture_runner_wrappers_fail_and_move_the_tip`, `test_commit_failure_keeps_the_saved_page_and_reports_capture_failed` (I8), `test_retry_after_failure_records_the_save_exactly_once` (I9), `test_capture_never_raises_for_history_failures` (I20) |

The other rules: `test_fixture_tracking_cases_are_well_formed`,
`test_tracking_set_tracks_only_pages_and_templates` (I1),
`test_reads_on_unenrolled_home_create_and_change_nothing` (I2),
`test_reads_never_drain_pending_or_touch_locks` (I3),
`test_new_project_setup_creates_empty_history_without_a_commit` (I4),
`test_enrollment_requires_the_current_inventory_and_records_a_labelled_baseline` (I5),
`test_git_runner_refuses_unlisted_commands_and_scrubs_the_environment` (I15),
`test_history_reads_are_path_and_revision_scoped_and_bounded` (I16),
`test_writer_labels_are_recorded_claims_not_identities` (I17),
`test_file_version_recovery_modules_do_not_reference_document_history` and
`test_document_history_does_not_reach_file_version_recovery` (I18),
`test_document_history_never_reaches_comment_routing` (I19),
`test_capture_never_raises_for_history_failures` (I20), and in vitest
"C45 Story 1 history model" (I21).

Not expressible as a unit test, kept as review or acceptance checks: that
`local_user` is a human at this machine (the host knows its own action, not
the person); a writer that pauses longer than `SETTLE_MS` mid-edit leaves
an intermediate version; an outside write lost in the C30 rename window
cannot be detected; two real Lens processes (tested by a simulated tip
move); narrow-pane layout (checked in the app at 630 and 736 px on a
disposable project, never Earl's real folder).

## 14. Silent-violation mode this kills

A history that quietly records more than documents (logs, private records,
staged work), runs git in the wrong repository, repairs or creates things
when someone only looks, reports "saved" as "recorded", or turns a git
author into a person who then receives messages.

## 15. Later stories (out of scope here)

Sections and the home, typed blocks, templates as a feature, comment
suggestions, decision blocks (C43 stays the single decision authority) and
the inventory of existing records each need their own proposal and review,
under the plan's "Reviewer boundaries (Bob, 2026-11-24)".
