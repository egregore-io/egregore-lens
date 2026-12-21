// The Nexus dashboard (home): hero, census, agents, conversations,
// featured question, jobs, activity and doorways; plus the view router.
import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  Gauge,
  Hash,
  MessagesSquare,
  Network,
  Repeat,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  SquareTerminal,
  Sunrise,
  Users,
  Workflow,
} from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import {
  DashboardActivity,
  NeedsInputCard,
  RecentConversations,
} from "./DashboardActivity";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { useIdentityVersion, useNexusSnapshot } from "../hooks";
import {
  agentActivityLine,
  harnessKind,
  isHumanMember,
  isLivePresence,
  isRemoteMember,
  machineSubagentsFromSnapshot,
  remoteNodeOf,
  agentMembers,
  visibleMembers,
  type NexusMember,
  type RunningSubagentItem,
} from "../model";
import { HARNESS_DESCRIPTORS } from "../harnesses";
import { signInHostFromUi } from "../accountSignIn";
import { LoopsPage } from "../LoopsPage";
import "../loops.css";
import {
  humanKind,
  loopSchedule,
  loopTargetGateway,
  loopTime,
  useLoopsList,
} from "../loopsApi";
import {
  Avatar,
  NexusDirectory,
  memberProject,
  openProfile,
  sessionRows,
} from "./NexusDirectory";
import { jobTargetMember } from "../JobParts";
import {
  McpAccessView,
  normalizeMcpAccessTab,
} from "./McpAccessView";
import {
  AgentsView,
  HarnessStatusView,
  HarnessesView,
} from "./AgentDirectory";
import {
  DevicesRemoteAccessView,
  devicesPageFromParams,
} from "./DevicesRemoteAccessView";
import { PeerLinksView, peerLinksPageFromParams } from "./PeerLinksView";
import {
  NexusSettingsView,
  normalizeNexusSettingsSection,
} from "./NexusSettingsView";
import {
  NexusManagerView,
  normalizeNexusManagerSection,
} from "./NexusManagerView";
import { FilterAgentsView } from "./RailPages";
import { AgentActionsView, MoreView, SessionControlsView } from "./DetailPages";
import { AgentMemoryView } from "./AgentMemoryPage";
import { NewAgentView } from "./NewAgentPage";
import { StatusBanner } from "./StatusBanner";
import {
  FirstConversationHome,
  OfflineHome,
  ReadOnlyHome,
  homeState,
} from "./HomeStates";
import { Wizard } from "./Wizard";
import { HarnessMark } from "./HarnessMark";
import { DetailPage, ListRow, Panel, StatePanel, StatusPill } from "./kit";
import { avatarForMember } from "../store";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";

function gatewayWriter(ui: NexusUi, current?: string | null) {
  return async (url: string | null) => {
    await ui.ctx.backend.invoke("set_gateway_url", { url });
    if (!url || url !== current) ui.store.noteAuthorityChange();
    await ui.store.refresh();
  };
}

export function makeNexusSettings(ui: NexusUi) {
  return function NexusSettingsSurface({ params, updateParams }: SurfaceRenderProps) {
    const section = normalizeNexusSettingsSection(params.sectionId);
    useEffect(() => { void ui.store.refresh(); }, []);
    return <NexusSettingsView
      key={section}
      hosted
      ui={ui}
      section={section}
      onSection={sectionId => updateParams({ sectionId })}
      onBack={() => ui.ctx.nav.openSurface("nexus", {}, { title: "Nexus" })}
      onSetGateway={url => gatewayWriter(ui, ui.store.getSnapshot().status?.gatewayUrl)(url)}
    />;
  };
}

