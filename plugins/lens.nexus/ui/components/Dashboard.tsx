// The Nexus view router and phone home. Desktop routes the old start page
// directly to AgentsView (nexus-agents).
import { useEffect, useState, type ReactNode } from "react";
import {
  CalendarClock,
  Gauge,
  Hash,
  MessagesSquare,
  Network,
  ShieldCheck,
  Smartphone,
  SquareTerminal,
  Users,
  Workflow,
} from "lucide-react";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { useIdentityVersion, useNexusSnapshot } from "../hooks";
import {
  harnessKind,
  isLivePresence,
  machineSubagentsFromSnapshot,
  agentMembers,
  visibleMembers,
  type NexusMember,
  type RunningSubagentItem,
} from "../model";
import { HARNESS_DESCRIPTORS } from "../harnesses";
import { signInHostFromUi } from "../accountSignIn";
import { JobsSurfaceView } from "../JobsPageDeco";
import "../loops.css";
import { useLoopsList } from "../loopsApi";
import {
  NexusDirectory,
  memberProject,
  openProfile,
  sessionRows,
} from "./NexusDirectory";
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
import { MachinesDevicesDeco } from "../MachinesDevicesDeco";
import { PeerLinksView, peerLinksPageFromParams } from "./PeerLinksView";
import {
  NexusSettingsView,
  normalizeNexusSettingsSection,
} from "./NexusSettingsView";
import { NexusSettingsDeco } from "../NexusSettingsDeco";
import { openSettingsLink } from "@/ui/features/app-pages/settings/settingsLinks";
import {
  NEXUS_MACHINES_SETTINGS_PAGE_ID,
  NEXUS_PROVIDERS_SETTINGS_PAGE_ID,
  NEXUS_SETTINGS_PAGE_ID,
  setPendingMachinesSettingsIntent,
  setPendingMcpAccessIntent,
  setPendingProviderSettingsIntent,
} from "../nexusSettingsCommands";
import {
  gatewayWriter,
  normalizeNexusDecoTab,
} from "./NexusSettingsSurface";
import {
  NexusManagerView,
  normalizeNexusManagerSection,
} from "./NexusManagerView";
import { ProviderManagementDeco } from "../ProviderManagementDeco";
import { FilterAgentsView } from "./RailPages";
import { AgentActionsView, MoreView, SessionControlsView } from "./DetailPages";
import { EarlierSessionView } from "./profile/EarlierSession";
import { AgentMemoryView } from "./AgentMemoryPage";
import { PhoneNexusHome } from "./PhoneNexusHome";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePage } from "@/lib/phoneHistory";
import { FirstChat, canInstallPrograms, source } from "./FirstChat";
import { StatusBanner } from "./StatusBanner";
import {
  FirstConversationHome,
  OfflineHome,
  ReadOnlyHome,
  homeState,
} from "./HomeStates";
import { Wizard } from "./Wizard";
import { avatarForMember } from "../store";
import { useQuietLayout } from "@/lib/lensTheme";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";

