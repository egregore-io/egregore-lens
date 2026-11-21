# Project manager designation

Status: In build. Backend storage and trusted verbs; no UI or plugin door.
Owner: Projects (storage, verbs, the runtime-link delete integration).
Providers own eligibility: which of their link kinds can be a project manager
and whether a candidate resolves now.
Registry: [00-index.md](./00-index.md) (row C41)
Plan: `internal/plans/2026-11-21-project-pm-agent-trisha.md` (body and
Amendment 1; Amendment 1 wins where they differ). This note covers slice (1),
the isolated backend.

A project can designate one of its runtime links ([C35](./project-runtime-link-port.md))
as its project manager (PM). Core stores a generic reference to a link of the
project: its row id and identity `(kind, source, target_id)`. Core never
names a provider, a link kind or a Gateway.

## Storage

Table `project_manager` in the Lens store (`cache/ui-cache.sqlite3`), one row
per project (`project_id` primary key), created by
`lens/stores/project_manager_schema.py` through
`lens.stores.additive_schema.ensure_steps`. It is non-rebuildable product
data, in the same file as `projects` and `project_runtime_links` so a link
delete and the designation change it causes commit together.

| Column | Meaning |
|---|---|
| `policy` | `auto`, `explicit` or `cleared` |
| `link_row_id`, `link_kind`, `link_source`, `link_target_id` | the stored reference: the selected link's row id and the identity it had when selected (all four or none) |
| `evidence_observed_at`, `evidence_source` | the host's preflight evidence for the stored reference (present exactly when a reference is) |
| `revision` | monotonic, starts at 1, bumps by one on every change |
| `promoted_from_row_id`, `promoted_at` | the removed link whose deletion promoted the stored reference (both or neither, only beside a reference) |
| `updated_at` | time of the last change |

Table checks: `cleared` never holds a reference; a promotion record never
stands without a reference; `revision >= 1`.

- A project without a row reads as `auto`, no reference, revision 0.
  Existing projects are not backfilled.
- Migration: additive, one `BEGIN IMMEDIATE` transaction that commits or
  rolls back completely, a read-only no-op when current. Existing rows keep
  their ids and bytes.
- The connector enforces no foreign keys. Project and link membership is
  checked in code inside each write transaction.
- Session cache cleanup never touches the table.

## Terms

- **Association order** of a project's links: `(created_at, id)` ascending.
  A duplicate add or a metadata or role edit keeps a link's `id` and
  `created_at` (C35 duplicate rule), so it never reorders.
- **Link set**: the set of ids of ALL runtime-link rows of the project, of
  every kind, stamped, unstamped or legacy. It is compared as a set: order
  does not matter, a duplicate id is invalid input. Any add or remove of any
  link of the project between capture and commit makes a capture stale.
- **Agent links of a kind**: core does not know which kinds can be a PM. The
  host validates the candidate through the provider and the candidate's
  `kind` is the kind that counts: "first link" and "next link" are computed
  over the project's links of exactly that kind.
- **Status** (derived on read, never stored): `set` (the stored link row
  exists in this project with the stored identity), `unset` (no stored
  reference) or `dangling` (a stored reference whose row is gone or whose
  identity changed). A read never repairs a dangling reference.

## Verbs (trusted Projects host only)

Wire domain `projects`. These are not part of the scoped provider door of
C35: no `runtimeLinks.write` declaration grants them and no plugin receives
them.

| Wire | Input | Result |
|---|---|---|
| `projects.project_manager_get` | `{project_id}` | `ProjectManagerState` |
| `projects.project_manager_initialise` | `{project_id, expected, candidate?}` | `ProjectManagerWriteResult` |
| `projects.project_manager_set` | `{project_id, expected, candidate}` | `ProjectManagerWriteResult` |
| `projects.project_manager_clear` | `{project_id, expected}` | `ProjectManagerWriteResult` |
| `projects.project_manager_reset_to_auto` | `{project_id, expected}` | `ProjectManagerWriteResult` |