export function makeDashboard(ui: NexusUi) {
  return function NexusDashboard({ params, updateParams }: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const jobRoles = useJobRoles();
    useIdentityVersion(ui); // re-render when first-boot completes
    // Sign-in-on-demand: opened from the banner below, closed by the same
    // [x]/Escape as first boot. Keyed off BACKEND write-auth readiness
    // (status.writeAuthenticated), never the renderer identity echo — the
    // gateway's member list can show this human while this backend still has
    // no minted pair for it (Operator's candidate repro, thread m_dce1533b).
    const [signInOpen, setSignInOpen] = useState(false);
    // "Keep reading" leaves the signed-out page for this visit.
    const [keepReading, setKeepReading] = useState(false);
    const openDashboardView = (nextParams: Record<string, string>) => {
      if (nextParams.view === "settings" && !nextParams.model && ui.ctx.nav.openSettings?.("settings", nextParams.section)) return;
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
    // Settings · Gateway · Reconnect opens the same on-demand sign-in.
    useEffect(() => {
      if (params.signin === "1") setSignInOpen(true);
    }, [params.signin]);

    const view = typeof params.view === "string" ? params.view : "dashboard";
    const members = visibleMembers(snapshot.members);
    const agents = agentMembers(snapshot.members, snapshot.runtimes);
    const online = agents.filter((m) => isLivePresence(m.presence)).length;
    const sessions = sessionRows(snapshot).length;
    const machineSubagents = machineSubagentsFromSnapshot(snapshot);
    const archived = ui.archivedThreadNames?.();
    const liveThreads = snapshot.threads.filter((t) => !archived?.has(t.name));

    const setGateway = gatewayWriter(ui, snapshot.status?.gatewayUrl);

    if (["profile", "sessions", "activity"].includes(view))
      return <NexusDirectory ui={ui} snapshot={snapshot} params={params} />;
    if (view === "loops" || view === "jobs") {
      const gateway = loopTargetGateway(snapshot);
      return (
        <LoopsPage
          backend={ui.ctx.backend}
          initialQuery={typeof params.job === "string" ? params.job : undefined}
          targets={
            gateway
              ? [
                  ...members.map((member) => member.name),
                  ...snapshot.threads.map((thread) => thread.name),
                ]
              : []
          }
          gatewayUrl={gateway}
          owners={members.flatMap((m) =>
            m.agentId && !isRemoteMember(m) && !isHumanMember(m)
              ? [{ agentId: m.agentId, name: m.name }]
              : [],
          ).filter((o, i, all) => all.findIndex((x) => x.agentId === o.agentId) === i)}
          onDashboard={() => openDashboardView({})}
          onOpenAgent={(target) => {
            const member = jobTargetMember(members, target);
            if (member) openProfile(ui, member);
          }}
        />
      );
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
          initialPage={peerLinksPageFromParams(params)}
          onBack={() => openDashboardView({})}
          onOpenDevices={(page) =>
            openDashboardView(page ? { view: "devices", page } : { view: "devices" })
          }
        />
      );
    }
    if (view === "devices" || view === "reach") {
      return (
        <DevicesRemoteAccessView
          ui={ui}
          initialPage={devicesPageFromParams(params)}
          onBack={() => openDashboardView({})}
          onOpenPeerLinks={() => openDashboardView({ view: "links" })}
          onOpenSettings={(section) =>
            openDashboardView(section ? { view: "settings", section } : { view: "settings" })
          }
        />
      );
    }
    if (view === "manager") {
      const availableIdentities = members
        .filter((m) => Boolean(m.agentId))
        .map((m) => ({
          agentId: m.agentId!,
          name: m.name,
          harness: harnessKind(m.agent),
          role:
            [
              resolveJobRole(jobRoles, m.jobRole)?.label ?? m.role,
              memberProject(m),
            ]
              .filter(Boolean)
              .join(" · ") || undefined,
          avatar: avatarForMember(m, snapshot.avatars).seed,
        }));
      return (
        <NexusManagerView
          backend={ui.ctx.backend}
          signIn={signInHostFromUi(ui) ?? undefined}
          addAccountRequest={typeof params.addAccountRequest === "string" ? params.addAccountRequest : undefined}
          onAccountRequestHandled={() => updateParams({ addAccountRequest: "" })}
          initialSection={normalizeNexusManagerSection(params.section)}
          availableIdentities={availableIdentities}
          runtimes={snapshot.runtimes}
          initialAgentId={
            typeof params.agentId === "string" ? params.agentId : undefined
          }
          onOpenSettings={(section, model) =>
            openDashboardView(
              model ? { view: "settings", section, model } : { view: "settings", section },
            )
          }
          onOpenProfile={(agentId) => {
            const member = members.find((m) => m.agentId === agentId);
            if (member) openProfile(ui, member);
          }}
        />
      );
    }
    if (view === "mcp-access") {
      return (
        <McpAccessView
          ui={ui}
          snapshot={snapshot}
          initialAgentId={typeof params.agentId === "string" ? params.agentId : undefined}
          initialTab={normalizeMcpAccessTab(params.tab)}
          initialProvider={typeof params.provider === "string" ? params.provider : undefined}
          onBack={() => openDashboardView({})}
        />
      );
    }
    if (view === "settings") {
      return (
        <NexusSettingsView
          ui={ui}
          section={normalizeNexusSettingsSection(params.section)}
          voiceModel={typeof params.model === "string" ? params.model : undefined}
          onSection={(section) =>
            openDashboardView({ view: "settings", section })
          }
          onBack={() => openDashboardView({ view: "dashboard" })}
          onSetGateway={setGateway}
        />
      );
    }

    if (view === "more") return <MoreView ui={ui} />;
    if (view === "new-agent") return <NewAgentView ui={ui} />;
    if (view === "agent-actions") return <AgentActionsView ui={ui} params={params} />;
    if (view === "session-controls")
      return <SessionControlsView ui={ui} params={params} />;
    if (view === "agent-memory") return <AgentMemoryView ui={ui} params={params} />;
    if (view === "agents") return <AgentsView ui={ui} />;
    if (view === "filters") return <FilterAgentsView ui={ui} />;
    if (view === "harnesses") return <HarnessesView ui={ui} />;
    if (view === "harness-status") {
      const rawHarness =
        typeof params.harness === "string" ? params.harness.trim() : "";
      const harness = HARNESS_DESCRIPTORS.some((item) => item.id === rawHarness)
        ? rawHarness
        : "codex";
      return <HarnessStatusView ui={ui} harness={harness} />;
    }

    const wizard =
      !snapshot.gatewayOffline && (ui.showFirstBootWizard() || signInOpen) ? (
        <Wizard
          ui={ui}
          onDismiss={() => {
            setSignInOpen(false);
            ui.dismissFirstBoot();
          }}
          onSetUpPasskey={() => {
            setSignInOpen(false);
            ui.dismissFirstBoot();
            openDashboardView({ view: "devices", page: "signup" });
          }}
        />
      ) : null;
    const agentCount = agents.length;
    const state = homeState({
      // Unreachable with nothing saved. With saved data (gatewayOffline) the
      // dashboard stays, showing that data and the offline mark.
      offline:
        !snapshot.gatewayOffline &&
        snapshot.status != null &&
        !snapshot.status.connected,
      connected: snapshot.status?.connected === true,
      writeAuthenticated,
      keepReading,
      agents: agentCount,
      channels: liveThreads.length,
      loading: snapshot.loading,
    });
    if (state === "offline")
      return (
        <OfflineHome
          onCheckConnection={() =>
            openDashboardView({ view: "settings", section: "gateway" })
          }
          onSavedMessages={() => openDashboardView({ view: "sessions" })}
          onTryAgain={() => ui.store.refresh()}
        />
      );
    if (state === "read-only")
      return (
        <>
          {wizard}
          <ReadOnlyHome
            onSignIn={() => setSignInOpen(true)}
            onKeepReading={() => setKeepReading(true)}
          />
        </>
      );
    if (state === "empty")
      return (
        <>
          {wizard}
          <FirstConversationHome
            ui={ui}
            onConnectGateway={() =>
              openDashboardView({ view: "settings", section: "gateway" })
            }
            onAcceptInvite={() => openDashboardView({ view: "links" })}
          />
        </>
      );

    return (
      <DetailPage className="nx-landing" data-testid="nexus-dashboard">
        {wizard}
        <StatusBanner
          snapshot={snapshot}
          onRetry={() => void ui.store.refresh()}
          onSetGateway={setGateway}
        />
        <DashboardActivity
          ui={ui}
          snapshot={snapshot}
          onGateway={() =>
            openDashboardView({ view: "settings", section: "gateway" })
          }
        />
        {snapshot.loading && !snapshot.status && (
          <div className="nx-skeleton" />
        )}
        <DashboardNavigation
          gatewayOffline={Boolean(snapshot.gatewayOffline)}
          ui={ui}
          members={agents}
          online={online}
          sessions={sessions}
          channels={liveThreads.length}
          snapshot={snapshot}
          firstChannel={liveThreads[0]?.name}
          machineSubagents={machineSubagents}
          open={(nextView, section) =>
            openDashboardView(
              section ? { view: nextView, section } : { view: nextView },
            )
          }
        />
      </DetailPage>
    );
  };
}

