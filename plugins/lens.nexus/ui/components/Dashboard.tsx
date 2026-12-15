// The Nexus dashboard — the surface the rail item opens (wire-locked shape:
// label-led nav tiles, registered notification sources, admin rows, wizard).
import { useEffect, useRef, useState } from "react";
import { ArrowRight, Settings } from "lucide-react";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { useIdentityVersion, useNexusSnapshot } from "../hooks";
import {
  agentActivityLine,
  harnessKind,
  isLivePresence,
  machineSubagentsFromSnapshot,
  remoteNodeOf,
  shortSession,
  visibleMembers,
  type NexusMember,
  type RunningSubagentItem,
} from "../model";
import { SubagentListPopover } from "@/ui/features/subagents";
import {
  HARNESS_DESCRIPTORS,
  harnessControlSupport,
  type HarnessDescriptor,
} from "../harnesses";
import { LoopsPage } from "../LoopsPage";
import { Toggle } from "../LoopInspector";
import "../loops.css";
import {
  loopSchedule,
  loopTargetGateway,
  loopTime,
  useLoopsList,
  type LoopRow,
} from "../loopsApi";
import { AgentsGrid } from "./AgentsGrid";
import { DevicesRemoteAccessView } from "./DevicesRemoteAccessView";
import { LaunchAgentForm } from "./LaunchAgentForm";
import { PeerLinksView } from "./PeerLinksView";
import {
  NexusSettingsView,
  normalizeNexusSettingsSection,
} from "./NexusSettingsView";
import {
  NexusManagerView,
  normalizeNexusManagerSection,
} from "./NexusManagerView";
import { openAgentTerminal } from "../agentBrief";
import { GatewayOfflineMark, StatusBanner } from "./StatusBanner";
import { Wizard } from "./Wizard";
import { HarnessMark, Presence } from "../shared";
import { Identicon } from "../identicon";

function gatewayChipLabel(url: string | null | undefined): string {
  const raw = (url ?? "").trim();
  if (!raw) return "Gateway · local";
  return `Gateway · ${raw.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}`;
}