export function makeDashboard(ui: NexusUi) {
  return function NexusDashboard({ params, updateParams }: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const jobRoles = useJobRoles();
    const deco = useQuietLayout();
    const phone = usePhoneLayout();
    // Its pages are steps of their own for Back.
    usePhonePage("nexus", phone ? JSON.stringify(params) : null, (key) =>
      ui.ctx.nav.openSurface("nexus", JSON.parse(key) as Record<string, string>, { title: "Nexus" }));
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
      if (!phone && (!nextParams.view || nextParams.view === "dashboard")) {
        ui.ctx.nav.openSurface("nexus-agents", {}, { title: "Agents" });
        return;
      }
      if (nextParams.view === "settings" && !nextParams.model && ui.ctx.nav.openSettings?.("settings", nextParams.section)) return;
      ui.ctx.nav.openSurface("nexus", nextParams, { title: "Nexus" });
    };
    useEffect(() => {
      if (snapshot.status == null || (!snapshot.gatewayOffline && snapshot.status.connected !== false)) {
        void ui.store.refresh();
      }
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

    // In Obsidian Deco, Provider Management, Machines and Devices, and Nexus
    // Settings live under Settings > Nexus so every entry point leads to the
    // single Settings page instead of duplicating a standalone manager tab.
    useEffect(() => {
      if (!deco) return;
      if (view === "manager") {
        if (params.section === "secrets") {
          openSettingsLink({
            pageId: NEXUS_SETTINGS_PAGE_ID,
            section: "secrets",
          });
          return;
        }
        const initialAccountId =
          typeof params.accountId === "string" && params.accountId.trim()
            ? params.accountId.trim()
            : null;
        const addAccountRequest =
          typeof params.addAccountRequest === "string" && params.addAccountRequest
            ? params.addAccountRequest
            : undefined;
        const reSignInRequest =
          typeof params.reSignInRequest === "string" &&
          params.reSignInRequest &&
          typeof params.accountId === "string" &&
          typeof params.harness === "string"
            ? {
                key: params.reSignInRequest,
                accountId: params.accountId,
                harness: params.harness,
              }
            : undefined;
        if (initialAccountId || addAccountRequest || reSignInRequest) {
          setPendingProviderSettingsIntent({
            initialAccountId,
            addAccountRequest,
            reSignInRequest,
          });
        }
        openSettingsLink({ pageId: NEXUS_PROVIDERS_SETTINGS_PAGE_ID });
        return;
      }
      if (view === "devices" || view === "reach" || view === "links") {
        const targetNode = typeof params.node === "string" ? params.node.trim() : "";
        if (targetNode) {
          setPendingMachinesSettingsIntent({ node: targetNode });
        }
        openSettingsLink({ pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID });
        return;
      }
      if (view === "mcp-access") {
        setPendingMcpAccessIntent({
          ...(typeof params.agentId === "string" && params.agentId.trim()
            ? { agentId: params.agentId.trim() }
            : {}),
          tab: normalizeMcpAccessTab(params.tab),
          ...(typeof params.provider === "string" && params.provider.trim()
            ? { provider: params.provider.trim() }
            : {}),
        });
        openSettingsLink({
          pageId: NEXUS_SETTINGS_PAGE_ID,
          section: "mcp-access",
        });
        return;
      }
      if (view === "sessions" || view === "activity") {
        openSettingsLink({
          pageId: NEXUS_SETTINGS_PAGE_ID,
          section: view,
        });
        return;
      }
      if (view === "settings" && params.section !== "voice" && !params.model) {
        openSettingsLink({
          pageId: NEXUS_SETTINGS_PAGE_ID,
          section: normalizeNexusDecoTab(params.section),
        });
      }
    }, [
      deco,
      view,
      params.section,
      params.model,
      params.accountId,
      params.addAccountRequest,
      params.reSignInRequest,
      params.harness,
      params.node,
      params.agentId,
      params.tab,
      params.provider,
    ]);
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
      return (
        <JobsSurfaceView
          ui={ui}
          initialQuery={typeof params.job === "string" ? params.job : undefined}
        />
      );
    }

    if (view === "links") {
      const initialNode =
        typeof params.node === "string" && params.node.trim()
          ? params.node.trim().toLowerCase()
          : null;
      if (deco) {
        return (
          <MachinesDevicesDeco
            ui={ui}
            initialNode={initialNode}
            acceptSettingsIntent={false}
          />
        );
      }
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
      if (deco) {
        return <MachinesDevicesDeco ui={ui} acceptSettingsIntent={false} />;
      }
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
      if (deco) {
        return (
          <ProviderManagementDeco
            ui={ui}
            initialAccountId={
              typeof params.accountId === "string" && params.accountId.trim()
                ? params.accountId.trim()
                : null
            }
            addAccountRequest={
              typeof params.addAccountRequest === "string"
                ? params.addAccountRequest
                : undefined
            }
            reSignInRequest={
              typeof params.reSignInRequest === "string" &&
              params.reSignInRequest &&
              typeof params.accountId === "string" &&
              typeof params.harness === "string"
                ? {
                    key: params.reSignInRequest,
                    accountId: params.accountId,
                    harness: params.harness,
                  }
                : undefined
            }
            onAccountRequestHandled={() =>
              updateParams({ addAccountRequest: "", reSignInRequest: "" })
            }
          />
        );
      }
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
          reSignInRequest={typeof params.reSignInRequest === "string" && params.reSignInRequest
            && typeof params.accountId === "string" && typeof params.harness === "string"
            ? { key: params.reSignInRequest, accountId: params.accountId, harness: params.harness } : undefined}
          onAccountRequestHandled={() => updateParams({ addAccountRequest: "", reSignInRequest: "" })}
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
          source={source(snapshot)}
          onInstallOpenCode={canInstallPrograms(snapshot)
            ? () => openDashboardView({ view: "new-agent", install: "opencode" }) : undefined}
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
      if (deco && params.section !== "voice" && !params.model) {
        return (
          <NexusSettingsDeco
            ui={ui}
            tab={normalizeNexusDecoTab(params.section)}
            onTabChange={(nextTab) =>
              openDashboardView({ view: "settings", section: nextTab })
            }
          />
        );
      }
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
    if (view === "new-agent") return <FirstChat ui={ui} install={params.install === "opencode" ? "opencode" : undefined}
      onInstall={() => updateParams({ install: "" })} />;
    if (view === "agent-actions") return <AgentActionsView ui={ui} params={params} />;
    if (view === "session-controls")
      return <SessionControlsView ui={ui} params={params} />;
    if (view === "earlier-session") return <EarlierSessionView ui={ui} params={params} />;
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
      const rawSection =
        typeof params.section === "string" ? params.section.trim() : "";
      const validSections = new Set([
        "start",
        "ask",
        "read",
        "bring",
        "hooks",
        "ver",
        "ram",
        "acc",
        "files",
        "can",
        "agents",
      ]);
      const initialSection = validSections.has(rawSection)
        ? (rawSection as Parameters<typeof HarnessStatusView>[0]["initialSection"])
        : undefined;
      return (
        <HarnessStatusView
          ui={ui}
          harness={harness}
          initialSection={initialSection}
        />
      );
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
            onNewChat={deco ? () => openDashboardView({ view: "new-agent" }) : undefined}
            onConnectGateway={() =>
              openDashboardView({ view: "settings", section: "gateway" })
            }
            onAcceptInvite={() => openDashboardView({ view: "links" })}
          />
        </>
      );

    const banner = <StatusBanner snapshot={snapshot} onRetry={() => void ui.store.refresh()} onSetGateway={setGateway} />;
    if (phone) {
      return (
        <PhoneDashboardHome
          phoneNotices={<>{wizard}{banner}</>}
          gatewayOffline={Boolean(snapshot.gatewayOffline)}
          ui={ui}
          members={agents}
          online={online}
          sessions={sessions}
          channels={liveThreads.length}
          snapshot={snapshot}
          firstChannel={liveThreads[0]?.name}
          machineSubagents={machineSubagents}
          open={(nextView, section) => openDashboardView(section ? { view: nextView, section } : { view: nextView })}
        />
      );
    }
    return (
      <>
        {wizard}
        <AgentsView ui={ui} />
      </>
    );
  };
}

