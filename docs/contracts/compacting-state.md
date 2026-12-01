# Nexus Compacting State Contract

Status: ENFORCED on feature branch (`T-467`)
Tracker row: T-467
Hub: [00-index.md](./00-index.md)

## Decision

Live context compaction is a single canonical fact (`nexus.compaction`) owned by `NexusSessionStreamStore` (`compaction.active` and `compaction.lastCompleted`) per exact `(gatewayUrl, agentId, sessionId)` lane and projected consistently across all Lens surfaces.

Lens never fabricates compaction state from presence (`busy`), `turnActive`, token-count drops, or idle gaps, and never invents elapsed compaction timers.

## Canonical State & Lifecycle

1. **Active episode (`compaction.active`)**: set only from a verified live compaction start signal (`op: "compaction_state"`, `state: "active"`), keyed by `(operationId, source)` with optional `trigger` (`"auto" | "manual"`).
2. **Verified completion (`compaction.lastCompleted`)**: transitions from `active` only when a matching `(operationId, source)` completion arrives (`state: "completed"`). Unmatched `operationId` or `source` fails closed.
3. **Fail-closed clear & quiet timeout settlement**: disconnects (`clearAllCompactions`), runtime session swaps (`bindRuntimeSession`), explicit `state: "cleared"`, or exceeding `COMPACTION_STALE_TIMEOUT_MS` (3 minutes without a harness done/cleared signal, T-641) reset `compaction.active` (and `lastCompleted`) to `null` quietly, removing any unended live `"started"` row without flashing a false `"Context compacted"` confirmation.
4. **Waiting messages count**: `countWaitingMessagesDuringCompaction` counts queued/held commands only while `compaction.active !== null` and `queueAuthority.available === true`, excluding dismissed commands.
5. **Current-runtime veto & recovery invalidation (`isRuntimeCompactionLive` + monotonic epochs)**: Positive current-runtime stop, absence, or unavailability evidence (`gatewayOffline === true`, `connected === false`, non-live `member.presence`, `runtimeSnapshot.phase !== "ready"`, `runtimeSnapshot.phase === "ready"` with absent runtime, or an exact `(agentId, runtimeId)` runtime with `active === false`, `stoppedAt != null`, or non-live `runtime.presence`) immediately vetoes all live compaction projections across `CompactingStrip`, composer cue, `RailSection`, `AgentsGrid`, `AgentBrief`, and `ProjectNexusIntegration` without fabricating `"Context compacted"` or destroying historical transcript markers. Each live start stamps a monotonic `startedEpoch` (`nextCompactionEpoch()`), and every non-live/outage transition advances `RuntimeSnapshotState.compactionInvalidatedEpoch` and clears the live lane projection via `sessionStream.clearCompaction` (preserving historical transcript markers). Returning to `ready` with the same live runtime keeps any episode with `startedEpoch <= compactionInvalidatedEpoch` vetoed until a genuinely fresh `compaction_state` start event arrives for the current runtime.

## Lens Surface Projections

1. **Lane Header & Strip (`plugins/lens.nexus/ui/laneHeader.tsx`, `plugins/lens.nexus/ui/components/CompactingStrip.tsx`)**
   - `CompactingStrip` sits in `ChatPanel`'s `header` slot directly under the lane header for `mode === "session" && !linkedSourceBlocked`.
   - Active: shows spinner (`.nx-compact-spin`), `"Compacting context"`, optional `trigger`, and waiting-messages envelope badge (`nexus-compacting-waiting`) when `waitingCount > 0`.
   - Completed: holds `"Context compacted"` briefly (~1.8s) then collapses quietly; suppressed on fail-closed clear or expired remounts.
   - No-signal harnesses (`NO_COMPACTION_SIGNAL_HARNESSES`: `opencode`, `hermes`, `pi`): lane header shows the `Gauge` telemetry icon (`id: "compaction-unsupported"`, `fold: 3`) with tooltip `${harness ?? "Harness"} does not report compaction`. Harnesses that report compaction (`claude`, `codex`, `agy`) do not show this icon.

2. **Transcript Marker (`plugins/lens.nexus/ui/components/CompactionTranscriptMarker.tsx`)**
   - Deduplicates compaction rows across saved PACT history, live observer rows, and legacy unkeyed records so one compaction produces at most one transcript marker (`dedupeCompactionHistoryRows`, T-641).
   - In live/offline conversation panes (`Conversation.tsx`), suppresses active/unended `phase: "started"` transcript pills so active compaction renders cleanly in the lane chrome without stacking spinning `"Compacting…"` pills above the composer cue or leaving orphaned spinners while an agent is parked; completed (`phase: "ended"`) markers render inline as `"Context compacted"` without fabricated elapsed clocks.

