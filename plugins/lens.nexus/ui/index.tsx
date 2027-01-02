// lens.nexus — the plugin UI entry (contract §2: one default export, one
// activate(ctx); the manifest declares EXISTENCE, this module binds
// BEHAVIOR).
import { memberBinding } from "./components/AgentActionsMenu";
import { lazy, Suspense, useMemo, type ComponentType } from "react";
import type { SurfaceRenderProps } from "./plugin-api";
import { inspectGestureDetail, mainInspectLane } from "./inspectGesture";
import "./nexus.css";
import "./nexusOverview.css";
import "./compactionStrip.css";
import { describeCompaction, describeHarnessNotice, describeSlashCommand, describeSystemNotice, makeDescribeSignal } from "./chatRowEvents";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { registerFirstChat } from "@/ui/workbench/surfaces/firstChat";
import { FirstChat } from "./components/FirstChat";
import { registerCommentVoice } from "@/ui/features/comments/commentVoice";
import { PhoneDraftActionFallback } from "@/ui/features/chat/composer/ComposerInput";
import { usePhoneLayout } from "@lens/plugin";
import { VoiceInput } from "./components/VoiceInput";
import { ASK_USER_ELEMENT_TYPE, askUserElementType } from "@/ui/features/chat/askUser/AskUserElement";
import { InteractiveElementTurn, InteractiveElementReferenceTurn } from "@/ui/features/chat/interactive/InteractiveElementFrame";
import { registerInteractiveElementType } from "@/ui/features/chat/interactive/interactiveElementRegistry";
import { NEXUS_INTERACTIVE_ELEMENT_KIND, NEXUS_INTERACTIVE_REFERENCE_KIND } from "./interactiveElements";
import {
  HistoryGap,
  NEXUS_HISTORY_GAP_KIND,
  NEXUS_RECORDING_EVIDENCE_KIND,
  NEXUS_RECORDING_EVIDENCE_RUN_KIND,
  RecordingEvidenceRun,
  RecordingEvidenceTurn,
} from "./recordingEvidence";
import type { LensPlugin } from "./plugin-api";
import { registerRoleAgentDriver } from "@/stores/roles";
import { createNexusRoleDriver } from "./roleDriver";
import {
  ChannelMessageTurn,
  NEXUS_CHANNEL_MESSAGE_KIND,
} from "./channelMessage";
import { makeChannelIntroTurn, NEXUS_CHANNEL_INTRO_KIND } from "./channelIntro";
import { makeNexusSignalTurn, NEXUS_SIGNAL_KIND } from "./signalTile";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { HarnessNoticeTurn, NEXUS_HARNESS_NOTICE_KIND, SystemNoticeTurn } from "./harnessNotice";
import { NEXUS_SYSTEM_NOTICE_KIND } from "./injectedSystemNotice";
import {
  CompactionTranscriptMarker,
  NEXUS_COMPACTION_KIND,
} from "./components/CompactionTranscriptMarker";
import {
  NEXUS_SLASH_COMMAND_KIND,
  SlashCommandMarker,
} from "./components/SlashCommandMarker";
import { provideSessionBrief } from "@/ui/features/sessionBrief";
import { AgentBrief } from "./agentBrief";
import {
  makeAgentBriefSurface,
  makeConversation,
  makeThreadBriefSurface,
  registerNexusDraftCarrier,
  registerNexusQueueTextCarrier,
} from "./components/Conversation";
import { makeConversationHeaderRightControls } from "./components/ChannelMembersHeader";
import { connectBannerSilenceBackend } from "./bannerSilence";
import { makeFramedConversation } from "./laneHeader";
import { makeConversationHeader } from "./conversationHeader";
import { makeNexusUsageStrip } from "./components/NexusUsageStrip";
import { makeRailSection } from "./components/RailSection";
import { conversationTitle, NexusUi } from "./runtime";
import { normalizeNexusChatBindingTarget } from "./exactAgentSideChat";
import {
  createNexusTerminalProvider,
  listOpenSessionTerminalEndpoints,
  subscribeOpenSessionTerminalEndpoints,
} from "./terminalProvider";
import { attachTerminalLifecycleSync } from "./terminalLifecycleSync";
import { retryTerminalConnection } from "@/ui/terminal/terminalSessionRegistry";
import { SIGNIN_TERMINAL_PROVIDER_ID, createSignInTerminalProvider } from "./accountSignIn";
import { createProjectNexusIntegrationBinding } from "./ProjectNexusIntegration";
import { bindNexusChat } from "./interop";
import { createNexusReferenceOwners, loadedMessagesOf } from "./nexusReferences";
import { channelPeekRuntime } from "./nexusChannelPeek";
import { createWaitingRequestSource } from "./waitingRequests";
import { createAgentHealthSource } from "./agentHealth";
import { SurfacePending } from "@/ui/design/primitives/display/SurfacePending";
import {
  reportWorkspaceAgentsCount,
  reportWorkspaceJobsCount,
} from "@/plugin/workspaceSectionDoor";
import { getJobsStore } from "./jobsStore";
import { agentMembers } from "./model";
import {
  registerSettingsContribution,
  unregisterSettingsContribution,
} from "@/ui/features/app-pages/settings/settingsContribution";
import {
  registerProfileSection,
} from "@/ui/features/app-pages/settings/profileSectionRegistry";
import { registerOperatorProfileProvider } from "@/stores/extensions/operatorProfile";
import { getOperatorProfileStore } from "./operatorProfileStore";
import { ProfileAccountsSection } from "./ProfileAccountsSection";
import {
  NEXUS_MACHINES_SETTINGS_PAGE_ID,
  NEXUS_PROVIDERS_SETTINGS_PAGE_ID,
  NEXUS_SETTINGS_PAGE_ID,
} from "./nexusSettingsCommands";
import { pageReadyAhead } from "@/ui/workbench/layout/pageReadyAhead";
import { AgentChatBeside } from "./agentChatBeside";
import { openAgentChatBeside } from "./agentsPageCommands";
import { createAgentRows, createChannelRows } from "./paneRows";
import { createPaletteItemSource } from "./paletteItems";
import { registerAgentReach } from "@/stores/workbench/agentReach";
import { createAgentReach } from "./agentReach";

