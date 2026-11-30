# Running Subagents & Workers Contract

Status: IN BUILD · T-552 · 2026-11-29

This contract defines how canonical running subagents and background workers are
validated, owned, kept fresh, deduplicated, and surfaced across Lens (`NexusStore`,
per-agent `runtime.snapshot` watches, Composer, Session Brief, Rail/Agents Grid,
Nexus Dashboard, and Projects Center).

## 0. Decision — single canonical projection

Subagent counts and lists across all Lens surfaces are projections over the same
canonical Gateway wire schema (`NexusSubagent`). Lens never infers running
subagents from transcript prose or tool-call heuristics, and never invents
counts or fallback matches across distinct agent identities.

## 1. Canonical `NexusSubagent` Schema & Units

Defined in `src/runtime/nexus/contract/types.ts`, normalized in
`src/ui/features/subagents/subagents.ts` (`normalizeNexusSubagent`), and
validated on the Python bridge in `plugins/lens.nexus/lens_nexus/models/subagents.py`
(`Subagent` / `parse_subagents_field`):

```ts
export type NexusSubagentKind =
  | "claude_subagent"
  | "codex_thread"
  | "codex_exec"
  | "agy_subagent";

export type NexusSubagent = {
  id: string;                 // non-empty trimmed identifier
  who: string;                // non-empty trimmed worker/subagent display name
  kind?: NexusSubagentKind | string;
  task?: string;              // trimmed optional task/summary
  startedAt: number;          // Unix epoch milliseconds (finite number)
  model?: string;             // trimmed optional model identifier
  live: boolean;              // true = currently running; false = completed/stopped
};
```

- **Timestamp unit**: `startedAt` is always **Unix milliseconds** (`number`).
  Wire aliases `startedAt` and `started_at` are accepted; finite numeric values
  are preserved as Unix ms and ISO-8601 strings are parsed to Unix ms. Non-finite,
  boolean, or unparseable timestamps drop the entry.
- **Live filtering & ordering** (`liveSubagentsOf`):
  - Only entries with `live === true` are live.
  - Duplicate `id` values within a single parent list are collapsed (first wins).
  - Live items are sorted deterministically by `(startedAt ASC, id ASC)`.

## 2. Ownership Key & Strict ID Authority (`runtimeForMember`)

A member row (`NexusMember`) and a fleet runtime row (`NexusRuntime`) are
associated strictly by durable identity (`plugins/lens.nexus/ui/model.ts`,
`runtimeForMember`):

1. **Authoritative IDs present (`agentId` or `sessionId`)**:
   - If both `member.agentId` and `member.sessionId` are non-empty, first match
     the exact binding `(row.agentId === member.agentId && row.runtimeId === member.sessionId)`.
   - Else if `member.agentId` is non-empty, match **only** rows with
     `row.agentId === member.agentId`, preferring:
     1. live runtime (`isRuntimeLiveForSubagents(row)`: `active !== false && stoppedAt == null && isLivePresence(presence)`),
     2. `row.active === true`,
     3. first row for that `agentId`.
   - Else (`member.sessionId` present without `member.agentId`), match **only**
     rows with `row.runtimeId === member.sessionId` (same live -> active -> first preference).
   - **Invariant**: NEVER fall through to `row.name === member.name` when
     `agentId` or `sessionId` was provided on `member`. Same-named agents with
     conflicting IDs must never borrow each other's runtimes or subagents.
2. **Legacy ownerless fallback**:
   - Name fallback (`row.name === member.name`) is allowed **only** when BOTH
     `!member.agentId?.trim()` AND `!member.sessionId?.trim()`, AND only across
     strictly ownerless runtimes (`!row.agentId?.trim()`), AND only when the
     match is **unambiguous** (exactly 1 matching row; `0` or `>1` returns `null`).

## 3. Absent vs Empty vs Unavailable/Refused Meaning

Consumers (`resolveAgentLiveSubagents` in `plugins/lens.nexus/ui/model.ts`)
distinguish four states strictly:

| Source / Phase | Meaning | Resolution Behavior |
|---|---|---|
| `runtimePhase` is `"unavailable"` or `"disconnected"` (or any non-`undefined`, non-`"awaitingSnapshot"`, non-`"ready"` phase) | Per-agent snapshot refused (`unauthorized`, `notFound`, `unavailable`, `invalidSnapshot`), watch failed, or stream disconnected/closed | **Return `[]` immediately.** Never read retained `runtimeSnapshot.runtime` and never fall back to `fleetRuntime` or `member`. |
| `runtimePhase === "ready"` with `runtime === null` or `!isRuntimeLiveForSubagents(runtime)` | Authoritative snapshot proved runtime absent, stopped (`active === false` / `stoppedAt != null`), or offline | **Return `[]` immediately.** Never fall back to stale `fleetRuntime` or `member`. |
| `runtimePhase === "ready"` with live `runtime` and `runtime.subagents !== undefined` (including `[]`) | Authoritative snapshot explicitly reported current subagents (empty `[]` means zero running) | **Return `liveSubagentsOf(runtime.subagents)`.** Do not refill an empty `[]` from `fleetRuntime` or `member`. |
| `runtimePhase === "ready"` with live `runtime` and `runtime.subagents === undefined` | Older Gateway without T-552 `subagents` field on `runtime.snapshot` | Fall back to `fleetRuntime` (if live and `subagents !== undefined`), else `member` (if `isLivePresence(member.presence)`). |
| `runtimePhase === "awaitingSnapshot"` with `awaitingRecovery !== true` | Initial watch handshake before any refusal or disconnect | Ignore any retained `runtimeSnapshot.runtime`; fall back to live `fleetRuntime` / `member`. |
| `runtimePhase === "awaitingSnapshot"` with `awaitingRecovery === true` | Reconnecting after a refused (`unavailable` / `notFound` / `unauthorized` / invalid) or `disconnected` watch | **Return `[]` immediately.** Keep the refusal veto latched across `connecting` until a fresh `ready` snapshot clears `awaitingRecovery`. |
| `runtimePhase === undefined` | Fleet-only surfaces (`RailSection`, `AgentsGrid`, `Dashboard`, `ProjectNexusIntegration`) or legacy host without `events:runtime-snapshot` | Check `runtime` (if live and `subagents !== undefined`) -> `fleetRuntime` (if live and `subagents !== undefined`) -> `member` (if `isLivePresence(member.presence)`). |

