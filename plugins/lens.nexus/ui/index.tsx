// lens.nexus — the plugin UI entry (contract §2: one default export, one
// activate(ctx); the manifest declares EXISTENCE, this module binds
// BEHAVIOR).
import { lazy, Suspense, type ComponentType } from "react";
import type { SurfaceRenderProps } from "./plugin-api";
import { inspectGestureDetail, mainInspectLane } from "./inspectGesture";
import "./nexus.css";
import "./nexusOverview.css";
import "./compactionStrip.css";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { registerCommentVoice } from "@/ui/features/comments/commentVoice";
import { PhoneDraftActionFallback } from "@/ui/features/chat/composer/ComposerInput";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { VoiceInput } from "./components/VoiceInput";
import { ASK_USER_ELEMENT_TYPE, askUserElementType } from "@/ui/features/chat/askUser/AskUserElement";
import { InteractiveElementTurn, InteractiveElementReferenceTurn } from "@/ui/features/chat/interactive/InteractiveElementFrame";
import { registerInteractiveElementType } from "@/ui/features/chat/interactive/interactiveElementRegistry";
import { NEXUS_INTERACTIVE_ELEMENT_KIND, NEXUS_INTERACTIVE_REFERENCE_KIND } from "./interactiveElements";
import {
  HistoryGapDivider,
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
import { createNexusTerminalProvider } from "./terminalProvider";
import { SIGNIN_TERMINAL_PROVIDER_ID, createSignInTerminalProvider } from "./accountSignIn";
import { createProjectNexusIntegrationBinding } from "./ProjectNexusIntegration";
import { bindNexusChat } from "./interop";
import { createNexusReferenceOwners, loadedMessagesOf } from "./nexusReferences";
import { channelPeekRuntime } from "./nexusChannelPeek";
import { createWaitingRequestSource } from "./waitingRequests";
import { createAgentHealthSource } from "./agentHealth";
import { createPaletteItemSource } from "./paletteItems";

// Create one lazy component per binding, never per render. Chat, rail and
// subscriptions should not fetch the dashboard or unopened auxiliary panes.
function deferredSurface(load: () => Promise<ComponentType<SurfaceRenderProps>>) {
  const Surface = lazy(async () => ({ default: await load() }));
  return function DeferredSurface(props: SurfaceRenderProps) {
    return (
      <Suspense fallback={<div role="status" className="nx-banner">Loading…</div>}>
        <Surface {...props} />
      </Suspense>
    );
  };
}

let unregisterTerminalProvider: (() => void) | null = null;
let unregisterBriefLane: (() => void) | null = null;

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
let disconnectBannerSilence: (() => void) | null = null;
let activeUi: NexusUi | null = null;
let unregisterRoleDriver: (() => void) | null = null;
let unregisterCommentVoice: (() => void) | null = null;
let unregisterDraftCarrier: (() => void) | null = null;
let unregisterQueueTextCarrier: (() => void) | null = null;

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
    const unregisterEvidenceTurn = registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn);
    const unregisterEvidenceRun = registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_RUN_KIND, RecordingEvidenceRun);
    const unregisterHistoryGap = registerChatRowRenderer(NEXUS_HISTORY_GAP_KIND, HistoryGapDivider);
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
    activeUi?.dispose();
    const ui = new NexusUi(ctx);
    activeUi = ui;
    // T-1758: banner silences are shared through this backend (all devices).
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
    // The Control Center's Roles tab acts on agents through this seat (T-646).
    unregisterRoleDriver?.();
    unregisterRoleDriver = registerRoleAgentDriver(createNexusRoleDriver(ui));
    // T-1806 (T-910 story 4): a Nexus chat tab moving to another OS window takes its draft.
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
    );
    unregisterSystemNotice?.();
    unregisterSystemNotice = registerChatRowRenderer(
      NEXUS_SYSTEM_NOTICE_KIND,
      SystemNoticeTurn,
    );
    unregisterCompactionMarker?.();
    unregisterCompactionMarker = registerChatRowRenderer(
      NEXUS_COMPACTION_KIND,
      CompactionTranscriptMarker,
    );
    unregisterSlashCommandMarker?.();
    unregisterSlashCommandMarker = registerChatRowRenderer(
      NEXUS_SLASH_COMMAND_KIND,
      SlashCommandMarker,
    );
    unregisterSignalTile?.();
    unregisterSignalTile = registerChatRowRenderer(
      NEXUS_SIGNAL_KIND,
      makeNexusSignalTurn(
        (mode, target, me) => ui.openSideChat(mode, target, me),
        (taskRef, threadRef) => {
          try {
            ctx.nav.openSurface("lens.action-board:action-board-task", { taskRef, threadRef });
          } catch (error) {
            ctx.fail("Open task", error);
          }
        },
        (decisionRef, threadRef) => {
          try {
            ctx.nav.openSurface("lens.action-board:action-board-decision", { decisionRef, threadRef });
          } catch (error) {
            ctx.fail("Open decision", error);
          }
        },
        (filePath, threadRef) => {
          try {
            openChatFileInRail(filePath, { commentThreadRef: threadRef });
          } catch (error) {
            ctx.fail("Open file comment", error);
          }
        },
      ),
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
        ui.openSideChat(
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
      // (Owner, 2026-07-05). The kernel stamps the active main contribution
      // id on the gesture; anything else is not ours.
      // The lane is the main pane's own (the gesture names it), never the
      // global activeLane(): a side or floating chat can be the active one
      // while the header belongs to main (Bravo, 2026-12-02).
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
      // ⓘ = the session brief (Owner 2026-07-05): a dedicated inspector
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
    ctx.surfaces.bind("nexus-settings", deferredSurface(
      async () => (await import("./components/Dashboard")).makeNexusSettings(ui),
    ));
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
    ctx.commands.bind("open-dashboard", () => ctx.nav.openSurface("nexus"));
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
        // A full message id written anywhere is read by id (the existing read_message verb).
        readMessage: (id, expectedGatewayUrl, expectedSourceGeneration) =>
          ctx.backend.invoke("read_message", {
            id,
            ...(expectedGatewayUrl ? { expectedGatewayUrl } : {}),
            ...(expectedSourceGeneration ? { expectedSourceGeneration } : {}),
          }),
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
    return bindNexusChat(ctx);
  },
  deactivate() {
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
    activeUi?.dispose();
    activeUi = null;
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
    unregisterTerminalProvider?.();
    unregisterTerminalProvider = null;
    unregisterBriefLane?.();
    unregisterBriefLane = null;
  },
};

export default plugin;
