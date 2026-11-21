# Project manager designation

Status: In build. Backend storage only; no verbs, UI or plugin door yet.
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

## Not covered (this slice)

- Verbs, the delete integration and runtime types (following commits).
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
