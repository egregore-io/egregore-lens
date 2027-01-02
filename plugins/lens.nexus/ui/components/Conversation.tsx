import { useDraftRecovery, forgetDraft } from "@/ui/extensions/host";
import { LOCAL_BRIDGE_AUTHORITY } from "../bridgeAgents";
import { readDisplayStatus } from "../displayStatus";
import { isBridgeFeatureEnabled } from "../bridgeSwitches";
import { PendingWork, pendingModel } from "./PendingWork";
import { nexusReportsTurn, useAwaitedAnswer } from "../awaitedAnswers";
import { useChatPlace } from "@/stores/workbench/chatPlace";
import { questionRow, WaitingHere } from "../questionPlace";
import { useFreeModel } from "../harnessModels";
import { errorWithoutKeys } from "../keyText";
import { readRefusal, sayRefusal, saysStopped, type Refusal } from "../refusal";
import { oncePerQuestion, unanswered } from "../askedAgain";
import { RefusalNotice } from "./RefusalNotice";
import { ErrorDetails } from "./ErrorDetails";
import { ConversationReplies } from "./ConversationReplies";
// The conversation surface — thread + session + dm (synthetic DM thread) modes.
// All modes render through the house ChatPanel. Thread mode may pass a transcript
// hero into the ChatPanel header slot; the app-header remains the only chrome
// header. Threads AND sessions live-follow the observe stream. SINGLE RENDERER —
// no message markup here. Session rows are pushed; thread/DM history follows
// the gateway read projection.
import {
  type ReactNode,
  startTransition,
  useDeferredValue,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Clock, RotateCcw, TriangleAlert, X } from "lucide-react";
import { humanErrorMessage } from "@/lib/humanErrors";
import { LookedAtContext } from "@/stores/workbench/agentReach";
import { phoneCacheActive } from "@/lib/phoneCache";
import { useLiveTextPreview } from "../liveTextPreview";
import { HistoryGaps } from "../recordingEvidence";
import { AssistantTextPreview } from "@/ui/features/chat/AssistantTextPreview";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { putCaretBack, takeChatStill, type ChatStill } from "@/ui/features/chat/TranscriptStill";
import { usePhoneLoading } from "@/lib/phoneLoading";
import { ChatTranscriptSkeleton } from "@/ui/features/chat/ChatTranscriptSkeleton";
import { MentionsContext } from "@/ui/features/mentions";
import { afterChatAccepted, chatMentionControl } from "../chatMentions";
import { MessageVoice } from "./MessageVoice";
import {
  SurfaceFrameContext,
  useSurfaceFrameKey,
  useSurfaceFrameUnderAppHeader,
} from "@/ui/workbench/frame/surfaceHeader";
import { ReferenceScope } from "@/ui/features/references/ReferenceLink";
import { useTranscriptPaintKey } from "./useTranscriptPaintKey";
import { useChatRowReveal } from "@/ui/features/chat/lens-copilot/revealChatRow";
import { conversationReferenceScope, loadedMessagesOf } from "../nexusReferences";
import { ASK_USER_ELEMENT_TYPE, type AskUserElementPayload } from "@/ui/features/chat/askUser/AskUserElement";
import { InteractiveElementDock, InteractiveElementsProvider } from "@/ui/features/chat/interactive/InteractiveElementFrame";
import type { InteractiveElementInstance } from "@/ui/features/chat/interactive/interactiveElementRegistry";
import { LaneQuestionStatus } from "../LaneQuestionStatus";
import {
  isNexusDeliveryConfirmed,
  sameRowOrder,
} from "../deliveryStatus";
import {
  orderConversationRows,
} from "../conversationOrder";
import { agentAttentionEndpoint } from "../laneAttention";
import { projectNexusInteractive } from "../interactiveElements";
import { AuxNoticeStrip } from "@/ui/features/chat/composer/AuxNoticeStrip";
import { ChatReadingPeers, ChatReadingScope, forgetReadingPosition, readingKey, readingPosition, storeReadingPosition, type ReadingPeers, type ReadingPosition } from "@/ui/features/chat/lens-copilot/components/chatReadingPosition";
import { ComposerDraft, composerDraftRegistry } from "@/ui/features/chat/composer/ComposerDraft";
import { registerTabStateCarrier } from "@/stores/workbench/windows/tabStateCarriers";
import { Composer } from "@/ui/features/chat/composer/Composer";
import { isComposerElementDisplayed } from "@/ui/features/chat/composer/composerRouting";
import type { ComposerImageAttachment } from "@/ui/features/chat/attachments/useImageAttachment";
import { getMobileConnectionStatus, hasMobileBridge, PHONE_GATEWAY_OFF, subscribeMobileConnection, tracePhoneBoot } from "@/runtime/mobile";
import { VoiceInput } from "./VoiceInput";
import type { ChatInput } from "@/ports/chat/ChatPort";
import type { SurfaceRenderProps } from "../plugin-api";
import type {
  CapturedDmRecipient,
  CapturedDmVerification,
  DmAttemptOptions,
  NexusConversationIdentity,
  NexusSessionLaneAuthority,
  NexusUi,
} from "../runtime";
import { chatStillView } from "../chatStillView";
import { conversationTitle, dmDraftTransferKey, isInterruptedHistoryRead, isStaleSourceRead, makeDmIdempotencyKey } from "../runtime";
import {
  classifySideChatBinding,
  exactAgentParamsAgree,
  exactThreadParamsAgree,
} from "../exactAgentSideChat";
import { isLocalGateway } from "./GatewaySettings";
import { useNexusSnapshot } from "../hooks";
import { channelOutgoingRows } from "../channelOutgoingRows";
import { localAgentLink, isRosterCurrentForAuthority, isThreadsCurrentForAuthority, keepsDraftOfViewer, type NexusSnapshot } from "../store";
import {
  isErroredPresence,
  isLivePresence,
  isStartingPresence,
  isWaitingPresence,
  isSignInRequiredPresence,
  isRemoteMember,
  isUnreachablePresence,
  remoteMachineUnreachableLabel,
  remoteNodeOf,
  resolveAgentLiveSubagents,
  runtimeForMember,
  type NexusMember,
  type NexusStatus,
} from "../model";
import {
  buildNexusChatContract,
  createNexusSessionModelProfile,
  LOADING_MODEL,
  type NexusConversationRow,
  recordedMessageAddress,
} from "../chatContract";
import { NO_UNSAVED_ROWS, useUnsavedHistoryLog } from "../unsavedHistoryLog";
import { FILLED_PANE_ROW_LIMIT } from "../sessionStreamStore";
import {
  buildNexusSessionHistoryAddOn,
  resolveSessionHistoryCapabilities,
  type NexusHistoryRpcResult,
} from "../sessionHistory";
import { EMPTY_SESSION_MODEL_SNAPSHOT, nativeSwitchSettled } from "../sessionModelState";
import { AgentBrief } from "../agentBrief";
import { runtimeFrameArrival, useRuntimeSnapshot } from "../useRuntimeSnapshot";
import { createRuntimeReportState } from "../runtimeReportState";
import { normalizeFleetModelReport } from "../runtimeTelemetry";
import type { RuntimeSnapshotRow } from "../runtimeSnapshot";
import type { RuntimeSnapshotState } from "../runtimeSnapshotState";
import { sameNexus, nexusAddress } from "@/lib/nexusIdentity";
import { lastSeenUnwell, normalizeGatewayUrl } from "../runtimeSnapshotState";
import { composerAccountSource, reportedLogin } from "../composerAccount";
import { buildComposerTelemetry } from "../telemetryBrief";
import { usePermissionControls, type LateAnswerOffer } from "../permissionControls";
import { openMachineInSettingsCommand } from "../nexusSettingsCommands";
import {
  getCachedPeerLink,
  isOwnerPeerLink,
  peerLinkQueuesDms,
  peerLinksLookupScopeKey,
  usePeerLinkLookup,
} from "../linksApi";
import { buildComposerWorkingDirectory } from "../composerWorkingDirectory";
import { isLocalOperatorSession, localOperatorSessionFolder } from "../operatorSessionFolder";
import { nexusSessionProjectScope } from "../sessionProjectScope";
import { rosterFromCapturedSource } from "../conversationHeader";
import { resolveSessionRuntimeMode } from "../sessionRuntimeMode";
import { ThreadBrief } from "../threadBrief";
import {
  CachedHistoryMark,
  GatewayOfflineMark,
  GatewayPushUnsupportedBanner,
  RecordingHistoryMark,
} from "./StatusBanner";
import {
  reconcileCachedConversationRows,
  type LocalChatCacheScope,
} from "../localChatCache";
import { Wizard } from "./Wizard";
import { AccountSignInDialog } from "./AccountSignIn";
import { signInHostFromUi } from "../accountSignIn";
import { RecordingGapNotice } from "./RecordingGapNotice";
import {
  acpSignInFailure,
  lastFailure,
  bannerDismissKey,
  formatLoadErrorBanner,
  formatModelRetryBanner,
  formatQueueAuthorityBanner,
  formatStreamErrorBanner,
  formatRecordingWarningBanner,
  historyOutageSignature,
  liveQueueSignature,
  pruneDismissedCategory,
  recordingPausedSignature,
  recordingWarningErrorDetail,
  resolveConversationBanners,
  type ConversationBannerCandidate,
  type ConversationBannerCategory,
} from "./conversationBanners";
import { useKeyChange, useOpenCodeKeys } from "../opencodeKeys";
import { signInRefusal } from "../signInRefusal";
import {
  isBannerSilenced,
  useBannerSilenceStore,
  useBannerSilences,
  usePublishSilencedBanners,
  type SilenceableBannerKind,
  type SilencedBannerEntry,
} from "../bannerSilence";
import { SilenceBannerMenu } from "./BannerSilence";
import {
  agentLifecycleTargetKey,
  exactRuntimeForAgentLifecycle,
  formatAgentLifecycleStatus,
  isActiveLifecyclePhase,
  isBusyRestartConflict,
  lifecycleReasonLabel,
  resolveAgentLifecycleAvailability,
  type AgentLifecycleOperation,
} from "../agentLifecycle";
import {
  agentLifecycleSource,
  ForceRestartConfirmDialog,
  forceRestartAgentSession,
} from "./AgentContextMenu";
import {
  CompactElapsed,
  CompactingStrip,
  compactingTooltip,
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
} from "./CompactingStrip";
import { SessionWedgeCheckBand } from "./WedgeCheckStrip";
import { ProviderTurnErrorStrip } from "./ProviderTurnErrorStrip";
import {
  compactPhase,
  compactSupport,
  parseCompactCommand,
  type CompactCommand,
} from "../composerCompact";
import {
  buildComposerCommands,
  normalizeHarnessName,
  recentScopeKey,
  type AgentSkillEntry,
} from "../composerCommands";
import { countWaitingMessagesDuringCompaction } from "../sessionStreamStore";
import { sendNowDisabledReason } from "../queueSendNow";
import type { RailConversation, RailSeenAnchor } from "../railUnread";
import { newestPhoneOutput, watchPhoneRailVisibility } from "../phoneRailUnread";
import { anchorFor, inboxItemsFromRows, isGatewayMessageId, type InboxItem } from "../laneInbox";
import { isDecisionDiscussion, isFileDiscussion, readableMessage } from "../messageThread";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";

/** How long a lane's rows must stay unchanged before the inbox's first sight
 * places its anchor (a live lane replays its history when it attaches). */
const INBOX_ANCHOR_SETTLE_MS = 2_000;
const EMPTY_SKILLS: readonly AgentSkillEntry[] = [];
const EMPTY_RECENTS: readonly string[] = [];
const NO_DELETED_SUB = () => () => undefined;
const NO_DELETED_VERSION = () => 0;
let nextLifecycleWatchWitnessSeq = 0;
import { LaneInbox, useLaneInboxState } from "../LaneInboxPanel";
import { useLaneTerminalDoor } from "../laneHeader";

/** The Lens window is visible and focused: what is on screen is being seen. */
function windowAttended(): boolean {
  return typeof document.hasFocus === "function" && document.visibilityState === "visible" && document.hasFocus();
}

function useWindowAttended(): boolean {
  const [attended, setAttended] = useState(windowAttended);
  useEffect(() => {
    const update = () => setAttended(windowAttended());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return attended;
}

/** The newest shown channel message: the latest time, and in a same-
 * millisecond tie the later row (rows are oldest first; ids are random).
 * None without an id. */
function newestShownMessage(rows: readonly NexusConversationRow[] | null): { messageId: string; when: number } | null {
  let newest: { messageId: string; when: number } | null = null;
  for (const row of rows ?? []) {
    const messageId = row.messageId;
    if (typeof messageId !== "string" || !messageId || !Number.isSafeInteger(row.when) || row.when <= 0) continue;
    if (!newest || row.when >= newest.when) newest = { messageId, when: row.when };
  }
  return newest;
}

/**
 * Lands a message reference on its row: asks the transcript to reveal the row
 * (it may be outside the drawn window), then marks it once drawn. Bounded
 * tries; once per landing (a second click on the same id lands again).
 */
export function ReferenceLanding({
  landingKey,
  rowKey,
  container,
}: {
  landingKey: string | null;
  rowKey: string | null;
  container: { current: HTMLElement | null };
}) {
  const reveal = useChatRowReveal();
  const landed = useRef<string | null>(null);
  useEffect(() => {
    if (!landingKey || !rowKey || landed.current === landingKey) return;
    let tries = 0;
    let timer = 0;
    const land = () => {
      const element = [...(container.current?.querySelectorAll<HTMLElement>("[data-chat-row-id]") ?? [])].find(
        (candidate) => candidate.dataset.chatRowId === rowKey,
      );
      if (!element) {
        tries += 1;
        reveal.reveal(rowKey);
        if (tries < 30) timer = window.setTimeout(land, 100);
        return;
      }
      // Already-mounted links also own the viewport. Let the message view
      // detach from the tail before centering the exact row.
      if (tries === 0) reveal.reveal(rowKey);
      landed.current = landingKey;
      // The row marker draws no box of its own: mark and scroll its first drawn child.
      const target =
        element.getClientRects().length > 0
          ? element
          : ([...element.children].find(
              (child): child is HTMLElement => child instanceof HTMLElement && child.getClientRects().length > 0,
            ) ?? element);
      target.scrollIntoView({ block: "center" });
      target.dataset.referenceLanded = "true";
      window.setTimeout(() => {
        delete target.dataset.referenceLanded;
      }, 2400);
    };
    land();
    return () => window.clearTimeout(timer);
  }, [container, landingKey, reveal, rowKey]);
  return null;
}

let nextComposerId = 0;
let nextDmAttemptToken = 0;
type DmDraftAttempt = {
  idempotencyKey: string;
  token: number;
  message: string;
  gatewayUrl: string;
  target: string;
  agentId: string;
  node: string;
  viewer: string;
  operator: string;
  sourceGeneration: string;
  settled: boolean;
  everUncertain: boolean;
  pending: boolean;
};

type OptimisticClearOwnership = {
  token: number;
  textRevision: number;
};

type FirstReply = { program: string; when: number; settled?: boolean };

function newDraft() {
  return {
    store: new ComposerDraft(),
    key: ++nextComposerId,
    mounts: 0,
    readers: new Set() as ReadingPeers,
    dmAttempt: null as DmDraftAttempt | null,
    pendingAttemptToken: null as number | null,
    optimisticClear: null as OptimisticClearOwnership | null,
    focus: false,
    gathered: false,
    firstReply: undefined as FirstReply | undefined,
    restoring: [] as NexusConversationRow[],
    /** What was sent then and is given to the live chat now, until it stands there. */
    handed: [] as NexusConversationRow[],
  };
}
type HeldDraft = ReturnType<typeof newDraft>;

/**
 * Active compaction is surfaced in the lane chrome (CompactingStrip /
 * composer cue). Suppressing `phase: "started"` compaction rows from the
 * rendered transcript prevents duplicate spinning pills stacked above the
 * composer cue and guarantees no orphaned spinner lingers when an agent is
 * parked or offline. Completed (`phase: "ended"`) historical markers remain
 * visible, and any `gapBefore` divider on a suppressed row carries forward.
 */
function filterActiveCompactionTranscriptRows<
  T extends { channel?: "reasoning" | "compaction" | "command" | null; compaction?: { phase?: string } | null; gapBefore?: boolean },
>(rows: readonly T[]): T[] {
  let hasStartedCompaction = false;
  for (const row of rows) {
    if (row.channel === "compaction" && row.compaction?.phase === "started") {
      hasStartedCompaction = true;
      break;
    }
  }
  if (!hasStartedCompaction) return rows as T[];
  const filtered: T[] = [];
  let carryGap = false;
  for (const row of rows) {
    if (row.channel === "compaction" && row.compaction?.phase === "started") {
      if (row.gapBefore) carryGap = true;
      continue;
    }
    if (carryGap) {
      filtered.push(row.gapBefore ? row : { ...row, gapBefore: true });
      carryGap = false;
    } else {
      filtered.push(row);
    }
  }
  return filtered;
}

type RetainedSurfaceDraft = {
  sharedKey?: string | null;
  text: string;
  transferKey: string;
  viewer: string | null;
  gateway: string | null;
  /** The caret was in this draft when it was handed over. */
  focus?: boolean;
  gathered?: boolean;
  firstReply?: FirstReply;
  attachments?: readonly ComposerImageAttachment[];
  dmAttempt: DmDraftAttempt | null;
  pendingAttemptToken: number | null;
  optimisticClearToken: number | null;
};

// Length prefixes keep the tuple unambiguous even when ids contain separators.
function recoveryKey(surface: string, viewer: string, transfer: string): string {
  return `nexus:${surface.length}:${surface}${viewer.length}:${viewer}${transfer}`;
}

type NexusDraftSeat = {
  sharedKey?: string | null;
  draft: HeldDraft;
  transferKey: string | null;
  viewer: string | null;
  gateway: string | null;
};

/** story 2: this UI's drafts live in the one core draft registry
 *  (ComposerDraft.ts), seated while their chat is mounted and retained
 *  (most recent 16) after it unmounts. */
function nexusDrafts(ui: NexusUi) {
  return composerDraftRegistry<NexusDraftSeat, RetainedSurfaceDraft>(ui);
}

/** Leave what was typed for a session that is about to open; its composer takes
 * it over, and the caret with it when `focus` is set. */
export function handDraftToSession(
  ui: NexusUi, authority: NexusSessionLaneAuthority, text: string, from: ComposerDraft | null, focus: boolean, gathered = false,
  firstReply?: FirstReply,
): void {
  const transferKey = sessionDraftTransferKey(authority);
  const attachments = from?.takeAttachments(from.getSnapshot().attachments.map(item => item.id)) ?? [];
  if (!transferKey || (!gathered && !text && !focus && !attachments.length)) return;
  nexusDrafts(ui).retain(`session:${transferKey}`, {
    text, transferKey, viewer: null, gateway: authority.gatewayUrl ?? null, focus, attachments, gathered, firstReply,
    dmAttempt: null, pendingAttemptToken: null, optimisticClearToken: null,
  });
}

/** Put a message that could not leave back in its session's box, mounted or
 * not. `after` is what this already returned, so several keep their order. */
export function returnDraftToSession(
  ui: NexusUi, authority: NexusSessionLaneAuthority, message: string, after: string, files: ComposerDraft | null = null,
): void {
  const transferKey = sessionDraftTransferKey(authority);
  if (!transferKey) return;
  const add = (text: string) => {
    const rest = after && text.startsWith(after) ? text.slice(after.length).trimStart() : text;
    return [rest === text ? "" : after, message, rest].filter(part => part.trim()).join("\n\n");
  };
  const { seats, retained } = nexusDrafts(ui);
  const open = [...seats.values()].filter(seat => seat.transferKey === transferKey);
  if (open.length) {
    if (files && open.some(seat => seat.draft.store === files)) return;
    for (const draft of new Set(open.map(seat => seat.draft))) draft.store.setText(add(draft.store.getSnapshot().text));
    if (files) open[0]!.draft.store.restoreAttachments(files.takeAttachments(files.getSnapshot().attachments.map(item => item.id)));
    return;
  }
  const kept = new Set([...retained.values()].filter(entry => entry.transferKey === transferKey));
  if (!kept.size) handDraftToSession(ui, authority, message, files, false);
  for (const entry of kept) entry.text = add(entry.text);
  const [first] = kept;
  if (first && files) first.attachments = [...first.attachments ?? [], ...files.takeAttachments(files.getSnapshot().attachments.map(item => item.id))];
}

function openingRows(
  ui: NexusUi, target: string, operator: string, authority?: NexusSessionLaneAuthority | null,
): readonly NexusConversationRow[] {
  const rows = ui.sessionConversationRows(target, operator, authority ?? undefined);
  return ui.openWithFirstMessage?.(rows, target, operator, authority) ?? rows;
}

/**
 * (shared window handling): a Nexus chat tab moving to another OS window takes its draft (keyed by
 * its tab, `surface:<id>`). The text and the binding it was written for travel; a send in
 * flight does not (it settles in the window that sent it). The destination retains it
 * under the same key, so the chat there picks it up; the source lets go of its copy.
 */
export function registerNexusDraftCarrier(ui: NexusUi): () => void {
  return registerTabStateCarrier({
    id: "nexus-drafts",
    export(surface) {
      const key = `surface:${surface.id}`;
      const registry = nexusDrafts(ui);
      const seat = registry.seats.get(key);
      const retained = registry.retained.get(key);
      const snapshot = seat?.draft.store.getSnapshot();
      const text = snapshot?.text ?? retained?.text ?? "";
      // Desktop attachments already live on disk. A blob preview belongs to
      // the source renderer only and cannot travel to another OS window.
      const attachments = (snapshot?.attachments ?? retained?.attachments ?? []).map(
        ({ previewUrl: _preview, ...file }) => file,
      );
      const transferKey = seat ? seat.transferKey : retained?.transferKey ?? null;
      if ((!text && !attachments.length) || !transferKey) return undefined;
      return {
        text,
        ...(attachments.length ? { attachments } : {}),
        transferKey,
        viewer: seat ? seat.viewer : retained?.viewer ?? null,
        gateway: seat ? seat.gateway : retained?.gateway ?? null,
      };
    },
    import(surface, value) {
      if (!value || typeof value !== "object") return;
      const entry = value as { text?: unknown; transferKey?: unknown; viewer?: unknown; gateway?: unknown; attachments?: unknown };
      const attachments = Array.isArray(entry.attachments)
        ? entry.attachments.filter((file): file is ComposerImageAttachment =>
            typeof file?.id === "string" && typeof file.path === "string" && file.path.length > 0 &&
            typeof file.label === "string" && !file.previewUrl &&
            (file.media_kind === "file" || file.media_kind === "image"))
        : [];
      if (typeof entry.text !== "string" || (!entry.text && !attachments.length) || typeof entry.transferKey !== "string") return;
      const key = `surface:${surface.id}`;
      const registry = nexusDrafts(ui);
      if (registry.seats.has(key)) return;
      registry.retain(key, {
        text: entry.text,
        attachments,
        transferKey: entry.transferKey,
        // a new window resolves its viewer after its chat first mounts; the
        // draft stays bound by its transfer key (gateway, agent, session) and gateway.
        viewer: null,
        gateway: typeof entry.gateway === "string" ? entry.gateway : null,
        dmAttempt: null,
        pendingAttemptToken: null,
        optimisticClearToken: null,
      });
    },
    release(surface) {
      const key = `surface:${surface.id}`;
      const registry = nexusDrafts(ui);
      const entry = registry.seats.get(key) ?? registry.retained.get(key);
      const { viewer, transferKey, sharedKey } = entry ?? {};
      if (viewer && transferKey) {
        // Use the writer's exact key for both session and remote DM drafts.
        const shared = sharedKey && registry.seats.get(sharedKey);
        if (!shared || shared.draft.mounts <= 1) {
          forgetDraft(recoveryKey(sharedKey ?? key, viewer, transferKey));
        }
      }
      registry.seats.delete(key);
      registry.retained.delete(key);
      // the copy a closing composer also kept under the chat's identity
      // goes too, so the draft lives only in the window that has the tab.
      if (transferKey && sharedKey !== null) {
        for (const [held, entry] of [...registry.retained]) {
          if (!held.startsWith("surface:") && entry.transferKey === transferKey) registry.retained.delete(held);
        }
      }
    },
  });
}

type EditorCaret = NonNullable<ChatStill["caret"]>;
const carets = new Map<string, EditorCaret>();

function rememberCaret(key: string, caret: EditorCaret) {
  carets.delete(key);
  if (carets.size >= 64) carets.delete(carets.keys().next().value!);
  carets.set(key, caret);
}

/**
 * a Nexus session tab moving to another OS window keeps its queued messages.
 * The queue lives in the daemon; the new window has not seen its in-progress
 * commands (and their text was held by the sending window), so they travel here and
 * show in the new window as not-owned rows that the daemon's transitions then update.
 */
export function registerNexusQueueTextCarrier(ui: NexusUi): () => void {
  const laneOf = (surface: { params?: Record<string, unknown> }) => {
    const params = surface.params ?? {};
    const target = typeof params.target === "string" ? params.target.trim() : "";
    const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
    const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
    if (params.mode !== "session" || !target) return null;
    const gatewayUrl = typeof params.gatewayUrl === "string" && params.gatewayUrl.trim() ? params.gatewayUrl.trim() : undefined;
    const node = typeof params.node === "string" && params.node.trim() ? params.node.trim() : undefined;
    const authority = agentId && sessionId ? { agentId, sessionId, ...(gatewayUrl ? { gatewayUrl } : {}), ...(node ? { node } : {}) } : undefined;
    return { target, authority };
  };
  const positionFor = (surface: Parameters<typeof laneOf>[0]) => {
    const params = surface.params;
    if (params?.mode === "dm" && !params.me && typeof params.node === "string" && params.node.trim() &&
        typeof params.agentId === "string" && params.agentId.trim() && typeof params.gatewayUrl === "string" &&
        typeof params.target === "string") {
      const key = dmDraftTransferKey({
        gatewayUrl: params.gatewayUrl, target: params.target, node: params.node,
        agentId: params.agentId, operator: ui.identityName(),
      });
      return key ? `dm:${key}` : null;
    }
    const lane = laneOf(surface);
    if (!lane?.authority?.gatewayUrl) return null;
    const chat = ui.resolveConversationIdentity?.("session", lane.target, lane.authority);
    return chat ? readingKey(chat) : null;
  };
  const unregisterPlace = registerTabStateCarrier({
    id: "nexus-chat-place",
    export(surface) {
      const key = positionFor(surface);
      if (!key) return;
      const reading = readingPosition(key);
      const caret = carets.get(key);
      return reading || caret ? { key, reading, caret } : undefined;
    },
    import(surface, value) {
      if (!value || typeof value !== "object") return;
      const { key, reading, caret } = value as { key?: string; reading?: ReadingPosition; caret?: EditorCaret };
      if (!key || key !== positionFor(surface)) return;
      if (reading && typeof reading.rowId === "string" && Number.isFinite(reading.offset) &&
          (!reading.message || (typeof reading.message.id === "string" && Number.isFinite(reading.message.offset)))) {
        storeReadingPosition(key, reading);
      } else forgetReadingPosition(key);
      if (caret && Number.isInteger(caret.start) && Number.isInteger(caret.end) && Number.isFinite(caret.scrollTop)) {
        rememberCaret(key, caret);
      } else carets.delete(key);
    },
    release(surface) {
      const key = positionFor(surface);
      if (!key) return;
      forgetReadingPosition(key);
      carets.delete(key);
    },
  });
  const unregisterQueue = registerTabStateCarrier({
    id: "nexus-queue-text",
    export(surface) {
      const lane = laneOf(surface);
      if (!lane) return undefined;
      const texts = ui.queuedTextsForLane(lane.target, lane.authority);
      return texts.length > 0 ? texts : undefined;
    },
    import(surface, value) {
      const lane = laneOf(surface);
      if (!lane || !Array.isArray(value)) return;
      ui.adoptCarriedQueueCommands(
        lane.target,
        lane.authority,
        value.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object"),
      );
    },
    release: () => undefined,
  });
  return () => { unregisterPlace(); unregisterQueue(); };
}

function settleDmDraft(
  targetDraft: HeldDraft,
  attempt: DmDraftAttempt,
  outcome: "accepted" | "refused" | "unknown",
  restoreText: boolean,
): void {
  const matchesAttempt = targetDraft.dmAttempt?.token === attempt.token;
  const matchesPending = targetDraft.pendingAttemptToken === attempt.token;
  const matchesOptimisticClear =
    targetDraft.optimisticClear?.token === attempt.token;
  if (!matchesAttempt && !matchesPending && !matchesOptimisticClear) {
    return;
  }
  if (matchesPending) {
    targetDraft.pendingAttemptToken = null;
  }
  const snap = targetDraft.store.getSnapshot();
  const canRestoreOptimisticClear = Boolean(
    matchesOptimisticClear &&
      targetDraft.optimisticClear &&
      targetDraft.optimisticClear.textRevision === snap.textRevision &&
      snap.text === "",
  );
  if (matchesOptimisticClear) {
    targetDraft.optimisticClear = null;
  }
  if (restoreText) {
    if (matchesPending) {
      targetDraft.store.setSubmitting(false);
    }
    if (
      (outcome === "unknown" || outcome === "refused") &&
      canRestoreOptimisticClear
    ) {
      targetDraft.store.setText(attempt.message);
    }
  }
  if (attempt.settled && matchesAttempt) {
    targetDraft.dmAttempt = null;
  }
}

function settleDmAttemptAcrossSeats(
  ui: NexusUi,
  originDraft: HeldDraft,
  attempt: DmDraftAttempt,
  outcome: "accepted" | "refused" | "unknown",
): void {
  attempt.pending = false;
  if (outcome === "unknown") {
    attempt.everUncertain = true;
  } else if (outcome === "accepted") {
    attempt.settled = true;
  } else if (!attempt.everUncertain) {
    attempt.settled = true;
  }

  const visited = new Set<HeldDraft>();
  const applyToDraft = (candidate: HeldDraft) => {
    if (visited.has(candidate)) return;
    visited.add(candidate);
    const shouldRestoreText = candidate !== originDraft || candidate.mounts === 0;
    settleDmDraft(candidate, attempt, outcome, shouldRestoreText);
  };

  applyToDraft(originDraft);
  const activeMap = nexusDrafts(ui).seats;
  if (activeMap) {
    for (const held of activeMap.values()) {
      applyToDraft(held.draft);
    }
  }

  const retainedMap = nexusDrafts(ui).retained;
  if (retainedMap) {
    // one entry can sit under two keys (its surface and the chat's
    // identity); settle it once, and drop every key of a dropped entry.
    const settled = new Set<object>();
    const dropped = new Set<object>();
    for (const [key, entry] of retainedMap.entries()) {
      if (dropped.has(entry)) {
        retainedMap.delete(key);
        continue;
      }
      if (settled.has(entry)) continue;
      settled.add(entry);
      const matchesAttempt = entry.dmAttempt?.token === attempt.token;
      const matchesPending = entry.pendingAttemptToken === attempt.token;
      const matchesOptimisticClear =
        entry.optimisticClearToken === attempt.token;
      if (!matchesAttempt && !matchesPending && !matchesOptimisticClear) {
        continue;
      }
      if (matchesPending) {
        entry.pendingAttemptToken = null;
      }
      if (matchesOptimisticClear) {
        entry.optimisticClearToken = null;
      }
      if (outcome === "accepted") {
        if (matchesOptimisticClear) {
          retainedMap.delete(key);
          dropped.add(entry);
        } else if (matchesAttempt) {
          entry.dmAttempt = null;
        }
        continue;
      }
      if (matchesOptimisticClear && !entry.text) {
        entry.text = attempt.message;
      }
      if (attempt.settled && matchesAttempt) {
        entry.dmAttempt = null;
      }
    }
  }
}

function sessionDraftTransferKey(input: {
  gatewayUrl?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  node?: string | null;
}): string | null {
  const gatewayUrl = typeof input.gatewayUrl === "string" ? input.gatewayUrl.trim() : "";
  const agentId = typeof input.agentId === "string" ? input.agentId.trim() : "";
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  const node = typeof input.node === "string" ? input.node.trim().toLowerCase() : "";
  if (!gatewayUrl || !agentId || !sessionId) return null;
  return node
    ? JSON.stringify([gatewayUrl, agentId, sessionId, node])
    : JSON.stringify([gatewayUrl, agentId, sessionId]);
}

function threadDraftTransferKey(input: {
  gatewayUrl?: string | null;
  threadId?: string | null;
  target?: string | null;
}): string | null {
  const gatewayUrl = typeof input.gatewayUrl === "string" ? input.gatewayUrl.trim() : "";
  const threadId = typeof input.threadId === "string" ? input.threadId.trim() : "";
  const target = typeof input.target === "string" ? input.target.trim() : "";
  if (!gatewayUrl) return null;
  if (threadId) return JSON.stringify(["thread", gatewayUrl, threadId]);
  if (target) return JSON.stringify(["thread-name", gatewayUrl, target]);
  return null;
}

function FirstTranscriptRows() {
  useEffect(() => {
    tracePhoneBoot("first_transcript_rows");
  }, []);
  return null;
}

function isAccessFrame(key: string) {
  return key.startsWith("corner-chat:");
}

export function makeConversation(ui: NexusUi) {
  const LiveConversation = makeLiveConversation(ui);
  return function Conversation(props: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const frameUnderAppHeader = useSurfaceFrameUnderAppHeader();
    // story 2: a chat tab owns its chat wherever it sits. Nothing here
    // depends on the frame's placement (the A-055 "side" role is retired): a
    // chat in the rail, a split or a pop-out keeps the same composer, Brief
    // route and lane as in the main pane.
    const needsAppHeaderInset = frameUnderAppHeader ?? true;
    const viewer = ui.store.cacheAuthority;
    const frame = useContext(SurfaceFrameContext);
    const frameSurfaceId = frame?.key ?? null;
    const local = snapshot.status?.recordingMode === "bridge"
      ? snapshot.status.localGatewayUrl ?? snapshot.status.gatewayUrl : null;
    const savedParams = useMemo(() => {
      const saved = props.params.gatewayUrl;
      if (typeof saved !== "string" || !local || saved === snapshot.status?.gatewayUrl) return props.params;
      const address = nexusAddress(saved, local);
      return saved === address ? props.params : { ...props.params, gatewayUrl: address };
    }, [props.params, local, snapshot.status?.gatewayUrl]);
    // Check the persisted pane binding before adapting the live lane address.
    const { agentId: savedAgent, gatewayUrl: savedUrl, mode: savedMode } = savedParams;
    const liveUrl = typeof savedUrl === "string" && typeof savedAgent === "string" &&
      (savedMode === "dm" || savedMode === "session" && !!savedParams.sessionId) &&
      savedUrl !== snapshot.status?.gatewayUrl &&
      localAgentLink(snapshot, savedUrl, { agentId: savedAgent, node: savedParams.node, sessionId: savedParams.sessionId })
        ? snapshot.status?.gatewayUrl : null;
    const params = useMemo(() => liveUrl ? { ...savedParams, gatewayUrl: liveUrl } : savedParams, [savedParams, liveUrl]);
    const { mode, gatewayUrl, target: rawTarget, agentId, sessionId, me, sourceSurfaceId } = params;
    const target = typeof rawTarget === "string" ? rawTarget : "";
    // Layout precedes child passive effects even on a warm cache hit.
    const traceChat = props.active !== false && (mode === "session" || mode === "dm")
      && typeof document !== "undefined" && !!document.documentElement.dataset.lensMobile;
    useLayoutEffect(() => {
      if (traceChat) tracePhoneBoot("chat_surface_mounted");
    }, [traceChat]);
    const bindingKind = classifySideChatBinding(props.chatBinding);
    const exact = bindingKind.kind === "exact" ? bindingKind.identity : null;
    const exactThread = bindingKind.kind === "exact-thread" ? bindingKind.identity : null;
    const mismatched =
      bindingKind.kind === "malformed" ||
      (exact !== null && !exactAgentParamsAgree(exact, savedParams, local)) ||
      (exactThread !== null && !exactThreadParamsAgree(exactThread, params, local));
    const exactMember =
      exact &&
      !mismatched &&
      snapshot.status?.connected === true &&
      sameNexus(snapshot.status.gatewayUrl, liveUrl ?? exact.gatewayUrl, local)
        ? ui.memberForAgent(target, {
            agentId: exact.agentId,
            sessionId: exact.sessionId,
            ...(exact.node ? { node: exact.node } : {}),
          })
        : null;
    const currentName =
      exact && exactMember && exactMember.sessionId === exact.sessionId
        ? exactMember.name.trim()
        : "";
    const { updateParams } = props;
    useEffect(() => {
      if (currentName && currentName !== target) {
        updateParams({ target: currentName }, { title: conversationTitle("session", currentName) });
      }
    }, [currentName, target, updateParams]);
    const member = mode === "session" && !agentId && !sessionId && target
      ? ui.memberForAgent(target) : null;
    const gateway = snapshot.status?.gatewayUrl;
    const resolvedGateway =
      typeof gatewayUrl === "string" && gatewayUrl.trim()
        ? gatewayUrl.trim()
        : (gateway ?? "");
    const resolvedAgentId =
      typeof agentId === "string" && agentId.trim()
        ? agentId.trim()
        : (member?.agentId ?? "");
    const resolvedSessionId =
      typeof sessionId === "string" && sessionId.trim()
        ? sessionId.trim()
        : (member?.sessionId ?? "");
    const resolvedNode =
      typeof params.node === "string" && params.node.trim()
        ? params.node.trim().toLowerCase()
        : (member ? remoteNodeOf(member) ?? undefined : undefined);
    const resolvedThreadId =
      exactThread?.threadId?.trim() ||
      (typeof params.threadId === "string" ? params.threadId.trim() : "") ||
      (mode === "thread" && target
        ? snapshot.threads.find((t) => t.name === target)?.threadId?.trim() ?? ""
        : "");
    const transferKey =
      mode === "session"
        ? sessionDraftTransferKey({
            gatewayUrl: resolvedGateway,
            agentId: resolvedAgentId,
            sessionId: resolvedSessionId,
            ...(resolvedNode ? { node: resolvedNode } : {}),
          })
        : mode === "thread"
          ? threadDraftTransferKey({
              gatewayUrl: resolvedGateway,
              threadId: resolvedThreadId,
              target,
            })
          : mode === "dm"
          ? dmDraftTransferKey({
              gatewayUrl: resolvedGateway,
              target,
              agentId: resolvedAgentId,
              node: resolvedNode,
              me: typeof me === "string" ? me.trim() : "",
              operator: ui.identityName(),
            })
          : null;
    const draftKey = frameSurfaceId
      ? `surface:${frameSurfaceId}`
      : transferKey
        ? `${mode}:${transferKey}`
        : null;
    const [seatRevision, rejoin] = useState(0);
    const requestedSourceKey =
      typeof sourceSurfaceId === "string" && sourceSurfaceId.trim()
        ? `surface:${sourceSurfaceId.trim()}`
        : null;
    // A split owns its own text, checkpoint and retry token. Only the access
    // frames mirror a mounted pane without an explicit move from that pane.
    const identityDraftKey = useMemo(() => {
      if (!transferKey || frame?.placement === "split") return null;
      const identity = `${mode}:${transferKey}`;
      if (!draftKey || !frameSurfaceId || isAccessFrame(frameSurfaceId)) return identity;
      const seats = nexusDrafts(ui).seats;
      const shared = seats.get(identity);
      if (shared) {
        for (const [key, seat] of seats) {
          if (key.startsWith("surface:") && seat.draft === shared.draft &&
              key !== draftKey && key !== requestedSourceKey && !isAccessFrame(key.slice("surface:".length))) return null;
        }
      }
      return identity;
    }, [mode, transferKey, frame?.placement, frameSurfaceId, draftKey, requestedSourceKey, seatRevision]);
    const sharedKey = (mode === "session" || (mode === "dm" && resolvedNode && resolvedAgentId)) &&
      !mismatched && frameSurfaceId ? identityDraftKey : null;
    const capturedDmGatewayMismatch = Boolean(
      mode === "dm" &&
        typeof gatewayUrl === "string" &&
        gatewayUrl.trim() &&
        gateway &&
        !sameNexus(gateway, gatewayUrl, local),
    );
    const drafts = useMemo(() => {
      const canReuse = (
        held:
          | {
              transferKey: string | null;
              viewer: string | null;
              gateway: string | null;
            }
          | undefined,
      ) => {
        if (!held || !transferKey || held.transferKey !== transferKey) {
          return false;
        }
        const sameViewer = capturedDmGatewayMismatch
          ? true
          : keepsDraftOfViewer(held.viewer, viewer, local);
        const sameGateway = capturedDmGatewayMismatch
          ? !held.gateway || sameNexus(held.gateway, resolvedGateway, local)
          : !held.gateway || !gateway || sameNexus(held.gateway, gateway, local);
        return sameViewer && sameGateway;
      };
      const transferArmed = Boolean(
        !mismatched && transferKey &&
          ui.consumeDraftTransferForSession?.(transferKey, frameSurfaceId),
      );
      const activeMap = nexusDrafts(ui).seats;
      const shared = sharedKey ? activeMap.get(sharedKey) : undefined;
      const held = shared && canReuse(shared) ? shared : transferArmed
        ? (requestedSourceKey ? activeMap?.get(requestedSourceKey) : undefined) ??
          (draftKey ? activeMap?.get(draftKey) : undefined)
        : frameSurfaceId && draftKey
          ? activeMap?.get(draftKey)
          : undefined;
      if (!mismatched && held && canReuse(held)) {
        return {
          viewer: held.viewer,
          gateway: held.gateway,
          current: held.draft,
          consumedRetainedKey: null as string | null,
        };
      }
      const retainedSourceKey = transferArmed
        ? (requestedSourceKey && nexusDrafts(ui).retained.has(requestedSourceKey)
            ? requestedSourceKey
            : draftKey && nexusDrafts(ui).retained.has(draftKey)
              ? draftKey
              : identityDraftKey && nexusDrafts(ui).retained.has(identityDraftKey)
                ? identityDraftKey
                : null)
        : frameSurfaceId && draftKey
          ? nexusDrafts(ui).retained.has(draftKey) || !identityDraftKey
            ? draftKey
            : // this chat's tab was replaced in main and reopened
              // as a new tab: its draft is found by the chat's identity.
              identityDraftKey
          : null;
      if (!mismatched && retainedSourceKey) {
        const retained = nexusDrafts(ui).retained.get(retainedSourceKey);
        if (retained && canReuse(retained)) {
          const restored = newDraft();
          const matchesRetainedAttempt = Boolean(
            retained.dmAttempt &&
              !retained.dmAttempt.settled &&
              (retained.dmAttempt.message === retained.text ||
                retained.dmAttempt.message === retained.text.trim()),
          );
          const stillPending = Boolean(
            matchesRetainedAttempt &&
              retained.dmAttempt?.pending &&
              retained.pendingAttemptToken === retained.dmAttempt.token &&
              retained.optimisticClearToken === retained.dmAttempt.token,
          );
          if (stillPending) {
            restored.store.setText("");
            restored.store.setSubmitting(true);
            restored.pendingAttemptToken = retained.pendingAttemptToken;
            restored.optimisticClear = {
              token: retained.optimisticClearToken!,
              textRevision: restored.store.getSnapshot().textRevision,
            };
          } else {
            restored.store.setText(retained.text);
          }
          restored.focus = retained.focus === true;
          restored.gathered = retained.gathered === true;
          restored.firstReply = retained.firstReply;
          restored.store.restoreAttachments(retained.attachments ?? []);
          restored.dmAttempt = matchesRetainedAttempt ? retained.dmAttempt : null;
          return {
            viewer: retained.viewer,
            gateway: retained.gateway,
            current: restored,
            consumedRetainedKey: retainedSourceKey,
          };
        }
      }
      return {
        viewer: null as string | null,
        gateway: null as string | null,
        current: newDraft(),
        consumedRetainedKey: null as string | null,
      };
    }, [
      mode,
      gatewayUrl,
      target,
      agentId,
      sessionId,
      resolvedThreadId,
      seatRevision,
      sharedKey,
      frameSurfaceId,
      mismatched,
      params.node,
      me,
      member?.agentId,
      member?.sessionId,
    ]);
    // Typing before first sign-in belongs to the open editor. Only replacing
    // a previously verified viewer retires that editor and its held text.
    // A Gateway-captured DM pane stays frozen on its captured Gateway and keeps
    // its draft intact so the user can see/copy it while sends are refused.
    if (
      !capturedDmGatewayMismatch &&
      (!keepsDraftOfViewer(drafts.viewer, viewer, local) ||
        (drafts.gateway && gateway && !sameNexus(drafts.gateway, gateway, local)))
    ) {
      drafts.current = newDraft();
      drafts.viewer = null;
    }
    if (!capturedDmGatewayMismatch) {
      if (gateway) drafts.gateway = gateway;
      if (viewer && !ui.store.replacingPublishedAuthority && snapshot.status?.writeAuthenticated &&
          snapshot.status.localOperatorName && snapshot.status.localOperatorProject) drafts.viewer = viewer;
    }
    const draft = drafts.current;
    const checkpoint = (key: string | null) =>
      !mismatched && !capturedDmGatewayMismatch && drafts.viewer && transferKey && key
        ? recoveryKey(key, drafts.viewer, transferKey) : null;
    useDraftRecovery(draft.store, checkpoint(sharedKey ?? draftKey), sharedKey ? checkpoint(draftKey) : null);
    const currentSourceGeneration = snapshot.status?.sourceGeneration?.trim() || "";
    const currentOperator = ui.identityName();
    if (draft.dmAttempt) {
      const attempt = draft.dmAttempt;
      const authorityMismatch =
        attempt.settled ||
        (!snapshot.gatewayOffline &&
          snapshot.status?.connected === true &&
          ((gateway && gateway !== attempt.gatewayUrl) ||
            (viewer !== undefined && viewer !== attempt.viewer) ||
            currentOperator !== attempt.operator ||
            currentSourceGeneration !== attempt.sourceGeneration)) ||
        (!snapshot.gatewayOffline &&
          snapshot.status !== null &&
          snapshot.status.connected !== true);
      if (authorityMismatch) {
        draft.dmAttempt = null;
        if (draft.optimisticClear?.token === attempt.token) {
          draft.optimisticClear = null;
        }
      }
    }
    useLayoutEffect(() => {
      // Two surfaces may render in the same commit. The first to mount owns
      // the editor. Join it before paint, without publishing the second one.
      const other = sharedKey ? nexusDrafts(ui).seats.get(sharedKey) : null;
      if (other && other.draft !== draft && other.viewer === drafts.viewer && other.gateway === drafts.gateway) {
        rejoin(value => value + 1);
        return;
      }
      draft.mounts++;
      const seatEntry = { draft, transferKey, sharedKey, viewer: drafts.viewer, gateway: drafts.gateway };
      if (drafts.consumedRetainedKey) {
        const retained = nexusDrafts(ui).retained;
        const taken = retained.get(drafts.consumedRetainedKey);
        retained.delete(drafts.consumedRetainedKey);
        if (sharedKey && taken) {
          // The same entry may also be indexed by the tab it came from.
          for (const [key, entry] of retained) if (entry === taken) retained.delete(key);
        }
      }
      if (draftKey) {
        nexusDrafts(ui).retained.delete(draftKey);
        if (identityDraftKey) nexusDrafts(ui).retained.delete(identityDraftKey);
        const activeMap = nexusDrafts(ui).seats;
        if (
          requestedSourceKey &&
          requestedSourceKey !== draftKey &&
          activeMap.get(requestedSourceKey)?.draft === draft
        ) {
          activeMap.delete(requestedSourceKey);
          nexusDrafts(ui).retained.delete(requestedSourceKey);
        }
        activeMap.set(draftKey, seatEntry);
        if (sharedKey) {
          activeMap.set(sharedKey, seatEntry);
        }
      }
      return () => {
        const lastMount = --draft.mounts === 0;
        // A StrictMode effect remount or move handoff immediately reacquires the same draft.
        queueMicrotask(() => {
          if (draftKey && sharedKey && (!lastMount || draft.mounts)) {
            const seats = nexusDrafts(ui).seats;
            if (seats.get(draftKey) === seatEntry) seats.delete(draftKey);
            return;
          }
          if (!draft.mounts) {
            if (draftKey) {
              const activeMap = nexusDrafts(ui).seats;
              if (sharedKey && activeMap.get(sharedKey)?.draft === draft) {
                activeMap.delete(sharedKey);
              }
              if (activeMap?.get(draftKey)?.draft === draft) {
                activeMap.delete(draftKey);
                if (frameSurfaceId && transferKey) {
                  const snap = draft.store.getSnapshot();
                  const pendingAttempt =
                    draft.dmAttempt &&
                    !draft.dmAttempt.settled &&
                    draft.dmAttempt.pending
                      ? draft.dmAttempt
                      : null;
                  const ownsOptimisticClear = Boolean(
                    pendingAttempt &&
                      draft.optimisticClear &&
                      draft.optimisticClear.token === pendingAttempt.token &&
                      draft.optimisticClear.textRevision === snap.textRevision &&
                      snap.text === "",
                  );
                  const text = [
                    ...draft.restoring.map(row => row.body),
                    snap.text || (ownsOptimisticClear && pendingAttempt ? pendingAttempt.message : ""),
                  ].filter(Boolean).join("\n\n");
                  if (text || snap.attachments.length) {
                    const entry = {
                      attachments: draft.store.takeAttachments(snap.attachments.map(file => file.id)),
                      text,
                      transferKey,
                      sharedKey,
                      viewer: drafts.viewer,
                      gateway: drafts.gateway,
                      dmAttempt:
                        draft.dmAttempt &&
                        !draft.dmAttempt.settled &&
                        (!draft.dmAttempt.pending || ownsOptimisticClear)
                          ? draft.dmAttempt
                          : null,
                      pendingAttemptToken: ownsOptimisticClear
                        ? pendingAttempt!.token
                        : null,
                      optimisticClearToken: ownsOptimisticClear
                        ? pendingAttempt!.token
                        : null,
                    };
                    nexusDrafts(ui).retain(draftKey, entry);
                    // also under the chat's identity, so a new tab
                    // of the same chat (after main replaced this one) finds it.
                    if (identityDraftKey) nexusDrafts(ui).retain(identityDraftKey, entry);
                  } else {
                    nexusDrafts(ui).retained.delete(draftKey);
                    if (identityDraftKey) nexusDrafts(ui).retained.delete(identityDraftKey);
                  }
                }
              }
            }
            draft.store.dispose();
          }
        });
      };
    }, [draft, draftKey, sharedKey, drafts.consumedRetainedKey, drafts.gateway, drafts.viewer, frameSurfaceId, identityDraftKey, requestedSourceKey, transferKey]);
    if (mismatched) {
      // Nothing loads: no history read, observer, composer or controls.
      return (
        <div
          className="nx-main"
          data-testid="nexus-side-chat-unavailable"
          data-standalone={needsAppHeaderInset ? "true" : undefined}
        >
          <div className="nx-banner" role="status">
            <span className="nx-banner-body">
              <span>
                {exactThread || mode === "thread"
                  ? "Unavailable. Reopen this thread from its project."
                  : "Unavailable. Reopen this agent from its project."}
              </span>
            </span>
          </div>
        </div>
      );
    }
    // A pane reused for another agent with the same name starts empty: no rows,
    // pending reads or retained view carry over from the first agent.
    const dmRecipientKey = params.mode === "dm" && typeof params.agentId === "string" && params.agentId.trim()
      ? JSON.stringify([params.agentId.trim(), typeof params.node === "string" ? params.node.trim().toLowerCase() : ""])
      : undefined;
    const offlineBridgeSessionReady =
      Boolean(snapshot.gatewayOffline) &&
      params.mode === "session" &&
      !params.me &&
      !params.node &&
      typeof params.agentId === "string" &&
      params.agentId.trim().length > 0 &&
      typeof params.sessionId === "string" &&
      params.sessionId.trim().length > 0 &&
      !ui.store.replacingPublishedAuthority &&
      typeof ui.canUseBridgeSend === "function" &&
      ui.canUseBridgeSend(params.agentId.trim(), params.sessionId.trim(), {
        agentId: params.agentId.trim(),
        sessionId: params.sessionId.trim(),
        ...(typeof params.gatewayUrl === "string" && params.gatewayUrl.trim()
          ? { gatewayUrl: params.gatewayUrl.trim() }
          : {}),
      });
    return <MessageVoice ui={ui} active={props.active} epoch={snapshot.sourceEpoch}>
      <ChatReadingScope.Provider value={mode === "dm" && !me ? sharedKey : null}>
      <ChatReadingPeers.Provider value={sharedKey ? draft.readers : null}>
      {snapshot.gatewayOffline && !offlineBridgeSessionReady
        ? <OfflineConversation traceChat={traceChat} ui={ui} params={params} snapshot={snapshot} draft={draft} />
        : <LiveConversation key={dmRecipientKey} {...props} params={params} traceChat={traceChat} snapshot={snapshot} draft={draft} />}
      </ChatReadingPeers.Provider>
      </ChatReadingScope.Provider>
    </MessageVoice>;
  };
}

function LoadingConversation() {
  usePhoneLoading(true);
  return <>Loading conversation…</>;
}

const NO_LOCAL_CACHE_SUB = () => () => {};
const NO_LOCAL_CACHE_VERSION = () => 0;

// Only a previously verified viewer and Gateway can enter this branch. Read
// the held transcript windows first, then fall back to Lens's derived local
// chat cache (desktop SQLite or phone IndexedDB) so sessions, channels and
// DMs all stay visible throughout a Gateway restart, marked as cached.
function OfflineConversation({ ui, params, snapshot, draft, traceChat }: {
  traceChat: boolean;
  ui: NexusUi; params: SurfaceRenderProps["params"]; snapshot: NexusSnapshot; draft?: HeldDraft;
}) {
  // while the phone's own link reconnects (not refused), keep the
  // composer so Send can hold the draft; it goes out once from the live chat.
  const mobileStatus = useSyncExternalStore(subscribeMobileConnection, getMobileConnectionStatus);
  const phoneGatewayOff = hasMobileBridge() && mobileStatus === "connected" && !params.node &&
    isLocalGateway(typeof params.gatewayUrl === "string" ? params.gatewayUrl : null) &&
    isLocalGateway(snapshot.status?.gatewayUrl || snapshot.status?.offlineGatewayUrl);
  const holdSends = Boolean(draft) && hasMobileBridge() &&
    (mobileStatus === "reconnecting" || mobileStatus === "connecting" || mobileStatus === "connected");
  const frameUnderAppHeader = useSurfaceFrameUnderAppHeader();
  const needsAppHeaderInset = frameUnderAppHeader ?? true;
  const target = typeof params.target === "string" ? params.target : "";
  const mode = params.mode === "session" || params.mode === "dm" ? params.mode : "thread";
  const gateway = snapshot.status?.gatewayUrl;
  const captured = typeof params.gatewayUrl === "string" ? params.gatewayUrl.trim() : "";
  const sameGateway = Boolean(gateway && (!captured || sameNexus(captured, gateway)));
  const operator = ui.identityName();
  useSyncExternalStore(
    ui.localChatCache?.subscribe ?? NO_LOCAL_CACHE_SUB,
    ui.localChatCache?.getVersion ?? NO_LOCAL_CACHE_VERSION,
    ui.localChatCache?.getVersion ?? NO_LOCAL_CACHE_VERSION,
  );
  let rows: readonly NexusConversationRow[] = [];
  let authority: NexusSessionLaneAuthority | undefined;
  let cacheScope: LocalChatCacheScope | null = null;
  // A chat opened for one agent reads only that agent's saved messages, even
  // when another agent now has the same name.
  const dmAgentId = typeof params.agentId === "string" ? params.agentId.trim() || undefined : undefined;
  if (sameGateway && gateway && target) {
    if (mode === "thread") {
      cacheScope = { mode: "thread", target };
      const lane = ui.channelLanes.peek(gateway, target);
      if (lane && lane.entries.length > 0) rows = ui.channelRows(lane.entries);
    } else if (mode === "session") {
      let exact = briefAuthority(params);
      // Only an unbound name-only pane may resolve against the retained roster.
      if (!captured && !params.agentId && !params.sessionId) {
        const named = snapshot.members.filter(member => member.name === target);
        const member = named.length === 1 ? named[0] : undefined;
        if (member?.agentId && member.sessionId) {
          const memberNode = remoteNodeOf(member);
          exact = {
            agentId: member.agentId,
            sessionId: member.sessionId,
            ...(memberNode ? { node: memberNode } : {}),
          };
        }
      }
      if (exact) {
        authority = { ...exact, gatewayUrl: gateway };
        cacheScope = {
          mode: "session",
          target,
          agentId: exact.agentId,
          sessionId: exact.sessionId,
          ...(exact.node ? { node: exact.node } : {}),
        };
        rows = ui.sessionConversationRows(target, operator, authority);
      }
    } else if (mode === "dm") {
      const named = snapshot.members.filter(member => member.name === target);
      const agentId = dmAgentId ?? (named.length === 1 ? named[0]?.agentId : undefined);
      cacheScope = { mode: "dm", target, ...(agentId ? { agentId } : {}) };
    }
    if (phoneCacheActive() && rows.length === 0 && cacheScope && typeof ui.peekLocalChatCache === "function") {
      const cached =
        ui.peekLocalChatCache(cacheScope, gateway) ??
        (mode === "dm" && cacheScope.agentId && !dmAgentId
          ? ui.peekLocalChatCache({ mode: "dm", target }, gateway)
          : null);
      if (cached?.messages.length) {
        rows = cached.messages;
      }
    }
    if (rows.length === 0 && mode === "dm" && typeof ui.peekDmRows === "function") {
      const memDm = ui.peekDmRows(target, undefined, gateway, dmAgentId);
      if (memDm?.length) rows = memDm;
    }
  }
  const cacheScopeKey = cacheScope ? JSON.stringify([gateway ?? "", cacheScope]) : "";
  useEffect(() => {
    if (!phoneCacheActive() || !sameGateway || !gateway || !cacheScope || rows.length > 0) return;
    if (typeof ui.readLocalChatCache !== "function") return;
    void ui.readLocalChatCache(cacheScope, gateway);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheScopeKey, gateway, rows.length, sameGateway, ui]);
  const identity = rows.length ? ui.resolveConversationIdentity(mode, target, authority) : null;
  // What was on its way when the line broke stays on the screen, and says that its arrival is not known.
  const underway: NexusConversationRow[] = holdSends && mode === "session" && authority
    ? ui.queueProjection(target, authority).messages.flatMap(message => message.state === "saving" ? [{
        key: `underway:${message.id}`, author: operator, authorKind: "human", sessionId: authority!.sessionId, mine: true,
        when: message.timestamp, body: message.content, outgoingStatus: "waiting" as const,
        outgoingReason: "Checking whether it arrived",
      } as NexusConversationRow] : []) : [];
  const contract = identity && buildNexusChatContract({
    chatPlane: ui.ctx.chatPlane!, mode, target, identity, operatorName: operator,
    rows: [...filterActiveCompactionTranscriptRows(rows), ...underway],
    readOnly: true, inFlight: false,
    onSubmit: async () => { throw new Error("Gateway offline"); },
  });
  return (
    <div
      className="nx-main"
      data-testid="nexus-conversation"
      data-standalone={needsAppHeaderInset && (!contract || !identity) ? "true" : undefined}
    >
      {traceChat && contract && contract.core.transcript.rows.length > 0 && <FirstTranscriptRows />}
      {contract && identity ? (
        <ChatPanel
          contract={contract}
          surfaceId={identity.surfaceId}
          className={mode === "session" ? "nx-chat-plane nx-session-chat" : "nx-chat-plane"}
          topChromeInsetPx={needsAppHeaderInset ? undefined : 0}
          composer={holdSends && draft ? (
            <Composer key={draft.key} draftStore={draft.store} allowMentions={mode !== "session"} />
          ) : undefined}
          header={
            <div className="nx-conversation-banners" data-testid="nexus-conversation-banners">
              {phoneGatewayOff ? <span role="status">{PHONE_GATEWAY_OFF}</span> : <GatewayOfflineMark here={isLocalGateway(gateway)} onRetry={() => void ui.store.refresh()} />}
              <CachedHistoryMark reconnecting />
            </div>
          }
        />
      ) : (
        <>
          {phoneGatewayOff ? <span role="status">{PHONE_GATEWAY_OFF}</span> : <GatewayOfflineMark here={isLocalGateway(gateway)} onRetry={() => void ui.store.refresh()} />}
          <span className="nx-rail-empty">
            {sameGateway ? "No saved messages for this conversation." : phoneGatewayOff ? null : "This chat belongs to another Nexus."}
          </span>
        </>
      )}
    </div>
  );
}

const EMPTY_SESSION_LIFECYCLE_OPS: ReadonlyMap<string, AgentLifecycleOperation> =
  new Map();
const NOOP_SESSION_LIFECYCLE_SUB = () => () => {};

// Subscribe below Conversation so token updates leave its transcript projection,
// composer, and inbox effects alone.
function SessionPreview({ ui, lane, chatId, children }: {
  ui: NexusUi;
  lane: string | null;
  chatId: string;
  children: ReactNode;
}) {
  const preview = useLiveTextPreview(ui, lane);
  const value = useMemo(() => preview ? { chatId, id: preview.id, text: preview.text } : null, [chatId, preview]);
  return <AssistantTextPreview.Provider value={value}>{children}</AssistantTextPreview.Provider>;
}

function makeLiveConversation(ui: NexusUi) {
  return function NexusConversation({ params, active, close, chatBinding, updateParams, snapshot, draft, traceChat }: SurfaceRenderProps & { traceChat: boolean; snapshot: NexusSnapshot; draft: HeldDraft }) {
    const frameUnderAppHeader = useSurfaceFrameUnderAppHeader();
    const needsAppHeaderInset = frameUnderAppHeader ?? true;
    const lookedAtContext = useContext(LookedAtContext);
    const [dismissedLookedAt, setDismissedLookedAt] = useState<string | null>(null);
    const activeLookedAt =
      params.mode === "session" && lookedAtContext && dismissedLookedAt !== lookedAtContext.link
        ? lookedAtContext
        : null;
    // In-place sign-in (Maintainer, dm m_4079e6ae): the human gets blocked HERE,
    // mid-conversation — a dashboard-only affordance doesn't repair the
    // failing surface. Keyed off backend write-auth readiness, never the
    // renderer identity echo. Completing login keeps this composer context.
    const [signInOpen, setSignInOpen] = useState(false);
    // Readiness source: the shared snapshot when populated, else a local
    // status READ — never a full store refresh from here (that would
    // re-hydrate members mid-conversation and disturb the session stream).
    const [localStatus, setLocalStatus] = useState<NexusStatus | null>(null);
    const hasSnapshotStatus = snapshot.status != null;
    useEffect(() => {
      if (hasSnapshotStatus) return;
      let cancelled = false;
      void readDisplayStatus(ui.ctx.backend).then((status) => {
        if (!cancelled && status) setLocalStatus(status);
      });
      return () => {
        cancelled = true;
      };
    }, [hasSnapshotStatus, ui]);
    const status = snapshot.status ?? localStatus;
    const writeAuthenticated = status?.writeAuthenticated === true;
    useEffect(() => {
      if (writeAuthenticated) setSignInOpen(false);
    }, [writeAuthenticated]);
    const mode =
      params.mode === "session"
        ? "session"
        : params.mode === "dm"
          ? "dm"
          : "thread";
    const target = typeof params.target === "string" ? params.target : "";
    const viewAs = typeof params.me === "string" ? params.me : undefined;
    const dmCapturedGatewayUrl =
      mode === "dm" &&
      !viewAs &&
      typeof params.gatewayUrl === "string" &&
      params.gatewayUrl.trim()
        ? params.gatewayUrl
        : null;
    const dmCapturedAgentId =
      mode === "dm" &&
      !viewAs &&
      typeof params.agentId === "string" &&
      params.agentId.trim()
        ? params.agentId.trim()
        : null;
    const dmCapturedSessionId =
      mode === "dm" &&
      !viewAs &&
      typeof params.sessionId === "string" &&
      params.sessionId.trim()
        ? params.sessionId.trim()
        : null;
    const dmCapturedNode =
      mode === "dm" &&
      !viewAs &&
      typeof params.node === "string" &&
      params.node.trim()
        ? params.node.trim().toLowerCase()
        : null;
    const dmCapturedRecipient = useMemo<CapturedDmRecipient | undefined>(() => {
      if (mode !== "dm" || viewAs) return undefined;
      if (!dmCapturedGatewayUrl && !dmCapturedAgentId && !dmCapturedNode) {
        return undefined;
      }
      return {
        target,
        agentId: dmCapturedAgentId,
        sessionId: dmCapturedSessionId,
        node: dmCapturedNode,
        gatewayUrl: dmCapturedGatewayUrl,
      };
    }, [
      dmCapturedAgentId,
      dmCapturedGatewayUrl,
      dmCapturedNode,
      dmCapturedSessionId,
      mode,
      target,
      viewAs,
    ]);
    const dmTargetTrimmed = dmCapturedRecipient?.target.trim() ?? "";
    const dmMemberMatchKey = useMemo(() => {
      if (!dmCapturedRecipient) return "";
      return snapshot.members
        .filter((member) => member.name === dmTargetTrimmed)
        .map((member) =>
          `${member.agentId?.trim() ?? ""}\0${remoteNodeOf(member) ?? ""}`,
        )
        .join("|");
    }, [dmCapturedRecipient, dmTargetTrimmed, snapshot.members]);
    const snapshotForDmRef = useRef(snapshot);
    snapshotForDmRef.current = snapshot;
    const rawDmVerification = useMemo(() => {
      if (!dmCapturedRecipient) return null;
      return ui.verifyCapturedDmRecipient(dmCapturedRecipient, snapshotForDmRef.current);
    }, [
      dmCapturedRecipient,
      dmMemberMatchKey,
      snapshot.errors.members,
      snapshot.gatewayOffline,
      snapshot.rosterEpoch,
      snapshot.sourceEpoch,
      snapshot.status?.connected,
      snapshot.status?.gatewayUrl,
      ui,
      ui.store.replacingPublishedAuthority,
    ]);
    const dmVerification = useStableValue(rawDmVerification, sameDmVerification);
    const dmCapturedVerified = !dmCapturedRecipient || Boolean(dmVerification?.ok);
    const dmRecipientRefusal =
      dmVerification && !dmVerification.ok && snapshot.status !== null && !snapshot.loading
        ? dmVerification.reason
        : null;
    useEffect(() => {
      if (mode !== "dm" || !dmCapturedRecipient) return;
      let lastText = draft.store.getSnapshot().text;
      let lastRevision = draft.store.getSnapshot().textRevision;
      const syncDraftAttemptWithEditor = () => {
        const snap = draft.store.getSnapshot();
        const revisionChanged = snap.textRevision !== lastRevision;
        lastRevision = snap.textRevision;
        if (
          draft.optimisticClear &&
          snap.textRevision !== draft.optimisticClear.textRevision
        ) {
          // Any revision change while an optimistic clear owns the empty box
          // is a user edit; retire clear ownership and attempt proof while
          // keeping pendingAttemptToken solely to clear submitting on settle.
          if (draft.dmAttempt?.token === draft.optimisticClear.token) {
            draft.dmAttempt = null;
          }
          draft.optimisticClear = null;
        }
        if (snap.submitting) {
          if (revisionChanged && draft.dmAttempt && draft.dmAttempt.pending) {
            draft.dmAttempt = null;
          } else if (
            draft.dmAttempt &&
            snap.text !== "" &&
            snap.text !== draft.dmAttempt.message &&
            snap.text.trim() !== draft.dmAttempt.message
          ) {
            draft.dmAttempt = null;
          }
          lastText = snap.text;
          return;
        }
        if (snap.text !== lastText) {
          lastText = snap.text;
          if (
            draft.dmAttempt &&
            snap.text !== draft.dmAttempt.message &&
            snap.text.trim() !== draft.dmAttempt.message
          ) {
            draft.dmAttempt = null;
          }
        }
      };
      syncDraftAttemptWithEditor();
      return draft.store.subscribe(syncDraftAttemptWithEditor);
    }, [dmCapturedRecipient, draft, mode]);
    const briefGatewayKey = JSON.stringify([mode, target, params.agentId, params.sessionId, params.gatewayUrl]);
    const capturedBriefGateway = useRef<{ key: string; gatewayUrl?: string }>({ key: briefGatewayKey });
    if (capturedBriefGateway.current.key !== briefGatewayKey) {
      capturedBriefGateway.current = { key: briefGatewayKey };
    }
    if (!capturedBriefGateway.current.gatewayUrl) {
      capturedBriefGateway.current.gatewayUrl = typeof params.gatewayUrl === "string" && params.gatewayUrl
        ? params.gatewayUrl : status?.gatewayUrl ?? undefined;
    }
    // A session or thread pane whose params carry a Gateway is bound to that
    // CAPTURED source: every request carries it, and the pane is usable only
    // while the store is connected to exactly that Gateway. Without the param
    // the pane follows the connected Gateway as before (only a project open
    // gives a thread pane a Gateway).
    const linkedGatewayUrl =
      (mode === "session" || mode === "thread") &&
      typeof params.gatewayUrl === "string" &&
      params.gatewayUrl.trim()
        ? params.gatewayUrl
        : null;
    const explicitSessionAuthority = useMemo<
      NexusSessionLaneAuthority | undefined
    >(() => {
      if (mode !== "session") return undefined;
      const agentId =
        typeof params.agentId === "string" ? params.agentId.trim() : "";
      const sessionId =
        typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      const node =
        typeof params.node === "string" && params.node.trim()
          ? params.node.trim().toLowerCase()
          : undefined;
      return agentId && sessionId
        ? {
            agentId,
            sessionId,
            ...(linkedGatewayUrl ? { gatewayUrl: linkedGatewayUrl } : {}),
            ...(node ? { node } : {}),
          }
        : undefined;
    }, [linkedGatewayUrl, mode, params.agentId, params.node, params.sessionId]);
    // Blocked: linked on a Gateway that is not the connected one, or linked
    // without an exact agent session. Nothing loads, no lane, no composer,
    // no controls, and nothing from the connected Gateway is shown.
    const linkedBridgeOfflineReady =
      mode === "session" &&
      Boolean(snapshot.gatewayOffline) &&
      !viewAs &&
      Boolean(explicitSessionAuthority) &&
      !explicitSessionAuthority?.node &&
      sameNexus(status?.gatewayUrl, linkedGatewayUrl) &&
      !ui.store.replacingPublishedAuthority &&
      typeof ui.canUseBridgeSend === "function" &&
      ui.canUseBridgeSend(explicitSessionAuthority!.agentId, explicitSessionAuthority!.sessionId, explicitSessionAuthority);
    const linkedSourceBlocked =
      linkedGatewayUrl !== null &&
      ((mode === "session" && !explicitSessionAuthority) ||
        (status?.connected !== true && !linkedBridgeOfflineReady) ||
        !sameNexus(status?.gatewayUrl, linkedGatewayUrl));
    // A restored exact pane can paint the backend's viewer-checked local
    // window before its remote roster/status resolves. This grants no live
    // read, send, queue or model authority.
    const waitingForRoster = mode === "session" && Boolean(linkedGatewayUrl && explicitSessionAuthority) &&
      !snapshot.status && (!status || (status.connected && sameNexus(status.gatewayUrl, linkedGatewayUrl)));
    // Linked session bootstrap, live observer retention, and lane claim
    // must wait for the shared store's published connected status for that
    // Gateway (never race ahead on Conversation's private localStatus while
    // snapshot.status is null). Non-linked sessions keep working with local/stub
    // store state and still re-run when snapshot.status connects.
    const sessionStoreReady =
      mode !== "session" ||
      linkedGatewayUrl === null ||
      (snapshot.status?.connected === true &&
        sameNexus(snapshot.status.gatewayUrl, linkedGatewayUrl));
    useEffect(() => {
      if (!waitingForRoster || !explicitSessionAuthority) return;
      if (phoneCacheActive()) {
        void ui.restoreKeptSession(target, explicitSessionAuthority);
      }
      void (ui.store.refreshForMount?.() ?? ui.store.refresh());
    }, [explicitSessionAuthority, snapshot.sourceEpoch, target, ui, waitingForRoster]);
    // When an open session pane's bound sessionId is stopped,
    // offline, or replaced on the same Gateway + (agentId, node/locality), rebind
    // automatically to the unambiguous live successor so the composer, runtime
    // watch, and lifecycle banner follow the active session instead of targeting
    // a dead legacy runtime. Never cross Gateways, agentIds, or localities.
    const canRebindStaleSession = Boolean(
      mode === "session" &&
        explicitSessionAuthority &&
        !linkedSourceBlocked &&
        status?.connected === true &&
        !snapshot.gatewayOffline &&
        !ui.store.replacingPublishedAuthority &&
        rosterFromCapturedSource(
          snapshot,
          linkedGatewayUrl ?? status.gatewayUrl ?? "",
        ),
    );
    const hasExactChatBinding =
      classifySideChatBinding(chatBinding).kind === "exact";
    const reboundSuccessorMember = useMemo<NexusMember | null>(() => {
      if (
        !canRebindStaleSession ||
        !explicitSessionAuthority ||
        typeof ui.liveSuccessorMemberForAgent !== "function"
      ) {
        return null;
      }
      return ui.liveSuccessorMemberForAgent(target, explicitSessionAuthority);
    }, [
      canRebindStaleSession,
      explicitSessionAuthority,
      snapshot.members,
      snapshot.runtimes,
      target,
      ui,
    ]);
    const reboundSuccessorSessionId =
      reboundSuccessorMember?.sessionId?.trim() ?? "";
    const reboundSuccessorName = reboundSuccessorMember?.name?.trim() ?? "";
    useEffect(() => {
      // Only mutate tab params.sessionId when no exact chatBinding pins the
      // prior sessionId (exactAgentParamsAgree would flag a binding mismatch).
      if (
        hasExactChatBinding ||
        typeof updateParams !== "function" ||
        !reboundSuccessorSessionId ||
        !explicitSessionAuthority ||
        reboundSuccessorSessionId === explicitSessionAuthority.sessionId
      ) {
        return;
      }
      const nextTarget =
        reboundSuccessorName && reboundSuccessorName !== target
          ? reboundSuccessorName
          : undefined;
      updateParams(
        {
          sessionId: reboundSuccessorSessionId,
          ...(nextTarget ? { target: nextTarget } : {}),
        },
        nextTarget ? { title: conversationTitle("session", nextTarget) } : undefined,
      );
    }, [
      explicitSessionAuthority,
      hasExactChatBinding,
      reboundSuccessorName,
      reboundSuccessorSessionId,
      target,
      updateParams,
    ]);
    const rawSessionAuthority = useMemo<
      NexusSessionLaneAuthority | undefined
    >(() => {
      if (mode !== "session" || linkedSourceBlocked) return undefined;
      if (explicitSessionAuthority) {
        if (reboundSuccessorMember?.agentId && reboundSuccessorSessionId) {
          const successorNode =
            remoteNodeOf(reboundSuccessorMember) ??
            explicitSessionAuthority.node ??
            undefined;
          return {
            agentId: reboundSuccessorMember.agentId.trim(),
            sessionId: reboundSuccessorSessionId,
            ...(explicitSessionAuthority.gatewayUrl
              ? { gatewayUrl: explicitSessionAuthority.gatewayUrl }
              : {}),
            ...(successorNode ? { node: successorNode } : {}),
          };
        }
        return explicitSessionAuthority;
      }
      // Never resolve a linked pane by name on the connected roster.
      if (linkedGatewayUrl) return undefined;
      const member = ui.memberForAgent(target);
      const agentId = member?.agentId?.trim() ?? "";
      const sessionId = member?.sessionId?.trim() ?? "";
      const node = member?.node?.trim().toLowerCase() || undefined;
      return agentId && sessionId ? { agentId, sessionId, ...(node ? { node } : {}) } : undefined;
    }, [
      explicitSessionAuthority,
      linkedGatewayUrl,
      linkedSourceBlocked,
      mode,
      reboundSuccessorMember,
      reboundSuccessorSessionId,
      snapshot.members,
      target,
      ui,
    ]);
    const sessionAuthority = useStableValue(
      rawSessionAuthority,
      sameSessionAuthority,
    );
    useSyncExternalStore(
      ui.onUnretainedSessionChange ?? NO_DELETED_SUB,
      ui.unretainedSessionVersionSnapshot ?? NO_DELETED_VERSION,
      ui.unretainedSessionVersionSnapshot ?? NO_DELETED_VERSION,
    );
    const sessionUnretained =
      mode === "session" &&
      !linkedSourceBlocked &&
      Boolean(sessionAuthority) &&
      Boolean(ui.isSessionUnretained?.(target, sessionAuthority));
    const rawConversationIdentity = useMemo(
      () => ui.resolveConversationIdentity(mode, target, sessionAuthority),
      [
        mode,
        sessionAuthority,
        snapshot.status?.gatewayUrl,
        target,
        ui,
      ],
    );
    const awaitingGenerationProof = Boolean(ui.isAwaitingGenerationProof?.());
    const keptClearVersion = ui.keptSessionsClearVersion?.() ?? 0;
    const swrViewerKey = ui.store.cacheAuthority ?? null;
    const swrIdentityGateway =
      (mode === "session" ? sessionAuthority?.gatewayUrl : null) ??
      linkedGatewayUrl ??
      dmCapturedGatewayUrl ??
      status?.gatewayUrl ??
      "";
    const retainedConversationIdentityRef = useRef<{
      ui: NexusUi;
      mode: string;
      target: string;
      viewAs: string | undefined;
      viewerKey: string | null;
      gateway: string;
      clearVersion: number;
      identity: NexusConversationIdentity;
    } | null>(null);
    const effectiveRawConversationIdentity = useMemo(() => {
      const prev = retainedConversationIdentityRef.current;
      const canRetain =
        !linkedSourceBlocked &&
        !sessionUnretained &&
        !awaitingGenerationProof &&
        prev !== null &&
        prev.ui === ui &&
        prev.mode === mode &&
        prev.target === target &&
        prev.viewAs === viewAs &&
        prev.clearVersion === keptClearVersion &&
        (!prev.gateway || !swrIdentityGateway || prev.gateway === swrIdentityGateway) &&
        (prev.viewerKey === null || swrViewerKey === null || prev.viewerKey === swrViewerKey);
      if (rawConversationIdentity) {
        if (!linkedSourceBlocked && !sessionUnretained && !awaitingGenerationProof) {
          retainedConversationIdentityRef.current = {
            ui,
            mode,
            target,
            viewAs,
            viewerKey: swrViewerKey,
            gateway: swrIdentityGateway || (canRetain ? prev.gateway : ""),
            clearVersion: keptClearVersion,
            identity: rawConversationIdentity,
          };
        } else {
          retainedConversationIdentityRef.current = null;
        }
        return rawConversationIdentity;
      }
      if (canRetain) {
        return prev.identity;
      }
      retainedConversationIdentityRef.current = null;
      return null;
    }, [
      awaitingGenerationProof,
      keptClearVersion,
      linkedSourceBlocked,
      mode,
      rawConversationIdentity,
      sessionUnretained,
      swrIdentityGateway,
      swrViewerKey,
      target,
      ui,
      viewAs,
    ]);
    const conversationIdentity = useStableValue(
      effectiveRawConversationIdentity,
      sameConversationIdentity,
    );
    const laneMember =
      mode === "session"
        ? ui.memberForAgent(target, sessionAuthority)
        : mode === "dm" && !viewAs
          ? resolveRemoteDmMember(ui, snapshot, target, dmCapturedRecipient)
          : null;
    const isRemoteSession =
      mode === "session" &&
      Boolean(sessionAuthority?.node || isRemoteMember(laneMember));
    const remoteSessionNode =
      mode === "session"
        ? (remoteNodeOf(laneMember) ?? sessionAuthority?.node ?? null)
        : null;
    const peerLookupScopeKey = peerLinksLookupScopeKey(
      snapshot.sourceEpoch,
      snapshot.status?.sourceGeneration,
      ui.store.cacheAuthority,
    );
    const remoteSessionLink = usePeerLinkLookup(
      ui.ctx.backend,
      status?.connected ? status.gatewayUrl ?? null : null,
      remoteSessionNode,
      peerLookupScopeKey,
    );
    const allowRemoteSessionRuntime =
      !isRemoteSession || isOwnerPeerLink(remoteSessionLink);
    // A remote DM's peer link: an approved link on a Gateway with the DM queue
    // takes the send while the peer is away and delivers it on reconnect.
    const peerLinksGateway = status?.connected ? status.gatewayUrl ?? null : null;
    const dmRemoteNode =
      mode === "dm" && !viewAs && laneMember && isRemoteMember(laneMember)
        ? remoteNodeOf(laneMember) ?? null
        : null;
    const dmPeerLink = usePeerLinkLookup(
      ui.ctx.backend,
      peerLinksGateway,
      dmRemoteNode,
      peerLookupScopeKey,
    );
    const displayTarget = laneMember?.name ?? target;
    const capturedRuntimeGateway = linkedGatewayUrl ?? status?.gatewayUrl ?? "";
    const expectedRuntimeGateway = normalizeGatewayUrl(capturedRuntimeGateway);
    const runtimeAuthorityValid = Boolean(
      expectedRuntimeGateway &&
        allowRemoteSessionRuntime &&
        !linkedSourceBlocked &&
        !snapshot.gatewayOffline &&
        !ui.store.replacingPublishedAuthority &&
        snapshot.rosterEpoch === snapshot.sourceEpoch &&
        rosterFromCapturedSource(snapshot, capturedRuntimeGateway),
    );
    const runtimeSnapshot = useRuntimeSnapshot(
      ui.ctx,
      mode === "session" &&
        allowRemoteSessionRuntime &&
        !sessionUnretained &&
        sessionAuthority &&
        status?.connected &&
        status.gatewayUrl
        ? {
            gatewayUrl: expectedRuntimeGateway,
            agentId: sessionAuthority.agentId,
            runtimeId: sessionAuthority.sessionId,
          }
        : undefined,
      snapshot.sourceEpoch,
    );
    const effectiveRuntimeSnapshot =
      isRemoteSession &&
      !(runtimeSnapshot?.phase === "ready" && runtimeSnapshot.runtime)
        ? undefined
        : runtimeSnapshot;
    const sessionLifecycleOps = useSyncExternalStore(
      ui.subscribeAgentLifecycle ?? NOOP_SESSION_LIFECYCLE_SUB,
      ui.getAgentLifecycleSnapshot ?? (() => EMPTY_SESSION_LIFECYCLE_OPS),
      () => EMPTY_SESSION_LIFECYCLE_OPS,
    );
    const sessionLifecycleOp =
      mode === "session" &&
      !linkedSourceBlocked &&
      !sessionUnretained &&
      sessionAuthority &&
      expectedRuntimeGateway
        ? (sessionLifecycleOps.get(
            agentLifecycleTargetKey(
              expectedRuntimeGateway,
              sessionAuthority.agentId,
              sessionAuthority.sessionId,
              sessionAuthority.node,
            ),
          ) ?? null)
        : null;
    const exactSessionLifecycleRuntime =
      mode === "session" && !linkedSourceBlocked && sessionAuthority
        ? (runtimeSnapshot?.phase === "ready" &&
          runtimeSnapshot.runtime &&
          runtimeSnapshot.runtime.agentId === sessionAuthority.agentId &&
          runtimeSnapshot.runtime.runtimeId === sessionAuthority.sessionId
            ? runtimeSnapshot.runtime
            : exactRuntimeForAgentLifecycle(laneMember, snapshot.runtimes))
        : null;
    const sessionLifecycleAvail = useMemo(() => {
      if (mode !== "session" || !sessionAuthority) return null;
      const lifecycleMember = laneMember ?? {
        agentId: sessionAuthority.agentId,
        sessionId: sessionAuthority.sessionId,
        kind: "agent",
        agent: "agent",
        presence: exactSessionLifecycleRuntime?.presence ?? "offline",
      };
      return resolveAgentLifecycleAvailability({
        status,
        offline: Boolean(snapshot.gatewayOffline || linkedSourceBlocked || sessionUnretained),
        member: lifecycleMember,
        runtime: exactSessionLifecycleRuntime,
        operation: sessionLifecycleOp,
        remoteAllowed: allowRemoteSessionRuntime,
      });
    }, [
      allowRemoteSessionRuntime,
      exactSessionLifecycleRuntime,
      laneMember,
      linkedSourceBlocked,
      mode,
      sessionAuthority,
      sessionLifecycleOp,
      sessionUnretained,
      snapshot.gatewayOffline,
      status,
    ]);
    const sessionLifecycleSettled =
      expectedRuntimeGateway && sessionAuthority?.agentId && sessionAuthority?.sessionId
        ? (ui.agentLifecycle?.getSettledResult(
            expectedRuntimeGateway,
            sessionAuthority.agentId,
            sessionAuthority.sessionId,
            sessionAuthority.node,
          ) ?? null)
        : null;
    const sessionLifecycleDisplay = formatAgentLifecycleStatus(
      sessionLifecycleOp,
      sessionLifecycleSettled,
      displayTarget,
    );
    const lifecycleWatchWitnessRef = useRef<string | null>(null);
    if (lifecycleWatchWitnessRef.current === null) {
      lifecycleWatchWitnessRef.current = `conv-watch-${++nextLifecycleWatchWitnessSeq}`;
    }
    const lifecycleWatchWitnessId = lifecycleWatchWitnessRef.current;
    useEffect(() => {
      if (
        mode !== "session" ||
        !expectedRuntimeGateway ||
        snapshot.gatewayOffline ||
        status?.connected !== true ||
        runtimeSnapshot?.phase !== "ready" ||
        !runtimeSnapshot.runtime
      ) {
        ui.agentLifecycle?.retireRuntimeWatchWitness(lifecycleWatchWitnessId);
        return;
      }
      ui.agentLifecycle?.reconcileCanonicalRuntimes(
        expectedRuntimeGateway,
        [runtimeSnapshot.runtime],
        { source: "watch", watchWitnessId: lifecycleWatchWitnessId, observedAt: runtimeFrameArrival(runtimeSnapshot.runtime) },
      );
    }, [
      expectedRuntimeGateway,
      lifecycleWatchWitnessId,
      mode,
      runtimeSnapshot?.phase,
      runtimeSnapshot?.runtime,
      sessionLifecycleOp?.phase,
      snapshot.gatewayOffline,
      status?.connected,
      ui,
    ]);
    useEffect(() => {
      return () => {
        ui.agentLifecycle?.retireRuntimeWatchWitness(lifecycleWatchWitnessId);
      };
    }, [lifecycleWatchWitnessId, ui]);
    const telemetryFleetRuntime = useMemo(() => {
      if (
        mode !== "session" ||
        !runtimeAuthorityValid ||
        !sessionAuthority ||
        !expectedRuntimeGateway ||
        sessionUnretained
      ) {
        return null;
      }
      const matched = findExactRuntimeForMember(snapshot.runtimes, {
        agentId: sessionAuthority.agentId,
        sessionId: sessionAuthority.sessionId,
        name: target,
        remote: Boolean(sessionAuthority.node),
        node: sessionAuthority.node ?? null,
      });
      if (
        !matched ||
        matched.agentId !== sessionAuthority.agentId ||
        matched.runtimeId !== sessionAuthority.sessionId
      ) {
        return null;
      }
      return matched;
    }, [
      expectedRuntimeGateway,
      mode,
      runtimeAuthorityValid,
      sessionAuthority,
      sessionUnretained,
      snapshot.runtimes,
      target,
    ]);
    const telemetrySnapshot = useMemo<RuntimeSnapshotState | undefined>(() => {
      if (runtimeSnapshot?.phase === "ready" && runtimeSnapshot.runtime) {
        return runtimeSnapshot;
      }
      if (
        telemetryFleetRuntime &&
        sessionAuthority &&
        expectedRuntimeGateway &&
        !lastSeenUnwell(runtimeSnapshot) &&
        (runtimeSnapshot === undefined ||
          runtimeSnapshot.phase === "awaitingSnapshot" ||
          (isRemoteSession && runtimeSnapshot.phase === "unavailable"))
      ) {
        const binding = {
          gatewayUrl: expectedRuntimeGateway,
          agentId: sessionAuthority.agentId,
          runtimeId: sessionAuthority.sessionId,
        };
        const normalizedFleetModelReport = normalizeFleetModelReport(telemetryFleetRuntime.modelReport);
        const row: RuntimeSnapshotRow = {
          ...(telemetryFleetRuntime as unknown as RuntimeSnapshotRow),
          modelReport: normalizedFleetModelReport,
        };
        return {
          phase: "ready",
          generation: 0,
          sequence: 0,
          subscriptionId: "fleet",
          runtime: row,
          runtimes: [row],
          report: createRuntimeReportState(binding),
          closed: false,
        };
      }
      return runtimeSnapshot;
    }, [
      expectedRuntimeGateway,
      isRemoteSession,
      runtimeSnapshot,
      sessionAuthority,
      telemetryFleetRuntime,
    ]);
    const telemetry = useMemo(() => mode === "session"
      ? buildComposerTelemetry(telemetrySnapshot, status?.connected === true,
          runtimeAuthorityValid && !isRemoteSession && !sessionUnretained &&
          telemetrySnapshot?.report.binding.gatewayUrl === expectedRuntimeGateway &&
          telemetrySnapshot?.runtime?.agentId === sessionAuthority?.agentId &&
          telemetrySnapshot?.runtime?.runtimeId === sessionAuthority?.sessionId ? snapshot.runtimes : undefined)
      : undefined, [mode, telemetrySnapshot, status?.connected, runtimeAuthorityValid, isRemoteSession,
        sessionUnretained, expectedRuntimeGateway, sessionAuthority, snapshot.runtimes]);
    const accountRuntime = runtimeAuthorityValid && !sessionUnretained && status?.connected === true
      && telemetrySnapshot?.phase === "ready" && !telemetrySnapshot.report.invalid
      && telemetrySnapshot.runtime?.active && telemetrySnapshot.runtime.stoppedAt == null
      && isLivePresence(telemetrySnapshot.runtime.presence)
      && telemetrySnapshot.report.binding.gatewayUrl === expectedRuntimeGateway
      && telemetrySnapshot.runtime?.agentId === sessionAuthority?.agentId
      && telemetrySnapshot.runtime?.runtimeId === sessionAuthority?.sessionId
      ? telemetrySnapshot.runtime : undefined;
    const accountLogin = reportedLogin(
      { remote: isRemoteSession, node: sessionAuthority?.node }, accountRuntime, telemetryFleetRuntime);
    const subscribeAccountLabel = useMemo(() =>
      accountRuntime?.agentId ? composerAccountSource(ui.ctx.backend, {
        agentId: accountRuntime.agentId, harness: accountRuntime.harness,
        accountLoginHandle: accountLogin, remote: isRemoteSession,
      }) : undefined,
      // A new session, Gateway or roster is a new source, even with the same names in it.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [ui, accountRuntime?.agentId, accountRuntime?.harness, accountLogin, accountRuntime?.runtimeId, isRemoteSession, expectedRuntimeGateway, snapshot.sourceEpoch],
    );
    const composerTelemetry = useMemo(() => telemetry && subscribeAccountLabel
      ? { ...telemetry, subscribeAccountLabel } : telemetry, [telemetry, subscribeAccountLabel]);
    const laneTerminalDoor = useLaneTerminalDoor();
    const composerWorkingDirectory = useMemo(() => {
      if (mode !== "session") return undefined;
      const base = buildComposerWorkingDirectory(runtimeSnapshot, status?.connected === true);
      if (!base) return undefined;
      const member = sessionAuthority ? ui.memberForAgent(target, sessionAuthority) : ui.memberForAgent(target);
      const project = member?.project?.trim() || null;
      return project ? { ...base, project } : base;
    }, [mode, runtimeSnapshot, sessionAuthority, status?.connected, target, ui]);
    // Nexus has no safe per-session project field yet, so the pane's
    // picker is unavailable with its reason and never writes.
    const laneProject = laneMember?.project?.trim() || null;
    const composerProjectScope = useMemo(
      () =>
        mode === "session"
          ? nexusSessionProjectScope({ remote: isRemoteSession, agentLaunchProject: laneProject })
          : undefined,
      [isRemoteSession, laneProject, mode],
    );
    const composerRuntimeMode = useMemo(
      () =>
        mode === "session" &&
        !linkedSourceBlocked &&
        sessionAuthority &&
        expectedRuntimeGateway
          ? resolveSessionRuntimeMode({
              connected: status?.connected === true,
              binding: {
                gatewayUrl: expectedRuntimeGateway,
                agentId: sessionAuthority.agentId,
                sessionId: sessionAuthority.sessionId,
                ...(remoteSessionNode ? { node: remoteSessionNode } : {}),
              },
              runtimeSnapshot: effectiveRuntimeSnapshot,
              authorityValid: runtimeAuthorityValid,
              fleetRuntimes: snapshot.runtimes,
              fleetProvenanceValid: runtimeAuthorityValid,
            })
          : undefined,
      [
        effectiveRuntimeSnapshot,
        expectedRuntimeGateway,
        linkedSourceBlocked,
        mode,
        remoteSessionNode,
        runtimeAuthorityValid,
        sessionAuthority,
        snapshot.runtimes,
        status?.connected,
      ],
    );
    useEffect(() => {
      if (
        mode === "session" &&
        !explicitSessionAuthority &&
        snapshot.status === null
      ) {
        void (ui.store.refreshForMount?.() ?? ui.store.refresh());
      }
    }, [explicitSessionAuthority, mode, snapshot.status, ui.store]);
    const sessionLaneKey =
      mode === "session" ? ui.sessionLaneKey(target, sessionAuthority) : target;
    const bannerLaneKey =
      mode === "session"
        ? sessionLaneKey
        : `${mode}\0${capturedRuntimeGateway}\0${target}\0${viewAs ?? ""}`;
    const approvalAgentId = sessionAuthority?.agentId;
    const approvalSessionId = sessionAuthority?.sessionId;
    // Owner-only pin: treat remote sessions as owned by the operator unless
    // a link explicitly reports mode === "talk" (fail-closed); never poll
    // Talk-only /api/v1/sessions/:id/hitl-status (404 on e3ccd9ca).
    const viewerOwnsSession =
      !remoteSessionNode || remoteSessionLink?.mode !== "talk";
    const approvalLane = useMemo(() => {
      if (
        viewAs ||
        !viewerOwnsSession ||
        !status?.gatewayUrl ||
        !approvalAgentId ||
        !approvalSessionId
      ) {
        return null;
      }
      const candidate = {
        gatewayUrl: status.gatewayUrl,
        agentId: approvalAgentId,
        sessionId: approvalSessionId,
        ...(sessionAuthority?.node ? { node: sessionAuthority.node } : {}),
      };
      if (status.connected === true) return candidate;
      if (
        snapshot.gatewayOffline &&
        !candidate.node &&
        typeof ui.canUseBridgeSend === "function" &&
        ui.canUseBridgeSend(candidate.agentId, candidate.sessionId, candidate)
      ) {
        return candidate;
      }
      return null;
    }, [approvalAgentId, approvalSessionId, sessionAuthority?.node, snapshot.gatewayOffline, status?.connected, status?.gatewayUrl, ui, viewAs, viewerOwnsSession]);
    const localBridgeSendForLane = useCallback(
      (lane: NexusSessionLaneAuthority | null | undefined): boolean => {
        if (!lane || lane.node || viewAs) return false;
        if (typeof ui.canUseBridgeSend !== "function") return false;
        if (!ui.canUseBridgeSend(lane.agentId, lane.sessionId, lane)) return false;
        if (typeof ui.laneSourceCurrent === "function" && !ui.laneSourceCurrent(lane)) return false;
        return !ui.store.replacingPublishedAuthority && Boolean(ui.memberForAgent(target, lane));
      },
      [target, ui, viewAs],
    );
    // ONE readiness guard for every outbound lane (submit, steer, Stop, and late answer):
    // send-ready is connected===true AND writeAuthenticated===true, OR the exact local
    // session lane is ready over the local bridge (never remote or stale lanes).
    const requireSendReady = useCallback(() => {
      const connected = status?.connected === true;
      if (connected && writeAuthenticated) return;
      if (
        mode === "session" &&
        !viewAs &&
        !linkedSourceBlocked &&
        !sessionUnretained &&
        (connected || snapshot.gatewayOffline) &&
        localBridgeSendForLane(sessionAuthority)
      ) {
        return;
      }
      if (connected) setSignInOpen(true);
      throw new Error(
        connected
          ? "Sign in to send — complete the Nexus sign-in for this gateway."
          : "Cannot send — the Nexus gateway is not connected.",
      );
    }, [linkedSourceBlocked, localBridgeSendForLane, mode, sessionAuthority, sessionUnretained, snapshot.gatewayOffline, status, viewAs, writeAuthenticated]);
    const approvalBridgeSendReady =
      !linkedSourceBlocked && !sessionUnretained && localBridgeSendForLane(approvalLane);
    const canSendLateAnswer = Boolean(
      approvalLane &&
        conversationIdentity &&
        !ui.store.replacingPublishedAuthority &&
        ui.memberForAgent(target, approvalLane) &&
        (approvalBridgeSendReady || (writeAuthenticated && !snapshot.gatewayOffline)),
    );
    const lateAnswerSend = useRef<((text: string, offer: LateAnswerOffer) => Promise<void>) | null>(null);
    const sendLateAnswer = useCallback(async (text: string, offer: LateAnswerOffer) => {
      const send = lateAnswerSend.current;
      if (!send) throw new Error("This conversation cannot send.");
      await send(text, offer);
    }, []);
    const controlRequests = usePermissionControls(
      ui.hookRequests,
      approvalLane,
      displayTarget,
      writeAuthenticated,
      canSendLateAnswer ? sendLateAnswer : undefined,
      approvalSessionId,
      viewerOwnsSession,
      remoteSessionLink?.ownerName ?? null,
    );
    const requestsUnreadable = useSyncExternalStore(ui.hookRequests.subscribe,
      () => Boolean(approvalLane && laneMember && (isLivePresence(laneMember.presence) || isWaitingPresence(laneMember.presence)) &&
        ui.hookRequests.unreadable(approvalLane)));
    // A channel, or the operator's own direct chat, is read bound to the
    // visit's Gateway so its rows can be answered item by item.
    const historyBindable = mode === "thread" || (mode === "dm" && !viewAs);
    const subscribeLaneStream = useCallback(
      (listener: () => void) =>
        sessionLaneKey && typeof ui.sessionStream.subscribeLane === "function"
          ? ui.sessionStream.subscribeLane(sessionLaneKey, listener)
          : ui.sessionStream.subscribe(listener),
      [sessionLaneKey, ui.sessionStream],
    );
    const readLaneStream = useCallback(
      () => ui.sessionStream.getSnapshot(sessionLaneKey),
      [sessionLaneKey, ui.sessionStream],
    );
    const liveStreamSnapshot = useSyncExternalStore(
      subscribeLaneStream,
      readLaneStream,
      readLaneStream,
    );
    const workerEnabled =
      typeof ui.isStreamWorkerEnabled === "function" && ui.isStreamWorkerEnabled();
    const subscribeWorkerChat = useCallback(
      (listener: () => void) => {
        if (!workerEnabled || !sessionLaneKey) return () => {};
        const unsubState = ui.subscribeWorkerChatState(sessionLaneKey, listener);
        const unsubReset = ui.subscribeWorkerRailReset(listener);
        return () => {
          unsubState();
          unsubReset();
        };
      },
      [workerEnabled, sessionLaneKey, ui],
    );
    const readWorkerChat = useCallback(
      () =>
        workerEnabled && sessionLaneKey
          ? ui.getWorkerChatState(sessionLaneKey)
          : undefined,
      [workerEnabled, sessionLaneKey, ui],
    );
    const workerChatState = useSyncExternalStore(
      subscribeWorkerChat,
      readWorkerChat,
      () => undefined,
    );
    // Defer transcript row recomputation & rendering so React yields every ~5 ms
    // to urgent keystrokes instead of committing synchronously from useSyncExternalStore.
    const deferredStreamSnapshot = useDeferredValue(liveStreamSnapshot);
    const streamSnapshot = liveStreamSnapshot;
    const projectionEpochRef = useRef<{
      key: string;
      staleDeferred: typeof liveStreamSnapshot | null;
    }>({
      key: "",
      staleDeferred: null,
    });
    const projectionEpochKey = `${keptClearVersion}|${swrViewerKey ?? ""}|${swrIdentityGateway ?? ""}|${sessionLaneKey ?? ""}`;
    const projectionEpochChanged = projectionEpochRef.current.key !== projectionEpochKey;
    if (projectionEpochChanged) {
      projectionEpochRef.current = {
        key: projectionEpochKey,
        staleDeferred:
          deferredStreamSnapshot !== liveStreamSnapshot ? deferredStreamSnapshot : null,
      };
    } else if (
      projectionEpochRef.current.staleDeferred !== null &&
      deferredStreamSnapshot !== projectionEpochRef.current.staleDeferred
    ) {
      projectionEpochRef.current.staleDeferred = null;
    }
    // Never serve stale deferred rows across a clearKeptSessions, viewer, source, or lane change.
    const effectiveStreamSnapshot =
      projectionEpochChanged ||
      (projectionEpochRef.current.staleDeferred !== null &&
        deferredStreamSnapshot === projectionEpochRef.current.staleDeferred)
        ? liveStreamSnapshot
        : deferredStreamSnapshot;
    const bridgeAgentId = sessionAuthority?.agentId ?? laneMember?.agentId ?? null;
    const bridgeSessionId = sessionAuthority?.sessionId ?? laneMember?.sessionId ?? null;
    const subscribeBridgeLive = useCallback(
      (listener: () => void) =>
        typeof ui.subscribeBridgeLiveSession === "function"
          ? ui.subscribeBridgeLiveSession(bridgeAgentId, bridgeSessionId, listener)
          : typeof ui.subscribeBridgeLive === "function"
            ? ui.subscribeBridgeLive(listener)
            : () => {},
      [ui, bridgeAgentId, bridgeSessionId],
    );
    const readBridgeLiveRevision = useCallback(
      () =>
        typeof ui.bridgeLiveSessionRevision === "function"
          ? ui.bridgeLiveSessionRevision(bridgeAgentId, bridgeSessionId)
          : typeof ui.bridgeLiveRevision === "function"
            ? ui.bridgeLiveRevision()
            : 0,
      [ui, bridgeAgentId, bridgeSessionId],
    );
    const bridgeLiveRev = useSyncExternalStore(
      subscribeBridgeLive,
      readBridgeLiveRevision,
      readBridgeLiveRevision,
    );
    const bridgeHistoryState =
      mode === "session" && typeof ui.bridgeSessionHistoryState === "function"
        ? ui.bridgeSessionHistoryState(bridgeAgentId, bridgeSessionId)
        : null;
    const subscribeRecording = useCallback(
      (listener: () => void) =>
        ui.subscribeSessionRecording(sessionLaneKey, listener),
      [sessionLaneKey, ui],
    );
    const readRecordingWarning = useCallback(
      () => ui.sessionRecordingWarning(sessionLaneKey),
      [sessionLaneKey, ui],
    );
    const recordingWarning = useSyncExternalStore(
      subscribeRecording,
      readRecordingWarning,
      readRecordingWarning,
    );
    const readHistoryFromRecording = useCallback(
      () =>
        mode === "session" &&
        typeof ui.sessionHistoryFromRecording === "function" &&
        ui.sessionHistoryFromRecording(sessionLaneKey),
      [mode, sessionLaneKey, ui],
    );
    const historyFromRecording = useSyncExternalStore(
      subscribeRecording,
      readHistoryFromRecording,
      readHistoryFromRecording,
    );
    const subscribeSessionHydration = useCallback(
      (listener: () => void) =>
        mode === "session" &&
        sessionLaneKey &&
        typeof ui.subscribeSessionHydration === "function"
          ? ui.subscribeSessionHydration(sessionLaneKey, listener)
          : () => undefined,
      [mode, sessionLaneKey, ui],
    );
    // Lifetime hydration can be true before a returning pane reads its latest
    // page. Only a commit on this exact lane releases the cached opening.
    const [visitHydrated, setVisitHydrated] = useState(false);
    useLayoutEffect(() => {
      setVisitHydrated(false);
      return subscribeSessionHydration(() => setVisitHydrated(true));
    }, [active, subscribeSessionHydration]);
    const localRestore = mode === "session" && explicitSessionAuthority && !explicitSessionAuthority.node &&
      linkedGatewayUrl && isLocalGateway(linkedGatewayUrl);
    const readSessionHydrated = useCallback(
      () =>
        mode !== "session" ||
        !sessionLaneKey ||
        typeof ui.hasSessionHydrated !== "function"
          ? true
          : ui.hasSessionHydrated(sessionLaneKey, !!localRestore),
      [localRestore, mode, sessionLaneKey, ui],
    );
    const sessionHydrated = useSyncExternalStore(
      subscribeSessionHydration,
      readSessionHydrated,
      readSessionHydrated,
    );
    // DM rows, and channel rows read with no Gateway to keep them under. A
    // channel on a known Gateway shows its lane instead (below).
    // Scoped to the conversation/Gateway that produced them so switching chats
    // never bleeds the previous conversation's rows for even one render frame.
    type ScopedFetchedRows = {
      ui: NexusUi;
      mode: string;
      target: string;
      viewAs: string | undefined;
      gateway: string;
      clearVersion: number;
      rows: readonly NexusConversationRow[] | null;
    };
    const [fetchedState, setFetchedState] = useState<ScopedFetchedRows | null>(null);
    const currentFetchedScope = useMemo(
      () => ({
        ui,
        mode,
        target,
        viewAs,
        gateway: capturedRuntimeGateway,
        clearVersion: keptClearVersion,
      }),
      [capturedRuntimeGateway, keptClearVersion, mode, target, ui, viewAs],
    );
    const fetchedStateMatches =
      fetchedState !== null &&
      fetchedState.ui === ui &&
      fetchedState.mode === mode &&
      fetchedState.target === target &&
      fetchedState.viewAs === viewAs &&
      fetchedState.clearVersion === keptClearVersion &&
      (!fetchedState.gateway ||
        !capturedRuntimeGateway ||
        fetchedState.gateway === capturedRuntimeGateway);
    const fetchedRows = fetchedStateMatches ? fetchedState.rows : null;
    const currentFetchedScopeRef = useRef(currentFetchedScope);
    currentFetchedScopeRef.current = currentFetchedScope;
    const setRows = useCallback(
      (
        next:
          | readonly NexusConversationRow[]
          | null
          | ((
              previous: readonly NexusConversationRow[] | null,
            ) => readonly NexusConversationRow[] | null),
      ) => {
        const scope = currentFetchedScopeRef.current;
        setFetchedState((prev) => {
          const prevMatches =
            prev !== null &&
            prev.ui === scope.ui &&
            prev.mode === scope.mode &&
            prev.target === scope.target &&
            prev.viewAs === scope.viewAs &&
            prev.clearVersion === scope.clearVersion &&
            (!prev.gateway ||
              !scope.gateway ||
              prev.gateway === scope.gateway);
          const prevRows = prevMatches ? prev.rows : null;
          const resolved = typeof next === "function" ? next(prevRows) : next;
          if (resolved === null) return null;
          return {
            ...scope,
            gateway: scope.gateway || (prevMatches ? prev.gateway : ""),
            rows: resolved,
          };
        });
      },
      [],
    );
    // The Gateway the shown channel or DM rows were read from (null: unknown).
    // Their message ids are linkable only under that Gateway.
    const [rowsGateway, setRowsGateway] = useState<string | null>(null);
    // The Gateway the shown CHANNEL rows were read from by a read bound or
    // linked to it, or null when not known: the rail's read mark is recorded
    // only for it.
    const [railRowsGateway, setRailRowsGateway] = useState<string | null>(null);
    // The source visit the shown channel or DM rows were read in: the Gateway
    // their history read was bound to, and the visit that read started in.
    // Answers to list items are bound to it. (An agent-viewpoint DM has no
    // chat bar and is never read bound, so its rows never get one.)
    const [rowsSource, setRowsSource] = useState<{
      gateway: string;
      visit: number;
      /** Senders that map to exactly one member, an agent, in the roster read
       * bound to the same Gateway in the same epoch as the history, with that
       * member's harness as the same roster reports it. */
      agents: ReadonlyMap<string, string | null>;
    } | null>(null);
    const [loadError, setLoadError] = useState<{
      laneKey: string;
      message: string;
      detail: string;
    } | null>(null);
    // History belongs to the request's exact lane, not whichever pane binding
    // happens to be mounted when an asynchronous read settles.
    const historyLoadRequest = useRef(0);
    useEffect(() => {
      if (mode !== "session" || !sessionAuthority) return;
      return ui.subscribeSessionHistory(sessionLaneKey, (detail) => {
        if (ui.sessionLaneKey(target, sessionAuthority) !== sessionLaneKey) {
          return;
        }
        setLoadError(
          detail === null
            ? null
            : {
                laneKey: sessionLaneKey,
                message: `Could not load history for ${target}`,
                detail: errorMessage(detail),
              },
        );
      });
    }, [mode, sessionAuthority, sessionLaneKey, target, ui]);
    // The active lane is live only while THIS conversation is rendered:
    // restored surfaces claim it on mount (openConversation never ran for
    // them), navigating away releases it. Stale lanes hijacked the ⓘ gesture
    // and scoped the members pane to threads no longer on screen.
    useEffect(() => {
      if (
        !active ||
        !target ||
        linkedSourceBlocked ||
        sessionUnretained ||
        !sessionStoreReady
      ) {
        return;
      }
      ui.claimLane(mode, target, sessionAuthority);
      return () => ui.releaseLane(mode, target, sessionAuthority);
    }, [
      active,
      linkedSourceBlocked,
      mode,
      sessionAuthority,
      sessionStoreReady,
      sessionUnretained,
      target,
      ui,
    ]);
    // Sessions open ON THE TRANSCRIPT in the main lane — the brief rides
    // the right rail (i chip) via openAgentSession (
    // clicking an agent must never hide messages/history). Brief-in-main
    // only on an explicit view:"brief" request.
    const [brief, setBrief] = useState<string | null>(() =>
      mode === "session" &&
      target &&
      params.view === "brief"
        ? target
        : null,
    );
    const [briefFromChat, setBriefFromChat] = useState(false);
    const [briefInitialTab, setBriefInitialTab] = useState<"drilldown" | "tasks" | "session" | "details">("drilldown");
    useEffect(() => {
      setBrief(
        mode === "session" &&
          target &&
          params.view === "brief"
          ? target
          : null,
      );
      setBriefFromChat(false);
      setBriefInitialTab("drilldown");
    }, [mode, target, params.view]);
    const operator = ui.identityName();
    // The source visit is the store's own source epoch: the store advances it
    // in the very commit that publishes another Gateway, connection, write
    // authority, operator name or project, or operator identity, so A, B and
    // back to A are distinct even when nothing paints in between. Senders are
    // proved by a roster read bound to the same Gateway as the history (not
    // by the ambient roster), in the same epoch.
    const visitOf = (source: NexusSnapshot) => ({
      visit: source.sourceEpoch ?? 0,
      gateway: source.status?.connected === true ? source.status.gatewayUrl ?? null : null,
    });
    const currentVisit = visitOf(snapshot);
    // The store's epoch NOW (not as last painted), for reads, clicks and sends.
    const liveVisit = () => visitOf(ui.store.getSnapshot());
    // a channel shows what Lens holds for it on its Gateway (the
    // linked one, else the connected one) at once, kept across switches and
    // restarts; reads only append newer messages to it, and rows already
    // shown keep their objects (no redraw or remount).
    const laneGateway =
      mode === "thread" && target && !linkedSourceBlocked ? (linkedGatewayUrl ?? currentVisit.gateway) : null;
    const readLane = useCallback(
      () => ui.channelLanes.peek(laneGateway, target),
      [laneGateway, target, ui],
    );
    const laneSnapshot = useSyncExternalStore(ui.channelLanes.subscribe, readLane, readLane);
    const laneRows = useMemo(
      () => (laneSnapshot && laneSnapshot.state !== "empty" ? ui.channelRows(laneSnapshot.entries) : null),
      // Members carry each sender's presence; only changed rows are rebuilt.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [laneSnapshot, snapshot.members, operator, ui],
    );
    const rows = laneRows ?? fetchedRows;
    // The stamp the shown rows carry, for an incremental read to keep.
    const stampRef = useRef<{ gateway: string; visit: number } | null>(null);
    useSyncExternalStore(
      ui.onDeletedThreadChange ?? NO_DELETED_SUB,
      ui.deletedThreadVersionSnapshot ?? NO_DELETED_VERSION,
      ui.deletedThreadVersionSnapshot ?? NO_DELETED_VERSION,
    );
    const thread =
      mode === "thread"
        ? (snapshot.threads.find((candidate) => candidate.name === target) ??
          null)
        : null;
    const explicitThreadId =
      mode === "thread" && typeof params.threadId === "string" && params.threadId.trim()
        ? params.threadId.trim()
        : null;
    const capturedThreadIncarnationRef = useRef<{
      key: string;
      threadId: string | null;
    } | null>(null);
    const threadMountKey =
      mode === "thread"
        ? `${capturedRuntimeGateway}\0${target}\0${snapshot.sourceEpoch ?? 0}\0${explicitThreadId ?? ""}`
        : "";
    if (mode === "thread") {
      const observedThreadId = thread?.threadId?.trim() || null;
      const prev = capturedThreadIncarnationRef.current;
      if (!prev || prev.key !== threadMountKey) {
        capturedThreadIncarnationRef.current = {
          key: threadMountKey,
          threadId: explicitThreadId ?? observedThreadId,
        };
      } else if (!prev.threadId && observedThreadId) {
        prev.threadId = observedThreadId;
      }
    } else {
      capturedThreadIncarnationRef.current = null;
    }
    const capturedThreadId =
      mode === "thread" && capturedThreadIncarnationRef.current?.key === threadMountKey
        ? capturedThreadIncarnationRef.current.threadId
        : null;
    const threadReplaced =
      mode === "thread" &&
      !linkedSourceBlocked &&
      Boolean(capturedThreadId) &&
      Boolean(thread?.threadId?.trim()) &&
      thread!.threadId!.trim() !== capturedThreadId;
    const threadCommittedDeleted =
      mode === "thread" &&
      !linkedSourceBlocked &&
      Boolean(capturedThreadId) &&
      Boolean(ui.isThreadIncarnationDeleted?.(capturedRuntimeGateway, capturedThreadId));
    const threadDeleted =
      mode === "thread" &&
      !linkedSourceBlocked &&
      !ui.store.replacingPublishedAuthority &&
      (threadCommittedDeleted ||
        threadReplaced ||
        (isThreadsCurrentForAuthority(snapshot) && thread === null));
    const channelOutgoing = channelOutgoingRows(ui);
    const mentionControl = useMemo(
      () => mode === "session" || viewAs || threadDeleted || linkedSourceBlocked ? null : chatMentionControl(snapshot),
      [mode, viewAs, threadDeleted, linkedSourceBlocked, snapshot],
    );
    const channelOutgoingVersion = useSyncExternalStore(channelOutgoing.subscribe, channelOutgoing.snapshot, channelOutgoing.snapshot);
    const outgoingGeneration = snapshot.status?.sourceGeneration?.trim() || undefined;
    const outgoingScope = laneGateway && !threadDeleted
      ? JSON.stringify([laneGateway, target, capturedThreadId, snapshot.sourceEpoch, outgoingGeneration])
      : null;
    const channelSourceIsCurrent = () => {
      const live = ui.store.getSnapshot();
      const currentThread = live.threads.find((candidate) => candidate.name === target);
      return Boolean(outgoingScope && laneGateway && live.status?.gatewayUrl === laneGateway &&
        live.status.connected && live.status.writeAuthenticated && !live.gatewayOffline &&
        !ui.store.replacingPublishedAuthority && live.sourceEpoch === snapshot.sourceEpoch &&
        (live.status.sourceGeneration?.trim() || undefined) === outgoingGeneration &&
        (!capturedThreadId || (
          !ui.isThreadIncarnationDeleted?.(laneGateway, capturedThreadId) &&
          (!currentThread?.threadId || currentThread.threadId === capturedThreadId)
        )) && (!isThreadsCurrentForAuthority(live) || currentThread));
    };
    useEffect(() => {
      if (outgoingScope && rows) channelOutgoing.observe(outgoingScope, rows);
    }, [channelOutgoing, outgoingScope, rows]);
    const runtimeSessionId =
      mode === "session" && !linkedSourceBlocked
        ? ui.sessionForAgent(target, sessionAuthority)
        : null;
    const sessionModelSnapshot = useSyncExternalStore(
      ui.sessionModels.subscribe,
      () =>
        mode === "session" && target && !linkedSourceBlocked
          ? ui.sessionModelSnapshot(target, sessionAuthority)
          : EMPTY_SESSION_MODEL_SNAPSHOT,
      () => EMPTY_SESSION_MODEL_SNAPSHOT,
    );
    const catalogAgentId = sessionAuthority?.agentId;
    const catalogSessionId = sessionAuthority?.sessionId;
    const catalogGateway = snapshot.status?.connected ? snapshot.status.gatewayUrl : null;
    const commandCatalog = useSyncExternalStore(
      ui.subscribeCommandCatalog,
      () => mode === "session" && !linkedSourceBlocked
        ? ui.commandCatalogFor(target, sessionAuthority) : null,
      () => null,
    );
    useEffect(() => {
      if (sessionAuthority && catalogGateway && !linkedSourceBlocked && !sessionUnretained) {
        ui.ensureCommandCatalog(target, sessionAuthority);
      }
    }, [catalogGateway, linkedSourceBlocked, sessionAuthority, sessionUnretained, snapshot.sourceEpoch, target, ui]);
    const fleetRuntime = sessionAuthority
      ? findExactRuntimeForMember(snapshot.runtimes, {
          agentId: sessionAuthority.agentId,
          sessionId: sessionAuthority.sessionId,
          name: target,
          remote: Boolean(sessionAuthority.node),
          node: sessionAuthority.node ?? null,
        })
      : runtimeForMember(laneMember, snapshot.runtimes);
    const laneRuntime = runtimeSnapshot?.runtime ?? fleetRuntime;
    const liveSubagents = useMemo(
      () =>
        mode === "session" && !linkedSourceBlocked && status?.connected === true && !snapshot.gatewayOffline
          ? resolveAgentLiveSubagents({
              runtime: runtimeSnapshot?.runtime ?? null,
              runtimePhase: runtimeSnapshot?.phase,
              runtimeAwaitingRecovery: runtimeSnapshot?.awaitingRecovery,
              fleetRuntime,
              member: laneMember,
            })
          : [],
      [fleetRuntime, laneMember, linkedSourceBlocked, mode, runtimeSnapshot?.awaitingRecovery, runtimeSnapshot?.phase, runtimeSnapshot?.runtime, snapshot.gatewayOffline, status?.connected],
    );
    const rawActiveCompaction = streamSnapshot.compaction.active;
    const compactionLive = isRuntimeCompactionLive({
      gatewayOffline: snapshot.gatewayOffline,
      connected: status?.connected === true && !linkedSourceBlocked,
      memberPresence: laneMember?.presence,
      runtime: runtimeSnapshot
        ? (runtimeSnapshot.runtime ?? null)
        : (fleetRuntime ?? null),
      runtimePhase: runtimeSnapshot?.phase,
      activeEpisode: rawActiveCompaction,
      runtimeInvalidatedEpoch: runtimeSnapshot?.compactionInvalidatedEpoch,
    });
    const shouldInvalidateCachedCompaction = Boolean(
      mode === "session" &&
        sessionLaneKey &&
        rawActiveCompaction &&
        !compactionLive &&
        (runtimeSnapshot?.phase !== "awaitingSnapshot" ||
          (runtimeSnapshot?.compactionInvalidatedEpoch ?? 0) > 0 ||
          linkedSourceBlocked ||
          snapshot.gatewayOffline === true ||
          status?.connected === false ||
          (laneMember != null && !isLivePresence(laneMember.presence))),
    );
    useEffect(() => {
      if (shouldInvalidateCachedCompaction && sessionLaneKey &&
        ui.sessionStream.getSnapshot(sessionLaneKey).compaction.active === rawActiveCompaction) {
        ui.sessionStream.clearCompaction(sessionLaneKey);
      }
    }, [rawActiveCompaction, sessionLaneKey, shouldInvalidateCachedCompaction, ui.sessionStream]);
    // Clear "Waiting for the agent to reconnect" / "Resuming session…"
    // immediately as soon as the live runtime is actively running a turn or
    // delivers any new assistant/agent/tool output or streaming revision bump.
    const lifecycleStreamRevRef = useRef<{ opKey: string; revSum: number } | null>(null);
    useEffect(() => {
      if (
        mode !== "session" ||
        linkedSourceBlocked ||
        snapshot.gatewayOffline ||
        status?.connected !== true ||
        !expectedRuntimeGateway ||
        !sessionAuthority ||
        !sessionLifecycleOp ||
        (sessionLifecycleOp.phase !== "resumed" &&
          !(sessionLifecycleOp.phase === "resuming" && sessionLifecycleOp.action === "resume"))
      ) {
        lifecycleStreamRevRef.current = null;
        return;
      }
      if (streamSnapshot.turnActive) {
        ui.agentLifecycle?.noteLiveRuntimeDelivery(
          expectedRuntimeGateway,
          sessionAuthority.agentId,
          sessionAuthority.sessionId,
          Date.now(),
          sessionAuthority.node,
        );
        return;
      }
      let latestDeliveryWhen = -1;
      let nonUserRevSum = 0;
      for (const [rowKey, row] of streamSnapshot.rows.entries()) {
        const role = (row.role ?? "").trim().toLowerCase();
        const isRuntimeOutput =
          (role === "assistant" || role === "agent" || role === "tool") &&
          ((typeof row.text === "string" && row.text.trim().length > 0) || Boolean(row.tool));
        if (!isRuntimeOutput) continue;
        nonUserRevSum += streamSnapshot.rowRevisions.get(rowKey) ?? 0;
        if (
          typeof row.when === "number" &&
          Number.isFinite(row.when) &&
          row.when > latestDeliveryWhen
        ) {
          latestDeliveryWhen = row.when;
        }
        if (row.continuationRecords) {
          for (const rec of row.continuationRecords) {
            if (
              typeof rec.when === "number" &&
              Number.isFinite(rec.when) &&
              rec.when > latestDeliveryWhen
            ) {
              latestDeliveryWhen = rec.when;
            }
          }
        }
      }
      const opKey = `${sessionLifecycleOp.idempotencyKey}:${sessionLifecycleOp.phase}`;
      const prev = lifecycleStreamRevRef.current;
      const streamingDeltaObserved = Boolean(
        prev && prev.opKey === opKey && nonUserRevSum > prev.revSum,
      );
      lifecycleStreamRevRef.current = { opKey, revSum: nonUserRevSum };
      const observedAt = streamingDeltaObserved ? Date.now() : latestDeliveryWhen;
      if (observedAt > 0) {
        ui.agentLifecycle?.noteLiveRuntimeDelivery(
          expectedRuntimeGateway,
          sessionAuthority.agentId,
          sessionAuthority.sessionId,
          observedAt,
          sessionAuthority.node,
        );
      }
    }, [
      expectedRuntimeGateway,
      linkedSourceBlocked,
      mode,
      sessionAuthority,
      sessionLifecycleOp,
      snapshot.gatewayOffline,
      status?.connected,
      streamSnapshot.rowRevisions,
      streamSnapshot.rows,
      streamSnapshot.turnActive,
      ui.agentLifecycle,
    ]);
    const harness = laneRuntime?.harness ?? laneMember?.agent;
    const runtimeCwd = laneRuntime?.cwd ?? null;
    const support = !allowRemoteSessionRuntime
      ? "unsupported"
      : compactSupport(normalizeHarnessName(harness), laneRuntime?.transport);
    const skills = useSyncExternalStore(
      ui.subscribeSessionSkills,
      () =>
        mode === "session" && !isRemoteSession && !linkedSourceBlocked
          ? ui.sessionSkillsFor(target, sessionAuthority, { harness, cwd: runtimeCwd })
          : EMPTY_SKILLS,
      () => EMPTY_SKILLS,
    );
    useEffect(() => {
      if (mode === "session" && !isRemoteSession && sessionAuthority && catalogGateway && !linkedSourceBlocked && !sessionUnretained && harness) {
        ui.ensureSessionSkills(target, sessionAuthority, { harness, cwd: runtimeCwd });
      }
    }, [catalogGateway, harness, isRemoteSession, linkedSourceBlocked, mode, runtimeCwd, sessionAuthority, sessionUnretained, snapshot.sourceEpoch, target, ui]);
    const recentKey = recentScopeKey(catalogAgentId, harness);
    const recentNames = useSyncExternalStore(
      ui.subscribeRecentCommands,
      () => (mode === "session" && !isRemoteSession && recentKey ? ui.recentCommandsFor(recentKey) : EMPTY_RECENTS),
      () => EMPTY_RECENTS,
    );
    const commands = useMemo(() => {
      if (mode !== "session" || !allowRemoteSessionRuntime) return undefined;
      return buildComposerCommands({
        harness,
        transport: laneRuntime?.transport,
        commandCatalog,
        skills,
        recentNames,
        onSelect: (command) => {
          if (recentKey) ui.recordRecentCommand(recentKey, command.name);
        },
      });
    }, [allowRemoteSessionRuntime, commandCatalog, harness, laneRuntime?.transport, mode, recentKey, recentNames, skills, ui]);
    const [compactRefusal, setCompactRefusal] = useState<{
      draftKey: number; laneKey: string; text: string; reason: string; completedKey: string | null;
    } | null>(null);
    const request = useSyncExternalStore(
      ui.subscribeComposerCompact,
      () => sessionAuthority && !linkedSourceBlocked ? ui.composerCompactRequest(sessionLaneKey) : null,
      () => null,
    );
    const phase = compactPhase({ request, compaction: streamSnapshot.compaction, now: Date.now() });
    const latestCompletedKey = streamSnapshot.compaction.lastCompleted
      ? `${streamSnapshot.compaction.lastCompleted.source}:${streamSnapshot.compaction.lastCompleted.operationId}`
      : null;
    const refusal = compactRefusal?.draftKey === draft.key && compactRefusal.laneKey === sessionLaneKey
      ? compactRefusal : null;
    const compactUncertain = request?.outcome.kind === "uncertain" ? request.outcome : null;
    const compactFailure = compactUncertain ? null : (refusal ?? (request?.outcome.kind === "failed"
      ? { text: request.text, reason: request.outcome.reason } : null));
    const refuseCompact = useCallback((text: string, reason: string) => {
      setCompactRefusal({
        draftKey: draft.key,
        laneKey: sessionLaneKey,
        text,
        reason,
        completedKey: latestCompletedKey,
      });
    }, [draft.key, latestCompletedKey, sessionLaneKey]);
    useEffect(() => {
      if (
        compactRefusal &&
        compactRefusal.laneKey === sessionLaneKey &&
        latestCompletedKey &&
        latestCompletedKey !== compactRefusal.completedKey
      ) {
        setCompactRefusal(null);
      }
    }, [compactRefusal, latestCompletedKey, sessionLaneKey]);
    const restoreCompactDraft = useCallback((text: string, revision: number) => {
      const editor = draft.store.getSnapshot();
      if (!editor.text && editor.textRevision === revision) {
        draft.store.setText(text);
      }
    }, [draft]);
    useEffect(() => {
      if (request?.outcome.kind === "failed" && request.draftKey === draft.key) {
        restoreCompactDraft(request.text, request.draftRevision);
      }
    }, [draft.key, request, restoreCompactDraft]);
    const submitCompact = useCallback((text: string, parsed: CompactCommand) => {
      if (compactUncertain) {
        throw new Error(compactUncertain.reason);
      }
      const command = harness === "codex" ? {} : parsed;
      const draftRevision = draft.store.getSnapshot().textRevision;
      let delivery: ReturnType<NexusUi["runComposerCompact"]>;
      try {
        delivery = ui.runComposerCompact(displayTarget, sessionAuthority, command, support, {
          text, draftKey: draft.key, draftRevision,
        });
      } catch (error) {
        refuseCompact(text, errorMessage(error));
        throw error;
      }
      if (!delivery) throw new Error("A compaction request is already pending for this lane.");
      setCompactRefusal(null);
      void delivery.then((outcome) => {
        if (outcome.kind === "failed") restoreCompactDraft(text, draftRevision);
      });
    }, [compactUncertain, displayTarget, draft, harness, refuseCompact, restoreCompactDraft, sessionAuthority, support, ui]);
    const compactPrompt = request && [...streamSnapshot.queueCommands.values()].find(
      (command) => command.clientMessageId === request.id,
    );
    const retryCompact = () => {
      if (!compactFailure || compactUncertain || request?.outcome.kind === "uncertain") return;
      const { text } = compactFailure;
      const command = parseCompactCommand(text);
      if (!command) return;
      const editor = draft.store.getSnapshot();
      if (editor.submitting) return;
      if (editor.attachments.length) {
        refuseCompact(text, "Remove the attachment to compact");
        return;
      }
      const clearText = editor.text === text;
      if (clearText) draft.store.setText("");
      try {
        submitCompact(text, command);
      } catch (error) {
        if (clearText) draft.store.setText(text);
        refuseCompact(text, errorMessage(error));
      }
    };
    const isLocalBridgeModelAuthority =
      (expectedRuntimeGateway === LOCAL_BRIDGE_AUTHORITY ||
        (typeof ui.usesLocalAgentSdk === "function" &&
          ui.usesLocalAgentSdk(expectedRuntimeGateway, sessionAuthority?.agentId))) &&
      isBridgeFeatureEnabled("agents");
    const resolvedModelSnapshot =
      effectiveRuntimeSnapshot?.phase === "ready" && effectiveRuntimeSnapshot.runtime
        ? effectiveRuntimeSnapshot
        : isLocalBridgeModelAuthority
          ? telemetrySnapshot
          : effectiveRuntimeSnapshot;
    const modelReport = resolvedModelSnapshot?.runtime?.modelReport;
    const modelReportRevision = modelReport?.reportRevision;
    const modelReportPhase = resolvedModelSnapshot?.phase;
    // A bounded read-only confirmation pass. Reconnect/telemetry also refresh
    // the catalog; no timer ever resubmits a model mutation.
    const nativeSwitchId = !nativeSwitchSettled(sessionModelSnapshot.nativeSwitch?.status) ? sessionModelSnapshot.nativeSwitch?.id : undefined;
    // `reportRevision` bumps on every token-usage/context telemetry tick.
    // Only bypass the warm catalog cache when actual model evidence (backend,
    // observerActive, configured/turnSelected/responseReported) changes or while
    // a native model switch is awaiting confirmation; picker opens always force
    // a fresh catalog read via `refreshCatalog`.
    const modelEvidenceFingerprint = (
      evidence: NonNullable<typeof modelReport>["configured"] | undefined,
    ): string => {
      if (!evidence) return "";
      if (evidence.status === "observed") {
        return `o:${evidence.capability}:${evidence.observation.modelId}:${evidence.observation.providerId ?? ""}:${evidence.observation.source}`;
      }
      return `${evidence.status}:${evidence.capability}:${evidence.reason ?? ""}`;
    };
    const modelEvidenceKey = modelReport
      ? [
          modelReport.backend,
          modelReport.observerActive ? "1" : "0",
          modelEvidenceFingerprint(modelReport.configured),
          modelEvidenceFingerprint(modelReport.turnSelected),
          modelEvidenceFingerprint(modelReport.responseReported),
        ].join("\u001f")
      : "";
    const lastModelEvidenceSessionRef = useRef<string | undefined>(catalogSessionId);
    const lastModelEvidenceKeyRef = useRef<string>(modelEvidenceKey);
    const lastModelReportRevisionRef = useRef<unknown>(modelReportRevision);
    useEffect(() => {
      if (linkedSourceBlocked || sessionUnretained || !catalogAgentId || !catalogSessionId || !catalogGateway || !runtimeSessionId) return;
      const sameSession = lastModelEvidenceSessionRef.current === catalogSessionId;
      const evidenceChanged =
        sameSession &&
        modelEvidenceKey !== "" &&
        modelEvidenceKey !== lastModelEvidenceKeyRef.current;
      const revisionChangedDuringSwitch =
        sameSession &&
        Boolean(nativeSwitchId) &&
        modelReportRevision !== undefined &&
        modelReportRevision !== lastModelReportRevisionRef.current;
      lastModelEvidenceSessionRef.current = catalogSessionId;
      lastModelEvidenceKeyRef.current = modelEvidenceKey;
      lastModelReportRevisionRef.current = modelReportRevision;
      // Eagerly read once for the mounted exact lane; picker opens, real model
      // evidence changes, and telemetry revisions during an active switch force
      // a fresh read, while pure usage/context telemetry ticks reuse the warm cache.
      void ui.refreshSessionModelCatalog(
        target,
        {
          agentId: catalogAgentId,
          sessionId: catalogSessionId,
          gatewayUrl: catalogGateway,
          ...(sessionAuthority?.node ? { node: sessionAuthority.node } : {}),
        },
        { reuseWarm: !(evidenceChanged || revisionChangedDuringSwitch), automatic: true },
      ).catch(() => {});
    }, [catalogAgentId, catalogGateway, catalogSessionId, linkedSourceBlocked, modelEvidenceKey, modelReportPhase, modelReportRevision, nativeSwitchId, runtimeSessionId, sessionAuthority?.node, sessionUnretained, target, ui]);
    useEffect(() => {
      if (!nativeSwitchId || linkedSourceBlocked) return;
      return ui.watchNativeModelConfirmation(target, nativeSwitchId, sessionAuthority);
    }, [linkedSourceBlocked, nativeSwitchId, sessionAuthority, target, ui]);
    // Only a mounted local session can recover a cold program list. Keep
    // telemetry ticks out of the retry budget and never retry a selection.
    const retryModels = !sessionAuthority?.node && nexusIsHere(catalogGateway) &&
      (normalizeHarnessName(harness) === "agy" || normalizeHarnessName(harness) === "codex") &&
      !linkedSourceBlocked && !sessionUnretained && !!runtimeSessionId;
    const modelsMissing = !sessionModelSnapshot.acpCatalog?.choices.length &&
      !sessionModelSnapshot.catalog?.models?.length;
    const bridgeCompacting = mode === "session" && !linkedSourceBlocked && !sessionUnretained &&
      !sessionAuthority?.node && laneMember?.compacting === true && isLivePresence(laneMember.presence) &&
      laneMember.agentId === bridgeAgentId && laneMember.sessionId === bridgeSessionId && !!bridgeSessionId;
    const modelsBusy = bridgeCompacting || phase === "requested" || phase === "compacting" ||
      streamSnapshot.turnActive || (laneMember?.presence === "busy" && laneMember.turnActive !== false);
    useEffect(() => {
      if (!retryModels || !modelsMissing || modelsBusy || !catalogGateway || !catalogAgentId || !catalogSessionId) return;
      const authority = { agentId: catalogAgentId, sessionId: catalogSessionId, gatewayUrl: catalogGateway };
      const pauses = [1000, 3000, 8000, 20000];
      let stopped = false;
      let timer: ReturnType<typeof setTimeout>;
      const schedule = (index: number) => {
        if (stopped || index >= pauses.length) return;
        timer = setTimeout(async () => {
          const next = await ui.refreshSessionModelCatalog(target, authority).catch(() => null);
          if (!next?.acpCatalog?.choices.length && !next?.catalog?.models?.length) schedule(index + 1);
        }, pauses[index]);
      };
      schedule(0);
      return () => { stopped = true; clearTimeout(timer); };
    }, [retryModels, modelsMissing, modelsBusy, catalogGateway, catalogAgentId, catalogSessionId,
      laneRuntime?.incarnation?.id, laneRuntime?.startedAt, runtimeSessionId, target, ui]);
    const [retryingStream, setRetryingStream] = useState(false);
    const [retryingModelPrompt, setRetryingModelPrompt] = useState(false);
    const [retryModelError, setRetryModelError] = useState<string | null>(null);
    useEffect(() => {
      setRetryModelError(null);
    }, [sessionModelSnapshot.retryDraft?.clientMessageId, target]);
    /** The model chosen for the next message goes with it, or the message does not go. */
    const freezeChosenModel = useCallback((clientMessageId: string, text: string) => {
      if (!sessionModelSnapshot.desired) return null;
      const frozen = ui.freezeSessionModelPrompt(target, { clientMessageId, text }, sessionAuthority);
      if (!frozen) throw new Error("The selected model no longer matches this exact session catalog.");
      return frozen;
    }, [sessionAuthority, sessionModelSnapshot.desired, target, ui]);
    const latestRuntimeSnapshot = status?.connected
      ? (resolvedModelSnapshot ?? effectiveRuntimeSnapshot ?? null)
      : null;
    const runtimeSnapshotRef = useRef(latestRuntimeSnapshot);
    runtimeSnapshotRef.current = latestRuntimeSnapshot;
    const historyRead = bridgeHistoryState?.status === "ready";
    useLayoutEffect(() => {
      if (localRestore && historyRead && !sessionHydrated && sessionStoreReady && sessionAuthority && !sessionUnretained) {
        ui.releaseReadBridgeHistory?.(sessionLaneKey, sessionAuthority);
      }
    }, [localRestore, historyRead, bridgeLiveRev, sessionHydrated, sessionStoreReady, sessionAuthority, sessionLaneKey, sessionUnretained, snapshot, ui]);
    const coldRestore = !!localRestore && !sessionHydrated;
    const loadingRestore = coldRestore && !snapshot.gatewayOffline &&
      loadError?.laneKey !== bannerLaneKey && !sessionUnretained;
    // A program list is useful for choosing, but never authorizes a change.
    // Keep the intent only while this exact runtime and viewer remain.
    const programKind = normalizeHarnessName(harness);
    const modelScope = retryModels && catalogAgentId && catalogSessionId && catalogSessionId === runtimeSessionId
      ? JSON.stringify([snapshot.sourceEpoch, status?.sourceGeneration, status?.localOperatorProject,
          status?.localOperatorName, catalogGateway, catalogAgentId, catalogSessionId, programKind,
          laneRuntime?.incarnation?.id, laneRuntime?.startedAt]) : null;
    const [programList, setProgramList] = useState<{ scope: string; models: { id: string; name: string }[] }>();
    const heldModel = sessionModelSnapshot.heldChoice;
    const appliedIntent = useRef<typeof heldModel>(undefined);
    const [holdError, setHoldError] = useState<string>();
    useEffect(() => { appliedIntent.current = undefined; setHoldError(undefined); }, [modelScope]);
    const needProgramList = modelsMissing && (modelsBusy || !!sessionModelSnapshot.catalogError);
    useEffect(() => {
      if (!modelScope || !needProgramList || !programKind || !ui.readHarnessModels) return;
      let stopped = false;
      void ui.readHarnessModels(programKind).then(list => {
        if (!stopped && list?.kind === programKind && list.status === "ok") {
          setProgramList({ scope: modelScope, models: list.models.filter(model => !model.requiresSignIn) });
        }
      }).catch(() => {});
      return () => { stopped = true; };
    }, [modelScope, needProgramList, programKind, ui]);
    const scopedChoice = heldModel?.scope === modelScope ? heldModel : undefined;
    const holdChoice = useCallback((id: string, label: string) => {
      if (!modelScope) return;
      setHoldError(undefined);
      ui.replaceHeldSessionChoice(target, sessionAuthority, ui.sessionModelSnapshot(target, sessionAuthority),
        { scope: modelScope, id, label });
    }, [modelScope, target, sessionAuthority, ui]);
    useEffect(() => {
      if (!scopedChoice || modelsBusy || modelsMissing || nativeSwitchId || appliedIntent.current === scopedChoice) return;
      // Claim the exact snapshot once, even when two views observe the offer.
      if (!ui.replaceHeldSessionChoice(target, sessionAuthority, sessionModelSnapshot)) return;
      appliedIntent.current = scopedChoice;
      const choices = sessionModelSnapshot.acpCatalog?.choices.filter(choice => choice.id === scopedChoice.id);
      if (choices?.length !== 1 || !choices[0]?.offerKey || sessionModelSnapshot.catalogError) {
        setHoldError("This session did not offer that model. Open the model list to choose again.");
        return;
      }
      void ui.configureSessionModel(target, choices[0], undefined, sessionAuthority, runtimeSnapshotRef.current)
        .catch(error => { if (appliedIntent.current === scopedChoice) setHoldError(errorMessage(error)); });
    }, [scopedChoice, modelsBusy, modelsMissing, nativeSwitchId, sessionModelSnapshot, sessionAuthority, target, ui]);
    const sessionModelProfile = useMemo(
      () =>
        mode === "session" && target && !linkedSourceBlocked
          ? createNexusSessionModelProfile({
              snapshot: sessionModelSnapshot,
              retryMissingModels: retryModels,
              programModels: programList?.scope === modelScope ? programList.models : undefined,
              holdChoice: modelScope ? holdChoice : undefined,
              heldLabel: scopedChoice?.label,
              runtimeSnapshot: latestRuntimeSnapshot,
              readRuntimeSnapshot: () => runtimeSnapshotRef.current,
              refreshCatalog: async () => {
                if (!ui.sessionForAgent(target, sessionAuthority)) {
                  await ui.store.refresh();
                }
                return ui.refreshSessionModelCatalog(target, sessionAuthority);
              },
              readSnapshot: () =>
                ui.sessionModelSnapshot(target, sessionAuthority),
              setDesired: (selection) =>
                ui.setDesiredSessionModel(target, selection, sessionAuthority),
              dismissSelectionError: id => ui.dismissSelectionError(target, id, sessionAuthority),
              configureNative: (choice, effort) => {
                if (modelScope && modelsBusy && !effort) {
                  holdChoice(choice.id, choice.label);
                  return Promise.resolve();
                }
                const current = ui.sessionModelSnapshot(target, sessionAuthority);
                if (current.heldChoice) ui.replaceHeldSessionChoice(target, sessionAuthority, current);
                setHoldError(undefined);
                return ui.configureSessionModel(target, choice, effort, sessionAuthority, runtimeSnapshotRef.current);
              },
              configureOption: (offer, value) =>
                ui.configureSessionOption(target, offer, value, sessionAuthority, runtimeSnapshotRef.current),
              fallbackProgram: draft.firstReply?.program ?? (loadingRestore ? LOADING_MODEL : undefined),
              ...(programLabel(harness) ? { programLabel: programLabel(harness) } : {}),
            })
          : undefined,
      [scopedChoice?.label, holdChoice, programList, modelScope, modelsBusy, draft.firstReply?.program, loadingRestore, retryModels, harness, latestRuntimeSnapshot, linkedSourceBlocked, mode, sessionAuthority, sessionModelSnapshot, target, ui],
    );
    const dmOwner = mode === "dm" ? (viewAs ?? operator) : "";
    const conversationRevision =
      mode === "session"
        ? 0
        : mode === "dm"
          ? (snapshot.conversationRevisions[`dm:${target}`] ?? 0) +
            (dmOwner && dmOwner !== target
              ? (snapshot.conversationRevisions[`dm:${dmOwner}`] ?? 0)
              : 0)
          : (snapshot.conversationRevisions[`${mode}:${target}`] ?? 0);
    const seenConversationRevisions = useRef(new Map<string, number>());
    const outgoingRevision = useSyncExternalStore(
      ui.sessionOutgoing?.subscribe ?? NO_DELETED_SUB,
      ui.sessionOutgoing?.getRevision ?? NO_DELETED_VERSION,
    );
    const queueProjection = useMemo(() => {
      if (mode !== "session" || linkedSourceBlocked) return null;
      const projection = ui.queueProjection(target, sessionAuthority);
      return {
        ...projection,
        // A transport receipt can settle the outgoing bubble while the harness still waits.
        messages: projection.messages.filter((message) => message.deliveryEvidence === "native_queued" ||
          !ui.sessionOutgoing?.replacesQueueRow(
          sessionLaneKey, message.clientMessageId, message.state,
        )),
      };
    }, [bridgeLiveRev, linkedSourceBlocked, mode, outgoingRevision, sessionAuthority, sessionLaneKey, streamSnapshot, target, ui]);
    const retryConfiguredPrompt = useCallback(async () => {
      if (
        mode !== "session" ||
        !target ||
        !sessionModelSnapshot.retryDraft ||
        retryingModelPrompt
      ) {
        return;
      }
      try {
        requireSendReady();
      } catch (error) {
        setRetryModelError(errorMessage(error));
        return;
      }
      const clientMessageId = ui.createSessionMessageId(target);
      const frozen = ui.freezeSessionModelRetry(
        target,
        clientMessageId,
        sessionAuthority,
      );
      if (!frozen) {
        setRetryModelError(
          "The failed prompt no longer matches this session's live model catalog.",
        );
        return;
      }
      setRetryingModelPrompt(true);
      setRetryModelError(null);
      ui.markQueueSaving(
        target,
        frozen.text,
        clientMessageId,
        sessionAuthority,
      );
      try {
        await ui.send("session", target, frozen.text, {
          clientMessageId,
          modelPrompt: frozen,
          ...(sessionAuthority ? { sessionAuthority } : {}),
        });
        ui.markSessionModelRetryQueued(
          target,
          clientMessageId,
          sessionAuthority,
        );
      } catch (error) {
        ui.rollbackSessionModelRetry(target, clientMessageId, sessionAuthority);
        ui.markQueueFailed(
          target,
          frozen.text,
          clientMessageId,
          error,
          sessionAuthority,
        );
        ui.ctx.fail(`nexus.retry(${target})`, error);
        setRetryModelError(errorMessage(error));
      } finally {
        setRetryingModelPrompt(false);
      }
    }, [
      mode,
      requireSendReady,
      retryingModelPrompt,
      sessionAuthority,
      sessionModelSnapshot.retryDraft,
      target,
      ui,
    ]);

    // A channel or DM pane opened (or restored) cold loads the store itself:
    // its bound read needs the published Gateway and its roster.
    useEffect(() => {
      if (active && (mode === "thread" || mode === "dm") && !snapshot.status) {
        void (ui.store.refreshForMount?.() ?? ui.store.refresh());
      }
    }, [active, mode, snapshot.status, ui.store]);

    useDocumentTitle(mode, target);

    const reReadRef = useRef<{
      completedAttempt: string | null;
      inFlightAttempt: string | null;
      inFlightRequest: number;
      staleRetries: Map<string, number>;
    }>({
      completedAttempt: null,
      inFlightAttempt: null,
      inFlightRequest: 0,
      staleRetries: new Map(),
    });
    const [reReadNonce, setReReadNonce] = useState(0);
    const reReadRetrySeq = useRef(0);
    const scheduleBoundReReadRetry = useCallback((attempt: string) => {
      const prior = reReadRef.current.staleRetries.get(attempt) ?? 0;
      if (prior >= 3) return false;
      reReadRef.current.staleRetries.set(attempt, prior + 1);
      const seq = ++reReadRetrySeq.current;
      void Promise.resolve().then(() => {
        if (reReadRetrySeq.current === seq) {
          setReReadNonce((n) => n + 1);
        }
      });
      return true;
    }, []);
    useEffect(() => () => {
      reReadRetrySeq.current += 1;
    }, []);

    const load = useCallback(async (incremental = false) => {
      if (!target) return;
      // A linked thread or captured DM reads only while its captured Gateway is
      // connected, and a read that settles after the connection moved is dropped.
      const linkedThreadGateway = mode === "thread" ? linkedGatewayUrl : null;
      const expectedGateway = linkedThreadGateway ?? dmCapturedGatewayUrl;
      if (linkedThreadGateway !== null && linkedSourceBlocked) return;
      if (mode === "dm" && dmCapturedRecipient) {
        if (!ui.verifyCapturedDmRecipient(dmCapturedRecipient).ok) {
          return;
        }
      } else if (dmCapturedGatewayUrl !== null) {
        const current = ui.store.getSnapshot();
        if (
          current.gatewayOffline ||
          current.status?.connected !== true ||
          current.status.gatewayUrl !== dmCapturedGatewayUrl
        ) {
          return;
        }
      }
      const expectedGatewayCurrent = () => {
        if (expectedGateway === null) return true;
        const current = ui.store.getSnapshot();
        return (
          !current.gatewayOffline &&
          current.status?.connected === true &&
          current.status.gatewayUrl === expectedGateway
        );
      };
      const dmRecipientCurrent = () =>
        mode !== "dm" ||
        !dmCapturedRecipient ||
        ui.verifyCapturedDmRecipient(dmCapturedRecipient).ok;
      const request = ++historyLoadRequest.current;
      const isCurrent = () =>
        historyLoadRequest.current === request &&
        expectedGatewayCurrent() &&
        dmRecipientCurrent() &&
        (mode !== "session" ||
          ui.sessionLaneKey(target, sessionAuthority) === sessionLaneKey);
      let boundAttempt: string | null = null;
      const clearInFlightAttempt = () => {
        if (reReadRef.current.inFlightRequest === request) {
          reReadRef.current.inFlightAttempt = null;
        }
      };
      try {
        if (mode === "session") {
          if (
            !sessionAuthority ||
            !sessionStoreReady ||
            ui.isSessionUnretained?.(target, sessionAuthority)
          ) {
            return;
          }
          await ui.bootstrapSession(
            target,
            runtimeSessionId,
            true,
            sessionAuthority,
          );
          // Only the generation-guarded durable read outcome clears a session
          // error. A superseded bootstrap also resolves, but proves no read.
          return;
        }
        // A channel's or the operator's DM's history AND its senders' roster
        // are read BOUND to the epoch's Gateway (the backend serves both only
        // from that Gateway's captured client, or refuses), and only rows from
        // such reads, in an epoch still current when they return, can be
        // actionable. A refused bound history read falls back to the ordinary
        // read, whose rows prove nothing; a refused roster leaves the bound
        // rows readable, unproved. An agent-viewpoint DM reads as before.
        const visit = liveVisit();
        const boundTo =
          historyBindable && visit.gateway !== null && (expectedGateway === null || expectedGateway === visit.gateway)
            ? visit.gateway
            : null;
        // a channel on a known Gateway reads through its lane (Lens's
        // copy shown first, then only newer messages asked for); its rows come
        // from the lane, not from this read. An incremental read (a pushed
        // message) keeps the stamp already proved in this visit and reads no
        // roster again.
        const readHistory = (gateway: string | undefined): Promise<readonly NexusConversationRow[] | null> =>
          mode === "thread" && gateway !== undefined
            ? ui.syncChannel(target, gateway).then(() => null)
            : ui.conversationRows(mode, target, viewAs, gateway, cached => {
                // No source stamp or actionable sender until the live history
                // and roster have both returned for this visit.
                if (!isCurrent() || stampRef.current || liveVisit().visit !== visit.visit) return;
                setRows(previous => previous ?? cached);
              });
        // This read is the bound read for this (visit, Gateway) pair: track it
        // as in-flight while running, and only mark completed once stamped (or
        // permanently refused).
        if (boundTo !== null) {
          boundAttempt = JSON.stringify([visit.visit, boundTo]);
          reReadRef.current.inFlightAttempt = boundAttempt;
          reReadRef.current.inFlightRequest = request;
        }
        const stampHeld = stampRef.current;
        const keepStamp =
          incremental && mode === "thread" && boundTo !== null &&
          stampHeld !== null && stampHeld.visit === visit.visit && stampHeld.gateway === boundTo;
        let nextRows: readonly NexusConversationRow[] | null;
        let readBoundTo: string | null = null;
        let readFrom: string | null = null;
        let boundRoster: readonly BoundRosterMember[] | null = null;
        let rosterStale = false;
        if (boundTo !== null) {
          const [history, roster] = await Promise.allSettled([
            readHistory(boundTo),
            keepStamp ? Promise.resolve(null) : ui.channelRoster(boundTo),
          ]);
          rosterStale = roster.status === "rejected" && isStaleSourceRead(roster.reason);
          if (history.status === "fulfilled") {
            nextRows = history.value;
            readBoundTo = boundTo;
            readFrom = boundTo;
            boundRoster = roster.status === "fulfilled" ? roster.value : null;
          } else {
            if (!isCurrent()) {
              clearInFlightAttempt();
              return;
            }
            if (isStaleSourceRead(history.reason)) throw history.reason;
            if (expectedGateway !== null) throw history.reason;
            if (incremental) throw history.reason;
            // A channel whose lane already shows rows keeps them: a failed
            // sync never falls back to reading the whole window again.
            if (mode === "thread" && (ui.channelLanes.peek(boundTo, target)?.state ?? "empty") !== "empty") {
              throw history.reason;
            }
            nextRows = await ui.conversationRows(mode, target, viewAs, undefined);
          }
        } else {
          if (incremental && historyBindable) return;
          if (mode === "thread" && expectedGateway !== null && visit.gateway === null) return;
          nextRows = await readHistory(expectedGateway ?? undefined);
          readFrom = expectedGateway;
        }
        if (!isCurrent()) {
          clearInFlightAttempt();
          return;
        }
        // Reads started under an authority the store has since retired never
        // stamp the shown rows.
        const after = liveVisit();
        const stamped =
          readBoundTo !== null && boundRoster !== null && after.visit === visit.visit && after.gateway === readBoundTo
            ? { gateway: readBoundTo, visit: visit.visit, agents: provedAgents(boundRoster) }
            : null;
        clearInFlightAttempt();
        if (nextRows !== null) {
          setRows((previous) =>
            previous && previous.length > 0
              ? reconcileCachedConversationRows(previous, nextRows, { mode: "replace" })
              : nextRows,
          );
        }
        if (!keepStamp) {
          setRowsSource(stamped);
          stampRef.current = stamped ? { gateway: stamped.gateway, visit: stamped.visit } : null;
        }
        if (boundAttempt !== null) {
          if (keepStamp || stamped !== null) {
            reReadRef.current.completedAttempt = boundAttempt;
            reReadRef.current.staleRetries.delete(boundAttempt);
          } else if (
            rosterStale ||
            after.visit !== visit.visit ||
            after.gateway !== readBoundTo
          ) {
            if (!scheduleBoundReReadRetry(boundAttempt)) {
              reReadRef.current.completedAttempt = boundAttempt;
            }
          } else {
            reReadRef.current.completedAttempt = boundAttempt;
          }
        }
        // The Gateway these rows were read from: the bound or linked one, else
        // the connected one if it did not change during the read; else none.
        setRowsGateway(
          readBoundTo ??
            expectedGateway ??
            (after.visit === visit.visit && after.gateway === visit.gateway ? visit.gateway : null),
        );
        setRailRowsGateway(mode === "thread" && readFrom !== null && after.gateway === readFrom ? readFrom : null);
        setLoadError(null);
      } catch (error) {
        clearInFlightAttempt();
        if (!isCurrent() || (mode === "session" && ui.isSessionUnretained?.(target, sessionAuthority))) return;
        if (mode === "session" && isInterruptedHistoryRead(error)) return;
        // a read that raced a source/credential rotation was discarded. Keep the rows
        // on screen and show no error; schedule a bounded re-read.
        if (isStaleSourceRead(error)) {
          if (boundAttempt !== null && !scheduleBoundReReadRetry(boundAttempt)) {
            reReadRef.current.completedAttempt = boundAttempt;
          }
          return;
        }
        if (boundAttempt !== null) {
          reReadRef.current.completedAttempt = boundAttempt;
        }
        ui.ctx.fail(`nexus.history(${target})`, error);
        setLoadError({
          laneKey: bannerLaneKey,
          message:
            mode === "thread"
              ? `Could not load #${target}`
              : mode === "session"
                ? `Could not load history for ${target}`
                : `Could not load ${target}`,
          detail: errorMessage(error),
        });
        if (mode !== "session") {
          // Stale-while-revalidate — never wipe already-visible rows on
          // a transient reload failure. Unstamp provenance so stale rows cannot
          // authorize interactive answers, and keep null on cold failure so the
          // local chat cache stays visible.
          setRows((previous) => (previous && previous.length > 0 ? previous : null));
          setRowsSource(null);
          stampRef.current = null;
          setRowsGateway(null);
          setRailRowsGateway(null);
        }
      }
    }, [
      dmCapturedGatewayUrl,
      dmCapturedRecipient,
      dmCapturedVerified,
      bannerLaneKey,
      historyBindable,
      linkedGatewayUrl,
      linkedSourceBlocked,
      mode,
      runtimeSessionId,
      scheduleBoundReReadRetry,
      sessionAuthority,
      sessionLaneKey,
      sessionStoreReady,
      target,
      ui,
      viewAs,
    ]);

    useEffect(() => {
      if (
        mode !== "session" ||
        !target ||
        !runtimeSessionId ||
        sessionUnretained ||
        !sessionStoreReady
      ) {
        return;
      }
      const releaseTab =
        sessionLaneKey && typeof ui.retainMountedConversationTab === "function"
          ? ui.retainMountedConversationTab(sessionLaneKey)
          : () => undefined;
      const releaseWorkerLane =
        sessionLaneKey && typeof ui.retainWorkerVisibleLane === "function"
          ? ui.retainWorkerVisibleLane(sessionLaneKey)
          : () => undefined;
      const releaseObserver = ui.retainSessionObserver(
        target,
        runtimeSessionId,
        sessionAuthority,
      );
      return () => {
        releaseTab();
        releaseWorkerLane();
        releaseObserver();
      };
    }, [
      mode,
      runtimeSessionId,
      sessionAuthority,
      sessionLaneKey,
      sessionStoreReady,
      sessionUnretained,
      target,
      ui,
    ]);

    // Identity changes invalidate local history. A mere focus change or a
    // Gateway resolution on the same conversation does not: keep the current
    // rows visible while reloading (stale-while-revalidate) and only
    // clear fetchedRows when switching conversations or Gateways. (A channel's
    // lane is not cleared: switching back shows it at once, .)
    const previousRowScopeRef = useRef<{
      ui: NexusUi;
      mode: string;
      target: string;
      viewAs: string | undefined;
      gateway: string;
      clearVersion: number;
    } | null>(null);
    useEffect(() => {
      const prev = previousRowScopeRef.current;
      const nextGateway = capturedRuntimeGateway;
      const switchedConversation =
        !prev ||
        prev.ui !== ui ||
        prev.mode !== mode ||
        prev.target !== target ||
        prev.viewAs !== viewAs ||
        prev.clearVersion !== keptClearVersion ||
        Boolean(prev.gateway && nextGateway && prev.gateway !== nextGateway);
      previousRowScopeRef.current = {
        ui,
        mode,
        target,
        viewAs,
        gateway: nextGateway || (switchedConversation ? "" : prev.gateway),
        clearVersion: keptClearVersion,
      };
      if (switchedConversation) {
        setRows(null);
      }
      stampRef.current = null;
      setRowsSource(null);
      setRowsGateway(null);
      setRailRowsGateway(null);
      setLoadError(null);
      reReadRef.current.completedAttempt = null;
      reReadRef.current.inFlightAttempt = null;
      reReadRef.current.staleRetries.clear();
    }, [bannerLaneKey, capturedRuntimeGateway, keptClearVersion, mode, target, ui, viewAs]);

    // The project rail's unread mark (C35 rail rows): while this conversation
    // is on screen in an attended window it shows no mark, and its newest
    // shown message (a channel) or the saved-history head it shows (an
    // agent's chat) is recorded as seen, for the Gateway it was read from.
    // Nothing is recorded when that is not known.
    const mainRef = useRef<HTMLDivElement | null>(null);
    const editorKey = useContext(ChatReadingScope) ??
      (mode === "session" && conversationIdentity?.agentId ? readingKey(conversationIdentity) : null);
    const frameKey = useSurfaceFrameKey();
    const accessChat = frameKey && isAccessFrame(frameKey);
    const saveCaret = (event: { target: EventTarget }) => {
      const box = event.target;
      if (!editorKey || !(box instanceof HTMLTextAreaElement) || !box.matches(".lens-composer-input")) return;
      rememberCaret(editorKey, { start: box.selectionStart, end: box.selectionEnd, scrollTop: box.scrollTop });
    };
    // Frame actions can blur the editor before its surface unmounts. Carry
    // the selection, never a reference to the previous window's textarea.
    useLayoutEffect(() => {
      if (!active || !editorKey || !mainRef.current || (!accessChat && !carets.has(editorKey))) return;
      const frame = requestAnimationFrame(() => {
        const root = mainRef.current;
        const box = root?.querySelector<HTMLTextAreaElement>("textarea.lens-composer-input:not([disabled])");
        if (!root || !box || !isComposerElementDisplayed(box)) return;
        const caret = carets.get(editorKey) ?? { start: box.value.length, end: box.value.length, scrollTop: 0 };
        putCaretBack(root, { caret, messages: null, scrollTop: 0 });
      });
      return () => cancelAnimationFrame(frame);
    }, [active, editorKey, frameKey, accessChat]);
    const phone = typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-mobile");
    const [phonePane, setPhonePane] = useState<HTMLDivElement | null>(null);
    const [paneVisible, setPaneVisible] = useState(false);
    const attachMain = useCallback((node: HTMLDivElement | null) => {
      mainRef.current = node;
      if (phone) setPhonePane(node);
    }, [phone]);
    useEffect(() => {
      if (!phonePane) return;
      return watchPhoneRailVisibility(phonePane, (visible) => {
        startTransition(() => setPaneVisible(visible));
      });
    }, [phonePane]);
    const attended = useWindowAttended() && (!phone || (
      !!phonePane && paneVisible && !snapshot.hydratedFromCache &&
      (mode === "session"
        ? !isRemoteSession && !sessionUnretained && isRosterCurrentForAuthority(snapshot) && streamSnapshot.rows.size > 0
        : isThreadsCurrentForAuthority(snapshot))
    ));
    const phoneEpoch = phone ? snapshot.sourceEpoch : undefined;
    const railGateway =
      status?.connected === true && status.gatewayUrl && !linkedSourceBlocked
        ? mode === "thread"
          ? railRowsGateway === status.gatewayUrl ? railRowsGateway : null
          : mode === "session" && sessionAuthority && (linkedGatewayUrl ?? status.gatewayUrl) === status.gatewayUrl
            ? status.gatewayUrl
            : null
        : null;
    const railConversation = useMemo<RailConversation | null>(
      () =>
        mode === "thread" && target
          ? { kind: "thread", name: target }
          : mode === "session" && sessionAuthority
            ? { kind: "agent", agentId: sessionAuthority.agentId, sessionId: sessionAuthority.sessionId }
            : null,
      [mode, sessionAuthority, target],
    );
    const newestShown = mode === "thread" ? newestShownMessage(rows) : null;
    const railAnchor: RailSeenAnchor | null =
      railConversation?.kind === "thread" && newestShown
        ? { kind: "thread", name: railConversation.name, ...newestShown }
        : railConversation?.kind === "agent" && streamSnapshot.pactRootId && streamSnapshot.pactRevision !== null &&
            Number.isSafeInteger(streamSnapshot.pactRevision) && streamSnapshot.pactRevision >= 0
          ? { ...railConversation, rootId: streamSnapshot.pactRootId, revision: streamSnapshot.pactRevision }
          : null;
    const railAnchorKey = railAnchor ? JSON.stringify(railAnchor) : null;
    const shownOutput = useMemo(
      () => phone && attended && mode === "session" ? newestPhoneOutput(streamSnapshot.rows.values()) : null,
      [phone, attended, mode, streamSnapshot.rows],
    );
    useEffect(() => {
      if (!attended || !railGateway || !railConversation) return;
      const release = ui.unread.looking(railGateway, railConversation);
      return () => {
        release();
        // Leaving a LIVE agent chat: it showed the agent's text before saved
        // history caught up, so the head read now is what was seen. Not when
        // the lane was only following saved history (that head is exact).
        if (phone || railConversation.kind !== "agent") return;
        const lane = ui.sessionStream.getSnapshot(sessionLaneKey);
        if (lane.pactRootId && !ui.sessionFollowingHistory(sessionLaneKey)) {
          ui.unread.seenAtHead(railGateway, railConversation);
        }
      };
    }, [attended, phone, phoneEpoch, railConversation, railGateway, sessionLaneKey, ui]);
    useEffect(() => {
      if (!attended || !railGateway) return;
      // Phone marks describe actual pushed text, not PACT revisions. An
      // older local page must not clear an output it has not displayed yet.
      if (phone && railConversation?.kind === "agent") {
        if (shownOutput) ui.unread.seenAtHead(railGateway, railConversation, shownOutput);
      } else if (railAnchor) ui.unread.seen(railGateway, railAnchor);
      // railAnchorKey carries the anchor's identity.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [attended, phone, phoneEpoch, railAnchorKey, railConversation, railGateway, shownOutput?.id, shownOutput?.when, ui]);

    // Channel and DM rows not stamped for the published (epoch, Gateway) pair
    // are read again, bound, once per pair: never a loop on refusal. Keyed by the
    // pair, not the epoch alone: a new authority's epoch begins while the
    // snapshot still names the retired Gateway, and an attempt against that
    // Gateway must not use up the first read once the new one is published.
    // Unstamped rows stay readable.
    // A channel with a lane re-reads for a new visit even before it shows
    // rows: switching Gateway shows the new Gateway's lane, never the old rows.
    const rowsLoaded = rows !== null || laneGateway !== null;
    const stampedVisit = rowsSource?.visit ?? null;
    const stampedGateway = rowsSource?.gateway ?? null;
    const visitNumber = currentVisit.visit;
    const visitGateway = currentVisit.gateway;
    // If a bound read failed before roster/threads recovered for the same
    // sourceEpoch, clear the completed-attempt gate when roster or threads
    // updates so the bound read can stamp rowsSource without wedging.
    useEffect(() => {
      if (rowsSource !== null || snapshot.errors.members !== undefined) return;
      if (reReadRef.current.completedAttempt !== null) {
        reReadRef.current.completedAttempt = null;
        reReadRef.current.staleRetries.clear();
        setReReadNonce((n) => n + 1);
      }
    }, [
      rowsSource,
      snapshot.errors.members,
      snapshot.members,
      snapshot.rosterEpoch,
      snapshot.sourceEpoch,
      snapshot.threads,
    ]);
    useEffect(() => {
      if (!historyBindable || visitGateway === null) return;
      if (mode === "dm" && dmCapturedRecipient && !dmCapturedVerified) return;
      const expectedGateway = linkedGatewayUrl ?? dmCapturedGatewayUrl;
      if (expectedGateway !== null && visitGateway !== expectedGateway) return;
      if (stampedVisit === visitNumber && stampedGateway === visitGateway) return;
      const attempt = JSON.stringify([visitNumber, visitGateway]);
      if (!rowsLoaded && !reReadRef.current.staleRetries.has(attempt)) return;
      if (
        reReadRef.current.completedAttempt === attempt ||
        reReadRef.current.inFlightAttempt === attempt
      ) {
        return;
      }
      void load();
    }, [
      dmCapturedGatewayUrl,
      dmCapturedRecipient,
      dmCapturedVerified,
      historyBindable,
      linkedGatewayUrl,
      load,
      mode,
      reReadNonce,
      rowsLoaded,
      stampedGateway,
      stampedVisit,
      visitGateway,
      visitNumber,
    ]);

    // A mounted lane owns a live projection even when a right-rail surface has
    // focus. `active` controls execution/navigation authority only; using it as
    // the hydration gate left the visible main transcript blank until a post
    // happened to wake another update path.
    useEffect(() => {
      void load();
      return () => {
        historyLoadRequest.current += 1;
      };
    }, [load]);

    // Thread/DM bodies use a bounded read projection invalidated by their
    // mount-time sys.message/sys.dm socket. Posting is never the refresh
    // trigger; inbound traffic updates an already-mounted lane immediately.
    // Collapse retained-message replay into one bounded history read instead
    // of one read per replayed notification.
    useEffect(() => {
      if (!target || mode === "session") return;
      const expectedGateway = linkedGatewayUrl ?? dmCapturedGatewayUrl;
      if (expectedGateway !== null) {
        if (
          snapshot.gatewayOffline ||
          status?.connected !== true ||
          status.gatewayUrl !== expectedGateway
        ) {
          return;
        }
      }
      if (mode === "dm" && dmVerification && !dmVerification.ok) {
        return;
      }
      const activeGateway = status?.gatewayUrl ?? "";
      const key = `${mode}:${target}:${viewAs ?? ""}:${expectedGateway ?? activeGateway}:${snapshot.sourceEpoch ?? 0}`;
      const previous = seenConversationRevisions.current.get(key);
      seenConversationRevisions.current.set(key, conversationRevision);
      if (previous === undefined || conversationRevision <= previous) {
        return;
      }
      const timer = window.setTimeout(() => {
        const watchedKeys =
          mode === "dm"
            ? dmOwner && dmOwner !== target
              ? [`dm:${target}`, `dm:${dmOwner}`]
              : [`dm:${target}`]
            : [`${mode}:${target}`];
        if (
          watchedKeys.some((watchedKey) =>
            ui.store.hasPendingConversationRevision?.(watchedKey),
          )
        ) {
          return;
        }
        void load(true);
      }, 16);
      return () => window.clearTimeout(timer);
    }, [
      conversationRevision,
      dmCapturedGatewayUrl,
      dmOwner,
      dmVerification,
      linkedGatewayUrl,
      load,
      mode,
      snapshot.gatewayOffline,
      snapshot.sourceEpoch,
      status?.connected,
      status?.gatewayUrl,
      target,
      ui.store,
      viewAs,
    ]);

    useEffect(() => {
      const onOpenAuthor = (event: Event) => {
        if (!(event instanceof CustomEvent) || !event.detail) return;
        const name = (event.detail as { name?: unknown }).name;
        if (typeof name === "string" && name) {
          if (typeof ui.openAgentSession === "function") {
            ui.openAgentSession(name);
          } else {
            ui.openConversation("session", name);
          }
        }
      };
      window.addEventListener("lens:nexus-open-author", onOpenAuthor);
      return () => {
        window.removeEventListener("lens:nexus-open-author", onOpenAuthor);
      };
    }, [ui]);

    const hasBeenActiveRef = useRef(active);
    const wasActiveRef = useRef(active);
    useEffect(() => {
      const wasActive = wasActiveRef.current;
      wasActiveRef.current = active;
      if (active) {
        if (
          !wasActive &&
          hasBeenActiveRef.current &&
          mode === "session" &&
          sessionAuthority &&
          sessionStoreReady &&
          !sessionUnretained &&
          !linkedSourceBlocked
        ) {
          ui.refreshSessionOnReveal?.(target, sessionAuthority);
        }
        hasBeenActiveRef.current = true;
      }
    }, [active, linkedSourceBlocked, mode, sessionAuthority, sessionStoreReady, sessionUnretained, target, ui]);

    useEffect(() => {
      if (
        !active ||
        mode !== "session" ||
        !sessionAuthority ||
        !sessionStoreReady ||
        sessionUnretained ||
        linkedSourceBlocked ||
        typeof document === "undefined"
      ) {
        return;
      }
      const onVisibilityChange = () => {
        if (document.visibilityState === "visible") {
          ui.refreshSessionOnReveal?.(target, sessionAuthority);
        }
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      return () => {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      };
    }, [active, linkedSourceBlocked, mode, sessionAuthority, sessionStoreReady, sessionUnretained, target, ui]);

    const rawWithheldQueueMessageIds = useMemo(() => {
      const ids = new Set<string>();
      if (mode !== "session") return ids;
      const trayIds = new Set<string>();
      for (const item of queueProjection?.messages ?? []) {
        if (item.commandId) trayIds.add(item.commandId);
        if (item.clientMessageId) trayIds.add(item.clientMessageId);
      }
      const canProjectOutgoing = !linkedSourceBlocked && !sessionUnretained && !viewAs;
      for (const command of streamSnapshot.queueCommands.values()) {
        // Once Nexus confirms delivery (proxy or harness transcript JSON) or
        // the command completed without nativeQueued hold, do not withhold the row.
        const confirmedByNexus = Boolean(
          command.clientMessageId &&
            isNexusDeliveryConfirmed(streamSnapshot.deliveryEvents?.get(command.clientMessageId)),
        );
        if (confirmedByNexus || (command.state === "completed" && command.nativeQueued !== true)) {
          continue;
        }
        const dismissed = ui.sessionStream.isQueueCommandDismissed(
          sessionLaneKey,
          command.localProjectionId ?? command.commandId,
        );
        if (command.state === "cancelled") {
          const interrupted =
            command.errorReason === "interrupted" ||
            (command.errorReason === undefined &&
              (command.errorCode === -32004 ||
                (typeof command.error === "string" &&
                  command.error.toLowerCase().includes("interrupt"))));
          // Only withhold explicitly dismissed non-interrupted cancelled rows;
          // an accepted prompt later rewound/cancelled must never vanish.
          if (!dismissed || interrupted) {
            continue;
          }
          ids.add(command.commandId);
          if (command.clientMessageId) ids.add(command.clientMessageId);
          continue;
        }
        // Only withhold a canonical row when the user explicitly dismissed the
        // unsent command, or when either sessionOutgoing actually projects a
        // replacement bubble or the queue tray currently displays it.
        const projectedByOutgoing =
          canProjectOutgoing &&
          Boolean(
            ui.sessionOutgoing?.hasProjected(
              sessionLaneKey,
              command.clientMessageId ?? command.commandId,
            ),
          );
        const shownInTray =
          trayIds.has(command.commandId) ||
          Boolean(command.clientMessageId && trayIds.has(command.clientMessageId));
        if (!dismissed && !projectedByOutgoing && !shownInTray) {
          continue;
        }
        ids.add(command.commandId);
        if (command.clientMessageId) ids.add(command.clientMessageId);
      }
      return ids;
    }, [
      linkedSourceBlocked,
      mode,
      outgoingRevision,
      queueProjection?.messages,
      sessionLaneKey,
      sessionUnretained,
      streamSnapshot.queueCommands,
      ui.sessionOutgoing,
      ui.sessionStream,
      viewAs,
    ]);
    const withheldQueueMessageIds = useStableValue(
      rawWithheldQueueMessageIds,
      sameStringSet,
    );

    const peerQueuedDmsVersion = useSyncExternalStore(
      ui.subscribePeerQueuedDms,
      ui.peerQueuedDmsVersion,
      ui.peerQueuedDmsVersion,
    );
    const localChatCacheVersion = useSyncExternalStore(
      ui.localChatCache?.subscribe ?? NO_LOCAL_CACHE_SUB,
      ui.localChatCache?.getVersion ?? NO_LOCAL_CACHE_VERSION,
      ui.localChatCache?.getVersion ?? NO_LOCAL_CACHE_VERSION,
    );
    const recoveryReconcileVersion = useSyncExternalStore(
      ui.subscribeRecoveryReconcile ?? NO_LOCAL_CACHE_SUB,
      ui.getRecoveryReconcileVersion ?? NO_LOCAL_CACHE_VERSION,
      ui.getRecoveryReconcileVersion ?? NO_LOCAL_CACHE_VERSION,
    );
    const prevRecoveryReconcileRef = useRef(recoveryReconcileVersion);
    useEffect(() => {
      if (recoveryReconcileVersion === prevRecoveryReconcileRef.current) return;
      prevRecoveryReconcileRef.current = recoveryReconcileVersion;
      if (mode === "dm" && target && !snapshot.gatewayOffline) {
        void load(false);
      }
    }, [load, mode, recoveryReconcileVersion, snapshot.gatewayOffline, target]);

    const localCacheGateway =
      (mode === "session" ? sessionAuthority?.gatewayUrl : null) ??
      linkedGatewayUrl ??
      dmCapturedGatewayUrl ??
      status?.gatewayUrl ??
      null;
    const localCacheScope = useMemo<LocalChatCacheScope | null>(() => {
      if (!target || viewAs) return null;
      if (mode === "session") {
        if (!sessionAuthority?.agentId || !sessionAuthority.sessionId) return null;
        return {
          mode: "session",
          target,
          agentId: sessionAuthority.agentId,
          sessionId: sessionAuthority.sessionId,
          ...(sessionAuthority.node ? { node: sessionAuthority.node } : {}),
        };
      }
      if (mode === "dm") {
        // The agent this chat was opened for, not whoever has the name now.
        const dmAgentId =
          dmCapturedAgentId ??
          laneMember?.agentId ??
          (typeof ui.memberForAgent === "function" ? ui.memberForAgent(target)?.agentId : undefined);
        return {
          mode: "dm",
          target,
          ...(dmAgentId ? { agentId: dmAgentId } : {}),
        };
      }
      return { mode: "thread", target };
    }, [dmCapturedAgentId, laneMember?.agentId, mode, sessionAuthority?.agentId, sessionAuthority?.node, sessionAuthority?.sessionId, snapshot.members, target, ui, viewAs]);

    const liveBaseRows = useMemo(
      () =>
        mode === "session"
          ? openingRows(ui, target, operator, sessionAuthority)
          : channelOutgoing.rows(outgoingScope, rows ?? []),
      [
        bridgeLiveRev,
        channelOutgoing,
        channelOutgoingVersion,
        keptClearVersion,
        outgoingRevision,
        outgoingScope,
        mode,
        operator,
        rows,
        sessionAuthority,
        swrIdentityGateway,
        swrViewerKey,
        effectiveStreamSnapshot.deliveryEvents,
        effectiveStreamSnapshot.followingHistory,
        effectiveStreamSnapshot.openRowIds,
        effectiveStreamSnapshot.queueCommands,
        effectiveStreamSnapshot.rowRevisions,
        effectiveStreamSnapshot.rows,
        effectiveStreamSnapshot.settledRowRevisions,
        target,
        ui,
      ],
    );

    // A failed saved-history read can fall back to PACT while the exact
    // session is still live. Only label the conversation as a recording
    // when it lacks that runtime or is actually following saved history.
    const liveRecordingLane = runtimeAuthorityValid && !sessionUnretained &&
      status?.connected === true && !streamSnapshot.followingHistory && !streamSnapshot.streamError &&
      laneRuntime?.active && laneRuntime.stoppedAt == null && isLivePresence(laneRuntime.presence) &&
      laneRuntime.agentId === sessionAuthority?.agentId && laneRuntime.runtimeId === sessionAuthority?.sessionId;
    const sessionLiveAuthoritative =
      mode === "session" &&
      (typeof ui.isSessionLaneLiveAuthoritative === "function"
        ? ui.isSessionLaneLiveAuthoritative(target, sessionAuthority)
        : streamSnapshot.rows.size > 0);
    // Online Gateway PACT sessions paint directly from the settled PACT + live
    // commit (showing a skeleton while cold/evicted) instead of flashing stale
    // local cache + CachedHistoryMark and replacing it. Keep local cache as
    // offline, waiting-for-roster, and PACT-error fallback.
    const sessionDiskCheckpointSuppressed =
      mode === "session" &&
      status?.connected === true &&
      !snapshot.gatewayOffline &&
      status?.recordingMode === "gateway" &&
      !loadError &&
      !waitingForRoster;
    const needsLocalCachePreview = Boolean(
      phoneCacheActive() &&
        localCacheScope &&
        localCacheGateway &&
        !linkedSourceBlocked &&
        !awaitingGenerationProof &&
        !sessionDiskCheckpointSuppressed &&
        ((mode === "session" && liveBaseRows.length === 0) ||
          (mode === "thread" && (laneSnapshot?.state ?? "empty") === "empty" && rows === null) ||
          (mode === "dm" && rows === null)),
    );
    const localCacheEntry = useMemo(() => {
      if (!needsLocalCachePreview || !localCacheScope || !localCacheGateway) return null;
      if (typeof ui.peekLocalChatCache !== "function") return null;
      return (
        ui.peekLocalChatCache(localCacheScope, localCacheGateway) ??
        (mode === "dm" && localCacheScope.agentId && !dmCapturedAgentId
          ? ui.peekLocalChatCache({ mode: "dm", target }, localCacheGateway)
          : null)
      );
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [dmCapturedAgentId, localCacheGateway, localCacheScope, localChatCacheVersion, mode, needsLocalCachePreview, target, ui]);

    useEffect(() => {
      if (
        !needsLocalCachePreview ||
        sessionDiskCheckpointSuppressed ||
        !localCacheScope ||
        !localCacheGateway ||
        localCacheEntry
      ) {
        return;
      }
      if (typeof ui.readLocalChatCache !== "function") return;
      void ui.readLocalChatCache(localCacheScope, localCacheGateway);
    }, [
      localCacheEntry,
      localCacheGateway,
      localCacheScope,
      needsLocalCachePreview,
      sessionDiskCheckpointSuppressed,
      ui,
    ]);

    const dmMemoryFallbackRows = useMemo(() => {
      if (mode !== "dm" || rows !== null || linkedSourceBlocked || awaitingGenerationProof) {
        return [];
      }
      if (typeof ui.peekDmRows !== "function") return [];
      return ui.peekDmRows(target, viewAs, localCacheGateway ?? capturedRuntimeGateway, dmCapturedAgentId ?? undefined) ?? [];
    }, [awaitingGenerationProof, capturedRuntimeGateway, dmCapturedAgentId, linkedSourceBlocked, localCacheGateway, mode, rows, target, ui, viewAs]);

    const cachedFallbackRows =
      localCacheEntry?.messages && localCacheEntry.messages.length > 0
        ? localCacheEntry.messages
        : dmMemoryFallbackRows;
    const showingCachedHistory =
      (mode === "session" &&
        ((!sessionLiveAuthoritative && (streamSnapshot.rows.size > 0 || cachedFallbackRows.length > 0)) ||
          (liveBaseRows.length === 0 && cachedFallbackRows.length > 0))) ||
      (mode === "thread" &&
        ((laneSnapshot?.state === "kept" && laneSnapshot.entries.length > 0) ||
          ((laneSnapshot?.state ?? "empty") === "empty" && rows === null && cachedFallbackRows.length > 0))) ||
      (mode === "dm" && rows === null && cachedFallbackRows.length > 0);

    // Stale-while-revalidate retention — keep the current conversation's
    // last non-empty visible rows on screen across reloads, lane re-hydrations,
    // or session re-resolves under the same viewer & Gateway, clearing immediately
    // on conversation switch, viewer/Gateway switch, unproved generation hold, or
    // an authoritative empty live response.
    const retainedVisibleRowsRef = useRef<{
      ui: NexusUi;
      mode: string;
      target: string;
      viewAs: string | undefined;
      viewerKey: string | null;
      gateway: string;
      clearVersion: number;
      rows: readonly NexusConversationRow[];
    } | null>(null);
    const prevTranscriptRowsRef = useRef<readonly NexusConversationRow[]>([]);
    const transcriptRows = useMemo(() => {
      const authoritativeEmpty =
        (mode === "thread" && laneSnapshot?.state === "live" && laneSnapshot.entries.length === 0) ||
        (mode === "dm" && fetchedRows !== null && fetchedRows.length === 0);
      const prevRetained = retainedVisibleRowsRef.current;
      const canRetain =
        !linkedSourceBlocked &&
        !sessionUnretained &&
        !awaitingGenerationProof &&
        !authoritativeEmpty &&
        prevRetained !== null &&
        prevRetained.ui === ui &&
        prevRetained.mode === mode &&
        prevRetained.target === target &&
        prevRetained.viewAs === viewAs &&
        prevRetained.clearVersion === keptClearVersion &&
        (!prevRetained.gateway || !swrIdentityGateway || prevRetained.gateway === swrIdentityGateway) &&
        (prevRetained.viewerKey === null || swrViewerKey === null || prevRetained.viewerKey === swrViewerKey);
      const primaryRows =
        liveBaseRows.length > 0
          ? liveBaseRows
          : cachedFallbackRows.length > 0
            ? cachedFallbackRows
            : [];
      const baseRows =
        primaryRows.length > 0
          ? primaryRows
          : canRetain
            ? prevRetained.rows
            : [];
      if (baseRows.length > 0 && !linkedSourceBlocked && !sessionUnretained && !awaitingGenerationProof) {
        retainedVisibleRowsRef.current = {
          ui,
          mode,
          target,
          viewAs,
          viewerKey: swrViewerKey,
          gateway: swrIdentityGateway || (canRetain ? prevRetained.gateway : ""),
          clearVersion: keptClearVersion,
          rows: baseRows,
        };
      } else if (!canRetain || authoritativeEmpty) {
        retainedVisibleRowsRef.current = null;
      }
      const canonicalRows =
        mode === "dm" ? withPeerQueuedDms(baseRows, ui, dmPeerLink) : baseRows;
      const filtered = canonicalRows.filter((row) => {
        if (!row.mine || row.deliveryStatus === "not_delivered") return true;
        const rowMessageId = row.messageId?.trim() || null;
        const rowClientId = row.clientMessageId?.trim() || null;
        if (rowMessageId && withheldQueueMessageIds.has(rowMessageId)) {
          return false;
        }
        if (rowClientId && withheldQueueMessageIds.has(rowClientId)) {
          return false;
        }
        return true;
      });
      // `sessionConversationRows` already returns `orderConversationRows(...)`.
      // Skip the redundant second sort pass when no rows were withheld on a session lane.
      const ordered =
        mode === "session" &&
        baseRows === liveBaseRows &&
        filtered.length === canonicalRows.length
          ? filtered
          : orderConversationRows(filtered);
      const stabilized = stabilizeRows(
        prevTranscriptRowsRef.current,
        ordered,
        sameConversationRow,
      );
      prevTranscriptRowsRef.current = stabilized;
      return stabilized;
    }, [
      awaitingGenerationProof,
      cachedFallbackRows,
      dmPeerLink,
      fetchedRows,
      keptClearVersion,
      laneSnapshot?.entries.length,
      laneSnapshot?.state,
      linkedSourceBlocked,
      liveBaseRows,
      mode,
      peerQueuedDmsVersion,
      sessionUnretained,
      swrIdentityGateway,
      swrViewerKey,
      target,
      ui,
      viewAs,
      withheldQueueMessageIds,
    ]);

    const gapFailed = streamSnapshot.gapFailed === true;
    const historyGaps = useMemo(() => mode === "session"
      ? { fill: (side: "above" | "below") => ui.fillGap(target, sessionAuthority, side), failed: gapFailed }
      : null, [gapFailed, mode, sessionAuthority, target, ui]);
    const auditSessionId =
      mode === "session"
        ? (sessionAuthority?.sessionId ?? laneMember?.sessionId ?? target)
        : `${mode}:${target}`;
    const auditFrameKey = useSurfaceFrameKey();
    const auditViewerId =
      auditFrameKey ??
      `${frameUnderAppHeader === false ? "side" : "main"}:${conversationIdentity?.surfaceId ?? `${mode}:${target}`}`;
    const prevShowingCachedRef = useRef(showingCachedHistory);
    useEffect(() => {
      const wasCached = prevShowingCachedRef.current;
      prevShowingCachedRef.current = showingCachedHistory;
      if (!ui.orderAuditor || transcriptRows.length === 0) return;
      const isReload = wasCached && !showingCachedHistory;
      ui.orderAuditor.observe(transcriptRows, {
        session: auditSessionId,
        viewerId: auditViewerId,
        harness: laneMember?.agent ?? null,
        deliveryEvents: streamSnapshot.deliveryEvents,
        isReload,
      });
    }, [
      auditSessionId,
      auditViewerId,
      laneMember?.agent,
      showingCachedHistory,
      streamSnapshot.deliveryEvents,
      transcriptRows,
      ui,
    ]);

    useEffect(() => {
      if (mode === "session" || !ui.orderAuditor) return;
      return () => {
        ui.orderAuditor.clear(auditSessionId, auditViewerId);
      };
    }, [auditSessionId, auditViewerId, mode, ui]);

    // The lane inbox: what Nexus delivered to this agent, out of the
    // conversation. Read state is the viewer's, kept beside the rail marks.
    // Each item carries the Gateway's creation time once dated (the
    // transcript's own times are arrival times, not message times).
    const inboxTimesVersion = useSyncExternalStore(ui.inbox.subscribe, () => ui.inbox.timesVersion, () => ui.inbox.timesVersion);
    const prevInboxItemsRef = useRef<InboxItem[]>([]);
    const inboxItems = useMemo<InboxItem[]>(
      () => {
        const next =
          mode === "session"
            ? inboxItemsFromRows(transcriptRows, "session", auditSessionId).map((item) => ({ ...item, created: ui.inbox.timeOf(item.id) }))
            : [];
        const stabilized = stabilizeRows(
          prevInboxItemsRef.current,
          next,
          sameInboxItem,
        ) as InboxItem[];
        prevInboxItemsRef.current = stabilized;
        return stabilized;
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [mode, transcriptRows, inboxTimesVersion, ui],
    );
    const laneInbox = useLaneInboxState();
    // Where each delivery arrived (filled by the contract build below) and
    // a brief "show in conversation" landing on that row.
    const inboxLandings = useRef(new Map<string, string>());
    const [inboxLanding, setInboxLanding] = useState<{ key: string; rowId: string } | null>(null);
    const inboxAgentId = mode === "session" ? sessionAuthority?.agentId ?? null : null;
    const inboxSessionId = mode === "session" ? sessionAuthority?.sessionId ?? null : null;
    const readInboxReads = useCallback(
      () => (inboxAgentId && inboxSessionId ? ui.inbox.get(inboxAgentId, inboxSessionId) : null),
      [inboxAgentId, inboxSessionId, ui],
    );
    const inboxReads = useSyncExternalStore(ui.inbox.subscribe, readInboxReads, readInboxReads);
    useEffect(() => {
      // Dated after the read state is in: the count comes first.
      if (mode !== "session" || !displayTarget || inboxReads === null) return;
      const undated = inboxItems.filter((item) => item.created === undefined && isGatewayMessageId(item.id));
      if (undated.length) {
        ui.inbox.resolveTimes(displayTarget, undated.map((item) => ({ id: item.id, sender: item.from, thread: item.thread })));
      }
    }, [displayTarget, inboxItems, inboxReads, mode, ui]);
    // Asked once per chat and source; asked again whenever the state is not
    // known under the current source (ensure is idempotent).
    useEffect(() => {
      if (inboxAgentId && inboxSessionId && inboxReads === null) ui.inbox.ensure(inboxAgentId, inboxSessionId);
    });
    // The inbox's first sight of this chat: once the lane's rows have
    // settled, the newest item is the anchor; what came before is not new.
    const inboxAnchor = anchorFor(inboxItems);
    const anchorPending = inboxReads !== null && inboxReads.anchor === null && inboxAnchor !== null;
    useEffect(() => {
      if (!anchorPending || !inboxAgentId || !inboxSessionId || !inboxAnchor) return;
      const timer = window.setTimeout(() => ui.inbox.placeAnchor(inboxAgentId, inboxSessionId, inboxAnchor), INBOX_ANCHOR_SETTLE_MS);
      return () => window.clearTimeout(timer);
    }, [anchorPending, inboxAgentId, inboxSessionId, inboxAnchor, ui]);
    const markInboxRead = useCallback((ids: string[]) => {
      if (inboxAgentId && inboxSessionId) ui.inbox.markRead(inboxAgentId, inboxSessionId, ids);
    }, [inboxAgentId, inboxSessionId, ui]);
    const dismissInboxItem = useCallback((id: string) => {
      if (inboxAgentId && inboxSessionId) ui.inbox.dismiss(inboxAgentId, inboxSessionId, id);
    }, [inboxAgentId, inboxSessionId, ui]);
    // Reply: the viewer writes to the sender or in the channel.
    const replyToInboxItem = useCallback((item: InboxItem) => {
      if (item.thread) ui.openSideChat("thread", item.thread);
      else ui.openSenderInRail(item.from);
    }, [ui]);
    // Open: where the item lives (the channel; the chat with the sender;
    // an Action Board comment's own thread).
    const openInboxItem = useCallback((item: InboxItem) => {
      const discussion = item.discussion;
      if (discussion) {
        try {
          if (isFileDiscussion(discussion)) {
            if (discussion.filePath) {
              openChatFileInRail(discussion.filePath, { commentThreadRef: discussion.threadRef });
              return;
            }
          } else if (isDecisionDiscussion(discussion)) {
            ui.ctx.nav.openSurface("lens.action-board:action-board-decision", { decisionRef: discussion.decisionRef, threadRef: discussion.threadRef });
            return;
          } else {
            ui.ctx.nav.openSurface("lens.action-board:action-board-task", { taskRef: discussion.taskRef, threadRef: discussion.threadRef });
            return;
          }
        } catch (error) {
          ui.ctx.fail("Open comment thread", error);
          return;
        }
      }
      if (item.thread) ui.openSideChat("thread", item.thread);
      else ui.openSenderInRail(item.from, target || undefined);
    }, [target, ui]);

    // References in this conversation resolve against ITS Gateway (captured,
    // else the connected one): @agent, #channel and a loaded message id.
    const referenceScope = useMemo(
      () => conversationReferenceScope({ mode, gatewayUrl: params.gatewayUrl, projectId: params.projectId, status }),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [mode, params.gatewayUrl, params.projectId, status?.connected, status?.gatewayUrl],
    );
    // The messages this conversation shows are linkable while it is mounted
    // (a channel or the operator's own DM; never a synthetic agent viewpoint).
    const loadedOwner = useMemo(() => ({}), []);
    useEffect(() => {
      const registry = loadedMessagesOf(ui);
      // Only rows read from the scope's own Gateway: after a switch from A to
      // B, A's rows stay on screen until B's read returns, never under B.
      if (
        (mode === "thread" || mode === "dm") &&
        !viewAs &&
        referenceScope?.gateway &&
        rowsGateway === referenceScope.gateway
      ) {
        registry.publish(
          loadedOwner,
          referenceScope.gateway,
          transcriptRows.flatMap((row) => (row.messageId
            ? [{ messageId: row.messageId, mode, target, from: row.author, when: row.when, text: readableMessage(row.summary?.trim() || row.body, row.mine).slice(0, 600) }]
            : [])),
        );
      } else registry.release(loadedOwner);
    }, [loadedOwner, mode, referenceScope, rowsGateway, target, transcriptRows, ui, viewAs]);
    useEffect(() => () => loadedMessagesOf(ui).release(loadedOwner), [loadedOwner, ui]);
    // A message reference opened here lands on its row (ReferenceLanding).
    const focusMessage = typeof params.focusMessage === "string" ? params.focusMessage : null;
    const focusKey = focusMessage ? `${focusMessage}#${String(params.focusLanding ?? "")}` : null;
    const focusRowKey = focusMessage
      ? transcriptRows.find((candidate) => candidate.messageId === focusMessage)?.key ?? null
      : null;
    // Opened from a card: the place where its question came up.
    const place = useChatPlace(mode === "thread" || viewAs ? null : target, sessionAuthority?.agentId ?? (typeof params.agentId === "string" ? params.agentId : null));
    const waitingQuestion = place?.question ?? null;
    const questionAt = useMemo(() => waitingQuestion ? questionRow(transcriptRows, waitingQuestion) : null, [transcriptRows, waitingQuestion]);
    const landsOnQuestion = waitingQuestion && questionAt && !(focusMessage && focusMessage === waitingQuestion.messageId);

    // Ask-user cards: from the agent's tool calls (session transcripts) and
    // from ask-user Lens commands sent as messages (any conversation).
    const interactive = useMemo(
      () => projectNexusInteractive(transcriptRows, { mode }),
      [mode, transcriptRows],
    );
    // The bound source visit. A channel or the operator's DM: only while the
    // shown rows were stamped by a bound read in THIS visit (#Nexus on
    // Gateway A and #Nexus on Gateway B share a chat id, never a source; A
    // after B is a new visit). An agent's session lane: its exact session
    // (agent and runtime session) on the visit's Gateway, whose prompt is
    // already bound to that session; a linked lane only on its own Gateway.
    const laneSession =
      mode === "session" && sessionAuthority && isAgentKind(ui.memberForAgent(target, sessionAuthority)?.kind)
        ? sessionAuthority
        : null;
    const keyFor = (
      source: { gateway: string; visit: number } | null,
      visit: ReturnType<typeof visitOf>,
    ): string | undefined => {
      if (mode === "session") {
        return laneSession && visit.gateway !== null && (linkedGatewayUrl === null ||
          sameNexus(linkedGatewayUrl, visit.gateway, snapshot.status?.localGatewayUrl))
          ? `${visit.gateway}#${visit.visit}#session:${laneSession.agentId}/${laneSession.sessionId}`
          : undefined;
      }
      return historyBindable &&
        source &&
        source.visit === visit.visit &&
        source.gateway === visit.gateway
        ? `${source.gateway}#${source.visit}`
        : undefined;
    };
    const sourceKey = keyFor(rowsSource, currentVisit);
    // A row is offered list item answers only when its exact sender is an
    // agent (and never the operator): by this visit's Gateway-bound roster in
    // a channel or DM; in a session lane, as that agent's own settled message.
    const prevProvedRowsRef = useRef<readonly NexusConversationRow[]>([]);
    const provedRows = useMemo(() => {
      let next: readonly NexusConversationRow[];
      if (!sourceKey) {
        next = transcriptRows;
      } else if (mode === "session") {
        next = transcriptRows.map((row) =>
          !row.mine &&
          row.markdownSettled === true &&
          !row.tool &&
          !row.evidence &&
          row.channel !== "reasoning" &&
          row.channel !== "compaction" &&
          row.channel !== "command" &&
          (isVerifiedSessionMessageId(row.messageId) || recordedMessageAddress(row) !== null)
            ? { ...row, boundAgent: true }
            : row,
        );
      } else if (!rowsSource || rowsSource.agents.size === 0) {
        next = transcriptRows;
      } else {
        // The proved sender's harness comes from the same bound roster, never
        // the ambient one, which may be missing or another Gateway's.
        next = transcriptRows.map((row) =>
          !row.mine && rowsSource.agents.has(row.author)
            ? { ...row, boundAgent: true, authorKind: rowsSource.agents.get(row.author) ?? row.authorKind }
            : row,
        );
      }
      const stabilized = stabilizeRows(
        prevProvedRowsRef.current,
        next,
        sameConversationRow,
      );
      prevProvedRowsRef.current = stabilized;
      return stabilized;
    }, [mode, rowsSource, sourceKey, transcriptRows]);
    // The same key from the store's epoch NOW: a tray, a click and a send
    // compare it, so a change React has not painted yet already retires them.
    const rowsSourceRef = useRef(rowsSource);
    rowsSourceRef.current = rowsSource;
    const liveSourceKey = useCallback(
      () => keyFor(rowsSourceRef.current, liveVisit()),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [historyBindable, laneSession, linkedGatewayUrl, mode, ui],
    );
    // A cached roster or a same-named successor is not a harness witness.
    const claudeGateway = currentVisit.gateway;
    const claudeRosterValid = Boolean(laneSession && sourceKey && claudeGateway &&
      (!laneSession.gatewayUrl || laneSession.gatewayUrl === claudeGateway) &&
      !snapshot.gatewayOffline && !ui.store.replacingPublishedAuthority &&
      snapshot.rosterEpoch === snapshot.sourceEpoch && rosterFromCapturedSource(snapshot, claudeGateway) &&
      laneMember?.agentId === laneSession.agentId && laneMember?.sessionId === laneSession.sessionId &&
      (!isRemoteSession || laneSession.node || remoteNodeOf(laneMember)) && !sessionUnretained);
    const exactSessionHarness = runtimeAuthorityValid && runtimeSnapshot?.phase === "ready" &&
      laneSession && runtimeSnapshot.runtime?.agentId === laneSession.agentId &&
      runtimeSnapshot.runtime.runtimeId === laneSession.sessionId
      ? runtimeSnapshot.runtime.harness : snapshot.runtimesAuthoritative ? fleetRuntime?.harness : undefined;
    const claudeSession = mode === "session" && claudeRosterValid &&
      normalizeHarnessName(exactSessionHarness ?? laneMember?.agent) === "claude";
    const operatorGateway = laneSession?.gatewayUrl ?? currentVisit.gateway;
    const operatorNode = laneSession?.node || remoteNodeOf(laneMember) || undefined;
    const operatorOwner = laneSession && operatorGateway ? { ...laneSession, gatewayUrl: operatorGateway, node: operatorNode } : null;
    // A peer can supply an exact session identity for an explicitly linked
    // local project, but never a local session folder. A peer without a node
    // cannot be keyed distinctly from a local session.
    const operatorRosterValid = Boolean(operatorGateway &&
      !snapshot.gatewayOffline && !ui.store.replacingPublishedAuthority &&
      snapshot.rosterEpoch === snapshot.sourceEpoch && rosterFromCapturedSource(snapshot, operatorGateway) &&
      laneMember?.agentId === laneSession?.agentId && laneMember?.sessionId === laneSession?.sessionId &&
      (!isRemoteSession || operatorNode) && !sessionUnretained);
    const localOperatorScope = runtimeAuthorityValid && !sessionUnretained &&
      isLocalOperatorSession(operatorOwner, laneMember);
    const localSessionFolder = localOperatorScope
      ? localOperatorSessionFolder(operatorOwner, laneMember, runtimeSnapshot
        ? runtimeSnapshot.phase === "ready" && !runtimeSnapshot.closed ? runtimeSnapshot.runtime : undefined
        : snapshot.runtimesAuthoritative ? fleetRuntime : undefined)
      : undefined;
    const contractIdentity = useMemo(
      () =>
        conversationIdentity
          ? {
              ...conversationIdentity,
              sourceKey,
              sourceKeyNow: liveSourceKey,
              ...(laneSession && sourceKey && operatorGateway && operatorRosterValid ? {
                operatorSession: {
                  kind: "linked" as const,
                  gatewayUrl: operatorGateway,
                  agentId: laneSession.agentId,
                  sessionId: laneSession.sessionId,
                  ...(operatorNode ? { node: operatorNode } : {}),
                  ...(localSessionFolder ? { localSessionFolder } : {}),
                },
                projectId: typeof params.projectId === "string" && params.projectId.trim() ? params.projectId : null,
              } : {}),
            }
          : conversationIdentity,
      [conversationIdentity, laneSession, liveSourceKey, localSessionFolder, operatorGateway, operatorNode, operatorRosterValid, params.projectId, sourceKey],
    );
    const exactRuntimeStopped = Boolean(
      mode === "session" &&
        sessionAuthority &&
        runtimeSnapshot?.phase === "ready" &&
        runtimeSnapshot.runtime &&
        runtimeSnapshot.runtime.agentId === sessionAuthority.agentId &&
        runtimeSnapshot.runtime.runtimeId === sessionAuthority.sessionId &&
        (runtimeSnapshot.runtime.active === false ||
          runtimeSnapshot.runtime.stoppedAt != null ||
          runtimeSnapshot.runtime.presence === "offline"),
    );
    // A restored transcript can still carry an open run bracket after shutdown.
    // Only a proved stop on this exact local session vetoes the working UI.
    // Do not manufacture a turn end, alter the queue, or infer idle from silence.
    const stoppedSession = Boolean(
      mode === "session" && sessionAuthority && !isRemoteSession && runtimeAuthorityValid &&
      isRosterCurrentForAuthority(snapshot) && !sessionUnretained &&
      laneMember?.agentId === sessionAuthority.agentId && laneMember.sessionId === sessionAuthority.sessionId &&
      laneMember.presence === "offline" &&
      (runtimeSnapshot?.phase === "ready" && runtimeSnapshot.runtime
        ? exactRuntimeStopped
        : snapshot.runtimesAuthoritative && (!fleetRuntime || fleetRuntime.active === false ||
          fleetRuntime.stoppedAt != null || fleetRuntime.presence === "offline")),
    );
    useEffect(() => {
      if (exactRuntimeStopped && sessionAuthority?.sessionId && !sessionAuthority.node) {
        ui.sessionStream.revokeNativeQueueForSession(sessionAuthority.sessionId);
      }
    }, [exactRuntimeStopped, sessionAuthority?.node, sessionAuthority?.sessionId, ui]);
    const queueSendNowGateway = sessionAuthority?.gatewayUrl ?? currentVisit.gateway;
    const bridgeQueue = Boolean(mode === "session" && sessionAuthority && !viewAs &&
      !linkedSourceBlocked && !sessionUnretained && !exactRuntimeStopped &&
      ui.usesBridgeQueue?.(sessionAuthority));
    const [capableLane, setCapableLane] = useState<string | null>(null);
    useEffect(() => {
      setCapableLane(null);
      if (!bridgeQueue || !sessionAuthority) return;
      return ui.watchBridgeQueue(target, sessionAuthority, ok => setCapableLane(ok ? sessionLaneKey : null));
    }, [bridgeQueue, sessionAuthority, sessionLaneKey, snapshot.sourceEpoch, target, ui]);
    const queueSendNowBlocked = mode === "session"
      ? (sendNowDisabledReason({
          connected: bridgeQueue || (status?.connected === true && !snapshot.gatewayOffline),
          bound: Boolean(sessionAuthority && queueSendNowGateway && laneMember),
          harness,
          queueAuthorityAvailable: streamSnapshot.queueAuthority.available,
          daemonAvailable: bridgeQueue ? capableLane === sessionLaneKey :
            status?.sendNowAvailable === true && status.gatewayUrl === queueSendNowGateway,
        }) ??
        (exactRuntimeStopped
          ? "Agent runtime is stopped"
          : queueProjection?.nativeQueueSummary &&
              !queueProjection.nativeQueueSummary.sending &&
              !queueProjection.nativeQueueSummary.sendNowAvailable
            ? "Waiting for the agent to accept Send now"
            : undefined))
      : undefined;
    const remoteUnreachable =
      ((mode === "session" && !linkedSourceBlocked && !sessionUnretained) ||
        (mode === "dm" && !viewAs && dmCapturedVerified)) &&
      Boolean(
        laneMember &&
          isRemoteMember(laneMember) &&
          isUnreachablePresence(laneMember.presence),
      );
    const remoteUnreachableNode = remoteUnreachable ? remoteNodeOf(laneMember) : null;
    // Approved-but-disconnected DM peers queue; only sessions and refused,
    // pending, errored or queue-less links still block the composer.
    const remoteDmQueues =
      remoteUnreachable && mode === "dm" && peerLinkQueuesDms(dmPeerLink);
    const remoteSendBlocked = remoteUnreachable && !remoteDmQueues;
    const remoteDmWaitingFor = remoteDmQueues
      ? dmPeerLink?.ownerName?.trim()
        ? `${dmPeerLink.ownerName.trim()}'s machine`
        : (remoteUnreachableNode ?? dmPeerLink?.node ?? "the remote machine")
      : null;
    const sessionHistoryAddOn = useMemo(() => {
      if (mode !== "session" || !sessionAuthority || viewAs || remoteUnreachable) {
        return undefined;
      }
      const capabilities = resolveSessionHistoryCapabilities(
        sessionModelSnapshot.acpCatalog?.historyCapabilities,
        harness,
        composerRuntimeMode,
      );
      const baseArgs = {
        agentId: sessionAuthority.agentId,
        sessionId: sessionAuthority.sessionId,
        ...(target ? { name: target } : {}),
        ...(sessionAuthority.node ? { node: sessionAuthority.node } : {}),
        ...(sessionAuthority.gatewayUrl ? { expectedGatewayUrl: sessionAuthority.gatewayUrl } : {}),
      };
      const openForkedResult = async (result: NexusHistoryRpcResult) => {
        await ui.store.refresh();
        if (!result.inPlace && result.sessionId && result.sessionId !== sessionAuthority.sessionId) {
          ui.openConversation("session", result.agentName || result.sessionId, {
            agentId: result.agentId,
            sessionId: result.sessionId,
            ...(sessionAuthority.node ? { node: sessionAuthority.node } : {}),
            ...(sessionAuthority.gatewayUrl ? { gatewayUrl: sessionAuthority.gatewayUrl } : {}),
          });
        }
      };
      return buildNexusSessionHistoryAddOn({
        capabilities,
        rows: provedRows,
        invokeFork: async ({
          messageId,
          messageOrdinal,
          nativeMessageId,
          nativeTurnId,
          mode: forkMode,
        }) => {
          const result = await ui.forkSession({
            ...baseArgs,
            ...(messageId ? { messageId } : {}),
            messageOrdinal,
            ...(nativeMessageId ? { nativeMessageId } : {}),
            ...(nativeTurnId ? { nativeTurnId } : {}),
            ...(forkMode ? { mode: forkMode } : {}),
          });
          await openForkedResult(result);
          return result;
        },
        invokeRewind: async ({
          messageId,
          messageOrdinal,
          nativeMessageId,
          nativeTurnId,
          targetPromptText,
          stepsFromNewest,
          contextOnly,
          reason,
        }) => {
          const result = await ui.rewindSession({
            ...baseArgs,
            ...(messageId ? { messageId } : {}),
            ...(messageOrdinal !== undefined ? { messageOrdinal } : {}),
            ...(nativeMessageId ? { nativeMessageId } : {}),
            ...(nativeTurnId ? { nativeTurnId } : {}),
            ...(targetPromptText ? { targetPromptText } : {}),
            ...(stepsFromNewest !== undefined ? { stepsFromNewest } : {}),
            contextOnly,
            ...(reason ? { reason } : {}),
          });
          await openForkedResult(result);
          return result;
        },
      });
    }, [
      mode,
      sessionAuthority,
      viewAs,
      remoteUnreachable,
      sessionModelSnapshot.acpCatalog?.historyCapabilities,
      harness,
      composerRuntimeMode,
      target,
      provedRows,
      ui,
    ]);
    const bridgeTurnActive =
      mode === "session" &&
      !linkedSourceBlocked &&
      !sessionUnretained &&
      typeof ui.bridgeSessionTurnActive === "function" &&
      ui.bridgeSessionTurnActive(bridgeAgentId, bridgeSessionId);
    const effectiveTurnActive =
      workerEnabled && workerChatState !== undefined
        ? workerChatState.turnActive
        : streamSnapshot.turnActive;
    const turnRunning = !stoppedSession && (effectiveTurnActive || bridgeTurnActive || (mode === "session" &&
      !linkedSourceBlocked && !sessionUnretained && status?.connected === true && !snapshot.gatewayOffline &&
      nexusReportsTurn(streamSnapshot, laneMember)));
    const answerSince = useAwaitedAnswer(
      mode === "session" && !viewAs ? ui.awaitedAnswers : undefined, sessionLaneKey,
      turnRunning || (laneMember?.presence === "busy" && laneMember.turnActive !== false),
    );
    // A provider failure can arrive after another prompt. Resolve only the
    // named input in the live lane, never the newest text or a retained view.
    const providerFailure = streamSnapshot.providerTurnFailure;
    const providerInput = () => {
      const id = providerFailure?.clientMessageId;
      if (mode !== "session" || !providerFailure || !id || viewAs || linkedSourceBlocked || sessionUnretained ||
          ui.store.getSnapshot().sourceEpoch !== snapshot.sourceEpoch ||
          ui.sessionStream.getSnapshot(sessionLaneKey).providerTurnFailure !== providerFailure) return null;
      const matches = (row: NexusConversationRow) =>
        row.mine && !row.tool && !row.channel && !row.evidence &&
        (row.clientMessageId ?? row.messageId) === id;
      const saved = ui.sessionConversationRows(target, operator, sessionAuthority).filter(matches);
      const outgoing = ui.sessionOutgoing?.project(sessionLaneKey, [], operator).filter(matches) ?? [];
      if (saved.length > 1 || outgoing.length > 1 ||
          (saved[0] && outgoing[0] && saved[0].body !== outgoing[0].body)) return null;
      const row = saved[0] ?? outgoing[0];
      if (!row?.body.trim()) return null;
      return {
        content: row.body,
        timestamp: row.when,
        outgoingKey: outgoing[0]?.key,
        attemptKey: JSON.stringify([sessionLaneKey, snapshot.sourceEpoch, id, providerFailure.ts]),
      };
    };
    const failedInput = providerInput();
    const answerAwaited = answerSince !== null;
    const recordingInterrupted = mode === "session" && !viewAs && !isRemoteSession && !linkedSourceBlocked &&
      ui.sessionRecordingInterrupted?.(bridgeAgentId, bridgeSessionId, sessionAuthority?.gatewayUrl);
    const historyWatched = mode === "session" && !viewAs && !linkedSourceBlocked && !sessionUnretained;
    useUnsavedHistoryLog({
      agent: target,
      sessionId: bridgeSessionId ?? undefined,
      messages: historyWatched
        ? ui.sessionOutgoing?.lateRecordings?.(sessionLaneKey, provedRows).join(" ") ?? ""
        : "",
      rows: historyWatched ? provedRows : NO_UNSAVED_ROWS,
    });
    const contract = useMemo(
      () => {
        const landings = new Map<string, string>();
        const built = buildNexusChatContract({
          landings,
          chatPlane: ui.ctx.chatPlane!,
          mode,
          target: displayTarget,
          ...(contractIdentity ? { identity: contractIdentity } : {}),
          operatorName: operator,
          rows: filterActiveCompactionTranscriptRows(oncePerQuestion(
            mode === "session" && !linkedSourceBlocked && !sessionUnretained && !viewAs
              ? ui.sessionOutgoing?.project(
                sessionLaneKey,
                provedRows,
                operator,
                streamSnapshot.resolvedInterruptedReplacements,
                queueProjection?.messages.length
                  ? new Set(
                      queueProjection.messages
                        .map((message) => message.clientMessageId?.trim())
                        .filter((id): id is string => Boolean(id)),
                    )
                  : undefined,
              ) ?? provedRows
              : provedRows,
            ui.askedAgain?.get(sessionLaneKey),
          )),
          ...(outgoingScope ? {
            retryOutgoing: (rowId: string) => channelOutgoing.retry(outgoingScope, rowId, rows ?? []),
            dismissOutgoing: (rowId: string) => {
              channelOutgoing.dismiss(outgoingScope, rowId);
            },
          } : mode === "session" && !viewAs && ui.sessionOutgoing ? {
            retryOutgoing: async (rowId: string) => {
              requireSendReady();
              await ui.retrySessionOutgoing(target, rowId, sessionAuthority);
            },
            dismissOutgoing: (rowId: string) => {
              ui.dismissSessionOutgoing(target, rowId, sessionAuthority);
            },
          } : {}),
          ...(threadDeleted || remoteSendBlocked ? { readOnly: true } : {}),
          ...(remoteSendBlocked
            ? {
                placeholderOverride: `Can't send: ${remoteUnreachableNode ?? "remote machine"} is unreachable. Nothing is queued.`,
              }
            : {}),
          interactive,
          membersCount: thread?.members.length,
          // Pushed activity controls the empty composer's Stop affordance,
          // not ordinary Send delivery. Local prompt acceptance must not
          // fabricate a running native turn.
          inFlight: turnRunning,
          backgroundWorkActive:
            mode === "session" && !answerAwaited &&
            (liveSubagents.length > 0 ||
              (typeof laneMember?.backgroundTasks === "number" &&
                laneMember.backgroundTasks > 0)),
          claudeSession,
          programName: programLabel(harness),
          resolveMessage: (id) => ui.resolvedMessage(id),
          ...(mode === "session" && bridgeAgentId && bridgeSessionId
            ? {
                loadFullBlock: (blockId: string) =>
                  ui.loadBridgeHistoryBlock(bridgeAgentId, bridgeSessionId, blockId),
                onVisibleTurnIdsChange: (turnIds: ReadonlySet<string>, ownerId?: string) =>
                  ui.setVisibleBridgeTurnIds(bridgeAgentId, bridgeSessionId, turnIds, ownerId),
              }
            : {}),
          ...(mode === "session"
            ? {
                pagination: {
                  hasBefore: Boolean(
                    bridgeHistoryState?.hasMore ||
                      bridgeHistoryState?.olderError ||
                      streamSnapshot.hasBefore,
                  ),
                  hasAfter: streamSnapshot.hasAfter,
                  // A detached page's bottom is not the recording's tail.
                  returnToLatest: (byHand) => ui.returnToSessionEnd(target, sessionAuthority, byHand),
                  readFurtherUp: () => ui.readFurtherUp(target, sessionAuthority),
                  heldByReader: streamSnapshot.readFurtherUp === true,
                  waitingMessages: streamSnapshot.waitingMessages,
                  // Never auto-fill while pinned once the store is already detached
                  // from the tail (`hasAfter`), after an earlier-page read failed, or
                  // when one more 80-record page would exceed FILLED_PANE_ROW_LIMIT.
                  canAutoFillBefore:
                    !streamSnapshot.hasAfter &&
                    !bridgeHistoryState?.olderError &&
                    streamSnapshot.rows.size + 80 <= FILLED_PANE_ROW_LIMIT,
                  loadingBefore: Boolean(bridgeHistoryState?.loadingOlder || streamSnapshot.loadingBefore),
                  loadBeforeError: bridgeHistoryState?.olderError ?? null,
                  retryLoadBefore:
                    bridgeAgentId && bridgeSessionId && typeof ui.retryEarlierBridgeSessionHistory === "function"
                      ? () => ui.retryEarlierBridgeSessionHistory(bridgeAgentId, bridgeSessionId)
                      : undefined,
                  loadBefore: () =>
                    ui
                      .loadEarlierSessionPage(target, sessionAuthority, { keepsEnd: true })
                      .catch(() => {
                        // loadEarlierSessionPage already logs the failure and publishes
                        // to subscribeSessionHistory (Conversation's single load-error
                        // banner); swallow here so LensMessageView never stacks a second
                        // duplicate inline banner on mobile.
                      }),
                },
              }
            : mode === "thread" && laneGateway && laneSnapshot && laneSnapshot.state !== "empty"
              ? {
                  // Older channel pages, read on scroll and held in memory.
                  pagination: {
                    hasBefore: laneSnapshot.hasBefore,
                    loadingBefore: laneSnapshot.loadingBefore,
                    loadBefore: () =>
                      ui.channelLanes.lane(laneGateway, target).loadBefore()
                        .catch((error) => ui.ctx.fail(`nexus.history_before(${target})`, error)),
                  },
                }
              : {}),
          ...(mode === "session" && queueProjection
            ? {
                redirectMode: queueProjection.redirectMode,
                queue: {
                  authority: "runtime" as const,
                  redirectMode: queueProjection.redirectMode,
                  revision: queueProjection.revision,
                  sequence: queueProjection.sequence,
                  pendingMessages: (() => {
                    const existingIds = new Set(
                      queueProjection.messages
                        .map((message) => message.clientMessageId?.trim())
                        .filter((id): id is string => Boolean(id)),
                    );
                    const pendingLocal =
                      !linkedSourceBlocked && !sessionUnretained && !viewAs
                        ? ui.sessionOutgoing?.pendingAuxMessages(
                            sessionLaneKey,
                            existingIds,
                          ) ?? []
                        : [];
                    return pendingLocal.length > 0
                      ? [...queueProjection.messages, ...pendingLocal]
                      : queueProjection.messages;
                  })(),
                  removeQueuedMessage: async (commandId: string) => {
                    try {
                      await ui.dismissQueueMessage(target, commandId, sessionAuthority);
                    } catch {
                      ui.sessionStream.setQueueActionError(
                        sessionLaneKey, commandId, "Couldn’t remove this message. It’s still here. Nothing was sent.",
                      );
                    }
                  },
                  retryQueuedMessage: (commandId: string) =>
                    ui.retryQueuedMessage(target, commandId, sessionAuthority),
                  discardQueuedMessage: (commandId: string) =>
                    ui.discardQueuedMessage(target, commandId, sessionAuthority),
                  cancelQueuedMessage: (
                    commandId: string,
                    expectedRevision?: number,
                  ) =>
                    ui.mutateQueue(
                      target,
                      "cancel",
                      {
                        commandId,
                        expectedRevision,
                      },
                      sessionAuthority,
                    ),
                  editQueuedMessage: (
                    commandId: string,
                    content: string,
                    expectedRevision?: number,
                  ) =>
                    ui.mutateQueue(
                      target,
                      "edit",
                      {
                        commandId,
                        text: content,
                        expectedRevision,
                      },
                      sessionAuthority,
                    ),
                  reorderQueuedMessages: (commandIds: string[]) =>
                    ui.mutateQueue(
                      target,
                      "reorder",
                      {
                        commandIds,
                        expectedRevisions: commandIds.map((commandId) => ({
                          commandId,
                          revision:
                            queueProjection.messages.find(
                              (message) => message.commandId === commandId,
                            )?.revision ?? 0,
                        })),
                      },
                      sessionAuthority,
                    ),
                  redirectQueuedMessage: (
                    commandId: string,
                    expectedRevision?: number,
                  ) =>
                    ui.mutateQueue(
                      target,
                      "redirect_now",
                      {
                        commandId,
                        expectedRevision,
                      },
                      sessionAuthority,
                    ),
                  sendQueuedNow: async () => {
                    if (!sessionAuthority || !queueSendNowGateway) {
                      throw new Error("This chat is not bound to one agent session");
                    }
                    await ui.sendQueuedNow(target, {
                      ...sessionAuthority,
                      gatewayUrl: queueSendNowGateway,
                    });
                  },
                  ...(queueSendNowBlocked
                    ? { sendNowDisabledReason: queueSendNowBlocked }
                    : {}),
                  ...(!exactRuntimeStopped && queueProjection.nativeQueueSummary
                    ? { nativeQueueSummary: queueProjection.nativeQueueSummary }
                    : {}),
                },
              }
            : {}),
          ...(sessionModelProfile ? { profile: sessionModelProfile } : {}),
          ...(sessionHistoryAddOn ? { history: sessionHistoryAddOn } : {}),
          ...(composerTelemetry ? { telemetry: composerTelemetry } : {}),
          ...(mode === "session" && liveSubagents.length > 0
            ? {
                subagents: {
                  items: liveSubagents,
                  onOpenBriefTasks: () => {
                    setBriefInitialTab("tasks");
                    setBrief(displayTarget);
                    setBriefFromChat(true);
                  },
                },
              }
            : {}),
          ...(composerWorkingDirectory ? { workingDirectory: composerWorkingDirectory } : {}),
          ...(composerRuntimeMode ? { runtimeMode: composerRuntimeMode } : {}),
          ...(mode === "session" && allowRemoteSessionRuntime && laneTerminalDoor?.headed
            ? {
                terminalDoor: {
                  label: laneTerminalDoor.label,
                  disabledReason: laneTerminalDoor.disabledReason,
                  onOpen: laneTerminalDoor.openTerminal,
                },
              }
            : {}),
          ...(mode === "session" && allowRemoteSessionRuntime
            ? {
                compactAction: {
                  label: "Compact",
                  disabledReason:
                    phase === "compacting" || phase === "requested"
                      ? "Compaction already in progress"
                      : phase === "uncertain"
                        ? "Compact status is unconfirmed; wait before trying again"
                        : support === "unsupported"
                          ? "This agent cannot compact from Lens"
                          : null,
                  run: () => {
                    submitCompact("/compact", {});
                  },
                },
                // D6: one pane-owned Brief route whatever the pane's
                // placement. The Brief of THIS lane's session opens in the
                // window's rail (beside the pane when the pane is itself in
                // the rail), never in place of the conversation.
                inspectBrief: () => ui.openAgentBrief(displayTarget, sessionAuthority),
              }
            : {}),
          ...(mode === "session" && !allowRemoteSessionRuntime
            ? {
                // A peer lane's Brief lives on its own machine; no local
                // stand-in opens instead.
                inspectBriefUnavailableReason: "A peer lane's Brief opens on its own machine",
              }
            : {}),
          ...((composerWorkingDirectory || draft.gathered || !allowRemoteSessionRuntime) && composerProjectScope ? { projectScope: composerProjectScope } : {}),
          ...(mode === "thread"
            ? {
                channelFooter: {
                  name: displayTarget,
                  description: null,
                },
              }
            : {}),
          ...(mode === "session" && allowRemoteSessionRuntime
            ? { commands, onCompact: submitCompact, onCompactRefused: refuseCompact }
            : {}),
          controlRequests,
          ...(mode === "session"
            ? {
                prepareSubmit: (input: ChatInput): ChatInput => ({
                  ...input,
                  clientMessageId:
                    input.clientMessageId ?? ui.createSessionMessageId(target),
                }),
              }
            : {}),
          ...(mode === "session" && allowRemoteSessionRuntime && queueProjection?.redirectMode !== "none"
            ? {
                onSteer: async (text: string) => {
                  requireSendReady();
                  const safeText = ui.prepareSessionPromptText(
                    target,
                    text,
                    sessionAuthority,
                  );
                  const clientMessageId = ui.createSessionMessageId(target);
                  try {
                    await ui.steerSession(
                      target,
                      safeText,
                      clientMessageId,
                      sessionAuthority,
                    );
                  } catch (error) {
                    ui.ctx.fail(`nexus.steer(${target})`, error);
                    // Keep the draft and make a rejected redirect explicit.
                    throw error;
                  }
                },
              }
            : {}),
          ...(mode === "session"
            ? {
                // Visible session Stop (LP11): interrupt the active turn
                // without replacement input. Agent-session lanes ONLY —
                // thread/DM never gain a wired stop.
                onStop: async () => {
                  const clientClickedAtMs = Date.now();
                  requireSendReady();
                  const clientMessageId = ui.createSessionMessageId(target);
                  try {
                    const res = await ui.interruptSession(
                      target,
                      clientMessageId,
                      sessionAuthority,
                      { clientClickedAtMs },
                    );
                    if (res?.reason === "idle") return { alreadyIdle: true };
                    return res?.interrupted ? { stopped: true } : undefined;
                  } catch (error) {
                    // Do not pop a red toast eagerly on interrupt errors — the turn may
                    // already have ended or finish within the stop window. Log raw error and let
                    // ComposerStopCoordinator settle to "Stopped" or "Didn't stop · Retry".
                    console.warn(`[lens.nexus] interrupt(${target}) error:`, error);
                    throw error;
                  }
                },
              }
            : {}),
          onSubmit: async (text, preparedClientMessageId, answersSource, mentionText, voiceContext) => {
            const voice = voiceContext ? {metadata:{origin:"voice" as const, voiceContext}} : {};
            requireSendReady();
            if (mode === "dm" && !viewAs) {
              const liveRemoteMember = resolveRemoteDmMember(
                ui,
                ui.store.getSnapshot(),
                target,
                dmCapturedRecipient,
              );
              const liveRemoteNode =
                (liveRemoteMember ? remoteNodeOf(liveRemoteMember) : null) ?? remoteUnreachableNode;
              const liveLinkQueues = peerLinkQueuesDms(
                getCachedPeerLink(
                  peerLinksGateway,
                  liveRemoteNode,
                  peerLookupScopeKey,
                ) ?? dmPeerLink,
              );
              if (
                !liveLinkQueues &&
                (remoteUnreachable ||
                  (liveRemoteMember &&
                    isRemoteMember(liveRemoteMember) &&
                    isUnreachablePresence(liveRemoteMember.presence)))
              ) {
                throw new Error(
                  remoteDmUnreachableError(
                    displayTarget,
                    remoteNodeOf(liveRemoteMember) ?? remoteUnreachableNode,
                  ),
                );
              }
            }
            if (mode === "session" && remoteUnreachable) {
              throw new Error(
                remoteDmUnreachableError(displayTarget, remoteUnreachableNode),
              );
            }
            let dmAttemptOptions: DmAttemptOptions | undefined;
            let activeDmAttempt: DmDraftAttempt | null = null;
            let dmAttemptSettled = false;
            if (mode === "dm" && dmCapturedRecipient) {
              const verification = ui.verifyCapturedDmRecipient(dmCapturedRecipient);
              if (!verification.ok) {
                throw new Error(verification.reason);
              }
              if (verification.exactRecipient) {
                const exact = verification.exactRecipient;
                const liveSnapshot = ui.store.getSnapshot();
                const liveViewer = ui.store.cacheAuthority;
                const liveOperator = ui.identityName();
                const liveSourceGeneration =
                  liveSnapshot.status?.sourceGeneration?.trim() || "";
                if (
                  !liveViewer ||
                  liveSnapshot.status?.writeAuthenticated !== true ||
                  !liveSnapshot.status.localOperatorName ||
                  !liveSnapshot.status.localOperatorProject
                ) {
                  throw new Error(
                    "Viewer authority cannot be verified; nothing was sent.",
                  );
                }
                const existing = draft.dmAttempt;
                const canReuseAttempt = Boolean(
                  existing &&
                    !existing.settled &&
                    existing.message === text &&
                    existing.gatewayUrl === exact.gatewayUrl &&
                    existing.target === exact.name &&
                    existing.agentId === exact.agentId &&
                    existing.node === (exact.node ?? "") &&
                    existing.viewer === liveViewer &&
                    existing.operator === liveOperator &&
                    existing.sourceGeneration === liveSourceGeneration,
                );
                const attempt: DmDraftAttempt = canReuseAttempt
                  ? existing!
                  : {
                      idempotencyKey: makeDmIdempotencyKey(),
                      token: ++nextDmAttemptToken,
                      message: text,
                      gatewayUrl: exact.gatewayUrl,
                      target: exact.name,
                      agentId: exact.agentId,
                      node: exact.node ?? "",
                      viewer: liveViewer,
                      operator: liveOperator,
                      sourceGeneration: liveSourceGeneration,
                      settled: false,
                      everUncertain: false,
                      pending: false,
                    };
                const preSendSnap = draft.store.getSnapshot();
                attempt.pending = true;
                activeDmAttempt = attempt;
                draft.dmAttempt = attempt;
                draft.pendingAttemptToken = attempt.token;
                draft.optimisticClear =
                  preSendSnap.text === ""
                    ? {
                        token: attempt.token,
                        textRevision: preSendSnap.textRevision,
                      }
                    : null;
                dmAttemptOptions = {
                  idempotencyKey: attempt.idempotencyKey,
                  viewer: attempt.viewer,
                  operator: attempt.operator,
                  sourceGeneration: attempt.sourceGeneration,
                  onSettlement: (outcome) => {
                    dmAttemptSettled = true;
                    settleDmAttemptAcrossSeats(ui, draft, attempt, outcome);
                  },
                };
              }
            }
            try {
            if (mode === "thread") {
              const live = ui.store.getSnapshot();
              const liveGateway = linkedGatewayUrl ?? live.status?.gatewayUrl ?? "";
              const liveThread = live.threads.find((candidate) => candidate.name === target);
              const liveThreadId = liveThread?.threadId?.trim() || null;
              if (
                (capturedThreadId &&
                  (ui.isThreadIncarnationDeleted(liveGateway, capturedThreadId) ||
                    (liveThreadId !== null && liveThreadId !== capturedThreadId))) ||
                (isThreadsCurrentForAuthority(live) && !liveThread)
              ) {
                throw new Error(`#${target} is no longer on this Gateway.`);
              }
            }
            // Answers to list items go only to the source visit they were
            // written in: the store's epoch NOW must still be it. A channel
            // post or a DM is fenced to its Gateway on the wire; a session
            // prompt is bound to its exact session.
            const liveKey = liveSourceKey();
            if (answersSource !== undefined && (liveKey === undefined || liveKey !== answersSource)) {
              throw new Error("This conversation's source changed since these answers were written; nothing was sent.");
            }
            const answersGateway =
              answersSource !== undefined && rowsSourceRef.current ? rowsSourceRef.current.gateway : null;
            if (mode === "thread" && outgoingScope && laneGateway) {
              if (answersGateway && answersGateway !== laneGateway) {
                throw new Error("This channel's source changed; nothing was sent");
              }
              return channelOutgoing.start(outgoingScope, transcriptRows.at(-1)?.key ?? null, operator, text, channelSourceIsCurrent,
                async (nonce, settle) => {
                  const notify = mentionText && afterChatAccepted(ui, "thread", target, mentionText);
                  let accepted = false;
                  await ui.send("thread", target, text, {
                    ...voice,
                    gatewayUrl: laneGateway,
                    threadAttempt: {
                      clientMessageId: nonce, expectedThreadId: capturedThreadId, sourceGeneration: outgoingGeneration,
                      settle: receipt => {
                        accepted = receipt.status === "accepted" && Boolean(receipt.messageId);
                        settle(receipt);
                      },
                    },
                  });
                  if (accepted && notify && channelSourceIsCurrent()) await notify();
                });
            }
            const usesPrompt =
              mode === "session" &&
              ui.sessionTextUsesPrompt(target, text, sessionAuthority);
            const outboundText = usesPrompt
              ? ui.prepareSessionPromptText(target, text, sessionAuthority)
              : text;
            const clientMessageId = usesPrompt
              ? (preparedClientMessageId ?? ui.createSessionMessageId(target))
              : null;
            const frozen = clientMessageId ? freezeChosenModel(clientMessageId, outboundText) : null;
            const deferredSameTextResolvedIds: string[] = [];
            if (clientMessageId && answersSource === undefined) {
              const currentRows = ui.sessionConversationRows(
                target,
                ui.identityName(),
                sessionAuthority,
              );
              // A same-text replacement still uses the original row.
              for (let i = currentRows.length - 1; i >= 0; i -= 1) {
                const candidate = currentRows[i]!;
                if (!candidate.mine || candidate.tool || candidate.channel || candidate.evidence) continue;
                const isInterrupted = candidate.deliveryStatus === "not_delivered" &&
                  (candidate.interrupted === true || candidate.deliveryReason === "Interrupted before reply");
                if (!isInterrupted || candidate.body.trim() !== text.trim()) continue;
                const rowIds = [candidate.clientMessageId, candidate.messageId]
                  .filter((id): id is string => typeof id === "string" && Boolean(id.trim()));
                if (rowIds.length && !ui.hasPendingInterruptedResend(target, rowIds, sessionAuthority)) {
                  deferredSameTextResolvedIds.push(...rowIds);
                  break;
                }
              }
            }
            if (liveKey !== undefined && liveSourceKey() !== liveKey) {
              throw new Error("This conversation's source changed before sending; nothing was sent.");
            }
            if (clientMessageId) {
              if (deferredSameTextResolvedIds.length > 0) {
                ui.registerInterruptedPromptReplacement(
                  target,
                  deferredSameTextResolvedIds,
                  clientMessageId,
                  sessionAuthority,
                );
              }
              ui.markQueueSaving(
                target,
                outboundText,
                clientMessageId,
                sessionAuthority,
              );
            }
            try {
              const notify = mentionText && mode !== "session"
                ? afterChatAccepted(ui, mode, target, mentionText, dmCapturedRecipient?.agentId)
                : undefined;
              const sendOptions = clientMessageId
                  ? {
                      clientMessageId,
                      ...(deferredSameTextResolvedIds.length ? { reuseInterruptedRow: true } : {}),
                      ...(frozen ? { modelPrompt: frozen } : {}),
                      ...(sessionAuthority ? { sessionAuthority } : {}),
                    }
                  : // A slash command still routes through this lane's own
                    // catalog and authority, never the name.
                    sessionAuthority
                    ? { sessionAuthority }
                    : mode === "dm" && dmCapturedRecipient
                      ? {
                          dmRecipient: dmCapturedRecipient,
                          ...(dmAttemptOptions ? { dmAttempt: dmAttemptOptions } : {}),
                          ...(answersGateway ? { gatewayUrl: answersGateway } : {}),
                        }
                      : // A linked thread posts only to its captured Gateway, and
                        // answers (in a channel or a DM) only to the Gateway they
                        // were written on.
                        mode === "thread" && (linkedGatewayUrl || answersGateway)
                        ? { gatewayUrl: linkedGatewayUrl ?? answersGateway! }
                        : mode === "dm" && answersGateway
                          ? { gatewayUrl: answersGateway }
                          : undefined;
              await ui.send(mode, target, outboundText, voiceContext ? {...sendOptions, ...voice} : sendOptions);
              await notify?.();
            } catch (error) {
              if (clientMessageId) {
                ui.clearInterruptedPromptReplacement(
                  target,
                  clientMessageId,
                  sessionAuthority,
                );
                ui.markQueueFailed(
                  target,
                  outboundText,
                  clientMessageId,
                  error,
                  sessionAuthority,
                );
              }
              ui.ctx.fail(`nexus.send(${target})`, error);
              // Rethrow so the composer surfaces the failure and KEEPS the
              // draft — swallowing here made failed sends (e.g. dead agent →
              // gateway intent timeout) look like silent success.
              throw error;
            }
            } finally {
              if (activeDmAttempt && !dmAttemptSettled) {
                activeDmAttempt.pending = false;
                settleDmAttemptAcrossSeats(ui, draft, activeDmAttempt, "refused");
              }
            }
          },
        });
        if (!sameStringMap(inboxLandings.current, landings)) {
          inboxLandings.current = landings;
        }
        return built;
      },
      [
        freezeChosenModel,
        mode,
        claudeSession,
        turnRunning,
        answerAwaited,
        streamSnapshot.resolvedInterruptedReplacements,
        contractIdentity,
        target,
        operator,
        provedRows,
        transcriptRows,
        threadDeleted,
        interactive,
        thread,
        queueProjection,
        outgoingRevision,
        linkedSourceBlocked,
        sessionUnretained,
        sessionLaneKey,
        viewAs,
        queueSendNowBlocked,
        queueSendNowGateway,
        sessionAuthority,
        sessionModelProfile,
        sessionHistoryAddOn,
        displayTarget,
        composerTelemetry,
        liveSubagents,
        composerWorkingDirectory,
        composerProjectScope,
        composerRuntimeMode,
        commands,
        refuseCompact,
        submitCompact,
        controlRequests,
        sessionModelSnapshot,
        load,
        ui,
        draft,
        requireSendReady,
        dmCapturedRecipient,
        linkedGatewayUrl,
        remoteUnreachable,
        remoteUnreachableNode,
        remoteSendBlocked,
        dmPeerLink,
        peerLinksGateway,
        peerLookupScopeKey,
        laneGateway,
        capturedThreadId,
        channelOutgoing,
        outgoingGeneration,
        outgoingScope,
        rows,
        laneSnapshot?.hasBefore,
        laneSnapshot?.loadingBefore,
        laneSnapshot?.state,
      ],
    );
    const transcriptPaintKey = useTranscriptPaintKey(
      conversationIdentity?.chatId ?? "",
      JSON.stringify([snapshot.sourceEpoch, snapshot.status?.sourceGeneration]),
      snapshot.status?.connected === true && !snapshot.gatewayOffline,
      transcriptRows,
    );
    // Bind the late answer to the committed composer and recheck its source before ordinary Send.
    useLayoutEffect(() => {
      const composer = contract?.core?.composer;
      if (!canSendLateAnswer || !approvalLane || !composer || composer.readonly) return;
      lateAnswerSend.current = async (text, offer) => {
        if (offer.gatewayUrl !== approvalLane.gatewayUrl || offer.agentId !== approvalLane.agentId ||
            offer.sessionId !== approvalLane.sessionId || offer.runtimeId !== approvalLane.sessionId) {
          throw new Error("This request belongs to another conversation.");
        }
        const live = ui.store.getSnapshot();
        const bridgeSendReady =
          !linkedSourceBlocked &&
          !sessionUnretained &&
          localBridgeSendForLane(approvalLane);
        if (
          live.sourceEpoch !== snapshot.sourceEpoch ||
          live.status?.gatewayUrl !== offer.gatewayUrl ||
          (!bridgeSendReady && (!live.status.connected || !live.status.writeAuthenticated || live.gatewayOffline)) ||
          (bridgeSendReady && !live.status.connected && !live.gatewayOffline) ||
          ui.store.replacingPublishedAuthority ||
          !ui.memberForAgent(target, approvalLane)
        ) {
          throw new Error("This conversation cannot send.");
        }
        await composer.submit({ text });
      };
      return () => { lateAnswerSend.current = null; };
    }, [approvalLane, canSendLateAnswer, contract, linkedSourceBlocked, localBridgeSendForLane, sessionUnretained, snapshot.sourceEpoch, target, ui]);

    const sessionBridgeSendReady =
      mode === "session" &&
      !viewAs &&
      !linkedSourceBlocked &&
      !sessionUnretained &&
      !sessionAuthority?.node &&
      Boolean(sessionAuthority?.agentId && sessionAuthority?.sessionId) &&
      typeof ui.canUseBridgeSend === "function" &&
      ui.canUseBridgeSend(sessionAuthority!.agentId, sessionAuthority!.sessionId, sessionAuthority) &&
      (typeof ui.laneSourceCurrent !== "function" || ui.laneSourceCurrent(sessionAuthority)) &&
      !ui.store.replacingPublishedAuthority &&
      Boolean(ui.memberForAgent(target, sessionAuthority));

    const elements = useMemo<InteractiveElementInstance<AskUserElementPayload>[]>(() => {
      if (!conversationIdentity || !interactive || !contract) return [];
      const host = {
        ownerLabel: displayTarget,
        // Answers go back through this conversation's own send: a session lane
        // needs its exact authority; a direct conversation or channel does not.
        ...(((status?.connected && writeAuthenticated && (mode !== "session" || sessionAuthority)) ||
              ((status?.connected || snapshot.gatewayOffline) && sessionBridgeSendReady)) &&
            !contract.core.composer.readonly
          ? { sendPrompt: async (text: string) => { await contract.core.composer.submit({ text }); } }
          : {}),
      };
      return interactive.elements.map(({ id, rowKey, askedBy, set, resolution, threads }) => {
        // A session's card is its agent's; in a direct conversation or channel, whoever asked.
        const agentName = mode === "session" || !askedBy ? displayTarget : askedBy;
        return {
          id,
          type: ASK_USER_ELEMENT_TYPE,
          ownerKey: conversationIdentity.chatId,
          rowId: rowKey,
          mode: set.mode,
          host,
          payload: { set, agentName, resolution, threads },
          announcement: `${agentName} asked ${set.questions.length === 1 ? "a question" : `${set.questions.length} questions`}.`,
        };
      });
    }, [contract, conversationIdentity, displayTarget, interactive, mode, sessionAuthority, sessionBridgeSendReady, snapshot.gatewayOffline, status?.connected, writeAuthenticated]);

    const questionEndpoint = mode === "session" && !linkedSourceBlocked && status?.connected &&
      status.gatewayUrl && sessionAuthority && !viewAs
      ? agentAttentionEndpoint(status.gatewayUrl, sessionAuthority) ?? null
      : null;

    const waitingMessagesCount = useMemo(
      () =>
        mode === "session" && !linkedSourceBlocked && compactionLive
          ? countWaitingMessagesDuringCompaction(streamSnapshot, (id) =>
              ui.sessionStream.isQueueCommandDismissed(sessionLaneKey, id),
            )
          : 0,
      [compactionLive, linkedSourceBlocked, mode, sessionLaneKey, streamSnapshot, ui],
    );

    const lifecycleResumeButtonRef = useRef<HTMLButtonElement | null>(null);
    const [forceRestartState, setForceRestartState] = useState<{
      busy: boolean;
      error: string | null;
      reasonDetail: string | null;
    } | null>(null);
    useEffect(() => {
      setForceRestartState(null);
    }, [
      sessionAuthority?.gatewayUrl,
      sessionAuthority?.agentId,
      sessionAuthority?.sessionId,
      sessionAuthority?.node,
      snapshot.sourceEpoch,
    ]);
    const [dismissedBanners, setDismissedBanners] = useState<Set<string>>(() => new Set());
    const dismissBannerKeys = useCallback((keys: readonly string[]) => {
      if (!keys.length) return;
      setDismissedBanners((prev) => {
        let changed = false;
        for (const key of keys) {
          if (!prev.has(key)) {
            changed = true;
            break;
          }
        }
        if (!changed) return prev;
        const next = new Set(prev);
        for (const key of keys) next.add(key);
        return next;
      });
    }, []);
    const clearDismissedCategory = useCallback(
      (
        laneKey: string,
        category: ConversationBannerCategory,
        keepKey?: string | null,
      ) => {
        setDismissedBanners((prev) =>
          pruneDismissedCategory(prev, laneKey, category, keepKey),
        );
      },
      [],
    );

    const signInHost = useMemo(() => signInHostFromUi(ui), [ui]);
    const [harnessLogin, setHarnessLogin] = useState<string | null>(null);
    const loginHarness = normalizeHarnessName(laneMember?.agent);
    const loginScope = mode === "session" && !isRemoteSession && writeAuthenticated &&
      status?.connected && runtimeAuthorityValid && sessionAuthority && !sessionUnretained &&
      laneMember?.agentId === sessionAuthority.agentId && laneMember.sessionId === sessionAuthority.sessionId &&
      loginHarness && signInHost && (!laneRuntime || (
        laneRuntime.agentId === sessionAuthority.agentId && laneRuntime.runtimeId === sessionAuthority.sessionId &&
        normalizeHarnessName(laneRuntime.harness) === loginHarness && laneRuntime.stoppedAt == null &&
        laneRuntime.active !== false
      ))
      ? JSON.stringify([bannerLaneKey, expectedRuntimeGateway, snapshot.sourceEpoch, status.sourceGeneration, loginHarness]) : null;
    useEffect(() => { setHarnessLogin(null); }, [loginScope]);
    // A failed turn is known from the turn itself, not from a delivery event. That a message was recorded or read
    // is often said only after it, and changes nothing about it.
    const turnFailure = streamSnapshot.turnFailure ?? null;
    const deliveries = useMemo(() => turnFailure ? new Map([...streamSnapshot.deliveryEvents].filter(([, event]) => event.state === "failed")).set("__turn_failure__", {
      kind: "turn_error", tier: "acp", state: "failed", reason: turnFailure.reason, ts: turnFailure.ts,
    }) : streamSnapshot.deliveryEvents, [streamSnapshot.deliveryEvents, turnFailure]);
    const failedTurn = useMemo(
      () => loginScope && loginHarness ? acpSignInFailure(deliveries, loginHarness) : null,
      [loginScope, loginHarness, deliveries],
    );
    const needsLogin = loginScope && (laneRuntime?.transport === "acp" || failedTurn?.tier === "acp") &&
      (failedTurn || isSignInRequiredPresence(laneRuntime?.presence) || isSignInRequiredPresence(laneMember?.presence));
    // One reason at a time, the last one: what stands between the last message and its answer.
    const stopped = useMemo(() => {
      if (mode !== "session" || linkedSourceBlocked || viewAs || !loginHarness || turnRunning) return null;
      const last = lastFailure(deliveries, loginHarness);
      const turn = last?.kind === "proxy_error"
        ? {
            status: last.status,
            errorKind: last.errorKind,
            errorCode: last.errorCode,
            quotaExhausted: last.quotaExhausted,
            retryAfterMs: last.retryAfterMs,
            resetAt: last.resetAt,
            ts: last.ts,
          }
        : {};
      const read = last && readRefusal(last.reason ?? "", false, turn);
      const counts = last && read && (read.kind !== "unknown" ||
        (last.kind === "turn_error" && last.tier === "acp"));
      // Somebody stopped it: that is no failure to report (including post-Stop network drops).
      const pressed = ui.stopPressed?.get(sessionLaneKey);
      const afterStop = pressed !== undefined && !!last && last.ts >= pressed && last.ts - pressed < 30_000;
      if (
        !counts ||
        (afterStop && last.kind === "proxy_error" && !last.quotaExhausted) ||
        (read.kind === "unknown" && saysStopped(last.reason ?? "", afterStop)) ||
        liveBaseRows.some(row => !row.mine && !row.systemLine && !row.turnFailed && row.when > last.ts)
      ) return null;
      return { key: `${last.kind}:${last.ts}`, reason: last.reason ?? "", turn, limited: read.kind === "limit" };
    }, [deliveries, linkedSourceBlocked, liveBaseRows, loginHarness, mode, sessionLaneKey, turnRunning, ui, viewAs]);
    const onFreeModel = useFreeModel(ui, loginHarness, sessionModelProfile?.activeModel?.provider ?? undefined, !!stopped?.limited);
    const heldBack: Refusal | null = needsLogin ? { kind: "account", why: signInRefusal(failedTurn?.reason ?? "") ?? "sign_in" }
      : stopped ? readRefusal(stopped.reason, onFreeModel, stopped.turn) : null;
    const refusalId = stopped?.key ?? (needsLogin ? "setup" : null);
    const used = heldBack?.kind === "limit" && heldBack.limit.free;
    // Only for this computer's own Nexus and its signed-in person: the scope is null for anybody else's agent.
    const loginKeys = useOpenCodeKeys(ui.ctx.backend, loginScope ?? "",
      !!loginScope && (!!needsLogin || used) && loginHarness === "opencode");
    const addKey = loginScope && (needsLogin || used) && loginKeys.state === "ready"
      ? () => ui.ctx.nav.openSurface("nexus", { view: "manager", section: "accounts" }, { title: "Nexus" }) : undefined;
    // The person's last message that got no answer is asked again in this same session, as often as it takes.
    const question = heldBack && sessionAuthority ? unanswered(liveBaseRows) : null;
    const askedAgain = useRef(false);
    /** The failure somebody has already answered with another try: it says nothing about that one. */
    const [askedFor, setAskedFor] = useState<string | null>(null);
    const standing = refusalId !== null && refusalId !== askedFor;
    // Whether a key was added between the last try and the refusal before it, and changed nothing.
    const keyCount = useKeyChange().count;
    const says = heldBack ? heldBack.kind === "account" ? heldBack.why : heldBack.kind : null;
    const seen = useRef<{ id: string | null; keys: number }>({ id: null, keys: keyCount });
    if (standing && seen.current.id !== refusalId) seen.current = { id: refusalId, keys: keyCount };
    const [triedWithKey, setTriedWithKey] = useState<string | null>(null);
    // A try that never left keeps its name. Once Nexus has taken one, it answers that name with its first result.
    const neverLeft = useRef<{ question: string; model: string | null; id: string } | null>(null);
    const askAgain = async (row: NexusConversationRow) => {
      if (askedAgain.current) return;
      askedAgain.current = true;
      // From here on the chat waits for this try. The refusal comes back if nothing leaves.
      setAskedFor(refusalId);
      const first = ui.firstMessage?.(target, sessionAuthority!);
      const text = first && row.body === first.text ? first.prompt : row.body;
      const model = sessionModelSnapshot.desired?.modelId ?? null;
      const kept = neverLeft.current;
      const clientMessageId = kept?.question === row.key && kept.model === model ? kept.id : ui.createSessionMessageId(target);
      neverLeft.current = { question: row.key, model, id: clientMessageId };
      try {
        requireSendReady();
        const modelPrompt = freezeChosenModel(clientMessageId, text);
        // This fails only before anything left. A lost answer leaves the message in the chat, unconfirmed, and Lens looks for it.
        await ui.send("session", target, text, {
          clientMessageId, sessionAuthority: sessionAuthority!, askedAgain: row.body, ...(modelPrompt && { modelPrompt }),
        });
        neverLeft.current = null;
        setTriedWithKey(keyCount > seen.current.keys ? says : null);
      } catch (error) {
        setAskedFor(null);
        ui.releaseSessionModelPrompt(target, clientMessageId, sessionAuthority!);
        ui.dismissSessionOutgoing(target, clientMessageId, sessionAuthority!);
        ui.ctx.fail("nexus.prompt", errorWithoutKeys(error));
      } finally {
        askedAgain.current = false;
      }
    };
    // Only a fresh Send transfers this cue. It cannot start a native turn
    // or survive a restart. Retire it even if the answer later scrolls out.
    const firstReply = draft.firstReply;
    const answerPossible = !stoppedSession && !linkedSourceBlocked && !sessionUnretained &&
      !standing && !streamSnapshot.streamError && !snapshot.gatewayOffline && loadError?.laneKey !== bannerLaneKey;
    const awaitingReply = firstReply && !firstReply.settled && answerPossible && !streamSnapshot.turnEndRevision &&
      ![...streamSnapshot.deliveryEvents.values()].some(event => event.kind === "turn_error") &&
      !liveBaseRows.some(row => row.interrupted || row.deliveryStatus === "not_delivered" || (!row.mine && !row.systemLine && !row.evidence &&
        row.authorKind !== "system" && (!row.channel || row.channel === "reasoning") && (row.tool || row.body.trim())));
    // The transcript draws its rows a moment later. Until the answer is on screen, the cue stays.
    const answerDrawn = useDeferredValue(!awaitingReply);
    useLayoutEffect(() => {
      if (firstReply && !awaitingReply) firstReply.settled = true;
    }, [firstReply, awaitingReply]);
    const awaitingAnswer = answerAwaited && answerPossible && !isSignInRequiredPresence(laneMember?.presence);
    useLayoutEffect(() => {
      if (answerAwaited && !awaitingAnswer) ui.awaitedAnswers?.retire(sessionLaneKey);
    }, [answerAwaited, awaitingAnswer, sessionLaneKey, ui]);
    // A turn the stream saw open closes one update before its verified idle.
    const awaitedSince = awaitingReply ? firstReply.when
      : awaitingAnswer && streamSnapshot.observation?.state !== "nativeOpen" ? answerSince : null;
    const loginDismissKey = needsLogin ? bannerDismissKey(
      bannerLaneKey, "harness-signin", loginScope + (failedTurn?.ts ?? "setup"),
    ) : null;
    useEffect(() => {
      clearDismissedCategory(bannerLaneKey, "harness-signin", loginDismissKey);
    }, [bannerLaneKey, clearDismissedCategory, loginDismissKey]);
    const refusalKey = needsLogin ? loginDismissKey : stopped ? bannerDismissKey(bannerLaneKey, "no-answer", stopped.key) : null;
    const answeredBefore = liveBaseRows.some(row => !row.mine && !row.systemLine && !row.turnFailed);
    // Which ways on there are is known before the sentence that names them stands there.
    const asksForKeys = loginHarness === "opencode" && !!loginScope && (!!needsLogin || used) && loginKeys.state === "reading";
    // An agent that ended before it answered cannot be asked again. That it stopped is said instead, with the way to resume it.
    const endedWithTurn = Boolean((turnFailure || (mode === "session" && unanswered(liveBaseRows))) && !isRemoteSession && sessionLifecycleAvail?.isStopped && isRosterCurrentForAuthority(snapshot));
    const refusalNotice = !asksForKeys && !stoppedSession && !endedWithTurn && heldBack && refusalKey && loginHarness && standing && !dismissedBanners.has(refusalKey) ? <RefusalNotice
        data-testid={needsLogin ? "nexus-harness-signin" : "nexus-no-answer"}
        text={sayRefusal(heldBack, { program: loginHarness, name: displayTarget, keys: !!addKey, to: "continue" }) +
          (triedWithKey && triedWithKey === says ? " Your new key has not changed that." : "")}
        onAddKey={addKey}
        onSignIn={needsLogin && !addKey ? () => setHarnessLogin(loginScope) : undefined}
        onModel={heldBack.kind === "limit" && (!sessionModelProfile || !sessionModelProfile.presentation?.readOnly)
          ? draft.store.askForModels : undefined}
        onRetry={question && streamSnapshot.observation?.state !== "unavailable" ? () => void askAgain(question) : undefined}
        other="Edit message"
        onOther={question ? () => {
          const written = draft.store.getSnapshot().text;
          draft.store.setText([question.body, written].filter(part => part.trim()).join("\n\n"));
        } : undefined}
        onDismiss={answeredBefore ? () => dismissBannerKeys([refusalKey]) : undefined}
      /> : null;

    const showLifecycleBanner = Boolean(
      mode === "session" && allowRemoteSessionRuntime &&
        !linkedSourceBlocked &&
        !sessionUnretained &&
        (sessionLifecycleDisplay || sessionLifecycleAvail?.isOperatorStopped || endedWithTurn),
    );
    const lifecycleText =
      sessionLifecycleDisplay?.detailLabel ?? (sessionLifecycleAvail?.isOperatorStopped ? "Stopped by operator"
        : heldBack?.kind === "no-connection" && loginHarness
          ? `Session stopped. ${sayRefusal(heldBack, { program: loginHarness, name: displayTarget, to: "continue" })}`
          : "Session stopped");
    const lifecycleTone = sessionLifecycleDisplay?.tone ?? "done";
    const isReconnectingLifecycleBanner = Boolean(
      sessionLifecycleOp &&
        (sessionLifecycleOp.phase === "resumed" ||
          (sessionLifecycleOp.phase === "resuming" && sessionLifecycleOp.action === "resume")),
    );
    const lifecycleDismissible =
      showLifecycleBanner &&
      (isReconnectingLifecycleBanner ||
        (!sessionLifecycleDisplay?.isActive &&
          (!sessionLifecycleAvail?.isOperatorStopped ||
            sessionLifecycleDisplay?.tone === "error" ||
            sessionLifecycleDisplay?.tone === "warn")));
    const lifecycleSignature = sessionLifecycleOp
      ? `${sessionLifecycleOp.idempotencyKey}\n${sessionLifecycleOp.phase}\n${sessionLifecycleOp.revision}\n${lifecycleText}`
      : sessionLifecycleSettled
        ? `settled\n${sessionLifecycleSettled.action}\n${sessionLifecycleSettled.incarnationId}\n${sessionLifecycleSettled.settledAt}\n${lifecycleText}`
        : lifecycleText;
    const activeLifecycleDismissKey = lifecycleDismissible
      ? bannerDismissKey(bannerLaneKey, "lifecycle", lifecycleSignature)
      : null;
    const activeRecordingDismissKey =
      mode === "session" && recordingWarning !== null
        ? bannerDismissKey(bannerLaneKey, "recording-warning", recordingWarning)
        : null;
    const activeLoadErrorDismissKey = (() => {
      if (!loadError || loadError.laneKey !== bannerLaneKey) return null;
      const formatted = formatLoadErrorBanner(loadError.message, loadError.detail);
      return bannerDismissKey(
        bannerLaneKey,
        "load-error",
        `${formatted.message}\n${formatted.detail ?? ""}`,
      );
    })();
    const activeQueueAuthorityDismissKey =
      mode === "session" && !streamSnapshot.queueAuthority.available
        ? bannerDismissKey(
            bannerLaneKey,
            "queue-authority",
            `${streamSnapshot.queueAuthority.phase ?? ""}\n${streamSnapshot.queueAuthority.error ?? ""}`,
          )
        : null;
    const activeModelRetryDismissKey =
      mode === "session" && sessionModelSnapshot.retryDraft
        ? bannerDismissKey(
            bannerLaneKey,
            "model-retry",
            `${sessionModelSnapshot.retryDraft.clientMessageId}\n${sessionModelSnapshot.retryDraft.error.message}\n${retryModelError ?? ""}`,
          )
        : null;

    // Clear dismissed keys for a category whenever its banner clears OR changes
    // to a different active signature (so A dismissed -> B visible -> A recurs
    // re-surfaces the renewed A).
    useEffect(() => {
      clearDismissedCategory(
        bannerLaneKey,
        "lifecycle",
        activeLifecycleDismissKey,
      );
    }, [activeLifecycleDismissKey, bannerLaneKey, clearDismissedCategory]);

    useEffect(() => {
      clearDismissedCategory(
        bannerLaneKey,
        "recording-warning",
        activeRecordingDismissKey,
      );
    }, [activeRecordingDismissKey, bannerLaneKey, clearDismissedCategory]);

    useEffect(() => {
      clearDismissedCategory(
        bannerLaneKey,
        "load-error",
        activeLoadErrorDismissKey,
      );
    }, [activeLoadErrorDismissKey, bannerLaneKey, clearDismissedCategory]);

    useEffect(() => {
      clearDismissedCategory(
        bannerLaneKey,
        "queue-authority",
        activeQueueAuthorityDismissKey,
      );
    }, [activeQueueAuthorityDismissKey, bannerLaneKey, clearDismissedCategory]);

    useEffect(() => {
      clearDismissedCategory(
        bannerLaneKey,
        "model-retry",
        activeModelRetryDismissKey,
      );
    }, [activeModelRetryDismissKey, bannerLaneKey, clearDismissedCategory]);

    // Silence. A silenced KIND of status banner is hidden in every
    // chat (Lens-wide record in bannerSilence.ts) and leaves a dot in this
    // frame's header; Dismiss above stays per chat. Each kind's state
    // signature decides when "Silence until it changes" ends.
    const bannerSilences = useBannerSilences();
    const bannerSilenceStore = useBannerSilenceStore();
    const silenceFrameKey = useSurfaceFrameKey();
    const recordingSilenceSignature =
      mode === "session" && recordingWarning !== null
        ? recordingPausedSignature(recordingWarning)
        : null;
    const historySilenceSignature =
      loadError && loadError.laneKey === bannerLaneKey
        ? historyOutageSignature(loadError.detail || loadError.message)
        : null;
    const queueSilenceSignature =
      mode === "session" && !streamSnapshot.queueAuthority.available
        ? liveQueueSignature(
            streamSnapshot.queueAuthority.phase,
            streamSnapshot.queueAuthority.error,
          )
        : null;
    const previousSilenceSignatures = useRef<{
      laneKey: string;
      signatures: Record<SilenceableBannerKind, string | null>;
    } | null>(null);
    useEffect(() => {
      const signatures: Record<SilenceableBannerKind, string | null> = {
        "recording-paused": recordingSilenceSignature,
        "history-outage": historySilenceSignature,
        "live-queue": queueSilenceSignature,
      };
      const previous = previousSilenceSignatures.current;
      previousSilenceSignatures.current = { laneKey: bannerLaneKey, signatures };
      // Only a change seen in the same chat ends "until it changes"; opening
      // another chat in a different state does not.
      if (!previous || previous.laneKey !== bannerLaneKey) return;
      for (const kind of Object.keys(signatures) as SilenceableBannerKind[]) {
        const before = previous.signatures[kind];
        if (before !== null && before !== signatures[kind]) {
          bannerSilenceStore.noteStateChange(kind, before, signatures[kind]);
        }
      }
    }, [bannerLaneKey, bannerSilenceStore, historySilenceSignature, queueSilenceSignature, recordingSilenceSignature]);
    const silenceNow = Date.now();
    const silencedNow = (kind: SilenceableBannerKind, signature: string | null) =>
      signature !== null && isBannerSilenced(bannerSilences, kind, signature, silenceNow);
    const recordingSilenced = silencedNow("recording-paused", recordingSilenceSignature);
    const historySilenced = silencedNow("history-outage", historySilenceSignature);
    const queueSilenced = silencedNow("live-queue", queueSilenceSignature);
    const silencedEntries: SilencedBannerEntry[] = [];
    if (recordingSilenced && recordingWarning !== null) {
      const formatted = formatRecordingWarningBanner(recordingWarning);
      silencedEntries.push({
        kind: "recording-paused",
        message: formatted.detail ? `${formatted.primary} ${formatted.detail}` : formatted.primary,
      });
    }
    if (historySilenced && loadError) {
      const formatted = formatLoadErrorBanner(loadError.message, loadError.detail);
      silencedEntries.push({
        kind: "history-outage",
        message: formatted.detail ? `${formatted.message}: ${formatted.detail}` : formatted.message,
      });
    }
    if (queueSilenced) {
      silencedEntries.push({
        kind: "live-queue",
        message: formatQueueAuthorityBanner(
          streamSnapshot.queueAuthority.phase,
          streamSnapshot.queueAuthority.error,
        ),
      });
    }
    usePublishSilencedBanners(silenceFrameKey, silencedEntries);

    const [checkingLocal, setCheckingLocal] = useState(false);
    const bootingHere = linkedGatewayUrl && isLocalGateway(linkedGatewayUrl) &&
      (snapshot.bootGateway ? normalizeGatewayUrl(linkedGatewayUrl) === snapshot.bootGateway :
        snapshot.localStarting && isLocalGateway(status?.gatewayUrl));
    // Until the restored local chat is verified, Send is a draft action only.
    // The live composer owns dispatch (including model, queue and retry policy).
    // A chat that was live in this window and whose Nexus goes away for a moment, for example to be updated, waits
    // for it in the same way. A start that failed says so itself.
    const linkedHere = linkedGatewayUrl !== null && !explicitSessionAuthority?.node && isLocalGateway(linkedGatewayUrl);
    const gone = linkedHere && status !== null && status.connected !== true &&
      nexusIsHere(status.gatewayUrl || status.offlineGatewayUrl || snapshot.bootGateway);
    useLayoutEffect(() => {
      if (linkedHere && status?.connected === true && sameNexus(status.gatewayUrl, linkedGatewayUrl)) rememberLive(ui, linkedGatewayUrl!);
    }, [linkedHere, linkedGatewayUrl, status?.connected, status?.gatewayUrl]);
    const held = draft.restoring.length > 0;
    // What it showed last goes on standing there, also when the store lets go of it together with Nexus.
    const stood = useRef<{ of: string; rows: readonly NexusConversationRow[] } | null>(null);
    const chatOf = localRestore ? `${explicitSessionAuthority!.agentId}/${explicitSessionAuthority!.sessionId}` : "";
    useLayoutEffect(() => {
      if (chatOf && sessionStoreReady && transcriptRows.length) stood.current = { of: chatOf, rows: transcriptRows };
    }, [chatOf, sessionStoreReady, transcriptRows]);
    const restarting = gone && !bootingHere && !snapshot.localFailure && !snapshot.gatewayOffline &&
      // At a start too: what was sent already goes on waiting when Nexus is up but does not answer yet.
      ((held && !snapshot.localStartEnded) || wasLive(ui, linkedGatewayUrl!));
    const restoring = localRestore && (bootingHere || restarting) && !sessionStoreReady && !snapshot.status?.connected;
    const restoringSession = useRef<NexusSessionLaneAuthority | undefined>(undefined);
    useLayoutEffect(() => {
      if (restoring) restoringSession.current = explicitSessionAuthority;
      else if (snapshot.status?.connected) restoringSession.current = undefined;
    }, [restoring, explicitSessionAuthority, snapshot.status?.connected]);
    const restoreFailed = localRestore && !restoring && !snapshot.status?.connected &&
      sameSessionAuthority(restoringSession.current, explicitSessionAuthority);
    // The copy that was kept goes on standing there, with its message box, until the fresh
    // history can take its place in one picture.
    const copyOf = localRestore ? ui.sessionLaneKey(target, explicitSessionAuthority) : null;
    const copyShown = useRef<string | null>(null);
    const copyStill = useRef<ChatStill | null>(null);
    const keepsCopy = !!localRestore && !restoring && !restoreFailed &&
      (waitingForRoster || (loadingRestore && sessionStoreReady && copyOf !== null && copyShown.current === copyOf));
    const showsCopy = !!explicitSessionAuthority && (restoring || keepsCopy);
    useLayoutEffect(() => {
      if (showsCopy) copyShown.current = copyOf;
      else if (mainRef.current && copyStill.current?.caret) {
        putCaretBack(mainRef.current, copyStill.current);
        copyStill.current.caret = null;
      }
    });
    const readyToDeliver = localRestore && sessionStoreReady && writeAuthenticated &&
      runtimeAuthorityValid && !sessionUnretained && isRosterCurrentForAuthority(snapshot) &&
      sameSessionAuthority(sessionAuthority, explicitSessionAuthority) &&
      laneMember?.agentId === explicitSessionAuthority.agentId &&
      laneMember.sessionId === explicitSessionAuthority.sessionId && !isRemoteMember(laneMember) &&
      (isLivePresence(laneMember.presence) || isStartingPresence(laneMember.presence));
    const waitingForLive = localRestore && held && !keepsCopy && sessionStoreReady &&
      !sessionUnretained && !readyToDeliver && sameSessionAuthority(sessionAuthority, explicitSessionAuthority);
    useLayoutEffect(() => {
      if (!draft.restoring.length || restoring || keepsCopy || waitingForLive) return;
      const messages = draft.restoring.splice(0);
      if (readyToDeliver && ui.store.getSnapshot() === snapshot) {
        draft.handed = messages;
        for (const row of messages) draft.store.enqueue({ text: row.body, attachments: [] });
      } else {
        // A changed source, successor session or failed boot cannot inherit Send.
        draft.store.setText([...messages.map(row => row.body), draft.store.getSnapshot().text]
          .filter(Boolean).join("\n\n"));
      }
    }, [draft, held, keepsCopy, readyToDeliver, restoring, snapshot, ui, waitingForLive]);
    if ((restoring || keepsCopy || waitingForLive || restoreFailed) && explicitSessionAuthority) {
      // The same names and references as in the live chat, or its words would change with it.
      return <ReferenceScope value={referenceScope}><MentionsContext.Provider value={mentionControl}>
        <KeptSessionPreview traceChat={traceChat} ui={ui} target={target} authority={explicitSessionAuthority}
          operator={operator} restoringDraft={draft} restoreFailed={!!restoreFailed} restarting={restarting}
          stood={restarting && stood.current?.of === chatOf ? stood.current.rows : undefined} until={keepsCopy} still={copyStill} />
      </MentionsContext.Provider></ReferenceScope>;
    }
    if (bootingHere && !status?.connected && mode !== "session") {
      return <div className="nx-main" role="status" data-lens-opening-starting="" data-lens-opening-pending="">
        <ChatTranscriptSkeleton className="lens-chat-shell-history" />
      </div>;
    }

    if (waitingForRoster && explicitSessionAuthority) {
      return <KeptSessionPreview traceChat={traceChat} ui={ui} target={target} authority={explicitSessionAuthority}
        operator={operator} />;
    }

    if (linkedGatewayUrl && linkedSourceBlocked) {
      // Whose it is, by the name of the computer. Of this one neither an address nor a name is said.
      const computer = linkedHere ? null : explicitSessionAuthority?.node || hostOf(linkedGatewayUrl);
      return (
        <div
          className="nx-main"
          data-testid="nexus-conversation"
          data-lens-opening-pending={!status && (mode !== "session" || explicitSessionAuthority) ? "" : undefined}
          data-standalone={needsAppHeaderInset ? "true" : undefined}
        >
          <div
            className="nx-banner"
            role="status"
            data-testid="nexus-linked-source-unavailable"
          >
            <span className="nx-banner-body">
              <span>
                {mode === "session" && !explicitSessionAuthority
                  ? "This linked conversation has no exact agent session. Reopen it from its project."
                  : !status
                    ? computer ? `Connecting to ${computer}…` : "Connecting to Nexus…"
                    : linkedHere && hasMobileBridge() && (!status.connected ||
                        (status.recordingMode === "bridge" && !status.localGatewayUrl))
                      ? PHONE_GATEWAY_OFF
                    : computer
                      ? `This chat runs on ${computer}, which is not connected. Connect to it to go on.`
                      : restarting
                        ? NEXUS_RESTARTS
                        : gone
                          ? "Lens couldn’t reconnect to this chat."
                          : "This chat belongs to another Nexus on this computer. Connect to that one to go on."}
              </span>
            </span>
            {gone && !restarting && <span className="nx-banner-actions">
              <button type="button" disabled={checkingLocal} onClick={async () => {
                setCheckingLocal(true);
                try { await ui.store.refresh(); } catch { /* The store reports connection errors. */ }
                finally { setCheckingLocal(false); }
              }}>{checkingLocal ? "Checking…" : "Try again"}</button>
            </span>}
          </div>
        </div>
      );
    }

    if (sessionUnretained) {
      return (
        <div
          className="nx-main"
          data-testid="nexus-conversation"
          data-standalone={needsAppHeaderInset ? "true" : undefined}
        >
          <div
            className="nx-session-gone"
            role="status"
            data-testid="nexus-session-not-retained"
          >
            <span className="nx-session-gone-text">
              This session no longer exists
            </span>
            {close ? (
              <button
                type="button"
                className="nx-session-gone-close"
                onClick={() => close()}
              >
                Close
              </button>
            ) : null}
          </div>
        </div>
      );
    }

    if (brief) {
      return (
        <div
          className="nx-main"
          data-testid="nexus-conversation-brief"
        >
          <AgentBrief
            ui={ui}
            name={brief}
            authority={sessionAuthority}
            gatewayUrl={capturedBriefGateway.current.gatewayUrl}
            initialTab={briefInitialTab}
            {...(briefFromChat
              ? {
                  backLabel: "Chat",
                  onBack: () => {
                    setBrief(null);
                    setBriefInitialTab("drilldown");
                  },
                }
              : {})}
          />
        </div>
      );
    }

    if (!contract || !conversationIdentity) {
      return (
        <div
          className="nx-main"
          data-testid="nexus-conversation"
          data-lens-opening-pending=""
          data-standalone={needsAppHeaderInset ? "true" : undefined}
        >
          <div className="nx-banner" role="status">
            <span className="nx-banner-body">
              <span>Resolving the exact Nexus session…</span>
            </span>
          </div>
        </div>
      );
    }

    type RenderableBanner = ConversationBannerCandidate &
      (
        | { kind: "dm-recipient-unavailable"; text: string }
        | {
            kind: "lifecycle";
            text: string;
            technicalDetail?: string | null;
            tone: "active" | "waiting" | "done" | "warn" | "error";
            showStop: boolean;
            showResume: boolean;
            showForceRestart: boolean;
            isReconnecting: boolean;
          }
        | { kind: "thread-deleted"; text: string }
        | { kind: "signin"; text: string }
        | { kind: "recording-warning"; primary: string; detail: string | null }
        | { kind: "load-error"; message: string; detail: string | null }
        | { kind: "queue-authority"; text: string }
        | { kind: "model-retry"; text: string }
        | { kind: "stream-error"; text: string }
      );

    const bannerCandidates: RenderableBanner[] = [];
    if (mode === "dm" && dmRecipientRefusal) {
      bannerCandidates.push({
        id: "dm-recipient-unavailable",
        kind: "dm-recipient-unavailable",
        text: dmRecipientRefusal,
        fullText: dmRecipientRefusal,
        priority: 5,
      });
    }
    if (showLifecycleBanner) {
      const canLifecycleControl = Boolean(
        sessionLifecycleAvail?.authorized &&
          typeof ui.runAgentLifecycleAction === "function" &&
          sessionAuthority,
      );
      const showStop = Boolean(
        canLifecycleControl &&
          sessionLifecycleOp &&
          isActiveLifecyclePhase(sessionLifecycleOp.phase) &&
          sessionLifecycleOp.action === "restart" &&
          sessionLifecycleAvail?.canStop,
      );
      const showResume = Boolean(
        !showStop && canLifecycleControl && sessionLifecycleAvail?.canResume,
      );
      const showForceRestart = Boolean(
        !showStop &&
          !showResume &&
          canLifecycleControl &&
          typeof ui.killAgent === "function" &&
          isBusyRestartConflict(sessionLifecycleOp),
      );
      const isStoppedResumeFallback = Boolean(
        !isReconnectingLifecycleBanner &&
          (sessionLifecycleAvail?.isOperatorStopped || showResume) &&
          activeLifecycleDismissKey &&
          dismissedBanners.has(activeLifecycleDismissKey),
      );
      const fallbackLifecycleText = sessionLifecycleAvail?.isOperatorStopped
        ? "Stopped by operator"
        : "Session stopped";
      const effectiveLifecycleText = isStoppedResumeFallback
        ? fallbackLifecycleText
        : lifecycleText;
      const effectiveLifecycleTone = isStoppedResumeFallback
        ? "done"
        : lifecycleTone;
      bannerCandidates.push({
        id: "lifecycle",
        kind: "lifecycle",
        dedupeGroup: "lifecycle",
        text: effectiveLifecycleText,
        technicalDetail: isStoppedResumeFallback ? null : (sessionLifecycleDisplay?.technicalDetail ?? null),
        tone: effectiveLifecycleTone,
        showStop,
        showResume,
        showForceRestart,
        isReconnecting: isReconnectingLifecycleBanner,
        ...(!isStoppedResumeFallback && activeLifecycleDismissKey
          ? { dismissKey: activeLifecycleDismissKey }
          : {}),
        fullText: effectiveLifecycleText,
        priority: 25,
      });
    }
    if (threadDeleted) {
      const text = `#${target} is no longer on this Gateway.`;
      bannerCandidates.push({
        id: "thread-deleted",
        kind: "thread-deleted",
        text,
        fullText: text,
        priority: 5,
      });
    }
    if (status?.connected && !writeAuthenticated && !sessionBridgeSendReady && !signInOpen) {
      const text = "Signed out — sending needs a Nexus sign-in for this gateway.";
      bannerCandidates.push({
        id: "signin",
        kind: "signin",
        text,
        fullText: text,
        priority: 5,
      });
    }
    if (recordingInterrupted) {
      const text = "Recording paused. New messages may be missing from this chat’s history.";
      bannerCandidates.push({
        id: "recording-interrupted", kind: "recording-warning", primary: text,
        detail: null, fullText: text, priority: 9,
      });
    } else if (mode === "session" && recordingWarning !== null && !recordingSilenced) {
      const formatted = formatRecordingWarningBanner(recordingWarning);
      bannerCandidates.push({
        id: "recording-warning",
        kind: "recording-warning",
        dedupeGroup: "history-recording",
        primary: formatted.primary,
        detail: formatted.detail,
        dismissKey: bannerDismissKey(bannerLaneKey, "recording-warning", recordingWarning),
        fullText: formatted.detail ? `${formatted.primary} ${formatted.detail}` : formatted.primary,
        errorDetail: recordingWarningErrorDetail(formatted),
        priority: 10,
      });
    } else if (mode === "session" && !recordingSilenced && bridgeHistoryState?.sourceNotice) {
      const noticeText = bridgeHistoryState.sourceNotice;
      const noticeKey = bridgeHistoryState.sourceNoticeKey ?? noticeText;
      bannerCandidates.push({
        id: "history-source-notice",
        kind: "recording-warning",
        dedupeGroup: "history-recording",
        primary: noticeText,
        detail: null,
        dismissKey: bannerDismissKey(bannerLaneKey, "recording-warning", noticeKey),
        fullText: noticeText,
        errorDetail: noticeText,
        priority: 12,
      });
    }
    const effectiveLoadError =
      loadError?.laneKey === bannerLaneKey
        ? loadError
        : mode === "session" && bridgeHistoryState?.walError
          ? {
              laneKey: bannerLaneKey,
              message: `Unsaved live messages warning for ${target}`,
              detail: bridgeHistoryState.walError,
            }
          : mode === "session" && bridgeHistoryState?.error && !bridgeHistoryState?.olderError
            ? {
                laneKey: bannerLaneKey,
                message: bridgeHistoryState.retrying ? bridgeHistoryState.error : `Could not load history for ${target}`,
                detail: bridgeHistoryState.retrying ? null : bridgeHistoryState.error,
              }
            : null;
    if (effectiveLoadError && !historySilenced) {
      const formatted = formatLoadErrorBanner(effectiveLoadError.message, effectiveLoadError.detail);
      bannerCandidates.push({
        id: "load-error",
        kind: "load-error",
        dedupeGroup: "history-recording",
        message: formatted.message,
        detail: formatted.detail,
        dismissKey: bannerDismissKey(
          bannerLaneKey,
          "load-error",
          `${formatted.message}\n${formatted.detail ?? ""}`,
        ),
        fullText: formatted.detail ? `${formatted.message} ${formatted.detail}` : formatted.message,
        errorDetail: formatted.detail ?? formatted.message,
        priority: 30,
      });
    }
    if (mode === "session" && !streamSnapshot.queueAuthority.available && !queueSilenced) {
      // Fail-loud queue-authority affordance (Gateway wire contract):
      // while the daemon's queue stream is degraded, queued sends and
      // queue chips may be stale — the human must see that, and the
      // banner clears automatically only on an explicit restore
      // (queue.restored / legacy snapshot), never silently (explicit user
      // dismissal hides the current degradation until it changes or restores).
      const text = formatQueueAuthorityBanner(
        streamSnapshot.queueAuthority.phase,
        streamSnapshot.queueAuthority.error,
      );
      bannerCandidates.push({
        id: "queue-authority",
        kind: "queue-authority",
        dedupeGroup: "queue-authority",
        text,
        dismissKey: bannerDismissKey(
          bannerLaneKey,
          "queue-authority",
          `${streamSnapshot.queueAuthority.phase ?? ""}\n${streamSnapshot.queueAuthority.error ?? ""}`,
        ),
        fullText: text,
        errorDetail: streamSnapshot.queueAuthority.error ?? null,
        priority: 20,
      });
    }
    if (mode === "session" && sessionModelSnapshot.retryDraft) {
      const text = formatModelRetryBanner(
        sessionModelSnapshot.retryDraft.error.message,
        retryModelError,
      );
      bannerCandidates.push({
        id: "model-retry",
        kind: "model-retry",
        dedupeGroup: "model-retry",
        text,
        dismissKey: bannerDismissKey(
          bannerLaneKey,
          "model-retry",
          `${sessionModelSnapshot.retryDraft.clientMessageId}\n${sessionModelSnapshot.retryDraft.error.message}\n${retryModelError ?? ""}`,
        ),
        fullText: text,
        errorDetail: retryModelError?.trim() || sessionModelSnapshot.retryDraft.error.message,
        priority: 30,
      });
    }

    if (mode === "session" && streamSnapshot.streamError) {
      const text = formatStreamErrorBanner(streamSnapshot.streamError.closeReason);
      bannerCandidates.push({
        id: "stream-error",
        kind: "stream-error",
        dedupeGroup: "stream-error",
        text,
        dismissKey: bannerDismissKey(bannerLaneKey, "stream-error", text),
        fullText: text,
        errorDetail: streamSnapshot.streamError.closeReason,
        priority: 15,
      });
    }

    const visibleBanners = resolveConversationBanners(bannerCandidates, dismissedBanners);
    // Show the Obsidian Void message-row skeleton while an uncached or evicted
    // online chat hydrates, then reveal settled rows in one paint with a soft
    // fade (never flashing empty "Start with an instruction." or stale cache).
    const waitingForHistory = loadingRestore && !transcriptRows.length;
    const showTranscriptSkeleton = waitingForHistory ||
      transcriptRows.length === 0 &&
      !linkedSourceBlocked &&
      !sessionUnretained &&
      !awaitingGenerationProof &&
      !waitingForRoster &&
      !snapshot.gatewayOffline &&
      status?.connected === true &&
      loadError?.laneKey !== bannerLaneKey &&
      (mode === "session"
        ? Boolean(sessionAuthority) && sessionStoreReady && !sessionHydrated && bridgeHistoryState?.status !== "ready"
        : mode === "thread"
          ? fetchedRows === null && laneSnapshot?.state !== "live"
          : fetchedRows === null && !dmRecipientRefusal);

    // ONE chrome header layer: the app-header carries the title. The channel
    // hero is TRANSCRIPT content (the channel_intro row) — never a pinned
    // overlay, so it scrolls away with history exactly like the wire.
    return (
      <div className="nx-main" data-testid="nexus-conversation" ref={attachMain}
        onBlurCapture={saveCaret} onSelectCapture={saveCaret} onInputCapture={saveCaret}
        data-lens-opening-starting={waitingForHistory ? "" : undefined}
        data-lens-opening-pending={!snapshot.gatewayOffline && loadError?.laneKey !== bannerLaneKey &&
          (!status || awaitingGenerationProof || waitingForHistory) ? "" : undefined}>
        {loginScope && harnessLogin === loginScope && signInHost && loginHarness && sessionAuthority && (
          <AccountSignInDialog
            host={signInHost}
            target={{ harness: loginHarness, preselectedAgentId: sessionAuthority.agentId }}
            onClose={() => setHarnessLogin(null)}
            onSignedIn={() => {
              if (loginDismissKey) dismissBannerKeys([loginDismissKey]);
              void ui.store.refresh();
            }}
          />
        )}
        {signInOpen ? (
          <Wizard ui={ui} onDismiss={() => setSignInOpen(false)} />
        ) : null}
        <InteractiveElementsProvider
          key={conversationIdentity.chatId}
          ownerKey={conversationIdentity.chatId}
          elements={elements}
        >
          {questionEndpoint && elements.map(question =>
            <LaneQuestionStatus key={question.id} endpointId={questionEndpoint} question={question} />
          )}
          <ReferenceScope value={referenceScope}>
            <ReferenceLanding landingKey={focusKey} rowKey={focusRowKey} container={mainRef} />
            <ReferenceLanding landingKey={landsOnQuestion ? `question#${place!.landing}` : null} rowKey={landsOnQuestion ? questionAt.key : null} container={mainRef} />
            {questionAt && !place!.settled && (questionAt.sure || waitingQuestion?.title) && <WaitingHere at={questionAt} title={waitingQuestion?.title} />}
            <ReferenceLanding landingKey={inboxLanding?.key ?? null} rowKey={inboxLanding?.rowId ?? null} container={mainRef} />
            <ConversationReplies
              rows={transcriptRows}
              brief={!linkedSourceBlocked && !threadDeleted && !viewAs && laneGateway && capturedThreadId
                ? () => ui.openThreadBrief(target, laneGateway, capturedThreadId)
                : undefined}
              land={rowId => setInboxLanding({key: rowId + "#" + Date.now(), rowId})}
            >
            <MentionsContext.Provider value={mentionControl}>
            {traceChat && !showTranscriptSkeleton && contract.core.transcript.rows.length > 0 && <FirstTranscriptRows />}
            <HistoryGaps.Provider value={historyGaps}>
            <SessionPreview ui={ui} chatId={contract.core.identity.chatId} lane={
              mode === "session" && sessionAuthority && !viewAs && !sessionUnretained &&
              !linkedSourceBlocked && !awaitingGenerationProof && !snapshot.gatewayOffline &&
              !streamSnapshot.hasAfter && !streamSnapshot.streamError
                ? sessionLaneKey : null
            }>
            <ChatPanel
              contract={contract}
              surfaceId={conversationIdentity.surfaceId}
              className={mode === "session" ? "nx-chat-plane nx-session-chat" : "nx-chat-plane"}
              data-opening-exchange={firstReply ? answerDrawn ? "drawn" : "awaiting" : undefined}
              topChromeInsetPx={needsAppHeaderInset ? undefined : 0}
              transcriptAlreadyVisible={draft.gathered}
              stillSeenAs={chatStillView({
                viewer: ui.store.cacheAuthority, gateway: swrIdentityGateway || capturedRuntimeGateway, mode, lane: sessionLaneKey, viewAs,
                clearVersion: keptClearVersion, withheld: linkedSourceBlocked || sessionUnretained || awaitingGenerationProof || threadDeleted,
              })}
              transcriptStill={copyOf !== null && copyShown.current === copyOf && copyStill.current ? copyStill : undefined}
              transcriptRefreshPending={draft.handed.some(sent => !transcriptRows.some(row =>
                  row.mine && row.when >= sent.when && row.body.trim() === sent.body.trim())) ||
                mode === "session" && !visitHydrated &&
                !snapshot.gatewayOffline && status?.recordingMode === "gateway" &&
                !!sessionAuthority && sessionStoreReady && !sessionUnretained &&
                !linkedSourceBlocked && loadError?.laneKey !== bannerLaneKey}
              transcriptPaintKey={transcriptRows.length ? transcriptPaintKey : undefined}
              transcriptReady={!showTranscriptSkeleton && !(coldRestore && !transcriptRows.length)}
              transcriptFallback={
                showTranscriptSkeleton ? (
                  <ChatTranscriptSkeleton className="lens-chat-shell-history" />
                ) : undefined
              }
              // & conversation banners and the compacting strip sit in
              // ChatPanel's header slot, pinned directly under the app's floating
              // header; their measured height joins the transcript's top occlusion
              // so banners are never clipped behind the header.
              header={
                <>
                  <div className="nx-conversation-banners" data-testid="nexus-conversation-banners">
                    <ForceRestartConfirmDialog
                      open={Boolean(forceRestartState && sessionAuthority)}
                      agentName={displayTarget}
                      sessionId={sessionAuthority?.sessionId ?? ""}
                      reasonDetail={forceRestartState?.reasonDetail ?? null}
                      busy={Boolean(forceRestartState?.busy)}
                      error={forceRestartState?.error ?? null}
                      onCancel={() => {
                        if (!forceRestartState?.busy) setForceRestartState(null);
                      }}
                      onConfirm={() => {
                        if (
                          !sessionAuthority ||
                          !forceRestartState ||
                          forceRestartState.busy ||
                          typeof ui.killAgent !== "function" ||
                          typeof ui.runAgentLifecycleAction !== "function"
                        ) {
                          return;
                        }
                        const targetMember = laneMember ?? {
                          agentId: sessionAuthority.agentId,
                          sessionId: sessionAuthority.sessionId,
                          kind: "agent",
                          agent: "agent",
                          name: displayTarget,
                          ...(sessionAuthority.node ? { node: sessionAuthority.node } : {}),
                        };
                        const source = laneMember
                          ? agentLifecycleSource(laneMember)
                          : sessionAuthority.agentId || displayTarget;
                        const target = {
                          gatewayUrl:
                            sessionAuthority.gatewayUrl ?? snapshot.status?.gatewayUrl ?? "",
                          agentId: sessionAuthority.agentId,
                          sessionId: sessionAuthority.sessionId,
                          ...(sessionAuthority.node ? { node: sessionAuthority.node } : {}),
                        };
                        setForceRestartState({
                          ...forceRestartState,
                          busy: true,
                          error: null,
                        });
                        void forceRestartAgentSession({
                          killAgent: ui.killAgent.bind(ui),
                          runAgentLifecycleAction: (_target, action) =>
                            ui.runAgentLifecycleAction(targetMember, action),
                          source,
                          target,
                          agentName: displayTarget,
                        })
                          .then(() => {
                            setForceRestartState(null);
                          })
                          .catch((error: unknown) => {
                            const msg = humanErrorMessage(error, "Could not restart agent.");
                            setForceRestartState((prev) =>
                              prev ? { ...prev, busy: false, error: msg } : null,
                            );
                          });
                      }}
                    />
                    {!snapshot.gatewayOffline &&
                    snapshot.status?.connected &&
                    snapshot.gatewayPushUnsupported ? (
                      <GatewayPushUnsupportedBanner />
                    ) : null}
                    {mode === "session" &&
                    !linkedSourceBlocked &&
                    !sessionUnretained &&
                    isErroredPresence(laneMember?.presence) ? (
                      <div
                        className="nx-banner"
                        role="alert"
                        data-tone="error"
                        data-testid="nexus-agent-errored-banner"
                      >
                        <span className="nx-banner-body">
                          {laneMember?.currentWork?.trim()
                            ? `${displayTarget} failed to start: ${laneMember.currentWork.trim()}`
                            : `${displayTarget} failed to start.`}
                        </span>
                      </div>
                    ) : null}
                    {showingCachedHistory ? (
                      <CachedHistoryMark
                        reconnecting={Boolean(snapshot.gatewayOffline || status?.connected === false)}
                      />
                    ) : historyFromRecording && !liveRecordingLane ? (
                      <RecordingHistoryMark />
                    ) : null}
                    {remoteDmQueues ? (
                      <div
                        className="nx-banner nx-remote-unreachable-banner"
                        role="status"
                        data-tone="quiet"
                        data-testid="nexus-remote-dm-queue-banner"
                      >
                        <span className="nx-banner-body">
                          {`${displayTarget} is offline. Messages you send now wait for ${remoteDmWaitingFor} and deliver when it reconnects.`}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            openMachineInSettingsCommand(ui, remoteUnreachableNode)
                          }
                        >
                          Machines
                        </button>
                      </div>
                    ) : remoteUnreachable ? (
                      <div
                        className="nx-banner nx-remote-unreachable-banner"
                        role="status"
                        data-testid="nexus-remote-unreachable-banner"
                      >
                        <span className="nx-banner-body">
                          {remoteUnreachableNode ? (
                            <span>
                              <button
                                type="button"
                                className="nx-machine-link"
                                data-testid="nexus-remote-unreachable-machine-link"
                                onClick={() =>
                                  openMachineInSettingsCommand(ui, remoteUnreachableNode)
                                }
                              >
                                {remoteMachineUnreachableLabel(remoteUnreachableNode)}
                              </button>
                              {mode === "dm"
                                ? ". Nothing is queued; try again when it reconnects."
                                : " — this is what was loaded before it dropped."}
                            </span>
                          ) : mode === "dm" ? (
                            remoteDmUnreachableBannerText(displayTarget, remoteUnreachableNode)
                          ) : (
                            "Remote computer can't be reached — this is what was loaded before it dropped."
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            openMachineInSettingsCommand(ui, remoteUnreachableNode)
                          }
                        >
                          Machines
                        </button>
                      </div>
                    ) : null}
                    {visibleBanners.map(({ banner, dismissKeys }) => {
                      switch (banner.kind) {
                        case "lifecycle":
                          return (
                            <div
                              key={banner.id}
                              className="nx-banner nx-session-lifecycle-banner"
                              data-tone={banner.tone}
                              role={banner.tone === "error" ? "alert" : "status"}
                              data-testid="nexus-session-lifecycle-banner"
                            >
                              <span className="nx-banner-body">
                                <span>{banner.text}</span>
                                <ErrorDetails detail={banner.technicalDetail} />
                              </span>
                              {banner.showStop || banner.showResume || banner.showForceRestart || dismissKeys.length > 0 ? (
                                <span className="nx-banner-actions">
                                  {banner.showStop && sessionAuthority && typeof ui.runAgentLifecycleAction === "function" ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const targetMember = laneMember ?? {
                                          agentId: sessionAuthority.agentId,
                                          sessionId: sessionAuthority.sessionId,
                                          kind: "agent",
                                          agent: "agent",
                                          name: displayTarget,
                                        };
                                        void ui
                                          .runAgentLifecycleAction(targetMember, "stop")
                                          .catch(() => undefined);
                                      }}
                                    >
                                      Stop
                                    </button>
                                  ) : banner.showResume && sessionAuthority && typeof ui.runAgentLifecycleAction === "function" ? (
                                    <button
                                      ref={lifecycleResumeButtonRef}
                                      type="button"
                                      onClick={() => {
                                        const targetMember = laneMember ?? {
                                          agentId: sessionAuthority.agentId,
                                          sessionId: sessionAuthority.sessionId,
                                          kind: "agent",
                                          agent: "agent",
                                          name: displayTarget,
                                        };
                                        void ui
                                          .runAgentLifecycleAction(targetMember, "resume")
                                          .catch(() => undefined);
                                      }}
                                    >
                                      Resume
                                    </button>
                                  ) : banner.showForceRestart && sessionAuthority && typeof ui.killAgent === "function" && typeof ui.runAgentLifecycleAction === "function" ? (
                                    <button
                                      type="button"
                                      data-testid="nexus-lifecycle-force-restart-btn"
                                      onClick={() => {
                                        const detail =
                                          lifecycleReasonLabel(sessionLifecycleOp?.reason) ??
                                          sessionLifecycleOp?.error ??
                                          null;
                                        setForceRestartState({
                                          busy: false,
                                          error: null,
                                          reasonDetail: detail,
                                        });
                                      }}
                                    >
                                      Restart now?
                                    </button>
                                  ) : null}
                                  {dismissKeys.length > 0 ? (
                                    <button
                                      type="button"
                                      title={banner.isReconnecting ? "Dismiss" : undefined}
                                      aria-label={
                                        banner.tone === "error"
                                          ? "Dismiss lifecycle error"
                                          : "Dismiss lifecycle notice"
                                      }
                                      onClick={(event) => {
                                        const restoreFocusToResume =
                                          !banner.isReconnecting &&
                                          document.activeElement === event.currentTarget &&
                                          Boolean(banner.showResume);
                                        dismissBannerKeys(dismissKeys);
                                        if (
                                          banner.isReconnecting &&
                                          !sessionLifecycleAvail?.isOperatorStopped &&
                                          expectedRuntimeGateway &&
                                          sessionAuthority
                                        ) {
                                          ui.agentLifecycle?.clearOperation(
                                            expectedRuntimeGateway,
                                            sessionAuthority.agentId,
                                            sessionAuthority.sessionId,
                                            sessionAuthority.node,
                                          );
                                        }
                                        if (restoreFocusToResume) {
                                          lifecycleResumeButtonRef.current?.focus();
                                        }
                                      }}
                                    >
                                      {banner.isReconnecting ? "\u00d7" : "Dismiss"}
                                    </button>
                                  ) : null}
                                </span>
                              ) : null}
                            </div>
                          );
                        case "dm-recipient-unavailable":
                          return (
                            <div
                              key={banner.id}
                              className="nx-banner"
                              role="alert"
                              data-testid="nexus-dm-recipient-unavailable"
                            >
                              {banner.text}
                            </div>
                          );
                        case "thread-deleted":
                          return (
                            <div
                              key={banner.id}
                              className="nx-banner"
                              role="status"
                              data-testid="nexus-thread-deleted"
                            >
                              <span className="nx-banner-body">
                                <span>{banner.text}</span>
                              </span>
                            </div>
                          );
                        case "signin":
                          return (
                            <div
                              key={banner.id}
                              className="nx-banner"
                              role="status"
                              data-testid="nexus-signin"
                            >
                              <span className="nx-banner-body">
                                <span>{banner.text}</span>
                              </span>
                              <span className="nx-banner-actions">
                                <button type="button" onClick={() => setSignInOpen(true)}>
                                  Sign in
                                </button>
                              </span>
                            </div>
                          );
                        case "recording-warning":
                          if (banner.id === "recording-interrupted") {
                            return <div key={banner.id} className="nx-banner" role="status" data-testid="recording-warning-banner">
                              <span className="nx-banner-body">{banner.primary}</span>
                            </div>;
                          }
                          return (
                            <div
                              key={banner.id}
                              className="nx-banner"
                              role="status"
                              data-testid="recording-warning-banner"
                            >
                              <span className="nx-banner-body">
                                <span>{banner.primary}</span>
                                {banner.detail ? <span>{banner.detail}</span> : null}
                              </span>
                              <span className="nx-banner-actions">
                                {recordingSilenceSignature !== null ? (
                                  <SilenceBannerMenu kind="recording-paused" signature={recordingSilenceSignature} />
                                ) : null}
                                <button
                                  type="button"
                                  aria-label="Dismiss recording warning"
                                  onClick={() => dismissBannerKeys(dismissKeys)}
                                >
                                  Dismiss
                                </button>
                              </span>
                            </div>
                          );
                        case "load-error": {
                          const retryUnavailable =
                            Boolean(bridgeHistoryState?.error) &&
                            typeof ui.bridgeSessionHistoryRetryable === "function" &&
                            !ui.bridgeSessionHistoryRetryable(bridgeAgentId, bridgeSessionId);
                          return (
                            <div
                              key={banner.id}
                              className="nx-conversation-error"
                              role="alert"
                              data-bridge-wal-error={bridgeHistoryState?.walError ? "true" : undefined}
                            >
                              <span className="nx-banner-body">
                                <span>{banner.message}</span>
                                {banner.detail ? (
                                  <span className="nx-conversation-error-detail">
                                    {banner.detail}
                                  </span>
                                ) : null}
                              </span>
                              <span className="nx-banner-actions">
                                {mode === "session" ? (
                                  <button
                                    type="button"
                                    disabled={retryUnavailable}
                                    title={retryUnavailable ? "Reconnect to try again" : undefined}
                                    onClick={() => {
                                      clearDismissedCategory(bannerLaneKey, "load-error");
                                      if (bridgeHistoryState?.error && typeof ui.retryBridgeSessionHistory === "function") {
                                        void ui.retryBridgeSessionHistory(bridgeAgentId, bridgeSessionId);
                                      } else {
                                        void load();
                                      }
                                    }}
                                  >
                                    {bridgeHistoryState?.error
                                      ? retryUnavailable
                                        ? "Reconnect to try again"
                                        : "Try again"
                                      : "Retry history"}
                                  </button>
                                ) : null}
                                {historySilenceSignature !== null ? (
                                  <SilenceBannerMenu kind="history-outage" signature={historySilenceSignature} />
                                ) : null}
                                <button
                                  type="button"
                                  aria-label="Dismiss error"
                                  onClick={() => dismissBannerKeys(dismissKeys)}
                                >
                                  Dismiss
                                </button>
                              </span>
                            </div>
                          );
                        }
                        case "queue-authority":
                          return (
                            <div
                              key={banner.id}
                              className="nx-banner"
                              role="alert"
                              data-testid="queue-authority-banner"
                            >
                              <span className="nx-banner-body">
                                <span>{banner.text}</span>
                              </span>
                              <span className="nx-banner-actions">
                                {queueSilenceSignature !== null ? (
                                  <SilenceBannerMenu kind="live-queue" signature={queueSilenceSignature} />
                                ) : null}
                                <button
                                  type="button"
                                  aria-label="Dismiss queue warning"
                                  onClick={() => dismissBannerKeys(dismissKeys)}
                                >
                                  Dismiss
                                </button>
                              </span>
                            </div>
                          );
                        case "stream-error":
                          return (
                            <div
                              key={banner.id}
                              className="nx-banner"
                              role="alert"
                              data-testid="observe-stream-error"
                            >
                              <span className="nx-banner-body">
                                <span>{banner.text}</span>
                              </span>
                              <span className="nx-banner-actions">
                                <button
                                  type="button"
                                  disabled={retryingStream}
                                  onClick={() => {
                                    setRetryingStream(true);
                                    void ui
                                      .retrySessionStream(target, sessionAuthority)
                                      .catch((error: unknown) => ui.ctx.fail(`nexus.observe_retry(${target})`, error))
                                      .finally(() => setRetryingStream(false));
                                  }}
                                >
                                  {retryingStream ? "Retrying…" : "Retry"}
                                </button>
                                <button
                                  type="button"
                                  aria-label="Dismiss stream error"
                                  onClick={() => dismissBannerKeys(dismissKeys)}
                                >
                                  Dismiss
                                </button>
                              </span>
                            </div>
                          );
                        case "model-retry":
                          return (
                            <div
                              key={banner.id}
                              className="nx-banner"
                              role="alert"
                              data-testid="session-model-retry"
                            >
                              <span className="nx-banner-body">
                                <span>{banner.text}</span>
                              </span>
                              <span className="nx-banner-actions">
                                <button
                                  type="button"
                                  disabled={retryingModelPrompt}
                                  onClick={() => {
                                    clearDismissedCategory(bannerLaneKey, "model-retry");
                                    void retryConfiguredPrompt();
                                  }}
                                >
                                  {retryingModelPrompt ? "Retrying…" : "Retry exact prompt"}
                                </button>
                                <button
                                  type="button"
                                  aria-label="Dismiss model retry error"
                                  onClick={() => dismissBannerKeys(dismissKeys)}
                                >
                                  Dismiss
                                </button>
                              </span>
                            </div>
                          );
                      }
                    })}
                    {mode === "session" ? (
                      <RecordingGapNotice
                        ctx={ui.ctx}
                        active={active}
                        lane={sessionAuthority && (linkedGatewayUrl ?? snapshot.status?.gatewayUrl) ? {
                          gateway: (linkedGatewayUrl ?? snapshot.status?.gatewayUrl ?? "").trim(),
                          agentId: sessionAuthority.agentId,
                          sessionId: sessionAuthority.sessionId,
                        } : null}
                        gaps={ui.sessionStream.recordingGapIdentities(sessionLaneKey)}
                      />
                    ) : null}
                  </div>
                  {mode === "session" && !linkedSourceBlocked ? (
                    <ProviderTurnErrorStrip
                      failure={providerFailure}
                      input={failedInput}
                      onDismiss={() => ui.sessionStream.dismissProviderTurnFailure(sessionLaneKey)}
                      onRetry={async () => {
                        requireSendReady();
                        const current = providerInput();
                        if (!current || !failedInput || !providerFailure ||
                            current.content !== failedInput.content || current.timestamp !== failedInput.timestamp ||
                            current.outgoingKey !== failedInput.outgoingKey) return;
                        if (current.outgoingKey) {
                          await ui.retrySessionOutgoing(target, current.outgoingKey, sessionAuthority);
                        } else {
                          await ui.send("session", target, current.content, {
                            ...(providerFailure.requeued
                              ? { clientMessageId: providerFailure.clientMessageId, retry: true }
                              : {}),
                            ...(sessionAuthority ? { sessionAuthority } : {}),
                          });
                        }
                        if (ui.sessionStream.getSnapshot(sessionLaneKey).providerTurnFailure === providerFailure) {
                          ui.sessionStream.dismissProviderTurnFailure(sessionLaneKey);
                        }
                      }}
                    />
                  ) : null}
                  {mode === "session" && !linkedSourceBlocked ? (
                    <CompactingStrip
                      compaction={
                        compactionLive
                          ? streamSnapshot.compaction
                          : { active: null, lastCompleted: null }
                      }
                      waitingCount={compactionLive ? waitingMessagesCount : 0}
                    />
                  ) : null}
                  {mode === "session" && !linkedSourceBlocked && allowRemoteSessionRuntime ? (
                    <SessionWedgeCheckBand
                      ui={ui}
                      target={target}
                      sessionAuthority={sessionAuthority}
                      laneMember={laneMember}
                      runtime={telemetrySnapshot?.runtime ?? telemetryFleetRuntime ?? null}
                      streamSnapshot={streamSnapshot}
                      liveSubagentsCount={liveSubagents.length}
                      pendingHitlCount={controlRequests?.requests.length ?? 0}
                      openTerminal={laneTerminalDoor?.headed ? laneTerminalDoor.openTerminal : null}
                      active={active !== false}
                    />
                  ) : null}
                </>
              }
              overlays={mode === "session" ? (
                <LaneInbox
                  owner={displayTarget}
                  items={inboxItems}
                  reads={inboxReads}
                  state={laneInbox.state}
                  setState={laneInbox.setState}
                  onRead={markInboxRead}
                  onDismiss={dismissInboxItem}
                  onReply={replyToInboxItem}
                  onOpen={openInboxItem}
                  onOpenLane={(name) => {
                    if (typeof ui.openAgentSessionInRail === "function") {
                      ui.openAgentSessionInRail(name);
                    } else {
                      ui.openSideChat("session", name);
                    }
                  }}
                  onOpenJob={(source) => {
                    ui.ctx.nav.openSurface(
                      "nexus",
                      { view: "loops", job: source },
                      { title: "Nexus" },
                    );
                  }}
                  landings={inboxLandings.current}
                  onShowInConversation={(item) => {
                    const rowId = item.rowKey ? inboxLandings.current.get(item.rowKey) : undefined;
                    if (!rowId) return;
                    laneInbox.setState((previous) => ({ ...previous, open: false }));
                    setInboxLanding({ key: `${item.id}#${Date.now()}`, rowId });
                  }}
                />
              ) : undefined}
              // Synthetic agent-viewpoint DMs and deleted channels have no writable human composer.
              composer={(mode === "dm" && viewAs) || threadDeleted ? undefined : (
                <Composer
                  key={draft.key}
                  draftStore={draft.store}
                  lookedAt={activeLookedAt}
                  autoFocus={draft.focus}
                  draftAction={active === false ? undefined : capture => (
                    <VoiceInput key={snapshot.sourceEpoch} capture={capture} backend={ui.ctx.backend}
                      recent={() => {
                        if (linkedSourceBlocked || viewAs || (mode !== "session" &&
                          (!referenceScope?.gateway || rowsGateway !== referenceScope.gateway))) return "";
                        return transcriptRows.slice(-12).filter(row => !row.tool && row.body && (row.mine || row.authorKind))
                          .slice(-4).map(row => row.author + ": " + row.body.replace(/```[\s\S]*?(?:```|$)/g, "")
                            .slice(-175).replace(/^[\uDC00-\uDFFF]/, "")).join("\n");
                      }} />
                  )}
                  allowMentions={mode !== "session"}
                  // Any conversation with a composer: an ask-user card can come from a channel or DM too.
                  actionBand={<InteractiveElementDock embedded />}
                  noticeBand={<>
                    {holdError && <AuxNoticeStrip tone="warn" role="status" label={holdError} />}
                    {bridgeCompacting ? (
                      <AuxNoticeStrip tone="neutral" role="status" className="nx-compact-held-cue"
                        icon={<span className="nx-compact-spin" aria-hidden="true" />}
                        label={<CompactElapsed since={laneMember?.compactingSince} />} />
                    ) : compactFailure ? (
                      <AuxNoticeStrip
                        tone="danger"
                        className="nx-compact-held-cue nx-compact-request-cue"
                        data-failed=""
                        role="status"
                        title={compactFailure.reason}
                        icon={<TriangleAlert className="nx-compact-held-cue-icon" aria-hidden="true" />}
                        label="Could not compact"
                        detail={
                          /^Could not compact\.?$/i.test(compactFailure.reason.trim())
                            ? undefined
                            : compactFailure.reason
                        }
                        action={
                          <button type="button" onClick={retryCompact} aria-label="Send it again" title="Send it again">
                            <RotateCcw aria-hidden="true" />
                          </button>
                        }
                      />
                    ) : compactUncertain ? (
                      <AuxNoticeStrip
                        tone="warn"
                        className="nx-compact-held-cue nx-compact-request-cue"
                        data-uncertain=""
                        data-client-command-id={compactUncertain.clientCommandId}
                        role="status"
                        title={compactUncertain.reason}
                        icon={<TriangleAlert className="nx-compact-held-cue-icon" aria-hidden="true" />}
                        label="Compact status unconfirmed"
                        detail={compactUncertain.reason}
                      />
                    ) : requestsUnreadable && !refusalNotice ? (
                      <AuxNoticeStrip tone="warn" data-wraps="" data-requests-unreadable="" role="status"
                        icon={<TriangleAlert className="nx-compact-held-cue-icon" aria-hidden="true" />}
                        label="Permission requests cannot be read right now. If the agent waits, it may be waiting for you." />
                    ) : request && phase === "requested" ? (
                      request.dispatchRevision === null ? (
                        <AuxNoticeStrip
                          tone="neutral"
                          className="nx-compact-held-cue nx-compact-request-cue"
                          data-testid="nexus-compact-waiting-cue"
                          role="status"
                          title={compactPrompt?.error ?? "Waiting · sent when the current turn ends"}
                          icon={<Clock className="nx-compact-held-cue-icon" aria-hidden="true" />}
                          label={`Compact waits until ${displayTarget} has finished`}
                          action={
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  ui.cancelComposerCompact(sessionLaneKey);
                                }}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const clientMessageId = ui.createSessionMessageId(target);
                                  void ui
                                    .interruptSession(target, clientMessageId, sessionAuthority, {
                                      clientClickedAtMs: Date.now(),
                                    })
                                    .catch((error) => {
                                      console.warn(
                                        `[lens.nexus] stop-and-compact(${target}) error:`,
                                        error,
                                      );
                                    });
                                }}
                              >
                                Stop and compact now
                              </button>
                            </>
                          }
                        />
                      ) : (
                        <AuxNoticeStrip
                          tone="neutral"
                          className="nx-compact-held-cue nx-compact-request-cue"
                          role="status"
                          title={compactPrompt?.error ?? "Compacting context."}
                          icon={<span className="nx-compact-spin" aria-hidden="true" />}
                          label={
                            request.bridgeStartedAt ? (
                              <CompactElapsed since={request.bridgeStartedAt} />
                            ) : (
                              `Compacting ${displayTarget}…`
                            )
                          }
                        />
                      )
                    ) : mode === "session" &&
                    !linkedSourceBlocked &&
                    compactionLive &&
                    streamSnapshot.compaction.active !== null ? (
                      waitingMessagesCount > 0 ? (
                        <AuxNoticeStrip
                          tone="neutral"
                          className="nx-compact-held-cue"
                          data-testid="nexus-compacting-held-cue"
                          role="status"
                          title="Waiting · sent when compaction ends"
                          icon={<Clock className="nx-compact-held-cue-icon" aria-hidden="true" />}
                          label="Waiting · sent when compaction ends"
                        />
                      ) : (
                        <AuxNoticeStrip
                          tone="neutral"
                          className="nx-compact-held-cue"
                          data-testid="nexus-compacting-composer-cue"
                          role="status"
                          title={compactingTooltip(streamSnapshot.compaction.active.trigger)}
                          icon={<span className="nx-compact-spin" aria-hidden="true" />}
                          label="Compacting context"
                          detail={streamSnapshot.compaction.active.trigger ? (
                            <span className="nx-compact-strip-trigger">
                              {streamSnapshot.compaction.active.trigger}
                            </span>
                          ) : undefined}
                        />
                      )
                    ) : refusalNotice ? refusalNotice : (awaitedSince !== null || (firstReply && !answerDrawn)) && !turnRunning ? (
                      <PendingWork startedAt={awaitedSince ?? firstReply!.when} />
                    ) : null}
                    {activeLookedAt ? (
                      <AuxNoticeStrip
                        tone="neutral"
                        data-testid="nexus-looked-at-cue"
                        role="status"
                        title={`${displayTarget} is told what you are looking at: ${activeLookedAt.title}. Press to leave it out.`}
                        icon={activeLookedAt.icon ? <activeLookedAt.icon aria-hidden="true" /> : undefined}
                        label={activeLookedAt.words}
                        action={
                          <button
                            type="button"
                            aria-label={`Leave out ${activeLookedAt.words}`}
                            title={`Leave out ${activeLookedAt.words}`}
                            onClick={() => setDismissedLookedAt(activeLookedAt.link)}
                          >
                            <X aria-hidden="true" />
                          </button>
                        }
                      />
                    ) : null}
                  </>}
                />
              )}
            />
            </SessionPreview>
            </HistoryGaps.Provider>
            </MentionsContext.Provider>
            </ConversationReplies>
          </ReferenceScope>
        </InteractiveElementsProvider>
      </div>
    );
  };
}

const PROGRAM_LABELS: Readonly<Record<string, string>> = {
  claude: "Claude Code", codex: "Codex", agy: "Antigravity", antigravity: "Antigravity", opencode: "OpenCode",
};

function programLabel(harness: string | undefined): string | undefined {
  return harness ? PROGRAM_LABELS[harness] : undefined;
}

const NEXUS_RESTARTS = "Nexus is restarting, one moment";

/** The local Nexus that this window has been connected to: only that one can come back. */
const liveHere = new WeakMap<NexusUi, Set<string>>();
const rememberLive = (ui: NexusUi, gateway: string) => { liveHere.set(ui, (liveHere.get(ui) ?? new Set()).add(gateway)); };
const wasLive = (ui: NexusUi, gateway: string) => liveHere.get(ui)?.has(gateway) === true;
const nexusIsHere = (reported: string | null | undefined) => reported === LOCAL_BRIDGE_AUTHORITY || isLocalGateway(reported);
const hostOf = (gateway: string) => {
  if (gateway === LOCAL_BRIDGE_AUTHORITY) return "this computer";
  try { return new URL(gateway).hostname || "another computer"; } catch { return "another computer"; }
};

function KeptSessionPreview({ ui, target, authority, operator, traceChat, restoringDraft, restoreFailed, restarting, stood, until, still }: {
  /** Nexus was here and is away for a moment. */
  restarting?: boolean;
  /** What the live chat showed when it went away. */
  stood?: readonly NexusConversationRow[];
  still?: { current: ChatStill | null };
  restoreFailed?: boolean;
  /** The fresh history is on its way: its first rows do not replace the copy one by one. */
  until?: boolean;
  restoringDraft?: HeldDraft;
  traceChat: boolean;
  ui: NexusUi; target: string; authority: NexusSessionLaneAuthority; operator: string;
}) {
  const frameUnderAppHeader = useSurfaceFrameUnderAppHeader();
  const needsAppHeaderInset = frameUnderAppHeader ?? true;
  const key = ui.sessionLaneKey(target, authority);
  const subscribeKeptLane = useCallback(
    (listener: () => void) =>
      key && typeof ui.sessionStream.subscribeLane === "function"
        ? ui.sessionStream.subscribeLane(key, listener)
        : ui.sessionStream.subscribe(listener),
    [key, ui.sessionStream],
  );
  const readKeptLane = useCallback(
    () => ui.sessionStream.getSnapshot(key),
    [key, ui.sessionStream],
  );
  const state = useSyncExternalStore(subscribeKeptLane, readKeptLane);
  const outgoingRev = useSyncExternalStore(
    ui.sessionOutgoing?.subscribe ?? NO_DELETED_SUB,
    ui.sessionOutgoing?.getRevision ?? NO_DELETED_VERSION,
  );
  const localCacheVersion = useSyncExternalStore(
    ui.localChatCache?.subscribe ?? NO_LOCAL_CACHE_SUB,
    ui.localChatCache?.getVersion ?? NO_LOCAL_CACHE_VERSION,
    ui.localChatCache?.getVersion ?? NO_LOCAL_CACHE_VERSION,
  );
  void outgoingRev;
  const identity = ui.resolveConversationIdentity("session", target, authority);
  const canonicalRows = useMemo(
    () => openingRows(ui, target, operator, authority),
    [
      authority,
      operator,
      state.deliveryEvents,
      state.followingHistory,
      state.openRowIds,
      state.queueCommands,
      state.rowRevisions,
      state.rows,
      state.settledRowRevisions,
      target,
      ui,
    ],
  );
  const keptSuppressedIds = new Set<string>();
  for (const cmd of state.queueCommands.values()) {
    if (
      cmd.clientMessageId &&
      !isNexusDeliveryConfirmed(state.deliveryEvents?.get(cmd.clientMessageId)) &&
      (cmd.state === "saving" ||
        cmd.state === "queued" ||
        cmd.state === "claimed" ||
        cmd.state === "started" ||
        (cmd.state === "completed" && cmd.nativeQueued === true))
    ) {
      keptSuppressedIds.add(cmd.clientMessageId);
    }
  }
  const projectedRows = ui.sessionOutgoing?.project(
    key,
    canonicalRows,
    operator,
    state.resolvedInterruptedReplacements,
    keptSuppressedIds.size > 0 ? keptSuppressedIds : undefined,
  ) ?? canonicalRows;
  const starting = !restoreFailed && !authority.node && isLocalGateway(authority.gatewayUrl);
  const [, refreshHeld] = useState(0);
  const copy = useRef<readonly NexusConversationRow[]>([]);
  const cacheGateway = authority.gatewayUrl ?? ui.store.getSnapshot().status?.gatewayUrl ?? null;
  const cacheScope = useMemo<LocalChatCacheScope | null>(
    () =>
      authority.agentId && authority.sessionId
        ? {
            mode: "session",
            target,
            agentId: authority.agentId,
            sessionId: authority.sessionId,
            ...(authority.node ? { node: authority.node } : {}),
          }
        : null,
    [authority.agentId, authority.node, authority.sessionId, target],
  );
  const cachedEntry = useMemo(() => {
    if (!phoneCacheActive() || (projectedRows.length > 0 && !until) || !cacheScope || !cacheGateway) return null;
    if (typeof ui.peekLocalChatCache !== "function") return null;
    return ui.peekLocalChatCache(cacheScope, cacheGateway);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheGateway, cacheScope, localCacheVersion, projectedRows.length, ui, until]);
  useEffect(() => {
    if (!phoneCacheActive() || (projectedRows.length > 0 && !until) || cachedEntry || !cacheScope || !cacheGateway) return;
    if (typeof ui.readLocalChatCache !== "function") return;
    let current = true;
    void ui.readLocalChatCache(cacheScope, cacheGateway)?.then(entry => {
      // This computer's own copy also stands there while its Gateway still starts.
      if (!current || !starting || !entry?.messages.length) return;
      copy.current = entry.messages;
      refreshHeld(count => count + 1);
    });
    return () => { current = false; };
  }, [cacheGateway, cacheScope, cachedEntry, projectedRows.length, starting, ui, until]);
  // What has been shown once stays, also while the cache asks whose it is.
  const root = useRef<HTMLDivElement | null>(null);
  const leaves = useCallback((node: HTMLDivElement | null) => {
    if (!node && root.current && still) still.current = takeChatStill(root.current);
    root.current = node;
  }, [still]);
  useLayoutEffect(() => {
    if (still && displayRows.length) still.current ??= { messages: null, scrollTop: 0, caret: null };
  });
  if (cachedEntry?.messages.length) copy.current = cachedEntry.messages;
  const displayRows = until && copy.current.length ? copy.current
    : projectedRows.length > 0 ? projectedRows : stood ?? cachedEntry?.messages ?? copy.current;
  const [retrying, setRetrying] = useState(false);
  async function retryRestore() {
    if (retrying) return;
    setRetrying(true);
    try {
      const host = window.lensElectron;
      const status = await host?.getNexusStatus?.();
      if (status?.ownership === "supervised" && status.state === "failed" &&
          (!status.bundledGatewayUrl || normalizeGatewayUrl(status.bundledGatewayUrl) === normalizeGatewayUrl(authority.gatewayUrl ?? ""))) {
        await host?.restartNexus?.("restore-retry");
      }
    } catch {
      // A failed restart may still leave a reachable Gateway. Recheck below.
    } finally {
      await ui.store.refresh().catch(() => {});
      setRetrying(false);
    }
  }
  const [slow, setSlow] = useState(false);
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!restarting) return;
    const timer = setTimeout(() => setLate(true), 60_000);
    return () => clearTimeout(timer);
  }, [restarting]);
  useEffect(() => {
    setSlow(false);
    if (!restoringDraft || restoreFailed) return;
    const timer = setTimeout(() => setSlow(true), 8000);
    return () => clearTimeout(timer);
  }, [restoringDraft, restoreFailed]);
  if (!identity || (!displayRows.length && !restoringDraft)) {
    return (
      <div
        className="nx-main"
        data-standalone={needsAppHeaderInset ? "true" : undefined}
        role="status"
        data-lens-opening-pending=""
        data-lens-opening-starting={starting ? "" : undefined}
      >
        {starting ? <ChatTranscriptSkeleton className="lens-chat-shell-history" /> : <LoadingConversation />}
      </div>
    );
  }
  const contract = buildNexusChatContract({
    chatPlane: ui.ctx.chatPlane!, mode: "session", target, identity, operatorName: operator,
    rows: filterActiveCompactionTranscriptRows([...displayRows, ...(restoringDraft?.restoring ?? [])]),
    attachmentsUnavailable: restoringDraft ? "Attachments are available when the chat reconnects." : undefined,
    inFlight: false, readOnly: restoreFailed, profile: restoringDraft ? pendingModel : undefined,
    onSubmit: async text => {
      if (!restoringDraft || restoreFailed) throw new Error("The live session is still connecting");
      restoringDraft.restoring.push({
        key: "restoring-" + restoringDraft.restoring.length, author: operator, authorKind: "human",
        sessionId: authority.sessionId, mine: true, when: Date.now(), body: text,
      });
      refreshHeld(count => count + 1);
    },
  });
  return <div className="nx-main" data-testid="nexus-conversation" ref={leaves}
    data-lens-opening-pending={restoreFailed || displayRows.length ? undefined : ""}
    data-lens-opening-starting={starting ? "" : undefined}>
    {traceChat && contract.core.transcript.rows.length > 0 && <FirstTranscriptRows />}
    <ChatPanel
      contract={contract}
      surfaceId={identity.surfaceId}
      className="nx-chat-plane nx-session-chat"
      transcriptReady={contract.core.transcript.rows.length > 0}
      transcriptFallback={restoreFailed ? undefined : <ChatTranscriptSkeleton className="lens-chat-shell-history" />}
      composer={restoringDraft && <Composer key={restoringDraft.key} draftStore={restoringDraft.store}
        allowMentions={false} draftAction={capture => <VoiceInput capture={capture} backend={ui.ctx.backend} />}
        noticeBand={restoreFailed ? <div className="u-row u-gap-2">
          <span role="alert">Lens couldn’t reconnect to this chat.</span>
          <button type="button" disabled={retrying} onClick={() => void retryRestore()}>Try again</button>
        </div> : restarting ? late ? <div className="u-row u-gap-2">
          <span role="status">Nexus is not back yet. What you send waits here.</span>
          <button type="button" disabled={retrying} onClick={() => void retryRestore()}>Try again</button>
        </div> : <span role="status">{NEXUS_RESTARTS}</span>
          : restoringDraft.restoring.length ? <span role="status">Not sent yet. Lens sends it as soon as this chat is connected.</span>
          : slow ? <span role="status">Lens is still connecting to Nexus.</span> : undefined} />}
      topChromeInsetPx={needsAppHeaderInset ? undefined : 0}
      header={
        // Always mark cached/kept rows immediately from the first paint so stale
        // history never impersonates live messages before fresh history arrives.
        ((cachedEntry?.messages.length || (until && copy.current.length)) && projectedRows.length === 0) ? (
          <div className="nx-conversation-banners" data-testid="nexus-conversation-banners">
            <CachedHistoryMark reconnecting={!restoreFailed} />
          </div>
        ) : undefined
      }
    />
  </div>;
}

function useDocumentTitle(mode: string, target: string): void {
  useEffect(() => {
    if (mode !== "thread" || !target) return;
    const previous = document.title;
    document.title = `# ${target}`;
    return () => {
      document.title = previous;
    };
  }, [mode, target]);
}


/** The ⓘ surface: an agent's session brief as a standalone right-rail
 * inspector (presentation:"inspector" — no named tab; the header ⓘ chip
 * represents + highlights it). Retargets live via the params broadcast. */
function briefAuthority(params: SurfaceRenderProps["params"]): NexusSessionLaneAuthority | undefined {
  const node =
    typeof params.node === "string" && params.node.trim()
      ? params.node.trim().toLowerCase()
      : undefined;
  return typeof params.agentId === "string" && params.agentId.trim() &&
    typeof params.sessionId === "string" && params.sessionId.trim()
    ? {
        agentId: params.agentId,
        sessionId: params.sessionId,
        ...(node ? { node } : {}),
      }
    : undefined;
}

export function makeAgentBriefSurface(ui: NexusUi) {
  return function AgentBriefSurface(props: SurfaceRenderProps) {
    const [override, setOverride] = useState<
      SurfaceRenderProps["params"] | null
    >(null);
    const params = override ?? props.params;
    const target = typeof params.target === "string" ? params.target : "";
    useEffect(() => {
      const onParams = (event: Event) => {
        if (event instanceof CustomEvent && event.detail) {
          setOverride(event.detail as SurfaceRenderProps["params"]);
        }
      };
      window.addEventListener("lens:nexus-agent-brief-params", onParams);
      return () =>
        window.removeEventListener("lens:nexus-agent-brief-params", onParams);
    }, []);
    if (!target) return null;
    return (
      <div className="nx-side" data-testid="nexus-agent-brief-surface">
        <AgentBrief ui={ui} name={target} authority={briefAuthority(params)} gatewayUrl={typeof params.gatewayUrl === "string" ? params.gatewayUrl : undefined} />
      </div>
    );
  };
}

/** Thread brief as a standalone right-rail inspector — the ⓘ gesture for
 * thread lanes; same shared renderer, thread-lane contract. Retargets live
 * via the params broadcast, mirroring the agent brief. */
export function makeThreadBriefSurface(ui: NexusUi) {
  return function ThreadBriefSurface(props: SurfaceRenderProps) {
    const [override, setOverride] = useState<
      SurfaceRenderProps["params"] | null
    >(null);
    const params = override ?? props.params;
    const target = typeof params.target === "string" ? params.target : "";
    const gatewayUrl =
      typeof params.gatewayUrl === "string" && params.gatewayUrl
        ? params.gatewayUrl
        : undefined;
    const threadId =
      typeof params.threadId === "string" && params.threadId
        ? params.threadId
        : undefined;
    useEffect(() => {
      const onParams = (event: Event) => {
        if (event instanceof CustomEvent && event.detail) {
          setOverride(event.detail as SurfaceRenderProps["params"]);
        }
      };
      window.addEventListener("lens:nexus-thread-brief-params", onParams);
      return () =>
        window.removeEventListener("lens:nexus-thread-brief-params", onParams);
    }, []);
    if (!target) return null;
    return (
      <div className="nx-side" data-testid="nexus-thread-brief-surface">
        <ThreadBrief
          ui={ui}
          name={target}
          gatewayUrl={gatewayUrl}
          threadId={threadId}
        />
      </div>
    );
  };
}

/** One member as the Gateway-bound roster serves it (`agent`: its harness). */
type BoundRosterMember = { name: string; kind?: string | null; agent?: string | null };

/**
 * The senders a Gateway-bound roster proves to be agents, each with its
 * harness as that roster reports it: a name that maps to exactly one member,
 * whose kind the Gateway reports as an agent's. A name held by two members, a
 * member without a kind, or any other kind proves nothing. (A claim about
 * this roster on this Gateway now, not about who wrote a message in the past.)
 */
function provedAgents(roster: readonly BoundRosterMember[]): ReadonlyMap<string, string | null> {
  const byName = new Map<string, BoundRosterMember[]>();
  for (const member of roster) {
    if (typeof member?.name !== "string" || !member.name) continue;
    byName.set(member.name, [...(byName.get(member.name) ?? []), member]);
  }
  const agents = new Map<string, string | null>();
  for (const [name, members] of byName) {
    const member = members[0]!;
    if (members.length !== 1 || !isAgentKind(member.kind)) continue;
    agents.set(name, typeof member.agent === "string" && member.agent ? member.agent : null);
  }
  return agents;
}

/**
 * Whether a roster kind names an agent: the bare word, or the namespaced
 * form the Gateway serves ("local.agent"), read as the plugin backend reads
 * it (`_member_has_nature`). Anything else ("local.human", none) proves
 * nothing.
 */
function isAgentKind(kind: string | null | undefined): boolean {
  return typeof kind === "string" && (kind === "agent" || kind.endsWith(".agent"));
}

function isVerifiedSessionMessageId(messageId: string | null | undefined): boolean {
  if (typeof messageId !== "string") return false;
  const id = messageId.trim();
  return (
    id.length > 0 &&
    !id.startsWith("nexus-occurrence:v1:") &&
    !id.startsWith("legacy:") &&
    !id.startsWith("legacy-block:")
  );
}

function resolveRemoteDmMember(
  ui: NexusUi,
  snapshot: NexusSnapshot,
  target: string,
  dmCapturedRecipient: CapturedDmRecipient | undefined,
): NexusMember | null {
  if (dmCapturedRecipient) {
    if (
      dmCapturedRecipient.gatewayUrl &&
      (snapshot.gatewayOffline ||
        snapshot.status?.connected !== true ||
        snapshot.status.gatewayUrl !== dmCapturedRecipient.gatewayUrl)
    ) {
      return null;
    }
    if (dmCapturedRecipient.agentId || dmCapturedRecipient.node) {
      if (!dmCapturedRecipient.agentId) return null;
      const expectedNode = dmCapturedRecipient.node ?? null;
      const matches = snapshot.members.filter(
        (member) =>
          member.agentId?.trim() === dmCapturedRecipient.agentId &&
          (remoteNodeOf(member) ?? null) === expectedNode &&
          isRemoteMember(member),
      );
      return matches.length === 1 ? matches[0] : null;
    }
  }
  const member = ui.memberForAgent(target);
  return member && isRemoteMember(member) ? member : null;
}

/** Mark my DMs the Gateway answered as queued (201 waiting_for_peer) until
 * history carries their own delivery state. Once the peer's link is connected
 * with nothing left queued, the queue has drained and the row shows normally. */
function withPeerQueuedDms(
  rows: readonly NexusConversationRow[],
  ui: Pick<NexusUi, "peerQueuedDm">,
  link: { status?: string; queuedDmCount?: number | null } | null,
): readonly NexusConversationRow[] {
  const drained = link?.status === "connected" && link.queuedDmCount === 0;
  if (drained) return rows;
  let changed = false;
  const next = rows.map((row) => {
    if (!row.mine || row.outgoingStatus) return row;
    const queued = ui.peerQueuedDm(row.messageId);
    if (!queued) return row;
    changed = true;
    return { ...row, outgoingStatus: "waiting" as const, outgoingReason: queued.waitingReason };
  });
  return changed ? next : rows;
}

function remoteDmUnreachableBannerText(targetName: string, node: string | null): string {
  const linkCopy = node ? `the link to ${node} is offline` : "the peer link is offline";
  return `${targetName} is unreachable: ${linkCopy}. Nothing is queued; try again when it reconnects.`;
}

function remoteDmUnreachableError(targetName: string, node: string | null): string {
  const linkCopy = node ? `the link to ${node} is offline` : "the peer link is offline";
  return `${targetName} is unreachable: ${linkCopy}. Nothing was sent; try again when it reconnects.`;
}

function errorMessage(error: unknown): string {
  return humanErrorMessage(error, "");
}

function useStableValue<T>(value: T, equal: (a: T, b: T) => boolean): T {
  const ref = useRef<T>(value);
  if (!equal(ref.current, value)) {
    ref.current = value;
  }
  return ref.current;
}

function sameSessionAuthority(
  a: NexusSessionLaneAuthority | undefined,
  b: NexusSessionLaneAuthority | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.agentId === b.agentId &&
    a.sessionId === b.sessionId &&
    a.gatewayUrl === b.gatewayUrl &&
    a.node === b.node
  );
}

function sameConversationIdentity(
  a: NexusConversationIdentity | null,
  b: NexusConversationIdentity | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.chatId === b.chatId &&
    a.sessionId === b.sessionId &&
    a.surfaceId === b.surfaceId &&
    a.agentId === b.agentId &&
    a.sourceKey === b.sourceKey &&
    a.sourceKeyNow === b.sourceKeyNow
  );
}

function sameDmVerification(
  a: CapturedDmVerification | null,
  b: CapturedDmVerification | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.ok !== b.ok) return false;
  if (!a.ok && !b.ok) return a.reason === b.reason;
  if (a.ok && b.ok) {
    if (a.gatewayUrl !== b.gatewayUrl) return false;
    if (a.exactRecipient === b.exactRecipient) return true;
    if (!a.exactRecipient || !b.exactRecipient) return false;
    return (
      a.exactRecipient.agentId === b.exactRecipient.agentId &&
      a.exactRecipient.name === b.exactRecipient.name &&
      a.exactRecipient.gatewayUrl === b.exactRecipient.gatewayUrl &&
      a.exactRecipient.node === b.exactRecipient.node
    );
  }
  return false;
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function sameStringMap(
  a: ReadonlyMap<string, string>,
  b: ReadonlyMap<string, string>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

function sameConversationRow(
  a: NexusConversationRow,
  b: NexusConversationRow,
): boolean {
  if (a === b) return true;
  if (
    a.key !== b.key ||
    a.evidence !== b.evidence ||
    a.rowSource !== b.rowSource ||
    !sameRowOrder(a.order, b.order) ||
    !sameRowOrder(a.pactOrder, b.pactOrder) ||
    a.gapBefore !== b.gapBefore ||
    a.projection !== b.projection ||
    a.channel !== b.channel ||
    a.occurrenceId !== b.occurrenceId ||
    a.messageId !== b.messageId ||
    a.nativeMessageId !== b.nativeMessageId ||
    a.nativeTurnId !== b.nativeTurnId ||
    a.clientMessageId !== b.clientMessageId ||
    a.deliveryStatus !== b.deliveryStatus ||
    a.deliveryReason !== b.deliveryReason ||
    a.outgoingStatus !== b.outgoingStatus ||
    a.outgoingReason !== b.outgoingReason ||
    a.outgoingRecipient !== b.outgoingRecipient ||
    a.systemLine !== b.systemLine ||
    a.outgoingRetryable !== b.outgoingRetryable ||
    a.outgoingTier !== b.outgoingTier ||
    a.outgoingRetryAfterMs !== b.outgoingRetryAfterMs ||
    a.author !== b.author ||
    a.authorKind !== b.authorKind ||
    a.sessionId !== b.sessionId ||
    a.mine !== b.mine ||
    a.when !== b.when ||
    a.summary !== b.summary ||
    a.body !== b.body ||
    a.presence !== b.presence ||
    a.currentWork !== b.currentWork ||
    a.model !== b.model ||
    a.markdownSettled !== b.markdownSettled ||
    a.recordedTurnEnded !== b.recordedTurnEnded ||
    a.liveTurnEnded !== b.liveTurnEnded ||
    a.boundAgent !== b.boundAgent
  ) {
    return false;
  }
  if (a.tool !== b.tool) {
    if (!a.tool || !b.tool) return false;
    if (
      a.tool.id !== b.tool.id ||
      a.tool.name !== b.tool.name ||
      a.tool.status !== b.tool.status ||
      a.tool.args !== b.tool.args ||
      a.tool.result !== b.tool.result
    ) {
      return false;
    }
  }
  if (a.compaction !== b.compaction) {
    if (!a.compaction || !b.compaction) return false;
    if (
      a.compaction.operationId !== b.compaction.operationId ||
      a.compaction.phase !== b.compaction.phase ||
      a.compaction.source !== b.compaction.source ||
      a.compaction.trigger !== b.compaction.trigger ||
      a.compaction.startedEpoch !== b.compaction.startedEpoch ||
      a.compaction.endedAt !== b.compaction.endedAt
    ) {
      return false;
    }
  }
  if (a.slashCommand !== b.slashCommand) {
    if (!a.slashCommand || !b.slashCommand) return false;
    if (JSON.stringify(a.slashCommand) !== JSON.stringify(b.slashCommand)) {
      return false;
    }
  }
  if (a.replies !== b.replies) {
    if (!a.replies || !b.replies) return false;
    if (
      a.replies.count !== b.replies.count ||
      a.replies.lastAt !== b.replies.lastAt ||
      a.replies.repliers.length !== b.replies.repliers.length ||
      a.replies.repliers.some((r, idx) => r !== b.replies!.repliers[idx])
    ) {
      return false;
    }
  }
  return true;
}

function sameInboxItem(a: InboxItem, b: InboxItem): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.rowKey !== b.rowKey ||
    a.from !== b.from ||
    a.kind !== b.kind ||
    a.scope !== b.scope ||
    a.thread !== b.thread ||
    a.category !== b.category ||
    a.body !== b.body ||
    a.when !== b.when ||
    a.delivery !== b.delivery ||
    a.created !== b.created
  ) {
    return false;
  }
  if (a.failure !== b.failure) {
    if (!a.failure || !b.failure) return false;
    if (
      a.failure.to !== b.failure.to ||
      a.failure.session !== b.failure.session ||
      a.failure.error !== b.failure.error ||
      a.failure.reason !== b.failure.reason
    ) {
      return false;
    }
  }
  if (a.discussion !== b.discussion) {
    if (!a.discussion || !b.discussion) return false;
    if (JSON.stringify(a.discussion) !== JSON.stringify(b.discussion)) {
      return false;
    }
  }
  return true;
}

function stabilizeRows<T>(
  previous: readonly T[],
  next: readonly T[],
  equal: (a: T, b: T) => boolean,
): readonly T[] {
  if (previous === next) return previous;
  let allSame = previous.length === next.length;
  const stabilized = next.map((item, index) => {
    const prev = previous[index];
    if (prev !== undefined && equal(prev, item)) {
      return prev;
    }
    allSame = false;
    return item;
  });
  return allSame ? previous : stabilized;
}