```
expected:  { designation_revision: int >= 0,      // what the caller saw; 0 = no row
             link_set: [link_row_id, ...] }       // the link set the caller saw
candidate: { link_row_id, kind, source, target_id,
             evidence: { observed_at: int epoch ms, source } }   // host-validated
ProjectManagerState: { project_id, policy, revision, status,
  link: {link_row_id, kind, source, target_id} | null,
  evidence: {observed_at, source} | null,
  promoted_from_row_id | null, promoted_at (ms) | null, updated_at (ms) | null,
  link_set: [link_row_id, ...] }                  // association order
ProjectManagerWriteResult: { status, code | null, message, state }
```

Input is validated before any transaction and a malformed request raises:
`designation_revision` and `observed_at` are strict integers
(`0 <= observed_at <= 2^53 - 1`); link ids are 1 to 128 characters with no
control characters and no surrounding whitespace, taken exactly; at most
4096 link set entries; `kind` follows the C35 token rule; `source`,
`target_id` and `evidence.source` follow the C35 locator rule and are never
normalised. `set` without a candidate raises. An unknown project raises
`project not found`.

`get` reads one snapshot and never selects, promotes, repairs or writes. A
project without a row reads `{policy: "auto", revision: 0, status: "unset"}`.

Every write runs in ONE `BEGIN IMMEDIATE` transaction that re-checks, in
order: the project exists; `expected.designation_revision` equals the stored
revision (`stale_revision`); `expected.link_set` equals the current link set
(`stale_link_set`); then the verb's rule. A candidate matches only a link row
of THIS project with exactly its `kind`, `source` and `target_id`, and only
when `evidence.source` equals that link's `source` (no different-source
candidate); otherwise `candidate_mismatch`. Nothing in the transaction calls
JavaScript or the network or waits for a roster.

| Verb | Rule | Outcomes |
|---|---|---|
| initialise | Applies only to `auto` with no stored reference. Stores the candidate, policy `auto`, only if it is the FIRST link of its kind in association order. | `committed`; `unchanged`/`not_initialisable` (cleared, explicit or a stored reference); `unavailable`/`no_candidate`; `unavailable`/`not_first_link` (no skip to a later link); conflicts |
| set | Stores the candidate, policy `explicit`. | `committed`; `unchanged`/`already_current`; conflicts |
| clear | Stores `cleared` with no reference. Initialisation never overrides it; it stays cleared across reads and restarts. | `committed`; `unchanged`/`already_current`; stale conflicts |
| reset_to_auto | Stores `auto` with no reference; unset until initialised again. | `committed`; `unchanged`/`already_current` (also for a project without a row, which stays without one); stale conflicts |

- `committed` writes once, bumps `revision` by exactly one, clears any
  promotion record and stores the candidate's evidence. `unchanged`,
  `unavailable` and `conflict` write nothing and emit nothing.
- Every result carries `state`, the current designation read in the same
  transaction, so a conflict hands back the current revision and link set.
  A stale capture never overwrites a concurrent set or clear: of two writers
  holding the same capture, one commits and the other gets `stale_revision`.
- Evidence records that eligibility was observed at preflight (when, and
  under which source). It is not a claim that the target is live at commit.
- Once selected, nothing but these verbs and a link removal changes the
  reference: offline, disconnect or a source switch leave it in place.
- A committed write emits one `projects_changed` after commit:
  `{id, project_manager: {change: "initialised" | "set" | "cleared" |
  "reset_to_auto", revision}}`. `projects.updated_at` is not touched.

## Not covered (this slice)

- The delete integration and runtime types (following commits).
- Any UI, the provider preflight, a plugin-facing PM door or manifest kind.
- Copying the PM into new comment-thread recipients (deferred to its own
  boundary), sending and launching.
- Setting any live project's PM.

## Enforcement

- Schema: `lens/stores/project_manager_schema.py`, ensured from
  `lens/stores/scaffold_cache.py` `_connect_ui_cache_db`; tests
  `lens/stores/tests/test_project_manager_schema.py` (fresh store, upgrade of
  a store from the previous schema with byte-identical rows, rerun no-op,
  reopen, mid-migration failure rollback, concurrent first open, table
  checks, session cleanup).
- Verbs: `lens/domains/projects/project_manager.py` (`_apply` holds the one
  transaction, `_expected_conflict`, `_matching_link`, `_first_of_kind`,
  `_write`), wires in `lens/domains/projects/service.py`, shapes in
  `lens/schemas/projects.py`; tests
  `lens/domains/projects/tests/test_project_manager.py`.
