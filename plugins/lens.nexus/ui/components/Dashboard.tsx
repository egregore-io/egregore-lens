// The Nexus dashboard (home): hero, census, agents, conversations,
// featured question, jobs, activity and doorways; plus the view router.
import { useEffect, useState, type ReactNode } from "react";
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
  isLivePresence,
  machineSubagentsFromSnapshot,
  remoteNodeOf,
  agentMembers,
  visibleMembers,
  type NexusMember,
  type RunningSubagentItem,
} from "../model";
import { HARNESS_DESCRIPTORS } from "../harnesses";
import { signInHostFromUi } from "../accountSignIn";
import { JobsSurfaceView } from "../JobsPageDeco";
import "../loops.css";
import {
  humanKind,
  loopSchedule,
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
  consumePendingMachinesSettingsIntent,
  consumePendingProviderSettingsIntent,
  NEXUS_MACHINES_SETTINGS_PAGE_ID,
  NEXUS_PROVIDERS_SETTINGS_PAGE_ID,
  NEXUS_SETTINGS_PAGE_ID,
  setPendingMachinesSettingsIntent,
  setPendingProviderSettingsIntent,
  subscribePendingMachinesSettingsIntent,
} from "../nexusSettingsCommands";
import type { NexusSettingsTabId } from "../nexusSettingsModel";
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
import { HarnessMark } from "./HarnessMark";
import { DetailPage, ListRow, Panel, StatePanel, StatusPill } from "./kit";
import { avatarForMember } from "../store";
import { useQuietLayout } from "@/lib/lensTheme";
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

function normalizeNexusDecoTab(raw: unknown): NexusSettingsTabId {
  if (raw === "ram" || raw === "memory") return "ram";
  if (raw === "connection" || raw === "gateway") return "connection";
  if (raw === "plugins") return "plugins";
  if (raw === "records") return "records";
  return "general";
}

function HostedProviderManagementSettings({
  ui,
  params,
  updateParams,
}: {
  ui: NexusUi;
  params: SurfaceRenderProps["params"];
  updateParams: SurfaceRenderProps["updateParams"];
}) {
  const [intent, setIntent] = useState(() =>
    consumePendingProviderSettingsIntent(),
  );
  return (
    <ProviderManagementDeco
      ui={ui}
      initialAccountId={
        intent?.initialAccountId ??
        (typeof params.accountId === "string" && params.accountId.trim()
          ? params.accountId.trim()
          : null)
      }
      addAccountRequest={
        intent?.addAccountRequest ??
        (typeof params.addAccountRequest === "string"
          ? params.addAccountRequest
          : undefined)
      }
      reSignInRequest={
        intent?.reSignInRequest ??
        (typeof params.reSignInRequest === "string" &&
        params.reSignInRequest &&
        typeof params.accountId === "string" &&
        typeof params.harness === "string"
          ? {
              key: params.reSignInRequest,
              accountId: params.accountId,
              harness: params.harness,
            }
          : undefined)
      }
      onAccountRequestHandled={() => {
        setIntent(null);
        setPendingProviderSettingsIntent(null);
        updateParams({ addAccountRequest: "", reSignInRequest: "" });
      }}
    />
  );
}

function HostedMachinesDevicesSettings({
  ui,
  deco,
  params,
}: {
  ui: NexusUi;
  deco: boolean;
  params: SurfaceRenderProps["params"];
}) {
  const paramNode =
    typeof params.node === "string" && params.node.trim()
      ? params.node.trim()
      : null;
  const [classicMachineNode, setClassicMachineNode] = useState<string | null>(() => {
    if (deco) return null;
    return consumePendingMachinesSettingsIntent()?.node ?? paramNode;
  });

  useEffect(() => {
    if (deco) return;
    const pending = consumePendingMachinesSettingsIntent()?.node ?? null;
    if (pending) {
      setClassicMachineNode(pending);
    } else if (paramNode) {
      setClassicMachineNode(paramNode);
    }
    return subscribePendingMachinesSettingsIntent(() => {
      const next = consumePendingMachinesSettingsIntent();
      if (next?.node) setClassicMachineNode(next.node);
    });
  }, [deco, paramNode]);

  if (deco) {
    return (
      <MachinesDevicesDeco
        ui={ui}
        initialNode={paramNode}
        acceptSettingsIntent
      />
    );
  }
  if (classicMachineNode) {
    return (
      <PeerLinksView
        ui={ui}
        initialNode={classicMachineNode}
        initialPage={peerLinksPageFromParams(params)}
        onBack={() => setClassicMachineNode(null)}
        onOpenDevices={() => setClassicMachineNode(null)}
      />
    );
  }
  return (
    <DevicesRemoteAccessView
      ui={ui}
      initialPage={devicesPageFromParams(params)}
      onBack={() => ui.ctx.nav.openSurface("nexus", {}, { title: "Nexus" })}
      onOpenPeerLinks={() => ui.ctx.nav.openSurface("nexus", { view: "links" }, { title: "Nexus" })}
      onOpenSettings={(nextSection) =>
        ui.ctx.nav.openSurface(
          "nexus",
          nextSection ? { view: "settings", section: nextSection } : { view: "settings" },
          { title: "Nexus" },
        )
      }
    />
  );
}