// Create one lazy component per binding, never per render. Chat, rail and
// subscriptions should not fetch the dashboard or unopened auxiliary panes.
function deferredSurface(load: () => Promise<ComponentType<SurfaceRenderProps>>) {
  const Surface = lazy(async () => ({ default: await load() }));
  return function DeferredSurface(props: SurfaceRenderProps) {
    return (
      <Suspense fallback={<SurfacePending label="Loading…" />}>
        <Surface {...props} />
      </Suspense>
    );
  };
}

/** The pages people go to all day: their code is there before the first press. */
function everydaySurface(load: () => Promise<ComponentType<SurfaceRenderProps>>) {
  return pageReadyAhead(async () => ({ default: await load() }), () => <SurfacePending label="Loading…" />);
}

let unregisterTerminalProvider: (() => void) | null = null;
let disposeTerminalLifecycleSync: (() => void) | null = null;
let unregisterBriefLane: (() => void) | null = null;
let unregisterOperatorProfile: (() => void) | null = null;
let unregisterProfileAccountsSection: (() => void) | null = null;

let unregisterChannelMessage: (() => void) | null = null;
let unregisterChannelIntro: (() => void) | null = null;
let unregisterSignalTile: (() => void) | null = null;
let unregisterHarnessNotice: (() => void) | null = null;
let unregisterSystemNotice: (() => void) | null = null;
let unregisterCompactionMarker: (() => void) | null = null;
let unregisterSlashCommandMarker: (() => void) | null = null;
let unregisterRecordingEvidence: (() => void) | null = null;
let interactiveDisposers: Array<() => void> = [];
let unlistenOpenLane: (() => void) | null = null;
let unregisterConversationResolver: (() => void) | null = null;
let disposeWaitingRequests: (() => void) | null = null;
let disposePaletteItems: (() => void) | null = null;
let disposeOpenTarget: (() => void) | null = null;
let disconnectBannerSilence: (() => void) | null = null;
let disposeAgentReach: (() => void) | null = null;
let activeUi: NexusUi | null = null;
let unregisterRoleDriver: (() => void) | null = null;
let unregisterFirstChat: (() => void) | null = null;
let unregisterCommentVoice: (() => void) | null = null;
let unregisterDraftCarrier: (() => void) | null = null;
let unregisterQueueTextCarrier: (() => void) | null = null;
let unsubscribeAgentsRailCount: (() => void) | null = null;
let unsubscribeJobsRailCount: (() => void) | null = null;

