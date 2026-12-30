// Nexus agent-lane filler for the shared session brief renderer.
// HONEST DATA ONLY: every value here comes from the gateway
// (roster members, /api/v1/runtimes rows, thread membership) or a real verb
// (compact). Sections the gateway cannot answer yet — context usage,
// artifacts, subagents/background tasks, skills — render their empty /
// "not reported" states instead of deterministic stubs. Stub pools live in
// the WIRE harness only; in the app they are confabulated telemetry.
//
// Pending gateway feeds (fill these the moment the verb lands):
// - context usage per agent session  -> contract.context.used/max/total
// - artifact + task feeds            -> drilldown/tasks
import { useMemo, useSyncExternalStore } from "react";
import type { NexusUi, NexusSessionLaneAuthority } from "./runtime";
import type { NexusMember, NexusRuntime } from "./model";
import { isLivePresence, remoteNodeOf } from "./model";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import { selectObservedModelSlot } from "./briefLiveFacts";
import { ArrowLeft } from "lucide-react";
import { AgentBriefRail } from "./AgentBriefRail";
import type { AgentChatTarget } from "./agentSessionFacts";
import type { ExactAgentIdentity } from "./exactAgentSideChat";
import { agentTerminalEndpoint } from "./terminalEndpoint";

export type AgentBriefLifecycleVerb = "kill_agent" | "evict_agent" | "delete_agent";

/** Reported state ONLY: the live wire report or null. A locally stored
 * pick is not "the model" — nothing here may fabricate one, so null renders
 * as "not reported", never as a confabulated model name. */
export function agentModel(
  _ui: NexusUi,
  member: NexusMember | null,
  runtime?: NexusRuntime | null,
): string | null {
  if (!member) return null;
  if (runtime?.modelReport != null) {
    if (!member.agentId || !member.sessionId || runtime.agentId !== member.agentId || runtime.runtimeId !== member.sessionId) return null;
    try {
      const report = parseRuntimeModelReport(runtime.modelReport);
      const observed = selectObservedModelSlot(report);
      if (observed) {
        return `${observed.modelId} · ${observed.sourceLabel}${report.observerActive ? "" : " · historical"}`;
      }
    } catch { /* Invalid canonical evidence must not fall back to a cached model string. */ }
    return null;
  }
  const live = runtime?.model;
  if (typeof live === "string" && live) return live;
  return null;
}

/** The gateway marks the authoritative row with active===true; stale
 * sibling rows can carry live presence with wrong model/cwd/transport/
 * timestamps. When no row is explicitly active, prefer live/non-stopped rows
 * and newest ACP rows over dead legacy runtimes. */
export function selectRuntime(
  runtimes: readonly NexusRuntime[] | null | undefined,
): NexusRuntime | null {
  if (!runtimes?.length) return null;
  const active = runtimes.find((candidate) => candidate.active === true);
  if (active) return active;
  const liveNotStopped = runtimes.find(
    (candidate) => candidate.stoppedAt == null && isLivePresence(candidate.presence),
  );
  if (liveNotStopped) return liveNotStopped;
  const live = runtimes.find((candidate) => isLivePresence(candidate.presence));
  if (live) return live;
  const nonStopped = runtimes.find((candidate) => candidate.stoppedAt == null);
  if (nonStopped) return nonStopped;
  // All rows are stopped: prefer ACP over legacy non-ACP rows, then most recent timestamp.
  let best = runtimes[0]!;
  for (let i = 1; i < runtimes.length; i += 1) {
    const candidate = runtimes[i]!;
    const bestIsAcp = (best.transport ?? "").trim().toLowerCase() === "acp";
    const candIsAcp = (candidate.transport ?? "").trim().toLowerCase() === "acp";
    const bestTs = Math.max(
      typeof best.startedAt === "number" ? best.startedAt : 0,
      typeof best.lastHeartbeat === "number" ? best.lastHeartbeat : 0,
    );
    const candTs = Math.max(
      typeof candidate.startedAt === "number" ? candidate.startedAt : 0,
      typeof candidate.lastHeartbeat === "number" ? candidate.lastHeartbeat : 0,
    );
    if ((candIsAcp && !bestIsAcp) || (candIsAcp === bestIsAcp && candTs > bestTs)) {
      best = candidate;
    }
  }
  return best;
}

type AgentBriefProps = {
  ui: NexusUi;
  name: string;
  authority?: NexusSessionLaneAuthority;
  gatewayUrl?: string;
  backLabel?: string;
  onBack?: () => void;
  initialTab?: "drilldown" | "tasks" | "session" | "details";
};