## 4. Live Freshness Policy (`NexusStore` & `runtime.snapshot`)

### 4.1 Fleet Store (`plugins/lens.nexus/ui/store.ts`)

- Fleet reads (`/members` and `/runtimes`) and `sys.fleet.status` bus events
  (`applyBusEvent`) share a single monotonic `fleetRevision` counter.
- When `applyBusEvent` receives `kind: "agent_lifecycle", lifecycle: "status"`
  with a valid `subagents` array (`normalizeNexusSubagents(...) !== undefined`,
  **including empty `[]`**):
  - It records `{ revision, subagents }` in `runtimeLivePatches` keyed by
    `event.sessionId`.
  - It atomically updates **both** `snapshot.members` (matching
    `member.sessionId === event.sessionId`) **and** `snapshot.runtimes`
    (matching `runtime.runtimeId === event.sessionId`) in the same commit.
- During `refreshOnce()`:
  - `fleetRevisionAtStart` is captured before the parallel reads begin.
  - Any `runtimeLivePatches` entry with `revision > fleetRevisionAtStart` is
    reconciled onto **both** `members` and `runtimes` before `commitChanged`, so
    an in-flight REST `refresh()` can never resurrect stale `subagents` over a
    newer lifecycle patch (whether `[child]` or `[]`).
  - Presence-only or `currentWork`-only lifecycle events update `memberLivePatches`
    and never bump `runtimeLivePatches.revision`.

### 4.2 Per-Agent Live Watch (`Conversation.tsx`, `agentBrief.tsx`)

- Both `Conversation.tsx` and `agentBrief.tsx` subscribe to `useRuntimeSnapshot`
  scoped to `{ gatewayUrl, agentId, runtimeId }` and pass both `runtime` and
  `runtimePhase: runtimeSnapshot?.phase` to `resolveAgentLiveSubagents`.
- `runtimeSnapshotState.ts` retains the last `runtime` field across `connecting`
  / `disconnected` / `runtime.unavailable` transitions for historical telemetry
  display, so passing `runtimePhase` is mandatory to prevent retained subagents
  from leaking during non-`ready` phases.

## 5. Machine-Total Deduplication Across Multi-Project Links

- An agent linked into multiple projects (or visible across both `members` and
  unmatched `runtimes`) must be counted **once** in machine-wide totals.
- `dedupeMachineSubagents` (`src/ui/features/subagents/subagents.ts`) keys every
  live item by `${parentAgentId ?? parentSessionId ?? parentAgent ?? ""}::${item.id}`
  (first seen wins, sorted by `(startedAt ASC, parentAgent ASC, id ASC)`).
- `machineSubagentsFromSnapshot` (`plugins/lens.nexus/ui/model.ts`) aggregates
  visible live members (matched to their strict `runtimeForMember` row) plus
  any remaining unmatched live runtimes, excluding internal `egregore` agents
  and returning `[]` when `snapshot.gatewayOffline` is true.
- `machineSubagentsFromFleets` (`src/ui/extensions/projects-dashboard/ProjectsHomeFleet.tsx`)
  feeds all online linked rows across open projects into `dedupeMachineSubagents`,
  using `member.agentId ?? link?.target_id` as `agentId` so duplicate project
  links for the same agent collapse cleanly.

## 6. Failure Behavior

- **Malformed subagent items**: dropped individually by `normalizeNexusSubagent`
  and `parse_subagents_field`; valid sibling items survive.
- **Failed fleet `/runtimes` read**: `NexusStore.readRuntimes` fails closed to
  `[]` without raising a roster error.
- **Gateway offline / linked source mismatch**: `Dashboard`, `RailSection`,
  `AgentsGrid`, `Conversation`, `AgentBrief`, and `ProjectNexusIntegration`
  render `[]` (no stale running indicators).
- **Per-agent watch unavailable / unauthorized / not found / disconnected**:
  `resolveAgentLiveSubagents` immediately returns `[]`.
- **Zero live subagents**: all triggers (`SubagentListPopover`, composer bar,
  rail count badge, dashboard pill, Projects Center header chip) return `null`
  and close any open popover cleanly.
