# Nexus Agent Context Actions Contract

Status: ENFORCED on main
Tracker row: C27
Hub: [00-index.md](./00-index.md)

## Decision

Agent-row context actions are a projection over Nexus identity and lifecycle
authority. Lens owns the interaction, confirmation, and error presentation;
Nexus owns rename, process termination, identity deletion, uniqueness, and
identity/session reference updates.

Rename targets the member's stable `agentId`, falling back to the exact
`sessionId` only for a staged identity. Lifecycle routes target `agentId`, with
the current daemon name used only for a legacy roster row lacking an agent id.

## Invariants

1. Agent context actions use Lens's shared Radix `ContextMenu` primitives.
   Secondary click, keyboard invocation, focus movement, Escape dismissal,
   viewport collision, and focus restoration are inherited from that single
   primitive rather than reimplemented in the Nexus plugin.
2. Opening a context menu does not select, navigate to, or otherwise mutate
   the agent's session lane. The row's primary click behavior remains intact.
3. Rename submits `admin.rename` through the existing daemon command-intent
   spine with `{source: <stable id>, target: <new name>}`. Lens does not write
   Nexus identity rows or maintain a second identity registry.
4. The roster label changes only after the daemon accepts the rename. A
   rejection keeps the inline editor open and exposes the daemon error.
5. A successful rename refreshes the roster and retargets an already-active
   session lane to the daemon-returned name. An unrelated main pane is not
   opened or cleared.
6. The existing WebSocket observer is re-keyed to the returned name. Rename
   must not create a duplicate observer or depend on the next post to refresh.
7. A `sys.fleet.status` lifecycle event with `lifecycle: "rename"` triggers
   one singleflight roster refresh.
8. Kill uses the existing gateway lifecycle route with `kill=1`. It stops and
   detaches the live harness while preserving the durable Nexus identity and
   its resumability.
9. Delete uses the existing gateway lifecycle route with `delete=1`. It
   requires an explicit destructive confirmation before any request and
   removes the daemon-owned identity/runtime/session records only after Nexus
   accepts the operation.
10. Delete is gated by a single destructive-action admission witness captured at
    confirmation open time: the canonical Gateway URL, the store `sourceEpoch` /
    `rosterEpoch`, the backend's opaque `sourceGeneration` witness (when
    present), local operator identity, and the stable durable `agentId` (never a
    mutable display name alone). Any authority handoff — including a
    same-Gateway explicit sign-in that rotates `sourceGeneration` with unchanged
    Gateway URL or public operator fields — advances `sourceEpoch`, clears
    `rosterEpoch` until a roster read completes under the new source, and
    retires open confirmations so prior consent cannot dispatch under the
    replacement credential. Already-tombstoned identities on that Gateway are
    refused without re-dispatching `delete=1`.
11. Kill and Delete are addressed by stable agent identity when available.
    Lens does not optimistically remove a row and never maintains a second
    lifecycle registry. After gateway acceptance, Lens performs a bounded
    roster reconciliation so an early response cannot leave stale online or
    retained rows when a live fleet removal push is absent.
12. A lifecycle rejection keeps the confirmation open, re-enables its
    controls, and exposes the daemon error. A successful Delete clears the
    main pane only when that exact agent lane is active; Kill and unrelated
    Delete operations never navigate.
13. After accepted Delete, Lens stops all proved observers (including active
    lane, warm observers, bindings, and mounted side-pane `sessionObserverRefs`)
    for the deleted durable identity and discards that identity's rebuildable
    live transcript/queue projection so a reused name cannot inherit stale
    WebStream state.
14. Historical PACT files are not renamed, deleted, or rewritten by any
    context action. Live identity deletion does not claim to erase external
    durable history.
15. Job role assignment (T-646) targets the member's durable `agentId` (never a
    mutable display name). The role is stored at the neutral key
    `metadata.role`, which the Gateway's MCP ACL reads: Lens writes a narrow
    recursive merge patch `{"metadata": {"role": "<id>"}}` (or
    `{"metadata": {"role": null}}` to clear) via
    `PATCH /api/v1/agents/:agentId/metadata`. Nexus never reads a
    lens-namespaced key for the role. Sibling metadata (including launch tags
    and `metadata.lens.*` keys) is never sent or overwritten by Lens; this requires a paired Gateway with
    recursive metadata merge semantics (never deploy against a
    replacement-semantics Gateway). Retired role IDs stop before display-label
    fallback so recreating a label never silently reassigns agents holding a
    retired role ID. In Details Peek, `Tab` from a focused rail row enters the
    inline Job role picker and `Escape` returns focus cleanly.
16. Operator Restart, Stop, and Resume (T-795) are gated strictly on a
    backend-verified human Admin principal with `agent:lifecycle` (or covering
    `admin:*`) scope (`status.agentLifecycleAuthorized === true`);
    `status.writeAuthenticated` alone is insufficient and agent credentials with
    admin tier are never treated as human. Actions address exact immutable
    `(agentId, sessionId)` via `POST /api/v1/agents/:agentId/lifecycle` (strict
    `{sessionId, action}` body, optional bounded `Idempotency-Key` header,
    generic `202` acceptance receipt) and poll
    `GET /api/v1/agents/:agentId/lifecycle/:commandId?sessionId=...` with target
    matching and monotonic `revision`. Restart waits automatically for safe idle
    with truthful closed `reason` labels (no force bypass); Stop runs
    independently to preempt/cancel an active Restart (`cancelled`/`superseded`);
    Resume appears when stopped/operator-stopped (`supervisionReport.reason:
    "operator_stop"` distinguishes operator stop from offline) as a guarded
    attempt. Lens retains canonical `(agentId, sessionId)` in open session
    panes, keeps last-known model evidence labeled as history while stopped,
    never infers `Ready` from `202`/`done`/`resumed`/`memory`, and only displays
    measured process-tree RSS freed from `status.memory` (`state: "available"`,
    `method: "process_tree_rss"`, never fabricating `0 B` when unavailable or
    synthesizing telemetry). Terminal `resumed` settles only on exact
    `(agentId, sessionId)` + `status.reboundIncarnation.id === row.incarnation.id`
    + authoritative native idle (`active === true && presence === "online"`),
    keeping exact-watch evidence authoritative over delayed fleet polls on the
    same incarnation and retiring settled RSS on stop, re-incarnation, or
    higher-revision owner revocation.

## Enforcement

- `RailSection.contextMenu.test.tsx`: context opening does not navigate,
  stable-id Rename/Kill/Delete, explicit destructive confirmation,
  Enter/Escape behavior, and visible rejections.
- `runtime.test.ts`: typed stable-id rename and lifecycle transport boundaries,
  plus exact-lane Delete navigation.
- `ConfirmDialog.test.tsx`: destructive cancellation focus, Escape, and
  accessible inline rejection.
- `test_agent_rename.py`: strict schemas, command registration, and exact
  `admin.rename` command-intent payload.
- `test_backend_routes.py`: exact `kill=1` and `delete=1` gateway routes.
- `test_observe_stream.py`: observer re-key without a second reader.
- `store.test.ts`: push-driven roster refresh on rename lifecycle.

## Out of scope

- Eviction, role assignment, or credential management.
- Renaming the authenticated caller through `/api/v1/rename`.
- Retrofitting the older channel menu in the same change.