export function makeNexusSettings(ui: NexusUi) {
  return function NexusSettingsSurface({ params, updateParams }: SurfaceRenderProps) {
    const deco = useQuietLayout();
    const snapshot = useNexusSnapshot(ui.store);
    const jobRoles = useJobRoles();
    const section = normalizeNexusSettingsSection(params.sectionId);
    useEffect(() => {
      if (!snapshot.gatewayOffline && snapshot.status?.connected !== false) {
        void ui.store.refresh();
      }
    }, []);

    const pageId = typeof params.pageId === "string" ? params.pageId : "";
    if (pageId === NEXUS_PROVIDERS_SETTINGS_PAGE_ID) {
      if (deco) {
        return (
          <HostedProviderManagementSettings
            ui={ui}
            params={params}
            updateParams={updateParams}
          />
        );
      }
      const members = visibleMembers(snapshot.members);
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
          initialSection="accounts"
          availableIdentities={availableIdentities}
          runtimes={snapshot.runtimes}
          onOpenSettings={(nextSection, model) =>
            ui.ctx.nav.openSurface(
              "nexus",
              model
                ? { view: "settings", section: nextSection, model }
                : { view: "settings", section: nextSection },
              { title: "Nexus" },
            )
          }
          onOpenProfile={(agentId) => {
            const member = members.find((m) => m.agentId === agentId);
            if (member) openProfile(ui, member);
          }}
          source={source(snapshot)}
          onInstallOpenCode={
            canInstallPrograms(snapshot)
              ? () => ui.ctx.nav.openSurface("nexus", { view: "new-agent", install: "opencode" }, { title: "Nexus" })
              : undefined
          }
        />
      );
    }

    if (pageId === NEXUS_MACHINES_SETTINGS_PAGE_ID) {
      return (
        <HostedMachinesDevicesSettings
          ui={ui}
          deco={deco}
          params={params}
        />
      );
    }

    if (deco && params.sectionId !== "voice") {
      return (
        <NexusSettingsDeco
          ui={ui}
          tab={normalizeNexusDecoTab(params.sectionId)}
          onTabChange={(nextTab) => updateParams({ sectionId: nextTab })}
        />
      );
    }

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
    const navigation = (
      <DashboardNavigation
        phoneNotices={phone && <>{wizard}{banner}</>}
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
    if (phone) return navigation;
    return (
      <DetailPage className="nx-landing" data-testid="nexus-dashboard">
        {wizard}
        {banner}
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
        {navigation}
      </DetailPage>
    );
  };
}

/** Five of them stand beside each other on the phone. */
const PHONE_WORD: Record<string, string> = { loops: "Jobs", harnesses: "Programs" };

const JOB_ICON = {
  reminder: Sunrise,
  script: SquareTerminal,
  watcher: Repeat,
} as const;

function DashboardNavigation({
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
  /** Set on the phone, where the numbers and the ways on stand in one page: what comes before them. */
  phoneNotices?: ReactNode;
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
  const openCensus = (id: string) => (id === "channels" ? ui.openConversation("thread", firstChannel) : open(id));
  const delegated = machineSubagents.length
    ? `${machineSubagents.length} delegated ${machineSubagents.length === 1 ? "task" : "tasks"} in progress`
    : "No delegated tasks running";
  if (phoneNotices)
    return (
      <PhoneNexusHome ui={ui} snapshot={snapshot} agents={members} before={phoneNotices}
        census={census.map((one) => ({ ...one, label: PHONE_WORD[one.id] ?? one.label, open: () => openCensus(one.id) }))}
        doorways={[
          ...doorways.filter(({ id }) => id !== "settings").map((one) => ({ ...one, open: () => open(one.id, one.section) })),
          { id: "activity", label: "Agent activity", sub: delegated, Icon: Workflow, testId: "nexus-dashboard-activity", open: () => open("activity") },
        ]}
        openAgents={() => open("agents")} openConnection={() => open("settings", "gateway")} openSettings={() => open("settings")} />
    );
  return (
    <>
      <nav className="nx-census" aria-label="Nexus at a glance">
        {census.map(({ id, label, Icon, value }) => (
          <button
            key={id}
            type="button"
            onClick={() => openCensus(id)}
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
                  : delegated}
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
