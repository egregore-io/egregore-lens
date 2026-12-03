// The Nexus dashboard — the surface the rail item opens (wire-locked shape:
// label-led nav tiles, registered notification sources, admin rows, wizard).
import { useEffect, useState } from "react";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { useIdentityVersion, useNexusSnapshot } from "../hooks";
import {
  harnessKind,
  isLivePresence,
  machineSubagentsFromSnapshot,
  remoteNodeOf,
  shortSession,
  visibleMembers,
  type RunningSubagentItem,
} from "../model";
import { SubagentListPopover } from "@/ui/features/subagents";
import { HARNESS_DESCRIPTORS, type HarnessDescriptor } from "../harnesses";
import { LoopsPage } from "../LoopsPage";
import { loopTargetGateway, loopTime, useLoopsList } from "../loopsApi";
import { AgentsGrid } from "./AgentsGrid";
import { LaunchAgentForm } from "./LaunchAgentForm";
import { PeerLinksView } from "./PeerLinksView";
import { openAgentTerminal } from "../agentBrief";
import { GatewayForm, GatewayOfflineMark, StatusBanner } from "./StatusBanner";
import { Wizard } from "./Wizard";
import { HarnessMark, Presence } from "../shared";
import { Identicon } from "../identicon";

export function makeDashboard(ui: NexusUi) {
  return function NexusDashboard({ params, updateParams }: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    useIdentityVersion(ui); // re-render when first-boot completes
    // Sign-in-on-demand: opened from the banner below, closed by the same
    // [x]/Escape as first boot. Keyed off BACKEND write-auth readiness
    // (status.writeAuthenticated), never the renderer identity echo — the
    // gateway's member list can show this human while this backend still has
    // no minted pair for it (Earl's candidate repro, thread m_dce1533b).
    const [signInOpen, setSignInOpen] = useState(false);
    useEffect(() => {
      void ui.store.refresh();
    }, []);
    // Successful login refreshes status (completeFirstBoot) — readiness
    // flipping true retires the on-demand wizard without a dismiss.
    const writeAuthenticated = snapshot.status?.writeAuthenticated === true;
    useEffect(() => {
      if (writeAuthenticated) setSignInOpen(false);
    }, [writeAuthenticated]);

    const view = typeof params.view === "string" ? params.view : "dashboard";
    const members = visibleMembers(snapshot.members);
    const online = members.filter((m) => isLivePresence(m.presence)).length;
    const sessions = new Set(members.map((m) => m.sessionId)).size;
    const machineSubagents = machineSubagentsFromSnapshot(snapshot);

    async function setGateway(url: string | null) {
      await ui.ctx.backend.invoke("set_gateway_url", { url });
      if (!url || url !== snapshot.status?.gatewayUrl) ui.store.noteAuthorityChange();
      await ui.store.refresh();
    }

    if (view === "loops") {
      const gateway = loopTargetGateway(snapshot);
      return <LoopsPage backend={ui.ctx.backend}
        targets={gateway ? [...members.map(member => member.name), ...snapshot.threads.map(thread => thread.name)] : []}
        gatewayUrl={gateway}
        onDashboard={() => updateParams({ view: "dashboard" })} />;
    }

    if (view === "links") {
      const initialNode =
        typeof params.node === "string" && params.node.trim()
          ? params.node.trim().toLowerCase()
          : null;
      return (
        <PeerLinksView
          ui={ui}
          initialNode={initialNode}
          onBack={() => updateParams({ view: "dashboard", node: undefined })}
        />
      );
    }
    if (view === "agents") {
      return (
        <AgentsView
          ui={ui}
          onBack={() => updateParams({ view: "dashboard" })}
        />
      );
    }
    if (view === "harnesses") {
      return (
        <HarnessesView
          ui={ui}
          onBack={() => updateParams({ view: "dashboard" })}
          onOpen={(harness) =>
            updateParams({ view: "harness-status", harness })
          }
        />
      );
    }
    if (view === "harness-status") {
      const harness =
        typeof params.harness === "string" ? params.harness : "codex";
      return (
        <HarnessStatusView
          ui={ui}
          harness={harness}
          onBack={() => updateParams({ view: "harnesses" })}
        />
      );
    }

    return (
      <div className="nx-dash" data-testid="nexus-dashboard">
        {!snapshot.gatewayOffline && (ui.showFirstBootWizard() || signInOpen) && (
          <Wizard
            ui={ui}
            onDismiss={() => {
              setSignInOpen(false);
              ui.dismissFirstBoot();
            }}
          />
        )}
        {snapshot.status?.connected &&
          !snapshot.status.writeAuthenticated &&
          !signInOpen && (
            // Connected != send-ready: without the cookie+csrf pair (or a
            // bearer) for THIS gateway, the composer's writable WS dies at
            // the socket. Offer sign-in loudly; never auto-modal.
            <div className="nx-banner" role="status" data-testid="nexus-signin">
              <span>
                Signed out — messaging agents needs a Nexus sign-in for this
                gateway.
              </span>
              <button type="button" onClick={() => setSignInOpen(true)}>
                Sign in
              </button>
            </div>
          )}
        <StatusBanner
          snapshot={snapshot}
          onRetry={() => void ui.store.refresh()}
          onSetGateway={setGateway}
        />
        {snapshot.status?.connected && (
          // Gateway stays reachable while CONNECTED too (operator request):
          // pointing Lens at another machine's gateway — e.g. an isolated
          // candidate container — must not require breaking the current one.
          <details
            className="nx-gateway-settings"
            data-testid="gateway-settings"
          >
            <summary>
              Gateway: {snapshot.status.gatewayUrl ?? "auto-detect"}
            </summary>
            <GatewayForm onSetGateway={setGateway} />
          </details>
        )}
        {snapshot.loading && !snapshot.status && (
          <div className="nx-skeleton" />
        )}
        <DashboardNavigation gatewayOffline={Boolean(snapshot.gatewayOffline)} ui={ui} members={members.length} online={online} sessions={sessions}
          channels={snapshot.threads.length} firstChannel={snapshot.threads[0]?.name}
          machineSubagents={machineSubagents}
          open={view => updateParams({ view })} />

        <div className="nx-dash-sect">
          <h3>Admin</h3>
          <div className="nx-admin-row">
            Agents &amp; credentials <span className="nx-soon">later</span>
          </div>
          <div className="nx-admin-row">
            Routing rules <span className="nx-soon">later</span>
          </div>
        </div>
      </div>
    );
  };
}

