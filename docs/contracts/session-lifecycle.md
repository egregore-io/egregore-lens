# Session Lifecycle Contract — standard-contract spec

Status: ENFORCED by L5 door-gate build (2026-07-05) · authored warden
Tracker row: L5 in `internal/trackers/missing-contracts-hunt.md`
Reference implementation of the pattern: `internal/design/header-contract.md`
Evidence: `internal/design/rewind-target-discovery.md`
> **Tracker** · row L5 · stage: **🟩 DONE** · spec: warden · build: resolver DONE (warden, d127a5b); door gates DONE (beatrice)
> 🟩 ENFORCED — I4/I5 live (target discovery on main); lifecycle door gates (I1-I3,I6-I9) live
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — what owns this seam

This is a new **session lifecycle contract** over the existing Lens session
admin + runtime adapter doors. It does not invent a second runtime and it does
not replace egregore's `RuntimeSession.rewind`.

Ownership split:

- Lens owns the product/session shell: branch reservation, UI optimistic branch
  state, fork metadata, project association, and user-facing result shape.
- Egregore owns execution authority and the actual PACT rewind/fork operation.
- Pactree owns native rewind target provenance through transaction traces and,
  when present, the `pact.rewind_targets.v1` read-handle API.

The contract records the allowed lifecycle transitions for the branch/rewind
verbs and pins the failure mode: a fork session may be reserved only as a
visible pending branch; a materialized fork must have a runtime rewind record
and a readable snapshot; failures must be loud and leave explicit metadata.

## 1. The derived record

The lifecycle record is derived at the backend door. Consumers must not infer
state from a half-populated session directory alone.

```python
SessionLifecycleRecord = {
    "schema": "lens.session_lifecycle.v1",
    "parent_session_id": str | None,
    "session_id": str,
    "fork_session_id": str | None,
    "verb": "reserve_branch" | "resolve_rewind" | "rewind_context",
    "state": (
        "draft"             # no durable session id yet
        | "reserved"        # branch meta exists, no PACT fork yet
        | "resolving_target" # branch action is resolving a PACT moment
        | "materializing"   # runtime rewind/fork is in flight
        | "materialized"    # fork .pact + snapshot are readable
        | "failed"          # loud terminal failure with cleanup semantics
    ),
    "target": int | str | None,
    "target_mode": "before" | "at" | None,
    "fork_ref": {
        "kind": "manual_fork" | "edit_rerun" | "undo" | str,
        "reason": str | None,
        "target": int | str | None,
    } | None,
    "runtime_required": bool,
    "runtime_record": dict | None,
    "snapshot_ready": bool,
    "failure": {
        "reason": str,
        "cleanup": "none" | "reserved_branch_retained" | "reserved_branch_removed",
    } | None,
}
```

Current wire shapes carrying pieces of this record:

- `ReserveBranchSessionArgs` carries the target branch id, parent id, branch
  kind, and `fork_ref`
  (`src-tauri/src-python/lens/schemas/sessions.py:348-357`).
- `RewindSessionArgs` carries parent session id, `target`, `fork_session_id`,
  `context_only`, and reason
  (`src-tauri/src-python/lens/schemas/sessions.py:330-337`).
- `RewindSessionResult` returns the runtime record, fork snapshot, session id,
  parent id, and fork id
  (`src-tauri/src-python/lens/schemas/sessions.py:340-345`).

The first build can derive this record internally from those existing fields;
no frontend wire widening is required for the MVP.

## 2. Derivation rules

Inputs:

- Frontend branch command:
  `branchFromMessageAction` builds `fork_ref`, blocks missing active sessions
  and in-flight turns, creates the optimistic branch id, then reserves the
  branch (`src/stores/session/sessions/runtime/useSessionNavigationActions.ts:112-242`).
- Frontend edit rerun uses `mode: "before"` and `branchKind: "edit_rerun"`
  (`src/stores/session/sessions/runtime/useSessionNavigationActions.ts:493-498`).
- Frontend direct rewind refuses in-flight turns before calling
  `runtime.sessions.rewind`
  (`src/stores/session/sessions/runtime/useSessionNavigationActions.ts:510-520`).
- Backend reservation writes branch metadata and an empty history file
  (`src-tauri/src-python/lens/domains/sessions/session_admin.py:1066-1143`).
- Backend rewind normalizes numeric targets to integer revisions
  (`src-tauri/src-python/lens/domains/sessions/session_admin.py:1150-1157`),
  reserves/stamps the fork, then calls egregore's live runtime adapter
  (`src-tauri/src-python/lens/domains/sessions/session_admin.py:1160-1278`).
- Runtime adapter calls egregore's `RuntimeSession.rewind` with the reserved
  fork `.pact` path and returns the materialization record
  (`src-tauri/src-python/lens/runtime/egregore_adapter/agent_factory.py:480-536`).