/**
 * The Agents surface with all home states (offline, read-only sign-in, empty
 * first conversation, and first-boot sign-in wizard). Every desktop entry point
 * (rail, open-dashboard command, back buttons, saved nexus tabs) routes here.
 */
export function AgentsHome({
  ui,
  signInParam = false,
}: {
  ui: NexusUi;
  signInParam?: boolean;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const deco = useQuietLayout();
  useIdentityVersion(ui);
  const [signInOpen, setSignInOpen] = useState(false);
  const [keepReading, setKeepReading] = useState(false);
  const openView = (nextParams: Record<string, string>) => {
    if (nextParams.view === "settings" && !nextParams.model && ui.ctx.nav.openSettings?.("settings", nextParams.section)) return;
    ui.ctx.nav.openSurface("nexus", nextParams, { title: "Nexus" });
  };
  useEffect(() => {
    if (snapshot.status == null || (!snapshot.gatewayOffline && snapshot.status.connected !== false)) {
      void ui.store.refresh();
    }
  }, []);
  const writeAuthenticated = snapshot.status?.writeAuthenticated === true;
  useEffect(() => {
    if (writeAuthenticated) setSignInOpen(false);
  }, [writeAuthenticated]);
  useEffect(() => {
    if (signInParam && !snapshot.gatewayOffline) setSignInOpen(true);
  }, [signInParam, snapshot.gatewayOffline]);
  useEffect(() => {
    if (snapshot.gatewayOffline) setSignInOpen(false);
  }, [snapshot.gatewayOffline]);

  const agents = agentMembers(snapshot.members, snapshot.runtimes);
  const archived = ui.archivedThreadNames?.();
  const liveThreads = snapshot.threads.filter((t) => !archived?.has(t.name));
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
          openView({ view: "devices", page: "signup" });
        }}
      />
    ) : null;
  const state = homeState({
    offline:
      !snapshot.gatewayOffline &&
      snapshot.status != null &&
      !snapshot.status.connected,
    connected: snapshot.status?.connected === true,
    writeAuthenticated,
    keepReading,
    agents: agents.length,
    channels: liveThreads.length,
    loading: snapshot.loading,
  });
  if (state === "offline")
    return (
      <OfflineHome
        onCheckConnection={() => openView({ view: "settings", section: "gateway" })}
        onSavedMessages={() => openView({ view: "sessions" })}
        onTryAgain={() => ui.store.refresh()}
      />
    );
  if (state === "read-only")
    return (
      <>
        {wizard}
        <ReadOnlyHome
          onSignIn={() => {
            if (!snapshot.gatewayOffline) setSignInOpen(true);
          }}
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
          onNewChat={deco ? () => openView({ view: "new-agent" }) : undefined}
          onConnectGateway={() => openView({ view: "settings", section: "gateway" })}
          onAcceptInvite={() => openView({ view: "links" })}
        />
      </>
    );
  return (
    <>
      {wizard}
      <AgentsView ui={ui} />
    </>
  );
}