function DashboardNavigation({ ui, gatewayOffline, members, online, sessions, channels, firstChannel, machineSubagents, open }: {
  ui: NexusUi;
  gatewayOffline: boolean;
  members: number;
  online: number;
  sessions: number;
  channels: number;
  firstChannel?: string;
  machineSubagents: readonly RunningSubagentItem[];
  open(view: string): void;
}) {
  const { data, error } = useLoopsList(ui.ctx.backend);
  const loops = data?.loops ?? [];
  const attention = loops.filter(loop => loop.attention).length;
  const next = loops.flatMap(loop => loop.enabled && loop.next_run ? [loop.next_run] : [])
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const summary = [String(loops.length)];
  if (next) summary.push(`next ${loopTime(next)}`);
  if (attention) summary.push(`${attention} ${attention === 1 ? "needs" : "need"} attention`);
  return (
    <>
      <div className="nx-dash-cards">
        <button
          type="button"
          className="nx-card"
          onClick={() =>
            ui.openConversation("thread", firstChannel)
          }
        >
          <span className="nx-card-label">Channels</span>
          <span className="nx-card-sub">{channels}</span>
        </button>
        <button
          type="button"
          className="nx-card"
          onClick={() => open("agents")}
        >
          <span className="nx-card-label">Agents</span>
          <span className="nx-card-sub">
            {members} on the bus{!gatewayOffline && ` · ${online} online`}
          </span>
        </button>
        <button
          type="button"
          className="nx-card"
          onClick={() => open("agents")}
        >
          <span className="nx-card-label">Agent sessions</span>
          <span className="nx-card-sub">{sessions}</span>
        </button>
        <button
          type="button"
          className="nx-card"
          onClick={() => open("harnesses")}
        >
          <span className="nx-card-label">Harnesses</span>
          <span className="nx-card-sub">
            Hermes · Claude · Codex · opencode
          </span>
        </button>
        <button type="button" className="nx-card" onClick={() => open("loops")}>
          <span className="nx-card-label">Loops</span>
          <span className="nx-card-sub">{data ? summary.join(" · ") : error ? "Unavailable" : "Loading…"}</span>
        </button>
        <button
          type="button"
          className="nx-card"
          data-testid="nexus-dashboard-links-card"
          onClick={() => open("links")}
        >
          <span className="nx-card-label">Machines</span>
          <span className="nx-card-sub">Linked machines, invites &amp; Talk only</span>
        </button>
      </div>
      {machineSubagents.length > 0 ? (
        <div className="nx-dash-subagents-bar" data-testid="nexus-dashboard-subagents-bar">
          <SubagentListPopover
            items={machineSubagents}
            showParentAgent
            triggerVariant="pill"
            testId="nexus-dashboard-subagents"
          />
        </div>
      ) : null}
      <section className="nx-dash-sect" aria-label="Notification sources">
        <h3>Notification sources</h3>
        {error && <p role="status">{error}</p>}
        {loops.slice(0, 3).map(loop => (
          <div className="nx-admin-row" key={loop.id}>
            <b>{loop.name}</b><span>{loop.target ?? loop.kind}</span>
            <span className="nx-admin-spacer" />
            <span>{loop.attention || (loop.enabled === false ? "Off" : loop.next_run ? loopTime(loop.next_run) : loop.result)}</span>
          </div>
        ))}
        {data && !loops.length && <div className="nx-admin-row">No loops created yet</div>}
        <button type="button" className="nx-admin-row nx-admin-agent" onClick={() => open("loops")}>
          Open all loops <span className="nx-admin-spacer" />
          {data && <span>{data.candidates.length} found on this machine</span>} →
        </button>
      </section>
    </>
  );
}

