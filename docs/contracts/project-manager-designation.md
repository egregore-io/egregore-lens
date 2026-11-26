# Project manager designation

Status: Implemented in source. Projects owns the dashboard control and
Action Board consumes the designation through the comment delivery host.
Owner: Projects (storage, verbs, the runtime-link delete integration).
Providers declare which of their link kinds can be a project manager.
Registry: [00-index.md](./00-index.md) (row C41)
Plan: `internal/plans/2026-11-21-project-pm-agent-trisha.md` (body and
Amendment 1; Amendment 1 wins where they differ).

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
| `vacated_from_row_id`, `vacated_at` | the link removal that left the designation without a reference because no valid promotion was supplied (both or neither, only with no reference and never with `cleared`) |
| `removal_history_unknown` | 1 when the row was written before this store recorded vacating removals (set by the migration on every pre-existing row), 0 for every row the application writes |

Table checks: `cleared` never holds a reference; a promotion record never
stands without a reference; a vacated record never stands beside a reference
or with `cleared`; `revision >= 1`.

The vacated pair tells "a link removal left this unset" (which cannot be
initialised, see Verbs) apart from "never initialised or reset to auto"
(which can). It is added by two `column` steps after the `CREATE TABLE`, so a
fresh store and an upgraded store end with the same table definition; SQLite
checks the column constraints against existing rows, which hold `NULL`.

An `auto` row with no reference written before the vacated pair existed is
ambiguous: a reset and a removal without promotion left it the same way. The
upgrade therefore records what it knows and nothing more. A third `column`
step adds `removal_history_unknown INTEGER NOT NULL DEFAULT 1 CHECK (IN (0,
1))`: the `ADD COLUMN` default sets 1 on every pre-existing row inside the
migration transaction, the step never runs again once the column exists, and
every application write states 0, so rows written after the upgrade are never
marked again. The unknown removed link and time stay `NULL` (no history is
invented) and nothing is inferred from the revision. Such a row reads
`reset_required` (see Terms) and is not initialisable until an explicit
`reset_to_auto`, `set` or `clear`. A store that already had the vacated pair
but not this column is marked the same way, conservatively.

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
- **Eligible scope** (`expected.eligible_kinds`): core does not know which
  kinds can be a PM and names none. The trusted host asserts, per call, the
  link kinds that are PM-eligible: 1 to 16 unique C35 kind tokens; their
  order has no selection meaning. "Eligible links" are the project's links
  of those kinds, on every source, in association order.
  - It is a trusted per-call ASSERTION, not an independently verified
    registry-version check. Python compares the revision and the full link
    set and checks identities and membership in the scope; it cannot see a
    declaration. It is never persisted, and an existing designation is never
    recomputed from it, on read or when a declaration changes.
  - Declaration: `eligible_kinds` is an explicit trusted-host PM-eligibility
    capture. It is NOT derived from `fleet.kinds` (which declares Fleet
    display membership, not PM eligibility) or from any integration
    category. An integration declares an optional `projectManagerKind`
    in its manifest, validated as a C35 kind token. Nexus declares
    `nexus-agent`. The kernel exposes the declared kind to Projects with
    a capture of the current activation and binding. The dashboard checks
    the capture and registration when dispatching an explicit choice.
    Plugins receive no PM write verb.
- **Initialisable** (derived on read, never stored): true for a project
  without a row (never initialised) and for `auto` with no reference, no
  vacated record and a known removal history (reset to auto by this store);
  false otherwise. Failed attempts write nothing, so they never consume the
  opportunity; a removal that vacated the designation ends it until an
  explicit `reset_to_auto`.
- **Reset required** (derived on read, never stored): an `auto` row with no
  reference and no vacated record whose `removal_history_unknown` is 1 (an
  upgraded row that may have been left unset by a removal). It is not
  initialisable; `reset_to_auto` (a real commit), `set` and `clear` leave
  it.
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
             link_set: [link_row_id, ...],        // the link set the caller saw
             eligible_kinds?: [kind, ...] }       // trusted scope assertion; required by
                                                  // initialise, set and promotion