/** Five of them stand beside each other on the phone. */
const PHONE_WORD: Record<string, string> = { loops: "Jobs", harnesses: "Programs" };

function PhoneDashboardHome({
  phoneNotices,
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
  phoneNotices: ReactNode;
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
  const { data } = useLoopsList(ui.ctx.backend);
  const loops = data?.loops ?? [];
  const activeCount = loops.filter((loop) => loop.enabled === true).length;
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
  ];
  const openCensus = (id: string) => (id === "channels" ? ui.openConversation("thread", firstChannel) : open(id));
  const delegated = machineSubagents.length
    ? `${machineSubagents.length} delegated ${machineSubagents.length === 1 ? "task" : "tasks"} in progress`
    : "No delegated tasks running";
  return (
    <PhoneNexusHome ui={ui} snapshot={snapshot} agents={members} before={phoneNotices}
      census={census.map((one) => ({ ...one, label: PHONE_WORD[one.id] ?? one.label, open: () => openCensus(one.id) }))}
      doorways={[
        ...doorways.map((one) => ({ ...one, open: () => open(one.id) })),
        { id: "activity", label: "Agent activity", sub: delegated, Icon: Workflow, testId: "nexus-dashboard-activity", open: () => open("activity") },
      ]}
      openAgents={() => open("agents")} openConnection={() => open("settings", "gateway")} openSettings={() => open("settings")} />
  );
}