- Target discovery for persisted native sessions is owned by the artifact
  resolver. Current code still returns the historical null reason at
  `src-tauri/src-python/lens/context_artifact_reader/context_explorer.py:420-432`;
  the approved MVP source is `open_handle().rewind_targets()` when available,
  else `open_handle().project()` + `open_handle().traces()` as specified in
  `internal/design/rewind-target-discovery.md:130-174`.

State derivation:

1. No selected parent session -> `draft` rejection.
2. `reserve_branch_session` success -> `reserved`.
3. Branch action calling `context.resolve_rewind` -> `resolving_target`.
4. `rewind_session` after branch reservation and before runtime record ->
   `materializing`.
5. Runtime adapter returns a record and fork snapshot projection succeeds ->
   `materialized`.
6. Any thrown target-resolution or runtime materialization failure -> `failed`
   with explicit cleanup semantics.

Target derivation:

- For a message row, `mode="at"` targets the revision after the transaction
  that produced the message turn.
- `mode="before"` targets the revision before that transaction.
- `first_seen` is never target provenance. Pylon's engine ruling is recorded
  in `internal/design/rewind-target-discovery.md:17-26`: `first_seen` is
  branch-local containment, not birth.

## 3. Invariants (testable statements — each becomes a conformance test)

- **I1 no-current-tab authority:** every lifecycle verb is scoped by explicit
  `session_id` / `parent_session_id`; UI selection is only a defaulting source.
  Missing parent session hard-errors before reservation.
- **I2 no branch while running:** branch and rewind commands reject when a turn
  is in flight. The frontend already guards this at
  `useSessionNavigationActions.ts:153-160` and `:515-517`; backend gates must
  mirror it when runtime state is available.
- **I3 reservation is visible and stamped:** successful reservation writes
  `parent_id`, `branch_id`, `parent_branch_id`, `branch_kind`, `fork_ref`,
  provider, scaffolds, history path, and project association before returning
  (`session_admin.py:1098-1133`).
- **I4 target resolution is required for message-row rewinds:** a native PACT
  message row may call `sessions.rewind_session` only after
  `context.resolve_rewind` returns a non-null target. Null reasons are
  user-visible failures, not silent fallbacks.
- **I5 target provenance is trace/RH4 only:** valid native targets come from
  `pact.rewind_targets.v1` or transaction traces. `first_seen` is forbidden as
  a target source.
- **I6 runtime materialization is authoritative:** `reserved` does not mean
  forked. `materialized` requires `agent_factory.rewind_session` to return a
  runtime record and bind a fork `.pact` path (`agent_factory.py:515-535`).
- **I7 headless failure is loud:** if no live runtime exists, the backend raises
  the explicit "reserved but not forked" error
  (`session_admin.py:1238-1248`). The lifecycle state is `failed` with
  `cleanup: "reserved_branch_retained"` until a cleanup policy is implemented.
- **I8 parent line is non-destructive:** rewind creates a fork session and
  leaves the parent session/runtime authority intact. The UI switches to the
  fork only after a result is returned or while clearly marked optimistic.
- **I9 result snapshot must match fork id:** `RewindSessionResult.session_id`
  and `fork_session_id` must equal the reserved fork id, and the returned
  snapshot must be read from that fork (`session_admin.py:1264-1278`).

Hard-error gate locations:

- Target resolution helper:
  `src-tauri/src-python/lens/context_artifact_reader/context_explorer.py`
  must return non-null targets or loud null reasons for every rewindable row.
- Backend lifecycle door:
  `src-tauri/src-python/lens/domains/sessions/session_admin.py` must enforce
  parent existence, reservation stamping, live-runtime materialization, and
  failure cleanup metadata.
- Frontend command door:
  `src/stores/session/sessions/runtime/useSessionNavigationActions.ts` must
  preserve the in-flight guard and avoid calling rewind without a resolved
  target.

## 4. Silent-violation mode this kills

The historical bug class is a **half-created fork session**: Lens creates a
visible branch row and stamps metadata, but target discovery returns
`target: None` or the live runtime is unavailable, so no PACT fork is actually
materialized. The user sees a branch-shaped UI object that is not a real fork
of the runtime substrate.

The current native resolver explicitly shows the gap: after finding the
message id it returns `target: None` with
`reason: "rewind_target_requires_rust_store_history"`
(`context_explorer.py:420-432`). The L5 contract makes that a loud
pre-materialization failure until the target resolver is implemented; once
implemented, only a non-null PACT revision may cross into `rewind_session`.

## 5. Out of scope

- Full rewind mode. `context_only=True` is the only ready materialization path;
  full runtime rewind remains egregore-owned.
- Overlay/delta fork UX. Overlay-at-revision is explicitly not an MVP need.
- Provider replay semantics after an edit-rerun fork. This contract ends at
  fork materialization and snapshot projection.
- Session deletion/archive lifecycle. Those are separate admin verbs.
- Generic navigation history. Branch navigation uses L2 navigation-door rules.