candidate: { link_row_id, kind, source, target_id,
             evidence: { observed_at: int epoch ms, source } }   // host-validated
ProjectManagerState: { project_id, policy, revision, status,
  link: {link_row_id, kind, source, target_id} | null,
  evidence: {observed_at, source} | null,
  promoted_from_row_id | null, promoted_at (ms) | null, updated_at (ms) | null,
  vacated_from_row_id | null, vacated_at (ms) | null, initialisable: bool,
  reset_required: bool,
  link_set: [link_row_id, ...] }                  // association order
ProjectManagerWriteResult: { status, code | null, message, state }
```

Input is validated before any transaction and a malformed request raises:
`designation_revision` and `observed_at` are strict integers
(`0 <= observed_at <= 2^53 - 1`); link ids are 1 to 128 characters with no
control characters and no surrounding whitespace, taken exactly; at most
4096 link set entries; `kind` follows the C35 token rule; `source`,
`target_id` and `evidence.source` follow the C35 locator rule and are never
normalised. `initialise` and `set` without `eligible_kinds`, with an empty,
oversized (more than 16), duplicated or malformed one, or with a candidate
whose kind is not in it, raise; `clear` and `reset_to_auto` ignore it. `set`
without a candidate raises. An unknown project raises `project not found`.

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
| initialise | Applies only while initialisable. Stores the candidate, policy `auto`, only if it is the FIRST eligible link (across all declared kinds and sources) in association order. | `committed`; `unchanged`/`not_initialisable` (cleared, explicit, a stored reference, or vacated by a removal); `unavailable`/`no_candidate`; `unavailable`/`not_first_link` (no skip to a later link, including when the first eligible link is on another source); conflicts |
| set | Stores the candidate (its kind must be in scope), policy `explicit`. Never forbidden by state, including after a vacating removal. | `committed`; `unchanged`/`already_current`; conflicts |
| clear | Stores `cleared` with no reference. Initialisation never overrides it; it stays cleared across reads and restarts. | `committed`; `unchanged`/`already_current`; stale conflicts |
| reset_to_auto | Stores `auto` with no reference and no vacated record: the explicit action that reopens initialisation. From `auto` + unset + vacated it is a real commit (record cleared, revision bumped). | `committed`; `unchanged`/`already_current` only when already initialisable (also for a project without a row, which stays without one); stale conflicts |

- `committed` writes once, bumps `revision` by exactly one, clears any
  promotion and vacated record and stores the candidate's evidence. `unchanged`,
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

## Link removal

Both C35 remove paths (trusted `projects.remove_project_runtime_link` and
scoped `projects.remove_scoped_project_runtime_link`) converge on
`crud._delete_runtime_link`, and the designation is integrated there once:
inside the delete's `BEGIN IMMEDIATE`, after the row is found under the
existing owner and not-found rules and before it is deleted,
`project_manager.apply_runtime_link_removal` runs.

- The trusted remove takes an optional `promotion: {expected, candidate}`
  (the shapes above; `expected.eligible_kinds` is required), supplied by the
  trusted host. The scoped remove arguments have no such field (an extra key
  is ignored), and `_delete_runtime_link` refuses an owner together with
  promotion evidence.
- Malformed promotion input raises before the transaction and nothing is
  deleted: bounds as above, a missing or malformed `eligible_kinds`, or a
  candidate whose kind is outside it. Well-formed evidence that does not
  hold never refuses the delete.
- Removing the stored reference's link (on either path):
  - with valid evidence, the candidate is promoted: policy unchanged,
    reference and evidence replaced, `promoted_from_row_id` = the removed
    link, `promoted_at` = now, revision + 1. Valid means: `expected` holds
    (revision, and the link set as the caller saw it, including the link
    being removed); the captured `eligible_kinds` include the stored
    designation's kind; the candidate matches a link of this project exactly
    (identity, and evidence observed under its own source); its source is
    the stored designation's source (automatic promotion preserves the
    source; evidence matching the candidate's own source is necessary but
    not sufficient); and it is exactly **R[0]**, the first REMAINING link of
    any captured eligible kind on the stored source in association order,
    earlier rows included. Removing an explicit PM that is last therefore
    promotes an earlier remaining eligible link. Links on another source are
    never successors and do not block one.
  - otherwise (no evidence, any candidate other than R[0], a scope that does
    not cover the stored kind, another source, a stale capture, a mismatch,
    a scoped delete) the delete commits and the reference, evidence and
    promotion record are cleared, the policy is kept and the removal is
    recorded (`vacated_from_row_id` = the removed link, `vacated_at` = now):
    the project manager is UNSET, never a guessed successor, with no skip
    and no fallback. `explicit` or `auto` with no reference stays distinct
    from `cleared`. A vacated designation is not initialisable: no later
    read, reconnect or `initialise` re-selects; only `set`, `clear` or an
    explicit `reset_to_auto` (a real commit) moves on.
- Removing any other link, on either path, or any link while the
  designation is `cleared`, unset (including vacated) or absent, changes
  nothing and bumps nothing. The scoped path vacates only when it removed
  the stored PM link.
- The C39 reply-capability proof runs after the row is found and before
  this step, and the revocation of the link's capabilities after it, all in
  the same transaction: a refused proof means no designation change, and a
  failed delete rolls back the promotion and the revocation together.
- The delete and the designation change commit or roll back together.
  Exactly one `projects_changed` is emitted after commit, as before,
  extended with `project_manager: {change: "promoted" | "unset", revision}`
  only when the designation changed. The result shapes (`ProjectDetail`,
  the scoped receipt) are unchanged; the host reads the new state with `get`.
- Delete then re-add does not resurrect a reference: the re-added link is a
  new row id, so the stored `link_row_id` no longer matches. After an
  integrated delete the designation is unset and vacated; after a removal
  that bypassed the integration it reads `dangling`. Nothing re-attaches it
  on read. After an explicit `reset_to_auto`, `initialise` follows the
  first-eligible-link rule, where a re-added link is the newest.

## Runtime

`runtime.projects` (the kernel `LensRuntimeContract`, not a plugin `ctx`):

| Method | Wire |
|---|---|
| `getManager(projectId)` → `ProjectManagerState` | `projects.project_manager_get` |
| `initialiseManager(projectId, scopedExpected, candidate?)` → `ProjectManagerWriteResult` | `projects.project_manager_initialise` |
| `setManager(projectId, scopedExpected, candidate)` | `projects.project_manager_set` |
| `clearManager(projectId, expected)` | `projects.project_manager_clear` |
| `resetManagerToAuto(projectId, expected)` | `projects.project_manager_reset_to_auto` |
| `removeRuntimeLink(projectId, linkId, {promotion?})` → `ProjectDetail` | `projects.remove_project_runtime_link` |

- Types in `src/runtime/implementations/tauriDomains.ts`, re-exported from
  `src/runtime/types/projects.ts`: `ProjectManagerState`,
  `ProjectManagerWriteResult` (a discriminated union on `status`; the
  `unchanged`, `unavailable` and `conflict` members carry their typed `code`,
  `message` and `state`), `ProjectManagerExpected`,
  `ProjectManagerScopedExpected` (an `expected` that carries
  `eligible_kinds`, required by `initialiseManager`, `setManager` and
  `ProjectManagerPromotion`), `ProjectManagerCandidate`,
  `ProjectManagerEvidence`, `ProjectManagerPromotion`,
  `ProjectManagerChange` (the event fragment). `ProjectManagerState` carries
  `vacated_from_row_id`, `vacated_at`, `initialisable` and
  `reset_required`.
- Bindings rebuild the arguments from the known fields only, so extra
  properties never reach the backend; `candidate` and `promotion` are sent
  only when given, and `eligible_kinds` only by initialise, set and
  promotion (clear and reset never send one). `removeScopedRuntimeLink` is
  unchanged and has no promotion parameter. Callers pass the trusted
  host's captured scope.
- Results are normalised: absent optional fields become `null` and
  `link_set` an array; a committed result is `{status, state}`. A status,
  code, policy, derived status, revision or a non-boolean `initialisable`
  outside the contract throws instead of being guessed.
- The test runtime marks `projects` unsupported as a whole, so it needs no
  entry.

## Project page and comment defaults

The Overview marks the designated agent’s row with a PM badge. The Fleet
Agents list in the Projects rail puts that row first and preserves the stored
order of the other agents. The row menu offers “Make PM” for eligible linked
agents and “Remove as PM” for the current designation, using the runtime-link
row id. The source
and target id are captured from that row, including for an offline agent.
Setting or clearing uses the current revision and full link set. An unlink
that vacated the designation, or a dangling stored reference, shows a stale
PM mark with a clear action inside the Agents list. Re-linking an agent creates a new row and
requires a new selection.

For Action Board comments the current PM supplies a visible recipient
default and a one-click action on a saved comment. The picker and send
behavior are defined in [C40](./comment-threads-ui.md#sending-to-an-agent).

## Enforcement

- Schema: `lens/stores/project_manager_schema.py`, ensured from
  `lens/stores/scaffold_cache.py` `_connect_ui_cache_db`; tests
  `lens/stores/tests/test_project_manager_schema.py` (fresh store, upgrade of
  a store from the previous schema with byte-identical rows, rerun no-op,
  reopen, mid-migration failure rollback, concurrent first open, table
  checks, session cleanup; the vacated pair and `removal_history_unknown`
  from the slice-one and vacated-pair definitions, no re-marking after the
  upgrade, rollback of the whole step set, strict flag).
- Verbs: `lens/domains/projects/project_manager.py` (`_apply` holds the one
  transaction; `_validated_expected`/`_validated_scope`/`_require_in_scope`
  for the per-call scope; `_expected_conflict`, `_matching_link`,
  `_first_eligible` for initialise; `_initialisable` and `_reset_required`
  for the lifecycle; `_write`), wires in `lens/domains/projects/service.py`,
  shapes in `lens/schemas/projects.py`; tests
  `lens/domains/projects/tests/test_project_manager.py` (including the
  ported upgrade witness: a predecessor removal-unset row is not
  initialisable after the upgrade, an explicit reset makes it so and stays
  so across reopens, `set`/`clear` leave the state).
- Link removal: `crud._delete_runtime_link` (one call to
  `apply_runtime_link_removal` before the `DELETE`, scoped-owner guard,
  `_runtime_link_removed_payload`), `project_manager.validated_promotion`,
  `_promotion_target` and `_first_remaining_eligible` (R[0]: the first
  REMAINING link of the captured eligible kinds on the stored source,
  earlier rows included); same test file (promotion, every unset-and-vacate
  case with a valid control, earlier remaining links, the scope covering the
  stored kind, source preservation, scoped vacating, other links and cleared
  untouched, delete + re-add, refusal rules, atomic rollback, one event
  after commit).
- Runtime: `src/runtime/implementations/tauriDomains.ts`
  (`getProjectManager`, `initialiseProjectManager`, `setProjectManager`,
  `clearProjectManager`, `resetProjectManagerToAuto`,
  `removeProjectRuntimeLink`, `normaliseProjectManagerWriteResult`),
  `src/runtime/LensRuntimeContract.ts`, `tauriPythonRuntime.ts`; tests
  `src/runtime/implementations/tauriDomains.projectManager.test.ts`.