const plugin: LensPlugin = {
  activate(ctx) {
    if (!ctx.chatPlane) {
      throw new Error(
        '[plugin-gate] lens.nexus: ctx.chatPlane unavailable. Declare capability "kernel:chat-plane".',
      );
    }
    for (const dispose of interactiveDisposers) dispose();
    interactiveDisposers = [
      registerInteractiveElementType(ASK_USER_ELEMENT_TYPE, askUserElementType),
      registerChatRowRenderer(NEXUS_INTERACTIVE_ELEMENT_KIND, InteractiveElementTurn),
      registerChatRowRenderer(NEXUS_INTERACTIVE_REFERENCE_KIND, InteractiveElementReferenceTurn),
    ];
    unregisterChannelMessage?.();
    unregisterRecordingEvidence?.();
    const unregisterEvidenceTurn = registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn, "silent");
    const unregisterEvidenceRun = registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_RUN_KIND, RecordingEvidenceRun, "silent");
    const unregisterHistoryGap = registerChatRowRenderer(NEXUS_HISTORY_GAP_KIND, HistoryGap);
    unregisterRecordingEvidence = () => {
      unregisterEvidenceTurn();
      unregisterEvidenceRun();
      unregisterHistoryGap();
    };
    unregisterChannelMessage = registerChatRowRenderer(
      NEXUS_CHANNEL_MESSAGE_KIND,
      ChannelMessageTurn,
    );
    disposeWaitingRequests?.();
    disposeWaitingRequests = null;
    disposePaletteItems?.();
    disposePaletteItems = null;
    disposeAgentReach?.();
    activeUi?.dispose();
    const ui = new NexusUi(ctx);
    activeUi = ui;
    const reach = createAgentReach(ui);
    const unregisterAgentReach = registerAgentReach(reach);
    disposeAgentReach = () => {
      unregisterAgentReach();
      reach.dispose();
    };
    unsubscribeAgentsRailCount?.();
    let lastCountReport = "";
    const publishAgentsCount = () => {
      const snap = ui.store.getSnapshot();
      const awaiting = snap.loading && snap.members.length === 0 && !snap.gatewayOffline;
      const count = awaiting ? null : agentMembers(snap.members, snap.runtimes).length;
      const report = `members=${snap.members.length} agents=${count} connected=${!!snap.status?.connected} error=${!!snap.errors.members}`;
      if (lastCountReport !== report) {
        lastCountReport = report;
        console.info("[lens.nexus] workspace " + report);
      }
      reportWorkspaceAgentsCount(count);
    };
    publishAgentsCount();
    unsubscribeAgentsRailCount = ui.store.subscribe(publishAgentsCount);
    unsubscribeJobsRailCount?.();
    const jobsStore = getJobsStore(ctx.backend, ui);
    const publishJobsCount = () => {
      const jobsSnap = jobsStore.getSnapshot({});
      reportWorkspaceJobsCount(
        jobsSnap.status === "ready"
          ? jobsSnap.loops.length + jobsSnap.candidates.length
          : null,
      );
    };
    publishJobsCount();
    unsubscribeJobsRailCount = jobsStore.subscribe({}, publishJobsCount);
    jobsStore.ensureLoaded({});
    unregisterFirstChat?.();
    unregisterFirstChat = registerFirstChat(() => <FirstChat ui={ui} landing />);
    // banner silences are shared through this backend (all devices).
    disconnectBannerSilence?.();
    disconnectBannerSilence = connectBannerSilenceBackend(ctx.backend);
    unregisterCommentVoice?.();
    unregisterCommentVoice = registerCommentVoice(function TicketVoice({ capture, fallback }) {
      const phone = usePhoneLayout();
      return (
        <span className="lens-comments-voice" data-phone-composer={phone || undefined}>
          <PhoneDraftActionFallback.Provider value={phone ? fallback : null}>
            <VoiceInput capture={capture} backend={ctx.backend} />
          </PhoneDraftActionFallback.Provider>
        </span>
      );
    });
    // The Control Center's Roles tab acts on agents through this seat.
    unregisterRoleDriver?.();
    unregisterRoleDriver = registerRoleAgentDriver(createNexusRoleDriver(ui));
    // (story 4): a Nexus chat tab moving to another OS window takes its draft.
    unregisterDraftCarrier?.();
    unregisterDraftCarrier = registerNexusDraftCarrier(ui);
    unregisterQueueTextCarrier?.();
    unregisterQueueTextCarrier = registerNexusQueueTextCarrier(ui);
    unregisterConversationResolver?.();
    unregisterConversationResolver = ctx.chatPlane.registerResolver({
      id: "lens.nexus.conversation",
      normalizeTarget: normalizeNexusChatBindingTarget,
      resolve(binding) {
        const mode = binding.target.mode;
        const explicitAgentId =
          typeof binding.target.agentId === "string"
            ? binding.target.agentId.trim()
            : "";
        const explicitSessionId =
          typeof binding.target.sessionId === "string"
            ? binding.target.sessionId.trim()
            : "";
        const explicitGatewayUrl =
          typeof binding.target.gatewayUrl === "string"
            ? binding.target.gatewayUrl.trim()
            : "";
        const rawTarget =
          typeof binding.target.target === "string" ? binding.target.target : "";
        const target =
          rawTarget ||
          (mode === "session" && explicitAgentId && explicitSessionId
            ? binding.bindingRef?.title?.trim() ||
              binding.bindingRef?.subject?.label?.trim() ||
              explicitAgentId
            : "");
        if (
          (mode !== "thread" && mode !== "session" && mode !== "dm") ||
          !target
        ) {
          return null;
        }
        const explicitAuthority =
          mode === "session" && explicitAgentId && explicitSessionId
            ? {
                ...(explicitGatewayUrl ? { gatewayUrl: explicitGatewayUrl } : {}),
                agentId: explicitAgentId,
                sessionId: explicitSessionId,
              }
            : null;
        const identity = ui.resolveConversationIdentity(
          mode,
          target,
          explicitAuthority ?? undefined,
        );
        if (!identity) return null;
        return {
          binding,
          chatId: identity.chatId,
          sessionId: mode === "session" ? identity.sessionId : null,
          ...(mode === "session" && identity.agentId
            ? { agentId: identity.agentId }
            : {}),
          title: conversationTitle(mode, target),
        };
      },
    });
    unregisterChannelIntro?.();
    unregisterChannelIntro = registerChatRowRenderer(
      NEXUS_CHANNEL_INTRO_KIND,
      makeChannelIntroTurn(ui),
    );
    unregisterHarnessNotice?.();
    unregisterHarnessNotice = registerChatRowRenderer(
      NEXUS_HARNESS_NOTICE_KIND,
      HarnessNoticeTurn,
      "noted",
      describeHarnessNotice,
    );
    unregisterSystemNotice?.();
    unregisterSystemNotice = registerChatRowRenderer(
      NEXUS_SYSTEM_NOTICE_KIND,
      SystemNoticeTurn,
      "noted",
      describeSystemNotice,
    );
    unregisterCompactionMarker?.();
    unregisterCompactionMarker = registerChatRowRenderer(
      NEXUS_COMPACTION_KIND,
      CompactionTranscriptMarker,
      "noted",
      describeCompaction,
    );
    unregisterSlashCommandMarker?.();
    unregisterSlashCommandMarker = registerChatRowRenderer(
      NEXUS_SLASH_COMMAND_KIND,
      SlashCommandMarker,
      "noted",
      describeSlashCommand,
    );
    unregisterSignalTile?.();
    const openChat = (mode: "thread" | "session" | "dm", target: string, me?: string) => {
      if (mode === "dm") ui.openSenderInRail(target, me);
      else ui.openSideChat(mode, target, me);
    };
    const openTask = (taskRef: string, threadRef: string) => {
      try {
        ctx.nav.openSurface("lens.action-board:action-board-task", { taskRef, threadRef });
      } catch (error) {
        ctx.fail("Open task", error);
      }
    };
    const openDecision = (decisionRef: string, threadRef: string) => {
      try {
        ctx.nav.openSurface("lens.action-board:action-board-decision", { decisionRef, threadRef });
      } catch (error) {
        ctx.fail("Open decision", error);
      }
    };
    const openFile = (filePath: string, threadRef: string) => {
      try {
        openChatFileInRail(filePath, { commentThreadRef: threadRef });
      } catch (error) {
        ctx.fail("Open file comment", error);
      }
    };
    unregisterSignalTile = registerChatRowRenderer(
      NEXUS_SIGNAL_KIND,
      makeNexusSignalTurn(openChat, openTask, openDecision, openFile),
      "noted",
      makeDescribeSignal({ chat: openChat, task: openTask, decision: openDecision, file: openFile }),
    );
    // The core tool-chip envelope (send side) has no plugin access — it
    // dispatches this event when its lane chip is clicked.
    unlistenOpenLane?.();
    const onOpenLane = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const raw = event.detail?.mode;
      const mode = raw === "session" || raw === "dm" ? raw : "thread";
      const target = event.detail?.target;
      const me =
        typeof event.detail?.me === "string" ? event.detail.me : undefined;
      const placement =
        event.detail?.placement === "split" ? "split" : undefined;
      if (typeof target === "string" && target) {
        if (mode === "dm") ui.openSenderInRail(target, me);
        else ui.openSideChat(
          mode,
          target,
          me,
          undefined,
          placement ? { placement } : undefined,
        );
      }
    };
    window.addEventListener("lens:nexus-open-lane", onOpenLane);
    // Header ⓘ (kernel "session inspect"): when the MAIN conversation is an
    // agent lane, claim the gesture — open the side chat on that lane and
    // flip it to the agent brief. The side-chat wrapper claims first when it
    // is already showing an agent lane; unclaimed events open the kernel
    // brief in the same right-rail inspector pane (never a modal).
    const onSessionInspect = (event: Event) => {
      if (event.defaultPrevented) return;
      // Claim ONLY when a nexus conversation actually owns the main region.
      // `activeLane()` remembers the last lane ever opened, and claiming off
      // that stale value hijacked egregore sessions' ⓘ into the agent brief
      //. The kernel stamps the active main contribution
      // id on the gesture; anything else is not ours.
      // The lane is the main pane's own (the gesture names it), never the
      // global activeLane(): a side or floating chat can be the active one
      // while the header belongs to main.
      const lane = mainInspectLane(inspectGestureDetail(event));
      if (!lane) return;
      if (lane.mode === "thread") {
        // Thread lanes get the THREAD brief — same shared renderer, thread
        // contract (traffic strip + Members tab), never the agent brief.
        event.preventDefault();
        ui.openThreadBrief(lane.target, lane.gatewayUrl, lane.threadId);
        return;
      }
      event.preventDefault();
      // ⓘ = the session brief: a dedicated inspector
      // surface in the right rail, not a view of the side chat.
      ui.openAgentBrief(
        lane.target,
        lane.agentId && lane.sessionId
          ? {
              agentId: lane.agentId,
              sessionId: lane.sessionId,
              ...(lane.node ? { node: lane.node } : {}),
              ...(lane.gatewayUrl ? { gatewayUrl: lane.gatewayUrl } : {}),
            }
          : undefined,
      );
    };
    window.addEventListener("lens:session-inspect", onSessionInspect);
    unlistenOpenLane = () => {
      window.removeEventListener("lens:nexus-open-lane", onOpenLane);
      window.removeEventListener("lens:session-inspect", onSessionInspect);
    };
    // Terminal plane (Option A): register the Nexus provider once so
    // `ctx.terminal.open(...)` from the Agent Brief resolves to a live PTY.
    if (ctx.terminal && ctx.events) {
      unregisterTerminalProvider = ctx.terminal.registerProvider(
        "lens.plugins.nexus.terminal",
        createNexusTerminalProvider({
          backend: ctx.backend,
          events: ctx.events,
          bridgeLive: ui.bridgeLive,
        }),
      );
      // Account sign-in in a terminal tab: a fresh local shell that types
      // Nexus's own sign-in command once.
      const unregisterSignIn = ctx.terminal.registerProvider(
        SIGNIN_TERMINAL_PROVIDER_ID,
        createSignInTerminalProvider(),
      );
      const unregisterNexus = unregisterTerminalProvider;
      unregisterTerminalProvider = () => {
        unregisterNexus?.();
        unregisterSignIn();
      };
      disposeTerminalLifecycleSync?.();
      disposeTerminalLifecycleSync = attachTerminalLifecycleSync({
        store: ui.store,
        listOpenEndpoints: listOpenSessionTerminalEndpoints,
        subscribeOpenEndpoints: subscribeOpenSessionTerminalEndpoints,
        retry: retryTerminalConnection,
      });
    }

    // Provider seam (session-brief Track D): claim agent-name brief targets
    // on the KERNEL surface — one shared renderer, nexus data. Kernel opens
    // stamped with an agentName param resolve here instead of the egregore
    // filler; sessionId-only targets stay kernel-owned.
    unregisterBriefLane?.();
    unregisterBriefLane = provideSessionBrief(
      (target) => Boolean(target.agentName),
      function NexusAgentBriefLane({ target }) {
        if (!target.agentName) return null;
        return (
          <div className="nx-side" data-testid="nexus-agent-brief-surface">
            <AgentBrief ui={ui} name={target.agentName} />
          </div>
        );
      },
    );

    ctx.surfaces.bind("nexus", deferredSurface(
      async () => (await import("./components/Dashboard")).makeDashboard(ui),
    ));
    ctx.surfaces.bind("nexus-agents", everydaySurface(async () => {
      const { AgentsHome } = await import("./components/Dashboard");
      return function AgentsWindow({ inMain = true, close }: SurfaceRenderProps) {
        const beside = useMemo(() => (inMain ? null : (agentKey: string) => {
          openAgentChatBeside(ui, agentKey);
          close?.();
        }), [inMain, close]);
        return <AgentChatBeside.Provider value={beside}><AgentsHome ui={ui} /></AgentChatBeside.Provider>;
      };
    }));
    ctx.surfaces.bind("nexus-channels", deferredSurface(
      async () => (await import("./components/ChannelsPage")).makeChannelsPage(ui),
    ));
    ctx.panePicker?.bind("channels", createChannelRows(ui));
    ctx.panePicker?.bind("agents", createAgentRows(ui));
    ctx.surfaces.bind("nexus-jobs", everydaySurface(async () => {
      const { JobsSurfaceView } = await import("./JobsPageDeco");
      return ({ params }) => (
        <JobsSurfaceView
          ui={ui}
          initialQuery={typeof params.job === "string" ? params.job : undefined}
        />
      );
    }));
    ctx.surfaces.bind("nexus-settings", deferredSurface(
      async () => (await import("./components/NexusSettingsSurface")).makeNexusSettings(ui),
    ));
    // Register Provider Management and Machines and Devices as indented children
    // under Nexus in the Settings rail so navigation stays grouped cleanly.
    unregisterSettingsContribution(NEXUS_PROVIDERS_SETTINGS_PAGE_ID);
    registerSettingsContribution({
      id: NEXUS_PROVIDERS_SETTINGS_PAGE_ID,
      owner: "plugin:lens.nexus",
      title: "Provider Management",
      description: "Accounts, allowances, and which agent runs on each.",
      category: "Plugins",
      keywords: ["accounts", "allowance", "quota", "claude", "codex", "google", "providers"],
      route: { pageId: NEXUS_PROVIDERS_SETTINGS_PAGE_ID },
      rail: {
        label: "Provider Management",
        icon: "KeyRound",
        group: "Plugins",
        parentId: NEXUS_SETTINGS_PAGE_ID,
        order: 1,
      },
      dataBoundary: { kind: "plugin" },
      render: { surfaceId: "extension:lens.nexus:nexus-settings" },
    });
    unregisterSettingsContribution(NEXUS_MACHINES_SETTINGS_PAGE_ID);
    registerSettingsContribution({
      id: NEXUS_MACHINES_SETTINGS_PAGE_ID,
      owner: "plugin:lens.nexus",
      title: "Machines and Devices",
      description: "Phones, browsers, remote access, and linked computers.",
      category: "Plugins",
      keywords: ["devices", "phones", "browsers", "remote access", "relay", "tunnel", "linked machines", "passkeys"],
      route: { pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID },
      rail: {
        label: "Machines and Devices",
        icon: "Network",
        group: "Plugins",
        parentId: NEXUS_SETTINGS_PAGE_ID,
        order: 2,
      },
      dataBoundary: { kind: "plugin" },
      render: { surfaceId: "extension:lens.nexus:nexus-settings" },
    });
    unregisterOperatorProfile?.();
    unregisterOperatorProfile = registerOperatorProfileProvider(
      getOperatorProfileStore(ui),
    );
    unregisterProfileAccountsSection?.();
    const AccountsProfileSection = () => <ProfileAccountsSection ui={ui} />;
    unregisterProfileAccountsSection = registerProfileSection({
      id: "lens.nexus.profile-accounts",
      owner: "plugin:lens.nexus",
      order: 10,
      Render: AccountsProfileSection,
    });
    ctx.surfaces.bind("nexus-mcps", deferredSurface(async () => {
      const { McpPage } = await import("./toolShelf/McpPage");
      return () => <McpPage ui={ui} />;
    }));
    ctx.surfaces.bind("nexus-skills", deferredSurface(async () => {
      const { SkillPage } = await import("./toolShelf/SkillPage");
      return () => <SkillPage ui={ui} />;
    }));
    ctx.surfaces.bind("nexus-archived-threads", deferredSurface(
      async () => (await import("./components/ArchivedThreadsPage")).makeArchivedThreadsPage(ui),
    ));
    // The surface frame draws the lane's/channel's own header items in every
    // placement (laneHeader.tsx); the lane flips in place to its terminal.
    const channelMembers = makeConversationHeaderRightControls(ui);
    ctx.surfaces.bind("nexus-conversation", makeFramedConversation(ui, makeConversation(ui)), {
      HeaderRightControls: channelMembers,
      // C36: the agent's name, avatar, harness and presence in the H0 title.
      header: makeConversationHeader(ui),
    });
    ctx.surfaces.bind("nexus-agent-brief", makeAgentBriefSurface(ui));
    ctx.surfaces.bind("nexus-thread-brief", makeThreadBriefSurface(ui));
    ctx.surfaces.bind("nexus-pane", deferredSurface(
      async () => (await import("./components/NexusPane")).makeNexusPane(ui),
    ));
    ctx.surfaces.bind("nexus-context", deferredSurface(
      async () => (await import("./components/NexusContextPane")).makeNexusContextPane(ui),
    ));
    ctx.rail.bind("nexus-section", makeRailSection(ui));
    ctx.rail.bind("nexus-usage-strip", makeNexusUsageStrip(ui));
    ctx.commands.bind("open-dashboard", () => ctx.nav.openSurface("nexus-agents", {}, { title: "Agents" }));
    ctx.commands.bind("open-links", () => ctx.nav.openSurface("nexus", { view: "links" }));
    ctx.commands.bind("open-manager", () =>
      ctx.nav.openSurface("nexus", { view: "manager", section: "accounts" }),
    );
    ctx.projectIntegrations.bind(
      "nexus",
      createProjectNexusIntegrationBinding(ui),
    );
    // The Nexus native references (@agent, #channel, message id): declared
    // kinds, resolved against the surface's exact Gateway or project links.
    if (ctx.references) {
      const owners = createNexusReferenceOwners({
        store: ui.store,
        messages: loadedMessagesOf(ui),
        // A full message id written anywhere is read by id (bridge messages.read when local bridge is active).
        readMessage: (id, expectedGatewayUrl, expectedSourceGeneration) =>
          ui.readMessageById(id, expectedGatewayUrl, expectedSourceGeneration),
        agentPeek: ui,
        channelPeek: channelPeekRuntime(ui),
      });
      ctx.references.bind("agent", owners.agent);
      ctx.references.bind("channel", owners.channel);
      ctx.references.bind("message", owners.message);
    }
    if (ctx.waitingAgentRequests) {
      const source = createWaitingRequestSource(ui);
      disposeWaitingRequests = source.dispose;
      ctx.waitingAgentRequests.bind(source);
      if (ctx.waitingAgentRequests.bindHealth) {
        const health = createAgentHealthSource(ui);
        const disposeRequests = disposeWaitingRequests;
        disposeWaitingRequests = () => {
          try { disposeRequests?.(); } finally { health.dispose(); }
        };
        ctx.waitingAgentRequests.bindHealth(health);
      }
    }
    if (ctx.paletteItems) {
      const paletteSource = createPaletteItemSource(ui);
      disposePaletteItems = paletteSource.dispose;
      ctx.paletteItems.bind(paletteSource);
    }
    if (typeof window !== "undefined") {
      const electron = (window as unknown as {
        lensElectron?: { on?: (event: string, fn: (payload: unknown) => void) => () => void };
      }).lensElectron;
      disposeOpenTarget =
        electron?.on?.("lens.open_target", (payload) => {
          if (!payload || typeof payload !== "object") return;
          const record = payload as {
            target?: unknown;
            agentId?: unknown;
            sessionId?: unknown;
            name?: unknown;
          };
          if (record.target === "needs_you_all") {
            ctx.nav.openSurface("nexus-agents", {}, { title: "Agents" });
            return;
          }
          if (record.target === "agent" || record.target === "needs_you") {
            const name = typeof record.name === "string" ? record.name.trim() : "";
            const agentId = typeof record.agentId === "string" ? record.agentId.trim() : "";
            const sessionId = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
            const snap = ui.store.getSnapshot();
            const match = snap.members.find(
              (m) =>
                (agentId && m.agentId === agentId) ||
                (sessionId && m.sessionId === sessionId) ||
                (name && m.name === name),
            );
            if (match) {
              ui.openAgentSession(match.name, match.agentId ? memberBinding(match) : undefined);
            } else if (name) {
              ui.openConversation("dm", name);
            } else {
              ctx.nav.openSurface("nexus-agents", {}, { title: "Agents" });
            }
          }
        }) ?? null;
    }
    return bindNexusChat(ctx);
  },
  deactivate() {
    disposeOpenTarget?.();
    disposeOpenTarget = null;
    unregisterFirstChat?.();
    unregisterFirstChat = null;
    unregisterCommentVoice?.();
    unregisterCommentVoice = null;
    for (const dispose of interactiveDisposers.splice(0)) dispose();
    unregisterRecordingEvidence?.();
    unregisterRecordingEvidence = null;
    disposeWaitingRequests?.();
    disposeWaitingRequests = null;
    disposePaletteItems?.();
    disposePaletteItems = null;
    unregisterRoleDriver?.();
    unregisterRoleDriver = null;
    unregisterDraftCarrier?.();
    unregisterDraftCarrier = null;
    unregisterQueueTextCarrier?.();
    unregisterQueueTextCarrier = null;
    disposeAgentReach?.();
    disposeAgentReach = null;
    activeUi?.dispose();
    activeUi = null;
    unsubscribeAgentsRailCount?.();
    unsubscribeAgentsRailCount = null;
    reportWorkspaceAgentsCount(null);
    unsubscribeJobsRailCount?.();
    unsubscribeJobsRailCount = null;
    reportWorkspaceJobsCount(null);
    disconnectBannerSilence?.();
    disconnectBannerSilence = null;
    unregisterChannelMessage?.();
    unregisterChannelMessage = null;
    unregisterChannelIntro?.();
    unregisterChannelIntro = null;
    unregisterSignalTile?.();
    unregisterSignalTile = null;
    unregisterHarnessNotice?.();
    unregisterHarnessNotice = null;
    unregisterSystemNotice?.();
    unregisterSystemNotice = null;
    unregisterCompactionMarker?.();
    unregisterCompactionMarker = null;
    unregisterSlashCommandMarker?.();
    unregisterSlashCommandMarker = null;
    unregisterConversationResolver?.();
    unregisterConversationResolver = null;
    unlistenOpenLane?.();
    unlistenOpenLane = null;
    disposeTerminalLifecycleSync?.();
    disposeTerminalLifecycleSync = null;
    unregisterTerminalProvider?.();
    unregisterTerminalProvider = null;
    unregisterBriefLane?.();
    unregisterBriefLane = null;
    unregisterOperatorProfile?.();
    unregisterOperatorProfile = null;
    unregisterProfileAccountsSection?.();
    unregisterProfileAccountsSection = null;
    unregisterSettingsContribution(NEXUS_PROVIDERS_SETTINGS_PAGE_ID);
    unregisterSettingsContribution(NEXUS_MACHINES_SETTINGS_PAGE_ID);
  },
};

export default plugin;