export function makeDashboard(ui: NexusUi) {
  return function NexusDashboard({ params }: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    useIdentityVersion(ui); // re-render when first-boot completes
    // Sign-in-on-demand: opened from the banner below, closed by the same
    // [x]/Escape as first boot. Keyed off BACKEND write-auth readiness
    // (status.writeAuthenticated), never the renderer identity echo — the
    // gateway's member list can show this human while this backend still has
    // no minted pair for it (Owner's candidate repro, thread m_dce1533b).
    const [signInOpen, setSignInOpen] = useState(false);
    const openDashboardView = (nextParams: Record<string, string>) => {
      ui.ctx.nav.openSurface("nexus", nextParams, { title: "Nexus" });
    };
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

    if (view === "loops" || view === "jobs") {
      const gateway = loopTargetGateway(snapshot);
      return <LoopsPage backend={ui.ctx.backend}
        targets={gateway ? [...members.map(member => member.name), ...snapshot.threads.map(thread => thread.name)] : []}
        gatewayUrl={gateway}
        onDashboard={() => openDashboardView({})} />;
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
          onBack={() => openDashboardView({})}
          onOpenDevices={() => openDashboardView({ view: "devices" })}
        />
      );
    }
    if (view === "devices") {
      return (
        <DevicesRemoteAccessView
          ui={ui}
          onBack={() => openDashboardView({})}
          onOpenPeerLinks={() => openDashboardView({ view: "links" })}
        />
      );
    }
    if (view === "manager") {
      const availableIdentities = members
        .filter((m) => Boolean(m.agentId))
        .map((m) => ({
          agentId: m.agentId ?? m.name,
          name: m.name,
          harness: harnessKind(m.agent),
        }));
      return (
        <NexusManagerView
          backend={ui.ctx.backend}
          initialSection={normalizeNexusManagerSection(params.section)}
          availableIdentities={availableIdentities}
          onBack={() => openDashboardView({ view: "dashboard" })}
        />
      );
    }
    if (view === "settings") {
      return (
        <NexusSettingsView
          ui={ui}
          section={normalizeNexusSettingsSection(params.section)}
          onSection={(section) => openDashboardView({ view: "settings", section })}
          onBack={() => openDashboardView({ view: "dashboard" })}
          onSetGateway={setGateway}
        />
      );
    }

    if (view === "agents") {
      return (
        <AgentsView
          ui={ui}
          onBack={() => openDashboardView({})}
        />
      );
    }
    if (view === "harnesses") {
      return (
        <HarnessesView
          ui={ui}
          onBack={() => openDashboardView({})}
          onOpen={(harness) => {
            openDashboardView({ view: "harness-status", harness });
          }}
        />
      );
    }
    if (view === "harness-status") {
      const rawHarness = typeof params.harness === "string" ? params.harness.trim() : "";
      const harness = HARNESS_DESCRIPTORS.some((item) => item.id === rawHarness)
        ? rawHarness
        : "codex";
      return (
        <HarnessStatusView
          ui={ui}
          harness={harness}
          onBack={() => openDashboardView({ view: "harnesses" })}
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
        <header className="nx-hero">
          <div className="nx-hero-copy">
            <h1>Nexus Bus</h1>
            <p>
              Local agent message bus, fleet status, and recurring workspace
              jobs.
            </p>
          </div>
          <div className="nx-hero-acts">
            {snapshot.status?.connected ? (
              <button
                type="button"
                className="nx-tag nx-tag-good nx-tag-btn"
                data-testid="gateway-settings"
                title="Configure Gateway connection"
                onClick={() =>
                  openDashboardView({ view: "settings", section: "gateway" })
                }
              >
                {gatewayChipLabel(snapshot.status.gatewayUrl)}
              </button>
            ) : (
              <button
                type="button"
                className="nx-tag nx-tag-btn"
                data-testid="gateway-settings"
                title="Configure Gateway connection"
                onClick={() =>
                  openDashboardView({ view: "settings", section: "gateway" })
                }
              >
                Gateway · offline
              </button>
            )}
            <button
              type="button"
              className="nx-qbtn"
              onClick={() =>
                openDashboardView({ view: "settings", section: "memory" })
              }
            >
              <Settings size={13} aria-hidden="true" />
              <span>Settings</span>
            </button>
          </div>
        </header>
        {snapshot.loading && !snapshot.status && (
          <div className="nx-skeleton" />
        )}
        <DashboardNavigation
          gatewayOffline={Boolean(snapshot.gatewayOffline)}
          ui={ui}
          members={members}
          online={online}
          sessions={sessions}
          channels={snapshot.threads.length}
          firstChannel={snapshot.threads[0]?.name}
          machineSubagents={machineSubagents}
          open={(nextView, section) =>
            openDashboardView(
              section ? { view: nextView, section } : { view: nextView },
            )
          }
        />
      </div>
    );
  };
}