const JOB_ICON = {
  reminder: Sunrise,
  script: SquareTerminal,
  watcher: Repeat,
} as const;

function DashboardNavigation({
  ui,
  gatewayOffline,
  members,
  online,
  sessions,
  channels,
  snapshot,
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
  snapshot: ReturnType<typeof useNexusSnapshot>;
  firstChannel?: string;
  machineSubagents: readonly RunningSubagentItem[];
  open(view: string, section?: string): void;
}) {
  const { data, error } = useLoopsList(ui.ctx.backend);
  const loops = data?.loops ?? [];
  const activeCount = loops.filter((loop) => loop.enabled === true).length;
  const recentJobs = loops.slice(0, 3);
  const census = [
    { id: "agents", label: "Online", Icon: Users, value: gatewayOffline ? "—" : online },
    { id: "channels", label: "Channels", Icon: Hash, value: channels },
    { id: "loops", label: "Active jobs", Icon: CalendarClock, value: data ? activeCount : "—" },
    { id: "sessions", label: "Sessions", Icon: MessagesSquare, value: sessions },
    { id: "harnesses", label: "Harnesses", Icon: SquareTerminal, value: HARNESS_DESCRIPTORS.length },
  ];
  const doorways = [
    { id: "manager", label: "Manager", sub: "Accounts & usage", Icon: Gauge },
    { id: "mcp-access", label: "MCP access", sub: "Hub grants & history", Icon: ShieldCheck, testId: "nexus-dashboard-mcp-access-card" },
    { id: "links", label: "Machines", sub: "Links & invitations", Icon: Network, testId: "nexus-dashboard-links-card" },
    { id: "devices", label: "Devices", sub: "Remote access", Icon: Smartphone, testId: "nexus-dashboard-devices-card" },
    { id: "settings", section: "memory", label: "Settings", sub: "Memory & voice", Icon: SlidersHorizontal },
  ];
  return (
    <>
      <nav className="nx-census" aria-label="Nexus at a glance">
        {census.map(({ id, label, Icon, value }) => (
          <button
            key={id}
            type="button"
            onClick={() =>
              id === "channels" ? ui.openConversation("thread", firstChannel) : open(id)
            }
          >
            <span>
              <Icon size={15} aria-hidden="true" />
              {label}
            </span>
            <strong>{value}</strong>
          </button>
        ))}
      </nav>

      <div className="nx-split">
        <div className="nx-stack">
          <Panel
            title="Connected agents"
            aria-label="Connected agents"
            action={
              <Button variant="outline" onClick={() => open("agents")}>
                <ArrowUpRight size={14} aria-hidden="true" />
                All agents
              </Button>
            }
          >
            {members.slice(0, 5).map((member) => (
              <ListRow
                key={`${member.agentId ?? "agent"}:${member.sessionId || member.name}`}
                onClick={() =>
                  ui.openAgentSession(member.name, {
                    agentId: member.agentId ?? "",
                    sessionId: member.sessionId,
                    ...(remoteNodeOf(member) ? { node: remoteNodeOf(member)! } : {}),
                  })
                }
                leading={<Avatar m={member} snapshot={snapshot} />}
                title={member.name}
                subtitle={
                  gatewayOffline
                    ? "Offline"
                    : member.currentWork?.trim()
                      ? agentActivityLine(member)
                      : isLivePresence(member.presence)
                        ? "Available"
                        : "Offline"
                }
                trailing={<HarnessMark harness={harnessKind(member.agent)} size={17} />}
              />
            ))}
            {members.length === 0 &&
              (snapshot.loading ? (
                <StatePanel tone="loading" title="Loading agents…" />
              ) : (
                <StatePanel
                  title="No agents connected yet"
                  body="Launch an agent to get started."
                />
              ))}
          </Panel>
          <RecentConversations ui={ui} snapshot={snapshot} />
        </div>
        <div className="nx-stack">
          <NeedsInputCard ui={ui} snapshot={snapshot} />
          <Panel
            title="Recurring jobs"
            aria-label="Recurring jobs"
            action={
              <Button variant="outline" onClick={() => open("loops")}>
                <ArrowUpRight size={14} aria-hidden="true" />
                All jobs
              </Button>
            }
          >
            {recentJobs.map((job) => {
              const Icon = JOB_ICON[job.kind] ?? Repeat;
              return (
                <ListRow
                  key={job.id}
                  onClick={() => open("loops")}
                  data-off={job.enabled === false ? "true" : undefined}
                  leading={<Icon size={17} aria-hidden="true" />}
                  title={job.name}
                  subtitle={
                    job.attention ||
                    loopSchedule(job.schedule) ||
                    (job.next_run ? loopTime(job.next_run) : humanKind(job.kind))
                  }
                  trailing={<StatusPill>{humanKind(job.kind)}</StatusPill>}
                />
              );
            })}
            {error ? (
              <StatePanel tone="unavailable" title="Jobs are unavailable" body={error} />
            ) : !data ? (
              <StatePanel tone="loading" title="Loading jobs…" />
            ) : loops.length === 0 ? (
              <StatePanel
                title="No jobs yet"
                body={
                  data.candidates.length
                    ? `${data.candidates.length} found on this machine.`
                    : "Schedule a job to see it here."
                }
              />
            ) : null}
          </Panel>
          <button
            type="button"
            className="nx-panel nx-jump"
            data-testid="nexus-dashboard-activity"
            onClick={() => open("activity")}
          >
            <Workflow size={18} aria-hidden="true" />
            <span>
              <strong>Agent activity</strong>
              <small>
                {gatewayOffline
                  ? "Reconnect to see delegated tasks"
                  : machineSubagents.length
                    ? `${machineSubagents.length} delegated ${machineSubagents.length === 1 ? "task" : "tasks"} in progress`
                    : "No delegated tasks running"}
              </small>
            </span>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
      <nav className="nx-doorways" aria-label="More Nexus">
        {doorways.map(({ id, section, label, sub, Icon, testId }) => (
          <button
            key={id}
            type="button"
            className="nx-panel nx-jump"
            data-testid={testId}
            onClick={() => open(id, section)}
          >
            <Icon size={18} aria-hidden="true" />
            <span>
              <strong>{label}</strong>
              <small>{sub}</small>
            </span>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        ))}
      </nav>
    </>
  );
}