function HarnessesView({
  ui,
  onBack,
  onOpen,
}: {
  ui: NexusUi;
  onBack: () => void;
  onOpen: (harness: string) => void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const members = visibleMembers(snapshot.members);
  return (
    <div className="nx-dash" data-testid="nexus-harnesses">
      {snapshot.gatewayOffline && <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />}
      <div className="nx-dash-sect">
        <h3>
          <button type="button" className="nx-ghostbtn" onClick={onBack}>
            ← Dashboard
          </button>
          Harnesses
        </h3>
        <div className="nx-harness-grid">
          {HARNESS_DESCRIPTORS.map((descriptor) => {
            const stats = harnessStats(
              members.filter(
                (member) => harnessKind(member.agent) === descriptor.id,
              ),
            );
            return (
              <button
                type="button"
                className="nx-harness-card"
                data-nxh={descriptor.id}
                key={descriptor.id}
                onClick={() => onOpen(descriptor.id)}
              >
                <div className="nx-harness-top">
                  <span className="nx-harness-mark" data-h={descriptor.id}>
                    <HarnessMark kind={descriptor.id} />
                  </span>
                  <div className="nx-harness-copy">
                    <div className="nx-harness-name">{descriptor.name}</div>
                  </div>
                  {!snapshot.gatewayOffline && <HarnessStatusLine status={stats.status} />}
                </div>
                <div className="nx-harness-foot">
                  <HarnessStat value={stats.agents} label="agents" />
                  <HarnessStat value={stats.sessions} label="sessions" />
                  <HarnessStat value="—" label="reqs today" />
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function HarnessStatusView({
  ui,
  harness,
  onBack,
}: {
  ui: NexusUi;
  harness: string;
  onBack: () => void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const descriptor = descriptorFor(harness);
  const members = visibleMembers(snapshot.members).filter(
    (member) => harnessKind(member.agent) === descriptor.id,
  );
  const stats = harnessStats(members);
  return (
    <div className="nx-dash" data-testid="nexus-harness-status">
      {snapshot.gatewayOffline && <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />}
      <div className="nx-dash-sect">
        <h3>
          <button type="button" className="nx-ghostbtn" onClick={onBack}>
            ← Harnesses
          </button>
          {descriptor.name} status
        </h3>
        <div className="nx-status-hero">
          <span className="nx-harness-mark" data-h={descriptor.id}>
            <HarnessMark kind={descriptor.id} />
          </span>
          <div className="nx-status-htext">
            <h2>{descriptor.name}</h2>
            {!snapshot.gatewayOffline && <div className="nx-harness-statusline">
              <span className={`nx-hdot nx-hdot-${stats.status}`} />
              {statusLabel(stats.status)}
            </div>}
            <div className="nx-status-sub">
              {stats.agents} agents · {stats.sessions} sessions on the
              bus
            </div>
          </div>
        </div>
        <div className="nx-status-tiles">
          <StatusTile label="Requests today" value="—" />
          <StatusTile label="Tokens today" value="—" />
          <StatusTile label={snapshot.gatewayOffline ? "Sessions" : "Active sessions"} value={stats.sessions} />
          <StatusTile label="Agents" value={stats.agents} />
        </div>
        <div className="nx-admin-row">
          Gateway usage counters are not available yet
          <span className="nx-soon">pending</span>
        </div>
      </div>
      <div className="nx-dash-sect">
        <h3>Agents on {descriptor.name}</h3>
        {members.length ? (
          members.map((member) => {
            const remoteNode = remoteNodeOf(member);
            return (
              <button
                type="button"
                className="nx-admin-row nx-admin-agent"
                key={`${member.agentId ?? "agent"}:${member.sessionId}`}
                onClick={() =>
                  ui.openAgentSession(member.name, {
                    agentId: member.agentId ?? "",
                    sessionId: member.sessionId,
                    ...(remoteNode ? { node: remoteNode } : {}),
                  })
                }
              >
                <span className="nx-agent-av">
                  <Identicon name={member.name} />
                </span>
                <b>{member.name}</b>
                <code>{shortSession(member.sessionId)}</code>
                <span className="nx-admin-spacer" />
                {!snapshot.gatewayOffline && <>
                <Presence on={isLivePresence(member.presence)} />
                <span className="nx-state nx-state-active">
                  {member.presence === "busy"
                    ? "busy"
                    : isLivePresence(member.presence)
                      ? "active"
                      : "idle"}
                </span></>}
              </button>
            );
          })
        ) : (
          <div className="nx-admin-row">
            No agents currently bound to this harness
            <span className="nx-soon">idle</span>
          </div>
        )}
      </div>
    </div>
  );
}

function HarnessStat({
  value,
  label,
}: {
  value: number | string;
  label: string;
}) {
  return (
    <div className="nx-harness-stat">
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

function StatusTile({
  label,
  value,
}: {
  label: string;
  value: number | string;
}) {
  return (
    <div className="nx-tile">
      <span className="nx-tile-label">{label}</span>
      <span className="nx-tile-val">{value}</span>
    </div>
  );
}

function HarnessStatusLine({ status }: { status: "good" | "idle" }) {
  return (
    <span className="nx-harness-statusline">
      <span className={`nx-hdot nx-hdot-${status}`} />
      {statusLabel(status)}
    </span>
  );
}

function harnessStats(
  members: readonly { sessionId: string; presence: string }[],
) {
  const sessions = new Set(
    members.map((member) => member.sessionId).filter(Boolean),
  ).size;
  return {
    agents: members.length,
    sessions,
    status: members.some((member) => isLivePresence(member.presence))
      ? ("good" as const)
      : ("idle" as const),
  };
}

function statusLabel(status: "good" | "idle"): string {
  return status === "good" ? "connected" : "standby";
}

function descriptorFor(harness: string): HarnessDescriptor {
  const fallback = HARNESS_DESCRIPTORS[0] as HarnessDescriptor;
  return (
    HARNESS_DESCRIPTORS.find((item) => item.id === harnessKind(harness)) ??
    fallback
  );
}

function AgentsView({ ui, onBack }: { ui: NexusUi; onBack: () => void }) {
  const snapshot = useNexusSnapshot(ui.store);

  return (
    <div className="nx-dash" data-testid="nexus-agents">
      {snapshot.gatewayOffline && <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />}
      <div className="nx-dash-sect">
        <h3>
          <button type="button" className="nx-ghostbtn" onClick={onBack}>
            ← Dashboard
          </button>
          Agents — {visibleMembers(snapshot.members).length} on the bus
        </h3>
        {!snapshot.gatewayOffline && <LaunchAgentForm
          ui={ui}
          onLaunched={(result) => openAgentTerminal(ui, result.name)}
        />}
        <AgentsGrid ui={ui} />
      </div>
    </div>
  );
}