function DashboardNavigation({
  ui,
  gatewayOffline,
  members,
  online,
  sessions,
  channels,
  firstChannel,
  machineSubagents,
  open,
}: {
  ui: NexusUi;
  gatewayOffline: boolean;
  members: readonly NexusMember[];
  online: number;
  sessions: number;
  channels: number;
  firstChannel?: string;
  machineSubagents: readonly RunningSubagentItem[];
  open(view: string, section?: string): void;
}) {
  const { data, error, refresh } = useLoopsList(ui.ctx.backend);
  const [pendingJobIds, setPendingJobIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const pendingJobIdsRef = useRef<Set<string>>(new Set());
  const loops = data?.loops ?? [];
  const candidates = data?.candidates ?? [];
  const activeCount = loops.filter((loop) => loop.enabled === true).length;
  const pausedCount = loops.filter((loop) => loop.enabled === false).length;
  const attentionCount = loops.filter((loop) => loop.attention).length;
  const recentJobs = loops.slice(0, 3);
  const totalJobs = loops.length + candidates.length;

  const toggleJob = async (job: LoopRow) => {
    if (pendingJobIdsRef.current.has(job.id)) return;
    pendingJobIdsRef.current.add(job.id);
    setPendingJobIds(new Set(pendingJobIdsRef.current));
    try {
      await ui.ctx.backend.invoke("loops_set_enabled", {
        loopId: job.id,
        enabled: !job.enabled,
      });
      await refresh();
    } catch {
      // Refresh reconciles authoritative state on failure.
      await refresh();
    } finally {
      pendingJobIdsRef.current.delete(job.id);
      setPendingJobIds(new Set(pendingJobIdsRef.current));
    }
  };

  return (
    <>
      <div className="nx-metrics">
        <button
          type="button"
          className="nx-metric-tile nx-metric-tile-btn"
          onClick={() => open("agents")}
        >
          <span className="nx-metric-lbl">Online</span>
          <span className="nx-metric-val">
            {gatewayOffline ? "—" : online}
          </span>
          <span className="nx-metric-sub">
            {members.length} on the bus{!gatewayOffline && ` · ${online} online`}
          </span>
        </button>
        <button
          type="button"
          className="nx-metric-tile nx-metric-tile-btn"
          onClick={() => ui.openConversation("thread", firstChannel)}
        >
          <span className="nx-metric-lbl">Channels</span>
          <span className="nx-metric-val">{channels}</span>
          <span className="nx-metric-sub">active threads</span>
        </button>
        <button
          type="button"
          className="nx-metric-tile nx-metric-tile-btn"
          onClick={() => open("loops")}
        >
          <span className="nx-metric-lbl">Active Jobs</span>
          <span className="nx-metric-val">{data ? activeCount : "—"}</span>
          <span className="nx-metric-sub">
            {error
              ? "unavailable"
              : !data
                ? "loading…"
                : attentionCount > 0
                  ? `${attentionCount} needs attention`
                  : `${pausedCount} paused`}
          </span>
        </button>
        <button
          type="button"
          className="nx-metric-tile nx-metric-tile-btn"
          onClick={() => open("agents")}
        >
          <span className="nx-metric-lbl">Sessions</span>
          <span className="nx-metric-val">{sessions}</span>
          <span className="nx-metric-sub">agent sessions</span>
        </button>
        <button
          type="button"
          className="nx-metric-tile nx-metric-tile-btn"
          onClick={() => open("harnesses")}
        >
          <span className="nx-metric-lbl">Harnesses</span>
          <span className="nx-metric-val">{HARNESS_DESCRIPTORS.length}</span>
          <span className="nx-metric-sub">configured harnesses</span>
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
        <button
          type="button"
          className="nx-card"
          data-testid="nexus-dashboard-devices-card"
          onClick={() => open("devices")}
        >
          <span className="nx-card-label">Devices</span>
          <span className="nx-card-sub">Owner devices &amp; remote access</span>
        </button>
      </div>

      {machineSubagents.length > 0 ? (
        <div
          className="nx-dash-subagents-bar"
          data-testid="nexus-dashboard-subagents-bar"
        >
          <SubagentListPopover
            items={machineSubagents}
            showParentAgent
            triggerVariant="pill"
            testId="nexus-dashboard-subagents"
          />
        </div>
      ) : null}

      <section className="nx-dash-sect" aria-label="Recurring jobs">
        <div className="nx-sec-head">
          <h2>Recurring jobs</h2>
          <span className="nx-quiet-cnt">{loops.length}</span>
          {totalJobs > recentJobs.length ? (
            <span className="nx-sec-sub">
              most recent of {totalJobs}
            </span>
          ) : null}
          <span className="nx-admin-spacer" />
          <button
            type="button"
            className="nx-qbtn"
            onClick={() => open("loops")}
          >
            <span>All jobs</span>
            <ArrowRight size={12} aria-hidden="true" />
          </button>
        </div>
        {error ? <p role="status" className="nx-sec-err">{error}</p> : null}
        <div className="nx-hairline-list">
          {recentJobs.map((job) => {
            const summaryText =
              job.attention ||
              job.command?.trim() ||
              (job.target ? `→ ${job.target}` : job.kind);
            const scheduleText =
              loopSchedule(job.schedule) ||
              (job.next_run ? loopTime(job.next_run) : job.kind);
            return (
              <div
                className="nx-hrow"
                key={job.id}
                data-off={job.enabled === false ? "true" : undefined}
              >
                <span
                  className={`nx-sdot${job.enabled ? " is-online" : ""}`}
                  aria-hidden="true"
                />
                <button
                  type="button"
                  className="nx-hrow-mid nx-hrow-link"
                  onClick={() => open("loops")}
                >
                  <span className="nx-hrow-title nx-mono">{job.name}</span>
                  <span className="nx-hrow-sub">
                    {summaryText}
                    {job.target && job.command?.trim() ? ` · → ${job.target}` : ""}
                  </span>
                </button>
                <span className="nx-tag">{scheduleText}</span>
                <Toggle
                  row={job}
                  busy={pendingJobIds.has(job.id)}
                  toggle={() => void toggleJob(job)}
                />
              </div>
            );
          })}
          {data && loops.length === 0 ? (
            <div className="nx-empty-row">
              No jobs created yet
              {candidates.length > 0
                ? ` · ${candidates.length} found on this machine`
                : ""}
            </div>
          ) : null}
        </div>
      </section>

      <section className="nx-dash-sect" aria-label="Connected agents">
        <div className="nx-sec-head">
          <h2>Connected agents</h2>
          <span className="nx-quiet-cnt">{members.length}</span>
          <span className="nx-admin-spacer" />
          <button
            type="button"
            className="nx-qbtn"
            onClick={() => open("agents")}
          >
            <span>Manage agents</span>
            <ArrowRight size={12} aria-hidden="true" />
          </button>
        </div>
        <div className="nx-hairline-list">
          {members.length === 0 ? (
            <div className="nx-empty-row">No agents connected yet.</div>
          ) : (
            members.map((member) => {
              const subline =
                !gatewayOffline && member.currentWork?.trim()
                  ? agentActivityLine(member)
                  : isLivePresence(member.presence)
                    ? "Idle"
                    : "Offline";
              return (
                <div
                  className="nx-hrow"
                  key={`${member.agentId ?? "agent"}:${member.sessionId || member.name}`}
                >
                  <button
                    type="button"
                    className="nx-hrow-agent-btn"
                    onClick={() =>
                      ui.openAgentSession(member.name, {
                        agentId: member.agentId ?? "",
                        sessionId: member.sessionId,
                      })
                    }
                  >
                    <span className="nx-agent-av">
                      <Identicon name={member.name} />
                    </span>
                    <span className="nx-hrow-mid">
                      <span className="nx-hrow-title">{member.name}</span>
                      <span className="nx-hrow-sub">{subline}</span>
                    </span>
                  </button>
                  <span
                    className="nx-hrow-harness"
                    title={member.agent}
                    aria-hidden="true"
                  >
                    <HarnessMark kind={harnessKind(member.agent)} />
                  </span>
                </div>
              );
            })
          )}
        </div>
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
      {(() => {
        const controls = harnessControlSupport(descriptor.id);
        if (!controls) return null;
        const rows = [
          { id: "model-headed", title: "Model switch · headed", entry: controls.modelSwitch.headed },
          { id: "model-headless", title: "Model switch · headless", entry: controls.modelSwitch.headless },
          { id: "compact-headed", title: "Compact · headed", entry: controls.compact.headed },
          { id: "compact-headless", title: "Compact · headless", entry: controls.compact.headless },
        ];
        return (
          <div className="nx-dash-sect" data-testid="nexus-harness-controls">
            <h3>Chat controls</h3>
            {rows.map(({ id, title, entry }) => (
              <div
                className="nx-admin-row"
                key={id}
                data-testid={`nexus-harness-control-${id}`}
                data-support={entry.level}
                title={entry.detail}
              >
                <span>{title}</span>
                <span className="nx-admin-spacer" />
                <span className="nx-soon">{entry.label}</span>
              </div>
            ))}
          </div>
        );
      })()}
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