3. **Composer Cue (`plugins/lens.nexus/ui/components/Conversation.tsx`)**
   - Shown above the composer when `mode === "session" && !linkedSourceBlocked && streamSnapshot.compaction.active !== null`, unless a higher-priority `compactFailure` or `requested` cue is visible.
   - When `waitingMessagesCount > 0`: shows `"Waiting · sent when compaction ends"` (`data-testid="nexus-compacting-held-cue"`).
   - When `waitingMessagesCount === 0`: shows `"Compacting context"` + optional trigger (`data-testid="nexus-compacting-composer-cue"`, `role="status"`, `title={compactingTooltip(...)}`) with `.nx-compact-spin` and no timer.

4. **Left Rail (`plugins/lens.nexus/ui/components/RailSection.tsx`)**
   - Subscribes to `ui.sessionStream` and renders `.nx-rail-compact-badge` (`data-testid="nexus-rail-compacting-badge"`) on the agent avatar while preserving the presence dot, plus `.nx-rail-compact-wait` (`data-testid="nexus-rail-waiting-badge"`) when `waitingCount > 0`. Cleared when offline.

5. **Agents Grid (`plugins/lens.nexus/ui/components/AgentsGrid.tsx`)**
   - Subscribes to `ui.sessionStream` via `useSyncExternalStore` and renders `data-testid="nexus-agent-card-compacting"` (`.nx-compact-spin` + `"Compacting"` + `Mail` waiting count when `waitingCount > 0`) on any online agent card whose exact bound lane has `compaction.active !== null`.
   - Clears immediately when `snapshot.gatewayOffline` or `!isLivePresence(member.presence)`.

6. **Session Brief (`plugins/lens.nexus/ui/agentBrief.tsx`)**
   - Subscribes to `ui.sessionStream` for the exact bound lane (guarded on `liveSource` and `isRuntimeCompactionLive`).
   - While compacting, `drilldown.live` displays `compactingTooltip(activeCompaction.trigger)` (with `· ${waitingCount} waiting` when `waitingCount > 0`), taking precedence over `member.currentWork` and returning to `member.currentWork` once compaction ends, clears, or is vetoed.
   - Runtime details card includes a `"Compaction"` row: `"not reported by harness"` for `NO_COMPACTION_SIGNAL_HARNESSES`, `Compacting (${trigger ?? "live"})` (+ waiting count when `> 0`) while active and `!unavailable && isRuntimeCompactionLive(...)`, `"idle"` when online, live, available, and supported, and `unavailable ?? "—"` otherwise (never `"Compacting"` when `unavailable` or vetoed).

7. **Projects Center Fleet (`plugins/lens.nexus/ui/ProjectNexusIntegration.tsx`, `src/ports/extensions/ProjectIntegrationPort.ts`, `src/ui/extensions/projects-dashboard/projectFleet.ts`, `src/ui/extensions/projects-dashboard/ProjectsHomeFleet.tsx`, `src/ui/extensions/projects-dashboard/ProjectDashboardWidgets.tsx`, `src/ui/extensions/projects-dashboard/OverviewRightColumn.tsx`, `src/ui/features/projects/rail/ProjectHomeIndex.tsx`)**
   - `ProjectFleetLinkRow` carries an optional `compacting?: ProjectFleetCompaction` (`{ trigger?, waitingCount? }`), omitted completely when not compacting so non-compacting rows preserve their exact object shape.
   - `createProjectNexusIntegrationBinding` forwards `ui.store.subscribe(listener)` and (when present) `ui.sessionStream.subscribe(listener)`, and projects `compacting` only for online, source-matched, exactly-resolved agents.
   - Fleet surfaces render `data-testid="projects-fleet-compacting"` with `title={fleetCompactingTooltip(compacting)}` when `compacting` is set.

## Enforcement

- `plugins/lens.nexus/ui/compaction.test.ts`: store state machine, correlation, fail-closed clear, waiting count, and transcript marker lifecycle.
- `plugins/lens.nexus/ui/components/CompactingStrip.test.tsx`: strip hold/collapse, fail-closed clear, left rail badges, and `laneHeader` no-signal `Gauge` icon for `opencode`, `hermes`, and `pi` (and absence for `claude`, `codex`, `agy`).
- `plugins/lens.nexus/ui/components/CompactingStripPlacement.test.tsx`: `ChatPanel` header slot placement.
- `plugins/lens.nexus/ui/composerCompactConversation.test.tsx`: composer live compaction cue (`nexus-compacting-composer-cue` when `0` waiting, `nexus-compacting-held-cue` when `> 0` waiting, and completion/fail-closed clearing).
- `plugins/lens.nexus/ui/agentBrief.test.tsx`: `AgentBrief` live compaction precedence over `currentWork`, waiting count, fail-closed clear, and Runtime `"Compaction"` row (including no-signal harnesses).
- `plugins/lens.nexus/ui/components/AgentsGrid.test.tsx`: `AgentsGrid` live compaction badge, waiting count, and offline/non-live clear.
- `plugins/lens.nexus/ui/ProjectNexusIntegration.test.tsx` & `src/ui/extensions/projects-dashboard/ProjectsHomeFleet.test.tsx`: fleet `compacting` projection (omitted when idle), `sessionStream` subscription updates, and `projects-fleet-compacting` badge rendering.