export function AgentBrief({
  ui,
  name,
  authority,
  gatewayUrl,
  backLabel,
  onBack,
  initialTab,
}: AgentBriefProps) {
  const laneKey =
    typeof ui.sessionLaneKey === "function"
      ? (ui.sessionLaneKey(name, authority) ?? name)
      : name;
  const target = useMemo<AgentChatTarget>(
    () => ({
      laneKey,
      agentId: authority?.agentId ?? null,
      sessionId: authority?.sessionId ?? null,
      node: authority?.node ?? null,
      name,
      gatewayUrl: gatewayUrl ?? authority?.gatewayUrl ?? null,
    }),
    [
      laneKey,
      authority?.agentId,
      authority?.sessionId,
      authority?.node,
      authority?.gatewayUrl,
      name,
      gatewayUrl,
    ],
  );
  // A brief that was opened for one Nexus is never filled from another one: it is taken down
  // whole, with all it watches and reads, and comes back when its own Nexus does.
  const connectedTo = useSyncExternalStore(ui.store.subscribe, () => ui.store.getSnapshot().status?.gatewayUrl ?? null);
  if (target.gatewayUrl && connectedTo && connectedTo !== target.gatewayUrl) return (
    <aside className="nx-brief-rail" aria-label="Agent brief" data-testid="nexus-agent-brief-elsewhere">
      <div>
        {onBack ? (
          <div className="nx-brief-back-bar">
            <button type="button" className="nx-brief-back" onClick={onBack}><ArrowLeft aria-hidden="true" />{backLabel ?? "Back"}</button>
          </div>
        ) : null}
        <p className="nx-brief-note" role="status">{name} runs in another Nexus than the one Lens is connected to now.</p>
      </div>
    </aside>
  );
  const railKey = authority?.agentId || authority?.sessionId || name;
  return (
    <AgentBriefRail
      key={railKey}
      ui={ui}
      target={target}
      isPinned={Boolean(authority?.sessionId?.trim())}
      initialTab={initialTab}
      backLabel={backLabel}
      onBack={onBack}
    />
  );
}

export function openAgentTerminal(ui: NexusUi, name: string, authority?: ExactAgentIdentity): void {
  ui.ctx.terminal?.open(
    // The same endpoint the lane's Chat | Terminal flip shows in place.
    { endpoint: { ...agentTerminalEndpoint(name, authority) } },
    // SHARED TERMINAL: the name carries the contract —
    // commands typed here explicitly run in the agent's context (claude:
    // `! <command>` executes in the agent's session/cwd and lands in its
    // context). Lens-owned; opens SPLIT so the session stays visible beside it.
    { title: `${name} — shared terminal`, placement: "split" },
  );
}

/** Guard and dispatch a Brief lifecycle verb. Agent-wide Kill/Evict/Delete
 * endpoints on the Gateway drop sessionId and target the whole agentId, so
 * session-pinned briefs and ambiguous multi-session rosters must refuse them. */
export async function dispatchAgentBriefLifecycle({
  ui,
  name,
  verb,
  authority,
  member,
  capturedGateway,
  gatewayUrl,
  refreshAfterLifecycle,
}: {
  ui: NexusUi;
  name: string;
  verb: AgentBriefLifecycleVerb;
  authority?: NexusSessionLaneAuthority;
  member: NexusMember | null;
  capturedGateway: string | null | undefined;
  gatewayUrl?: string;
  refreshAfterLifecycle?: (verb: AgentBriefLifecycleVerb) => Promise<void>;
}): Promise<void> {
  if (authority?.sessionId?.trim() || authority) {
    ui.ctx.fail(
      `nexus.${verb}(${name})`,
      new Error(
        "Agent-wide Kill and Evict lifecycle actions are disabled on a session-pinned brief",
      ),
    );
    return;
  }
  const current = ui.store.getSnapshot();
  const boundMember = ui.memberForAgent(name);
  const boundNode = remoteNodeOf(boundMember);
  const targetAgentId = boundMember?.agentId ?? member?.agentId;
  const sameAgentCount = targetAgentId
    ? current.members.filter(
        (candidate) =>
          candidate.agentId === targetAgentId &&
          (remoteNodeOf(candidate) ?? null) === (boundNode ?? null),
      ).length
    : 0;
  const identityChanged =
    Boolean(member?.agentId && boundMember?.agentId !== member.agentId) ||
    Boolean(member?.sessionId && boundMember?.sessionId !== member.sessionId) ||
    (remoteNodeOf(member) ?? null) !== (boundNode ?? null);
  if (
    current.gatewayOffline ||
    !capturedGateway ||
    current.status?.gatewayUrl !== capturedGateway ||
    (gatewayUrl && gatewayUrl !== capturedGateway) ||
    !boundMember ||
    identityChanged ||
    sameAgentCount > 1
  ) {
    ui.ctx.fail(
      `nexus.${verb}(${name})`,
      new Error("Agent brief no longer matches a unique captured Gateway and agent binding"),
    );
    return;
  }
  if (boundNode && !ui.isOwnerRemoteNode?.(boundNode)) {
    ui.ctx.fail(
      `nexus.${verb}(${name})`,
      new Error("Cannot run agent lifecycle actions on a non-owner remote peer agent"),
    );
    return;
  }
  try {
    if (verb === "kill_agent") {
      await ui.killAgent(
        boundMember.agentId ?? name,
        boundNode ? { node: boundNode } : undefined,
      );
    } else if (verb === "evict_agent" && typeof ui.evictAgent === "function") {
      await ui.evictAgent(boundMember.agentId ?? name, {
        name,
        ...(boundNode ? { node: boundNode } : {}),
      });
    } else {
      await ui.ctx.backend.invoke(verb, {
        name,
        ...(boundNode ? { node: boundNode } : {}),
      });
    }
    await refreshAfterLifecycle?.(verb);
  } catch (error) {
    ui.ctx.fail(`nexus.${verb}(${name})`, error);
    throw error;
  }
}
