// NexusUi — the plugin's shared runtime: store + navigation + identity +
// conversation data. Everything reaches the kernel exclusively through the
// frozen ctx.
import { actionBoardRelayMetadata } from "./actionBoardRelay";
import {
  deliveryStatusClientIds,
  deliveryStatusStage,
  extractNormalizedOrderKey,
  isNexusDeliveryConfirmed,
  isNexusDeliveryQueuedInHarness,
  nexusConfirmationTier,
  orderConversationRows,
  pactOrderFromStreamRow,
  SessionOrderAuditor,
} from "./deliveryOrder";
import type { NexusRowOrder, NexusRowPactOrder } from "./chatContract";
import { routeNexusLaneGap, routeRosterChanged, subscribeNexusLanes } from "./nexusLanes";
import { emitChatStreamLog } from "./chatStreamLog";
import { phoneCacheActive, phoneRead, phoneWrite, subscribePhoneCacheReset } from "@/lib/phoneCache";
import {
  getMobileConnectionStatus,
  hasMobileBridge,
  subscribeMobileConnection,
  type MobileConnectionStatus,
} from "@/runtime/mobile";
import { startLensPerfMark, type PendingPerfMark } from "@/lib/perfMarks";
import {
  LOCAL_CHAT_CACHE_MAX_BODY_CHARS,
  LocalChatCache,
  projectToolForLocalCache,
  type LocalChatCacheEntry,
  type LocalChatCacheScope,
  type LocalChatCacheViewer,
} from "./localChatCache";
import type { ChatPaneBinding, PluginContext } from "./plugin-api";
import { startRegistry } from "./modelRegistry";
import {
  NexusStore,
  isAgentAlreadyGoneError,
  isRosterCurrentForAuthority,
  isThreadsCurrentForAuthority,
  membershipThread,
  viewerAuthorityKey,
  type ChannelMembershipSource,
  type DestructiveAgentConsent,
  type NexusSnapshot,
} from "./store";
import { SubmissionRecoveryLoop } from "./submissionRecovery";
import type { RecordingEvidence } from "./recordingEvidence";
import { nexusPaneContextFromParams } from "./nexusPaneContext";
import { RailUnreadTracker } from "./railUnread";
import { notifyLoopsChanged } from "./loopsApi";
import { invalidateAgentGrantsCache, invalidateAutoApproveCache } from "./warmUiCache";
import { notifyMcpHubChanged } from "./mcpGrantsApi";
import { LaneInboxReads } from "./laneInboxReads";
import { clearDeliveryCache, evictDeliveryCacheForLane } from "./laneInbox";
import { HookRequestStore } from "./hookRequests";
import { AsksLedger } from "./asksLane";
import {
  AgentLifecycleTracker,
  formatAgentLifecycleStatus,
  canUseAgentLifecycleControls,
  resolveAgentLifecycleTarget,
  type AgentLifecycleOperation,
  type LifecycleAuthorityContext,
  type RuntimeLifecycleAction,
} from "./agentLifecycle";
import {
  exactAgentSideChatBinding,
  exactThreadSideChatBinding,
  NEXUS_CONVERSATION_RESOLVER_ID,
  NEXUS_CONVERSATION_SURFACE_ID,
  type ExactAgentIdentity,
} from "./exactAgentSideChat";
import {
  compactLane, requestCompact,
  type CompactCommand, type CompactRequestOutcome, type CompactSupport, type ComposerCompactRequest,
} from "./composerCompact";
import {
  normalizeHarnessName,
  readRecentCommands as readStoredRecentCommands,
  recordRecentCommand as writeStoredRecentCommand,
  type AgentSkillEntry,
  type SessionSkillsResult,
} from "./composerCommands";
import type { PendingMessage } from "@/ports/chat/ChatPort";
import {
  ApiErrorAutoContinueController,
  isAutoContinueClientMessageId,
} from "./apiErrorAutoContinue";
import {
  NexusSessionStreamStore,
  SESSION_STREAM_ROW_LIMIT,
  hasContinuationProvenance,
  hasNonEmptyToolArgs,
  isContinuationToolRow,
  isRowMarkdownSettled,
  isSourceNewer,
  mergeToolOccurrenceRows,
  normalizeNativeQueueState,
  normalizeTurnObservation,
  operatorInput,
  rowIdentity,
  sameCompactionKey,
  savedHookDocument,
  type NexusCompactionEpisode,
  type NexusCompactionKey,
  type NexusCompactionObservation,
  type NexusDeliveryStatusEvent,
  type NexusLiveSavedCeiling,
  type NexusNativeQueueState,
  type NexusQueueCommand,
  type NexusQueueDismissal,
  type NexusQueueState,
  type NexusRedirectMode,
  type NexusSessionStreamMutation,
  type NexusStreamCursor,
  type NexusStreamRow,
  type NexusTranscriptPageMeta,
} from "./sessionStreamStore";
import {
  SessionOutgoingRows,
  type OutgoingDeliveryCheckContext,
  type OutgoingDeliveryCheckResult,
  type OutgoingDeliveryTier,
} from "./sessionOutgoing";

function anchorTupleKey(...parts: string[]): string {
  let out = "";
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (i > 0) out += "|";
    out += `${part.length}:${part}`;
  }
  return out;
}
import {
  isHumanMember,
  isLivePresence,
  isLocalityCompatibleRuntime,
  isRemoteMember,
  memberShortName,
  remoteNodeOf,
  type NexusMember,
  type NexusRuntime,
} from "./model";
import {
  PEER_DELIVERY_FAILURE_REASON,
  PEER_DELIVERY_FAILURE_SENDER,
  peerDeliveryFailureLine,
  peerDeliveryFailureOf,
  type PeerDeliveryFailureReport,
} from "./peerDeliveryFailure";
import {
  clearPeerLinksCache,
  ensurePeerLinksCached,
  getCachedPeerLink,
  hasPeerLinksCacheEntry,
  isOwnerPeerLink,
  notifyPeerLinksChanged,
  peerLinksLookupScopeKey,
} from "./linksApi";
import {
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
} from "./components/CompactingStrip";
import type { NexusSlashCommandPayload } from "./components/SlashCommandMarker";
import {
  CHANNEL_WINDOW,
  ChannelLanes,
  type ChannelBeforeAnswer,
  type ChannelEntry,
  type ChannelLaneIo,
  type ChannelSyncAnswer,
} from "./channelHistoryLane";
import {
  EMPTY_SESSION_MODEL_SNAPSHOT,
  NexusSessionModelState,
  nativeSwitchSettled,
  parseTerminalCommandReceipt,
  type DesiredSessionModelSelection,
  type FrozenSessionModelPrompt,
  type NexusTerminalCommandReceipt,
  type NativeModelSwitchRequest,
  type SessionModelBinding,
  type SessionModelSnapshot,
} from "./sessionModelState";

import type { AcpModelCatalog, NativeChoice, NativeConfigOption } from "./acpModelCatalog";
import { catalogRuntimeCurrent, normalizeGatewayUrl, type RuntimeSnapshotState } from "./runtimeSnapshotState";

export class NativeModelSwitchOutcomeError extends Error {
  constructor(readonly status?: NativeModelSwitchRequest["status"], message?: string) {
    super(message ?? (status === "not-sent" ? "Model change not sent. Reopen the model list to try again."
      : status === "rejected" ? "The agent rejected this model change. Choose another model."
        : "Model switch outcome is unknown. Check the agent terminal; it was not retried."));
  }
}

const LIFECYCLE_SETTLE_TIMEOUT_MS = 1000;

/** "dm" is the SYNTHETIC DM THREAD: the full two-way DM lane with one peer,
 * rendered like a channel. */
type ChannelRosterMember = Omit<NexusMember, "agent"> & { agent?: string | null };

export type ConversationMode = "thread" | "session" | "dm";

/** an in-progress queued message carried with a session tab to another window. */
export type CarriedQueueCommand = {
  commandId: string;
  clientMessageId?: string;
  sessionId?: string;
  text: string;
  state: string;
  mode?: string;
  createdAt: number;
};
const CARRIED_QUEUE_STATES: ReadonlySet<string> = new Set(["saving", "queued", "claimed", "started"]);
const CARRIED_QUEUE_TTL_MS = 30 * 60_000;

export type NexusSessionLaneAuthority = Readonly<{
  agentId: string;
  sessionId: string;
  /**
   * The Gateway captured when the lane was opened (a surface whose params
   * carry `gatewayUrl`). When present, every request for the lane carries
   * THIS value as its source, and the lane is usable only while the store is
   * connected to exactly this Gateway; it never follows a newer connection.
   */
  gatewayUrl?: string;
  /** Optional peer node slug for a projected remote agent session. */
  node?: string;
}>;

export type CapturedDmRecipient = Readonly<{
  target: string;
  agentId?: string | null;
  sessionId?: string | null;
  node?: string | null;
  gatewayUrl?: string | null;
}>;

export type DmAttemptOptions = {
  idempotencyKey: string;
  viewer?: string | null;
  operator?: string;
  sourceGeneration?: string;
  onSettlement?: (outcome: "accepted" | "refused" | "unknown") => void;
};

export type CapturedDmVerification =
  | {
      ok: true;
      exactRecipient: {
        agentId: string;
        name: string;
        gatewayUrl: string;
        node?: string;
      } | null;
      gatewayUrl: string;
    }
  | { ok: false; reason: string };

export function dmDraftTransferKey(input: {
  gatewayUrl?: string | null;
  target?: string | null;
  agentId?: string | null;
  node?: string | null;
  me?: string | null;
  operator?: string | null;
}): string | null {
  const gatewayUrl = typeof input.gatewayUrl === "string" ? input.gatewayUrl.trim() : "";
  const target = typeof input.target === "string" ? input.target.trim() : "";
  if (!gatewayUrl || !target) return null;
  const agentId = typeof input.agentId === "string" ? input.agentId.trim() : "";
  const node = typeof input.node === "string" ? input.node.trim().toLowerCase() : "";
  const me = typeof input.me === "string" ? input.me.trim() : "";
  const operator = typeof input.operator === "string" ? input.operator.trim() : "";
  return JSON.stringify(["dm", gatewayUrl, target, agentId, node, me, operator]);
}

export type NexusConversationIdentity = Readonly<{
  chatId: string;
  sessionId: string;
  surfaceId: string;
  agentId?: string;
  /** The source visit the shown transcript was read in (ChatIdentityContract.sourceKey). */
  sourceKey?: string;
  /** That visit as the store holds it now (ChatIdentityContract.sourceKeyNow). */
  sourceKeyNow?(): string | undefined;
}>;

export function deriveNexusConversationIdentity(input: {
  mode: ConversationMode;
  target: string;
  gateway?: string;
  agentId?: string;
  sessionId?: string;
  node?: string;
}): NexusConversationIdentity | null {
  const target = input.target.trim();
  if (!target) return null;
  if (input.mode !== "session") {
    return {
      chatId: `nexus:${input.mode}:${target}`,
      sessionId: `nexus:${target}`,
      surfaceId: `nexus-conversation:${target}`,
    };
  }
  const gateway = input.gateway?.trim() ?? "";
  const agentId = input.agentId?.trim() ?? "";
  const sessionId = input.sessionId?.trim() ?? "";
  const node = input.node?.trim().toLowerCase() || undefined;
  const hasExactPart = Boolean(gateway || agentId || sessionId);
  if (!hasExactPart) {
    return {
      chatId: `nexus:session:${target}`,
      sessionId: `nexus:${target}`,
      surfaceId: `nexus-conversation:${target}`,
    };
  }
  if (!gateway || !agentId || !sessionId) return null;
  const lane = sessionModelBindingKey({
    gateway,
    agentId,
    sessionId,
    ...(node ? { node } : {}),
  });
  return {
    chatId: `nexus:session:v1:${lane}`,
    sessionId,
    agentId,
    surfaceId: `nexus-conversation:v1:${lane}`,
  };
}

type NexusActiveLane = Readonly<{
  mode: ConversationMode;
  target: string;
  agentId?: string;
  sessionId?: string;
  gatewayUrl?: string;
  node?: string;
}>;

/** Who a command catalog, or its in-flight read, belongs to: the source epoch
 * it was asked under and its exact session. The object is also the token. */
type CommandCatalogOwner = Readonly<{
  epoch: object;
  agentId: string | null;
  sessionId: string | null;
}>;

/** One bus message resolved by id (read_message verb) — the data behind the
 * opened nexus tool chip's envelope. */
export type NexusResolvedMessage = {
  id: string;
  from: string | null;
  scope: string | null;
  thread: string | null;
  body: string;
  createdAt: number | null;
};

/** Tool-call payload on a session row (AG-UI TOOL_CALL_* via observe_tail). */
export type NexusObserveToolCall = {
  id: string;
  name: string;
  status: string;
  args: string;
  result: string;
  /** Concise one-line display summary retained by the paint-only local chat cache. */
  summary?: string;
  /** True when full tool args/result were omitted from the local cache and load on demand. */
  detailsOmitted?: boolean;
};

type HistoryRow = {
  nativeTurnId?: string;
  evidence?: RecordingEvidence;
  rowSource?: "pact" | "live" | "cache" | "channel" | "dm" | "peek";
  order?: NexusRowOrder;
  pactOrder?: NexusRowPactOrder;
  projection?: "live-aggregate";
  key: string;
  channel?: "reasoning" | "compaction" | "command" | null;
  compaction?: NexusCompactionEpisode | null;
  slashCommand?: NexusSlashCommandPayload | null;
  occurrenceId?: string | null;
  messageId?: string | null;
  clientMessageId?: string | null;
  deliveryStatus?: "not_delivered";
  deliveryReason?: string | null;
  /** operator prompt proved interrupted by Stop via owned, current, accepted errorReason="interrupted". */
  interrupted?: boolean;
  author: string;
  authorKind: string;
  sessionId: string | null;
  mine: boolean;
  when: number;
  summary?: string | null;
  body: string;
  presence?: string | null;
  currentWork?: string | null;
  model?: string | null;
  replies?: NexusReplyInfo | null;
  tool?: NexusObserveToolCall | null;
  /** Affirmative exact-version settlement from sessionStreamStore.settledRowRevisions. */
  markdownSettled?: boolean;
  /** A saved turn-end follows this exact final text/tool item. */
  recordedTurnEnded?: boolean;
  /** An authoritative live RUN_FINISHED closed the turn at this final item. */
  liveTurnEnded?: boolean;
  /** Saved history this lane has not read lies just before this row. */
  gapBefore?: boolean;
  /** A queued peer DM's Gateway delivery state (contract). */
  outgoingStatus?: "waiting" | "not_delivered";
  outgoingReason?: string;
  /** Who a peer DM did not reach, when its peer reported the failure. */
  outgoingRecipient?: string;
  /** Drawn as one system line, not a message (an unmatched delivery report). */
  systemLine?: boolean;
};

type RequestContextStep = { kind: "agent" | "tool" | "user"; text: string };
type RequestContext = {
  lastMessage?: string;
  steps?: readonly RequestContextStep[];
  contextTiming?: "recent";
};

type NexusTranscriptPageWire = {
  viewer?: { gatewayUrl: string; localOperatorName: string; localOperatorProject: string };
  mode?: "append" | "replace";
  /** The observe reader’s last display rows; never canonical or queue state. */
  liveEvents?: NexusStreamRow[];
  tailRevision?: string;
  events: NexusStreamRow[];
  /** Recording health is independent of this successful saved-history read. */
  recording_warning?: string | null;
  /** "recording": read from the session's PACT recording on the desktop
   * because Gateway saved history failed (session_transcript_recording). */
  history_source?: "recording";
  total?: number;
  has_before?: boolean;
  has_after?: boolean;
  before_synthetic?: boolean;
  page_cuts?: Array<{
    first_row_id: string;
    before: { row_id: string; seq?: number | null };
  }>;
  cursors?: {
    before?: { row_id?: string; seq?: number | null } | null;
    after?: { row_id?: string; seq?: number | null } | null;
  };
  head?: { root_id?: string | null; revision?: number | null } | null;
};

export type NexusReplyInfo = {
  count: number;
  repliers: readonly string[];
  lastAt: number | null;
};

type OpenSideChatOptions = {
  floating?: boolean;
  placement?: "tab" | "split";
  authority?: NexusSessionLaneAuthority;
  moveToRegion?: boolean;
};

// -- structured commands (SPEC-ws-full-command-access revision 1) --------------------

export type NexusCommandParam = {
  name: string;
  type: "string" | "number" | "boolean";
  required?: boolean;
  enum?: readonly string[] | null;
};

export type NexusCommandDescriptor = {
  name: string;
  class: "gateway" | "harness";
  title?: string | null;
  description?: string | null;
  invocation: "structured" | "input-passthrough";
  needsTurn?: boolean;
  args: readonly NexusCommandParam[];
};

export type NexusCommandCatalog = {
  harness: string | null;
  catalogVersion: string;
  commands: readonly NexusCommandDescriptor[];
};

const SESSION_SKILLS_TTL_MS = 15_000;
const EMPTY_AGENT_SKILLS: readonly AgentSkillEntry[] = [];
const EMPTY_RECENT_COMMANDS: readonly string[] = [];

type SessionSkillsOwner = {
  epoch: object;
  agentId: string | null;
  sessionId: string | null;
  gatewayUrl: string;
  harness: string;
  cwd: string;
  fetchedAt: number;
};

type DispatchedCompactPrompt = {
  text: string;
  rejected?: boolean;
};

type ComposerCompactEntry = {
  request: ComposerCompactRequest;
  sessionId: string;
  viaPrompt: boolean;
  // Live episode evidence is provisional until the bare RPC succeeds.
  pendingBareReply?: { episode?: NexusCompactionKey; terminal?: CompactRequestOutcome };
  dispatchSequence?: number;
  wake?: () => void;
  abortController?: AbortController;
};

export type UnresolvedCompactReservation = {
  laneKey: string;
  gatewayUrl: string;
  agentId: string;
  sessionId: string;
  clientCommandId: string;
  status: "pending" | "uncertain";
  preDispatch?: boolean;
  viaPrompt?: boolean;
  awaitNativeCompletion?: boolean;
  startReceiptAccepted?: boolean;
  pendingNativeTerminal?: "ended" | { failed: string };
  episode?: NexusCompactionKey;
  dispatchRevision?: number;
  dispatchSequence?: number;
  promptAdmitted?: boolean;
  reason: string;
  text?: string;
  draftKey?: number;
  draftRevision?: number;
};

/** Whether a settled model read gave this session a catalog worth keeping
 * warm. No catalog, a load error, an "unsupported" availability, or a
 * backend that reports "unsupported" all mean the session has none, and
 * Lens shows "Model not reported". */
function sessionModelCatalogUsable(snapshot: SessionModelSnapshot, raw?: unknown): boolean {
  if (snapshot.catalogError) return false;
  if (raw && typeof raw === "object" && (raw as { availability?: unknown }).availability === "unsupported") return false;
  if (snapshot.catalog) return true;
  return Boolean(snapshot.acpCatalog && snapshot.acpCatalog.backend !== "unsupported");
}

type SessionRuntimeIncarnation = {
  runtimeId: string;
  incarnationId: string | null;
  startedAt: number | null;
};

/** A runtime counts as replaced when it came up after the answer was
 * remembered without one, or when a runtime id, native incarnation id or
 * start time known on both sides differs. A row briefly missing from the
 * roster, or a field that is not reported, is not a restart. */
function runtimeReplaced(
  remembered: SessionRuntimeIncarnation | null,
  current: SessionRuntimeIncarnation | null,
): boolean {
  if (!current) return false;
  if (!remembered) return true;
  if (remembered.runtimeId !== current.runtimeId) return true;
  if (remembered.incarnationId && current.incarnationId && remembered.incarnationId !== current.incarnationId) return true;
  return remembered.startedAt !== null && current.startedAt !== null && remembered.startedAt !== current.startedAt;
}

function isUncertainCompactionClearDetail(detail: string): boolean {
  return /disconnect|resync|reset|timed?\s*out|timeout|uncertain|unconfirmed|-32011/i.test(detail);
}

export type ComposerRoute =
  | { kind: "input" }
  | { kind: "command"; name: string; args: Record<string, string> };

type NexusQueueReceipt = {
  commandId: string;
  clientMessageId?: string | null;
  sessionId?: string | null;
  state: Exclude<NexusQueueState, "saving">;
  revision: number;
  seq: number;
};

/**
 * One-path determinism for composer text (spec §4/§13.6): slash text whose
 * first token is a structured catalog command with a clean positional
 * arg mapping goes out as ONE `command` envelope; everything else — no
 * catalog yet, unknown token, passthrough command, unmappable args — goes
 * out as ONE plain input for the harness to interpret. Never both.
 */
export function routeComposerText(
  catalog: NexusCommandCatalog | null | undefined,
  body: string,
): ComposerRoute {
  if (!body.startsWith("/") || !catalog) return { kind: "input" };
  const tokens = body.trim().split(/\s+/);
  const name = tokens[0]?.slice(1);
  if (!name) return { kind: "input" };
  const descriptor = catalog.commands.find(
    (command) => command.name === name && command.invocation === "structured",
  );
  if (!descriptor) return { kind: "input" };
  const values = tokens.slice(1);
  // Conservative mapping: more tokens than params, a non-string param, or a
  // missing required param → passthrough (the harness gives its own UX,
  // e.g. a bare /model opens claude's picker).
  if (values.length > descriptor.args.length) return { kind: "input" };
  if (descriptor.args.some((param) => param.type !== "string")) {
    return { kind: "input" };
  }
  const args: Record<string, string> = {};
  descriptor.args.forEach((param, index) => {
    const value = values[index];
    if (value !== undefined) args[param.name] = value;
  });
  const missingRequired = descriptor.args.some(
    (param) => param.required && args[param.name] === undefined,
  );
  if (missingRequired) return { kind: "input" };
  return { kind: "command", name, args };
}

export type AcpComposerSlashGuardResult =
  | { kind: "allow"; text: string }
  | { kind: "escaped"; text: string }
  | { kind: "reject"; message: string };

/**
 * Composer-side guard for headless ACP sessions.
 *
 * - Non-ACP (headed PTY) sessions and non-slash messages (including messages containing
 *   Unix paths later in the sentence) pass through unchanged.
 * - Bare `"/"` or `"/ "` (only whitespace after `"/"`) is refused with a clear inline error
 *   before creating an outgoing bubble or invoking the backend.
 * - Leading `"/"` text matching a command advertised in the session's catalog
 *   (`available_commands` / structured / passthrough) passes through verbatim.
 * - Leading `"/"` text that does NOT match an advertised command (e.g. `"/unknownword"`,
 *   `"/ hello"`, `"/path/to/file"`) is escaped as plain text (`"\\/" + rest`) when the
 *   session catalog is loaded (or always when whitespace follows `"/"`), preventing ACP
 *   bridges from stalling or hijacking it while remaining idempotent with Nexus's ACP guard.
 */
export function guardAcpComposerText(
  body: string,
  options: {
    transport?: string | null;
    catalog?: NexusCommandCatalog | null;
  },
): AcpComposerSlashGuardResult {
  if (options.transport !== "acp") {
    return { kind: "allow", text: body };
  }
  const trimmed = body.trimStart();
  if (!trimmed.startsWith("/")) {
    return { kind: "allow", text: body };
  }
  const afterSlash = trimmed.slice(1);
  if (afterSlash.trim().length === 0) {
    return {
      kind: "reject",
      message:
        'A bare "/" is not a valid prompt or slash command. Enter a command name or message text.',
    };
  }
  if (/^\s/.test(afterSlash)) {
    return { kind: "escaped", text: `\\${trimmed}` };
  }
  const token = afterSlash.split(/\s+/, 1)[0] ?? "";
  const commands = options.catalog?.commands;
  if (!commands) {
    return { kind: "allow", text: body };
  }
  const isAdvertised = commands.some((cmd) => {
    const normalized = cmd.name.trim().replace(/^\/+/, "");
    return (
      normalized.length > 0 &&
      normalized.toLowerCase() === token.toLowerCase()
    );
  });
  if (isAdvertised) {
    return { kind: "allow", text: body };
  }
  return { kind: "escaped", text: `\\${trimmed}` };
}

const IDENTITY_KEY = "identity";
const ARCHIVED_THREADS_KEY = "archivedThreads";

type LiveAnchor = {
  messageId: string;
  occurrenceId: string | null;
  text: string;
  settled: boolean;
};

type SavedTextItemMeta = {
  itemId: string;
  occurrenceId: string | null;
  hasExplicitOccurrence: boolean;
  occurrenceConflict: boolean;
};

type SavedAnchorEntry = {
  /** JS string offset when Stop preceded a late delta. */
  lateTextOffset?: number;
  /** Body offsets where each later saved block of the same item begins. */
  blockStarts?: number[];
  index: number;
  docKind: string;
  row: HistoryRow;
  occurrenceId: string | null;
  hasExplicitOccurrence: boolean;
  occurrenceConflict: boolean;
};

function mergeSavedProducerOccurrence(
  target: {
    occurrenceId: string | null;
    hasExplicitOccurrence: boolean;
    occurrenceConflict: boolean;
  },
  occ: { occurrenceId: string | null; hasExplicitOccurrence: boolean },
): void {
  if (!occ.occurrenceId) return;
  if (target.occurrenceId && target.occurrenceId !== occ.occurrenceId) {
    target.occurrenceConflict = true;
    return;
  }
  target.occurrenceId = occ.occurrenceId;
  target.hasExplicitOccurrence ||= occ.hasExplicitOccurrence;
}

function nonEmptyIdentity(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function savedDocumentOccurrenceId(
  data: Record<string, unknown>,
): string | null {
  return nonEmptyIdentity(data.occurrenceId) ?? nonEmptyIdentity(data.occurrence_id);
}

function savedProducerOccurrenceId(
  event: NexusStreamRow,
  data?: Record<string, unknown>,
): { occurrenceId: string | null; hasExplicitOccurrence: boolean } {
  const docOcc = data ? savedDocumentOccurrenceId(data) : null;
  if (docOcc) return { occurrenceId: docOcc, hasExplicitOccurrence: true };
  const rowOcc = nonEmptyIdentity(event.occurrenceId);
  if (rowOcc && !rowOcc.startsWith("nexus-hook:")) {
    return { occurrenceId: rowOcc, hasExplicitOccurrence: false };
  }
  return { occurrenceId: null, hasExplicitOccurrence: false };
}

function areTextBodiesOccurrenceCompatible(
  savedBody: string,
  liveText: string,
  liveIncomplete: boolean,
  hasSharedOccurrence: boolean,
): boolean {
  const normSaved = normalizeSettledBody(savedBody);
  const normLive = normalizeSettledBody(liveText);
  if (normLive.length === 0) {
    if (normSaved.length === 0) return hasSharedOccurrence;
    return hasSharedOccurrence && liveIncomplete;
  }
  if (normSaved.length === 0) {
    return hasSharedOccurrence;
  }
  if (normSaved === normLive) return true;
  return normSaved.startsWith(normLive) || normLive.startsWith(normSaved);
}

/** the cleanup coalescing key of one observed lane (a newer
 * park/stop for the lane supersedes a waiting older one). */
/** The cleanup lane's coalescing key for one observed lane: the same exact
 * identity as the lane and the park/stop payload, node included,
 * so two nodes' cleanups for the same session never supersede each other. */
export function observerCleanupKey(args: { name: string; agentId?: string; sessionId?: string | null; gateway?: string; node?: string | null }): string {
  return `observer:${args.gateway ?? ""}\u0000${args.agentId ?? ""}\u0000${args.sessionId ?? ""}\u0000${args.node ?? ""}\u0000${args.name}`;
}

export class NexusUi {
  readonly store: NexusStore;
  /** Derived local cache of the last K messages per conversation. */
  readonly localChatCache: LocalChatCache;
  private recoveryReconcileRevision = 0;
  private readonly recoveryReconcileListeners = new Set<() => void>();
  /** Unread marks for the project rail's linked conversations (C35). */
  readonly unread: RailUnreadTracker;
  /** Read state of the lane inbox in agents' session lanes. */
  readonly inbox: LaneInboxReads;
  readonly hookRequests: HookRequestStore;
  /** B2: lens.nexus/asks, so settled asks survive a reload. */
  readonly asks: AsksLedger | undefined;
  readonly agentLifecycle: AgentLifecycleTracker;
  readonly sessionStream: NexusSessionStreamStore;
  readonly sessionOutgoing = new SessionOutgoingRows();
  readonly orderAuditor = new SessionOrderAuditor();
  readonly apiErrorAutoContinue: ApiErrorAutoContinueController<NexusSessionLaneAuthority>;
  readonly sessionModels = new NexusSessionModelState();
  /**
   * the text of queued messages a chat tab brought from another OS window, by
   * command id and client message id. The daemon's queue snapshot carries a command's
   * state but not always its text (the sending window held that), so a moved tab's
   * queue rows would otherwise show blank. Display only; never sent.
   */
  private readonly carriedQueueText = new Map<string, string>();
  /** in-progress queued messages a tab brought, per session lane (see adoptCarriedQueueCommands). */
  private readonly carriedQueueCommands = new Map<string, Array<NexusQueueCommand & { carriedAt: number }>>();
  private identityListeners = new Set<() => void>();
  private archiveListeners = new Set<() => void>();
  private static readonly MESSAGE_CACHE_MAX = 256;
  private static readonly MESSAGE_FAILED_MAX = 512;
  private messageCache = new Map<string, NexusResolvedMessage>();
  private messageInFlight = new Set<string>();
  private messageFailed = new Set<string>();
  private eventUnsubscribers: (() => void)[] = [];
  private composerCompactRequests = new Map<string, ComposerCompactEntry>();
  private unresolvedCompactReservations = new Map<string, UnresolvedCompactReservation>();
  private reservationCompactSnapshots = new Map<string, ComposerCompactRequest>();
  private compactReservationViewer: string | null = null;
  private composerCompactListeners = new Set<() => void>();
  private sessionBootstraps = new Map<
    string,
    { generation: number; mountEpoch: number | null; promise: Promise<void> }
  >();
  // Cached panes share one viewer, including before the first status reply.
  private keptViewer: string | null = null;
  private keptReadSequence = 0;
  private lastAcceptedKeptRead = 0;
  private readonly retiredColdViewers = new Set<string>();
  private readonly keptSessionLoads = new Map<string, { viewer: string | null | undefined; promise: Promise<void> }>();
  private readonly pactAuthoritativeLanes = new Set<string>();
  private readonly cachedOnlyLanes = new Set<string>();
  private readonly phoneSessionWrites = new Map<string, ReturnType<typeof setTimeout>>();
  private static readonly SESSION_CONVERSATION_ROWS_CACHE_CAPACITY = 4;
  private readonly sessionConversationRowsCache = new Map<
    string,
    {
      state: ReturnType<NexusSessionStreamStore["getSnapshot"]>;
      target: string;
      me: string;
      sessionId: string | null;
      rows: readonly HistoryRow[];
    }
  >();
  private readonly observedTailRevisions = new Map<string, string>();
  private readonly laneLiveSourceSeqs = new Map<
    string,
    { prefix: string; seq: bigint }
  >();
  /** the positively proven viewer key (provenViewerKey of the last published viewer)
   * that the held rows were read under. null = unknown: a rotation then clears, as before. */
  private retainedViewerIdentity: string | null = null;
  /** a source generation first seen in a read result, before any status proved its
   * viewer, with the generation it replaced and the Gateway it came from. While set, no
   * session read or kept-cache restore settles. A status for it ends the wait; a status for
   * any newer generation, another Gateway, or a login supersedes it (no old rows return). */
  private awaitingGenerationProof: { generation: string; witness: string | null; gateway: string | null } | null = null;
  /** generations observed in reads that were superseded before any status proved them.
   * They never lift a hold and never settle a read. Bounded. */
  private readonly fencedGenerations = new Set<string>();
  private readonly observedLiveAnchors = new Map<
    string,
    { tailRevision: string; toolIds: ReadonlySet<string>; userIds: ReadonlySet<string> }
  >();
  private readonly callerOwnedHistoryFailures = new WeakSet<Promise<void>>();
  private sessionPactGenerations = new Map<string, number>();
  private sessionHistoryListeners = new Map<
    string,
    Set<(error: string | null) => void>
  >();
  private sessionRecordingWarnings = new Map<
    string,
    { request: number; warning: string | null }
  >();
  private sessionRecordingRequest = 0;
  /** Lanes whose newest durable read came from the desktop PACT recording
   * because Gateway saved history failed. Cleared by the next Gateway read. */
  private readonly recordingFallbackLanes = new Set<string>();
  private historySourceEpoch = {};
  private offlineRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private offlineRetryDelay = 2_000;
  private mountedGatewayRehydrateTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTranscriptPushSeq = new Map<string, number>();
  private static readonly TRANSCRIPT_PUSH_COALESCE_MS = 1_000;
  private static readonly TRANSCRIPT_PUSH_BURST_IMMEDIATE = 2;
  private transcriptPushCoalesce = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout> | null;
      coalescedCount: number;
      lastHydrateAt: number;
      burstUsed: number;
    }
  >();
  private pendingChatSwitchMarks = new Map<
    string,
    { mark: PendingPerfMark; timer: ReturnType<typeof setTimeout> | null }
  >();
  private readonly staleSourceRetriedLanes = new Set<string>();
  private sessionRecordingListeners = new Map<string, Set<() => void>>();
  private sessionBindings = new Map<string, string>();
  private sessionModelBindings = new Map<string, SessionModelBinding>();
  private sessionModelCatalogRequests = new Map<string, number>();
  private sessionModelCatalogRequestCounter = 0;
  private nativeOptionWrites = new Set<string>();
  /** The source epoch each published native catalog was read under. Option
   * offers are admitted only while that epoch is still the proven one, so an
   * operator/auth change retires them at once, before any catalog re-read. */
  private catalogSourceEpochs = new WeakMap<object, number>();
  /** The source epoch each native model switch began under. */
  private nativeSwitchEpochs = new Map<number, number | null>();
  private static readonly WARM_OBSERVER_MAX = 5;
  private static readonly DM_ROWS_CACHE_MAX = 32;
  /** Bounded in-memory DM rows cache keyed by (gateway, viewer, target, viewAs)
   * so DM remounts paint synchronously on frame 0. Cleared on viewer/source
   * replacement in clearKeptSessions(). */
  private dmRowsCache = new Map<string, readonly HistoryRow[]>();
  private keptClearVersion = 0;
  private static readonly CAPTURED_DM_RETRY_KEY_MAX = 64;
  private capturedDmRetryKeys = new Map<
    string,
    { message: string; idempotencyKey: string; everUncertain: boolean }
  >();
  /** DMs the Gateway answered `queued: true` (201 waiting_for_peer), by message
   * id, until history carries the Gateway's own delivery state for them. */
  private peerQueuedDms = new Map<string, { waitingReason: string; node: string | null }>();
  private peerQueuedDmListeners = new Set<() => void>();
  private peerQueuedDmVersion = 0;
  private static readonly PEER_QUEUED_DM_MAX = 256;

  subscribePeerQueuedDms = (listener: () => void): (() => void) => {
    this.peerQueuedDmListeners.add(listener);
    return () => { this.peerQueuedDmListeners.delete(listener); };
  };
  peerQueuedDmsVersion = (): number => this.peerQueuedDmVersion;
  peerQueuedDm(messageId: string | null | undefined): { waitingReason: string; node: string | null } | null {
    return messageId ? this.peerQueuedDms.get(messageId) ?? null : null;
  }
  notePeerQueuedDm(messageId: string, waitingReason: string, node: string | null): void {
    if (!messageId) return;
    if (this.peerQueuedDms.size >= NexusUi.PEER_QUEUED_DM_MAX) {
      const oldest = this.peerQueuedDms.keys().next().value;
      if (oldest !== undefined) this.peerQueuedDms.delete(oldest);
    }
    this.peerQueuedDms.set(messageId, { waitingReason, node });
    this.publishPeerQueuedDms();
  }
  /** The DM's other side as the operator knows it (`delta`, not `delta@node`). */
  private dmRecipientLabel(target: string): string {
    const member = this.memberForAgent(target);
    return member ? memberShortName(member) : target;
  }

  settlePeerQueuedDm(messageId: string): void {
    if (this.peerQueuedDms.delete(messageId)) this.publishPeerQueuedDms();
  }
  private publishPeerQueuedDms(): void {
    this.peerQueuedDmVersion += 1;
    for (const listener of [...this.peerQueuedDmListeners]) listener();
  }
  private static readonly WARM_OBSERVER_TTL_MS = 60_000;
  private static readonly WARM_CLOSED_CHAT_MAX = 5;
  private static readonly WARM_CLOSED_ROW_LIMIT = 100;
  private static readonly INITIAL_SESSION_HEAD_LIMIT = 40;
  private static readonly SESSION_CATCHUP_LIMIT = 80;
  // model catalogs are push-invalidated via Gateway `session.model` and
  // `modelReportRevision` bumps (and refreshed on picker open); keep a slow
  // 5-minute fallback TTL instead of re-fetching every 15s during idle churn.
  private static readonly WARM_MODEL_CATALOG_TTL_MS = 300_000;
  /** Insertion-ordered LRU of closed exact lanes retaining a trimmed warm page. */
  private warmTranscriptLanes = new Map<
    string,
    {
      target: string;
      sessionId: string | null;
      authority: NexusSessionLaneAuthority;
      gateway?: string;
    }
  >();
  /** Closed lanes whose eviction was deferred by an in-flight history read;
   * keyed by laneKey -> sessionSourceEpoch so settlement retries only within
   * the same source lifetime. */
  private pendingClosedEvictions = new Map<string, object>();
  /** Closed lanes whose transcript cache was evicted (or marked for eviction)
   * while a parked observer or late display-cache read may still deliver
   * transcript frames; cleared when the lane is reopened. */
  private evictedClosedTranscriptLanes = new Set<string>();
  private static readonly EVICTED_CLOSED_LANE_TRACK_MAX = 512;
  private static readonly TRANSCRIPT_ROW_MUTATION_OPS = new Set<
    NexusSessionStreamMutation["op"]
  >(["upsert", "append_text", "append_tool_args", "remove", "settle"]);
  private nextObserverMountEpoch = 0;
  private observedLanesListeners = new Set<() => void>();
  private observedLanesRev = 0;
  private observedBaselineActivityRevisions = new Map<string, number>();
  private sessionObserverRefs = new Map<
    string,
    {
      target: string;
      sessionId: string | null;
      authority?: NexusSessionLaneAuthority;
      gateway?: string;
      count: number;
      mountEpoch: number;
      historyFailureCurrent?: () => boolean;
      transientHistoryRetryAfter?: number;
      transientHistoryRetryTimer?: ReturnType<typeof setTimeout>;
      transientHistoryRetryCount?: number;
    }
  >();
  private warmSessionObservers = new Map<
    string,
    {
      target: string;
      sessionId: string | null;
      authority: NexusSessionLaneAuthority;
      gateway?: string;
      mountEpoch: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private warmModelCatalogFetches = new Map<
    string,
    {
      epoch: unknown;
      inFlight?: Promise<SessionModelSnapshot>;
      settledAt?: number;
      /** The session answered with no usable catalog. Only `session.model`,
       * a picker open, or a replaced runtime asks it again. */
      unsupported?: boolean;
      /** The runtime incarnation the "no catalog" answer came from. */
      runtimeIncarnation?: SessionRuntimeIncarnation | null;
    }
  >();
  /** Exact session lanes whose initial online hydration has settled (cleared on
   * eviction or source reset) so uncached chats render a skeleton until their
   * first atomic commit lands. */
  private hydratedSessionLanes = new Set<string>();
  private sessionHydrationListeners = new Map<string, Set<() => void>>();
  private sessionPageLoads = new Map<
    string,
    { generation: number; cursor: string; promise: Promise<void> }
  >();
  private sessionDeltaLoads = new Map<
    string,
    { generation: number; cursor: string; promise: Promise<void> }
  >();
  private blockedSessionBeforeCursors = new Map<string, Set<string>>();
  private pendingSessionMutations: NexusSessionStreamMutation[] = [];
  private sessionMutationFlush: ReturnType<typeof setTimeout> | null = null;
  private compactionReceiveSequence = 0;
  private sessionSourceEpoch = {};
  private sessionAuthFenceEpoch = {};
  /** Every channel's history as Lens holds it, per (Gateway, channel). */
  readonly channelLanes = new ChannelLanes(this.channelLaneIo());
  private readonly channelRowCache = new WeakMap<ChannelEntry, HistoryRow>();
  private sessionSourceGeneration: string | null = null;
  /** Source generation whose Gateway answered a DLQ call with "no route"
   * (Nexus before 8.3.73). Its failed rows keep the pre-DLQ Retry/dismiss. */
  private dlqUnsupportedSource: string | null = null;
  private sessionLoginPending = false;
  // identity of the sign-in in flight. Only a newer sign-in replaces it; a status refresh
  // that admits a generation (and resets the read epoch) never orphans its reply or its cleanup.
  private loginAttempt: object | null = null;
  private readonly compactPrompts = new Map<string, Map<string, DispatchedCompactPrompt>>();
  // Prompts initiated locally in this Lens session via markQueueSaving, paired with
  // the event keys already rendered in the lane transcript at send time so:
  // (1) historical completed commands hydrated from queue_snapshot are never appended
  //     as synthetic bubbles at the bottom of the chat; and
  // (2) an already-rendered identical message can never falsely clear or dedupe a new send.
  private readonly localSavingCommands = new Map<
    string,
    { createdAt: number; baselineEventKeys: ReadonlySet<string> }
  >();
  // One in-flight send per exact lane, tagged with the source epoch it started under: a caller under a
  // newer source never joins (or inherits the result of) an older send.
  private readonly queuedSends = new Map<string, { epoch: unknown; send: Promise<unknown> }>();
  private readonly submissionRecovery = new SubmissionRecoveryLoop();
  private readonly submissionRecoveryWatches = new Map<
    string,
    { isCurrent: () => boolean; wake: () => void; unsubscribe: () => void }
  >();
  private readonly pendingStopDiagnostics = new Map<
    string,
    {
      laneKey: string;
      sessionId: string;
      isRemote: boolean;
      clickedAtMs: number;
      registeredAtMs: number;
      sawTurnActiveTrue: boolean;
      sawLiveSnapshot: boolean;
      rpcSettled: boolean;
      rpcInterrupted: boolean | null;
      pendingClear?: {
        clearedAtMs: number;
        elapsedMs: number;
        hasObservationOwner: boolean;
        observationRevision: number | null;
        verifiedOwnedIdle: boolean;
      };
    }
  >();
  private readonly pendingInterruptByLane = new Map<
    string,
    Promise<{ interrupted: boolean; held?: boolean; reason?: string }>
  >();
  private disposed = false;

  private assertGatewayOnline(): void {
    if (this.store.getSnapshot().gatewayOffline || this.store.replacingPublishedAuthority)
      throw new Error("Gateway offline or reconnecting; this view is read-only");
  }

  private async readGateway<T>(verb: string, args: object, gateway?: string): Promise<T> {
    this.assertGatewayOnline();
    const epoch = this.store.getSnapshot().sourceEpoch;
    try {
      // a view read, counted against the plugin's read share.
      const result = await this.ctx.backend.invoke<T>(verb, args, { read: true });
      if (this.disposed) throw new Error("Session runtime was disposed during read");
      if (epoch !== this.store.getSnapshot().sourceEpoch)
        throw new Error("Session authentication source changed during read");
      return result;
    } catch (error) {
      if (!this.disposed) {
        const sessionId = "sessionId" in args && typeof args.sessionId === "string" ? args.sessionId : undefined;
        const thread = verb === "thread_history" && "name" in args && typeof args.name === "string" ? args.name : undefined;
        const checkFailedRead = thread || (sessionId && ["queue_snapshot", "session_transcript", "observe_tail"].includes(verb));
        this.store.reportGatewayFailure(error, gateway, epoch, checkFailedRead ? {
          key: JSON.stringify([verb, sessionId, thread]), sessionId, thread,
          read: async () => {
            const result = await this.ctx.backend.invoke(verb, args, { read: true });
            if (verb === "queue_snapshot" && queueSnapshotSessionId(result) !== sessionId)
              throw new Error("Recovered queue does not match the captured runtime session");
          },
        } : undefined);
      }
      throw error;
    }
  }

  private reconcileOfflineRetry(): void {
    const snapshot = this.store.getSnapshot();
    if (this.disposed || (!snapshot.gatewayOffline && !snapshot.statusRetryPending)) {
      if (this.offlineRetryTimer !== null) clearTimeout(this.offlineRetryTimer);
      this.offlineRetryTimer = null;
      this.offlineRetryDelay = 2_000;
      return;
    }
    if (this.offlineRetryTimer !== null) return;
    this.offlineRetryTimer = setTimeout(() => {
      this.offlineRetryTimer = null;
      this.offlineRetryDelay = Math.min(this.offlineRetryDelay * 2, 30_000);
      void this.store.refresh().finally(() => this.reconcileOfflineRetry());
    }, this.offlineRetryDelay);
  }

  private async readSessionSource<T>(
    verb: "queue_snapshot" | "observe_tail" | "submission_recovery",
    args: object,
  ): Promise<T> {
    if (this.sessionLoginPending)
      throw new Error("Session authentication is changing");
    const epoch = this.sessionSourceEpoch;
    const authFence = this.sessionAuthFenceEpoch;
    const startingGeneration = this.sessionSourceGeneration;
    const gateway = this.store.getSnapshot().status?.gatewayUrl;
    // A read that names its source (a captured lane, or a mutation lane's
    // captured Gateway) runs only while connected to exactly that source, and
    // its result is discarded if the connection moved meanwhile.
    const named = (args as { gateway?: unknown }).gateway;
    const expected = typeof named === "string" && named ? named : undefined;
    if (expected && expected !== gateway)
      throw new Error("Session source is linked on another Gateway");
    const result = await this.readGateway<T>(verb, args, expected ?? gateway ?? undefined);
    if (this.disposed)
      throw new Error("Session runtime was disposed during read");
    const resultSource =
      result && typeof result === "object" && "sourceGeneration" in result
        ? result.sourceGeneration
        : null;
    const sameInitialGeneration =
      startingGeneration === null &&
      authFence === this.sessionAuthFenceEpoch &&
      typeof resultSource === "string" &&
      resultSource.length > 0 &&
      resultSource === this.sessionSourceGeneration;
    if (
      (epoch !== this.sessionSourceEpoch && !sameInitialGeneration) ||
      gateway !== this.store.getSnapshot().status?.gatewayUrl
    )
      throw new Error("Session authentication source changed during read");
    if (
      verb === "queue_snapshot" &&
      "sessionId" in args &&
      args.sessionId &&
      queueSnapshotSessionId(result) !== args.sessionId
    )
      throw new Error("Queue snapshot does not match captured session");
    if (
      verb === "submission_recovery" &&
      (!result ||
        typeof result !== "object" ||
        !("sessionId" in result) ||
        !("sessionId" in args) ||
        result.sessionId !== args.sessionId)
    )
      throw new Error("Submission inspection does not match captured session");
    const source =
      result && typeof result === "object" && "sourceGeneration" in result
        ? result.sourceGeneration
        : null;
    // while a generation that arrived ahead of its status awaits proof, NO session read
    // settles (whether or not its result names a generation): the poll re-reads once status
    // proves the viewer, so nothing read now lands in the previous viewer's lanes.
    if ((typeof source === "string" && this.fencedGenerations.has(source)) ||
      (this.awaitingGenerationProof !== null && (typeof source !== "string" ||
        source === this.awaitingGenerationProof.generation || source === this.awaitingGenerationProof.witness))) {
      throw new Error("Session authentication source changed during read");
    }
    if (typeof source === "string" && source.length > 0) {
      if (this.sessionSourceGeneration !== source) {
        let concealed = false;
        if (this.sessionSourceGeneration !== null) {
          clearPeerLinksCache();
          this.historySourceEpoch = {};
          this.pruneExpiredUnretainedSessions();
          // (The first generation learned is not a change.)
          const published = this.store.getSnapshot().status;
          const identity = provenViewerKey(this.store.cacheAuthority);
          if (
            published?.sourceGeneration?.trim() === source &&
            identity !== null && identity === this.retainedViewerIdentity
          ) {
            // the status already published for THIS generation names the same proven
            // viewer on the same Gateway (checked above): only the backend's credential
            // generation rotated. Retire every in-flight read, keep the rows, re-read.
            this.retireSessionReadsKeepRows();
            // A proven newer generation supersedes any earlier one still awaiting proof.
            this.releaseGenerationHold(source);
          } else {
            // Not (yet) proven for this generation: hide every lane now (the kept cache and the
            // Gateway history are untouched) and wait for status. Same proven viewer: the poll
            // re-reads; another or unknown viewer: the status path keeps them cleared.
            this.clearKeptSessions();
            this.channelLanes.clear();
            // A backend whose status advertises no generation can never prove one: the lanes
            // are cleared (base behaviour) and reads continue. Otherwise wait for the proof.
            if (published?.sourceGeneration?.trim()) {
              const held = this.awaitingGenerationProof;
              // A further unproved generation during a hold: fence the one it replaces, and keep
              // the ORIGINAL published witness and Gateway (they are what the hold is against).
              if (held !== null) this.fenceGeneration(held.generation);
              this.awaitingGenerationProof = {
                generation: source,
                witness: held ? held.witness : published.sourceGeneration.trim(),
                gateway: held ? held.gateway : published.gatewayUrl ?? null,
              };
              concealed = true;
              void this.store.refresh();
            }
          }
          this.sessionAuthFenceEpoch = {};
        }
        if (concealed) {
          this.sessionStream.invalidateCallerCorrelations();
          this.sessionModels.invalidateCallerCorrelations();
          this.sessionSourceEpoch = {};
          this.pendingSessionMutations = [];
          // The observed generation is NOT admitted yet: sessionSourceGeneration stays at the last
          // proved one until a status proves this one's viewer (then the next read rotates).
          throw new Error("Session authentication source changed during read");
        }
        this.sessionStream.invalidateCallerCorrelations();
        this.sessionModels.invalidateCallerCorrelations();
        this.sessionSourceEpoch = {};
        this.pendingSessionMutations = [];
      }
      this.sessionSourceGeneration = source;
      if (verb === "queue_snapshot" && isQueueSnapshotSessionNotRetained(result)) {
        this.retireUnretainedSessionFromQueueRead(args, result, expected ?? gateway ?? undefined);
      }
      if (
        result &&
        typeof result === "object" &&
        "queue" in result &&
        result.queue &&
        typeof result.queue === "object"
      ) {
        return {
          ...result,
          queue: { ...result.queue, sourceGeneration: source },
        };
      }
    } else if (verb === "queue_snapshot" && isQueueSnapshotSessionNotRetained(result)) {
      this.retireUnretainedSessionFromQueueRead(args, result, expected ?? gateway ?? undefined);
    }
    return result;
  }

  private fenceSessionMutation(
    mutation: NexusSessionStreamMutation,
  ): NexusSessionStreamMutation | null {
    // while a generation awaits its viewer proof, no pushed mutation is admitted (at
    // ingress or at the delayed flush, which both come through here); a fenced (superseded,
    // never proved) generation is never admitted at all.
    const fenceDrop = (reason: string): null => {
      emitChatStreamLog({
        event: "chat.stream.mutation_fenced",
        level: "warn",
        outcome: "skip",
        sessionId: mutation.session,
        summary: `fenced session-stream mutation (${mutation.op}: ${reason})`,
        data: { op: mutation.op, reason },
      });
      return null;
    };
    if (this.awaitingGenerationProof !== null) return fenceDrop("awaiting_generation_proof");
    // A pending sign-in has retired the active generation and blocks reads; it blocks pushes too,
    // so a tagged push cannot slip through while no generation is admitted.
    if (this.sessionLoginPending) return fenceDrop("login_pending");
    if (mutation.sourceGeneration && this.fencedGenerations.has(mutation.sourceGeneration)) {
      return fenceDrop("fenced_generation");
    }
    if (
      mutation.sourceGeneration &&
      this.sessionSourceGeneration &&
      mutation.sourceGeneration !== this.sessionSourceGeneration
    )
      return fenceDrop("generation_mismatch");
    if (
      mutation.sourceGeneration &&
      !this.sessionSourceGeneration &&
      [
        "queue_snapshot",
        "queue_transition",
        "native_queue_state",
        "native_queue_send_now",
        "native_queue_revoked",
        "input_ack",
        "input_error",
        "input_uncertain",
        "command_receipt",
        "transcript_updated",
        "cursor_reset",
        "session_model",
        "agent_lifecycle",
      ].includes(mutation.op)
    )
      return fenceDrop("no_active_generation");
    const {
      terminalReceiptOnly,
      terminalReceiptProvesDelivered,
      ...rest
    } = mutation;
    return {
      ...rest,
      ...(terminalReceiptOnly === true ? { terminalReceiptOnly: true } : {}),
      ...(terminalReceiptProvesDelivered === true
        ? { terminalReceiptProvesDelivered: true }
        : {}),
      correlationCurrent: Boolean(
        this.sessionSourceGeneration &&
        mutation.sourceGeneration === this.sessionSourceGeneration,
      ),
    };
  }

  constructor(readonly ctx: PluginContext) {
    this.store = new NexusStore(ctx);
    this.asks = ctx.lanes ? new AsksLedger(ctx) : undefined;
    void this.asks?.start().catch((err) => {
      console.warn("[lens.nexus] asks ledger start failed:", err);
    });
    this.hookRequests = new HookRequestStore(ctx, () => this.store.refresh(), this.asks);
    this.agentLifecycle = new AgentLifecycleTracker(
      {
        submit: (args) => {
          let payload: Record<string, unknown> = args;
          if (args.action === "resume" || args.action === "restart") {
            const runtimes = this.store.getSnapshot().runtimes;
            const matched =
              runtimes.find(
                (rt) =>
                  rt.runtimeId === args.sessionId &&
                  (!args.node ? !rt.node : rt.node === args.node),
              ) ??
              runtimes.find(
                (rt) =>
                  rt.agentId === args.agentId &&
                  rt.active === true &&
                  (!args.node ? !rt.node : rt.node === args.node),
              ) ??
              runtimes.find(
                (rt) =>
                  rt.agentId === args.agentId &&
                  (!args.node ? !rt.node : rt.node === args.node),
              );
            const harness = matched?.harness?.trim();
            if (harness) {
              payload = { ...args, harness };
            }
          }
          return this.ctx.backend.invoke("agent_lifecycle_submit", payload);
        },
        readStatus: (args) =>
          this.ctx.backend.invoke("agent_lifecycle_status", args),
      },
      {
        onTerminal: (op) => {
          if (this.disposed) return;
          void this.store.refresh();
          // A successful status read can carry a failed command. Only report
          // settled receipts here; submission errors have their own UI.
          if (op.commandId && op.phase === "failed") {
            const member = this.store.getSnapshot().members.find(
              (row) => row.agentId === op.agentId && row.sessionId === op.sessionId
                && (remoteNodeOf(row) ?? "") === (op.node ?? ""),
            );
            const action = { restart: "Restart", stop: "Stop", resume: "Resume" }[op.action];
            const reason = op.reason === "busy"
              ? "An active turn or prompt is blocking input. Check the agent terminal before retrying."
              : op.reason
                ? formatAgentLifecycleStatus(op)?.detailLabel
                : "Check the agent terminal for details.";
            this.ctx.fail(`${action} ${member?.name ?? "agent"}`, new Error(reason));
          }
        },
      },
    );
    this.unread = new RailUnreadTracker({
      invoke: (command, args) => this.ctx.backend.invoke(command, args),
      store: this.store,
    });
    this.apiErrorAutoContinue = new ApiErrorAutoContinueController<NexusSessionLaneAuthority>({
      isEnabledForLane: (_laneKey, target) => this.isAutoContinueEnabled(target),
      isLaneTurnActive: (laneKey) => this.sessionStream.getSnapshot(laneKey).turnActive,
      isGatewayConnected: () => Boolean(this.store.getSnapshot().status?.connected),
      dispatchContinue: async ({ target, authority, prompt, clientMessageId }) => {
        await this.send("session", target, prompt, {
          sessionAuthority: authority,
          clientMessageId,
        });
      },
      onNoticeChange: (laneKey) => {
        this.sessionStream.touchLane(laneKey);
      },
    });
    this.inbox = new LaneInboxReads({
      invoke: (command, args) => this.ctx.backend.invoke(command, args),
      store: this.store,
    });
    this.localChatCache = new LocalChatCache(ctx.backend);
    this.sessionStream = new NexusSessionStreamStore(
      (receipt) => {
        this.acceptSessionModelReceipt(receipt);
        this.acceptCompactCommandReceipt(receipt);
      },
      (laneKey, command) => {
        const binding = this.sessionModelBindings.get(laneKey);
        if (
          binding &&
          command.clientMessageId &&
          binding.sessionId === command.sessionId
        )
          this.sessionModels.retireTerminal(binding, command.clientMessageId);
        this.acceptCompactQueueTerminal(laneKey, command);
      },
      (laneKey, compaction) => this.observeComposerCompact(laneKey, compaction),
      (laneKey, clientMessageId, reason) => {
        const entry = this.composerCompactRequests.get(laneKey);
        if (entry?.viaPrompt && entry.request.dispatchRevision !== null) {
          this.failUnobservedComposerCompact(laneKey, clientMessageId, reason || "Could not compact.");
        }
        const matched = [...this.sessionStream.getSnapshot(laneKey).queueCommands.values()].find(
          (command) =>
            command.correlationOwned === true &&
            command.clientMessageId === clientMessageId,
        );
        const reservation = this.unresolvedCompactReservations.get(laneKey);
        if (
          reservation?.clientCommandId === clientMessageId &&
          reservation.episode
        ) {
          return;
        }
        const detail = reason?.trim() || matched?.error?.trim() || "";
        const isUncertain =
          matched?.deliveryEvidence === "terminal_uncertain" ||
          matched?.errorCode === -32011 ||
          matched?.errorCode === 504 ||
          isUncertainCompactionClearDetail(detail);
        if (!isUncertain) {
          this.releaseUnresolvedCompactReservation(
            laneKey,
            clientMessageId,
            detail || "Could not compact.",
          );
        }
      },
    );
    let recoveryConnected = false;
    let historySource = "";
    let publishedEpoch: number | undefined;
    let previousViewer: string | null = null;
    let previousSourceGeneration = "";
    let wasOffline = false;
    let storeReconciledOnce = false;
    let lastReconcileStatus: NexusSnapshot["status"] | undefined;
    let lastReconcileOffline: boolean | undefined;
    let lastReconcileEpoch: number | undefined;
    let lastReconcileRosterEpoch: number | null | undefined;
    let lastReconcileMembers: NexusSnapshot["members"] | undefined;
    let lastReconcileRuntimes: NexusSnapshot["runtimes"] | undefined;
    let lastReconcileRuntimesAuth: boolean | undefined;
    let lastReconcileRuntimesReadAt: number | undefined;
    let lastReconcileHydratedFromCache: boolean | undefined;
    let lastReconcileViewer: string | null | undefined;
    let lastReconcileReplacingAuthority: boolean | undefined;
    const unsubscribeStore = this.store.subscribe(() => {
      const snapshot = this.store.getSnapshot();
      const currentViewer = this.store.cacheAuthority;
      const currentReplacingAuthority = this.store.replacingPublishedAuthority;
      if (
        storeReconciledOnce &&
        snapshot.status === lastReconcileStatus &&
        snapshot.gatewayOffline === lastReconcileOffline &&
        snapshot.sourceEpoch === lastReconcileEpoch &&
        snapshot.rosterEpoch === lastReconcileRosterEpoch &&
        snapshot.members === lastReconcileMembers &&
        snapshot.runtimes === lastReconcileRuntimes &&
        snapshot.runtimesAuthoritative === lastReconcileRuntimesAuth &&
        snapshot.runtimesReadStartedAt === lastReconcileRuntimesReadAt &&
        snapshot.hydratedFromCache === lastReconcileHydratedFromCache &&
        currentViewer === lastReconcileViewer &&
        currentReplacingAuthority === lastReconcileReplacingAuthority
      ) {
        // Conversation-revision-only commits (message notices) never change
        // authority, fleet roster, runtimes, or hook permissions.
        return;
      }
      storeReconciledOnce = true;
      lastReconcileStatus = snapshot.status;
      lastReconcileOffline = snapshot.gatewayOffline;
      lastReconcileEpoch = snapshot.sourceEpoch;
      lastReconcileRosterEpoch = snapshot.rosterEpoch;
      lastReconcileMembers = snapshot.members;
      lastReconcileRuntimes = snapshot.runtimes;
      lastReconcileRuntimesAuth = snapshot.runtimesAuthoritative;
      lastReconcileRuntimesReadAt = snapshot.runtimesReadStartedAt;
      lastReconcileHydratedFromCache = snapshot.hydratedFromCache;
      lastReconcileViewer = currentViewer;
      lastReconcileReplacingAuthority = currentReplacingAuthority;
      this.hookRequests.reconcile(snapshot);
      const { status, sourceEpoch, gatewayOffline } = snapshot;
      const lifecycleAuthorityKey =
        !gatewayOffline && canUseAgentLifecycleControls(status) && status?.gatewayUrl
          ? JSON.stringify([
              status.gatewayUrl,
              sourceEpoch ?? 0,
              status.sourceGeneration ?? null,
              status.localOperatorName ?? null,
              status.localOperatorProject ?? null,
            ])
          : null;
      this.agentLifecycle.syncAuthority(lifecycleAuthorityKey);
      if (
        !gatewayOffline &&
        !this.store.replacingPublishedAuthority &&
        status?.connected === true &&
        status.gatewayUrl
      ) {
        this.agentLifecycle.reconcileCanonicalRuntimes(
          status.gatewayUrl,
          snapshot.runtimes,
          {
            source: "fleet",
            authoritativeFleet: snapshot.runtimesAuthoritative === true,
            observedAt: snapshot.runtimesReadStartedAt,
          },
        );
      }
      const nextHistorySource = JSON.stringify([status?.gatewayUrl, status?.recordingMode]);
      const nextSourceGeneration = status?.sourceGeneration?.trim() || "";
      const viewer = this.store.cacheAuthority;
      if (viewer !== undefined) this.retiredColdViewers.clear();
      const previewRetired = viewer !== undefined && this.keptViewer !== null && this.keptViewer !== viewer;
      const epochChanged = publishedEpoch !== undefined && sourceEpoch !== publishedEpoch;
      const outageTransition = wasOffline || gatewayOffline;
      const sourceGenerationChanged =
        status?.connected === true &&
        previousSourceGeneration !== "" &&
        nextSourceGeneration !== previousSourceGeneration;
      // a new source epoch under the SAME positively proven viewer identity on the same
      // Gateway (only the backend's credential generation or authorization bits rotated) keeps
      // rows; request and write fences still retire below. Unknown or different identity clears.
      // The viewer being published: while a new authority is announced, status is still the
      // old one, so the proof comes from the announced viewer key (store.cacheAuthority).
      const nextIdentity = provenViewerKey(viewer);
      const sameProvenViewer = !gatewayOffline && nextIdentity !== null &&
        nextIdentity === this.retainedViewerIdentity;
      const connectedViewer =
        !gatewayOffline && status?.connected === true
          ? (nextIdentity ??
            (typeof viewer === "string" && viewer ? viewer : null) ??
            (status.gatewayUrl?.trim() || null))
          : null;
      const compactViewerSwitched =
        (typeof viewer === "string" &&
          viewer.length > 0 &&
          this.keptViewer !== null &&
          this.keptViewer !== viewer) ||
        (connectedViewer !== null &&
          this.compactReservationViewer !== null &&
          connectedViewer !== this.compactReservationViewer);
      if (connectedViewer !== null) {
        this.compactReservationViewer = connectedViewer;
      }
      if (compactViewerSwitched) {
        this.clearComposerCompactRequests({ preserveUnresolvedReservations: false });
      }
      if (previewRetired || epochChanged) {
        if (
          previewRetired ||
          !(outageTransition && viewer && viewer === previousViewer) ||
          sourceGenerationChanged
        ) {
          this.capturedDmRetryKeys.clear();
        }
        clearPeerLinksCache();
        this.historySourceEpoch = {};
        this.pendingSessionMutations = [];
        this.clearComposerCompactRequests({
          preserveUnresolvedReservations: !compactViewerSwitched,
        });
        this.sessionStream.clearAllCompactions();
        if (outageTransition && !this.sessionLoginPending) {
          this.sessionSourceEpoch = {};
          this.sessionAuthFenceEpoch = {};
        }
        if (!previewRetired && ((outageTransition && viewer && viewer === previousViewer) || sameProvenViewer)) {
          // A transport change, or a source rotation under the same proven viewer,
          // retires requests but keeps this viewer's rows and cursors.
          this.retireSessionReadsKeepRows();
          for (const laneKey of [...this.pendingClosedEvictions.keys()]) {
            this.pendingClosedEvictions.delete(laneKey);
            if (!this.warmTranscriptLanes.has(laneKey)) {
              this.evictClosedTranscriptLane(laneKey);
            }
          }
        } else {
          this.clearKeptSessions();
          this.channelLanes.clear();
        }
      } else if (gatewayOffline && !wasOffline) {
        this.sessionStream.clearAllCompactions();
      } else if (status?.connected === false) {
        this.sessionStream.clearAllCompactions();
        this.flushWarmSessionObservers();
      } else {
        for (const member of snapshot.members) {
          const exactRuntime = findExactRuntimeForMember(
            snapshot.runtimes,
            member,
          );
          const memberNode = remoteNodeOf(member) ?? undefined;
          if (
            !isRuntimeCompactionLive({
              gatewayOffline,
              connected: true,
              memberPresence: member.presence,
              runtime: exactRuntime,
            })
          ) {
            if (member.agentId && member.sessionId) {
              this.sessionStream.clearCompaction(
                this.sessionLaneKey(member.name, {
                  agentId: member.agentId,
                  sessionId: member.sessionId,
                  ...(memberNode ? { node: memberNode } : {}),
                }),
              );
            }
            if (!memberNode) {
              this.sessionStream.clearCompaction(this.sessionLaneKey(member.name));
            }
          }
          if (
            !memberNode &&
            member.sessionId &&
            (!isLivePresence(member.presence) ||
              (exactRuntime !== null &&
                (exactRuntime.active === false ||
                  exactRuntime.stoppedAt != null ||
                  exactRuntime.presence === "offline")))
          ) {
            this.sessionStream.revokeNativeQueueForSession(member.sessionId);
          }
        }
        for (const runtime of snapshot.runtimes ?? []) {
          if (
            !remoteNodeOf(runtime) &&
            runtime.runtimeId &&
            (runtime.active === false ||
              runtime.stoppedAt != null ||
              runtime.presence === "offline")
          ) {
            this.sessionStream.revokeNativeQueueForSession(runtime.runtimeId);
          }
        }
      }
      if (previousViewer !== null && viewer !== previousViewer) {
        this.capturedDmRetryKeys.clear();
      }
      if (sourceGenerationChanged) {
        this.capturedDmRetryKeys.clear();
      }
      if (status || publishedEpoch !== undefined) publishedEpoch = sourceEpoch;
      // The identity later rotations are compared against; offline keeps the last proven one.
      if (!gatewayOffline) this.retainedViewerIdentity = nextIdentity;
      // A published status for the awaited generation ends the concealment. The epoch path above
      // has already kept (same proven viewer) or cleared (otherwise) the lanes; re-read them.
      const pending = this.awaitingGenerationProof;
      if (pending !== null && status?.connected === true) {
        // Only a status that proves its own CURRENT generation ends the hold: the awaited one, a
        // newer one never observed, or another Gateway. The original witness (g1) and every
        // fenced observation (g2, ...) keep waiting, so an ordinary store notification that still
        // carries them cannot lift it. Lanes were hidden at the rotation and the epoch path above
        // decided keep/clear for the published viewer, so no old row returns; the poll re-reads.
        const releases = status.gatewayUrl !== pending.gateway || (
          nextSourceGeneration !== "" &&
          nextSourceGeneration !== pending.witness &&
          !this.fencedGenerations.has(nextSourceGeneration));
        if (releases) {
          this.releaseGenerationHold(nextSourceGeneration);
          if (nextSourceGeneration !== "") {
            // Admit the published generation NOW, not at the first reread (see
            // admitProvedGeneration): the replaced witness (g1) is retired at the moment of proof.
            this.admitProvedGeneration(nextSourceGeneration, [pending.witness]);
          }
          this.scheduleMountedGatewayRehydrate();
        }
      } else if (
        sourceGenerationChanged &&
        nextSourceGeneration !== "" &&
        !this.fencedGenerations.has(nextSourceGeneration) &&
        this.sessionSourceGeneration !== nextSourceGeneration
      ) {
        // status-first rotation (no observe-first hold): this published status is the proof
        // of the new generation, so it is admitted here too, not at the first session read. The
        // lanes are kept for the same proven viewer and cleared for any other (the epoch path may
        // already have done the same), and the generation(s) it replaces are retired now, so a
        // delayed g1 push or read can never land or be marked caller-current under g2, while a
        // fresh g2 push is admitted before the first reread completes.
        if (sameProvenViewer) {
          this.retireSessionReadsKeepRows();
        } else {
          this.clearKeptSessions();
          this.channelLanes.clear();
          this.clearComposerCompactRequests({
            preserveUnresolvedReservations: !compactViewerSwitched,
          });
        }
        clearPeerLinksCache();
        this.historySourceEpoch = {};
        this.sessionSourceEpoch = {};
        this.admitProvedGeneration(nextSourceGeneration, [
          previousSourceGeneration,
          this.sessionSourceGeneration,
        ]);
        if (!sameProvenViewer) {
          this.scheduleMountedGatewayRehydrate();
        }
      } else if (
        status?.connected === true &&
        !gatewayOffline &&
        !snapshot.hydratedFromCache &&
        !this.sessionLoginPending &&
        this.sessionSourceGeneration === null &&
        nextSourceGeneration !== "" &&
        !this.fencedGenerations.has(nextSourceGeneration)
      ) {
        // Admit the initial live connected status sourceGeneration immediately
        // so transcript_updated, cursor_reset, and queue_* pushes arriving before the
        // first readSessionSource() completes are not dropped with no_active_generation.
        this.sessionSourceGeneration = nextSourceGeneration;
        emitChatStreamLog({
          event: "chat.source_generation.admitted",
          level: "info",
          outcome: "ok",
          summary: `admitted initial live sourceGeneration (${nextSourceGeneration})`,
          data: {
            sourceGeneration: nextSourceGeneration,
            reason: "initial_connected_status",
          },
        });
      }
      previousViewer = viewer ?? null;
      if (status?.connected === true) previousSourceGeneration = nextSourceGeneration;
      const recoveredFromOffline = wasOffline && !gatewayOffline;
      wasOffline = Boolean(gatewayOffline);
      if (!gatewayOffline && status?.connected === true) {
        this.localChatCache.syncActiveViewer(this.localCacheViewer());
      }
      this.reconcileOfflineRetry();
      if (recoveredFromOffline) {
        this.scheduleMountedGatewayRehydrate();
        this.channelLanes.syncAll();
        this.notifyRecoveryReconcile();
      }
      if (nextHistorySource !== historySource) {
        if (historySource) {
          clearPeerLinksCache();
          this.capturedDmRetryKeys.clear();
        }
        historySource = nextHistorySource;
        this.historySourceEpoch = {};
      }
      if (
        !gatewayOffline &&
        !this.store.replacingPublishedAuthority &&
        status?.connected === true &&
        status.gatewayUrl &&
        snapshot.members.some(isRemoteMember)
      ) {
        ensurePeerLinksCached(
          this.ctx?.backend,
          status.gatewayUrl,
          peerLinksLookupScopeKey(
            sourceEpoch,
            status.sourceGeneration,
            this.store.cacheAuthority,
          ),
        );
      }
      this.pruneExpiredUnretainedSessions();
      this.pruneSessionModelBindings();
      this.pruneCommandCatalogs();
      const targets = new Set(this.sessionBindings.keys());
      for (const target of targets) this.reconcileSessionModelBinding(target);
      const connected = Boolean(this.store.getSnapshot().status?.connected);
      if (connected && !recoveryConnected) this.submissionRecovery.reconnect();
      recoveryConnected = connected;
    });
    this.eventUnsubscribers.push(unsubscribeStore);
    // Fleet events (status, lifecycle, messages, connection, loops) now arrive
    // on this plugin's lanes (B1, below); the store routes by kind
    // (agent_lifecycle = rail presence).
    const handleFleetEvent = (event: unknown) => {
      const payload = event as {
        kind?: string;
        topic?: string;
        lifecycle?: string;
        sessionId?: string;
        currentWork?: string | null;
        subagents?: unknown;
        thread?: string;
        dm?: string;
        from?: string;
        gatewayUrl?: string;
        state?: string;
        supported?: boolean;
        error?: string;
        data?: { t?: string; presence?: string; subagents?: unknown };
      };
      if (payload?.kind === "loops_changed") {
        notifyLoopsChanged();
        return;
      }
      if (payload?.kind === "mcp_hub_changed" || payload?.kind === "mcp_hub.changed") {
        const raw = payload as Record<string, unknown>;
        const scope = typeof raw.scope === "string" ? raw.scope : "grants";
        const revision = typeof raw.revision === "number" ? raw.revision : undefined;
        const agentId = typeof raw.agentId === "string" && raw.agentId.trim() ? raw.agentId.trim() : undefined;
        const op = typeof raw.op === "string" ? raw.op : undefined;
        invalidateAgentGrantsCache(this, scope === "grants" ? agentId : undefined);
        notifyMcpHubChanged({ scope, revision, agentId, op });
        return;
      }
      if (routeRosterChanged(payload, {
        refreshPermissions: () => {
          invalidateAutoApproveCache(ctx);
          invalidateAgentGrantsCache(this);
          void this.hookRequests.refreshPermissions();
        },
        mcpHubChanged: (details) => {
          invalidateAgentGrantsCache(this);
          notifyMcpHubChanged({
            scope: details.keys.includes("mcp-tools") && !details.keys.includes("mcp-grants") ? "tools" : "grants",
            keys: details.keys,
            resync: details.resync,
          });
        },
        refreshFleet: (details) => {
          if (details?.resync || details?.keys.includes("agent-metadata")) {
            invalidateAutoApproveCache(ctx);
            invalidateAgentGrantsCache(this);
          }
          this.store.refreshFromRosterEvent(details);
        },
        peerLinksChanged: notifyPeerLinksChanged,
      })) {
        return;
      }
      if (payload?.kind === "gateway_push_capability") {
        this.store.applyBusEvent(payload);
        return;
      }
      if (
        payload?.topic === "sys.agent.lifecycle" ||
        payload?.data?.t === "agent.lifecycle"
      ) {
        const activeGateway = this.store.getSnapshot().status?.gatewayUrl?.trim() ?? "";
        const eventGateway =
          typeof payload.gatewayUrl === "string" && payload.gatewayUrl.trim()
            ? payload.gatewayUrl.trim()
            : activeGateway;
        if (
          activeGateway &&
          normalizeGatewayUrl(eventGateway) === normalizeGatewayUrl(activeGateway)
        ) {
          const frame =
            payload.data && typeof payload.data === "object" && payload.data.t === "agent.lifecycle"
              ? payload.data
              : payload;
          this.agentLifecycle.applyPushedLifecycleEvent(activeGateway, frame);
        }
        return;
      }
      this.store.applyBusEvent(payload);
      this.unread.pushMessage(payload);
    };
    const handleSessionMutation = (mutation: NexusSessionStreamMutation) => {
      if (this.store.replacingPublishedAuthority || this.store.getSnapshot().gatewayOffline) return;
      const fenced = this.fenceSessionMutation(mutation);
      if (!fenced) return;
      // A closed transcript may not retain rows, but can still receive a
      // source-fenced push that advances its local unread mark.
      this.unread.pushSession(fenced);
      this.pendingSessionMutations.push(fenced.op === "compaction_state"
        ? { ...fenced, compactionReceiveSequence: ++this.compactionReceiveSequence }
        : fenced);
      if (this.sessionMutationFlush !== null) return;
      this.sessionMutationFlush = globalThis.setTimeout(
        () => this.flushSessionMutations(),
        16,
      );
    };
    const unsubscribeSessionStream = ctx.events.on<NexusSessionStreamMutation>(
      "session-stream",
      handleSessionMutation,
    );
    if (typeof unsubscribeSessionStream === "function") {
      this.eventUnsubscribers.push(unsubscribeSessionStream);
    }
    let resumingMountedChats = false;
    // B1: fleet, messages, link and transcript heads ride this plugin's
    // lanes on the Lens bus. A gap means the bus no longer holds what this view
    // missed: re-read the fleet from Nexus.
    if (ctx.lanes) {
      this.eventUnsubscribers.push(
        subscribeNexusLanes(ctx.lanes, {
          onFleet: handleFleetEvent,
          onTranscript: (mutation) => handleSessionMutation(mutation as NexusSessionStreamMutation),
          onGap: (lane, reason) => {
            if (lane === "lens.nexus/agents") {
              invalidateAutoApproveCache(ctx);
              invalidateAgentGrantsCache(this);
              notifyMcpHubChanged({ scope: "grants", resync: true });
              void this.hookRequests.refreshPermissions();
            }
            routeNexusLaneGap(lane, {
              refreshFleet: () => void this.store.refresh(),
              peerLinksChanged: notifyPeerLinksChanged,
              // A missed transcript head: re-read every observed session (seq unknown).
              resyncTranscripts: () => {
                // The foreground ACK also publishes connected, which resyncs
                // these same sessions. Consume only that synchronous reset.
                if (reason === "reset" && resumingMountedChats) return;
                for (const laneKey of [...this.sessionObserverRefs.keys()]) {
                  this.handleTranscriptUpdatedPush(laneKey, 0);
                }
              },
            });
          },
          onError: (lane, error) => ctx.fail(`Subscribe to ${lane}`, error),
        }),
      );
    }
    let lastMobileStatus: MobileConnectionStatus = getMobileConnectionStatus();
    const unsubscribeMobileReconnect = subscribeMobileConnection(() => {
      const nextStatus = getMobileConnectionStatus();
      const dropped =
        nextStatus === "reconnecting" &&
        lastMobileStatus === "connected";
      const recovered =
        nextStatus === "connected" &&
        (lastMobileStatus === "reconnecting" || lastMobileStatus === "disconnected");
      lastMobileStatus = nextStatus;
      if (dropped && hasMobileBridge()) {
        this.store.holdOfflineForTransport("Reconnecting to Gateway…");
      }
      if (recovered && hasMobileBridge()) {
        resumingMountedChats = true;
        queueMicrotask(() => { resumingMountedChats = false; });
        this.resumeAfterMobileReconnect();
      }
    });
    const unsubscribeBridgeRestart =
      !hasMobileBridge() && typeof window !== "undefined" && typeof window.lensElectron?.onBridgeRestarted === "function"
        ? window.lensElectron.onBridgeRestarted(() => {
            if (this.disposed) return;
            for (const entry of this.sessionObserverRefs.values()) {
              delete entry.transientHistoryRetryAfter;
              delete entry.transientHistoryRetryCount;
              if (entry.transientHistoryRetryTimer !== undefined) {
                clearTimeout(entry.transientHistoryRetryTimer);
                delete entry.transientHistoryRetryTimer;
              }
            }
            this.channelLanes.syncAll();
            this.notifyRecoveryReconcile();
          })
        : () => {};
    this.eventUnsubscribers.push(
      startRegistry(ctx),
      unsubscribeMobileReconnect,
      unsubscribeBridgeRestart,
      subscribePhoneCacheReset(() => {
        this.clearKeptSessions();
        this.channelLanes.clear();
      }),
      this.sessionStream.subscribe(() => this.checkPendingStopDiagnostics()),
      this.sessionStream.subscribe(() => this.sessionOutgoing.observe(this.sessionStream)),
    );
  }

  dispose(): void {
    this.disposed = true;
    this.clearPhoneSessionWrites();
    this.compactReservationViewer = null;
    this.capturedDmRetryKeys.clear();
    this.sessionOutgoing.clear();
    this.orderAuditor.clear();
    this.sessionConversationRowsCache.clear();
    clearDeliveryCache();
    this.clearCompactPrompts();
    this.clearComposerCompactRequests();
    this.composerCompactListeners.clear();
    this.reconcileOfflineRetry();
    this.store.dispose();
    this.hookRequests.dispose();
    this.asks?.dispose();
    this.agentLifecycle.disposeAll();
    this.unread.dispose();
    this.apiErrorAutoContinue.dispose();
    this.sessionStream.dispose();
    this.localChatCache.dispose();
    this.recoveryReconcileListeners.clear();
    if (this.mountedGatewayRehydrateTimer !== null) {
      globalThis.clearTimeout(this.mountedGatewayRehydrateTimer);
      this.mountedGatewayRehydrateTimer = null;
    }
    this.pendingTranscriptPushSeq.clear();
    this.clearTranscriptPushCoalesce();
    this.clearChatSwitchMarks();
    this.staleSourceRetriedLanes.clear();
    this.submissionRecovery.dispose();
    this.historyBehindSince.clear();
    for (const watch of this.submissionRecoveryWatches.values())
      watch.unsubscribe();
    this.submissionRecoveryWatches.clear();
    if (this.sessionMutationFlush !== null) {
      globalThis.clearTimeout(this.sessionMutationFlush);
      this.sessionMutationFlush = null;
    }
    this.pendingSessionMutations = [];
    for (const unsubscribe of this.eventUnsubscribers.splice(0)) unsubscribe();
    this.keptViewer = null;
    this.keptSessionLoads.clear();
    this.pactAuthoritativeLanes.clear();
    this.hydratedSessionLanes.clear();
    this.cachedOnlyLanes.clear();
    this.observedTailRevisions.clear();
    this.laneLiveSourceSeqs.clear();
    this.observedLiveAnchors.clear();
    this.sessionBootstraps.clear();
    this.sessionPactGenerations.clear();
    this.sessionHistoryListeners.clear();
    this.sessionRecordingWarnings.clear();
    this.recordingFallbackLanes.clear();
    this.sessionRecordingListeners.clear();
    this.sessionBindings.clear();
    this.sessionModelBindings.clear();
    this.sessionModelCatalogRequests.clear();
    this.sessionModelCatalogRequestCounter = 0;
    this.sessionModels.clear();
    this.warmModelCatalogFetches.clear();
    for (const warm of this.warmSessionObservers.values()) {
      clearTimeout(warm.timer);
    }
    this.warmSessionObservers.clear();
    this.warmTranscriptLanes.clear();
    this.hydratedSessionLanes.clear();
    this.sessionHydrationListeners.clear();
    this.pendingClosedEvictions.clear();
    this.evictedClosedTranscriptLanes.clear();
    const hadObservedLanes = this.sessionObserverRefs.size > 0;
    for (const ref of this.sessionObserverRefs.values()) {
      if (ref.transientHistoryRetryTimer !== undefined) {
        clearTimeout(ref.transientHistoryRetryTimer);
        delete ref.transientHistoryRetryTimer;
      }
    }
    this.sessionObserverRefs.clear();
    this.observedBaselineActivityRevisions.clear();
    if (hadObservedLanes) {
      this.notifyObservedLanes();
    }
    this.observedLanesListeners.clear();
    this.unretainedSessions.clear();
    this.unretainedSessionListeners.clear();
    this.sessionPageLoads.clear();
    this.sessionDeltaLoads.clear();
    this.blockedSessionBeforeCursors.clear();
    this.pendingStopDiagnostics.clear();
    this.pendingInterruptByLane.clear();
  }

  /** Shared side effects for live and catch-up `delivery_status` mutations. */
  private applyDeliveryStatusSideEffects(
    laneKey: string,
    mutation: NexusSessionStreamMutation,
    preCursor?: { epoch: string | null; seq: number | null; runtimeSessionId: string | null },
  ): void {
    const ev = mutation.delivery;
    if (!ev || typeof ev !== "object") return;
    const snap = this.sessionStream.getSnapshot(laneKey);
    const sid = preCursor?.runtimeSessionId ?? snap.runtimeSessionId ?? mutation.runtimeSessionId ?? null;
    const wrongLane =
      (Boolean(ev.sessionId) && Boolean(sid) && ev.sessionId !== sid) ||
      (Boolean(ev.agentId) && Boolean(mutation.agentId) && ev.agentId !== mutation.agentId);
    if (wrongLane) return;

    if (ev.kind === "runtime_restarted") {
      const incomingEpoch =
        typeof ev.deliveryEpoch === "string" && ev.deliveryEpoch.trim()
          ? ev.deliveryEpoch.trim()
          : null;
      const sameEpoch =
        !incomingEpoch || !preCursor?.epoch || incomingEpoch === preCursor.epoch;
      const alreadyReplayed = Boolean(
        sameEpoch &&
          typeof ev.deliveredSeq === "number" &&
          Number.isSafeInteger(ev.deliveredSeq) &&
          typeof preCursor?.seq === "number" &&
          ev.deliveredSeq <= preCursor.seq,
      );
      if (alreadyReplayed) return;
      const ids = deliveryStatusClientIds(ev);
      this.sessionOutgoing.markRuntimeRestarted(laneKey, {
        previousSessionId: ev.sessionId ?? sid,
        agentId: ev.agentId ?? mutation.agentId ?? null,
        restartedAtMs: typeof ev.ts === "number" && Number.isFinite(ev.ts) ? ev.ts : undefined,
        ...(ids.length > 0 ? { clientMessageIds: ids } : {}),
        reason: ev.reason,
      });
      return;
    }

    if (
      deliveryStatusStage(ev) === "in_context" &&
      mutation.gateway &&
      mutation.agentId &&
      mutation.runtimeSessionId
    ) {
      const ids = deliveryStatusClientIds(ev);
      const op = this.agentLifecycle.getOperation(
        mutation.gateway,
        mutation.agentId,
        mutation.runtimeSessionId,
        mutation.node,
      );
      if (op?.phase !== "failed" || ids.length === 0) return;
      const deliveryMap = snap.deliveryEvents;
      const matchedStored = ids.some((id) => {
        const stored = deliveryMap.get(id);
        return stored && deliveryStatusStage(stored) === "in_context" && stored.ts === ev.ts;
      });
      if (
        ev.ts > op.updatedAt &&
        matchedStored &&
        (!ev.agentId || ev.agentId === op.agentId) &&
        (!ev.sessionId || ev.sessionId === op.sessionId)
      ) {
        this.agentLifecycle.clearFailure(op, "in_context");
      }
    }
  }

  private flushSessionMutations(): void {
    this.sessionMutationFlush = null;
    const mutations = this.pendingSessionMutations.splice(0);
    const routed = mutations
      .map((mutation) => this.fenceSessionMutation(mutation))
      .filter(
        (mutation): mutation is NexusSessionStreamMutation => mutation !== null,
      )
      .map((mutation) => this.bindIncomingSessionMutation(mutation))
      .filter(
        (mutation): mutation is NexusSessionStreamMutation => mutation !== null,
      )
      .filter((mutation) => {
        if (!NexusUi.TRANSCRIPT_ROW_MUTATION_OPS.has(mutation.op)) return true;
        const laneKey = mutation.laneKey?.trim() || mutation.session;
        if (this.isSessionLaneObserved(laneKey)) return true;
        // Never resurrect evicted transcript rows from a still-parked observer
        // while letting live control/queue/activity mutations flow untouched.
        return (
          !this.evictedClosedTranscriptLanes.has(laneKey) &&
          !this.pendingClosedEvictions.has(laneKey)
        );
      });
    const streamMutations = routed.filter(
      (mutation) =>
        mutation.op !== "transcript_updated" &&
        mutation.op !== "cursor_reset" &&
        mutation.op !== "session_model" &&
        mutation.op !== "agent_lifecycle",
    );
    const preDeliveryCursors = new Map<
      string,
      { epoch: string | null; seq: number | null; runtimeSessionId: string | null }
    >();
    for (const mutation of streamMutations) {
      if (mutation.op !== "delivery_status") continue;
      const laneKey = mutation.laneKey?.trim() || mutation.session;
      if (preDeliveryCursors.has(laneKey)) continue;
      const snap = this.sessionStream.getSnapshot(laneKey);
      preDeliveryCursors.set(laneKey, {
        epoch: snap.deliveryEpoch ?? null,
        seq: snap.lastDeliveredSeq ?? null,
        runtimeSessionId: snap.runtimeSessionId ?? null,
      });
    }
    this.sessionStream.applyBatch(streamMutations);
    const touchedWarmTranscriptLanes = new Set<string>();
    for (const mutation of routed) {
      if (!NexusUi.TRANSCRIPT_ROW_MUTATION_OPS.has(mutation.op)) continue;
      const laneKey = mutation.laneKey?.trim() || mutation.session;
      if (
        this.warmTranscriptLanes.has(laneKey) &&
        !this.isSessionLaneObserved(laneKey)
      ) {
        touchedWarmTranscriptLanes.add(laneKey);
      }
    }
    for (const laneKey of touchedWarmTranscriptLanes) {
      this.enforceWarmClosedLaneLimit(laneKey);
    }
    const cacheSessionLanes = new Map<
      string,
      { target: string; authority: NexusSessionLaneAuthority }
    >();
    const transcriptPushLanes = new Map<string, number>();
    const endedTurns = new Map<
      string,
      {
        target: string;
        authority?: NexusSessionLaneAuthority;
        turnFailed: boolean;
        turnError: string | null;
      }
    >();
    const activeGateway = this.store.getSnapshot().status?.gatewayUrl?.trim() ?? "";
    for (const mutation of routed) {
      const laneKey = mutation.laneKey?.trim() || mutation.session;
      if (
        mutation.op === "queue_transition" &&
        mutation.command?.state === "completed" &&
        !transcriptPushLanes.has(laneKey) &&
        !this.hasRenderedOperatorInput(
          laneKey,
          mutation.command.clientMessageId,
        )
      ) {
        transcriptPushLanes.set(laneKey, 0);
      }
      if (mutation.op === "transcript_updated") {
        const seq =
          typeof mutation.latestSeq === "number" &&
          Number.isSafeInteger(mutation.latestSeq) &&
          mutation.latestSeq > 0
            ? mutation.latestSeq
            : 0;
        if (seq > 0) {
          transcriptPushLanes.set(
            laneKey,
            Math.max(transcriptPushLanes.get(laneKey) ?? 0, seq),
          );
        }
      }
      if (mutation.op === "cursor_reset") {
        // Observe cursor was rejected by Gateway and reattached without afterId:
        // pull durable saved history immediately to heal any skipped live events.
        transcriptPushLanes.set(
          laneKey,
          Math.max(transcriptPushLanes.get(laneKey) ?? 0, 0),
        );
      }
      if (mutation.op === "session_model") {
        this.handleSessionModelPush(mutation);
      }
      if (mutation.op === "delivery_status") {
        this.applyDeliveryStatusSideEffects(
          laneKey,
          mutation,
          preDeliveryCursors.get(laneKey),
        );
      }
      if (mutation.op === "agent_lifecycle" && activeGateway) {
        this.agentLifecycle.applyPushedLifecycleEvent(activeGateway, mutation.frame);
      }
      if (NexusUi.TRANSCRIPT_ROW_MUTATION_OPS.has(mutation.op)) {
        if (phoneCacheActive() && !mutation.node && mutation.agentId && mutation.runtimeSessionId &&
            mutation.gateway && !this.phoneSessionWrites.has(laneKey)) {
          const scope = this.phoneSessionScope({ expectedGatewayUrl: mutation.gateway,
            agentId: mutation.agentId, sessionId: mutation.runtimeSessionId });
          // Coalesce token bursts per lane, not per rendered component.
          if (scope) this.phoneSessionWrites.set(laneKey, setTimeout(() => {
            this.phoneSessionWrites.delete(laneKey);
            this.savePhoneSession(laneKey, scope);
          }, 250));
        }
        if (mutation.agentId && mutation.runtimeSessionId && mutation.gateway) {
          const obs = this.sessionObserverRefs.get(laneKey);
          const resolvedTarget = obs?.target || mutation.session;
          if (resolvedTarget) {
            cacheSessionLanes.set(laneKey, {
              target: resolvedTarget,
              authority: {
                gatewayUrl: mutation.gateway,
                agentId: mutation.agentId,
                sessionId: mutation.runtimeSessionId,
                ...(mutation.node ? { node: mutation.node } : {}),
              },
            });
          }
        }
        const rawSourceSeq =
          mutation.sourceSeq ??
          (mutation.op === "upsert" ? mutation.row?.sourceSeq : undefined);
        const seqDrifted = this.observeLiveSourceSeq(laneKey, rawSourceSeq);
        if (
          !transcriptPushLanes.has(laneKey) &&
          (this.sessionStream.followingHistory(laneKey) || seqDrifted)
        ) {
          transcriptPushLanes.set(laneKey, 0);
        }
      }
      if (mutation.op === "turn_active") {
        if (mutation.turnActive === true) {
          this.apiErrorAutoContinue.onTurnStarted(laneKey);
          endedTurns.delete(laneKey);
        } else if (
          mutation.turnActive === false &&
          mutation.turnEndObserved !== false
        ) {
          if (!transcriptPushLanes.has(laneKey)) {
            transcriptPushLanes.set(laneKey, 0);
          }
          const obs = this.sessionObserverRefs.get(laneKey);
          const resolvedTarget = obs?.target || mutation.session;
          if (resolvedTarget) {
            const prevEnded = endedTurns.get(laneKey);
            endedTurns.set(laneKey, {
              target: resolvedTarget,
              authority:
                obs?.authority ??
                (mutation.agentId && mutation.runtimeSessionId
                  ? {
                      agentId: mutation.agentId,
                      sessionId: mutation.runtimeSessionId,
                      ...(mutation.node ? { node: mutation.node } : {}),
                    }
                  : undefined),
              turnFailed: Boolean(prevEnded?.turnFailed || mutation.turnFailed),
              turnError:
                typeof mutation.turnError === "string" && mutation.turnError.trim()
                  ? mutation.turnError
                  : prevEnded?.turnError ?? null,
            });
          }
        }
      }
      if (mutation.op === "input_error" && typeof mutation.error === "string") {
        this.ctx.fail(
          `nexus.send(${mutation.session})`,
          new Error(mutation.error),
        );
      }
    }
    for (const lane of cacheSessionLanes.values()) {
      this.cacheSessionConversation(lane.target, lane.authority);
    }
    for (const [laneKey, latestSeq] of transcriptPushLanes.entries()) {
      this.handleTranscriptUpdatedPush(laneKey, latestSeq);
    }
    for (const [laneKey, ended] of endedTurns.entries()) {
      const snap = this.sessionStream.getSnapshot(laneKey);
      this.apiErrorAutoContinue.onTurnEnded({
        laneKey,
        target: ended.target,
        authority: ended.authority,
        rows: [...snap.rows.values()],
        turnFailed: ended.turnFailed,
        turnError: ended.turnError,
      });
    }
  }

  /** Mounted surfaces receive durable read outcomes, including background
   * invalidations. No error state or transcript is persisted by this signal. */
  subscribeSessionHistory(
    laneKey: string,
    listener: (error: string | null) => void,
  ): () => void {
    const listeners = this.sessionHistoryListeners.get(laneKey) ?? new Set();
    listeners.add(listener);
    this.sessionHistoryListeners.set(laneKey, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.sessionHistoryListeners.delete(laneKey);
    };
  }

  private publishSessionHistory(laneKey: string, error: string | null): void {
    for (const listener of this.sessionHistoryListeners.get(laneKey) ?? []) {
      listener(error);
    }
  }

  sessionRecordingWarning(laneKey: string): string | null {
    return this.sessionRecordingWarnings.get(laneKey)?.warning ?? null;
  }

  /** True while this lane shows history read from its PACT recording on the
   * desktop (Gateway saved history failed). Changes notify subscribeSessionRecording. */
  sessionHistoryFromRecording(laneKey: string): boolean {
    return this.recordingFallbackLanes.has(laneKey);
  }

  private setSessionHistoryFromRecording(laneKey: string, fromRecording: boolean): void {
    if (this.disposed || this.recordingFallbackLanes.has(laneKey) === fromRecording) return;
    if (fromRecording) this.recordingFallbackLanes.add(laneKey);
    else this.recordingFallbackLanes.delete(laneKey);
    emitChatStreamLog({
      event: fromRecording ? "chat.history.recording_fallback" : "chat.history.recording_fallback_cleared",
      level: fromRecording ? "warn" : "info",
      outcome: fromRecording ? "held" : "ok",
      summary: fromRecording
        ? "Gateway saved history failed; showing the session's PACT recording"
        : "Gateway saved history is back; recording fallback cleared",
      data: { laneKey },
    });
    for (const listener of this.sessionRecordingListeners.get(laneKey) ?? []) {
      listener();
    }
  }

  subscribeSessionRecording(laneKey: string, listener: () => void): () => void {
    const listeners = this.sessionRecordingListeners.get(laneKey) ?? new Set();
    listeners.add(listener);
    this.sessionRecordingListeners.set(laneKey, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.sessionRecordingListeners.delete(laneKey);
    };
  }

  hasSessionHydrated(laneKey: string): boolean {
    return (
      this.hydratedSessionLanes.has(laneKey) ||
      this.pactAuthoritativeLanes.has(laneKey)
    );
  }

  subscribeSessionHydration(laneKey: string, listener: () => void): () => void {
    const listeners = this.sessionHydrationListeners.get(laneKey) ?? new Set();
    listeners.add(listener);
    this.sessionHydrationListeners.set(laneKey, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.sessionHydrationListeners.delete(laneKey);
    };
  }

  private notifySessionHydration(laneKey: string): void {
    for (const listener of [...(this.sessionHydrationListeners.get(laneKey) ?? [])]) {
      listener();
    }
  }

  private acceptSessionRecordingWarning(
    laneKey: string,
    page: NexusTranscriptPageWire,
    request: number,
  ): void {
    if (this.disposed) return;
    const warning = page.recording_warning;
    // Older backends omit health. Absence cannot prove recording recovered.
    if (warning !== null && typeof warning !== "string") return;
    const previous = this.sessionRecordingWarnings.get(laneKey);
    if (previous && previous.request > request) return;
    // Before/after requests may overlap. Keep one accepted read stamp per lane,
    // not a response-time race or a growing history of health observations.
    this.sessionRecordingWarnings.set(laneKey, { request, warning });
    if ((previous?.warning ?? null) === warning) return;
    for (const listener of this.sessionRecordingListeners.get(laneKey) ?? []) {
      listener();
    }
  }

  /** The Gateway a lane's requests carry: its captured source, else the connected one. */
  private laneGateway(authority?: NexusSessionLaneAuthority | null): string | undefined {
    const captured = normalizeSessionLaneAuthority(authority ?? undefined)?.gatewayUrl;
    return captured ?? (this.store.getSnapshot().status?.gatewayUrl || undefined);
  }

  /**
   * A lane with a captured Gateway is usable only while the store is
   * connected to exactly that Gateway. Lanes without one are unchanged.
   */
  laneSourceCurrent(authority?: NexusSessionLaneAuthority | null): boolean {
    const captured = normalizeSessionLaneAuthority(authority ?? undefined)?.gatewayUrl;
    if (!captured) return true;
    const status = this.store.getSnapshot().status;
    return status?.connected === true && status.gatewayUrl === captured;
  }

  sessionLaneKey(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): string {
    const exact = normalizeSessionLaneAuthority(authority);
    if (!exact) return target;
    const gateway =
      (exact.gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl)?.trim() ?? "";
    return sessionModelBindingKey({
      gateway,
      agentId: exact.agentId,
      sessionId: exact.sessionId,
      ...(exact.node ? { node: exact.node } : {}),
    });
  }

  resolveConversationIdentity(
    mode: ConversationMode,
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): NexusConversationIdentity | null {
    if (mode !== "session") {
      return deriveNexusConversationIdentity({ mode, target });
    }
    const exact =
      authority === undefined ? null : normalizeSessionLaneAuthority(authority);
    if (authority !== undefined && !exact) return null;
    const gateway =
      (exact?.gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl)?.trim() ?? "";
    if (!gateway) return null;
    const member = exact ? null : this.memberForAgent(target);
    const agentId = exact?.agentId ?? member?.agentId?.trim() ?? "";
    const sessionId = exact?.sessionId ?? member?.sessionId?.trim() ?? "";
    const node = exact ? exact.node : (remoteNodeOf(member) ?? undefined);
    if (!agentId || !sessionId) return null;
    return deriveNexusConversationIdentity({
      mode,
      target,
      gateway,
      agentId,
      sessionId,
      ...(node ? { node } : {}),
    });
  }

  private bindIncomingSessionMutation(
    mutation: NexusSessionStreamMutation,
  ): NexusSessionStreamMutation | null {
    const gateway = mutation.gateway?.trim() ?? "";
    const agentId = mutation.agentId?.trim() ?? "";
    const sessionId = mutation.runtimeSessionId?.trim() ?? "";
    const node = mutation.node?.trim().toLowerCase() || undefined;
    if (!gateway && !agentId) return mutation;
    if (!gateway || !agentId || !sessionId) return null;
    const currentGateway =
      this.store.getSnapshot().status?.gatewayUrl?.trim() ?? "";
    if (gateway !== currentGateway) return null;
    const member = this.memberForAgent(mutation.session, {
      agentId,
      sessionId,
      ...(node ? { node } : {}),
    });
    if (!member) return null;
    return {
      ...mutation,
      laneKey: sessionModelBindingKey({
        gateway,
        agentId,
        sessionId,
        ...(node ? { node } : {}),
      }),
    };
  }

  /** React glue: surfaces re-render when the operator identity changes
   * (wizard completes). needsFirstBoot() reads storage, which is not
   * otherwise reactive. */
  onIdentityChange(listener: () => void): () => void {
    this.identityListeners.add(listener);
    return () => this.identityListeners.delete(listener);
  }

  private notifyIdentity(): void {
    this.channelLanes.clear();
    // Another operator identity is another source authority: the store
    // advances its source epoch (list item answers of the old one retire).
    this.store.noteAuthorityChange();
    for (const listener of this.identityListeners) listener();
  }

  onArchiveChange(listener: () => void): () => void {
    this.archiveListeners.add(listener);
    return () => this.archiveListeners.delete(listener);
  }

  private notifyArchive(): void {
    for (const listener of this.archiveListeners) listener();
  }

  // -- navigation (canonical only) ----------------------------------------
  // -- active lane (feeds the thread inspector's TI-2 thread scoping) -------
  private lane: NexusActiveLane | null = null;
  private laneToken = 0;
  private laneThreadId: string | null = null;
  private laneListeners = new Set<() => void>();
  private deletedThreads = new Set<string>();
  private deletedThreadVersion = 0;
  private deletedThreadListeners = new Set<() => void>();
  private unretainedSessions = new Map<
    string,
    { epoch: object; gateway: string; agentId: string; sessionId: string }
  >();
  private unretainedSessionVersion = 0;
  private unretainedSessionListeners = new Set<() => void>();

  activeLane(): NexusActiveLane | null {
    return this.lane;
  }

  onLaneChange(listener: () => void): () => void {
    this.laneListeners.add(listener);
    return () => this.laneListeners.delete(listener);
  }

  onDeletedThreadChange = (listener: () => void): (() => void) => {
    this.deletedThreadListeners.add(listener);
    return () => this.deletedThreadListeners.delete(listener);
  };

  deletedThreadVersionSnapshot = (): number => this.deletedThreadVersion;

  onUnretainedSessionChange = (listener: () => void): (() => void) => {
    this.unretainedSessionListeners.add(listener);
    return () => this.unretainedSessionListeners.delete(listener);
  };

  unretainedSessionVersionSnapshot = (): number => this.unretainedSessionVersion;

  private resolveUnretainedIdentity(
    target: string,
    authority?: NexusSessionLaneAuthority,
    fallback?: { gateway?: string; agentId?: string; sessionId?: string | null },
  ): { key: string; gateway: string; agentId: string; sessionId: string; node: string | null } | null {
    const exact = authority ? normalizeSessionLaneAuthority(authority) : null;
    if (authority !== undefined && !exact) return null;
    const gateway = (
      exact?.gatewayUrl ??
      fallback?.gateway ??
      this.store.getSnapshot().status?.gatewayUrl ??
      ""
    ).trim();
    const member = exact ? null : this.memberForAgent(target);
    const agentId = (exact?.agentId ?? fallback?.agentId ?? member?.agentId ?? "").trim();
    const sessionId = (
      exact?.sessionId ??
      fallback?.sessionId ??
      member?.sessionId ??
      ""
    ).trim();
    const node = (exact ? exact.node : remoteNodeOf(member))?.trim().toLowerCase() || null;
    if (!gateway || !agentId || !sessionId) return null;
    return {
      key: sessionModelBindingKey({
        gateway,
        agentId,
        sessionId,
        ...(node ? { node } : {}),
      }),
      gateway,
      agentId,
      sessionId,
      node,
    };
  }

  isSessionUnretained(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const identity = this.resolveUnretainedIdentity(target, authority);
    if (!identity) return false;
    const entry = this.unretainedSessions.get(identity.key);
    return Boolean(entry && entry.epoch === this.historySourceEpoch);
  }

  private isSessionObserverUnretained(entry: {
    target: string;
    sessionId: string | null;
    authority?: NexusSessionLaneAuthority;
    gateway?: string;
  }): boolean {
    const identity = this.resolveUnretainedIdentity(entry.target, entry.authority, {
      gateway: entry.gateway,
      sessionId: entry.sessionId,
    });
    if (!identity) return false;
    const retired = this.unretainedSessions.get(identity.key);
    return Boolean(retired && retired.epoch === this.historySourceEpoch);
  }

  /**
   * Perform one bounded read-only existence check when an exact-bound lane's
   * roster row is absent after refresh. Only positive typed 410
   * `session_not_retained` retires that exact session; any other outcome
   * (200, non-410 error, disconnect, or source change) falls through.
   */
  private async probeUnretainedExactSession(
    target: string,
    exact: NexusSessionLaneAuthority,
  ): Promise<boolean> {
    // 40c194f0 provides no node-aware native queue snapshot on GET /api/conversation/prompt;
    // never probe local queue or treat a local miss as definitive remote peer retirement.
    if (exact.node) return false;
    if (this.isSessionUnretained(target, exact)) return true;
    const snap = this.store.getSnapshot();
    if (
      this.disposed ||
      this.sessionLoginPending ||
      snap.gatewayOffline ||
      this.store.replacingPublishedAuthority ||
      snap.status?.connected !== true ||
      !this.laneSourceCurrent(exact)
    ) {
      return false;
    }
    let snapshot: unknown;
    try {
      snapshot = await this.readSessionSource<unknown>("queue_snapshot", {
        name: target,
        agentId: exact.agentId,
        sessionId: exact.sessionId,
        ...(exact.gatewayUrl ? { gateway: exact.gatewayUrl } : {}),
      });
    } catch {
      return false;
    }
    if (
      this.disposed ||
      this.sessionLoginPending ||
      !this.laneSourceCurrent(exact) ||
      !isQueueSnapshotSessionNotRetained(snapshot)
    ) {
      return false;
    }
    this.retireUnretainedSession(target, exact, {
      gateway: exact.gatewayUrl ?? this.laneGateway(exact),
      agentId: exact.agentId,
      sessionId: exact.sessionId,
    });
    return true;
  }

  private pruneExpiredUnretainedSessions(): void {
    let changed = false;
    for (const [key, entry] of this.unretainedSessions) {
      if (entry.epoch !== this.historySourceEpoch) {
        this.unretainedSessions.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.unretainedSessionVersion += 1;
      for (const listener of this.unretainedSessionListeners) listener();
    }
  }

  private retireUnretainedSessionFromQueueRead(
    args: object,
    snapshot: unknown,
    gatewayUrl?: string,
  ): void {
    const argRecord = args as Record<string, unknown>;
    const targetName =
      typeof argRecord.name === "string" && argRecord.name.trim()
        ? argRecord.name.trim()
        : "";
    if (!targetName) return;
    const argAgentId =
      typeof argRecord.agentId === "string" && argRecord.agentId.trim()
        ? argRecord.agentId.trim()
        : undefined;
    const argSessionId =
      queueSnapshotSessionId(snapshot) ??
      (typeof argRecord.sessionId === "string" && argRecord.sessionId.trim()
        ? argRecord.sessionId.trim()
        : undefined);
    const argGateway = gatewayUrl?.trim() || undefined;
    if (argAgentId && argSessionId && argGateway) {
      this.retireUnretainedSession(targetName, {
        agentId: argAgentId,
        sessionId: argSessionId,
        gatewayUrl: argGateway,
      });
    } else {
      this.retireUnretainedSession(targetName, undefined, {
        gateway: argGateway,
        agentId: argAgentId,
        sessionId: argSessionId,
      });
    }
  }

  private retireUnretainedSession(
    target: string,
    authority: NexusSessionLaneAuthority | undefined,
    fallback?: { gateway?: string; agentId?: string; sessionId?: string | null },
  ): void {
    if (this.disposed) return;
    const identity = this.resolveUnretainedIdentity(target, authority, fallback);
    if (!identity) return;
    const existing = this.unretainedSessions.get(identity.key);
    const alreadyRetired =
      existing !== undefined && existing.epoch === this.historySourceEpoch;
    if (!alreadyRetired) {
      if (this.unretainedSessions.size >= 512) {
        const oldest = this.unretainedSessions.keys().next().value;
        if (oldest !== undefined) this.unretainedSessions.delete(oldest);
      }
      this.unretainedSessions.set(identity.key, {
        epoch: this.historySourceEpoch,
        gateway: identity.gateway,
        agentId: identity.agentId,
        sessionId: identity.sessionId,
      });
      this.unretainedSessionVersion += 1;
      for (const listener of this.unretainedSessionListeners) listener();
    }
    const exactAuthority: NexusSessionLaneAuthority = {
      agentId: identity.agentId,
      sessionId: identity.sessionId,
      gatewayUrl: identity.gateway,
      ...(identity.node ? { node: identity.node } : {}),
    };
    const snap = this.store.getSnapshot();
    const snapGateway = snap.status?.gatewayUrl?.trim() || "";
    const nameOwnedByOtherIdentity =
      (snapGateway === identity.gateway &&
        snap.members.some((member) => {
          if (member.name !== target) return false;
          const mAgentId = member.agentId?.trim() || null;
          const mSessionId = member.sessionId?.trim() || null;
          const mNode = remoteNodeOf(member)?.trim().toLowerCase() || null;
          return (
            mNode !== identity.node ||
            (mAgentId !== null && mAgentId !== identity.agentId) ||
            (mSessionId !== null && mSessionId !== identity.sessionId)
          );
        })) ||
      Boolean(
        this.sessionBindings.get(target) &&
          this.sessionBindings.get(target) !== identity.sessionId,
      );
    const laneKeys = new Set<string>([
      this.sessionLaneKey(target, exactAuthority),
      ...(authority ? [this.sessionLaneKey(target, authority)] : []),
    ]);
    if (
      !authority &&
      !identity.node &&
      !nameOwnedByOtherIdentity &&
      this.sessionBindings.get(target) === identity.sessionId
    ) {
      laneKeys.add(target);
    }
    let clearedCompactReservation = false;
    for (const laneKey of laneKeys) {
      this.submissionRecoveryWatches.get(laneKey)?.unsubscribe();
      this.submissionRecoveryWatches.delete(laneKey);
      this.submissionRecovery.stop(laneKey);
      this.stopFollowingSavedHistory(laneKey);
      this.sessionBootstraps.delete(laneKey);
      this.sessionPageLoads.delete(laneKey);
      this.sessionDeltaLoads.delete(laneKey);
      this.publishSessionHistory(laneKey, null);
      if (this.unresolvedCompactReservations.delete(laneKey)) {
        clearedCompactReservation = true;
      }
      if (this.composerCompactRequests.delete(laneKey)) {
        clearedCompactReservation = true;
      }
    }
    if (clearedCompactReservation) {
      this.notifyComposerCompact();
    }
    const matchesIdentity = (entry: {
      target: string;
      sessionId: string | null;
      authority?: NexusSessionLaneAuthority;
      gateway?: string;
    }) => {
      const refGateway = (entry.authority?.gatewayUrl ?? entry.gateway ?? "").trim();
      if (refGateway && refGateway !== identity.gateway) return false;
      const refNode = entry.authority?.node?.trim().toLowerCase() || null;
      if (refNode !== identity.node) return false;
      const refAgentId = entry.authority?.agentId?.trim() || null;
      const refSessionId =
        entry.authority?.sessionId?.trim() || entry.sessionId?.trim() || null;
      if (!refSessionId || refSessionId !== identity.sessionId) return false;
      if (refAgentId && refAgentId !== identity.agentId) return false;
      if (!refAgentId && entry.target !== target) return false;
      return true;
    };
    let deletedObserverRefs = false;
    for (const [refKey, entry] of [...this.sessionObserverRefs.entries()]) {
      if (!matchesIdentity(entry)) continue;
      this.sessionObserverRefs.delete(refKey);
      deletedObserverRefs = true;
      const obsLaneKey = this.sessionLaneKey(entry.target, entry.authority);
      if (!this.isSessionLaneObserved(obsLaneKey)) {
        this.observedBaselineActivityRevisions.delete(obsLaneKey);
      }
      if (!nameOwnedByOtherIdentity || obsLaneKey !== entry.target) {
        this.stopFollowingSavedHistory(obsLaneKey);
        this.submissionRecoveryWatches.get(obsLaneKey)?.unsubscribe();
        this.submissionRecoveryWatches.delete(obsLaneKey);
        this.submissionRecovery.stop(obsLaneKey);
        this.sessionBootstraps.delete(obsLaneKey);
        this.sessionPageLoads.delete(obsLaneKey);
        this.sessionDeltaLoads.delete(obsLaneKey);
        this.publishSessionHistory(obsLaneKey, null);
      }
      void this.ctx.backend
        .invoke("observe_stop", {
          name: entry.target,
          agentId: identity.agentId,
          sessionId: identity.sessionId,
          gateway: identity.gateway,
          ...(identity.node ? { node: identity.node } : {}),
        }, { cleanup: observerCleanupKey({ name: entry.target, ...identity, node: entry.authority?.node }) })
        .catch(() => undefined);
    }
    if (deletedObserverRefs) {
      this.notifyObservedLanes();
    }
    for (const [warmKey, warm] of [...this.warmSessionObservers.entries()]) {
      if (!matchesIdentity(warm)) continue;
      clearTimeout(warm.timer);
      this.warmSessionObservers.delete(warmKey);
      void this.ctx.backend
        .invoke("observe_stop", {
          name: warm.target,
          agentId: identity.agentId,
          sessionId: identity.sessionId,
          gateway: identity.gateway,
          ...(identity.node ? { node: identity.node } : {}),
        }, { cleanup: observerCleanupKey({ name: warm.target, ...identity, node: warm.authority.node }) })
        .catch(() => undefined);
    }
  }

  isThreadIncarnationDeleted(
    gatewayUrl: string | null | undefined,
    threadId: string | null | undefined,
  ): boolean {
    const gw = (gatewayUrl ?? "").trim();
    const id = (threadId ?? "").trim();
    if (!gw || !id) return false;
    return this.deletedThreads.has(`${gw}\0id:${id}`);
  }

  private recordDeletedThread(
    gatewayUrl: string | null | undefined,
    threadId: string | null | undefined,
  ): void {
    const gw = (gatewayUrl ?? "").trim();
    const id = (threadId ?? "").trim();
    if (!gw || !id) return;
    const key = `${gw}\0id:${id}`;
    if (this.deletedThreads.has(key)) return;
    this.deletedThreads.add(key);
    this.deletedThreadVersion += 1;
    for (const listener of this.deletedThreadListeners) listener();
  }

  private setLane(
    mode: ConversationMode,
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    const exact =
      mode === "session" ? normalizeSessionLaneAuthority(authority) : null;
    this.laneToken += 1;
    this.laneThreadId =
      mode === "thread"
        ? (this.store.getSnapshot().threads.find((t) => t.name === target)?.threadId?.trim() ?? null)
        : null;
    this.lane = {
      mode,
      target,
      ...(exact ? { agentId: exact.agentId, sessionId: exact.sessionId } : {}),
      ...(exact?.gatewayUrl ? { gatewayUrl: exact.gatewayUrl } : {}),
      ...(exact?.node ? { node: exact.node } : {}),
    };
    for (const listener of this.laneListeners) listener();
  }

  /** Mount-scoped lane ownership: the conversation surface claims its lane
   * while rendered and releases it on unmount. Without this, `lane` was
   * write-only-forever state — stale values hijacked the ⓘ gesture and
   * scoped the members pane to threads no longer on screen. */
  claimLane(
    mode: ConversationMode,
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    const exact =
      mode === "session" ? normalizeSessionLaneAuthority(authority) : null;
    // A captured lane on another Gateway claims nothing.
    if (exact && !this.laneSourceCurrent(exact)) return;
    const currentThreadId =
      mode === "thread"
        ? (this.store.getSnapshot().threads.find((t) => t.name === target)?.threadId?.trim() ?? null)
        : null;
    const threadIncarnationChanged =
      mode === "thread" &&
      Boolean(currentThreadId) &&
      Boolean(this.laneThreadId) &&
      currentThreadId !== this.laneThreadId;
    if (!sameActiveLane(this.lane, mode, target, exact) || threadIncarnationChanged) {
      this.setLane(mode, target, exact ?? undefined);
    }
    // Session bind is the catalog moment (spec §13.6): once the exact lane is
    // set, warm THAT lane's command catalog so slash routing is
    // catalog-driven by the first send.
    if (mode === "session") this.ensureCommandCatalog(target, authority);
  }

  releaseLane(
    mode: ConversationMode,
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    const exact =
      mode === "session" ? normalizeSessionLaneAuthority(authority) : null;
    if (!sameActiveLane(this.lane, mode, target, exact)) return;
    this.lane = null;
    this.laneThreadId = null;
    for (const listener of this.laneListeners) listener();
  }

  private static parseLiveSourceSeq(
    value: string | number | null | undefined,
  ): { prefix: string; seq: bigint } | null {
    if (value == null) return null;
    const match = /^(?:(.+):)?(\d+)$/.exec(String(value).trim());
    if (!match) return null;
    return { prefix: match[1] ?? "", seq: BigInt(match[2]!) };
  }

  /** Track per-lane live sourceSeq monotonicity; returns true when an
   * out-of-order regression or stream boot-prefix change warrants Nexus
   * history reconciliation. Forward skips are normal because raw
   * stream_events.id values are allocated globally across sessions. */
  private observeLiveSourceSeq(
    laneKey: string,
    value: string | number | null | undefined,
  ): boolean {
    const parsed = NexusUi.parseLiveSourceSeq(value);
    if (!parsed) return false;
    const prev = this.laneLiveSourceSeqs.get(laneKey);
    if (!prev) {
      this.laneLiveSourceSeqs.set(laneKey, parsed);
      return false;
    }
    if (prev.prefix !== parsed.prefix) {
      this.laneLiveSourceSeqs.set(laneKey, parsed);
      return true;
    }
    if (parsed.seq < prev.seq) {
      return true;
    }
    if (parsed.seq > prev.seq) {
      this.laneLiveSourceSeqs.set(laneKey, parsed);
    }
    return false;
  }

  private syncLiveSourceSeqFromRows(
    laneKey: string,
    rows: readonly NexusStreamRow[],
  ): void {
    let best = this.laneLiveSourceSeqs.get(laneKey);
    for (const row of rows) {
      const parsed = NexusUi.parseLiveSourceSeq(row.sourceSeq);
      if (!parsed) continue;
      if (!best || (best.prefix === parsed.prefix && parsed.seq > best.seq)) {
        best = parsed;
      }
    }
    if (best) this.laneLiveSourceSeqs.set(laneKey, best);
  }

  private hasRenderedOperatorInput(
    laneKey: string,
    clientMessageId: string | null | undefined,
  ): boolean {
    const trimmed = clientMessageId?.trim();
    if (!trimmed) return true;
    const state = this.sessionStream.getSnapshot(laneKey);
    for (const row of state.rows.values()) {
      const input = operatorInput(row);
      if (input?.clientMessageId?.trim() === trimmed) return true;
      if (row.role === "operator" && row.messageId?.trim() === trimmed) {
        return true;
      }
    }
    return false;
  }

  private clearTranscriptPushCoalesce(canonicalKey?: string): void {
    if (canonicalKey !== undefined) {
      const state = this.transcriptPushCoalesce.get(canonicalKey);
      if (state?.timer !== null && state?.timer !== undefined) {
        globalThis.clearTimeout(state.timer);
      }
      this.transcriptPushCoalesce.delete(canonicalKey);
      return;
    }
    for (const state of this.transcriptPushCoalesce.values()) {
      if (state.timer !== null) {
        globalThis.clearTimeout(state.timer);
      }
    }
    this.transcriptPushCoalesce.clear();
  }

  /** Push-driven Gateway transcript catch-up (zero polling timer).
   * coalesces sustained streaming bursts (>2 pushes within 1s) into a
   * single trailing history hydrate while keeping idle/first pushes and gap
   * recovery (latestSeq === 0) immediate. */
  private handleTranscriptUpdatedPush(
    laneKey: string,
    latestSeq: number,
    options?: { fromCoalesceTimer?: boolean },
  ): void {
    if (
      this.disposed ||
      this.store.getSnapshot().gatewayOffline ||
      this.store.getSnapshot().status?.recordingMode !== "gateway"
    ) {
      return;
    }
    const gateway = this.store.getSnapshot().status?.gatewayUrl;
    const entry = this.sessionObserverRefs.get(laneKey);
    if (
      !entry ||
      entry.count <= 0 ||
      (entry.authority?.node && !this.isOwnerRemoteNode(entry.authority.node)) ||
      entry.gateway !== gateway ||
      this.isSessionObserverUnretained(entry)
    ) {
      return;
    }
    const canonicalKey = this.sessionLaneKey(entry.target, entry.authority);
    const streamSnap = this.sessionStream.getSnapshot(canonicalKey);
    const shownSeq = streamSnap.pactRevision;
    const behindServer = latestSeq > 0 && (shownSeq === null || latestSeq > shownSeq);
    if (
      this.sessionBootstraps.has(canonicalKey) ||
      this.sessionPageLoads.has(canonicalKey)
    ) {
      this.pendingTranscriptPushSeq.set(
        canonicalKey,
        Math.max(this.pendingTranscriptPushSeq.get(canonicalKey) ?? 0, latestSeq),
      );
      return;
    }
    // Never tailReset / wipe visible older rows when the lane is viewing an
    // earlier window (`hasAfter === true`) on a background transcript_updated push.
    // Queue the latest seq so catchup runs once the user returns to the tail.
    if (streamSnap.hasAfter) {
      const prevQueued = this.pendingTranscriptPushSeq.get(canonicalKey) ?? 0;
      const nextQueued = Math.max(prevQueued, latestSeq);
      this.pendingTranscriptPushSeq.set(canonicalKey, nextQueued);
      if (behindServer && prevQueued === 0) {
        emitChatStreamLog({
          event: "chat.history.push_deferred_detached",
          level: "info",
          outcome: "held",
          agent: entry.target,
          sessionId: entry.authority?.sessionId ?? entry.sessionId ?? undefined,
          summary: `deferred background transcript_updated while viewing earlier history for ${entry.target}`,
          data: {
            laneKey,
            shownSeq,
            serverSeq: latestSeq,
            heldRows: streamSnap.rows.size,
            hasAfter: true,
          },
        });
      }
      return;
    }
    if (entry.historyFailureCurrent?.()) {
      if (behindServer) {
        emitChatStreamLog({
          event: "chat.behind_server",
          level: "warn",
          outcome: "held",
          agent: entry.target,
          sessionId: entry.authority?.sessionId ?? entry.sessionId ?? undefined,
          summary: `chat behind server while lane frozen for ${entry.target}: shown seq=${shownSeq ?? "none"}, server seq=${latestSeq}`,
          data: { laneKey, shownSeq, serverSeq: latestSeq, reason: "lane_frozen" },
        });
      }
      return;
    }
    if (
      entry.transientHistoryRetryAfter !== undefined &&
      Date.now() < entry.transientHistoryRetryAfter
    ) {
      if (behindServer) {
        emitChatStreamLog({
          event: "chat.behind_server",
          level: "warn",
          outcome: "held",
          agent: entry.target,
          sessionId: entry.authority?.sessionId ?? entry.sessionId ?? undefined,
          summary: `chat behind server during transient retry cooldown for ${entry.target}: shown seq=${shownSeq ?? "none"}, server seq=${latestSeq}`,
          data: { laneKey, shownSeq, serverSeq: latestSeq, reason: "transient_cooldown" },
        });
      }
      // keep the push queued and ensure the bounded retry fires once the
      // cooldown ends so cursor_reset / transcript_updated pushes are never lost.
      this.pendingTranscriptPushSeq.set(
        canonicalKey,
        Math.max(this.pendingTranscriptPushSeq.get(canonicalKey) ?? 0, latestSeq),
      );
      this.scheduleTransientHistoryRetry(laneKey, entry);
      return;
    }
    if (entry.transientHistoryRetryTimer !== undefined) {
      clearTimeout(entry.transientHistoryRetryTimer);
      delete entry.transientHistoryRetryTimer;
    }
    const now = Date.now();
    const coalesceState = this.transcriptPushCoalesce.get(canonicalKey);
    if (
      latestSeq > 0 &&
      !options?.fromCoalesceTimer &&
      coalesceState &&
      coalesceState.burstUsed >= NexusUi.TRANSCRIPT_PUSH_BURST_IMMEDIATE &&
      now - coalesceState.lastHydrateAt < NexusUi.TRANSCRIPT_PUSH_COALESCE_MS
    ) {
      this.pendingTranscriptPushSeq.set(
        canonicalKey,
        Math.max(this.pendingTranscriptPushSeq.get(canonicalKey) ?? 0, latestSeq),
      );
      coalesceState.coalescedCount += 1;
      if (coalesceState.timer === null) {
        const delayMs = Math.max(
          16,
          NexusUi.TRANSCRIPT_PUSH_COALESCE_MS - (now - coalesceState.lastHydrateAt),
        );
        coalesceState.timer = globalThis.setTimeout(() => {
          const currentState = this.transcriptPushCoalesce.get(canonicalKey);
          if (!currentState) return;
          currentState.timer = null;
          const count = currentState.coalescedCount;
          currentState.coalescedCount = 0;
          const queuedSeq = this.pendingTranscriptPushSeq.get(canonicalKey) ?? latestSeq;
          emitChatStreamLog({
            event: "chat.transcript_push.coalesced",
            level: "info",
            outcome: "ok",
            agent: entry.target,
            sessionId: entry.authority?.sessionId ?? entry.sessionId ?? undefined,
            summary: `coalesced ${count} transcript_updated pushes for ${entry.target} over ${delayMs}ms`,
            data: { laneKey, coalescedCount: count, latestSeq: queuedSeq, delayMs },
          });
          this.handleTranscriptUpdatedPush(laneKey, queuedSeq, {
            fromCoalesceTimer: true,
          });
        }, delayMs);
      }
      return;
    }
    if (coalesceState?.timer !== null && coalesceState?.timer !== undefined) {
      globalThis.clearTimeout(coalesceState.timer);
      coalesceState.timer = null;
      coalesceState.coalescedCount = 0;
    }
    if (options?.fromCoalesceTimer) {
      this.transcriptPushCoalesce.set(canonicalKey, {
        timer: null,
        coalescedCount: 0,
        lastHydrateAt: now,
        burstUsed: NexusUi.TRANSCRIPT_PUSH_BURST_IMMEDIATE,
      });
    } else if (
      !coalesceState ||
      now - coalesceState.lastHydrateAt >= NexusUi.TRANSCRIPT_PUSH_COALESCE_MS
    ) {
      this.transcriptPushCoalesce.set(canonicalKey, {
        timer: null,
        coalescedCount: 0,
        lastHydrateAt: now,
        burstUsed: 1,
      });
    } else {
      coalesceState.lastHydrateAt = now;
      coalesceState.burstUsed = Math.min(
        NexusUi.TRANSCRIPT_PUSH_BURST_IMMEDIATE,
        coalesceState.burstUsed + 1,
      );
    }
    this.pendingTranscriptPushSeq.delete(canonicalKey);
    const historyReadCurrent = this.captureHistoryRead(entry.target, entry.authority);
    const pending = this.hydrateLatestSessionPage(entry.target, entry.authority);
    void pending.catch((error) => {
      this.pendingTranscriptPushSeq.delete(canonicalKey);
      if (
        !historyReadCurrent() ||
        entry.count <= 0 ||
        this.sessionObserverRefs.get(laneKey) !== entry
      ) {
        return;
      }
      if (isTransientHistoryReadError(error)) {
        // Bounded exponential backoff on transient errors: never wedge future pushes
        // permanently and never hot-loop indefinitely if the backend stays down.
        // Avoid double-counting when hydrateLatestSessionPage already recorded this failure.
        if (
          entry.transientHistoryRetryTimer === undefined &&
          !(
            entry.transientHistoryRetryAfter !== undefined &&
            entry.transientHistoryRetryAfter > Date.now()
          )
        ) {
          this.recordTransientHistoryFailure(laneKey, entry, error, "push");
        }
        return;
      }
      // One visible incident per mounted lane/source for permanent failures.
      // Live observation and other lanes remain independent; explicit verified Retry can resume.
      entry.historyFailureCurrent = historyReadCurrent;
      emitChatStreamLog({
        event: "chat.lane.frozen",
        level: "error",
        outcome: "fail",
        agent: entry.target,
        sessionId: entry.authority?.sessionId ?? entry.sessionId ?? undefined,
        summary: `chat lane frozen (historyFailureCurrent latched) for ${entry.target}`,
        data: { laneKey, error: error instanceof Error ? error.message : String(error) },
      });
      // A later explicit caller may share this read. Its rejection remains
      // intact; that caller owns the visible failure.
      if (!this.callerOwnedHistoryFailures.has(pending)) {
        this.ctx.fail(`nexus.session_transcript(${entry.target})`, error);
      }
    });
  }

  private static readonly TRANSIENT_HISTORY_RETRY_BASE_MS = 2_000;
  private static readonly TRANSIENT_HISTORY_RETRY_MAX_ATTEMPTS = 4;

  private recordTransientHistoryFailure(
    laneKey: string,
    entry: {
      target: string;
      sessionId: string | null;
      authority?: NexusSessionLaneAuthority;
      count: number;
      mountEpoch: number;
      transientHistoryRetryAfter?: number;
      transientHistoryRetryTimer?: ReturnType<typeof setTimeout>;
      transientHistoryRetryCount?: number;
    },
    error: unknown,
    phase: "push" | "bootstrap",
  ): void {
    const attempt = (entry.transientHistoryRetryCount ?? 0) + 1;
    entry.transientHistoryRetryCount = attempt;
    const delayMs =
      NexusUi.TRANSIENT_HISTORY_RETRY_BASE_MS *
      2 ** Math.min(attempt - 1, 3);
    entry.transientHistoryRetryAfter = Date.now() + delayMs;
    const willAutoRetry =
      attempt <= NexusUi.TRANSIENT_HISTORY_RETRY_MAX_ATTEMPTS;
    emitChatStreamLog({
      event: "chat.lane.transient_retry",
      level: "warn",
      outcome: "held",
      agent: entry.target,
      sessionId: entry.authority?.sessionId ?? entry.sessionId ?? undefined,
      summary: willAutoRetry
        ? `chat history ${phase} hit transient error for ${entry.target}; auto-retry ${attempt}/${NexusUi.TRANSIENT_HISTORY_RETRY_MAX_ATTEMPTS} in ${Math.round(delayMs / 1000)}s`
        : `chat history ${phase} exhausted ${NexusUi.TRANSIENT_HISTORY_RETRY_MAX_ATTEMPTS} auto-retries for ${entry.target}; waiting for next push or reveal`,
      data: {
        laneKey,
        phase,
        attempt,
        maxAttempts: NexusUi.TRANSIENT_HISTORY_RETRY_MAX_ATTEMPTS,
        delayMs,
        autoRetry: willAutoRetry,
        error: error instanceof Error ? error.message : String(error),
      },
    });
    if (willAutoRetry) {
      this.scheduleTransientHistoryRetry(laneKey, entry);
    }
  }

  /**
   * schedule a single bounded retry for a mounted lane whose durable
   * history hydration hit a transient failure (e.g. SQLite `database is locked`
   * or `invalid bearer token` during rotation) so back-navigated evicted chats
   * and cursor_reset recoveries re-hydrate older history without manual reload.
   */
  private scheduleTransientHistoryRetry(
    laneKey: string,
    entry: {
      target: string;
      authority?: NexusSessionLaneAuthority;
      count: number;
      mountEpoch: number;
      transientHistoryRetryAfter?: number;
      transientHistoryRetryTimer?: ReturnType<typeof setTimeout>;
      transientHistoryRetryCount?: number;
    },
  ): void {
    if (
      this.disposed ||
      entry.count <= 0 ||
      this.sessionObserverRefs.get(laneKey) !== entry ||
      entry.transientHistoryRetryTimer !== undefined ||
      (entry.transientHistoryRetryCount ?? 0) >
        NexusUi.TRANSIENT_HISTORY_RETRY_MAX_ATTEMPTS
    ) {
      return;
    }
    const delayMs = Math.max(
      50,
      (entry.transientHistoryRetryAfter ?? Date.now() + 2_000) - Date.now(),
    );
    const capturedMountEpoch = entry.mountEpoch;
    const historyReadCurrent = this.captureHistoryRead(entry.target, entry.authority);
    entry.transientHistoryRetryTimer = globalThis.setTimeout(() => {
      delete entry.transientHistoryRetryTimer;
      if (
        this.disposed ||
        entry.count <= 0 ||
        this.sessionObserverRefs.get(laneKey) !== entry ||
        entry.mountEpoch !== capturedMountEpoch ||
        !historyReadCurrent()
      ) {
        return;
      }
      const canonicalKey = this.sessionLaneKey(entry.target, entry.authority);
      const queuedSeq = this.pendingTranscriptPushSeq.get(canonicalKey) ?? 0;
      this.handleTranscriptUpdatedPush(laneKey, queuedSeq);
    }, delayMs);
  }

  /**
   * Event-driven one-shot rehydrate for mounted Gateway lanes after a recovery
   * transition (source-generation proof release, viewer clear, or offline->online
   * recovery). Never starts a repeating polling timer.
   */
  private scheduleMountedGatewayRehydrate(): void {
    if (
      this.disposed ||
      this.mountedGatewayRehydrateTimer !== null ||
      this.sessionLoginPending ||
      this.awaitingGenerationProof !== null ||
      this.store.getSnapshot().gatewayOffline ||
      this.store.getSnapshot().status?.recordingMode !== "gateway"
    ) {
      return;
    }
    const gateway = this.store.getSnapshot().status?.gatewayUrl;
    if (!gateway) return;
    const hasEligible = [...this.sessionObserverRefs.values()].some(
      (entry) =>
        entry.count > 0 &&
        !entry.authority?.node &&
        entry.gateway === gateway &&
        !entry.historyFailureCurrent?.() &&
        !this.isSessionObserverUnretained(entry),
    );
    if (!hasEligible) return;
    this.mountedGatewayRehydrateTimer = globalThis.setTimeout(() => {
      this.mountedGatewayRehydrateTimer = null;
      if (
        this.disposed ||
        this.sessionLoginPending ||
        this.awaitingGenerationProof !== null ||
        this.store.getSnapshot().gatewayOffline ||
        this.store.getSnapshot().status?.recordingMode !== "gateway"
      ) {
        return;
      }
      const activeGateway = this.store.getSnapshot().status?.gatewayUrl;
      if (!activeGateway) return;
      for (const [laneKey, entry] of this.sessionObserverRefs.entries()) {
        if (
          entry.count > 0 &&
          !entry.authority?.node &&
          entry.gateway === activeGateway &&
          !entry.historyFailureCurrent?.() &&
          !this.isSessionObserverUnretained(entry)
        ) {
          this.handleTranscriptUpdatedPush(laneKey, 0);
        }
      }
    }, 0);
  }

  /**
   * Resume mounted open chats automatically after a mobile relay reconnect
   *: clears transient disconnect cooldowns, refreshes fleet/gateway
   * status, and catches up mounted session transcripts and open channels with
   * no manual refresh and no lost or duplicated messages.
   */
  private resumeAfterMobileReconnect(): void {
    if (this.disposed) return;
    for (const entry of this.sessionObserverRefs.values()) {
      delete entry.transientHistoryRetryAfter;
      delete entry.transientHistoryRetryCount;
      if (entry.transientHistoryRetryTimer !== undefined) {
        clearTimeout(entry.transientHistoryRetryTimer);
        delete entry.transientHistoryRetryTimer;
      }
    }
    const resyncMounted = () => {
      if (this.disposed || this.store.getSnapshot().gatewayOffline) return;
      for (const laneKey of [...this.sessionObserverRefs.keys()]) {
        this.handleTranscriptUpdatedPush(laneKey, 0);
      }
      this.channelLanes.syncAll();
      this.notifyRecoveryReconcile();
    };
    if (this.store.getSnapshot().gatewayOffline) {
      void this.store.refresh().then(resyncMounted, () => {});
    } else {
      resyncMounted();
      void this.store.refresh();
    }
  }

  /** Quietly refresh a kept-mounted session lane when it becomes visible again. */
  refreshSessionOnReveal(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    if (
      this.disposed ||
      this.store.getSnapshot().gatewayOffline ||
      this.store.getSnapshot().status?.recordingMode !== "gateway"
    ) {
      return;
    }
    const key = this.sessionLaneKey(target, authority);
    const entry = this.sessionObserverRefs.get(key);
    if (
      !entry ||
      entry.count <= 0 ||
      this.isSessionUnretained(target, authority) ||
      entry.historyFailureCurrent?.()
    ) {
      return;
    }
    delete entry.transientHistoryRetryAfter;
    delete entry.transientHistoryRetryCount;
    if (entry.transientHistoryRetryTimer !== undefined) {
      clearTimeout(entry.transientHistoryRetryTimer);
      delete entry.transientHistoryRetryTimer;
    }
    if (this.sessionBootstraps.has(key) || this.sessionPageLoads.has(key)) {
      this.pendingTranscriptPushSeq.set(
        key,
        Math.max(this.pendingTranscriptPushSeq.get(key) ?? 0, 0),
      );
      return;
    }
    const refreshMark = startLensPerfMark("refresh", {
      source: "nexus.runtime",
      details: { trigger: "reveal" },
    });
    void this.hydrateLatestSessionPage(target, authority)
      .then(() => {
        refreshMark.finish({ ok: true });
      })
      .catch((error: unknown) => {
        refreshMark.finish({ ok: false });
        // Background reveal refresh: hydrateLatestSessionPage already records
        // transient backoff vs permanent failure without flashing an unsolicited toast.
        emitChatStreamLog({
          event: "chat.lane.reveal_refresh_failed",
          level: "warn",
          outcome: "fail",
          agent: target,
          sessionId: authority?.sessionId ?? undefined,
          summary: `reveal refresh failed for ${target}: ${error instanceof Error ? error.message : String(error)}`,
        });
      });
  }

  private flushPendingTranscriptPush(canonicalKey: string): void {
    const queuedSeq = this.pendingTranscriptPushSeq.get(canonicalKey);
    if (queuedSeq === undefined) return;
    if (this.sessionStream.getSnapshot(canonicalKey).hasAfter) return;
    this.pendingTranscriptPushSeq.delete(canonicalKey);
    const matchingEntry = this.sessionObserverRefs.get(canonicalKey)
      ? canonicalKey
      : [...this.sessionObserverRefs.entries()].find(
          ([, entry]) => this.sessionLaneKey(entry.target, entry.authority) === canonicalKey,
        )?.[0];
    if (!matchingEntry) return;
    this.handleTranscriptUpdatedPush(matchingEntry, queuedSeq);
  }

  /** Apply a pushed Gateway `session.model` frame directly into SessionModelStore. */
  private handleSessionModelPush(mutation: NexusSessionStreamMutation): void {
    if (this.disposed || this.store.getSnapshot().gatewayOffline) return;
    const rawCatalog = mutation.catalog;
    if (!rawCatalog || typeof rawCatalog !== "object" || Array.isArray(rawCatalog)) {
      return;
    }
    const activeGateway = this.store.getSnapshot().status?.gatewayUrl?.trim() ?? "";
    const agentId = mutation.agentId?.trim() ?? "";
    const sessionId = mutation.runtimeSessionId?.trim() ?? "";
    if (!activeGateway || !agentId || !sessionId) return;
    const binding = this.reconcileSessionModelBinding(mutation.session, undefined, {
      agentId,
      sessionId,
      gatewayUrl: activeGateway,
    });
    if (!binding || binding.agentId !== agentId || binding.sessionId !== sessionId) {
      return;
    }
    const sourceEpoch = this.provenSourceEpoch();
    if (!this.sessionResultCurrent(sourceEpoch)) return;
    const catalogObj = rawCatalog as Record<string, unknown>;
    const currentCatalog = this.sessionModels.getSnapshot(binding).acpCatalog;
    const rawBinding =
      catalogObj.binding &&
      typeof catalogObj.binding === "object" &&
      !Array.isArray(catalogObj.binding)
        ? (catalogObj.binding as Record<string, unknown>)
        : null;
    const incomingRuntimeId =
      (typeof rawBinding?.runtimeId === "string" && rawBinding.runtimeId.trim()) ||
      (typeof catalogObj.runtimeId === "string" && catalogObj.runtimeId.trim()) ||
      null;
    const incomingRevision =
      typeof catalogObj.revision === "number" &&
      Number.isSafeInteger(catalogObj.revision)
        ? catalogObj.revision
        : null;
    if (
      currentCatalog &&
      incomingRuntimeId &&
      incomingRuntimeId === currentCatalog.runtimeId &&
      incomingRevision !== null &&
      incomingRevision < currentCatalog.revision
    ) {
      return;
    }
    if (this.publishSessionCatalog(binding, sourceEpoch, rawCatalog)) {
      // A pushed catalog is the event-driven refresh: it clears any remembered
      // "no catalog" answer, and an in-flight read still settles on its own.
      // A push with no usable catalog lets the next automatic read ask once.
      const key = sessionModelBindingKey(binding);
      if (!this.warmModelCatalogFetches.get(key)?.inFlight) {
        const settled = this.sessionModels.getSnapshot(binding);
        if (sessionModelCatalogUsable(settled, rawCatalog)) {
          this.warmModelCatalogFetches.set(key, { epoch: sourceEpoch, settledAt: Date.now() });
        } else {
          this.warmModelCatalogFetches.delete(key);
        }
      }
    }
  }

  /** The incarnation of this session's own runtime row: its runtime id,
   * native incarnation id and start time. Presence, busy/idle, heartbeats,
   * capabilities, revisions and other runtimes of the agent are left out, so
   * ordinary roster churn never reads like a restart. */
  private sessionRuntimeIncarnation(binding: SessionModelBinding): SessionRuntimeIncarnation | null {
    const node = binding.node?.trim().toLowerCase() || "";
    const rows = this.store.getSnapshot().runtimes.filter(
      (row) => row.agentId === binding.agentId && (remoteNodeOf(row)?.trim().toLowerCase() || "") === node,
    );
    const live = rows.filter((row) => row.active !== false);
    const row = rows.find((candidate) => candidate.runtimeId === binding.sessionId)
      ?? (live.length === 1 ? live[0] : undefined);
    if (!row?.runtimeId) return null;
    return {
      runtimeId: row.runtimeId,
      incarnationId: row.incarnation?.id?.trim() || null,
      startedAt: typeof row.startedAt === "number" && row.startedAt > 0 ? row.startedAt : null,
    };
  }

  subscribeObservedLanes = (listener: () => void): (() => void) => {
    this.observedLanesListeners.add(listener);
    return () => {
      this.observedLanesListeners.delete(listener);
    };
  };

  getObservedLanesRevision = (): number => this.observedLanesRev;

  private notifyObservedLanes(): void {
    this.observedLanesRev += 1;
    for (const listener of [...this.observedLanesListeners]) {
      listener();
    }
  }

  isSessionLaneObserved(laneKey: string): boolean {
    const direct = this.sessionObserverRefs.get(laneKey);
    if (direct && direct.count > 0) return true;
    return [...this.sessionObserverRefs.values()].some(
      (ref) =>
        ref.count > 0 &&
        this.sessionLaneKey(ref.target, ref.authority) === laneKey,
    );
  }

  /** Activity revision baseline captured when this lane transitioned from
   * unobserved -> observed (0 -> 1). Returns null when not actively observed. */
  sessionLaneObservationBaseline(laneKey: string): number | null {
    if (!this.isSessionLaneObserved(laneKey)) return null;
    return this.observedBaselineActivityRevisions.get(laneKey) ?? 0;
  }

  private currentObserverMountEpoch(laneKey: string): number | null {
    const direct = this.sessionObserverRefs.get(laneKey);
    if (direct && direct.count > 0) return direct.mountEpoch;
    for (const ref of this.sessionObserverRefs.values()) {
      if (
        ref.count > 0 &&
        this.sessionLaneKey(ref.target, ref.authority) === laneKey
      ) {
        return ref.mountEpoch;
      }
    }
    return null;
  }

  private markClosedLaneTranscriptEvicted(laneKey: string): void {
    this.evictedClosedTranscriptLanes.delete(laneKey);
    this.evictedClosedTranscriptLanes.add(laneKey);
    while (
      this.evictedClosedTranscriptLanes.size >
      NexusUi.EVICTED_CLOSED_LANE_TRACK_MAX
    ) {
      const oldest = this.evictedClosedTranscriptLanes.values().next().value;
      if (oldest === undefined) break;
      this.evictedClosedTranscriptLanes.delete(oldest);
    }
  }

  private enforceWarmClosedLaneLimit(laneKey: string): void {
    if (
      this.disposed ||
      !this.warmTranscriptLanes.has(laneKey) ||
      this.isSessionLaneObserved(laneKey)
    ) {
      return;
    }
    const trimStatus = this.sessionStream.trimClosedLaneToWarmWindow(
      laneKey,
      NexusUi.WARM_CLOSED_ROW_LIMIT,
    );
    if (trimStatus === "oversized") {
      this.warmTranscriptLanes.delete(laneKey);
      this.evictClosedTranscriptLane(laneKey);
    }
  }

  private evictClosedTranscriptLane(laneKey: string): void {
    if (this.isSessionLaneObserved(laneKey)) {
      this.pendingClosedEvictions.delete(laneKey);
      this.evictedClosedTranscriptLanes.delete(laneKey);
      return;
    }
    this.markClosedLaneTranscriptEvicted(laneKey);
    const hasInFlightRead =
      this.sessionBootstraps.has(laneKey) ||
      this.sessionPageLoads.has(laneKey) ||
      this.sessionDeltaLoads.has(laneKey);
    if (hasInFlightRead) {
      this.pendingClosedEvictions.set(laneKey, this.sessionSourceEpoch);
      return;
    }
    this.pendingClosedEvictions.delete(laneKey);
    const prevStreamSnap = this.sessionStream.getSnapshot(laneKey);
    const prevCachedRows = this.sessionConversationRowsCache.get(laneKey);
    const laneEvictKeys = [
      laneKey,
      prevStreamSnap.runtimeSessionId,
      prevCachedRows?.sessionId,
      prevCachedRows?.target,
    ];
    this.sessionStream.evictTranscriptCache(laneKey);
    this.sessionConversationRowsCache.delete(laneKey);
    for (const candidate of laneEvictKeys) {
      if (candidate) this.orderAuditor.clear(candidate);
    }
    evictDeliveryCacheForLane(laneEvictKeys);
    this.keptSessionLoads.delete(laneKey);
    this.pactAuthoritativeLanes.delete(laneKey);
    this.hydratedSessionLanes.delete(laneKey);
    this.cachedOnlyLanes.delete(laneKey);
    this.observedTailRevisions.delete(laneKey);
    this.laneLiveSourceSeqs.delete(laneKey);
    this.observedLiveAnchors.delete(laneKey);
    this.blockedSessionBeforeCursors.delete(laneKey);
    this.sessionRecordingWarnings.delete(laneKey);
    this.recordingFallbackLanes.delete(laneKey);
  }

  private retryPendingClosedEviction(laneKey: string): void {
    if (this.disposed) {
      this.pendingClosedEvictions.delete(laneKey);
      return;
    }
    const scheduledEpoch = this.pendingClosedEvictions.get(laneKey);
    if (scheduledEpoch) {
      if (
        scheduledEpoch !== this.sessionSourceEpoch ||
        this.warmTranscriptLanes.has(laneKey)
      ) {
        this.pendingClosedEvictions.delete(laneKey);
        return;
      }
      this.evictClosedTranscriptLane(laneKey);
      return;
    }
    this.enforceWarmClosedLaneLimit(laneKey);
  }

  private stopReleasedSessionObserver(entry: {
    target: string;
    sessionId: string | null;
    authority?: NexusSessionLaneAuthority;
    gateway?: string;
    mountEpoch?: number;
  }): void {
    const laneKey = this.sessionLaneKey(entry.target, entry.authority);
    this.sessionStream.clearCompaction(laneKey);
    // A released lane keeps no follow state: reopened, its grace period starts over.
    this.stopFollowingSavedHistory(laneKey);
    this.discardSessionModelBinding(
      entry.target,
      entry.sessionId,
      entry.authority,
      entry.gateway,
      true,
    );
    // If this closed lane is no longer in the bounded 5-chat warm LRU (e.g.
    // LRU evicted, gateway moved, or disconnected), drop its transcript cache
    // so closed chats cannot accumulate unboundedly in V8 heap.
    // Before final retention on TTL expiry, re-verify the warm row budget in
    // case live pushes grew the parked lane past its limit.
    if (!this.warmTranscriptLanes.has(laneKey)) {
      if (entry.authority) {
        this.cacheSessionConversation(entry.target, entry.authority);
      }
      this.evictClosedTranscriptLane(laneKey);
    } else {
      const trimStatus = this.sessionStream.trimClosedLaneToWarmWindow(
        laneKey,
        NexusUi.WARM_CLOSED_ROW_LIMIT,
      );
      if (trimStatus === "oversized") {
        if (entry.authority) {
          this.cacheSessionConversation(entry.target, entry.authority);
        }
        this.warmTranscriptLanes.delete(laneKey);
        this.evictClosedTranscriptLane(laneKey);
      } else {
        this.sessionStream.markLiveRowsParked(laneKey);
      }
    }
    void this.ctx.backend
      .invoke("observe_stop", {
        name: entry.target,
        ...(entry.authority ? { agentId: entry.authority.agentId } : {}),
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        ...(entry.authority?.node ? { node: entry.authority.node } : {}),
        ...(entry.gateway ? { gateway: entry.gateway } : {}),
        ...(this.sessionSourceGeneration
          ? { sourceGeneration: this.sessionSourceGeneration }
          : {}),
        ...(typeof entry.mountEpoch === "number"
          ? { observerEpoch: entry.mountEpoch }
          : {}),
      }, {
        cleanup: observerCleanupKey({
          name: entry.target,
          agentId: entry.authority?.agentId,
          sessionId: entry.sessionId,
          gateway: entry.gateway,
          node: entry.authority?.node,
        }),
      })
      .catch((error) =>
        this.ctx.fail(`nexus.observe_stop(${entry.target})`, error),
      );
  }

  private parkReleasedSessionObserver(entry: {
    target: string;
    sessionId: string | null;
    authority: NexusSessionLaneAuthority;
    gateway?: string;
    mountEpoch: number;
  }): void {
    const laneKey = this.sessionLaneKey(entry.target, entry.authority);
    this.sessionStream.markLiveRowsParked(laneKey);
    void this.ctx.backend
      .invoke("observe_park", {
        name: entry.target,
        agentId: entry.authority.agentId,
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        ...(entry.authority.node ? { node: entry.authority.node } : {}),
        ...(entry.gateway ? { gateway: entry.gateway } : {}),
        ...(this.sessionSourceGeneration
          ? { sourceGeneration: this.sessionSourceGeneration }
          : {}),
        observerEpoch: entry.mountEpoch,
      }, {
        cleanup: observerCleanupKey({
          name: entry.target,
          agentId: entry.authority.agentId,
          sessionId: entry.sessionId,
          gateway: entry.gateway,
          node: entry.authority.node,
        }),
      })
      .catch(() => undefined);
  }

  private flushWarmSessionObservers(
    predicate?: (entry: {
      target: string;
      sessionId: string | null;
      authority: NexusSessionLaneAuthority;
      gateway?: string;
    }) => boolean,
  ): void {
    for (const [key, warm] of [...this.warmSessionObservers.entries()]) {
      if (predicate && !predicate(warm)) continue;
      clearTimeout(warm.timer);
      this.warmSessionObservers.delete(key);
      const laneKey = this.sessionLaneKey(warm.target, warm.authority);
      this.warmTranscriptLanes.delete(laneKey);
      if (!this.disposed) {
        this.stopReleasedSessionObserver(warm);
      }
    }
    for (const [laneKey, warm] of [...this.warmTranscriptLanes.entries()]) {
      if (predicate && !predicate(warm)) continue;
      this.warmTranscriptLanes.delete(laneKey);
      if (!this.disposed) this.evictClosedTranscriptLane(laneKey);
    }
  }

  retainSessionObserver(
    target: string,
    sessionId: string | null,
    authority?: NexusSessionLaneAuthority,
  ): () => void {
    const exact = normalizeSessionLaneAuthority(authority);
    // A malformed explicit authority observes nothing (never by name).
    if (authority !== undefined && !exact) return () => undefined;
    // A captured lane observes only its own source, and only while connected to it.
    if (exact && !this.laneSourceCurrent(exact)) return () => undefined;
    if (
      this.isSessionUnretained(
        target,
        exact ?? undefined,
      )
    ) {
      return () => undefined;
    }
    const gateway =
      (exact?.gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl)?.trim() || undefined;
    const key = exact
      ? this.sessionLaneKey(target, exact)
      : sessionObserverKey(target, sessionId);
    const openedLaneKey = this.sessionLaneKey(target, exact ?? undefined);
    this.warmTranscriptLanes.delete(openedLaneKey);
    this.pendingClosedEvictions.delete(openedLaneKey);
    this.evictedClosedTranscriptLanes.delete(openedLaneKey);
    const parked = this.warmSessionObservers.get(key);
    if (parked) {
      clearTimeout(parked.timer);
      this.warmSessionObservers.delete(key);
    }
    const wasLaneObserved = this.isSessionLaneObserved(openedLaneKey);
    const current = this.sessionObserverRefs.get(key);
    if (current) {
      const wasObserved = current.count > 0;
      current.count += 1;
      if (!wasObserved) {
        current.mountEpoch = ++this.nextObserverMountEpoch;
      }
      if (!wasLaneObserved) {
        this.observedBaselineActivityRevisions.set(
          openedLaneKey,
          this.sessionStream.getSnapshot(openedLaneKey).activityRevision,
        );
      }
      if (!wasObserved) this.notifyObservedLanes();
    } else {
      this.sessionObserverRefs.set(key, {
        target,
        sessionId,
        ...(exact ? { authority: exact } : {}),
        ...(gateway ? { gateway } : {}),
        count: 1,
        mountEpoch: ++this.nextObserverMountEpoch,
      });
      if (!wasLaneObserved) {
        this.observedBaselineActivityRevisions.set(
          openedLaneKey,
          this.sessionStream.getSnapshot(openedLaneKey).activityRevision,
        );
      }
      this.notifyObservedLanes();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const retained = this.sessionObserverRefs.get(key);
      if (!retained) return;
      const wasObserved = retained.count > 0;
      retained.count = Math.max(0, retained.count - 1);
      const releasedLaneKey = this.sessionLaneKey(
        retained.target,
        retained.authority,
      );
      const releaseGateway = this.store.getSnapshot().status?.gatewayUrl?.trim();
      const gatewayMoved =
        retained.count === 0 &&
        Boolean(retained.gateway) &&
        Boolean(releaseGateway) &&
        retained.gateway !== releaseGateway;
      if (gatewayMoved) {
        if (retained.transientHistoryRetryTimer !== undefined) {
          clearTimeout(retained.transientHistoryRetryTimer);
          delete retained.transientHistoryRetryTimer;
        }
        this.sessionObserverRefs.delete(key);
        this.pendingTranscriptPushSeq.delete(releasedLaneKey);
        this.clearTranscriptPushCoalesce(releasedLaneKey);
        if (!this.isSessionLaneObserved(releasedLaneKey)) {
          this.observedBaselineActivityRevisions.delete(releasedLaneKey);
        }
        this.notifyObservedLanes();
        this.warmTranscriptLanes.delete(releasedLaneKey);
        this.stopReleasedSessionObserver(retained);
        return;
      }
      if (wasObserved && retained.count === 0) {
        if (!this.isSessionLaneObserved(releasedLaneKey)) {
          this.observedBaselineActivityRevisions.delete(releasedLaneKey);
        }
        this.notifyObservedLanes();
      }
      queueMicrotask(() => {
        const pending = this.sessionObserverRefs.get(key);
        if (!pending || pending.count > 0) return;
        if (pending.transientHistoryRetryTimer !== undefined) {
          clearTimeout(pending.transientHistoryRetryTimer);
          delete pending.transientHistoryRetryTimer;
        }
        this.sessionObserverRefs.delete(key);
        const microtaskLaneKey = this.sessionLaneKey(
          pending.target,
          pending.authority,
        );
        this.pendingTranscriptPushSeq.delete(microtaskLaneKey);
        this.clearTranscriptPushCoalesce(microtaskLaneKey);
        if (!this.isSessionLaneObserved(microtaskLaneKey)) {
          this.observedBaselineActivityRevisions.delete(microtaskLaneKey);
        }
        this.notifyObservedLanes();
        if (this.store.getSnapshot().gatewayOffline) {
          if (pending.authority) {
            this.cacheSessionConversation(pending.target, pending.authority);
          }
          this.sessionStream.markLiveRowsParked(microtaskLaneKey);
          return;
        }
        const currentGateway = this.store.getSnapshot().status?.gatewayUrl?.trim();
        const canKeepWarm =
          !this.disposed &&
          Boolean(pending.authority) &&
          this.store.getSnapshot().status?.connected === true &&
          this.laneSourceCurrent(pending.authority) &&
          (!pending.gateway || !currentGateway || pending.gateway === currentGateway);
        if (canKeepWarm && pending.authority) {
          const laneKey = this.sessionLaneKey(pending.target, pending.authority);
          this.stopFollowingSavedHistory(laneKey);
          // Bound closed warm cache to the newest authentic page (~100 rows)
          // across the 5 most recently closed chats (LRU). If the closed lane
          // exceeds the budget with no authentic Gateway cut fitting <= 100
          // rows, cache the tail into localChatCache before evicting so a
          // remount or reopen paints immediately with no blank frame.
          const trimStatus = this.sessionStream.trimClosedLaneToWarmWindow(
            laneKey,
            NexusUi.WARM_CLOSED_ROW_LIMIT,
          );
          if (trimStatus === "oversized") {
            this.cacheSessionConversation(pending.target, pending.authority);
            this.warmTranscriptLanes.delete(laneKey);
            this.stopReleasedSessionObserver(pending);
            return;
          }
          this.warmTranscriptLanes.delete(laneKey);
          this.warmTranscriptLanes.set(laneKey, {
            target: pending.target,
            sessionId: pending.sessionId,
            authority: pending.authority,
            ...(pending.gateway ? { gateway: pending.gateway } : {}),
          });
          while (this.warmTranscriptLanes.size > NexusUi.WARM_CLOSED_CHAT_MAX) {
            const oldestLane = this.warmTranscriptLanes.keys().next().value;
            if (oldestLane === undefined) break;
            const evictedEntry = this.warmTranscriptLanes.get(oldestLane);
            if (evictedEntry) {
              this.cacheSessionConversation(evictedEntry.target, evictedEntry.authority);
            }
            this.warmTranscriptLanes.delete(oldestLane);
            this.evictClosedTranscriptLane(oldestLane);
          }
          const existingWarm = this.warmSessionObservers.get(key);
          if (existingWarm) {
            clearTimeout(existingWarm.timer);
            this.warmSessionObservers.delete(key);
          }
          const timer = setTimeout(() => {
            const expired = this.warmSessionObservers.get(key);
            if (!expired) return;
            this.warmSessionObservers.delete(key);
            if (!this.disposed && !this.sessionObserverRefs.has(key)) {
              this.stopReleasedSessionObserver(expired);
            }
          }, NexusUi.WARM_OBSERVER_TTL_MS);
          this.warmSessionObservers.set(key, {
            target: pending.target,
            sessionId: pending.sessionId,
            authority: pending.authority,
            ...(pending.gateway ? { gateway: pending.gateway } : {}),
            mountEpoch: pending.mountEpoch,
            timer,
          });
          this.parkReleasedSessionObserver({
            target: pending.target,
            sessionId: pending.sessionId,
            authority: pending.authority,
            ...(pending.gateway ? { gateway: pending.gateway } : {}),
            mountEpoch: pending.mountEpoch,
          });
          while (this.warmSessionObservers.size > NexusUi.WARM_OBSERVER_MAX) {
            const oldestKey = this.warmSessionObservers.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = this.warmSessionObservers.get(oldestKey);
            this.warmSessionObservers.delete(oldestKey);
            if (oldest) {
              clearTimeout(oldest.timer);
              if (!this.disposed && !this.sessionObserverRefs.has(oldestKey)) {
                this.stopReleasedSessionObserver(oldest);
              }
            }
          }
          return;
        }
        this.warmTranscriptLanes.delete(
          this.sessionLaneKey(pending.target, pending.authority),
        );
        this.stopReleasedSessionObserver(pending);
      });
    };
  }

  private buildConversationOpenSpec(
    mode: ConversationMode,
    target: string,
    options?: {
      authority?: NexusSessionLaneAuthority;
      me?: string;
      view?: "brief";
    },
  ): {
    params: Record<string, string>;
    chatBinding: ChatPaneBinding;
    sessionAuthority: NexusSessionLaneAuthority | null;
  } {
    const snapshot = this.store.getSnapshot();
    const trimmedTarget = target.trim();
    const statusGatewayUrl = (snapshot.status?.gatewayUrl ?? "").trim();
    const me = typeof options?.me === "string" && options.me.trim() ? options.me.trim() : undefined;
    const view = options?.view;

    if (mode === "session") {
      const explicit = normalizeSessionLaneAuthority(options?.authority);
      const member =
        options?.authority === undefined ? this.memberForAgent(trimmedTarget) : null;
      const sessionAuthority =
        explicit ??
        (options?.authority === undefined && member?.agentId && member.sessionId
          ? normalizeSessionLaneAuthority({
              agentId: member.agentId,
              sessionId: member.sessionId,
              ...(member.node ? { node: member.node } : {}),
            })
          : null);
      const remoteNode =
        options?.authority !== undefined
          ? sessionAuthority?.node
          : (sessionAuthority?.node ?? remoteNodeOf(member) ?? undefined);
      const gatewayUrl = (sessionAuthority?.gatewayUrl ?? statusGatewayUrl).trim();
      const exactAgentIdentity: ExactAgentIdentity | null =
        !me && sessionAuthority && gatewayUrl
          ? {
              gatewayUrl,
              agentId: sessionAuthority.agentId,
              sessionId: sessionAuthority.sessionId,
              ...(remoteNode ? { node: remoteNode } : {}),
            }
          : null;
      const params: Record<string, string> = {
        mode,
        target: trimmedTarget,
        ...(sessionAuthority
          ? {
              agentId: sessionAuthority.agentId,
              sessionId: sessionAuthority.sessionId,
            }
          : {}),
        ...(remoteNode ? { node: remoteNode } : {}),
        ...(gatewayUrl ? { gatewayUrl } : {}),
        ...(me ? { me } : {}),
        ...(view ? { view } : {}),
      };
      const chatBinding: ChatPaneBinding = exactAgentIdentity
        ? {
            ...exactAgentSideChatBinding(exactAgentIdentity, trimmedTarget),
            metadata: {
              mode,
              source: "nexus",
            },
          }
        : {
            resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
            target: {
              mode,
              target: trimmedTarget,
              ...(sessionAuthority
                ? {
                    agentId: sessionAuthority.agentId,
                    sessionId: sessionAuthority.sessionId,
                  }
                : {}),
              ...(remoteNode ? { node: remoteNode } : {}),
              ...(gatewayUrl ? { gatewayUrl } : {}),
              ...(me ? { me } : {}),
            },
            bindingRef: {
              subject: {
                kind: nexusBindingKind(mode),
                id: trimmedTarget,
                label: nexusBindingLabel(mode, trimmedTarget),
              },
              title: conversationTitle(mode, trimmedTarget),
            },
            metadata: {
              mode,
              ...(me ? { me } : {}),
              source: "nexus",
            },
          };
      return { params, chatBinding, sessionAuthority };
    }

    if (mode === "thread") {
      const gatewayUrl = statusGatewayUrl;
      const threadRow = snapshot.threads.find((entry) => entry.name === trimmedTarget);
      const threadId = threadRow?.threadId?.trim() || undefined;
      const params: Record<string, string> = {
        mode,
        target: trimmedTarget,
        ...(gatewayUrl ? { gatewayUrl } : {}),
        ...(gatewayUrl && threadId ? { threadId } : {}),
        ...(view ? { view } : {}),
      };
      const chatBinding: ChatPaneBinding = gatewayUrl
        ? {
            ...exactThreadSideChatBinding({
              gatewayUrl,
              thread: trimmedTarget,
              ...(threadId ? { threadId } : {}),
            }),
            metadata: {
              mode,
              source: "nexus",
            },
          }
        : {
            resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
            target: {
              mode,
              target: trimmedTarget,
            },
            bindingRef: {
              subject: {
                kind: nexusBindingKind(mode),
                id: trimmedTarget,
                label: nexusBindingLabel(mode, trimmedTarget),
              },
              title: conversationTitle(mode, trimmedTarget),
            },
            metadata: {
              mode,
              source: "nexus",
            },
          };
      return { params, chatBinding, sessionAuthority: null };
    }

    const explicit = normalizeSessionLaneAuthority(options?.authority);
    const member =
      options?.authority === undefined
        ? this.memberForAgent(trimmedTarget)
        : explicit
          ? this.memberForAgent(trimmedTarget, explicit)
          : null;
    const dmNode = explicit?.node ?? remoteNodeOf(member) ?? undefined;
    const dmAgentId = explicit?.agentId ?? member?.agentId?.trim() ?? "";
    const dmSessionId = explicit?.sessionId ?? member?.sessionId?.trim() ?? "";
    const gatewayUrl = (explicit?.gatewayUrl ?? statusGatewayUrl).trim();
    const dmBinding = {
      ...(dmAgentId && dmSessionId
        ? { agentId: dmAgentId, sessionId: dmSessionId }
        : {}),
      ...(dmNode ? { node: dmNode } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
    };
    const params: Record<string, string> = {
      mode,
      target: trimmedTarget,
      ...dmBinding,
      ...(me ? { me } : {}),
      ...(view ? { view } : {}),
    };
    const chatBinding: ChatPaneBinding = {
      resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
      target: {
        mode,
        target: trimmedTarget,
        ...dmBinding,
        ...(me ? { me } : {}),
      },
      bindingRef: {
        subject: {
          kind: nexusBindingKind(mode),
          id: trimmedTarget,
          label: nexusBindingLabel(mode, trimmedTarget),
        },
        title: conversationTitle(mode, trimmedTarget),
      },
      metadata: {
        mode,
        ...(me ? { me } : {}),
        source: "nexus",
      },
    };
    return { params, chatBinding, sessionAuthority: null };
  }

  private completeChatSwitchMark(
    laneKey: string,
    extra?: Record<string, unknown>,
  ): void {
    const entry = this.pendingChatSwitchMarks.get(laneKey);
    if (!entry) return;
    this.pendingChatSwitchMarks.delete(laneKey);
    if (entry.timer !== null) globalThis.clearTimeout(entry.timer);
    entry.mark.finish(extra);
  }

  private clearChatSwitchMarks(): void {
    for (const entry of this.pendingChatSwitchMarks.values()) {
      if (entry.timer !== null) globalThis.clearTimeout(entry.timer);
      entry.mark.cancel();
    }
    this.pendingChatSwitchMarks.clear();
  }

  openConversation(
    mode: ConversationMode,
    target: string | undefined,
    authority?: NexusSessionLaneAuthority,
    options?: { moveToRegion?: boolean; asTab?: boolean },
  ): void {
    const trimmedTarget = target?.trim();
    if (!trimmedTarget) return;
    const switchMark = startLensPerfMark("chat_switch", {
      source: "nexus.runtime",
      details: { mode },
    });
    const { params, chatBinding, sessionAuthority } =
      this.buildConversationOpenSpec(mode, trimmedTarget, { authority });
    const moveToRegion = options?.moveToRegion ?? mode === "dm";
    if (mode === "dm" && moveToRegion) {
      this.markDraftTransferForDm({
        gatewayUrl: params.gatewayUrl,
        target: params.target,
        agentId: params.agentId,
        node: params.node,
        me: params.me,
      });
    }
    this.setLane(mode, trimmedTarget, sessionAuthority ?? undefined);
    // BOTH modes render bare (one header layer = the app-header). The title
    // shows in the app-header via placement.title — # for channels, plain for
    // agent lanes. No ownsHeader: the surface owns no header.
    this.ctx.nav.openSurface(
      NEXUS_CONVERSATION_SURFACE_ID,
      params,
      {
        title: conversationTitle(mode, trimmedTarget),
        chatBinding,
        ...(moveToRegion ? { moveToRegion: true } : {}),
        // "Open as tab in main" through the public nav door.
        ...(options?.asTab ? { asTab: true } : {}),
      },
      // C16 source context: derived from THIS call's own {mode,target} params.
      // Must NOT read this.lane/this.activeLane()/activeSession even though they
      // are in scope here (Bianca B4 rider) — params-only.
      nexusPaneContextFromParams(params),
    );
    const finishNextFrame = (extra: Record<string, unknown>) => {
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => switchMark.finish(extra));
      } else {
        switchMark.finish(extra);
      }
    };
    if (mode === "dm") {
      const laneKey = this.sessionLaneKey(trimmedTarget, sessionAuthority ?? undefined);
      const hasWarmRows = this.sessionStream.getSnapshot(laneKey).rows.size > 0;
      if (hasWarmRows) {
        finishNextFrame({ cached: true });
      } else {
        const prior = this.pendingChatSwitchMarks.get(laneKey);
        if (prior) {
          if (prior.timer !== null) globalThis.clearTimeout(prior.timer);
          prior.mark.cancel();
        }
        const timer = globalThis.setTimeout(() => {
          const cur = this.pendingChatSwitchMarks.get(laneKey);
          if (cur?.mark === switchMark) {
            this.pendingChatSwitchMarks.delete(laneKey);
            switchMark.cancel();
          }
        }, 10_000);
        this.pendingChatSwitchMarks.set(laneKey, { mark: switchMark, timer });
      }
    } else {
      finishNextFrame({ cached: true });
    }
  }

  openArchivedThreads(): void {
    this.ctx.nav.openSurface(
      "nexus-archived-threads",
      {},
      { title: "Archived threads" },
    );
  }

  archivedThreadNames(): ReadonlySet<string> {
    const raw = this.ctx.storage.get<unknown>(ARCHIVED_THREADS_KEY, []);
    if (!Array.isArray(raw)) return new Set();
    return new Set(
      raw
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim().replace(/^#+\s*/, ""))
        .filter(Boolean),
    );
  }

  async archiveThread(name: string): Promise<void> {
    const clean = name.trim().replace(/^#+\s*/, "");
    if (!clean) return;
    await this.writeArchivedThreadNames(
      new Set([...this.archivedThreadNames(), clean]),
    );
  }

  async unarchiveThread(name: string): Promise<void> {
    const clean = name.trim().replace(/^#+\s*/, "");
    if (!clean) return;
    const next = new Set(this.archivedThreadNames());
    next.delete(clean);
    await this.writeArchivedThreadNames(next);
  }

  async removeArchivedThreadRecord(name: string): Promise<void> {
    await this.unarchiveThread(name);
  }

  private async writeArchivedThreadNames(
    names: ReadonlySet<string>,
  ): Promise<void> {
    await this.ctx.storage.set(ARCHIVED_THREADS_KEY, [...names].sort());
    this.notifyArchive();
  }

  // -- identity (first-boot wizard seam) ------------------------------------
  private localOperatorName(): string | null {
    const status = this.store.getSnapshot().status;
    return status?.connected === true && status.writeAuthenticated === true &&
      typeof status.localOperatorName === "string" && status.localOperatorName.trim() &&
      typeof status.localOperatorProject === "string" && status.localOperatorProject.trim()
      ? status.localOperatorName : null;
  }

  identityName(): string {
    return (
      this.localOperatorName() ??
      this.ctx.storage.get<{ name: string } | null>(IDENTITY_KEY, null)?.name ??
      "operator"
    );
  }

  needsFirstBoot(): boolean {
    return (
      this.localOperatorName() === null &&
      this.ctx.storage.get<{ name: string } | null>(IDENTITY_KEY, null) === null
    );
  }

  /** Session-scoped wizard dismissal (the [x]): nexus stays signed-out and
   * its own surfaces keep offering sign-in, but the modal must never hold
   * the rest of the app hostage. Not persisted — a fresh
   * app run re-offers the wizard. */
  private firstBootDismissedFlag = false;

  dismissFirstBoot(): void {
    this.firstBootDismissedFlag = true;
    this.notifyIdentity();
  }

  showFirstBootWizard(): boolean {
    const snapshot = this.store.getSnapshot();
    return snapshot.status !== null && !snapshot.loading &&
      this.needsFirstBoot() && !this.firstBootDismissedFlag;
  }

  /** Local-mode gateways have no caller->human mapping (whoami resolves the
   * literal "operator"). When EXACTLY ONE registered human is on the bus,
   * adopt that identity instead of asking — fixes operator rows rendering as
   * foreign because the wizard name ("Operator") differed from the bus name
   * ("Operator One"). Multiple humans -> the wizard still asks. */
  /** The single registered human's name, if exactly one is on the bus —
   * used to PREFILL the wizard name so it matches the bus identity. Does NOT
   * skip the wizard: login (name+password) is required to mint the session
   * cookie that attributed posts + session prompt-inject depend on. */
  suggestedIdentityName(): string | null {
    const humans = this.store
      .getSnapshot()
      .members.filter((member) => isHumanMember(member));
    const unique = new Set(humans.map((member) => member.name));
    return unique.size === 1 ? [...unique][0] : null;
  }

  /** First boot LOGS IN (register-or-login): the returned session cookie is
   * the HUMAN Principal — required for attributed thread posts AND session
   * prompt-inject (the AG-UI websocket rejects it without auth). Returns
   * the error message on failure so the wizard can keep the user in place. */
  async completeFirstBoot(
    name: string,
    password: string,
  ): Promise<string | null> {
    if (
      this.store.getSnapshot().gatewayOffline ||
      this.store.getSnapshot().status !== null
    ) {
      this.store.noteAuthorityChange();
    }
    clearPeerLinksCache();
    this.historySourceEpoch = {};
    this.sessionSourceEpoch = {};
    this.sessionAuthFenceEpoch = {};
    this.clearKeptSessions();
    this.channelLanes.clear();
    // A login replaces the source: an earlier generation still awaiting proof is retired.
    this.releaseGenerationHold(null);
    const attempt = {};
    this.loginAttempt = attempt;
    this.sessionSourceGeneration = null;
    this.sessionStream.invalidateCallerCorrelations();
    this.sessionModels.invalidateCallerCorrelations();
    this.sessionLoginPending = true;
    this.pendingSessionMutations = [];
    try {
      const result = await this.ctx.backend.invoke<{
        sourceGeneration?: string;
      }>("login", { name, password });
      if (attempt !== this.loginAttempt)
        return "A newer sign-in replaced this request";
      // The sign-in cleared the generation at its start. If a published status has proved and
      // admitted one while the RPC was pending, that proof wins: this reply may be older (the backend
      // rotates before awaiting the login), and must not move the pointer back. A newer generation in
      // the reply reaches us through status (this sign-in's own refresh below), which admits it.
      if (
        typeof result?.sourceGeneration === "string" &&
        result.sourceGeneration &&
        this.sessionSourceGeneration === null
      )
        this.sessionSourceGeneration = result.sourceGeneration;
      await this.ctx.storage.set(IDENTITY_KEY, { name, registered: true });
      this.notifyIdentity();
      // Login rotates the write credentials — status must re-evaluate
      // writeAuthenticated so sign-in affordances retire themselves.
      const sinceReply = this.store.refreshSequence();
      await this.store.refresh();
      // reconcile only from a status PROVED after the reply: published with its own roster by
      // a refresh that started after the reply, under the epoch still current (an unchanged status
      // freshly revalidated counts). If that refresh joined an older cycle, run one more; a refresh
      // retired or superseded (e.g. an Auto reselection of the same Gateway) proves nothing, and the
      // snapshot it leaves behind is never used to admit or fence. Pushes stay blocked until the
      // finally below clears the pending sign-in; later statuses still admit through the status path.
      let provedStatus = attempt === this.loginAttempt ? this.store.provedStatusSince(sinceReply) : null;
      if (provedStatus === null && attempt === this.loginAttempt && this.store.refreshSequence() === sinceReply) {
        await this.store.refresh();
        provedStatus = attempt === this.loginAttempt ? this.store.provedStatusSince(sinceReply) : null;
      }
      if (attempt === this.loginAttempt && provedStatus?.connected === true) {
        const proved = provedStatus.sourceGeneration?.trim() ?? "";
        if (proved && !this.fencedGenerations.has(proved) && this.sessionSourceGeneration !== proved) {
          this.admitProvedGeneration(proved, [this.sessionSourceGeneration]);
        }
      }
      return null;
    } catch (error) {
      this.ctx.fail("nexus.login", error);
      if (
        !this.disposed &&
        !this.store.getSnapshot().gatewayOffline &&
        this.store.getSnapshot().status !== null
      ) {
        void this.store.refresh();
      }
      return error instanceof Error ? error.message : String(error);
    } finally {
      if (attempt === this.loginAttempt) {
        this.loginAttempt = null;
        this.sessionLoginPending = false;
        this.submissionRecovery.reconnect();
      }
    }
  }

  // -- conversations ----------------------------------------------------------
  private mapHistoryEntries(
    entries: readonly HistoryEntry[],
    me: string,
    viewAs?: string,
    /** The DM's other side, named in a peer delivery failure. */
    dmTarget?: string,
  ): readonly HistoryRow[] {
    const seen = new Set<string>();
    const isHumanViewer = !viewAs;
    const localOp = this.localOperatorName();
    // A peer's report that its agent could not take one of my DMs marks that
    // DM Not delivered; the report itself is not drawn as a message.
    const reports = new Map<HistoryEntry, PeerDeliveryFailureReport>();
    const myMessageIds = new Set<string>();
    for (const entry of entries) {
      const report = peerDeliveryFailureOf(entry);
      if (report) reports.set(entry, report);
      else if (entry.from === me && entry.messageId) myMessageIds.add(entry.messageId);
    }
    const failedMessageIds = new Set<string>();
    for (const report of reports.values()) {
      if (report.localMessageId && myMessageIds.has(report.localMessageId)) {
        failedMessageIds.add(report.localMessageId);
      }
    }
    const recipient = dmTarget && reports.size > 0 ? this.dmRecipientLabel(dmTarget) : null;
    return entries.flatMap((entry): HistoryRow[] => {
      const key = historyEntryKey(entry);
      if (seen.has(key)) return [];
      seen.add(key);
      const report = reports.get(entry);
      if (report) {
        if (report.localMessageId && failedMessageIds.has(report.localMessageId)) return [];
        // Fail safe: a report that names no message shown here stays visible,
        // as one readable line.
        return [
          {
            key,
            rowSource: "dm",
            messageId: entry.messageId ?? null,
            author: PEER_DELIVERY_FAILURE_SENDER,
            authorKind: "system",
            sessionId: null,
            mine: false,
            when: entry.when,
            summary: null,
            body: peerDeliveryFailureLine(recipient),
            systemLine: true,
            model: null,
            replies: null,
          },
        ];
      }
      const isViewerHumanSender =
        isHumanViewer &&
        (entry.from === me || (localOp !== null && entry.from === localOp));
      const authorKind = isViewerHumanSender
        ? "human"
        : this.kindForAgent(entry.from);
      const mine = entry.from === me;
      const peerFailed = mine && Boolean(entry.messageId && failedMessageIds.has(entry.messageId));
      const peerDelivery = peerFailed
        ? {
            outgoingStatus: "not_delivered" as const,
            outgoingReason: PEER_DELIVERY_FAILURE_REASON,
            ...(recipient ? { outgoingRecipient: recipient } : {}),
          }
        : mine ? peerDmDeliveryOf(entry) : null;
      if (mine && entry.messageId && (peerFailed || typeof entry.deliveryStatus === "string")) {
        // The Gateway's own state now speaks for this message.
        this.settlePeerQueuedDm(entry.messageId);
      }
      return [
        {
          key,
          rowSource: "dm",
          messageId: entry.messageId ?? null,
          ...(peerDelivery ?? {}),
          author: entry.from,
          authorKind,
          sessionId: this.sessionForAgent(entry.from),
          mine,
          when: entry.when,
          summary: entry.summary ?? null,
          body: entry.body,
          presence: this.memberForAgent(entry.from)?.presence ?? null,
          currentWork: this.memberForAgent(entry.from)?.currentWork ?? null,
          model: null,
          replies: normalizeReplies(entry),
        },
      ];
    });
  }

  /** Channel rows for what a lane holds. A row object is rebuilt only when
   * its message or its sender's roster facts changed, so a pane re-rendered
   * for an appended message keeps every existing row. */
  channelRows(entries: readonly ChannelEntry[]): readonly HistoryRow[] {
    const me = this.identityName();
    const localOp = this.localOperatorName();
    const seen = new Set<string>();
    const rows: HistoryRow[] = [];
    for (const entry of entries) {
      const key = historyEntryKey(entry as HistoryEntry);
      if (seen.has(key)) continue;
      seen.add(key);
      const member = this.memberForAgent(entry.from);
      const mine = typeof entry.fromSelf === "boolean" ? entry.fromSelf : entry.from === me;
      const isHumanSender = mine || (localOp !== null && entry.from === localOp);
      const authorKind = isHumanSender
        ? "human"
        : this.kindForAgent(entry.from);
      const sessionId = this.sessionForAgent(entry.from);
      const presence = member?.presence ?? null;
      const currentWork = member?.currentWork ?? null;
      const held = this.channelRowCache.get(entry);
      if (
        held && held.key === key && held.mine === mine && held.authorKind === authorKind &&
        held.sessionId === sessionId && (held.presence ?? null) === presence &&
        (held.currentWork ?? null) === currentWork
      ) {
        rows.push(held);
        continue;
      }
      const row: HistoryRow = {
        key,
        rowSource: "channel",
        messageId: entry.messageId ?? null,
        clientMessageId: entry.fromSelf === true && typeof entry.clientMessageId === "string"
          ? entry.clientMessageId : null,
        author: entry.from,
        authorKind,
        sessionId,
        mine,
        when: entry.when,
        summary: entry.summary ?? null,
        body: entry.body,
        presence,
        currentWork,
        model: null,
        replies: normalizeReplies(entry as HistoryEntry),
      };
      this.channelRowCache.set(entry, row);
      rows.push(row);
    }
    return rows;
  }

  /** Open (or refresh) a channel's lane on `gatewayUrl`: shows what Lens
   * holds, then asks the Gateway only for newer messages. */
  async syncChannel(target: string, gatewayUrl: string): Promise<void> {
    const lane = this.channelLanes.lane(gatewayUrl, target);
    await lane.open();
    // Cleared meanwhile (another operator or source): read once for the new one.
    if (lane.isDisposed) await this.channelLanes.lane(gatewayUrl, target).open();
  }

  /** Synchronously peek at a channel's warm in-memory entries on `gatewayUrl`
   * without triggering a Gateway read (cache-first paint). */
  peekChannelEntries(target: string, gatewayUrl: string): readonly ChannelEntry[] | null {
    const peeked = this.channelLanes.peek(gatewayUrl, target);
    return peeked && peeked.entries.length > 0 ? peeked.entries : null;
  }

  /** A channel's held entries on `gatewayUrl` after bringing them up to date. */
  async channelEntries(target: string, gatewayUrl: string): Promise<readonly ChannelEntry[]> {
    await this.syncChannel(target, gatewayUrl);
    return this.channelLanes.peek(gatewayUrl, target)?.entries ?? [];
  }

  /** No phone row can prove the viewer, drive a login, or select a source. */
  private phoneViewer(gateway: unknown) {
    if (!phoneCacheActive() || this.disposed || this.awaitingGenerationProof !== null ||
        this.sessionLoginPending || this.store.replacingPublishedAuthority) return;
    const status = this.store.cacheStatus;
    if (this.store.getSnapshot().gatewayOffline || !status?.connected || !status.writeAuthenticated ||
        !status.gatewayUrl || status.gatewayUrl !== gateway ||
        !status.localOperatorName?.trim() || !status.localOperatorProject?.trim()) return;
    const viewer = { gatewayUrl: status.gatewayUrl, localOperatorName: status.localOperatorName,
      localOperatorProject: status.localOperatorProject };
    return this.store.cacheAuthority === viewerAuthorityKey(viewer.gatewayUrl, true,
      viewer.localOperatorName, viewer.localOperatorProject) ? viewer : undefined;
  }

  private phoneChannelKey(name: string, gateway: string) {
    const viewer = this.phoneViewer(gateway);
    if (!viewer) return;
    const snapshot = this.store.getSnapshot();
    if (snapshot.hydratedFromCache || !isThreadsCurrentForAuthority(snapshot)) return;
    const rows = snapshot.threads.filter(row => row.name === name);
    if (rows.length !== 1 || !rows[0].threadId?.trim()) return;
    return JSON.stringify(["channel-v1", window.location.origin, viewer, name, rows[0].threadId]);
  }

  private channelLaneIo(): ChannelLaneIo {
    // Resolved at call time: lanes are made before the constructor body runs.
    const invoke = <T,>(verb: string, args: Record<string, unknown>) =>
      this.readGateway<T>(verb, args, typeof args.expectedGatewayUrl === "string" ? args.expectedGatewayUrl : undefined);
    return {
      replica: phoneCacheActive() ? async (name, gateway) => {
        const key = this.phoneChannelKey(name, gateway);
        if (!key) return;
        const epoch = this.historySourceEpoch;
        const rows = await phoneRead<ChannelEntry[]>(key);
        if (epoch !== this.historySourceEpoch || key !== this.phoneChannelKey(name, gateway) ||
            !Array.isArray(rows) || rows.length > CHANNEL_WINDOW ||
            !rows.every(row => row && typeof row.from === "string" && typeof row.body === "string" &&
              Number.isFinite(row.when) && typeof row.messageId === "string" && row.messageId)) return;
        return rows;
      } : undefined,
      cached: async (name, gateway) =>
        (await invoke<{ entries?: ChannelEntry[] }>("thread_history_cached", {
          name,
          limit: CHANNEL_WINDOW,
          expectedGatewayUrl: gateway,
        })).entries ?? [],
      // One history route: `keep` asks only for what is newer than `anchor`
      // (an older backend, or a test double, answers the whole window, which
      // the lane takes as a replace).
      sync: async (name, gateway, anchor, verify) => {
        const key = this.phoneChannelKey(name, gateway);
        const answer = await invoke<Partial<ChannelSyncAnswer> & { entries?: ChannelEntry[] }>("thread_history", {
          name,
          limit: CHANNEL_WINDOW,
          expectedGatewayUrl: gateway,
          keep: true,
          ...(anchor ? { anchor } : {}),
          ...(verify ? { verify: true } : {}),
        });
        return {
          gatewayUrl: answer.gatewayUrl ?? gateway,
          mode: answer.mode === "append" ? "append" : "replace",
          entries: answer.entries ?? [],
          keepWindow: (rows) => {
            if (key && key === this.phoneChannelKey(name, gateway)) {
              void phoneWrite(key, rows);
            }
            const cacheViewer = this.localCacheViewer(gateway);
            if (cacheViewer) {
              this.localChatCache.write(
                cacheViewer,
                { mode: "thread", target: name },
                this.channelRows(rows),
                { mode: "replace" },
              );
            }
          },
        };
      },
      before: async (name, gateway, anchor) => {
        const answer = await invoke<Partial<ChannelBeforeAnswer> & { entries?: ChannelEntry[] }>("thread_history", {
          name,
          limit: 50,
          expectedGatewayUrl: gateway,
          beforeAnchor: anchor,
        });
        return {
          gatewayUrl: answer.gatewayUrl ?? gateway,
          entries: answer.entries ?? [],
          hasBefore: answer.hasBefore === true,
        };
      },
      revision: (name) => this.store.getSnapshot().conversationRevisions[`thread:${name}`] ?? 0,
      entryKey: (entry) => historyEntryKey(entry as HistoryEntry),
    };
  }

  private phoneDmKey(target: string, gateway?: string) {
    const viewer = this.phoneViewer(gateway);
    if (!viewer) return;
    const snapshot = this.store.getSnapshot();
    if (snapshot.hydratedFromCache || !isRosterCurrentForAuthority(snapshot)) return;
    const member = this.memberForAgent(target);
    if (!member?.agentId || isRemoteMember(member)) return;
    return JSON.stringify(["dm-v1", window.location.origin, viewer, target, member.agentId]);
  }

  async conversationRows(
    mode: ConversationMode,
    target: string,
    viewAs?: string,
    /** The Gateway a thread or DM read is bound to: the read is source-fenced
     * (a linked thread, or a conversation whose list items may be answered). */
    gatewayUrl?: string,
    preview?: (rows: readonly HistoryRow[]) => void,
  ): Promise<readonly HistoryRow[]> {
    const me = mode === "dm" && viewAs ? viewAs : this.identityName();
    if (mode === "thread" || mode === "dm") {
      const key = mode === "dm" && !viewAs && gatewayUrl ? this.phoneDmKey(target, gatewayUrl) : undefined;
      const epoch = this.historySourceEpoch;
      const current = () => epoch === this.historySourceEpoch && key === this.phoneDmKey(target, gatewayUrl);
      if (key && preview) {
        const cached = await phoneRead<HistoryEntry[]>(key);
        if (current() && Array.isArray(cached) && cached.length <= 200 &&
            cached.every(e => e && typeof e.from === "string" && typeof e.body === "string" && Number.isFinite(e.when))) {
          preview(this.mapHistoryEntries(cached, me, undefined, mode === "dm" ? target : undefined));
        }
      }
      const entries =
        mode === "thread"
          ? await this.store.threadHistory(target, 200, gatewayUrl)
          : (
              await this.ctx.backend.invoke<{
                entries: HistoryEntry[];
              }>("dm_history", {
                name: target,
                ...(viewAs ? { me: viewAs } : {}),
                limit: 200,
                ...(gatewayUrl !== undefined ? { expectedGatewayUrl: gatewayUrl } : {}),
              }, { read: true })
            ).entries;
      if (key && current()) void phoneWrite(key, entries);
      const mapped = this.mapHistoryEntries(entries, me, viewAs, mode === "dm" ? target : undefined);
      if (mode === "dm") {
        const cacheGateway = gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl ?? null;
        this.rememberDmRows(target, viewAs, cacheGateway, mapped);
        if (!viewAs && cacheGateway) {
          const cacheViewer = this.localCacheViewer(cacheGateway);
          if (cacheViewer) {
            const member = this.memberForAgent(target);
            this.localChatCache.write(
              cacheViewer,
              { mode: "dm", target, ...(member?.agentId ? { agentId: member.agentId } : {}) },
              mapped,
              { mode: "replace" },
            );
          }
        }
      }
      return mapped;
    }
    await this.bootstrapSession(target);
    return this.sessionConversationRows(target, me);
  }

  /** Paint the retained per-lane viewport immediately, then reconcile only
   * rows after its settled PACT cursor. A cold/root-replaced lane performs one
   * bounded latest-page read. */
  bootstrapSession(
    target: string,
    runtimeSessionId: string | null = this.sessionForAgent(target),
    verifyRuntime = true,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const exact = normalizeSessionLaneAuthority(authority);
    if (authority !== undefined && !exact) {
      return Promise.reject(new Error("session lane authority is incomplete"));
    }
    if (this.isSessionUnretained(target, exact ?? undefined)) {
      return Promise.resolve();
    }
    const needsStatusForLinked =
      Boolean(exact?.gatewayUrl) && this.store.getSnapshot().status === null;
    if (exact && (!this.memberForAgent(target, exact) || needsStatusForLinked)) {
      if (phoneCacheActive()) this.restoreKeptSession(target, exact);
      return this.store.refresh().then(async () => {
        if (exact.gatewayUrl && !this.laneSourceCurrent(exact)) {
          const currentStatus = this.store.getSnapshot().status;
          throw new Error(
            currentStatus === null || currentStatus.connected !== true
              ? "The Nexus Gateway is not connected"
              : "This conversation is linked on another Gateway",
          );
        }
        if (!this.memberForAgent(target, exact)) {
          if (await this.probeUnretainedExactSession(target, exact)) {
            return;
          }
          throw new Error(
            "session projection no longer matches the exact selected agent and runtime session",
          );
        }
        return this.bootstrapSession(
          target,
          exact.sessionId,
          verifyRuntime,
          exact,
        );
      });
    }
    runtimeSessionId ??= exact?.sessionId ?? null;
    const key = this.sessionLaneKey(target, authority);
    if (runtimeSessionId) {
      this.bindRuntimeSession(target, runtimeSessionId, authority);
    }
    if (exact && !this.laneSourceCurrent(exact)) {
      return Promise.reject(new Error("This conversation is linked on another Gateway"));
    }
    if (verifyRuntime) {
      const gateway = this.laneGateway(exact);
      const sourceEpoch = this.sessionSourceEpoch;
      const currentStatus = this.store.getSnapshot().status;
      const knownSessionId =
        runtimeSessionId ??
        exact?.sessionId ??
        this.sessionBindings.get(key) ??
        null;
      const existingObserver = this.sessionObserverRefs.get(key);
      const alreadyVerified =
        !this.disposed &&
        !this.sessionLoginPending &&
        !existingObserver?.historyFailureCurrent &&
        currentStatus?.connected === true &&
        currentStatus.recordingMode === "gateway" &&
        (!gateway || currentStatus.gatewayUrl === gateway) &&
        (!exact || Boolean(this.memberForAgent(target, exact))) &&
        Boolean(knownSessionId);
      if (alreadyVerified && knownSessionId) {
        // Fast path: gateway + exact member + sessionId are already verified.
        // Paint local cache immediately and launch history/observe in parallel
        // with queue_snapshot instead of blocking behind store.refresh + queue.
        const capturedMountEpoch = this.currentObserverMountEpoch(key);
        const isMountEpochCurrent = () =>
          this.currentObserverMountEpoch(key) === capturedMountEpoch;
        const observationReadCurrent =
          this.sessionStream.captureActivityRead(key);
        const historyReadCurrent = this.captureHistoryRead(target, authority);
        const observer = this.sessionObserverRefs.get(key);
        let sessionNotRetained = false;
        const skipRemoteQueue = Boolean(
          exact?.node && !this.isOwnerRemoteNode(exact.node),
        );
        // Talk-only remote peer sessions have no queue endpoint; Owner remote
        // peer sessions hydrate via the Gateway Owner-link queue proxy.
        const queueRead = skipRemoteQueue
          ? Promise.resolve()
          : this.readSessionSource<unknown>(
              "queue_snapshot",
              this.sessionBackendArgs(target, authority),
            ).then(
              (snapshot) => {
                if (this.disposed || this.sessionLoginPending) {
                  return;
                }
                const mountEpochCurrent = isMountEpochCurrent();
                if (isQueueSnapshotSessionNotRetained(snapshot)) {
                  sessionNotRetained = true;
                  this.retireUnretainedSession(target, authority, {
                    sessionId: queueSnapshotSessionId(snapshot),
                  });
                  return;
                }
                const authoritativeSessionId = queueSnapshotSessionId(snapshot);
                if (authoritativeSessionId) {
                  this.bindRuntimeSession(target, authoritativeSessionId, authority);
                }
                const queue = normalizeQueueSnapshot(target, snapshot);
                if (queue) {
                  this.sessionStream.apply({
                    ...queue,
                    correlationCurrent:
                      queue.sourceGeneration !== undefined &&
                      queue.sourceGeneration === this.sessionSourceGeneration,
                    laneKey: key,
                    observationReadCurrent: mountEpochCurrent && observationReadCurrent(),
                    liveTurnObserved: mountEpochCurrent,
                  });
                }
              },
              () => undefined,
            );
        const hydrated = this.bootstrapSession(
          target,
          knownSessionId,
          false,
          authority,
        ).then(() => {
          if (
            sessionNotRetained ||
            this.isSessionUnretained(target, authority) ||
            !isMountEpochCurrent() ||
            !historyReadCurrent() ||
            !observer ||
            observer.count <= 0 ||
            this.sessionObserverRefs.get(key) !== observer
          ) {
            return;
          }
          delete observer.historyFailureCurrent;
        });
        return Promise.allSettled([hydrated, queueRead]).then(([hydratedResult]) => {
          if (
            sessionNotRetained ||
            this.isSessionUnretained(target, authority) ||
            !isMountEpochCurrent()
          ) {
            return;
          }
          if (hydratedResult.status === "rejected") {
            throw hydratedResult.reason;
          }
        });
      }
      const initialMountEpoch = this.currentObserverMountEpoch(key);
      // Explicit entry/retry must discover an activated backend, not keep
      // rejecting history from a cached capability. Timer refreshes do not
      // take this path and continue reading only bounded session data.
      const verified = this.store.refresh();
      // On phone, paint the encrypted local IndexedDB cache only while status
      // is disconnected/unresolved. Connected Gateway PACT lanes show a clean
      // skeleton and commit once when PACT + observe settle.
      if (phoneCacheActive() && !this.store.getSnapshot().status?.connected) {
        this.restoreKeptSession(target, authority);
      }
      return verified.then(async () => {
        if (this.currentObserverMountEpoch(key) !== initialMountEpoch) {
          return;
        }
        if (
          this.disposed || this.sessionLoginPending ||
          sourceEpoch !== this.sessionSourceEpoch
        ) {
          throw new Error(
            "Session authentication source changed during history retry",
          );
        }
        const status = this.store.getSnapshot().status;
        if (gateway && gateway !== status?.gatewayUrl) {
          throw new Error(
            "Gateway changed during history retry; reopen the selected session",
          );
        }
        if (!status?.connected) {
          throw new Error(
            status?.error || "Gateway is unavailable; reconnect and retry history",
          );
        }
        if (exact && !this.memberForAgent(target, exact)) {
          if (await this.probeUnretainedExactSession(target, exact)) {
            return;
          }
          throw new Error(
            "session projection no longer matches the exact selected agent and runtime session",
          );
        }
        const capturedMountEpoch = this.currentObserverMountEpoch(key);
        const isMountEpochCurrent = () =>
          this.currentObserverMountEpoch(key) === capturedMountEpoch;
        const observationReadCurrent =
          this.sessionStream.captureActivityRead(key);
        const historyReadCurrent = this.captureHistoryRead(target, authority);
        const observer = this.sessionObserverRefs.get(key);
        let sessionNotRetained = false;
        const skipRemoteQueue = Boolean(
          exact?.node && !this.isOwnerRemoteNode(exact.node),
        );
        const bootstrapPromise = skipRemoteQueue
          ? this.bootstrapSession(target, runtimeSessionId, false, authority)
          : this.readSessionSource<unknown>(
              "queue_snapshot",
              this.sessionBackendArgs(target, authority),
            ).then(
              (snapshot) => {
                const mountEpochCurrent = isMountEpochCurrent();
                if (isQueueSnapshotSessionNotRetained(snapshot)) {
                  sessionNotRetained = true;
                  this.retireUnretainedSession(target, authority, {
                    sessionId: queueSnapshotSessionId(snapshot),
                  });
                  return;
                }
                const authoritativeSessionId = queueSnapshotSessionId(snapshot);
                if (authoritativeSessionId) {
                  this.bindRuntimeSession(target, authoritativeSessionId, authority);
                }
                const queue = normalizeQueueSnapshot(target, snapshot);
                if (queue) {
                  this.sessionStream.apply({
                    ...queue,
                    correlationCurrent:
                      queue.sourceGeneration !== undefined &&
                      queue.sourceGeneration === this.sessionSourceGeneration,
                    laneKey: key,
                    observationReadCurrent: mountEpochCurrent && observationReadCurrent(),
                    liveTurnObserved: mountEpochCurrent,
                  });
                }
                if (!mountEpochCurrent) {
                  return;
                }
                return this.bootstrapSession(
                  target,
                  authoritativeSessionId ?? runtimeSessionId,
                  false,
                  authority,
                );
              },
              () =>
                isMountEpochCurrent()
                  ? this.bootstrapSession(target, runtimeSessionId, false, authority)
                  : undefined,
            );
        return bootstrapPromise.then(() => {
          if (
            sessionNotRetained ||
            this.isSessionUnretained(target, authority) ||
            !isMountEpochCurrent() ||
            !historyReadCurrent() ||
            !observer ||
            observer.count <= 0 ||
            this.sessionObserverRefs.get(key) !== observer
          ) return;
          delete observer.historyFailureCurrent;
        });
      });
    }
    this.startSubmissionRecovery(target, authority);
    if (phoneCacheActive() && !this.store.getSnapshot().status?.connected) {
      this.restoreKeptSession(target, authority);
    }
    return this.refreshSessionDelta(target, authority);
  }

  /** end a generation hold. The awaited generation is fenced unless it is the one proved. */
  private releaseGenerationHold(proved: string | null): void {
    const held = this.awaitingGenerationProof;
    this.awaitingGenerationProof = null;
    if (held !== null && held.generation !== proved) this.fenceGeneration(held.generation);
  }

  /**
   * admit a generation a published status has just proved, with or without an observe-first
   * hold. The generation(s) it replaces are fenced at the moment of proof, caller correlations are
   * reset and queued mutations dropped, so nothing tagged with a retired generation can settle or be
   * marked caller-current under the newly proved viewer.
   */
  private admitProvedGeneration(proved: string, replaced: Array<string | null>): void {
    for (const generation of replaced) {
      if (generation && generation !== proved) this.fenceGeneration(generation);
    }
    this.sessionSourceGeneration = proved;
    this.sessionStream.invalidateCallerCorrelations();
    this.sessionModels.invalidateCallerCorrelations();
    this.pendingSessionMutations = [];
  }

  private fenceGeneration(generation: string): void {
    this.fencedGenerations.add(generation);
    while (this.fencedGenerations.size > 16) {
      const oldest = this.fencedGenerations.values().next().value;
      if (oldest === undefined) break;
      this.fencedGenerations.delete(oldest);
    }
  }

  /** Retire in-flight history reads and tail tokens; rows, cursors and kept caches stay. */
  private retireSessionReadsKeepRows(): void {
    this.clearPhoneSessionWrites();
    this.sessionBootstraps.clear();
    // In-flight kept-cache restores are reads too: their completion checks map ownership.
    this.keptSessionLoads.clear();
    // A retired earlier-page read can no longer release its own loading flag (its finally
    // checks map ownership), so release it here; a successor sets its own afterwards.
    for (const laneKey of this.sessionPageLoads.keys()) this.sessionStream.setHistoryLoading(laneKey, false);
    this.sessionPageLoads.clear();
    this.sessionDeltaLoads.clear();
    this.observedTailRevisions.clear();
    this.laneLiveSourceSeqs.clear();
    this.staleSourceRetriedLanes.clear();
  }

  private clearKeptSessions(): void {
    this.clearPhoneSessionWrites();
    this.staleSourceRetriedLanes.clear();
    this.sessionOutgoing.clear();
    this.orderAuditor.clear();
    this.sessionConversationRowsCache.clear();
    clearDeliveryCache();
    this.clearCompactPrompts();
    this.flushWarmSessionObservers();
    this.pendingClosedEvictions.clear();
    this.evictedClosedTranscriptLanes.clear();
    this.warmModelCatalogFetches.clear();
    this.keptViewer = null;
    this.keptSessionLoads.clear();
    this.pactAuthoritativeLanes.clear();
    this.hydratedSessionLanes.clear();
    this.cachedOnlyLanes.clear();
    this.observedTailRevisions.clear();
    this.laneLiveSourceSeqs.clear();
    this.observedLiveAnchors.clear();
    this.sessionBootstraps.clear();
    this.sessionStream.clearTranscriptRows();
    this.localChatCache.clearMemory();
    this.dmRowsCache.clear();
    this.keptClearVersion += 1;
  }

  /** Monotonic counter bumped whenever viewer/source isolation clears kept transcripts. */
  keptSessionsClearVersion(): number {
    return this.keptClearVersion;
  }

  /** Whether an observe-first sourceGeneration rotation is still awaiting status proof. */
  isAwaitingGenerationProof(): boolean {
    return this.awaitingGenerationProof !== null;
  }

  private dmRowsCacheKey(
    target: string,
    viewAs: string | undefined,
    gatewayUrl: string | null | undefined,
  ): string | null {
    const gateway = (gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl)?.trim() ?? "";
    if (!gateway || !target) return null;
    const viewer = this.store.cacheAuthority ?? "";
    return JSON.stringify([gateway, viewer, target, viewAs ?? ""]);
  }

  private rememberDmRows(
    target: string,
    viewAs: string | undefined,
    gatewayUrl: string | null | undefined,
    rows: readonly HistoryRow[],
  ): void {
    if (this.disposed || this.awaitingGenerationProof !== null) return;
    const key = this.dmRowsCacheKey(target, viewAs, gatewayUrl);
    if (!key) return;
    this.dmRowsCache.delete(key);
    if (rows.length === 0) return;
    this.dmRowsCache.set(key, rows);
    while (this.dmRowsCache.size > NexusUi.DM_ROWS_CACHE_MAX) {
      const oldest = this.dmRowsCache.keys().next().value;
      if (oldest === undefined) break;
      this.dmRowsCache.delete(oldest);
    }
  }

  /** Synchronous peek at the last loaded DM rows for this Gateway and viewer. */
  peekDmRows(
    target: string,
    viewAs?: string,
    gatewayUrl?: string | null,
  ): readonly HistoryRow[] | null {
    if (this.disposed || this.awaitingGenerationProof !== null) return null;
    const key = this.dmRowsCacheKey(target, viewAs, gatewayUrl);
    if (!key) return null;
    return this.dmRowsCache.get(key) ?? null;
  }

  subscribeRecoveryReconcile = (listener: () => void): (() => void) => {
    this.recoveryReconcileListeners.add(listener);
    return () => {
      this.recoveryReconcileListeners.delete(listener);
    };
  };

  getRecoveryReconcileVersion = (): number => this.recoveryReconcileRevision;

  private notifyRecoveryReconcile(): void {
    this.recoveryReconcileRevision += 1;
    for (const listener of [...this.recoveryReconcileListeners]) listener();
  }

  /** Proved viewer triple for local chat cache reads/writes (preserved during gatewayOffline). */
  localCacheViewer(gatewayUrl?: string | null): LocalChatCacheViewer | null {
    const snap = this.store.getSnapshot();
    const status = this.store.cacheStatus ?? snap.status;
    if (!status?.gatewayUrl) return null;
    if (gatewayUrl && status.gatewayUrl.replace(/\/+$/, "") !== gatewayUrl.replace(/\/+$/, "")) {
      return null;
    }
    const operator = status.localOperatorName?.trim() || "";
    const project = status.localOperatorProject?.trim() || "";
    if (!operator || !project) return null;
    // Allow reads/writes when connected+authenticated OR while offline holding the previously proved viewer.
    if (!snap.gatewayOffline && (!status.connected || !status.writeAuthenticated)) return null;
    return {
      gatewayUrl: status.gatewayUrl,
      localOperatorName: operator,
      localOperatorProject: project,
    };
  }

  /** Whether a session lane has authoritative live Gateway history settled for this run. */
  isSessionLaneLiveAuthoritative(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const key = this.sessionLaneKey(target, authority);
    if (this.pactAuthoritativeLanes.has(key)) return true;
    return this.sessionStream.getSnapshot(key).rows.size > 0 && !this.cachedOnlyLanes.has(key);
  }

  /** Synchronous peek at Lens's in-memory local chat cache (last K messages). */
  peekLocalChatCache(
    scope: LocalChatCacheScope,
    gatewayUrl?: string | null,
  ): LocalChatCacheEntry | null {
    const viewer = this.localCacheViewer(gatewayUrl);
    if (viewer) return this.localChatCache.peek(viewer, scope);
    if (this.store.getSnapshot().status === null && gatewayUrl) {
      return this.localChatCache.peekCold(gatewayUrl, scope);
    }
    return null;
  }

  /** Read Lens's derived local chat cache (in-memory, desktop SQLite, or phone IndexedDB). Never contacts Gateway. */
  readLocalChatCache(
    scope: LocalChatCacheScope,
    gatewayUrl?: string | null,
  ): Promise<LocalChatCacheEntry | null> {
    const viewer = this.localCacheViewer(gatewayUrl);
    return this.localChatCache.read(viewer, scope, {
      coldGatewayUrl: gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl ?? null,
    });
  }

  /** Persist the last K live messages of a session into the derived local chat cache. */
  private cacheSessionConversation(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    const key = this.sessionLaneKey(target, authority);
    if (this.cachedOnlyLanes.has(key)) return;
    const exact = normalizeSessionLaneAuthority(authority);
    const gateway = exact?.gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl ?? null;
    const viewer = this.localCacheViewer(gateway);
    if (!viewer) return;
    const agentId = exact?.agentId ?? this.memberForAgent(target)?.agentId ?? null;
    const sessionId = exact?.sessionId ?? this.sessionForAgent(target) ?? null;
    if (!agentId || !sessionId) return;
    const rows = this.sessionConversationRows(target, this.identityName(), authority);
    this.localChatCache.write(
      viewer,
      {
        mode: "session",
        target,
        agentId,
        sessionId,
        ...(exact?.node ? { node: exact.node } : {}),
      },
      rows,
      { mode: "replace" },
    );
  }

  private clearPhoneSessionWrites(): void {
    for (const timer of this.phoneSessionWrites.values()) clearTimeout(timer);
    this.phoneSessionWrites.clear();
  }

  private phoneSessionScope(args: Record<string, unknown>) {
    const viewer = this.phoneViewer(args.expectedGatewayUrl);
    const { agentId, sessionId } = args;
    if (!viewer || args.node || this.store.cacheStatus?.recordingMode !== "gateway" ||
        typeof agentId !== "string" || !agentId.trim() || typeof sessionId !== "string" || !sessionId.trim()) return;
    return { viewer, sessionId, epoch: this.historySourceEpoch,
      key: JSON.stringify(["session-v1", window.location.origin, viewer, agentId, sessionId]) };
  }

  private savePhoneSession(key: string, scope: ReturnType<NexusUi["phoneSessionScope"]>) {
    if (!scope || scope.epoch !== this.historySourceEpoch) return;
    const viewer = this.phoneViewer(scope.viewer.gatewayUrl);
    if (!viewer || viewer.localOperatorName !== scope.viewer.localOperatorName ||
        viewer.localOperatorProject !== scope.viewer.localOperatorProject) return;
    const state = this.sessionStream.getSnapshot(key);
    if (state.runtimeSessionId !== scope.sessionId || state.hasAfter) return;
    const events: NexusStreamRow[] = [], liveEvents: NexusStreamRow[] = [];
    // Project cached stream rows down to paint-only data (strip full tool
    // args/results and continuation blobs) so phone IndexedDB encryption +
    // JSON.stringify never blocks the main thread on large tool transcripts.
    const projectForPhone = (row: NexusStreamRow): NexusStreamRow => {
      const hasHeavy =
        Boolean(row.tool) ||
        Boolean(row.originBase) ||
        Boolean(row.continuationRecords) ||
        (typeof row.text === "string" && row.text.length > LOCAL_CHAT_CACHE_MAX_BODY_CHARS);
      if (!hasHeavy) return row;
      const { originBase: _ob, continuationRecords: _cr, ...rest } = row;
      return {
        ...rest,
        text:
          row.text.length > LOCAL_CHAT_CACHE_MAX_BODY_CHARS
            ? `${row.text.slice(0, LOCAL_CHAT_CACHE_MAX_BODY_CHARS - 1)}…`
            : row.text,
        ...(row.tool ? { tool: projectToolForLocalCache(row.tool) } : {}),
      };
    };
    // The bounded stream already has authentic cursor boundaries. Never
    // splice a partial window under a cursor belonging to a different row.
    for (const [id, row] of state.rows) {
      const projected = projectForPhone(row);
      (this.sessionStream.isCanonicalRow(key, id) ? events : liveEvents).push(projected);
    }
    const cursor = (c: NexusStreamCursor | null) => c && { row_id: c.rowId, seq: c.seq };
    const pageCuts = this.sessionStream.getPageBoundaries(key).map((cut) => ({
      first_row_id: cut.firstRowId,
      before: { row_id: cut.beforeCursor.rowId, seq: cut.beforeCursor.seq ?? null },
    }));
    const beforeSynthetic = Boolean(state.beforeCursorSynthetic);
    // Persist only the display projection. Never queue commands, approvals,
    // activity or connection status; live observation refreshes independently.
    const page: NexusTranscriptPageWire = {
      viewer,
      events,
      liveEvents,
      has_before: state.hasBefore,
      ...(beforeSynthetic ? { before_synthetic: true } : {}),
      // Always persist page_cuts (even when empty) so restoreKeptSession can
      // distinguish current-format phone caches from pre-legacy caches
      // that lack page_cuts and need a one-time clean PACT reanchor.
      page_cuts: pageCuts,
      head: { root_id: state.pactRootId, revision: state.pactRevision },
      cursors: {
        before: beforeSynthetic ? null : cursor(state.beforeCursor),
        after: cursor(state.afterCursor),
      },
    };
    void phoneWrite(scope.key, page);
  }

  restoreKeptSession(target: string, authority?: NexusSessionLaneAuthority): Promise<void> {
    if (normalizeSessionLaneAuthority(authority)?.node) return Promise.resolve();
    // no kept-cache restore starts while a generation awaits its viewer proof.
    if (this.awaitingGenerationProof !== null) return Promise.resolve();
    const args = this.sessionHistoryArgs(target, authority);
    const status = this.store.getSnapshot().status;
    const sessionId = args.sessionId;
    if (this.sessionLoginPending || this.store.getSnapshot().gatewayOffline || this.store.replacingPublishedAuthority || !args.expectedGatewayUrl || !args.agentId ||
        typeof sessionId !== "string" || !sessionId ||
        (status && (!this.laneSourceCurrent(authority) || status.recordingMode !== "gateway")))
      return Promise.resolve();
    const key = this.sessionLaneKey(target, authority);
    // once Gateway PACT has answered authoritatively for this lane, a
    // cached copy can never seed or overwrite it (even for an empty session).
    if (this.pactAuthoritativeLanes.has(key)) return Promise.resolve();
    const requestedFor = this.store.cacheAuthority;
    // The phone replica cannot furnish cold viewer proof. Wait for the
    // connected status; the mounted pane asks again when it is published.
    if (phoneCacheActive() && requestedFor === undefined) return Promise.resolve();
    const existing = this.keptSessionLoads.get(key);
    if (existing && (requestedFor === undefined || existing.viewer === requestedFor)) return existing.promise;
    const request = ++this.keptReadSequence;
    const start = this.sessionStream.getSnapshot(key).revision;
    const fromHost = () => this.ctx.backend.invoke<NexusTranscriptPageWire | null>("session_transcript_cached", args, { read: true });
    const scope = this.phoneSessionScope(args);
    let fromPhoneCache = false;
    const cached = scope ? phoneRead<NexusTranscriptPageWire>(scope.key).then(page => {
      if (scope.epoch !== this.historySourceEpoch || this.disposed ||
          scope.key !== this.phoneSessionScope(this.sessionHistoryArgs(target, authority))?.key) return null;
      if (!Array.isArray(page?.events) || !Array.isArray(page.liveEvents) ||
          page.viewer?.gatewayUrl !== scope.viewer.gatewayUrl ||
          page.viewer.localOperatorName !== scope.viewer.localOperatorName ||
          page.viewer.localOperatorProject !== scope.viewer.localOperatorProject) return fromHost();
      fromPhoneCache = true;
      return page;
    }) : fromHost();
    const pending: Promise<void> = cached
      .then(page => {
        const source = this.store.getSnapshot().status;
        // nor does one settle while a generation awaits proof.
        if (this.awaitingGenerationProof !== null) return;
        if (this.disposed || this.keptSessionLoads.get(key) !== load || !Array.isArray(page?.events) ||
            (source && (source.gatewayUrl !== args.expectedGatewayUrl || !source.connected ||
              source.recordingMode !== "gateway"))) return;
        const viewer = page.viewer;
        if (!viewer || viewer.gatewayUrl !== args.expectedGatewayUrl ||
            typeof viewer.localOperatorName !== "string" || !viewer.localOperatorName.trim() ||
            typeof viewer.localOperatorProject !== "string" || !viewer.localOperatorProject.trim()) return;
        const proof = viewerAuthorityKey(viewer.gatewayUrl, true, viewer.localOperatorName, viewer.localOperatorProject);
        const known = this.store.cacheAuthority;
        if (known !== undefined && known !== proof) {
          // The first lookup began before status identified the viewer. Its
          // miss cannot consume the one lookup under the confirmed identity.
          if (known !== null && requestedFor === undefined) return this.restoreKeptSession(target, authority);
          return;
        }
        const resolved = this.sessionHistoryArgs(target, authority);
        if (resolved.sessionId !== sessionId || resolved.agentId !== args.agentId) return;
        if (known === undefined && this.retiredColdViewers.has(proof)) return;
        if (this.keptViewer !== null && this.keptViewer !== proof) {
          // An earlier request cannot displace the newer viewer's panes.
          // After a switch, completions already in flight are no longer owned.
          if (known === undefined && request < this.lastAcceptedKeptRead) {
            this.retiredColdViewers.add(proof);
            return;
          }
          if (known === undefined) this.retiredColdViewers.add(this.keptViewer);
          this.clearKeptSessions();
          this.keptSessionLoads.set(key, load);
        }
        this.keptViewer = proof;
        this.lastAcceptedKeptRead = Math.max(request, this.lastAcceptedKeptRead);
        load.viewer = proof;
        if (
          !this.isSessionLaneObserved(key) &&
          (this.evictedClosedTranscriptLanes.has(key) ||
            this.pendingClosedEvictions.has(key))
        ) {
          return;
        }
        this.sessionStream.bindRuntimeSession(key, sessionId);
        const snapshot = this.sessionStream.getSnapshot(key);
        if (this.pactAuthoritativeLanes.has(key) || snapshot.pactRootId || (!page.events.length && !page.liveEvents?.length)) return;
        const live = page.liveEvents ?? [];
        const restoredMeta = transcriptPageMeta(page);
        // Phone caches persisted before page_cuts/before_synthetic existed
        // may hold a stale beforeCursor from an earlier front-trim. Mark them once
        // for a clean direction="before" PACT reanchor; the subsequent savePhoneSession
        // writes page_cuts (even []) so future opens stay warm-incremental.
        const legacyPhoneCache =
          fromPhoneCache &&
          !Array.isArray(page.page_cuts) &&
          page.events.length > 0;
        if (legacyPhoneCache) {
          restoredMeta.beforeCursorSynthetic = true;
          emitChatStreamLog({
            event: "chat.phone_cache.legacy_reanchor_marked",
            level: "info",
            outcome: "held",
            agent: target,
            sessionId,
            summary: "marked legacy phone cache without page_cuts for one-time clean PACT reanchor",
            data: {
              events: page.events.length,
              liveEvents: live.length,
              hasBefore: Boolean(page.has_before),
            },
          });
        }
        this.sessionStream.seed(key, reconcilePactAndLiveRows(page.events, live), snapshot.turnActive, start,
          { ...restoredMeta, liveRowIds: live.map(rowIdentity), markLiveRowsParked: true });
        this.cachedOnlyLanes.add(key);
        if (page.tailRevision) this.observedTailRevisions.set(key, page.tailRevision);
        if (
          this.warmTranscriptLanes.has(key) &&
          !this.isSessionLaneObserved(key)
        ) {
          this.enforceWarmClosedLaneLimit(key);
        }
      }).catch(() => { /* A missing or unreadable display cache is rebuilt from the Gateway. */ });
    const load = { viewer: requestedFor, promise: pending };
    this.keptSessionLoads.set(key, load);
    return pending;
  }

  private hydrateLatestSessionPage(
    target: string,
    authority?: NexusSessionLaneAuthority,
    options?: { rebase?: boolean },
  ): Promise<void> {
    const isRebase = Boolean(options?.rebase);
    if (this.isSessionUnretained(target, authority)) return Promise.resolve();
    const key = this.sessionLaneKey(target, authority);
    const capturedMountEpoch = this.currentObserverMountEpoch(key);
    const isMountEpochCurrent = () =>
      this.currentObserverMountEpoch(key) === capturedMountEpoch;
    const historyReadCurrent = this.captureHistoryRead(target, authority);
    const observer = this.sessionObserverRefs.get(key);
    const remoteNode = normalizeSessionLaneAuthority(authority)?.node;
    const isRemoteLane = Boolean(remoteNode);
    const isOwnerRemoteLane = Boolean(remoteNode && this.isOwnerRemoteNode(remoteNode));
    const skipRemoteHistory = Boolean(remoteNode && !isOwnerRemoteLane);
    // Talk-only remote peer lanes deny recording; Owner remote peer lanes proxy
    // saved history through Gateway (falling back to live observe_tail if the
    // remote node has no recording service).
    const gatewayHistory =
      !skipRemoteHistory && this.store.getSnapshot().status?.recordingMode === "gateway";
    const olderRead = this.sessionPageLoads.get(key);
    if (gatewayHistory && olderRead) return olderRead.promise.then(() =>
      historyReadCurrent() && isMountEpochCurrent()
        ? this.hydrateLatestSessionPage(target, authority)
        : undefined);
    const generation = this.sessionPactGenerations.get(key) ?? 0;
    const existing = this.sessionBootstraps.get(key);
    if (
      existing?.generation === generation &&
      existing.mountEpoch === capturedMountEpoch
    ) {
      return existing.promise;
    }
    if (this.store.replacingPublishedAuthority || this.store.getSnapshot().gatewayOffline) return Promise.resolve();
    const recordingRequest = ++this.sessionRecordingRequest;
    const startRevision = this.sessionStream.getSnapshot(key).revision;
    const activityReadCurrent = this.sessionStream.captureActivityRead(key);
    // Start observe first. Posting is never the operation that wakes this lane;
    // live mutations can arrive while the isolated PACT reader hydrates.
    // An explicit authority that no longer names an exact roster session
    // observes nothing (never by name); its exact history read below stands.
    const observeArgs = this.sessionReadArgs(target, authority);
    const tailRevision = this.observedTailRevisions.get(key);
    const probeToolId = gatewayHistory ? (this.newestSavedTool(key)?.id ?? null) : null;
    const observerEpoch = this.sessionObserverRefs.get(key)?.mountEpoch;
    const initialStreamSnap = this.sessionStream.getSnapshot(key);
    const afterDeliveryEpoch =
      typeof initialStreamSnap.deliveryEpoch === "string" &&
      initialStreamSnap.deliveryEpoch.trim().length > 0
        ? initialStreamSnap.deliveryEpoch.trim()
        : undefined;
    const afterDeliverySeq =
      afterDeliveryEpoch &&
      typeof initialStreamSnap.lastDeliveredSeq === "number" &&
      initialStreamSnap.lastDeliveredSeq > 0
        ? initialStreamSnap.lastDeliveredSeq
        : undefined;
    const deliveryCatchupFromCursor =
      initialStreamSnap.deliveryCursor ?? afterDeliverySeq ?? null;
    const deliveryCatchupStartedAt = Date.now();
    const observe = observeArgs
      ? this.readSessionSource<{
          events: NexusStreamRow[];
          turnActive?: boolean;
          queue?: unknown;
          deliveryEpoch?: string;
          deliveryEvents?: NexusDeliveryStatusEvent[];
          live?: boolean;
          activityLive?: boolean;
          tailRevision?: string;
          tailUnchanged?: boolean;
          tailDelta?: boolean;
          tailOrder?: string[];
          tailAgentSeen?: boolean;
          probedToolId?: string;
          tailHasProbedTool?: boolean;
          streamError?: { closeCode: number | null; closeReason: string | null; count: number } | null;
        }>("observe_tail", { ...observeArgs,
          ...(tailRevision ? { ifTailUnchanged: tailRevision } : {}),
          ...(probeToolId ? { probeToolId } : {}),
          ...(typeof observerEpoch === "number" ? { observerEpoch } : {}),
          ...(afterDeliverySeq !== undefined ? { afterDeliverySeq } : {}),
          ...(afterDeliveryEpoch ? { afterDeliveryEpoch } : {}),
        })
      : Promise.reject(
          new Error("Live session read requires the exact selected agent and runtime session"),
        );
    let anchor: NexusStreamCursor | null = null;
    let wasCachedOnlyLane = false;
    let wasCachedOnlyDesktop = false;
    let needsCleanPactReanchor = false;
    const sync = async () => {
      if (!historyReadCurrent()) throw new Error("Session history source changed");
      const held = this.sessionStream.getSnapshot(key);
      // desktop never trusts a non-authoritative SQLite fallback's
      // afterCursor; always perform a direct PACT replace so PACT wins.
      // on phone, if the cached/held window lost an authentic beforeCursor
      // (front-trimmed without an intermediate page cut, or restored from a legacy
      // phone cache lacking page_cuts), force a clean PACT replace instead of
      // incrementally appending on top of a broken scroll-back edge.
      wasCachedOnlyLane = this.cachedOnlyLanes.has(key);
      wasCachedOnlyDesktop = !phoneCacheActive() && wasCachedOnlyLane;
      // Only force a clean direction="before" reanchor on a cached-only lane
      // (cold reopen from a legacy/synthetic cache) or when the lane has no
      // valid tail afterCursor/pactRevision. On an active live lane with a
      // valid afterCursor, keep warm incremental direction="after" catchup so
      // front-trimmed 300-row chats never loop clean_reanchor_forced or wipe
      // visible rows; scrolling up to loadEarlierSessionPage rebases once if needed.
      const hasValidTailCursor = Boolean(held.afterCursor && held.pactRevision !== null);
      needsCleanPactReanchor = Boolean(
        (wasCachedOnlyLane || !hasValidTailCursor) &&
          (held.beforeCursorSynthetic || (held.hasBefore && !held.beforeCursor)),
      );
      if (needsCleanPactReanchor) {
        const reanchorReason = held.beforeCursorSynthetic
          ? "synthetic_or_legacy_cursor"
          : "missing_before_cursor";
        emitChatStreamLog({
          event: "chat.history.clean_reanchor_forced",
          level: "info",
          outcome: "retry",
          agent: target,
          sessionId: authority?.sessionId,
          summary: `forced clean direction="before" PACT reanchor (${reanchorReason})`,
          data: {
            reason: reanchorReason,
            beforeCursorSynthetic: Boolean(held.beforeCursorSynthetic),
            hasBefore: held.hasBefore,
            hadBeforeCursor: Boolean(held.beforeCursor),
            heldRows: held.rows.size,
            cachedOnly: wasCachedOnlyLane,
            phoneCache: phoneCacheActive(),
          },
        });
      }
      anchor =
        isRebase || wasCachedOnlyDesktop || held.hasAfter || needsCleanPactReanchor
          ? null
          : held.afterCursor;
      const isWarmIncremental = Boolean(anchor && held.pactRevision !== null);
      return this.readSessionHistoryOrRecording(target, authority, {
        syncLatest: true,
        limit: isWarmIncremental
          ? NexusUi.SESSION_CATCHUP_LIMIT
          : NexusUi.INITIAL_SESSION_HEAD_LIMIT,
        ...(isWarmIncremental && anchor
          ? {
              direction: "after",
              anchorRowId: anchor.rowId,
              anchorSeq: held.pactRevision!,
              ...(held.pactRootId ? { anchorRootId: held.pactRootId } : {}),
            }
          : { direction: "before" }),
      });
    };
    const isRemoteRecordingUnavailable = (error: unknown): boolean => {
      const msg = error instanceof Error ? error.message : String(error ?? "");
      return /recording_unavailable|recording service is unavailable|\b503\b/i.test(msg);
    };
    // always read directly from Gateway PACT without serializing behind
    // any local SQLite cache read.
    let remoteRecordingDegraded = false;
    const pact: Promise<NexusTranscriptPageWire> = skipRemoteHistory
      ? Promise.resolve({ events: [] } as NexusTranscriptPageWire)
      : isOwnerRemoteLane
        ? sync().catch((error) => {
            if (isRemoteRecordingUnavailable(error)) {
              remoteRecordingDegraded = true;
              return { events: [] } as NexusTranscriptPageWire;
            }
            throw error;
          })
        : sync();
    const isDisjointSavedTail = (
      cur: ReturnType<NexusSessionStreamStore["getSnapshot"]>,
      pageMeta: NexusTranscriptPageMeta | undefined,
      incoming: readonly NexusStreamRow[],
      isAppend: boolean,
      pageMode: string | undefined,
    ): boolean => {
      if (
        !gatewayHistory ||
        !pageMeta ||
        isAppend ||
        !incoming.length ||
        (anchor !== null && pageMode !== "replace") ||
        !cur.pactRootId ||
        cur.pactRootId !== pageMeta.headRootId
      ) {
        return false;
      }
      if (incoming.some((row) => cur.rows.has(rowIdentity(row)))) return false;
      let maxHeldRev: number | null = null;
      for (const row of cur.rows.values()) {
        const rev = row.evidence?.entry?.revision;
        if (typeof rev === "number" && (maxHeldRev === null || rev > maxHeldRev)) {
          maxHeldRev = rev;
        }
      }
      if (maxHeldRev === null) return false;
      let minIncomingRev: number | null = null;
      for (const row of incoming) {
        const rev = row.evidence?.entry?.revision;
        if (typeof rev === "number" && (minIncomingRev === null || rev < minIncomingRev)) {
          minIncomingRev = rev;
        }
      }
      return minIncomingRev !== null && minIncomingRev > maxHeldRev + 1;
    };
    const isCurrentHydration = () =>
      !this.isSessionUnretained(target, authority) &&
      isMountEpochCurrent() &&
      historyReadCurrent() &&
      (this.sessionPactGenerations.get(key) ?? 0) === generation &&
      this.sessionLaneKey(target, authority) === key;
    // Wait for Promise.allSettled([pact, observe]) so cold/evicted lanes commit
    // reconciled saved + live rows in ONE atomic paint (zero partial-frame flash
    // or cached-then-replaced flip while online).
    const pending = Promise.allSettled([pact, observe])
      .then(async ([pactResult, observeResult]) => {
        if (
          !isCurrentHydration()
        ) {
          return;
        }
        // A failed history read (which pauses polling) ends following: the
        // lane never keeps drawing, or marking, history it can no longer read.
        if (pactResult.status === "rejected") this.stopFollowingSavedHistory(key);
        if (
          (isRemoteLane && observeResult.status === "rejected") ||
          (pactResult.status === "rejected" && observeResult.status === "rejected")
        ) {
          const hadHydrated = this.hydratedSessionLanes.has(key);
          this.hydratedSessionLanes.add(key);
          if (!hadHydrated) this.notifySessionHydration(key);
          throw observeResult.reason ?? (pactResult.status === "rejected" ? pactResult.reason : undefined);
        }
        const durableRows =
          pactResult.status === "fulfilled" ? pactResult.value.events : [];
        // split large transport JSON parse from reconcile + stream seed
        // + React render across a real macrotask boundary (MessageChannel never
        // stalls fake timers in unit tests) so 300-row Codex/Claude switches
        // stay under the 50 ms Long Task budget.
        if (durableRows.length >= 40 && typeof MessageChannel === "function") {
          await new Promise<void>((resolve) => {
            const ch = new MessageChannel();
            ch.port1.onmessage = () => resolve();
            ch.port2.postMessage(undefined);
          });
          if (!isCurrentHydration() || !isMountEpochCurrent() || !historyReadCurrent()) {
            return;
          }
        }
        this.validateEvidenceOverlap(key, durableRows);
        if (pactResult.status === "fulfilled" && !skipRemoteHistory) {
          this.pactAuthoritativeLanes.add(key);
          this.cachedOnlyLanes.delete(key);
        }
        const tailRows =
          observeResult.status === "fulfilled"
            ? observeResult.value.events
            : [];
        // Non-authoritative fallback: only if Gateway PACT failed AND
        // the pane has no rows yet, paint the local cache until PACT recovers.
        if (
          pactResult.status === "rejected" &&
          gatewayHistory &&
          !isRemoteLane &&
          tailRows.length === 0 &&
          this.sessionStream.getSnapshot(key).rows.size === 0
        ) {
          void this.restoreKeptSession(target, authority);
        }
        const rows = reconcilePactAndLiveRows(durableRows, tailRows);
        const current = this.sessionStream.getSnapshot(key);
        const meta = pactResult.status === "fulfilled" ? transcriptPageMeta(pactResult.value) : undefined;
        // Gateway cursors pin snapshots. Keep loaded earlier coverage when the
        // new window overlaps; a disjoint newest window resets to the newest
        // tail page so older pages load on scroll-up without a gap divider.
        const append = pactResult.status === "fulfilled" && pactResult.value.mode === "append";
        if (append && (!anchor || current.pactRootId !== meta?.headRootId ||
            current.afterCursor?.rowId !== anchor.rowId)) {
          // only an anchored request whose same-file cursor another read moved meanwhile
          // lost its place (a re-read fixes it). An unanchored or other-file append is a
          // protocol fault and stays a visible failure.
          const superseded = anchor !== null && Boolean(meta?.headRootId) &&
            current.pactRootId === meta?.headRootId && Boolean(current.afterCursor?.rowId) &&
            current.afterCursor?.rowId !== anchor.rowId;
          throw new Error(superseded ? SUPERSEDED_HISTORY_DELTA
            : "Gateway history delta does not continue the selected lane");
        }
        const replaceCachedWithPact =
          (wasCachedOnlyDesktop || (needsCleanPactReanchor && wasCachedOnlyLane)) &&
          !skipRemoteHistory &&
          !remoteRecordingDegraded &&
          pactResult.status === "fulfilled" &&
          durableRows.length > 0;
        const overlapsCurrent =
          !replaceCachedWithPact &&
          Boolean(meta) &&
          current.pactRootId === meta?.headRootId &&
          (append || durableRows.some((row) => current.rows.has(rowIdentity(row))));
        const tailReset =
          pactResult.status === "fulfilled" &&
          (replaceCachedWithPact ||
            isDisjointSavedTail(
              current,
              meta,
              durableRows,
              append,
              pactResult.value.mode,
            ));
        // Preserve the existing before-edge on incremental append or overlapping
        // non-rebase reads. On a warm incremental append where the lane had a
        // synthetic front-trimmed beforeCursor, keep `current.beforeCursor` /
        // `beforeCursorSynthetic: true` intact instead of replacing it with an
        // append page's missing beforeCursor.
        const canPreserveBeforeEdge =
          !isRebase &&
          !needsCleanPactReanchor &&
          (append ||
            (!current.beforeCursorSynthetic &&
              !(current.hasBefore && !current.beforeCursor))) &&
          (Boolean(current.beforeCursor) || Boolean(current.afterCursor));
        if (
          gatewayHistory &&
          meta &&
          overlapsCurrent &&
          canPreserveBeforeEdge &&
          (append ||
            new Set([...current.rows.keys(), ...rows.map(rowIdentity)]).size <=
              SESSION_STREAM_ROW_LIMIT)
        ) {
          meta.beforeCursor = current.beforeCursor;
          meta.hasBefore = current.hasBefore;
          meta.beforeCursorSynthetic = Boolean(current.beforeCursorSynthetic);
        }
        if (append && meta && !meta.afterCursor) meta.afterCursor = anchor;
        const observedOrder = observeResult.status === "fulfilled" ? observeResult.value.tailOrder : undefined;
        const observeTailUnchanged =
          observeResult.status === "fulfilled" && observeResult.value.tailUnchanged === true;
        // Never blank already-visible session rows when a reload returns
        // an empty synthesized/degraded page alongside an unchanged live tail.
        const preserveExistingOnEmptyReload =
          current.rows.size > 0 &&
          rows.length === 0 &&
          (skipRemoteHistory || remoteRecordingDegraded || observeTailUnchanged);
        const unchanged =
          preserveExistingOnEmptyReload ||
          (append && !rows.length && !observedOrder?.length && meta && current.pactRevision === meta.headRevision &&
            current.hasAfter === meta.hasAfter && current.afterCursor?.rowId === meta.afterCursor?.rowId);
        if (rows.length >= 40 && typeof MessageChannel === "function") {
          await new Promise<void>((resolve) => {
            const ch = new MessageChannel();
            ch.port1.onmessage = () => resolve();
            ch.port2.postMessage(undefined);
          });
          if (!isCurrentHydration() || !isMountEpochCurrent() || !historyReadCurrent()) {
            return;
          }
        }
        const hadHydratedBeforeSeed = this.hydratedSessionLanes.has(key);
        this.hydratedSessionLanes.add(key);
        if (!unchanged) {
          if (pactResult.status === "fulfilled" && !append && current.rows.size > 0) {
            this.orderAuditor.markReload(this.sessionForAgent(target, authority) ?? key);
          }
          const initialTurnActive =
            observeResult.status === "fulfilled" &&
            observeResult.value.activityLive === true &&
            typeof observeResult.value.turnActive === "boolean" &&
            activityReadCurrent() &&
            isMountEpochCurrent()
              ? observeResult.value.turnActive
              : this.sessionStream.getSnapshot(key).turnActive;
          this.sessionStream.seed(
            key,
            rows,
            initialTurnActive,
            startRevision,
            meta
              ? {
                  ...meta,
                  joinsPrevious: append,
                  ...(tailReset ? { tailReset: true } : {}),
                  liveRowIds: tailRows.map(rowIdentity),
                }
              : undefined,
            // Replace the previous canonical window, not uncommitted live facts.
            // A bounded page does not certify that recording caught up; retain
            // live-only rows even when their native generation already settled.
            !isRemoteLane && pactResult.status === "fulfilled" && !gatewayHistory,
            observedOrder,
          );
        }
        if (!hadHydratedBeforeSeed) {
          this.notifySessionHydration(key);
        }
        if (
          gatewayHistory &&
          pactResult.status === "fulfilled" &&
          observeResult.status === "fulfilled" &&
          observeResult.value.live === true &&
          observeResult.value.tailUnchanged !== true &&
          observeResult.value.tailDelta !== true
        ) {
          this.sessionStream.promoteParkedLiveCeilings(
            key,
            {
              rootId: meta?.headRootId ?? current.pactRootId,
              revision: meta?.headRevision ?? current.pactRevision,
            },
            new Set(tailRows.map(rowIdentity)),
          );
        }
        // Acknowledge the live tail only once its rows are installed (or there
        // were none to install); a throw above leaves it unacknowledged.
        if (observeResult.status === "fulfilled" && observeResult.value.tailRevision)
          this.observedTailRevisions.set(key, observeResult.value.tailRevision);
        if (tailRows.length > 0) {
          this.syncLiveSourceSeqFromRows(key, tailRows);
        }
        const observationCurrent = activityReadCurrent();
        const observeActivityLive =
          observeResult.status === "fulfilled" &&
          observeResult.value.activityLive === true;
        if (
          observeResult.status === "fulfilled" &&
          observeActivityLive &&
          typeof observeResult.value.turnActive === "boolean" &&
          observationCurrent &&
          isMountEpochCurrent()
        ) {
          this.sessionStream.apply({
            session: target,
            laneKey: key,
            op: "turn_active",
            turnActive: observeResult.value.turnActive,
            turnEndObserved: false,
            liveTurnObserved: true,
          });
        }
        if (pactResult.status === "fulfilled") {
          this.blockedSessionBeforeCursors.delete(key);
        }
        if (observeResult.status === "fulfilled" && isMountEpochCurrent()) {
          // A reader parked on a repeating stream error keeps its notice across reloads.
          const parked = observeResult.value.streamError;
          this.sessionStream.apply({
            session: target,
            laneKey: key,
            op: "stream_error",
            active: Boolean(parked),
            ...(parked
              ? { closeCode: parked.closeCode, closeReason: parked.closeReason, count: parked.count }
              : {}),
          });
        }
        const queue = normalizeQueueSnapshot(
          target,
          observeResult.status === "fulfilled" && observeActivityLive
            ? observeResult.value.queue
            : null,
        );
        if (queue) {
          this.sessionStream.apply({
            ...queue,
            correlationCurrent:
              queue.sourceGeneration !== undefined &&
              queue.sourceGeneration === this.sessionSourceGeneration,
            laneKey: key,
            observationReadCurrent: observeActivityLive && observationCurrent,
            liveTurnObserved: observeActivityLive,
          });
        }
        // bounded cursor catch-up from Nexus DeliveryStatus events (never recording history).
        const catchupEpoch =
          observeResult.status === "fulfilled" &&
          typeof observeResult.value.deliveryEpoch === "string" &&
          observeResult.value.deliveryEpoch.trim().length > 0
            ? observeResult.value.deliveryEpoch.trim()
            : undefined;
        const preSnap = this.sessionStream.getSnapshot(key);
        const preCursor = {
          epoch: preSnap.deliveryEpoch ?? null,
          seq: preSnap.lastDeliveredSeq ?? null,
          runtimeSessionId: preSnap.runtimeSessionId ?? null,
        };
        // A catch-up that does not move past the cursor is a no-op: skip
        // events this epoch already delivered instead of re-applying them.
        const catchupDeliveries = (
          observeResult.status === "fulfilled" &&
          Array.isArray(observeResult.value.deliveryEvents)
            ? observeResult.value.deliveryEvents
            : []
        ).filter((ev) => {
          if (!ev || typeof ev !== "object") return false;
          const evEpoch = (typeof ev.deliveryEpoch === "string" && ev.deliveryEpoch.trim()) || catchupEpoch;
          const sameEpoch = !evEpoch || !preCursor.epoch || evEpoch === preCursor.epoch;
          return !(
            sameEpoch &&
            typeof ev.deliveredSeq === "number" &&
            Number.isSafeInteger(ev.deliveredSeq) &&
            typeof preCursor.seq === "number" &&
            ev.deliveredSeq <= preCursor.seq
          );
        });
        if (catchupDeliveries.length > 0) {
          const activeGateway = this.store.getSnapshot().status?.gatewayUrl?.trim() || undefined;
          const batchMutations: NexusSessionStreamMutation[] = [];
          for (const rawDelivery of catchupDeliveries) {
            if (!rawDelivery || typeof rawDelivery !== "object") continue;
            const delivery =
              catchupEpoch && !rawDelivery.deliveryEpoch
                ? { ...rawDelivery, deliveryEpoch: catchupEpoch }
                : rawDelivery;
            batchMutations.push({
              session: target,
              laneKey: key,
              gateway: activeGateway,
              agentId: observeArgs?.agentId,
              runtimeSessionId: observeArgs?.sessionId,
              op: "delivery_status",
              delivery,
            });
          }
          if (batchMutations.length > 0) {
            this.sessionStream.applyBatch(batchMutations);
            for (const mutation of batchMutations) {
              this.applyDeliveryStatusSideEffects(key, mutation, preCursor);
            }
            const afterCatchup = this.sessionStream.getSnapshot(key);
            emitChatStreamLog({
              event: "lens.queue.catchup",
              outcome: "ok",
              summary: `Applied ${batchMutations.length} delivery_status catch-up event(s)`,
              sessionId: observeArgs?.sessionId ?? afterCatchup.runtimeSessionId ?? undefined,
              data: {
                from_cursor: deliveryCatchupFromCursor,
                to_cursor: afterCatchup.deliveryCursor ?? afterCatchup.lastDeliveredSeq ?? null,
                rows: batchMutations.length,
                duration_ms: Math.max(0, Date.now() - deliveryCatchupStartedAt),
              },
            });
          }
        } else if (catchupEpoch) {
          this.sessionStream.syncDeliveryEpoch(key, catchupEpoch);
        }
        // Stopgap (updated): a live stream stuck behind the saved history.
        if (gatewayHistory && pactResult.status === "fulfilled") {
          const tail = observeResult.status === "fulfilled" ? observeResult.value : null;
          let liveToolIds: ReadonlySet<string> = new Set();
          let liveUserIds: ReadonlySet<string> = new Set();
          if (tail) {
            const observedToolIds = new Set(
              tailRows
                .filter((row) => typeof row.tool?.id === "string" && row.tool.id)
                .map((row) => row.tool!.id),
            );
            const observedUserIds = new Set(
              tailRows
                .filter((row) => row.role === "operator" && typeof row.messageId === "string" && row.messageId)
                .map((row) => row.messageId as string),
            );
            const prev = this.observedLiveAnchors.get(key);
            if (tail.tailUnchanged && tail.tailRevision && prev?.tailRevision === tail.tailRevision) {
              liveToolIds = prev.toolIds;
              liveUserIds = prev.userIds;
            } else if (tail.tailDelta && tail.tailRevision && prev) {
              const cleared =
                tail.tailAgentSeen === false &&
                observedToolIds.size === 0 &&
                observedUserIds.size === 0;
              liveToolIds = cleared ? observedToolIds : new Set([...prev.toolIds, ...observedToolIds]);
              liveUserIds = cleared ? observedUserIds : new Set([...prev.userIds, ...observedUserIds]);
              this.observedLiveAnchors.set(key, {
                tailRevision: tail.tailRevision,
                toolIds: liveToolIds,
                userIds: liveUserIds,
              });
            } else {
              liveToolIds = observedToolIds;
              liveUserIds = observedUserIds;
              if (tail.tailRevision) {
                this.observedLiveAnchors.set(key, {
                  tailRevision: tail.tailRevision,
                  toolIds: liveToolIds,
                  userIds: liveUserIds,
                });
              } else {
                this.observedLiveAnchors.delete(key);
              }
            }
          } else {
            this.observedLiveAnchors.delete(key);
          }
          const newest = this.newestSavedTool(key);
          const hasNewestTool = newest !== null && (tail?.probedToolId === newest.id
            ? tail.tailHasProbedTool === true
            : liveToolIds.has(newest.id));
          const savedToolRevs = new Map<string, number>();
          const savedInputRevs = new Map<string, number>();
          let maxSavedInputRev: number | null = null;
          for (const row of this.sessionStream.getSnapshot(key).rows.values()) {
            if (!row.evidence) continue;
            const doc = savedHookDocument(row);
            const rev = row.evidence.entry.revision;
            if (doc?.kind === "tool_call" && typeof doc.data.id === "string" && doc.data.id) {
              const prevRev = savedToolRevs.get(doc.data.id);
              if (prevRev === undefined || rev > prevRev) savedToolRevs.set(doc.data.id, rev);
            } else if (doc?.kind === "user_input" && typeof doc.data.clientMessageId === "string" && doc.data.clientMessageId) {
              const prevRev = savedInputRevs.get(doc.data.clientMessageId);
              if (prevRev === undefined || rev > prevRev) savedInputRevs.set(doc.data.clientMessageId, rev);
              if (maxSavedInputRev === null || rev > maxSavedInputRev) maxSavedInputRev = rev;
            }
          }
          let liveHasUnrecordedAnchor = false;
          let maxLiveSavedRev: number | null = null;
          for (const id of liveToolIds) {
            const rev = savedToolRevs.get(id);
            if (rev === undefined) liveHasUnrecordedAnchor = true;
            else if (maxLiveSavedRev === null || rev > maxLiveSavedRev) maxLiveSavedRev = rev;
          }
          for (const id of liveUserIds) {
            const rev = savedInputRevs.get(id);
            if (rev === undefined) liveHasUnrecordedAnchor = true;
            else if (maxLiveSavedRev === null || rev > maxLiveSavedRev) maxLiveSavedRev = rev;
          }
          const livePassedNewest =
            newest !== null &&
            !hasNewestTool &&
            maxLiveSavedRev !== null &&
            maxLiveSavedRev > newest.revision;
          // Positive comparable progress evidence: only treat a connected live
          // stream as superseded when live shares a comparable saved anchor,
          // holds no newer unrecorded anchor, and saved has advanced strictly
          // past live's newest comparable anchor.
          const savedSupersededLive =
            !liveHasUnrecordedAnchor &&
            maxLiveSavedRev !== null &&
            ((newest !== null && !hasNewestTool && newest.revision > maxLiveSavedRev) ||
              (maxSavedInputRev !== null && maxSavedInputRev > maxLiveSavedRev));
          this.followSavedHistory(
            key,
            tail ? tail.live : false,
            newest !== null,
            hasNewestTool || livePassedNewest,
            tail?.tailAgentSeen ?? tailRows.some(row => row.role !== "operator"),
            savedSupersededLive,
            liveHasUnrecordedAnchor,
          );
        }
        // Live observation is usable even when durable history is unavailable,
        // but it is not a successful history read. Keep the retained viewport
        // above and let the visible caller surface this lane's PACT failure.
        if (pactResult.status === "rejected") throw pactResult.reason;
        this.acceptSessionRecordingWarning(
          key,
          pactResult.value,
          recordingRequest,
        );
        const shouldSavePhoneSession =
          gatewayHistory && !isRemoteLane && phoneCacheActive();
        const shouldCacheConversation =
          pactResult.status === "fulfilled" &&
          !skipRemoteHistory &&
          !remoteRecordingDegraded &&
          !preserveExistingOnEmptyReload;
        if (shouldSavePhoneSession) {
          const phoneScope = this.phoneSessionScope(this.sessionHistoryArgs(target, authority));
          if (durableRows.length >= 40 && typeof MessageChannel === "function") {
            await new Promise<void>((resolve) => {
              const ch = new MessageChannel();
              ch.port1.onmessage = () => resolve();
              ch.port2.postMessage(undefined);
            });
          }
          if (!this.disposed) {
            this.savePhoneSession(key, phoneScope);
          }
        }
        if (shouldCacheConversation) {
          if (durableRows.length >= 40 && typeof MessageChannel === "function") {
            const ch = new MessageChannel();
            ch.port1.onmessage = () => {
              if (
                !this.disposed &&
                !this.evictedClosedTranscriptLanes.has(key) &&
                this.sessionStream.getSnapshot(key).rows.size > 0
              ) {
                this.cacheSessionConversation(target, authority);
              }
            };
            ch.port2.postMessage(undefined);
          } else {
            this.cacheSessionConversation(target, authority);
          }
        }
        if (
          observer &&
          observer.count > 0 &&
          this.sessionObserverRefs.get(key) === observer
        ) {
          const wasDegraded = Boolean(
            observer.historyFailureCurrent ||
            observer.transientHistoryRetryAfter !== undefined ||
            observer.transientHistoryRetryTimer !== undefined,
          );
          delete observer.historyFailureCurrent;
          delete observer.transientHistoryRetryAfter;
          delete observer.transientHistoryRetryCount;
          if (observer.transientHistoryRetryTimer !== undefined) {
            clearTimeout(observer.transientHistoryRetryTimer);
            delete observer.transientHistoryRetryTimer;
          }
          if (wasDegraded) {
            emitChatStreamLog({
              event: "chat.lane.recovered",
              level: "info",
              outcome: "ok",
              agent: observer.target,
              sessionId: observer.authority?.sessionId ?? observer.sessionId ?? undefined,
              summary: `chat lane recovered durable history for ${observer.target}`,
              data: { laneKey: key },
            });
          }
        }
        this.staleSourceRetriedLanes.delete(key);
        this.publishSessionHistory(key, null);
      })
      .catch((error) => {
        if (this.isSessionUnretained(target, authority)) return;
        if (!historyReadCurrent()) return;
        if (this.sessionLaneKey(target, authority) !== key) return;
        // A broken mobile hop is not a durable recording failure. The
        // restored transcript lane will request a fresh, source-bound read.
        if (isInterruptedHistoryRead(error)) return;
        if (isStaleSourceRead(error) || isSupersededHistoryDelta(error)) {
          // the read raced a credential/source rotation or moving anchor.
          // Discard its result quietly; queue one push-driven catch-up if still mounted.
          if (isSupersededHistoryDelta(error)) {
            this.pendingTranscriptPushSeq.set(
              key,
              Math.max(this.pendingTranscriptPushSeq.get(key) ?? 0, 0),
            );
          } else if (
            this.awaitingGenerationProof === null &&
            !this.sessionLoginPending &&
            !this.staleSourceRetriedLanes.has(key)
          ) {
            this.staleSourceRetriedLanes.add(key);
            this.pendingTranscriptPushSeq.set(
              key,
              Math.max(this.pendingTranscriptPushSeq.get(key) ?? 0, 0),
            );
          }
          return;
        }
        if (observer && (observer.count <= 0 || this.sessionObserverRefs.get(key) !== observer)) return;
        if ((this.sessionPactGenerations.get(key) ?? 0) === generation) {
          if (observer) {
            if (isTransientHistoryReadError(error)) {
              this.recordTransientHistoryFailure(key, observer, error, "bootstrap");
            } else {
              observer.historyFailureCurrent = historyReadCurrent;
              emitChatStreamLog({
                event: "chat.lane.frozen",
                level: "error",
                outcome: "fail",
                agent: observer.target,
                sessionId: observer.authority?.sessionId ?? observer.sessionId ?? undefined,
                summary: `chat lane frozen on bootstrap (historyFailureCurrent latched) for ${observer.target}`,
                data: { laneKey: key, error: error instanceof Error ? error.message : String(error) },
              });
            }
          }
          this.publishSessionHistory(
            key,
            error instanceof Error ? error.message : String(error),
          );
        }
        throw error;
      })
      .finally(() => {
        if (this.sessionBootstraps.get(key)?.promise === pending) {
          this.sessionBootstraps.delete(key);
          this.retryPendingClosedEviction(key);
          this.flushPendingTranscriptPush(key);
        }
        this.completeChatSwitchMark(key, { cached: false });
      });
    this.sessionBootstraps.set(key, {
      generation,
      mountEpoch: capturedMountEpoch,
      promise: pending,
    });
    return pending;
  }

  refreshSessionDelta(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const refreshMark = startLensPerfMark("refresh", {
      source: "nexus.runtime",
      details: { trigger: "delta" },
    });
    const pending = this.hydrateLatestSessionPage(target, authority);
    this.callerOwnedHistoryFailures.add(pending);
    void pending.then(
      () => {
        refreshMark.finish({ ok: true });
      },
      () => {
        refreshMark.finish({ ok: false });
      },
    );
    return pending;
  }

  loadEarlierSessionPage(
    target: string,
    authority?: NexusSessionLaneAuthority,
    options?: { retriedAfterRebase?: boolean },
  ): Promise<void> {
    if (normalizeSessionLaneAuthority(authority)?.node) {
      return Promise.resolve();
    }
    const key = this.sessionLaneKey(target, authority);
    const historyReadCurrent = this.captureHistoryRead(target, authority);
    const observer = this.sessionObserverRefs.get(key);
    const latestRead = this.sessionBootstraps.get(key);
    if (this.store.getSnapshot().status?.recordingMode === "gateway" && latestRead) {
      this.callerOwnedHistoryFailures.add(latestRead.promise);
      return latestRead.promise.then(() =>
        historyReadCurrent()
          ? this.loadEarlierSessionPage(target, authority, options)
          : undefined,
      );
    }
    const state = this.sessionStream.getSnapshot(key);
    const generation = this.sessionPactGenerations.get(key) ?? 0;
    const isGatewayRecording =
      this.store.getSnapshot().status?.recordingMode === "gateway";
    const syntheticCursorDetected = Boolean(
      state.beforeCursor && isSyntheticGatewayCursor(state.beforeCursor),
    );
    if (
      state.hasBefore &&
      (state.beforeCursorSynthetic === true ||
        !state.beforeCursor ||
        syntheticCursorDetected) &&
      isGatewayRecording
    ) {
      if (syntheticCursorDetected) {
        emitChatStreamLog({
          event: "chat.cursor.invalid_rejected",
          level: "warn",
          outcome: "retry",
          agent: target,
          sessionId: authority?.sessionId,
          summary: `prevented sending synthetic beforeCursor (${state.beforeCursor!.rowId}) to Gateway; rebasing`,
          data: {
            cursorRowId: state.beforeCursor!.rowId,
            cursorSeq: state.beforeCursor!.seq ?? null,
            wasSynthetic: Boolean(state.beforeCursorSynthetic),
            generation,
          },
        });
      }
      return this.rebaseSessionPactCursors(
        target,
        generation,
        authority,
        state.beforeCursorSynthetic || syntheticCursorDetected
          ? "synthetic_before_cursor"
          : "missing_before_cursor",
      );
    }
    const cursor = state.beforeCursor;
    if (!state.hasBefore || !cursor) {
      return Promise.resolve();
    }
    const cursorKey = sessionCursorKey(cursor);
    if (this.blockedSessionBeforeCursors.get(key)?.has(cursorKey)) {
      return Promise.resolve();
    }
    const existing = this.sessionPageLoads.get(key);
    if (existing?.generation === generation && existing.cursor === cursorKey) {
      return existing.promise;
    }
    if (state.loadingBefore) return Promise.resolve();
    const recordingRequest = ++this.sessionRecordingRequest;
    this.sessionStream.setHistoryLoading(key, true);
    const pending = this
      .readSessionHistoryOrRecording(target, authority, {
        anchorRowId: cursor.rowId,
        ...(cursor.seq !== null && cursor.seq !== undefined
          ? { anchorSeq: cursor.seq }
          : {}),
        direction: "before",
        limit: 80,
      })
      .then(async (page) => {
        if (
          !historyReadCurrent() ||
          this.sessionPageLoads.get(key)?.promise !== pending ||
          (this.sessionPactGenerations.get(key) ?? 0) !== generation ||
          this.sessionLaneKey(target, authority) !== key
        ) {
          return;
        }
        const meta = transcriptPageMeta(page);
        this.validateEvidenceOverlap(key, page.events ?? []);
        if (!sessionPageMovesBefore(cursor, page.events ?? [], meta)) {
          const blocked =
            this.blockedSessionBeforeCursors.get(key) ?? new Set();
          blocked.add(cursorKey);
          this.blockedSessionBeforeCursors.set(key, blocked);
          throw new Error(
            `Nexus PACT before cursor did not advance for ${target}`,
          );
        }
        const applied = this.sessionStream.prependPage(
          key,
          page.events ?? [],
          meta,
        );
        if (!applied) {
          await this.rebaseSessionPactCursors(target, generation, authority, "prepend_root_mismatch");
          return;
        }
        this.acceptSessionRecordingWarning(key, page, recordingRequest);
      })
      .catch(async (error) => {
        if (!historyReadCurrent() || this.sessionPageLoads.get(key)?.promise !== pending ||
            (this.sessionPactGenerations.get(key) ?? 0) !== generation) return;
        if (
          (this.sessionPactGenerations.get(key) ?? 0) === generation &&
          isMessageStreamAnchorInvalidation(error)
        ) {
          const blocked =
            this.blockedSessionBeforeCursors.get(key) ?? new Set();
          blocked.add(cursorKey);
          this.blockedSessionBeforeCursors.set(key, blocked);
          this.sessionStream.setHistoryLoading(key, false);
          if (!options?.retriedAfterRebase) {
            emitChatStreamLog({
              event: "chat.cursor.invalid_rejected",
              level: "warn",
              outcome: "retry",
              agent: target,
              sessionId: authority?.sessionId,
              summary: `Gateway rejected beforeCursor (${cursor.rowId}); rebasing and retrying once with fresh cursor`,
              data: {
                cursorRowId: cursor.rowId,
                cursorSeq: cursor.seq ?? null,
                wasSynthetic: Boolean(state.beforeCursorSynthetic),
                generation,
                error: error instanceof Error ? error.message : String(error),
              },
            });
            await this.rebaseSessionPactCursors(
              target,
              generation,
              authority,
              "invalid_cursor",
            );
            if (!historyReadCurrent()) return;
            const rebased = this.sessionStream.getSnapshot(key);
            const nextCursor = rebased.beforeCursor;
            const nextCursorKey = nextCursor ? sessionCursorKey(nextCursor) : null;
            if (
              rebased.hasBefore &&
              nextCursor &&
              !rebased.beforeCursorSynthetic &&
              !isSyntheticGatewayCursor(nextCursor) &&
              nextCursorKey !== cursorKey &&
              !this.blockedSessionBeforeCursors.get(key)?.has(nextCursorKey!)
            ) {
              await this.loadEarlierSessionPage(target, authority, {
                retriedAfterRebase: true,
              });
            }
            return;
          }
          emitChatStreamLog({
            event: "chat.cursor.rebase_retry_failed",
            level: "error",
            outcome: "fail",
            agent: target,
            sessionId: authority?.sessionId,
            summary: `fresh-cursor retry after rebase still rejected by Gateway for ${target}`,
            data: {
              cursorRowId: cursor.rowId,
              cursorSeq: cursor.seq ?? null,
              generation,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
        if (isStaleSourceRead(error) || isInterruptedHistoryRead(error)) {
          // a stale read is discarded quietly; the lane keeps its rows.
          return;
        }
        emitChatStreamLog({
          event: "chat.history.load_before_failed",
          level: "warn",
          outcome: "fail",
          agent: target,
          sessionId: authority?.sessionId,
          summary: `failed to load earlier history for ${target}`,
          data: {
            cursorRowId: cursor.rowId,
            cursorSeq: cursor.seq ?? null,
            generation,
            error: error instanceof Error ? error.message : String(error),
          },
        });
        if (observer && observer.count > 0 && this.sessionObserverRefs.get(key) === observer) {
          observer.historyFailureCurrent = historyReadCurrent;
          this.publishSessionHistory(
            key,
            error instanceof Error ? error.message : String(error),
          );
        }
        throw error;
      })
      .finally(() => {
        if (this.sessionPageLoads.get(key)?.promise === pending) {
          this.sessionPageLoads.delete(key);
          // Loading belongs to this pending read, not its former auth epoch.
          // A stale completion may release its own flag, never a successor's.
          if (!this.disposed) this.sessionStream.setHistoryLoading(key, false);
          this.retryPendingClosedEviction(key);
          this.flushPendingTranscriptPush(key);
        }
      });
    this.sessionPageLoads.set(key, {
      generation,
      cursor: cursorKey,
      promise: pending,
    });
    return pending;
  }

  /**
   * Rebase a rejected message-stream anchor exactly once. Rows remain mounted
   * while the cursor generation is invalidated; the replacement read is a
   * single bounded latest page and must succeed durably before the caller's
   * surface error can clear.
   */
  private rebaseSessionPactCursors(
    target: string,
    failedGeneration: number,
    authority?: NexusSessionLaneAuthority,
    reason = "cursor_rebase",
  ): Promise<void> {
    const key = this.sessionLaneKey(target, authority);
    const currentGeneration = this.sessionPactGenerations.get(key) ?? 0;
    if (currentGeneration !== failedGeneration) {
      const currentLoad = this.sessionBootstraps.get(key);
      return currentLoad?.generation === currentGeneration
        ? currentLoad.promise
        : Promise.resolve();
    }
    const prevSnap = this.sessionStream.getSnapshot(key);
    const nextGeneration = failedGeneration + 1;
    this.sessionPactGenerations.set(key, nextGeneration);
    this.sessionPageLoads.delete(key);
    this.sessionDeltaLoads.delete(key);
    this.blockedSessionBeforeCursors.delete(key);
    emitChatStreamLog({
      event: "chat.cursor.rebase",
      level: "info",
      outcome: "retry",
      agent: target,
      sessionId: authority?.sessionId,
      summary: `rebasing PACT cursors via syncLatest (${reason})`,
      data: {
        reason,
        failedGeneration,
        nextGeneration,
        previousRows: prevSnap.rows.size,
        wasSynthetic: Boolean(prevSnap.beforeCursorSynthetic),
        hadBefore: prevSnap.hasBefore,
      },
    });
    this.sessionStream.invalidatePactCursors(key);
    return this.hydrateLatestSessionPage(target, authority, { rebase: true });
  }

  /**
   * Per mounted lane: since when its live stream has been behind the saved
   * history, for which runtime session. Cleared when the lane is released,
   * on dispose, on a failed history read, and on a runtime session rollover.
   */
  private readonly historyBehindSince = new Map<string, { since: number; runtimeSessionId: string | null }>();

  /** The lane stops following its saved history; its grace period starts over. */
  private stopFollowingSavedHistory(key: string): void {
    this.historyBehindSince.delete(key);
    this.sessionStream.setFollowingHistory(key, false);
  }

  private newestSavedTool(key: string): { id: string; revision: number; ordinal: number } | null {
    let newest: { id: string; revision: number; ordinal: number } | null = null;
    for (const row of this.sessionStream.getSnapshot(key).rows.values()) {
      if (!row.evidence) continue;
      const document = savedHookDocument(row);
      const id = document?.kind === "tool_call" ? document.data.id : undefined;
      if (typeof id !== "string" || !id) continue;
      const { revision, ordinal } = row.evidence.entry;
      if (!newest || revision > newest.revision || (revision === newest.revision && ordinal > newest.ordinal))
        newest = { id, revision, ordinal };
    }
    return newest;
  }

  /**
   * Stopgap (updated): a lane whose live observe stream is
   * stuck behind its saved Gateway history draws that history itself, and
   * returns to live once the stream has reached or passed the history's
   * position.
   *
   * Position: the newest saved tool call (its id is the live toolCallId).
   * Behind: the live rows do not show it (even if the stream is still
   * connected and saw earlier agent rows) or the stream is down; without a
   * saved tool call, only a down stream counts. Following starts after
   * HISTORY_FOLLOW_AFTER_MS behind and ends only when the stream shows (or has
   * passed) the newest saved tool call and is not down.
   */
  private followSavedHistory(
    key: string,
    live: boolean | undefined,
    hasSavedTool: boolean,
    hasNewest: boolean,
    liveAgent: boolean,
    savedSupersededLive: boolean,
    liveHasUnrecordedAnchor: boolean,
  ): void {
    const state = this.sessionStream.getSnapshot(key);
    const down = live === false;
    const lagging = hasSavedTool
      ? (!hasNewest && (down || (!liveAgent && !liveHasUnrecordedAnchor))) || savedSupersededLive
      : down || savedSupersededLive;
    const now = Date.now();
    const recorded = this.historyBehindSince.get(key);
    // Another runtime session's clock never counts for this one.
    const current = recorded?.runtimeSessionId === state.runtimeSessionId ? recorded : undefined;
    if (!lagging) this.historyBehindSince.delete(key);
    else if (!current) this.historyBehindSince.set(key, { since: now, runtimeSessionId: state.runtimeSessionId });
    if (!this.sessionStream.followingHistory(key)) {
      const since = this.historyBehindSince.get(key)?.since;
      if (since !== undefined && now - since >= HISTORY_FOLLOW_AFTER_MS)
        this.sessionStream.setFollowingHistory(key, true);
      return;
    }
    const caughtUp =
      !down &&
      !savedSupersededLive &&
      (liveHasUnrecordedAnchor || (hasSavedTool ? hasNewest : live === true));
    if (caughtUp) this.stopFollowingSavedHistory(key);
  }

  /** Whether the lane is drawing its saved history (its live stream is stuck). */
  sessionFollowingHistory(key: string): boolean {
    return this.sessionStream.followingHistory(key);
  }

  /**
   * The saved history drawn as the lane's rows while it is followed: agent
   * text, tool calls (start and completion merged into one row per tool call,
   * keyed by its first record) and user inputs, in record order. Turn ends and
   * other saved records draw nothing; the stuck live rows are not drawn, so no
   * row appears twice.
   */
  private historyFollowRows(
    target: string,
    me: string,
    authority: NexusSessionLaneAuthority | undefined,
    events: readonly NexusStreamRow[],
    breaks: ReadonlySet<string> = new Set(),
    unresolved?: (row: NexusStreamRow) => HistoryRow,
    liveAnchors?: ReadonlyMap<string, LiveAnchor>,
    savedEntriesByAnchor?: Map<string, SavedAnchorEntry[]>,
    interruptedUserInputs?: Map<string, string>,
  ): HistoryRow[] {
    const member = this.memberForAgent(target, authority);
    const sessionId = this.sessionForAgent(target, authority);
    const rows: HistoryRow[] = [];
    const tools = new Map<string, HistoryRow>();
    const textItems = new Map<string, HistoryRow>();
    const textItemMeta = new Map<HistoryRow, SavedTextItemMeta>();
    const rowAnchorMeta = new Map<HistoryRow, SavedAnchorEntry>();
    const savedTextItemCounts = new Map<string, number>();
    const userInputsByClientId = new Map<string, HistoryRow>();
    const openCompactionsByKey = new Map<string, HistoryRow>();
    const openKeyedCompactionsInWindow = new Set<string>();
    const terminatedCompactionKeys = new Set<string>();
    const openLegacyCompactionsBySource = new Map<string, HistoryRow>();
    const legacyLinkedKeyedCompactions = new Map<
      string,
      { row: HistoryRow; legacySource: string | null }
    >();
    let openUnkeyed: { kind: "text" | "thinking"; row: HistoryRow } | null = null;
    let finalText: HistoryRow | undefined;
    let finalTool: HistoryRow | undefined;
    let lastUnansweredUserInput: HistoryRow | undefined;
    // An unread stretch of history before a record marks the next drawn row
    // (the record itself may draw nothing, such as a turn end).
    let gapPending = false;
    const push = (row: HistoryRow) => {
      if (gapPending) row.gapBefore = true;
      gapPending = false;
      rows.push(row);
    };
    const indexSavedAnchorKey = (anchorKey: string, entry: SavedAnchorEntry) => {
      if (!savedEntriesByAnchor) return;
      const list = savedEntriesByAnchor.get(anchorKey);
      if (list) {
        if (!list.includes(entry)) list.push(entry);
      } else {
        savedEntriesByAnchor.set(anchorKey, [entry]);
      }
    };
    const recordSavedAnchor = (
      eventIndex: number,
      anchor: string | null,
      docKind: string,
      row: HistoryRow,
      occ: { occurrenceId: string | null; hasExplicitOccurrence: boolean },
      extraAnchors?: readonly string[],
    ) => {
      if (!savedEntriesByAnchor) return;
      const occAnchor = occ.occurrenceId
        ? anchorTupleKey("occurrence", docKind, occ.occurrenceId)
        : null;
      if (!anchor && !occAnchor && !extraAnchors?.length) return;
      const entry: SavedAnchorEntry = {
        index: eventIndex,
        docKind,
        row,
        occurrenceId: occ.occurrenceId,
        hasExplicitOccurrence: occ.hasExplicitOccurrence,
        occurrenceConflict: false,
      };
      rowAnchorMeta.set(row, entry);
      if (anchor) indexSavedAnchorKey(anchor, entry);
      if (occAnchor) indexSavedAnchorKey(occAnchor, entry);
      if (extraAnchors) {
        for (const extra of extraAnchors) {
          if (extra) indexSavedAnchorKey(extra, entry);
        }
      }
    };
    let endedText: HistoryRow | undefined;
    const updateSavedAnchor = (
      row: HistoryRow,
      occ: { occurrenceId: string | null; hasExplicitOccurrence: boolean },
    ) => {
      const entry = rowAnchorMeta.get(row);
      if (!entry) return;
      const prevOcc = entry.occurrenceId;
      mergeSavedProducerOccurrence(entry, occ);
      if (!entry.occurrenceConflict && entry.occurrenceId && entry.occurrenceId !== prevOcc) {
        indexSavedAnchorKey(
          anchorTupleKey("occurrence", entry.docKind, entry.occurrenceId),
          entry,
        );
      }
    };
    const legacyDeliveryTs = new Map<string, number>();
    for (const ev of events) {
      if (!ev.evidence) continue;
      const doc = savedHookDocument(ev);
      if (doc?.kind !== "delivery_status") continue;
      const cid = typeof doc.data.clientMessageId === "string" ? doc.data.clientMessageId.trim() : "";
      if (!cid || legacyDeliveryTs.has(cid)) continue;
      const tsMs = extractLegacyDataTsMs(doc.data);
      if (tsMs > 0) legacyDeliveryTs.set(cid, tsMs);
    }
    for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
      const event = events[eventIndex]!;
      if (!event.evidence) continue;
      const eventKey = observeEventKey(event);
      if (breaks.has(rowIdentity(event))) {
        finalText = undefined;
        finalTool = undefined;
        textItems.clear();
        openUnkeyed = null;
        // Unkeyed legacy compaction markers cannot be safely correlated across an unread gap.
        openLegacyCompactionsBySource.clear();
        openKeyedCompactionsInWindow.clear();
        legacyLinkedKeyedCompactions.clear();
        if (rows.length > 0) gapPending = true;
      }
      const document = savedHookDocument(event);
      if (!document) {
        openUnkeyed = null;
        if (unresolved) {
          const row = unresolved(event);
          push({
            ...row,
            rowSource: "pact",
            when: row.when > 0 ? row.when : pactRowWhenMs(event, undefined, legacyDeliveryTs),
          });
        }
        continue;
      }
      const { kind, data } = document;
      const pactOrder = pactOrderFromStreamRow(event);
      const base = {
        key: eventKey,
        rowSource: "pact" as const,
        ...(pactOrder ? { order: pactOrder, pactOrder } : {}),
        messageId: null,
        sessionId,
        when: pactRowWhenMs(event, data, legacyDeliveryTs),
        summary: null,
        model: null,
      };
      const agentFields = {
        author: member?.name ?? target,
        authorKind: member?.agent ?? "other",
        mine: false,
        presence: member?.presence ?? null,
        currentWork: member?.currentWork ?? null,
      };
      if (
        (kind === "thinking" && data.status === "compaction") ||
        kind === "compaction"
      ) {
        let rawPhase: string;
        let rawOpId: string | null;
        if (kind === "compaction") {
          if (typeof data.operationId !== "string" || !data.operationId ||
              (data.phase !== "started" && data.phase !== "ended" && data.phase !== "cleared")) continue;
          rawPhase = data.phase;
          rawOpId = data.operationId;
        } else {
          rawPhase = typeof data.phase === "string" ? data.phase.trim().toLowerCase() : "";
          rawOpId =
            typeof data.operationId === "string" && data.operationId.trim()
              ? data.operationId.trim()
              : typeof data.operation_id === "string" && data.operation_id.trim()
                ? data.operation_id.trim()
                : null;
        }
        const source =
          typeof data.source === "string" && data.source.trim()
            ? data.source.trim()
            : null;
        const trigger =
          data.trigger === "auto" || data.trigger === "manual"
            ? data.trigger
            : null;
        const rawClientMessageId =
          typeof data.clientMessageId === "string"
            ? data.clientMessageId
            : typeof data.client_message_id === "string"
              ? data.client_message_id
              : typeof data.requestId === "string"
                ? data.requestId
                : typeof data.request_id === "string"
                  ? data.request_id
                  : "";
        const compactionClientMessageId =
          rawClientMessageId.trim() && rawClientMessageId.trim().length <= 256
            ? rawClientMessageId.trim()
            : null;
        const startedAt =
          typeof data.startedAt === "number" && Number.isFinite(data.startedAt)
            ? Math.trunc(data.startedAt)
            : typeof data.started_at === "number" && Number.isFinite(data.started_at)
              ? Math.trunc(data.started_at)
              : event.when > 0
                ? event.when
                : null;
        const endedAt =
          typeof data.endedAt === "number" && Number.isFinite(data.endedAt)
            ? Math.trunc(data.endedAt)
            : typeof data.ended_at === "number" && Number.isFinite(data.ended_at)
              ? Math.trunc(data.ended_at)
              : event.when > 0
                ? event.when
                : null;
        const explicitDurationMs =
          typeof data.durationMs === "number" && Number.isFinite(data.durationMs) && data.durationMs >= 0
            ? Math.trunc(data.durationMs)
            : typeof data.duration_ms === "number" && Number.isFinite(data.duration_ms) && data.duration_ms >= 0
              ? Math.trunc(data.duration_ms)
              : null;
        const correlationKey = rawOpId ? JSON.stringify([source ?? "", rawOpId]) : null;
        const legacySourceKey = source ?? "";
        const sourcesCompatible = (a: string | null | undefined, b: string | null | undefined): boolean =>
          !a || !b || a === b;
        const triggersCompatible = (a: string | null | undefined, b: string | null | undefined): boolean =>
          !a || !b || a === b;
        const findLinkedLegacyCompaction = (): {
          correlationKey: string;
          row: HistoryRow;
        } | null => {
          for (const [k, entry] of legacyLinkedKeyedCompactions) {
            if (
              openCompactionsByKey.get(k) === entry.row &&
              entry.row.compaction?.phase === "started" &&
              sourcesCompatible(entry.legacySource, source) &&
              sourcesCompatible(entry.row.compaction.source, source) &&
              triggersCompatible(entry.row.compaction.trigger, trigger)
            ) {
              return { correlationKey: k, row: entry.row };
            }
          }
          return null;
        };
        if (rawPhase === "pre" || rawPhase === "started") {
          if (correlationKey && terminatedCompactionKeys.has(correlationKey)) {
            continue;
          }
          let existingOpen = correlationKey
            ? openCompactionsByKey.get(correlationKey)
            : openLegacyCompactionsBySource.get(legacySourceKey);
          // coalesce an unkeyed legacy thinking/compaction "pre" record and
          // a canonical keyed kind="compaction" "started" record for the same
          // compaction within the same contiguous history window rather than
          // stacking two "Compacting…" pills.
          let upgradedLegacyKey: string | null = null;
          let matchedKeyedCorrelationKey: string | null = null;
          if (!existingOpen && correlationKey !== null) {
            for (const [legKey, legRow] of openLegacyCompactionsBySource) {
              if (
                legRow.compaction?.phase === "started" &&
                sourcesCompatible(legRow.compaction.source, source) &&
                triggersCompatible(legRow.compaction.trigger, trigger)
              ) {
                existingOpen = legRow;
                upgradedLegacyKey = legKey;
                break;
              }
            }
          } else if (!existingOpen && correlationKey === null) {
            for (const [keyedKey, keyedRow] of openCompactionsByKey) {
              if (
                openKeyedCompactionsInWindow.has(keyedKey) &&
                keyedRow.compaction?.phase === "started" &&
                sourcesCompatible(keyedRow.compaction.source, source) &&
                triggersCompatible(keyedRow.compaction.trigger, trigger)
              ) {
                existingOpen = keyedRow;
                matchedKeyedCorrelationKey = keyedKey;
                break;
              }
            }
          }
          const sameLegacyEpisode =
            correlationKey !== null ||
            !existingOpen?.compaction?.trigger ||
            !trigger ||
            existingOpen.compaction.trigger === trigger;
          if (existingOpen?.compaction && sameLegacyEpisode) {
            existingOpen.compaction = {
              ...existingOpen.compaction,
              ...(rawOpId ? { operationId: rawOpId } : {}),
              ...(source ? { source } : {}),
              trigger: trigger ?? existingOpen.compaction.trigger ?? null,
              ...(compactionClientMessageId
                ? { clientMessageId: compactionClientMessageId }
                : existingOpen.compaction.clientMessageId
                  ? { clientMessageId: existingOpen.compaction.clientMessageId }
                  : {}),
              ...(existingOpen.compaction.startedAt != null
                ? { startedAt: existingOpen.compaction.startedAt }
                : startedAt !== null
                  ? { startedAt }
                  : {}),
            };
            if (upgradedLegacyKey !== null && correlationKey !== null) {
              openLegacyCompactionsBySource.delete(upgradedLegacyKey);
              openCompactionsByKey.set(correlationKey, existingOpen);
              openKeyedCompactionsInWindow.add(correlationKey);
              legacyLinkedKeyedCompactions.set(correlationKey, {
                row: existingOpen,
                legacySource: upgradedLegacyKey || null,
              });
            } else if (matchedKeyedCorrelationKey !== null) {
              legacyLinkedKeyedCompactions.set(matchedKeyedCorrelationKey, {
                row: existingOpen,
                legacySource: source,
              });
            }
            continue;
          }
          const episode: NexusCompactionEpisode = {
            operationId: rawOpId ?? base.key,
            phase: "started",
            ...(source ? { source } : {}),
            ...(trigger ? { trigger } : {}),
            ...(compactionClientMessageId ? { clientMessageId: compactionClientMessageId } : {}),
            ...(startedAt !== null ? { startedAt } : {}),
          };
          const row: HistoryRow = {
            ...base,
            ...agentFields,
            body: "",
            tool: null,
            channel: "compaction",
            compaction: episode,
          };
          if (correlationKey) {
            openCompactionsByKey.set(correlationKey, row);
            openKeyedCompactionsInWindow.add(correlationKey);
          } else {
            openLegacyCompactionsBySource.set(legacySourceKey, row);
          }
          push(row);
        } else if (
          rawPhase === "cleared" ||
          rawPhase === "cancelled" ||
          rawPhase === "unknown" ||
          rawPhase === "expired" ||
          rawPhase === "retired"
        ) {
          if (correlationKey) {
            terminatedCompactionKeys.add(correlationKey);
          }
          const linked =
            correlationKey === null && !openLegacyCompactionsBySource.has(legacySourceKey)
              ? findLinkedLegacyCompaction()
              : null;
          const existing = correlationKey
            ? openCompactionsByKey.get(correlationKey)
            : openLegacyCompactionsBySource.get(legacySourceKey) ?? linked?.row;
          if (
            existing &&
            (correlationKey !== null ||
              linked !== null ||
              !existing.compaction?.trigger ||
              !trigger ||
              existing.compaction.trigger === trigger)
          ) {
            if (correlationKey) {
              openCompactionsByKey.delete(correlationKey);
              openKeyedCompactionsInWindow.delete(correlationKey);
              legacyLinkedKeyedCompactions.delete(correlationKey);
            } else if (linked) {
              openCompactionsByKey.delete(linked.correlationKey);
              openKeyedCompactionsInWindow.delete(linked.correlationKey);
              legacyLinkedKeyedCompactions.delete(linked.correlationKey);
              terminatedCompactionKeys.add(linked.correlationKey);
            } else {
              openLegacyCompactionsBySource.delete(legacySourceKey);
            }
            const index = rows.indexOf(existing);
            if (index >= 0) {
              rows.splice(index, 1);
              if (existing.gapBefore) {
                // Keep the unread-history divider at the exact boundary where the
                // removed marker stood: attach it to the already-drawn row now at
                // `index`, or defer to `gapPending` only if no row follows it yet.
                if (index < rows.length) {
                  if (index > 0) rows[index]!.gapBefore = true;
                } else if (rows.length > 0) {
                  gapPending = true;
                }
              }
            }
          }
        } else if (rawPhase === "post" || rawPhase === "ended") {
          if (correlationKey && terminatedCompactionKeys.has(correlationKey)) {
            continue;
          }
          const linked =
            correlationKey === null && !openLegacyCompactionsBySource.has(legacySourceKey)
              ? findLinkedLegacyCompaction()
              : null;
          const existing = correlationKey
            ? openCompactionsByKey.get(correlationKey)
            : openLegacyCompactionsBySource.get(legacySourceKey) ?? linked?.row;
          if (!existing || !existing.compaction) {
            // Unmatched completion fails closed: never fabricate a compacted row.
            continue;
          }
          if (
            correlationKey === null &&
            linked === null &&
            existing.compaction.trigger &&
            trigger &&
            existing.compaction.trigger !== trigger
          ) {
            // Unkeyed legacy completion with a different trigger never ends another episode.
            continue;
          }
          const prev = existing.compaction;
          const resolvedStart = prev.startedAt ?? null;
          const resolvedEnd = endedAt;
          const durationMs =
            explicitDurationMs ??
            (resolvedStart !== null && resolvedEnd !== null && resolvedEnd >= resolvedStart
              ? resolvedEnd - resolvedStart
              : null);
          existing.compaction = {
            ...prev,
            phase: "ended",
            trigger: trigger ?? prev.trigger ?? null,
            ...(compactionClientMessageId
              ? { clientMessageId: compactionClientMessageId }
              : prev.clientMessageId
                ? { clientMessageId: prev.clientMessageId }
                : {}),
            ...(resolvedEnd !== null ? { endedAt: resolvedEnd } : {}),
            ...(durationMs !== null ? { durationMs } : {}),
          };
          if (correlationKey) {
            openCompactionsByKey.delete(correlationKey);
            openKeyedCompactionsInWindow.delete(correlationKey);
            legacyLinkedKeyedCompactions.delete(correlationKey);
            terminatedCompactionKeys.add(correlationKey);
          } else if (linked) {
            openCompactionsByKey.delete(linked.correlationKey);
            openKeyedCompactionsInWindow.delete(linked.correlationKey);
            legacyLinkedKeyedCompactions.delete(linked.correlationKey);
            terminatedCompactionKeys.add(linked.correlationKey);
          } else {
            openLegacyCompactionsBySource.delete(legacySourceKey);
          }
        }
        continue;
      }
      if ((kind === "text" || kind === "thinking") && typeof data.text === "string") {
        if (kind === "thinking" && !unresolved) {
          // Channel switch: a thinking block closes an open unkeyed text block
          // even when thinking rows themselves are omitted (followingHistory).
          openUnkeyed = null;
          continue;
        }
        const rawItemId = savedHookItemId(data);
        if (rawItemId !== null) {
          openUnkeyed = null;
          const itemKey = `${kind}\u0000${rawItemId}`;
          const existing = textItems.get(itemKey);
          if (existing) {
            const entry = rowAnchorMeta.get(existing);
            if (entry && endedText === existing && kind === "text" && data.text.length) {
              entry.lateTextOffset = existing.body.length;
              endedText = undefined;
            }
            if (entry && data.text.length) (entry.blockStarts ??= []).push(existing.body.length);
            existing.body += data.text;
            if (existing.when <= 0 && event.when > 0) existing.when = event.when;
            const chunkOcc = savedProducerOccurrenceId(event, data);
            if (kind === "text") {
              const meta = textItemMeta.get(existing);
              if (meta) mergeSavedProducerOccurrence(meta, chunkOcc);
            }
            updateSavedAnchor(existing, chunkOcc);
            continue;
          }
          const nativeMessageId =
            (typeof data.uuid === "string" && data.uuid.trim()) ||
            rawItemId ||
            null;
          const nativeTurnId =
            (typeof data.turnId === "string" && data.turnId.trim()) ||
            (typeof data.turn_id === "string" && data.turn_id.trim()) ||
            (typeof event.turnId === "string" && event.turnId.trim()) ||
            null;
          const row: HistoryRow = {
            ...base,
            ...agentFields,
            ...(nativeMessageId ? { nativeMessageId } : {}),
            ...(nativeTurnId ? { nativeTurnId } : {}),
            body: data.text,
            tool: null,
            ...(kind === "thinking" ? { channel: "reasoning" as const } : {}),
          };
          textItems.set(itemKey, row);
          const occ = savedProducerOccurrenceId(event, data);
          if (kind === "text") {
            textItemMeta.set(row, {
              itemId: rawItemId,
              occurrenceId: occ.occurrenceId,
              hasExplicitOccurrence: occ.hasExplicitOccurrence,
              occurrenceConflict: false,
            });
            savedTextItemCounts.set(
              rawItemId,
              (savedTextItemCounts.get(rawItemId) ?? 0) + 1,
            );
            finalText = row;
            finalTool = undefined;
            if (data.text.length > 0) lastUnansweredUserInput = undefined;
          }
          recordSavedAnchor(
            eventIndex,
            anchorTupleKey(kind, rawItemId),
            kind,
            row,
            occ,
          );
          push(row);
          continue;
        }
        if (openUnkeyed && openUnkeyed.kind === kind) {
          openUnkeyed.row.body += data.text;
          if (openUnkeyed.row.when <= 0 && event.when > 0) {
            openUnkeyed.row.when = event.when;
          }
          updateSavedAnchor(openUnkeyed.row, savedProducerOccurrenceId(event, data));
          continue;
        }
        const row: HistoryRow = {
          ...base,
          ...agentFields,
          body: data.text,
          tool: null,
          ...(kind === "thinking" ? { channel: "reasoning" as const } : {}),
        };
        openUnkeyed = { kind, row };
        if (kind === "text") {
          finalText = row;
          finalTool = undefined;
          if (data.text.length > 0) lastUnansweredUserInput = undefined;
        }
        recordSavedAnchor(
          eventIndex,
          null,
          kind,
          row,
          savedProducerOccurrenceId(event, data),
        );
        push(row);
      } else if (kind === "user_input" && typeof data.text === "string") {
        const splitId = splitReplyAroundPrompt(events, eventIndex, breaks);
        const splitKey = splitId && `text\u0000${splitId}`;
        const continuing = splitKey ? textItems.get(splitKey) : undefined;
        textItems.clear();
        if (splitKey && continuing) textItems.set(splitKey, continuing);
        finalText = continuing;
        finalTool = undefined;
        openUnkeyed = null;
        const rawClientMessageId =
          typeof data.clientMessageId === "string"
            ? data.clientMessageId
            : typeof data.client_message_id === "string"
              ? data.client_message_id
              : "";
        const clientMessageId = rawClientMessageId.trim();
        // A reloaded hook can carry only the producer message ID. Keep it
        // for display correlation, without treating it as a delivery receipt.
        const messageId = clientMessageId ? null : stableProducerId(data.messageId ?? data.message_id);
        const nativeUserMessageId =
          (typeof data.uuid === "string" && data.uuid.trim()) ||
          stableProducerId(data.messageId ?? data.message_id ?? data.itemId ?? data.item_id) ||
          null;
        const nativeUserTurnId =
          (typeof data.turnId === "string" && data.turnId.trim()) ||
          (typeof data.turn_id === "string" && data.turn_id.trim()) ||
          (typeof event.turnId === "string" && event.turnId.trim()) ||
          null;
        const row: HistoryRow = {
          ...base,
          messageId,
          ...(nativeUserMessageId ? { nativeMessageId: nativeUserMessageId } : {}),
          ...(nativeUserTurnId ? { nativeTurnId: nativeUserTurnId } : {}),
          ...(clientMessageId ? { clientMessageId } : {}),
          author: me,
          authorKind: "human",
          mine: true,
          presence: null,
          currentWork: null,
          body: data.text,
          tool: null,
        };
        lastUnansweredUserInput = row;
        if (clientMessageId) {
          userInputsByClientId.set(clientMessageId, row);
        }
        const docMessageId = stableProducerId(data.messageId ?? data.message_id);
        const extraUserAnchors =
          clientMessageId && docMessageId && docMessageId !== clientMessageId
            ? [anchorTupleKey("user_input", docMessageId)]
            : undefined;
        const userAnchorId = clientMessageId || messageId;
        recordSavedAnchor(
          eventIndex,
          userAnchorId ? anchorTupleKey("user_input", userAnchorId) : null,
          kind,
          row,
          savedProducerOccurrenceId(event, data),
          extraUserAnchors,
        );
        push(row);
      } else if (kind === "turn_end") {
        if (isInterruptedTurnEndData(data)) {
          const rawTurnEndCid =
            typeof data.clientMessageId === "string"
              ? data.clientMessageId
              : typeof data.client_message_id === "string"
                ? data.client_message_id
                : "";
          const turnEndCid = rawTurnEndCid.trim();
          const reason = interruptedTurnEndReason(data);
          if (turnEndCid) {
            interruptedUserInputs?.set(turnEndCid, reason);
            const matched = userInputsByClientId.get(turnEndCid);
            if (matched) {
              matched.deliveryStatus = "not_delivered";
              matched.deliveryReason = reason;
            }
          } else if (!finalText && !finalTool && lastUnansweredUserInput) {
            lastUnansweredUserInput.deliveryStatus = "not_delivered";
            lastUnansweredUserInput.deliveryReason = reason;
          }
        }
        endedText = finalText;
        if (finalText) finalText.recordedTurnEnded = true;
        else if (finalTool) finalTool.recordedTurnEnded = true;
        finalText = undefined;
        finalTool = undefined;
        lastUnansweredUserInput = undefined;
        openUnkeyed = null;
      } else if (kind === "tool_call" && typeof data.id === "string" && data.id) {
        lastUnansweredUserInput = undefined;
        const existing = tools.get(data.id);
        const previous = existing?.tool;
        const input = data.input == null ? undefined
          : typeof data.input === "string" ? data.input : JSON.stringify(data.input);
        const tool = {
          id: data.id,
          name: typeof data.tool === "string" && data.tool ? data.tool : previous?.name ?? "tool",
          status: typeof data.status === "string" ? data.status : previous?.status ?? "unknown",
          args: input ?? previous?.args ?? "",
          result: typeof data.content === "string" ? data.content : previous?.result ?? "",
        };
        if (existing) {
          existing.tool = tool;
          updateSavedAnchor(existing, savedProducerOccurrenceId(event, data));
          continue;
        }
        // Only a brand-new tool call closes an open unkeyed text/thinking block;
        // updates/completions for an existing tool call never split it.
        openUnkeyed = null;
        const row: HistoryRow = { ...base, ...agentFields, body: "", tool };
        tools.set(data.id, row);
        finalTool = row;
        const toolAnchorId = data.id.trim();
        recordSavedAnchor(
          eventIndex,
          toolAnchorId ? anchorTupleKey("tool_call", toolAnchorId) : null,
          kind,
          row,
          savedProducerOccurrenceId(event, data),
        );
        push(row);
      } else if (isTransparentHookDocument(kind, data)) {
        if (unresolved) push(unresolved(event));
      } else {
        openUnkeyed = null;
        if (unresolved) push(unresolved(event));
      }
    }
    if (liveAnchors?.size) {
      for (const [row, meta] of textItemMeta) {
        if (meta.occurrenceConflict) continue;
        if ((savedTextItemCounts.get(meta.itemId) ?? 0) !== 1) continue;
        const anchor = liveAnchors.get(meta.itemId);
        if (!anchor || !anchor.settled) continue;
        if (meta.hasExplicitOccurrence && meta.occurrenceId !== anchor.occurrenceId) {
          continue;
        }
        if (
          meta.occurrenceId &&
          anchor.occurrenceId &&
          meta.occurrenceId !== anchor.occurrenceId
        ) {
          continue;
        }
        if (normalizeSettledBody(row.body) !== normalizeSettledBody(anchor.text)) {
          continue;
        }
        row.messageId = anchor.messageId;
        row.projection = "live-aggregate";
        row.markdownSettled = true;
      }
    }
    return rows;
  }

  sessionConversationRows(
    target: string,
    me = this.identityName(),
    authority?: NexusSessionLaneAuthority,
  ): readonly HistoryRow[] {
    const key = this.sessionLaneKey(target, authority);
    const state = this.sessionStream.getSnapshot(key);
    const compactPrompts = this.compactPrompts.get(key);
    const sessionId = authority?.sessionId ?? null;
    const canMemoize =
      !compactPrompts?.size &&
      state.queueCommands.size === 0 &&
      !this.apiErrorAutoContinue.getNotice(key);
    if (canMemoize) {
      const cached = this.sessionConversationRowsCache.get(key);
      if (
        cached &&
        cached.state === state &&
        cached.target === target &&
        cached.me === me &&
        cached.sessionId === sessionId
      ) {
        // Promote active lane to MRU so the currently viewed chat never loses its working set.
        this.sessionConversationRowsCache.delete(key);
        this.sessionConversationRowsCache.set(key, cached);
        return cached.rows;
      }
    }
    const result = this.computeSessionConversationRows(
      key,
      state,
      compactPrompts,
      target,
      me,
      authority,
    );
    if (canMemoize) {
      this.sessionConversationRowsCache.delete(key);
      while (
        this.sessionConversationRowsCache.size >=
        NexusUi.SESSION_CONVERSATION_ROWS_CACHE_CAPACITY
      ) {
        const oldest = this.sessionConversationRowsCache.keys().next().value;
        if (oldest === undefined) break;
        this.sessionConversationRowsCache.delete(oldest);
      }
      this.sessionConversationRowsCache.set(key, {
        state,
        target,
        me,
        sessionId,
        rows: result,
      });
    }
    return result;
  }

  private computeSessionConversationRows(
    key: string,
    state: ReturnType<NexusSessionStreamStore["getSnapshot"]>,
    compactPrompts: Map<string, DispatchedCompactPrompt> | undefined,
    target: string,
    me: string,
    authority?: NexusSessionLaneAuthority,
  ): readonly HistoryRow[] {
    const rows = [...state.rows.values()];
    const events = compactPrompts?.size ? rows.filter((event) => {
      const input = operatorInput(event);
      if (!input?.clientMessageId) return true;
      const prompt = compactPrompts.get(input.clientMessageId);
      return !prompt || prompt.rejected || prompt.text !== input.text;
    }) : rows;
    // Saved rows after an unread stretch of history: one divider each, drawn
    // between the windows, never a seamless run of old and new rows.
    const breaks = this.sessionStream.historyBreaks(key);
    const isLiveRowIncomplete = (row: NexusStreamRow): boolean =>
      row.settled === false || state.openRowIds.has(rowIdentity(row));
    if (state.followingHistory) {
      const liveAnchors = new Map<string, LiveAnchor>();
      const blockedIds = new Set<string>();
      for (const event of events) {
        if (
          event.evidence ||
          event.tool ||
          event.role === "operator" ||
          event.channel === "reasoning" ||
          event.channel === "compaction" ||
          event.channel === "command"
        ) {
          continue;
        }
        const id = liveProducerId(event);
        if (!id) continue;
        if (isLiveRowIncomplete(event) || blockedIds.has(id) || liveAnchors.has(id)) {
          blockedIds.add(id);
          liveAnchors.delete(id);
          continue;
        }
        const settled = isRowMarkdownSettled(state, rowIdentity(event));
        liveAnchors.set(id, {
          messageId: id,
          occurrenceId: nonEmptyIdentity(event.occurrenceId),
          text: event.text,
          settled,
        });
      }
      const interruptedByPact = new Map<string, string>();
      return orderConversationRows(
        this.withAutoContinueNotice(
          key,
          authority?.sessionId ?? null,
          this.withAcceptedSentPrompts(
            key,
            me,
            authority,
            state,
            annotateInterruptedUserRows(
              foldBareCompactBubbles(
                this.historyFollowRows(
                  target,
                  me,
                  authority,
                  events,
                  breaks,
                  undefined,
                  liveAnchors,
                  undefined,
                  interruptedByPact,
                ),
              ),
              state.queueCommands,
              (commandId) => this.sessionStream.isQueueCommandDismissed(key, commandId),
              interruptedByPact,
              state.interruptedPrompts,
              state.resolvedInterruptedPrompts,
              state.resolvedInterruptedReplacements,
            ),
          ),
        ),
      );
    }
    const saved = events.filter(event => event.evidence);
    const live = events.filter(event => !event.evidence);
    if (!saved.some(event => savedHookDocument(event))) {
      return orderConversationRows(
        this.withAutoContinueNotice(
          key,
          authority?.sessionId ?? null,
          this.withAcceptedSentPrompts(
            key,
            me,
            authority,
            state,
            annotateInterruptedUserRows(
              foldBareCompactBubbles(
                dedupeCompactionHistoryRows(
                  events.map(event => this.conversationRow(target, me, authority, state, event, breaks.has(rowIdentity(event)))),
                ),
              ),
              state.queueCommands,
              (commandId) => this.sessionStream.isQueueCommandDismissed(key, commandId),
              undefined,
              state.interruptedPrompts,
              state.resolvedInterruptedPrompts,
              state.resolvedInterruptedReplacements,
            ),
          ),
        ),
      );
    }
    // Anchor live and saved rows strictly by producer-stamped stable ID or exact
    // shared occurrenceId across all four renderable item kinds (user_input, text,
    // thinking, tool_call). Never merge or suppress by text overlap.
    const liveAnchorKeys = (row: NexusStreamRow): string[] => {
      if (row.channel === "compaction") return [];
      const keys: string[] = [];
      let kind: "tool_call" | "user_input" | "thinking" | "text";
      if (row.tool?.id) {
        kind = "tool_call";
        keys.push(anchorTupleKey("tool_call", row.tool.id));
      } else if (row.role === "operator") {
        kind = "user_input";
        const mid = liveProducerId(row);
        if (mid) keys.push(anchorTupleKey("user_input", mid));
      } else if (row.channel === "reasoning") {
        kind = "thinking";
        const id = liveProducerId(row);
        if (id) keys.push(anchorTupleKey("thinking", id));
      } else {
        kind = "text";
        const id = liveProducerId(row);
        if (id) keys.push(anchorTupleKey("text", id));
      }
      const occ = liveOccurrenceId(row);
      if (occ && !occ.startsWith("nexus-hook:")) {
        keys.push(anchorTupleKey("occurrence", kind, occ));
      }
      return keys;
    };

    const raw = (event: NexusStreamRow) =>
      this.conversationRow(target, me, authority, state, event, breaks.has(rowIdentity(event)));

    const savedEntriesByAnchor = new Map<string, SavedAnchorEntry[]>();
    const interruptedByPact = new Map<string, string>();
    const projection = this.historyFollowRows(
      target,
      me,
      authority,
      saved,
      breaks,
      raw,
      undefined,
      savedEntriesByAnchor,
      interruptedByPact,
    );
    const byKey = new Map(projection.map(row => [row.key, row]));

    const liveIndicesByAnchor = new Map<string, number[]>();
    live.forEach((row, index) => {
      for (const anchor of liveAnchorKeys(row)) {
        const list = liveIndicesByAnchor.get(anchor);
        if (list) {
          if (!list.includes(index)) list.push(index);
        } else {
          liveIndicesByAnchor.set(anchor, [index]);
        }
      }
    });
    // A Stop can close the live bracket between two MessageDisplay deltas.
    // The recording still has one keyed item. Keep the first live key and
    // let the ordinary saved-body merge supply the rest, without inheriting
    // Markdown settlement from the shorter first bracket. Never alter the store.
    const splitAnchors = new Map<number, number>();
    for (const [anchor, indices] of liveIndicesByAnchor) {
      if (indices.length !== 2 || indices[1] !== indices[0]! + 1) continue;
      const entries = savedEntriesByAnchor.get(anchor);
      const entry = entries?.length === 1 ? entries[0] : undefined;
      if (!entry?.lateTextOffset || entry.occurrenceId || entry.occurrenceConflict ||
          entry.hasExplicitOccurrence || entry.docKind !== "text") continue;
      const first = live[indices[0]!]!;
      const last = live[indices[1]!]!;
      if (first.role !== "agent" || last.role !== "agent" || first.channel || last.channel ||
          isLiveRowIncomplete(first) || breaks.has(rowIdentity(last)) || !last.text ||
          first.text.length !== entry.lateTextOffset || first.text + last.text !== entry.row.body) continue;
      splitAnchors.set(indices[0]!, entry.index);
    }
    const findExactSavedMatch = (
      anchor: string,
      liveRow: NexusStreamRow,
    ): number | undefined => {
      const savedEntries = savedEntriesByAnchor.get(anchor);
      const liveIndices = liveIndicesByAnchor.get(anchor);
      if (!savedEntries?.length || !liveIndices?.length) return undefined;
      const liveOcc = liveOccurrenceId(liveRow);
      const hasSharedOccurrence = (entry: SavedAnchorEntry): boolean =>
        !entry.occurrenceConflict &&
        entry.occurrenceId !== null &&
        liveOcc !== null &&
        entry.occurrenceId === liveOcc;
      const occurrenceMatches = (entry: SavedAnchorEntry): boolean => {
        if (entry.occurrenceConflict) return false;
        if (entry.hasExplicitOccurrence && entry.occurrenceId !== liveOcc) {
          // A reconnect can seed an occurrence for a settled reply whose
          // live producer did not yet supply one. Require exact evidence
          // on the unique producer anchor and defer to any occurrence peer.
          return liveOcc === null && entry.occurrenceId !== null &&
            entry.docKind === "text" && liveRow.role === "agent" &&
            savedEntries.length === 1 && liveIndices.length === 1 &&
            !liveIndicesByAnchor.has(anchorTupleKey("occurrence", "text", entry.occurrenceId)) &&
            liveRow.settled === true && !isLiveRowIncomplete(liveRow) &&
            Number.isFinite(liveRow.when) && liveRow.when > 0 && liveRow.when === entry.row.when &&
            (!liveRow.turnId || !entry.row.nativeTurnId || liveRow.turnId === entry.row.nativeTurnId) &&
            liveRow.text.trim().length > 0 && liveRow.text === entry.row.body;
        }
        if (entry.occurrenceId && liveOcc && entry.occurrenceId !== liveOcc) return false;
        return true;
      };
      const bodyCompatible = (entry: SavedAnchorEntry): boolean => {
        if (liveRow.tool || entry.docKind === "tool_call" || entry.docKind === "user_input") {
          return true;
        }
        return areTextBodiesOccurrenceCompatible(
          entry.row.body,
          liveRow.text,
          isLiveRowIncomplete(liveRow),
          hasSharedOccurrence(entry),
        );
      };
      if (savedEntries.length === 1 && liveIndices.length === 1) {
        const entry = savedEntries[0]!;
        return occurrenceMatches(entry) && bodyCompatible(entry)
          ? entry.index
          : undefined;
      }
      // Reused producer ID across multiple occurrences: only match if positive
      // shared occurrenceId uniquely identifies both sides.
      if (!liveOcc) return undefined;
      const liveWithSameOcc = liveIndices.filter(
        (idx) => liveOccurrenceId(live[idx]!) === liveOcc,
      );
      if (liveWithSameOcc.length !== 1) return undefined;
      const savedWithSameOcc = savedEntries.filter(
        (entry) => !entry.occurrenceConflict && entry.occurrenceId === liveOcc,
      );
      if (savedWithSameOcc.length !== 1) return undefined;
      const matched = savedWithSameOcc[0]!;
      return bodyCompatible(matched) ? matched.index : undefined;
    };
    // Single ordering pipeline via `deliveryOrder.ts` (`orderConversationRows`).
    // Match every live row to its PACT record by exact producer anchor (never suppressing
    // PACT on out-of-order live arrival), stamp each row with one unified `order` key
    // (proxy -> transcript -> pact -> arrival), and delegate all placement to `orderConversationRows`.
    const matchedLiveBySaved = new Map<number, number>();
    const matchedLiveIndices = new Set<number>();
    const continuations = new Set<number>();
    live.forEach((row, index) => {
      if (continuations.has(index)) return;
      const split = splitAnchors.get(index);
      if (split !== undefined) {
        if (!matchedLiveBySaved.has(split)) {
          matchedLiveBySaved.set(split, index);
          matchedLiveIndices.add(index);
          continuations.add(index + 1);
        }
        return;
      }
      for (const anchor of liveAnchorKeys(row)) {
        const at = findExactSavedMatch(anchor, row);
        if (at !== undefined && !matchedLiveBySaved.has(at)) {
          matchedLiveBySaved.set(at, index);
          matchedLiveIndices.add(index);
          break;
        }
      }
    });
    // A Claude item can hold several text blocks. PACT records every block
    // under the one itemId, while the live stream names the second and later
    // blocks "<itemId>#<n>" (or repeats the bare itemId). Neither has an
    // occurrence the saved side shares, so the exact match above leaves both
    // copies on screen. Pair a settled live block with a saved block of the
    // same item only by equal body, or drop it when the saved item row
    // already draws that text as one or more whole saved blocks.
    live.forEach((row, index) => {
      if (matchedLiveIndices.has(index) || continuations.has(index)) return;
      if (row.tool || row.role === "operator" || row.channel || isLiveRowIncomplete(row)) return;
      const id = liveProducerId(row);
      const text = normalizeSettledBody(row.text);
      if (!id || !text) return;
      const entries = (savedEntriesByAnchor.get(anchorTupleKey("text", id.replace(/#\d+$/, ""))) ?? [])
        .filter((entry) => entry.docKind === "text" && !entry.occurrenceConflict &&
          !entry.hasExplicitOccurrence && entry.occurrenceId === null);
      for (const entry of entries) {
        if (matchedLiveBySaved.has(entry.index) || normalizeSettledBody(entry.row.body) !== text) continue;
        matchedLiveBySaved.set(entry.index, index);
        matchedLiveIndices.add(index);
        return;
      }
      const holdsWholeBlocks = (entry: SavedAnchorEntry): boolean => {
        const body = entry.row.body;
        const cuts = [0, ...(entry.blockStarts ?? []), body.length];
        for (let from = 0; from < cuts.length - 1; from++) {
          for (let to = from + 1; to < cuts.length; to++) {
            if (normalizeSettledBody(body.slice(cuts[from], cuts[to])) === text) return true;
          }
        }
        return false;
      };
      if (entries.some(holdsWholeBlocks)) continuations.add(index);
    });
    const deliveryOrderForClientId = (clientMessageId: string | null | undefined) => {
      const cid = typeof clientMessageId === "string" ? clientMessageId.trim() : "";
      return cid ? extractNormalizedOrderKey(state.deliveryEvents.get(cid)) : undefined;
    };
    const mergeSavedAndLiveRow = (
      savedEvent: NexusStreamRow,
      savedRow: HistoryRow | undefined,
      liveRow: NexusStreamRow,
    ): HistoryRow => {
      const liveProjected = raw(liveRow);
      const pactOrder = savedRow?.pactOrder ?? pactOrderFromStreamRow(savedEvent);
      const mergedClientMessageId =
        liveProjected.clientMessageId ?? savedRow?.clientMessageId ?? undefined;
      const primaryOrder =
        (liveProjected.order?.kind === "proxy" || liveProjected.order?.kind === "transcript"
          ? liveProjected.order
          : undefined) ?? deliveryOrderForClientId(mergedClientMessageId);
      const resolvedOrder: NexusRowOrder | undefined = primaryOrder ?? pactOrder ?? liveProjected.order;
      const liveIncomplete = isLiveRowIncomplete(liveRow);
      const preferSavedBody =
        savedRow !== undefined &&
        !liveRow.tool &&
        (savedRow.body.length > liveRow.text.length ||
          (!liveIncomplete && savedRow.body.length >= liveRow.text.length));
      const savedTextMatchesLive =
        savedRow !== undefined && savedRow.body === liveProjected.body;
      const savedNormalizedMatchesLive =
        savedRow !== undefined &&
        normalizeSettledBody(savedRow.body) ===
          normalizeSettledBody(liveProjected.body);
      const settledViaAnchor =
        !liveIncomplete &&
        savedRow !== undefined &&
        (savedRow.markdownSettled === true ||
          (liveProjected.markdownSettled === true &&
            savedNormalizedMatchesLive));
      const preserveRecordedTurnEnded =
        !liveIncomplete &&
        savedRow?.recordedTurnEnded === true &&
        (Boolean(liveRow.tool) || savedNormalizedMatchesLive);
      const mergedDelivery =
        savedRow?.deliveryStatus === "not_delivered"
          ? {
              deliveryStatus: "not_delivered" as const,
              ...(savedRow.deliveryReason
                ? { deliveryReason: savedRow.deliveryReason }
                : {}),
            }
          : {};
      const mergedTool =
        liveProjected.tool &&
        savedRow?.tool &&
        liveProjected.tool.status === "running" &&
        (savedRow.tool.status === "done" || savedRow.tool.status === "error")
          ? {
              ...liveProjected.tool,
              status: savedRow.tool.status,
              ...(savedRow.tool.args && !liveProjected.tool.args
                ? { args: savedRow.tool.args }
                : {}),
              ...(savedRow.tool.result &&
              savedRow.tool.result.length >= liveProjected.tool.result.length
                ? { result: savedRow.tool.result }
                : {}),
            }
          : undefined;
      const orderFields = {
        rowSource: "pact" as const,
        ...(resolvedOrder ? { order: resolvedOrder } : {}),
        ...(pactOrder ? { pactOrder } : {}),
      };
      // The saved PACT row carries the message's own recorded createdAt. The
      // live observe row's time is when this Lens process observed the frame
      // (the Gateway's AG-UI frames carry no timestamp), so a reconnect or
      // restart replay would stamp every replayed row with the reload time.
      const mergedWhen =
        savedRow !== undefined && Number.isFinite(savedRow.when) && savedRow.when > 0
          ? savedRow.when
          : liveProjected.when;
      if (preferSavedBody) {
        return {
          ...liveProjected,
          ...orderFields,
          ...(mergedClientMessageId ? { clientMessageId: mergedClientMessageId } : {}),
          ...mergedDelivery,
          body: savedRow.body,
          ...(savedRow.recordedTurnEnded ? { recordedTurnEnded: true } : {}),
          markdownSettled: savedTextMatchesLive
            ? liveProjected.markdownSettled
            : settledViaAnchor
              ? true
              : undefined,
          when: mergedWhen,
        };
      }
      if (preserveRecordedTurnEnded) {
        return {
          ...liveProjected,
          ...orderFields,
          ...(mergedClientMessageId ? { clientMessageId: mergedClientMessageId } : {}),
          ...mergedDelivery,
          ...(mergedTool ? { tool: mergedTool } : {}),
          when: mergedWhen,
          recordedTurnEnded: true,
        };
      }
      return {
        ...liveProjected,
        ...orderFields,
        ...(mergedClientMessageId ? { clientMessageId: mergedClientMessageId } : {}),
        ...mergedDelivery,
        ...(mergedTool ? { tool: mergedTool } : {}),
        when: mergedWhen,
      };
    };

    const isHiddenEvidenceRow = (row: HistoryRow): boolean =>
      Boolean(row.evidence) || row.authorKind === "evidence";
    const stripGap = (row: HistoryRow): HistoryRow => {
      if (!row.gapBefore) return row;
      const { gapBefore: _removed, ...rest } = row;
      return rest;
    };
    const isCeilingBeforeSaved = (
      ceiling: NexusLiveSavedCeiling | undefined,
      savedMeta: { rootId: string | null; revision: number } | null,
    ): boolean =>
      ceiling !== undefined &&
      savedMeta !== null &&
      savedMeta.rootId !== null &&
      (ceiling.rootId === null ||
        (ceiling.rootId === savedMeta.rootId &&
          ceiling.revision !== null &&
          savedMeta.revision > ceiling.revision));

    let carriedGap = false;
    let carriedGapWhen: number | null = null;
    let carriedGapSaved: { rootId: string | null; revision: number } | null = null;
    const recordCarriedGap = (
      when: number,
      savedMeta: { rootId: string | null; revision: number },
    ): void => {
      if (!carriedGap) {
        carriedGap = true;
        carriedGapWhen = when > 0 ? when : null;
        carriedGapSaved = savedMeta.rootId !== null ? savedMeta : null;
      } else {
        if (carriedGapWhen === null && when > 0) carriedGapWhen = when;
        if (carriedGapSaved === null && savedMeta.rootId !== null) carriedGapSaved = savedMeta;
      }
    };

    const savedRows: HistoryRow[] = [];
    const matchedRowKeyByLiveIndex = new Map<number, string>();
    for (let i = 0; i < saved.length; i++) {
      const savedEvent = saved[i]!;
      const projected = byKey.get(observeEventKey(savedEvent));
      const hasBreak =
        breaks.has(rowIdentity(savedEvent)) || Boolean(projected?.gapBefore);
      const savedMeta = {
        rootId: savedEvent.evidence?.nativeVersion?.fileIdentity ?? null,
        revision: savedEvent.evidence?.entry?.revision ?? 0,
      };
      if (!projected) {
        if (hasBreak) recordCarriedGap(savedEvent.when, savedMeta);
        continue;
      }
      if (isHiddenEvidenceRow(projected)) {
        if (hasBreak) recordCarriedGap(savedEvent.when, savedMeta);
        savedRows.push(stripGap(projected));
        continue;
      }
      const matchedLiveIdx = matchedLiveBySaved.get(i);
      let baseProjected: HistoryRow;
      if (matchedLiveIdx !== undefined) {
        baseProjected = mergeSavedAndLiveRow(savedEvent, projected, live[matchedLiveIdx]!);
        matchedRowKeyByLiveIndex.set(matchedLiveIdx, baseProjected.key);
      } else {
        const deliveryOrder = deliveryOrderForClientId(projected.clientMessageId);
        baseProjected = deliveryOrder
          ? { ...projected, order: deliveryOrder, ...(projected.pactOrder ? { pactOrder: projected.pactOrder } : {}) }
          : projected;
      }
      const row =
        carriedGap || hasBreak
          ? baseProjected.gapBefore
            ? baseProjected
            : { ...baseProjected, gapBefore: true }
          : baseProjected;
      carriedGap = false;
      carriedGapWhen = null;
      carriedGapSaved = null;
      savedRows.push(row);
    }

    const queueOrderForRow = (row: HistoryRow): { createdAt: number; sequence: number } | null => {
      if (!state.queueCommands.size) return null;
      const cid = row.clientMessageId?.trim() || "";
      const mid = typeof row.messageId === "string" ? row.messageId.trim() : "";
      if (!cid && !mid) return null;
      for (const cmd of state.queueCommands.values()) {
        if (
          (cid && (cmd.clientMessageId === cid || cmd.commandId === cid)) ||
          (mid && (cmd.clientMessageId === mid || cmd.commandId === mid))
        ) {
          return {
            createdAt: typeof cmd.createdAt === "number" ? cmd.createdAt : 0,
            sequence: typeof cmd.sequence === "number" ? cmd.sequence : 0,
          };
        }
      }
      return null;
    };

    const savedIndexByRowKey = new Map<string, number>();
    const savedRowByKey = new Map<string, HistoryRow>();
    for (let i = 0; i < savedRows.length; i++) {
      const row = savedRows[i]!;
      savedIndexByRowKey.set(row.key, i);
      savedRowByKey.set(row.key, row);
    }

    const unmatchedLiveRows: HistoryRow[] = [];
    let lastMatchedKey: string | null = null;
    for (let j = 0; j < live.length; j++) {
      if (continuations.has(j)) continue;
      if (matchedLiveIndices.has(j)) {
        lastMatchedKey = matchedRowKeyByLiveIndex.get(j) ?? lastMatchedKey;
        continue;
      }
      const liveEvent = live[j]!;
      const projected = raw(liveEvent);
      const ceiling = state.liveSavedCeilings.get(rowIdentity(liveEvent));
      let nextRow = projected;
      if (projected.order?.kind !== "proxy" && projected.order?.kind !== "transcript") {
        const queueOrd = queueOrderForRow(projected);
        // Pick the matched successor `k > j` with the EARLIEST `savedRows` index,
        // not blindly the first `k > j` in `live`. A long-running tool call that
        // started earlier in `live` but completed later in PACT must not pull all
        // preceding unmatched live rows into the middle of `savedRows`.
        const nextMatchedKey = (() => {
          let bestKey: string | null = null;
          let bestSavedIdx = Number.POSITIVE_INFINITY;
          for (let k = j + 1; k < live.length; k++) {
            if (!matchedLiveIndices.has(k)) continue;
            const candidateKey = matchedRowKeyByLiveIndex.get(k) ?? null;
            if (!candidateKey) continue;
            const candidateIdx =
              savedIndexByRowKey.get(candidateKey) ?? Number.POSITIVE_INFINITY;
            if (candidateIdx < bestSavedIdx) {
              bestSavedIdx = candidateIdx;
              bestKey = candidateKey;
            }
          }
          return bestKey;
        })();
        // Never let a settled historical live row borrow a much newer (>60s)
        // `afterAnchors` tail neighbor when real epoch timestamps prove it is
        // strictly older than that anchor.
        const lastMatchedRow = lastMatchedKey
          ? savedRowByKey.get(lastMatchedKey)
          : undefined;
        const staleAfterAnchor =
          !isLiveRowIncomplete(liveEvent) &&
          projected.when >= 1_000_000_000_000 &&
          typeof lastMatchedRow?.when === "number" &&
          lastMatchedRow.when >= 1_000_000_000_000 &&
          projected.when + 60_000 < lastMatchedRow.when;
        nextRow = {
          ...projected,
          order: {
            kind: "arrival",
            tsMs: projected.when > 0 ? projected.when : 0,
            ...(ceiling ? { beforePact: ceiling } : {}),
            ...(queueOrd?.createdAt ? { queueCreatedAt: queueOrd.createdAt } : {}),
            ...(queueOrd?.sequence ? { queueSequence: queueOrd.sequence } : {}),
            ...(nextMatchedKey && !ceiling ? { beforeAnchor: nextMatchedKey } : {}),
            ...(lastMatchedKey && !ceiling && !staleAfterAnchor
              ? { afterAnchors: [lastMatchedKey] }
              : {}),
            placeByOrder: true,
          },
        };
      }
      if (
        carriedGap &&
        !isHiddenEvidenceRow(nextRow) &&
        !isCeilingBeforeSaved(ceiling, carriedGapSaved) &&
        !(nextRow.when > 0 && carriedGapWhen !== null && nextRow.when < carriedGapWhen)
      ) {
        nextRow = nextRow.gapBefore ? nextRow : { ...nextRow, gapBefore: true };
        carriedGap = false;
        carriedGapWhen = null;
        carriedGapSaved = null;
      }
      unmatchedLiveRows.push(nextRow);
    }

    const result = orderConversationRows([...savedRows, ...unmatchedLiveRows]);
    return orderConversationRows(
      this.withAutoContinueNotice(
        key,
        authority?.sessionId ?? null,
        this.withAcceptedSentPrompts(
          key,
          me,
          authority,
          state,
          annotateInterruptedUserRows(
            foldBareCompactBubbles(dedupeCompactionHistoryRows(result)),
            state.queueCommands,
            (commandId) => this.sessionStream.isQueueCommandDismissed(key, commandId),
            interruptedByPact,
            state.interruptedPrompts,
            state.resolvedInterruptedPrompts,
            state.resolvedInterruptedReplacements,
          ),
        ),
      ),
    );
  }

  /**
   * Show prompts that Nexus has already accepted (returned a commandId/receipt)
   * directly in the conversation as sent messages until the transcript echoes
   * them, so leaving the Dispatching list never hides Operator's sent message.
   */
  private withAcceptedSentPrompts(
    key: string,
    me: string,
    authority: NexusSessionLaneAuthority | undefined,
    state: ReturnType<NexusSessionStreamStore["getSnapshot"]>,
    rows: HistoryRow[],
  ): HistoryRow[] {
    rows = collapsePromptReplays(rows);
    if (!state.queueCommands.size) return rows;
    const compactPrompts = this.compactPrompts.get(key);
    const renderedClientIds = new Set<string>();
    const renderedMineTexts: Array<{ key: string; text: string; when: number }> = [];
    for (const row of rows) {
      const renderedId = row.clientMessageId?.trim() || (row.mine ? stableProducerId(row.messageId) : null);
      if (renderedId) renderedClientIds.add(renderedId);
      if (row.mine && row.body.trim()) {
        renderedMineTexts.push({ key: row.key, text: row.body.trim(), when: row.when });
      }
    }
    const oldestLoadedWhen = rows.length > 0 ? rows[0]!.when : 0;
    const extra: HistoryRow[] = [];
    for (const command of state.queueCommands.values()) {
      if (command.state !== "completed") {
        continue;
      }
      if (command.nativeQueued === true) {
        const sub = command.clientMessageId
          ? state.nativeSubmissions.get(command.clientMessageId)
          : undefined;
        if (sub?.commandId !== command.commandId || sub.text !== command.text) {
          continue;
        }
      }
      if (
        command.deliveryEvidence === "ack_pending_uncertain" ||
        command.deliveryEvidence === "terminal_uncertain"
      ) {
        continue;
      }
      const text = command.text.trim();
      if (!text) continue;
      const cid = command.clientMessageId?.trim() || "";
      const local = cid
        ? this.localSavingCommands.get(`${key}\0${cid}`)
        : undefined;
      if (!local) continue;
      if (
        oldestLoadedWhen > 0 &&
        command.createdAt > 0 &&
        command.createdAt < oldestLoadedWhen
      ) {
        continue;
      }
      if (cid && state.resolvedInterruptedReplacements.has(cid)) continue;
      if (
        cid &&
        compactPrompts?.get(cid)?.text === command.text
      ) {
        continue;
      }
      if (
        this.sessionStream.isQueueCommandDismissed(
          key,
          command.localProjectionId ?? command.commandId,
        )
      ) {
        continue;
      }
      if (cid && renderedClientIds.has(cid)) continue;
      if (
        renderedMineTexts.some(
          (entry) =>
            !local.baselineEventKeys.has(entry.key) &&
            entry.text === text &&
            (command.createdAt <= 0 || entry.when >= command.createdAt),
        )
      ) {
        continue;
      }
      const deliveryOrder = cid
        ? extractNormalizedOrderKey(state.deliveryEvents.get(cid))
        : undefined;
      const when = deliveryOrder?.tsMs ?? (command.createdAt || Date.now());
      extra.push({
        key: `nexus-sent:${command.commandId}`,
        ...(cid ? { clientMessageId: cid } : {}),
        order: deliveryOrder ?? {
          kind: "arrival",
          tsMs: when,
          placeByOrder: true,
        },
        author: me || this.identityName() || "me",
        authorKind: "human",
        sessionId: command.sessionId ?? authority?.sessionId ?? null,
        mine: true,
        when,
        body: command.text,
      });
    }
    if (!extra.length) return rows;
    return orderConversationRows([...rows, ...extra]);
  }

  private static readonly AUTO_CONTINUE_STORAGE_KEY = "lens.nexus.autoContinueOverrides.v1";

  private readAutoContinueOverrides(): Record<string, boolean> {
    if (typeof window === "undefined" || !window.localStorage) return {};
    try {
      const raw = window.localStorage.getItem(NexusUi.AUTO_CONTINUE_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, boolean>)
        : {};
    } catch {
      return {};
    }
  }

  /** Per-agent auto-continue setting (ON by default). */
  isAutoContinueEnabled(agentKey: string): boolean {
    const normalized = agentKey.trim().toLowerCase();
    if (!normalized) return true;
    const overrides = this.readAutoContinueOverrides();
    return overrides[normalized] ?? true;
  }

  setAutoContinueEnabled(agentKey: string, enabled: boolean, laneKey?: string): void {
    const normalized = agentKey.trim().toLowerCase();
    if (!normalized) return;
    const overrides = this.readAutoContinueOverrides();
    if (enabled) {
      delete overrides[normalized];
    } else {
      overrides[normalized] = false;
      if (laneKey) {
        this.apiErrorAutoContinue.cancelLane(laneKey);
      }
    }
    if (typeof window !== "undefined" && window.localStorage) {
      try {
        window.localStorage.setItem(
          NexusUi.AUTO_CONTINUE_STORAGE_KEY,
          JSON.stringify(overrides),
        );
      } catch {
        // Ignore storage quota / private mode errors.
      }
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("lens:nexus-auto-continue-changed", {
          detail: { agentKey: normalized, enabled },
        }),
      );
    }
  }

  private withAutoContinueNotice(
    key: string,
    sessionId: string | null,
    rows: HistoryRow[],
  ): HistoryRow[] {
    const notice = this.apiErrorAutoContinue.getNotice(key);
    if (!notice) return rows;
    return [
      ...rows,
      {
        key: notice.id,
        author: "auto-continue",
        authorKind: "system",
        sessionId,
        body: notice.text,
        when: notice.when,
        mine: true,
      },
    ];
  }

  /** link an in-flight replacement prompt to original Stop-interrupted prompt IDs. */
  registerInterruptedPromptReplacement(
    target: string,
    originalIds: readonly string[],
    replacementClientMessageId: string,
    authority?: NexusSessionLaneAuthority | null,
  ): void {
    const key = this.sessionLaneKey(target, authority ?? undefined);
    if (!key) return;
    this.sessionStream.registerInterruptedPromptReplacement(
      key,
      originalIds,
      replacementClientMessageId,
    );
  }

  /** true when any original interrupted prompt ID already has a pending/uncertain replacement. */
  hasPendingInterruptedResend(
    target: string,
    originalIds: readonly string[],
    authority?: NexusSessionLaneAuthority | null,
  ): boolean {
    const key = this.sessionLaneKey(target, authority ?? undefined);
    if (!key) return false;
    return this.sessionStream.hasPendingInterruptedResend(key, originalIds);
  }

  /** clear a pending replacement link when dispatch is rejected/failed without resolving the original. */
  clearInterruptedPromptReplacement(
    target: string,
    replacementClientMessageId: string,
    authority?: NexusSessionLaneAuthority | null,
  ): void {
    const key = this.sessionLaneKey(target, authority ?? undefined);
    if (!key) return;
    this.sessionStream.clearInterruptedPromptReplacement(
      key,
      replacementClientMessageId,
    );
  }

  /** clear Not delivered / Resend on interrupted prompt rows once auto-resent. */
  resolveInterruptedPrompts(
    target: string,
    ids: readonly string[],
    authority?: NexusSessionLaneAuthority | null,
  ): void {
    const key = this.sessionLaneKey(target, authority ?? undefined);
    if (!key) return;
    this.sessionStream.resolveInterruptedPrompts(key, ids);
  }

  /** Read the moments preceding an offer without mounting a lane or starting an observer. */
  async waitingRequestContext(
    target: string,
    authority: ExactAgentIdentity,
    openedAtMs: number,
  ): Promise<RequestContext> {
    const collect = (rows: readonly HistoryRow[], recorded = false): RequestContext => {
      const items: { step: RequestContextStep; untimed: boolean }[] = [];
      let lastMessage: (typeof items)[number] | undefined;
      for (const row of rows) {
        if (row.evidence || row.channel || row.compaction || row.sessionId !== authority.sessionId || row.when > openedAtMs) continue;
        if (!recorded && row.when <= 0) continue;
        const text = (row.tool?.name ?? row.body).trim().slice(0, 1200);
        if (!text) continue;
        const kind: RequestContextStep["kind"] = row.tool ? "tool" : row.mine ? "user" : "agent";
        const item = { step: { kind, text }, untimed: row.when <= 0 };
        if (kind === "agent") lastMessage = item;
        items.push(item);
      }
      const tail = items.slice(-4);
      return {
        ...(lastMessage ? { lastMessage: lastMessage.step.text } : {}),
        ...(tail.length ? { steps: tail.map(({ step }) => step) } : {}),
        ...(lastMessage?.untimed || tail.some(({ untimed }) => untimed) ? { contextTiming: "recent" } : {}),
      };
    };
    if (!this.laneSourceCurrent(authority) || !this.memberForAgent(target, authority)) return {};
    const retained = collect(this.sessionConversationRows(target, this.identityName(), authority));
    if (retained.lastMessage && retained.steps && retained.steps.length >= 4) return retained;
    if (this.store.getSnapshot().status?.recordingMode !== "gateway") return retained;
    const isCurrent = this.captureHistoryRead(target, authority);
    try {
      const page = await this.readSessionHistory(target, authority, { limit: 32 });
      if (!isCurrent()) return {};
      // Saved hook entries give record order, but may have no timestamp to compare with the offer.
      const saved = collect(this.historyFollowRows(target, this.identityName(), authority, page.events), true);
      if (!saved.steps?.length) return retained;
      const useSavedSteps = saved.steps.length > (retained.steps?.length ?? 0);
      return {
        lastMessage: retained.lastMessage ?? saved.lastMessage,
        steps: useSavedSteps ? saved.steps : retained.steps,
        contextTiming: useSavedSteps || !retained.lastMessage ? saved.contextTiming : undefined,
      };
    } catch {
      return isCurrent() ? retained : {};
    }
  }

  private conversationRow(
    target: string, me: string, authority: NexusSessionLaneAuthority | undefined,
    state: ReturnType<NexusSessionStreamStore["getSnapshot"]>, event: NexusStreamRow, gapBefore: boolean,
  ): HistoryRow {
    const member = this.memberForAgent(target, authority);
    const opInput = event.role === "operator" ? operatorInput(event) : null;
    const pactOrder = pactOrderFromStreamRow(event);
    const liveDeliveryOrder =
      opInput?.clientMessageId
        ? extractNormalizedOrderKey(state.deliveryEvents.get(opInput.clientMessageId))
        : undefined;
    const rowOrder: NexusRowOrder | undefined = liveDeliveryOrder ?? pactOrder;
    return ({
      // A marked row always has a saved row before it (historyBreaks).
      ...(gapBefore ? { gapBefore: true } : {}),
      key: observeEventKey(event),
      ...(rowOrder ? { order: rowOrder } : {}),
      ...(pactOrder ? { pactOrder } : {}),
      ...(event.evidence
        ? { evidence: event.evidence }
        : {
            projection: "live-aggregate" as const,
            ...(isRowMarkdownSettled(state, rowIdentity(event))
              ? { markdownSettled: true }
              : {}),
            ...(event.turnEnded === true ? { liveTurnEnded: true } : {}),
          }),
      ...(event.occurrenceId ? { occurrenceId: event.occurrenceId } : {}),
      messageId: event.evidence ? null : event.messageId ?? event.id ?? null,
      ...(!event.evidence && event.messageId ? { nativeMessageId: event.messageId } : {}),
      ...(event.turnId ? { nativeTurnId: event.turnId } : {}),
      ...(opInput?.clientMessageId
        ? { clientMessageId: opInput.clientMessageId }
        : {}),
      author: event.role === "operator" ? me : member?.name ?? target,
      authorKind:
        event.role === "operator" ? "human" : member?.agent ?? "other",
      rowSource: event.source ?? (event.evidence ? "pact" : "live"),
      sessionId: this.sessionForAgent(target, authority),
      mine: event.role === "operator",
      when: event.evidence
        ? pactRowWhenMs(event)
        : (typeof event.when === "number" && Number.isFinite(event.when) ? event.when : 0),
      summary: null,
      body: event.text,
      ...(event.channel === "reasoning" ||
      event.channel === "compaction" ||
      event.channel === "command"
        ? { channel: event.channel }
        : {}),
      ...(event.compaction ? { compaction: event.compaction } : {}),
      ...(event.slashCommand ? { slashCommand: event.slashCommand } : {}),
      presence:
        event.role === "operator"
          ? null
          : (this.memberForAgent(target, authority)?.presence ?? null),
      currentWork:
        event.role === "operator"
          ? null
          : (this.memberForAgent(target, authority)?.currentWork ?? null),
      // Reported state only — no per-conversation model telemetry exists
      // yet, and locally stored picks must never masquerade as it.
      model: null,
      tool: event.evidence ? null : event.tool ?? null,
    });
  }

  /** Agent mid-turn (RUN_STARTED..RUN_FINISHED) as of the last session
   * live stream — drives the composer's Queue/Steer fork. */
  turnActive(target: string, authority?: NexusSessionLaneAuthority): boolean {
    return this.sessionStream.getSnapshot(
      this.sessionLaneKey(target, authority),
    ).turnActive;
  }

  /** True only when a positive binding-loss / unsupported-state witness proves
   * the headed runtime binding for this session is gone or stopped. Never treats
   * delayed or partial nativeQueue omission alone as a drain. */
  private hasPositiveBindingLossWitness(
    target: string,
    authority: NexusSessionLaneAuthority | undefined,
    state: ReturnType<NexusSessionStreamStore["getSnapshot"]>,
  ): boolean {
    if (
      state.observation?.state === "unavailable" ||
      state.observation?.state === "unknown"
    ) {
      return true;
    }
    const snapshot = this.store.getSnapshot();
    const member = this.memberForAgent(target, authority);
    const runtimes = snapshot.runtimes;
    if (
      member &&
      (!isLivePresence(member.presence) ||
        isExactMemberRuntimeStopped(member, runtimes))
    ) {
      return true;
    }
    if (runtimes?.length) {
      const sid =
        state.runtimeSessionId ??
        authority?.sessionId ??
        member?.sessionId ??
        null;
      const aid = authority?.agentId ?? member?.agentId ?? null;
      if (sid && aid) {
        const expectedNode = authority?.node?.trim().toLowerCase() ?? null;
        const runtime = runtimes.find((row) => {
          if (row.agentId !== aid || row.runtimeId !== sid) return false;
          const rowNode = row.node?.trim().toLowerCase() ?? null;
          return expectedNode
            ? rowNode === expectedNode
            : !row.remote && !rowNode;
        });
        if (
          runtime &&
          (runtime.active === false ||
            runtime.stoppedAt != null ||
            runtime.presence === "offline")
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private matchNativeQueueCommand(
    expectedSessionId: string,
    byCommandId: ReadonlyMap<string, NexusQueueCommand>,
    byClientId: ReadonlyMap<string, NexusQueueCommand>,
    itemCommandId: string | undefined,
    itemClientId: string | undefined,
  ): NexusQueueCommand | undefined {
    const normalizedCmdId = itemCommandId?.trim() || undefined;
    const normalizedClientId = itemClientId?.trim() || undefined;
    if (!normalizedCmdId && !normalizedClientId) return undefined;
    let candidate: NexusQueueCommand | undefined;
    if (normalizedCmdId) {
      // Explicit commandId must match directly; never fall back to clientMessageId
      // across a different/missing commandId (prevents retained/foreign tray rows
      // with an old commandId and reused clientMessageId from hijacking a command).
      candidate = byCommandId.get(normalizedCmdId);
      if (!candidate) return undefined;
      if (
        normalizedClientId &&
        candidate.clientMessageId &&
        candidate.clientMessageId !== normalizedClientId
      ) {
        return undefined;
      }
      if (candidate.correlationOwned === false) {
        return undefined;
      }
      if (
        normalizedClientId &&
        !this.isCurrentQueueCorrelation(candidate, normalizedClientId)
      ) {
        return undefined;
      }
    } else if (normalizedClientId) {
      candidate = byClientId.get(normalizedClientId);
      if (!candidate) return undefined;
      if (!this.isCurrentQueueCorrelation(candidate, normalizedClientId)) {
        return undefined;
      }
    }
    if (!candidate) return undefined;
    if (candidate.sessionId && candidate.sessionId !== expectedSessionId) {
      return undefined;
    }
    return candidate;
  }

  /** the in-progress queued messages of one session lane, for a moving tab. */
  queuedTextsForLane(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): CarriedQueueCommand[] {
    const key = this.sessionLaneKey(target, authority);
    const commands = this.sessionStream.getSnapshot(key).queueCommands ?? new Map();
    const out: CarriedQueueCommand[] = [];
    for (const command of commands.values()) {
      const text = command.text || this.carriedQueueTextFor(command);
      if (!text || !CARRIED_QUEUE_STATES.has(command.state)) continue;
      out.push({
        commandId: command.commandId,
        ...(command.clientMessageId ? { clientMessageId: command.clientMessageId } : {}),
        ...(command.sessionId ? { sessionId: command.sessionId } : {}),
        text,
        state: command.state,
        ...(command.mode ? { mode: command.mode } : {}),
        createdAt: command.createdAt,
      });
      if (out.length >= 64) break;
    }
    return out;
  }

  /**
   * a session tab arrived from another OS window with its lane's in-progress
   * queued messages. The daemon keeps the queue, but a window that did not send
   * them never sees those in-progress commands (its lane snapshot lists none, and their
   * text was held by the sending window). They are kept here per lane and shown as
   * not-owned queue rows until the lane itself reports the command, or for 30 minutes.
   * Display only: the send still settles in the window that sent it.
   */
  adoptCarriedQueueCommands(
    target: string,
    authority: NexusSessionLaneAuthority | undefined,
    entries: ReadonlyArray<Record<string, unknown>>,
  ): void {
    this.rememberCarriedQueueTexts(entries);
    const key = this.sessionLaneKey(target, authority);
    const kept: Array<NexusQueueCommand & { carriedAt: number }> = [...(this.carriedQueueCommands.get(key) ?? [])];
    for (const entry of entries.slice(0, 64)) {
      const commandId = typeof entry.commandId === "string" && entry.commandId.length <= 512 ? entry.commandId : "";
      const state = typeof entry.state === "string" ? (entry.state as NexusQueueCommand["state"]) : null;
      if (!commandId || !state || !CARRIED_QUEUE_STATES.has(state)) continue;
      if (typeof entry.text !== "string" || !entry.text || entry.text.length > 65536) continue;
      const sessionId = typeof entry.sessionId === "string" ? entry.sessionId : authority?.sessionId;
      if (authority && sessionId && sessionId !== authority.sessionId) continue;
      if (kept.some((command) => command.commandId === commandId)) continue;
      kept.push({
        commandId,
        ...(typeof entry.clientMessageId === "string" ? { clientMessageId: entry.clientMessageId } : {}),
        ...(sessionId ? { sessionId } : {}),
        text: entry.text,
        state,
        ...(typeof entry.mode === "string" ? { mode: entry.mode } : {}),
        createdAt: typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now(),
        correlationOwned: false,
        carriedAt: Date.now(),
      });
    }
    if (kept.length > 0) this.carriedQueueCommands.set(key, kept.slice(-64));
  }

  /** The lane's queue commands, plus carried in-progress ones it has not reported yet. */
  private withCarriedQueueCommands(key: string, commands: ReadonlyMap<string, NexusQueueCommand>): ReadonlyMap<string, NexusQueueCommand> {
    const carried = this.carriedQueueCommands.get(key);
    if (!carried) return commands;
    const now = Date.now();
    const live = carried.filter(
      (command) => now - command.carriedAt < CARRIED_QUEUE_TTL_MS && !commands.has(command.commandId),
    );
    if (live.length !== carried.length) {
      if (live.length > 0) this.carriedQueueCommands.set(key, live);
      else this.carriedQueueCommands.delete(key);
    }
    if (live.length === 0) return commands;
    const merged = new Map(commands);
    for (const { carriedAt: _at, ...command } of live) merged.set(command.commandId, command);
    return merged;
  }

  /** take the queued-message texts a tab brought from another window. */
  rememberCarriedQueueTexts(entries: ReadonlyArray<{ commandId?: unknown; clientMessageId?: unknown; text?: unknown }>): void {
    for (const entry of entries.slice(0, 64)) {
      if (typeof entry.text !== "string" || !entry.text || entry.text.length > 65536) continue;
      for (const id of [entry.commandId, entry.clientMessageId]) {
        if (typeof id === "string" && id && id.length <= 512) this.carriedQueueText.set(id, entry.text);
      }
    }
    while (this.carriedQueueText.size > 256) {
      const oldest = this.carriedQueueText.keys().next();
      if (oldest.done) break;
      this.carriedQueueText.delete(oldest.value);
    }
  }

  private carriedQueueTextFor(command: { commandId: string; clientMessageId?: string | null; localProjectionId?: string }): string {
    return (
      this.carriedQueueText.get(command.commandId) ??
      (command.clientMessageId ? this.carriedQueueText.get(command.clientMessageId) : undefined) ??
      (command.localProjectionId ? this.carriedQueueText.get(command.localProjectionId) : undefined) ??
      ""
    );
  }

  queueProjection(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): {
    messages: PendingMessage[];
    redirectMode: NexusRedirectMode;
    revision: number;
    sequence: number;
    nativeQueueSummary?: {
      trayCount: number;
      trayMessageCount: number;
      trayCapacity: number;
      overflowCount: number;
      sending: boolean;
      sendNowAvailable: boolean;
      lastSendNowTrigger?: "manual" | "auto_threshold";
    };
  } {
    const key = this.sessionLaneKey(target, authority);
    const state = this.sessionStream.getSnapshot(key);
    const commands = this.withCarriedQueueCommands(key, state.queueCommands ?? new Map());
    const compactPrompts = this.compactPrompts.get(key);
    // the design rule:
    // - Identical phenotype for headed & headless (same composer, queue view, controls).
    // - Headless: Nexus owns the queue (queued/claimed stay in queueProjection).
    // - Headed: 'Dispatching' means handing to Nexus / typing into the terminal
    //   (saving/started). Once accepted without native queueing, Dispatching ends
    //   immediately. When a headed agent queues the input in its own TUI
    //   (completed + nativeQueued: true), it remains mirrored in queueProjection
    //   (via nq.tray when observable, or as native_queued until retired by exact
    //   native submission / user_input).
    const awaitingNativeSubmit = (command: NexusQueueCommand): boolean => {
      const clientId = command.clientMessageId;
      if (
        command.state !== "completed" ||
        command.nativeQueued !== true ||
        !clientId ||
        !this.isCurrentQueueCorrelation(command, clientId)
      ) {
        return false;
      }
      const submission = state.nativeSubmissions.get(clientId);
      return (
        submission?.commandId !== command.commandId ||
        submission.text !== command.text
      );
    };
    const isConfirmedByNexusDelivery = (command: NexusQueueCommand): boolean => {
      const cid = command.clientMessageId?.trim();
      if (!cid) return false;
      return isNexusDeliveryConfirmed(state.deliveryEvents?.get(cid));
    };
    const isCompletedByNexus = (command: NexusQueueCommand): boolean =>
      isConfirmedByNexusDelivery(command) ||
      (command.state === "completed" &&
        !awaitingNativeSubmit(command) &&
        command.deliveryEvidence !== "ack_pending_uncertain" &&
        command.deliveryEvidence !== "terminal_uncertain");
    const completedClientIds = new Set<string>();
    for (const command of commands.values()) {
      if (isCompletedByNexus(command) && command.clientMessageId?.trim()) {
        completedClientIds.add(command.clientMessageId.trim());
      }
    }
    const isDeliveredInTranscript = (command: NexusQueueCommand): boolean => {
      const cid = command.clientMessageId?.trim();
      if (cid && (completedClientIds.has(cid) || isConfirmedByNexusDelivery(command))) return true;
      // Only Nexus confirmation (above) or PACT-recorded evidence (`row.evidence`) confirms a
      // still-dispatching (`started`) command; a bare pre-execution Gateway echo does not.
      const requireEvidence = command.state === "started";
      const targetText = command.text.trim();
      const local = cid
        ? this.localSavingCommands.get(`${key}\0${cid}`)
        : undefined;
      for (const row of state.rows.values()) {
        if (row.role !== "operator" && row.role !== "user") continue;
        if (requireEvidence && !row.evidence) continue;
        const op = operatorInput(row);
        if (cid && op?.clientMessageId === cid) return true;
        if (local?.baselineEventKeys.has(observeEventKey(row))) continue;
        if (
          targetText &&
          (row.text.trim() === targetText || op?.text.trim() === targetText) &&
          command.createdAt > 0 &&
          row.when >= command.createdAt
        ) {
          return true;
        }
      }
      return false;
    };
    const isDismissedOrCompact = (command: NexusQueueCommand): boolean =>
      Boolean(
        (command.clientMessageId &&
          this.isCurrentQueueCorrelation(command, command.clientMessageId) &&
          compactPrompts?.get(command.clientMessageId)?.text === command.text) ||
          this.sessionStream.isQueueCommandDismissed(
            key,
            command.localProjectionId ?? command.commandId,
          ),
      );
    const mapCommandRow = (
      command: NexusQueueCommand,
      overrides?: Partial<PendingMessage>,
    ): PendingMessage => {
      const deliveryEv = command.clientMessageId
        ? state.deliveryEvents?.get(command.clientMessageId)
        : undefined;
      const queuedInHarness =
        command.nativeQueued === true || isNexusDeliveryQueuedInHarness(deliveryEv);
      const deadLetter = this.deadLetterFor(command);
      const actionError = this.sessionStream.queueActionError(
        key,
        command.commandId,
      );
      return {
        ...(actionError ? { actionError } : {}),
        id: command.localProjectionId ?? command.commandId,
        commandId: command.commandId,
        ...(command.clientMessageId
          ? { clientMessageId: command.clientMessageId }
          : {}),
        ...(command.sessionId ? { sessionId: command.sessionId } : {}),
        content: command.text || this.carriedQueueTextFor(command),
        timestamp: command.createdAt,
        state: command.state,
        ...(command.mode === "queue" || command.mode === "redirect"
          ? { mode: command.mode }
          : {}),
        ...(command.revision !== undefined
          ? { revision: command.revision }
          : {}),
        ...(command.sequence !== undefined
          ? { sequence: command.sequence }
          : {}),
        ...(command.error ? { error: command.error } : {}),
        ...(queuedInHarness
          ? { deliveryEvidence: "native_queued" as const }
          : command.deliveryEvidence
            ? { deliveryEvidence: command.deliveryEvidence }
            : command.state === "saving" || command.state === "started"
              ? { deliveryEvidence: "dispatching" as const }
              : command.state === "completed"
                ? { deliveryEvidence: "sent" as const }
                : {}),
        // A dead-lettered row never started: its outcome is certain.
        ...(deadLetter
          ? {
              failureReason: deadLetter.reasonText,
              discardable: true,
              deliveryEvidence: undefined,
            }
          : {}),
        ...overrides,
      };
    };

    const bindingLost = this.hasPositiveBindingLossWitness(
      target,
      authority,
      state,
    );
    const sessionNativeQueue: NexusNativeQueueState | null =
      !bindingLost &&
      state.nativeQueue &&
      (!state.runtimeSessionId || state.nativeQueue.sessionId === state.runtimeSessionId)
        ? state.nativeQueue
        : null;
    const nq: NexusNativeQueueState | null =
      sessionNativeQueue && sessionNativeQueue.trayObservable
        ? sessionNativeQueue
        : null;

    if (nq) {
      const byCommandId = new Map<string, NexusQueueCommand>();
      const byClientId = new Map<string, NexusQueueCommand>();
      for (const command of commands.values()) {
        byCommandId.set(command.commandId, command);
        if (
          command.clientMessageId &&
          this.isCurrentQueueCorrelation(command, command.clientMessageId)
        ) {
          byClientId.set(command.clientMessageId, command);
        }
      }
      const representedCommandIds = new Set<string>();
      const messages: PendingMessage[] = [];

      // 1. Live TUI tray items in exact TUI order (operator, bus, or terminal).
      for (const item of nq.tray) {
        const matched = this.matchNativeQueueCommand(
          nq.sessionId,
          byCommandId,
          byClientId,
          item.commandId,
          item.clientMessageId,
        );
        if (matched) {
          representedCommandIds.add(matched.commandId);
          if (isDismissedOrCompact(matched)) continue;
          messages.push(
            mapCommandRow(matched, {
              state: nq.sending ? "started" : "completed",
              deliveryEvidence: nq.sending ? "dispatching" : "native_queued",
              queueOrigin: item.origin,
              queueLocation: "agent_tray",
              queueMessageCount: item.messageCount,
              readOnly: true,
            }),
          );
          continue;
        }
        const stableKey =
          item.commandId ??
          item.clientMessageId ??
          (item.messageIds && item.messageIds.length > 0
            ? `native-tray:bus:${item.messageIds.join(",")}`
            : `native-tray:${item.origin}:${item.index}:${item.preview}`);
        messages.push({
          id: stableKey,
          ...(item.commandId ? { commandId: item.commandId } : {}),
          ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
          sessionId: nq.sessionId,
          content: item.truncated && !item.preview.endsWith("…") && !item.preview.endsWith("...")
            ? `${item.preview}…`
            : item.preview,
          timestamp: 0,
          state: nq.sending ? "started" : "completed",
          deliveryEvidence: nq.sending ? "dispatching" : "native_queued",
          queueOrigin: item.origin,
          queueLocation: "agent_tray",
          queueMessageCount: item.messageCount,
          readOnly: true,
          dismissible: false,
        });
      }

      // 2. Nexus FIFO overflow items (past cap 16) in exact FIFO order.
      for (const item of nq.overflow) {
        if (item.origin === "operator") {
          const matched = this.matchNativeQueueCommand(
            nq.sessionId,
            byCommandId,
            byClientId,
            item.id,
            item.clientMessageId,
          );
          if (matched) {
            representedCommandIds.add(matched.commandId);
            if (isDismissedOrCompact(matched)) continue;
            messages.push(
              mapCommandRow(matched, {
                deliveryEvidence: "nexus_overflow",
                queueOrigin: "operator",
                queueLocation: "nexus_overflow",
                queueMessageCount: 1,
              }),
            );
            continue;
          }
        }
        messages.push({
          id: `native-overflow:${item.origin}:${item.id}`,
          ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
          sessionId: nq.sessionId,
          content: item.preview,
          timestamp: item.createdAt,
          state: "queued",
          deliveryEvidence: "nexus_overflow",
          queueOrigin: item.origin,
          queueLocation: "nexus_overflow",
          ...(item.from ? { queueFrom: item.from } : {}),
          queueMessageCount: 1,
          readOnly: true,
          dismissible: false,
        });
      }

      // 3. Remaining local/in-flight/failed/uncertain operator commands not yet in tray/overflow.
      // An owned completed nativeQueued command whose exact matching native input has NOT yet
      // arrived stays inspectable separately from rows actually in the TUI (no agent_tray
      // location) until ONLY its matching native input retires it.
      for (const command of commands.values()) {
        if (representedCommandIds.has(command.commandId)) continue;
        if (command.state === "cancelled" || isDismissedOrCompact(command)) continue;
        if (command.state === "completed") {
          if (awaitingNativeSubmit(command)) {
            messages.push(
              mapCommandRow(command, {
                deliveryEvidence: nq.sending ? "dispatching" : "terminal_uncertain",
                readOnly: true,
              }),
            );
            continue;
          }
          if (isCompletedByNexus(command)) continue;
        }
        if (
          (command.state === "saving" || command.state === "started") &&
          command.deliveryEvidence !== "reconciling" &&
          isDeliveredInTranscript(command)
        ) {
          continue;
        }
        messages.push(mapCommandRow(command));
      }

      const showSummary =
        nq.trayCount > 0 || nq.overflowCount > 0 || nq.sending;
      return {
        messages,
        redirectMode: state.redirectMode ?? "none",
        revision: state.queueRevision ?? 0,
        sequence: state.queueSequence ?? 0,
        ...(showSummary
          ? {
              nativeQueueSummary: {
                trayCount: nq.trayCount,
                trayMessageCount: nq.trayMessageCount,
                trayCapacity: nq.trayCapacity,
                overflowCount: nq.overflowCount,
                sending: nq.sending,
                sendNowAvailable: nq.sendNowAvailable,
                ...(nq.lastSendNow ? { lastSendNowTrigger: nq.lastSendNow.trigger } : {}),
              },
            }
          : {}),
      };
    }

    if (sessionNativeQueue && sessionNativeQueue.overflowCount > 0) {
      const byCommandId = new Map<string, NexusQueueCommand>();
      const byClientId = new Map<string, NexusQueueCommand>();
      for (const command of commands.values()) {
        byCommandId.set(command.commandId, command);
        if (
          command.clientMessageId &&
          this.isCurrentQueueCorrelation(command, command.clientMessageId)
        ) {
          byClientId.set(command.clientMessageId, command);
        }
      }
      const overflowMatchedCommandIds = new Set<string>();
      for (const item of sessionNativeQueue.overflow) {
        if (item.origin !== "operator") continue;
        const matched = this.matchNativeQueueCommand(
          sessionNativeQueue.sessionId,
          byCommandId,
          byClientId,
          item.id,
          item.clientMessageId,
        );
        if (matched) overflowMatchedCommandIds.add(matched.commandId);
      }
      const representedCommandIds = new Set<string>();
      const messages: PendingMessage[] = [];
      for (const command of commands.values()) {
        if (
          !isCompletedByNexus(command) &&
          command.state !== "cancelled" &&
          !isDismissedOrCompact(command) &&
          !(
            (command.state === "saving" || command.state === "started") &&
            command.deliveryEvidence !== "reconciling" &&
            isDeliveredInTranscript(command)
          ) &&
          !overflowMatchedCommandIds.has(command.commandId)
        ) {
          representedCommandIds.add(command.commandId);
          messages.push(mapCommandRow(command));
        }
      }
      for (const item of sessionNativeQueue.overflow) {
        if (item.origin === "operator") {
          const matched = this.matchNativeQueueCommand(
            sessionNativeQueue.sessionId,
            byCommandId,
            byClientId,
            item.id,
            item.clientMessageId,
          );
          if (matched && !representedCommandIds.has(matched.commandId)) {
            representedCommandIds.add(matched.commandId);
            if (isDismissedOrCompact(matched)) continue;
            messages.push(
              mapCommandRow(matched, {
                deliveryEvidence: "nexus_overflow",
                queueOrigin: "operator",
                queueLocation: "nexus_overflow",
                queueMessageCount: 1,
              }),
            );
            continue;
          }
        }
        messages.push({
          id: `native-overflow:${item.origin}:${item.id}`,
          ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
          sessionId: sessionNativeQueue.sessionId,
          content: item.preview,
          timestamp: item.createdAt,
          state: "queued",
          deliveryEvidence: "nexus_overflow",
          queueOrigin: item.origin,
          queueLocation: "nexus_overflow",
          ...(item.from ? { queueFrom: item.from } : {}),
          queueMessageCount: 1,
          readOnly: true,
          dismissible: false,
        });
      }
      return {
        messages,
        redirectMode: state.redirectMode ?? "none",
        revision: state.queueRevision ?? 0,
        sequence: state.queueSequence ?? 0,
        nativeQueueSummary: {
          trayCount: 0,
          trayMessageCount: 0,
          trayCapacity: sessionNativeQueue.trayCapacity,
          overflowCount: sessionNativeQueue.overflowCount,
          sending: sessionNativeQueue.sending,
          sendNowAvailable: false,
          ...(sessionNativeQueue.lastSendNow
            ? { lastSendNowTrigger: sessionNativeQueue.lastSendNow.trigger }
            : {}),
        },
      };
    }

    return {
      messages: [...commands.values()]
        .filter(
          (command) =>
            !isCompletedByNexus(command) &&
            command.state !== "cancelled" &&
            !isDismissedOrCompact(command) &&
            !(
              (command.state === "saving" || command.state === "started") &&
              command.deliveryEvidence !== "reconciling" &&
              isDeliveredInTranscript(command)
            ),
        )
        .map((command) => mapCommandRow(command)),
      redirectMode: state.redirectMode ?? "none",
      revision: state.queueRevision ?? 0,
      sequence: state.queueSequence ?? 0,
    };
  }

  private clearCompactPrompts(): void {
    this.compactPrompts.clear();
    this.localSavingCommands.clear();
  }

  private rememberCompactPrompt(
    laneKey: string, clientMessageId: string, text: string,
  ): DispatchedCompactPrompt {
    const prompts = this.compactPrompts.get(laneKey) ?? new Map<string, DispatchedCompactPrompt>();
    this.compactPrompts.set(laneKey, prompts);
    const prompt: DispatchedCompactPrompt = { text };
    prompts.set(clientMessageId, prompt);
    if (prompts.size > SESSION_STREAM_ROW_LIMIT) {
      const oldest = prompts.keys().next().value!;
      prompts.delete(oldest);
    }
    return prompt;
  }

  markQueueSaving(
    target: string,
    text: string,
    clientMessageId: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    const laneKey = this.sessionLaneKey(target, authority);
    const createdAt = Date.now();
    const existingRows = this.sessionStream.getSnapshot(laneKey).rows;
    const baselineEventKeys = new Set<string>();
    for (const row of existingRows.values()) {
      baselineEventKeys.add(observeEventKey(row));
    }
    const localKey = `${laneKey}\0${clientMessageId}`;
    this.localSavingCommands.delete(localKey);
    this.localSavingCommands.set(localKey, { createdAt, baselineEventKeys });
    if (this.localSavingCommands.size > SESSION_STREAM_ROW_LIMIT) {
      const oldest = this.localSavingCommands.keys().next().value!;
      this.localSavingCommands.delete(oldest);
    }
    const sessionId = this.sessionForAgent(target, authority);
    this.sessionStream.apply({
      session: target,
      laneKey,
      runtimeSessionId: sessionId,
      op: "queue_transition",
      command: {
        commandId: clientMessageId,
        clientMessageId,
        sessionId,
        text,
        state: "saving",
        createdAt,
      },
    });
  }

  /** Admit a local presentation row before any awaited dispatch. It is never
   * added to the canonical stream and never makes a native turn active. */
  beginSessionOutgoing(
    target: string,
    text: string,
    clientMessageId: string,
    authority?: NexusSessionLaneAuthority,
    operation: "prompt" | "steer" = "prompt",
    retryable = true,
  ): void {
    const source = this.captureSessionMutation(target, authority);
    const lane = this.sessionLaneKey(target, authority);
    const isCurrent = () => !this.disposed && !this.sessionLoginPending &&
      !this.store.getSnapshot().gatewayOffline &&
      this.store.getSnapshot().status?.writeAuthenticated === true && source.isCurrent();
    const activityState = (): "idle" | "busy" | "compacting" => {
      if (!isCurrent()) return "idle";
      const presence = this.memberForAgent(target, authority)?.presence;
      if (presence === "offline" || presence === "not_responding" || presence === "needs_setup") {
        return "idle";
      }
      const streamSnap = this.sessionStream.getSnapshot(lane);
      const compactReq = this.composerCompactRequest(lane);
      if (
        streamSnap.compaction.active !== null ||
        (compactReq?.outcome.kind === "requested" && !compactReq.settled)
      ) {
        return "compacting";
      }
      if (streamSnap.turnActive || presence === "busy") {
        return "busy";
      }
      return "idle";
    };
    this.sessionOutgoing.begin(lane, {
      clientMessageId, text, sessionId: source.args.sessionId,
      gateway: source.args.expectedGatewayUrl, agentId: source.args.agentId,
      canonical: this.sessionConversationRows(target, this.identityName(), authority),
      isCurrent,
      activityState,
      checkDelivered: (clientIds, context) =>
        this.checkSessionMessageDelivered(target, lane, authority, clientIds, text, context),
      ...(retryable ? {
        retry: (id: string) => operation === "steer"
          ? this.steerSession(target, text, id, authority)
          : this.send("session", target, text, { clientMessageId: id, sessionAuthority: authority }),
        retryAfterRestart: (id: string) =>
          this.send("session", target, text, { clientMessageId: id }),
      } : {}),
    });
  }

  private inspectLocalDeliveryProof(
    laneKey: string,
    idSet: ReadonlySet<string>,
    expectedText?: string,
    options?: {
      isManualRetry?: boolean;
      currentTier?: OutgoingDeliveryTier;
    },
  ): OutgoingDeliveryCheckResult {
    if (!idSet.size) return { delivered: false };
    const snap = this.sessionStream.getSnapshot(laneKey);
    const isManualRetry = options?.isManualRetry === true;
    const currentTier = options?.currentTier;
    const alreadyHadStrongTier = currentTier === "proxy" || currentTier === "transcript";
    let bestOrderKey: Extract<NexusRowOrder, { kind: "proxy" | "transcript" }> | undefined;
    let bestDeliveryTier: OutgoingDeliveryTier | undefined;
    let bestProvider: string | undefined;
    let deliveredInContext = false;
    let deliveredStrong = false;
    let hasFailedDelivery = false;

    for (const ev of snap.deliveryEvents.values()) {
      const evIds = deliveryStatusClientIds(ev);
      if (!evIds.some((cid) => idSet.has(cid))) continue;
      const stage = deliveryStatusStage(ev);
      if (stage === "failed" || stage === "deferred") {
        hasFailedDelivery = true;
        continue;
      }
      if (!isNexusDeliveryConfirmed(ev)) continue;
      const tier = nexusConfirmationTier(ev);
      const orderKey = extractNormalizedOrderKey(ev);
      if (orderKey && (bestOrderKey?.kind !== "proxy" || orderKey.kind === "proxy")) {
        bestOrderKey = orderKey;
      }
      if (ev.provider && !bestProvider) bestProvider = ev.provider;
      if (stage === "in_context") {
        deliveredInContext = true;
      } else if (tier === "proxy" || tier === "transcript" || tier === "acp") {
        deliveredStrong = true;
        if (!bestDeliveryTier || tier === "proxy") {
          bestDeliveryTier = tier;
        }
      }
    }

    for (const row of snap.rows.values()) {
      const op = operatorInput(row);
      const cid = typeof op?.clientMessageId === "string" ? op.clientMessageId.trim() : "";
      const mid = typeof row.messageId === "string" ? row.messageId.trim() : "";
      const rid = typeof row.id === "string" ? row.id.trim() : "";
      if (!((cid && idSet.has(cid)) || (mid && idSet.has(mid)) || (rid && idSet.has(rid)))) {
        continue;
      }
      const rowText = op?.text ?? row.text;
      if (
        expectedText !== undefined &&
        typeof rowText === "string" &&
        rowText.length > 0 &&
        rowText !== expectedText
      ) {
        continue;
      }
      if (row.source === "pact" || Boolean(row.evidence) || Boolean(pactOrderFromStreamRow(row))) {
        return {
          delivered: true,
          status: "in_context",
          tier: "pact",
          ...(bestOrderKey ? { orderKey: bestOrderKey } : {}),
          ...(bestProvider ? { provider: bestProvider } : {}),
        };
      }
      deliveredStrong = true;
      if (!bestDeliveryTier || bestDeliveryTier === "hook") {
        bestDeliveryTier = "transcript";
      }
    }

    // PACT in_context is final authority even after an earlier transient failure.
    if (deliveredInContext) {
      return {
        delivered: true,
        status: "in_context",
        tier: "pact",
        ...(bestOrderKey ? { orderKey: bestOrderKey } : {}),
        ...(bestProvider ? { provider: bestProvider } : {}),
      };
    }

    // A delivery_status failure (e.g. HTTP 429/500) must never be overridden by
    // non-PACT confirmations or queue handoff state.
    if (hasFailedDelivery) {
      return { delivered: false };
    }

    if (deliveredStrong && !(isManualRetry && alreadyHadStrongTier)) {
      return {
        delivered: true,
        status: "sent",
        tier: bestDeliveryTier ?? "transcript",
        ...(bestOrderKey ? { orderKey: bestOrderKey } : {}),
        ...(bestProvider ? { provider: bestProvider } : {}),
      };
    }

    // Only genuinely in-flight queue states suppress a duplicate send; "completed"
    // only proves daemon handoff and must never override a 429/500 or 30s PACT timeout.
    if (!(isManualRetry && alreadyHadStrongTier)) {
      for (const cmd of snap.queueCommands.values()) {
        const cid = typeof cmd.clientMessageId === "string" ? cmd.clientMessageId.trim() : "";
        if (!cid || !idSet.has(cid)) continue;
        if (!this.isCurrentQueueCorrelation(cmd, cid)) continue;
        if (
          expectedText !== undefined &&
          typeof cmd.text === "string" &&
          cmd.text.length > 0 &&
          cmd.text !== expectedText
        ) {
          continue;
        }
        if (cmd.state === "queued" || cmd.state === "claimed" || cmd.state === "started") {
          return { delivered: true, status: "sent", tier: "hook" };
        }
      }
    }

    return { delivered: false };
  }

  private async checkSessionMessageDelivered(
    target: string,
    laneKey: string,
    authority: NexusSessionLaneAuthority | undefined,
    clientMessageIds: readonly string[],
    expectedText?: string,
    context?: OutgoingDeliveryCheckContext,
  ): Promise<OutgoingDeliveryCheckResult> {
    const idSet = new Set(
      clientMessageIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    );
    if (!idSet.size) return { delivered: false };
    // Only short-circuit locally when PACT already proved in_context.
    // Never short-circuit a retry on stale local hook/queue state without checking backend PACT.
    const localPactCheck = this.inspectLocalDeliveryProof(laneKey, idSet, expectedText, {
      isManualRetry: true,
      currentTier: context?.currentTier,
    });
    if (localPactCheck.delivered && localPactCheck.status === "in_context") {
      return localPactCheck;
    }

    const observeArgs = this.sessionBackendArgs(target, authority);
    if (!observeArgs) return { delivered: false };
    const primaryId = [...idSet][0]!;
    const startSourceEpoch = this.sessionSourceEpoch;

    const [queueSnap, tailSnap, pactSnap] = await Promise.all([
      this.ctx.backend
        .invoke<Record<string, unknown>>("queue_snapshot", {
          ...observeArgs,
          clientMessageId: primaryId,
        })
        .catch(() => null),
      this.ctx.backend
        .invoke<{ events?: NexusStreamRow[]; deliveryEvents?: NexusDeliveryStatusEvent[] }>(
          "observe_tail",
          observeArgs,
        )
        .catch(() => null),
      this.readSessionHistory(target, authority, {
        syncLatest: true,
        limit: NexusUi.INITIAL_SESSION_HEAD_LIMIT,
        direction: "before",
      }).catch(() => null),
    ]);

    if (this.disposed || this.sessionSourceEpoch !== startSourceEpoch) {
      return { delivered: false };
    }

    const alreadyHadStrongTier =
      context?.currentTier === "proxy" || context?.currentTier === "transcript";
    let bestOrderKey: Extract<NexusRowOrder, { kind: "proxy" | "transcript" }> | undefined;
    let bestTier: OutgoingDeliveryTier | undefined;
    let bestProvider: string | undefined;
    let foundInPact = false;
    let foundStrongLive = false;
    let foundInFlightQueue = false;
    let hasFailedDelivery = false;
    let matchedPactRow: NexusStreamRow | null = null;

    // Respect local delivery_status failures (e.g. HTTP 429/500 already observed).
    const localSnap = this.sessionStream.getSnapshot(laneKey);
    for (const ev of localSnap.deliveryEvents.values()) {
      const evIds = deliveryStatusClientIds(ev);
      const stage = deliveryStatusStage(ev);
      if (evIds.some((cid) => idSet.has(cid)) && (stage === "failed" || stage === "deferred")) {
        hasFailedDelivery = true;
      }
    }

    const pactEvents = Array.isArray(pactSnap?.events) ? pactSnap.events : [];
    for (const row of pactEvents) {
      if (!row || typeof row !== "object") continue;
      const op = operatorInput(row);
      const cid = typeof op?.clientMessageId === "string" ? op.clientMessageId.trim() : "";
      const mid = typeof row.messageId === "string" ? row.messageId.trim() : "";
      const rid = typeof row.id === "string" ? row.id.trim() : "";
      if (!((cid && idSet.has(cid)) || (mid && idSet.has(mid)) || (rid && idSet.has(rid)))) {
        continue;
      }
      const rowText = op?.text ?? row.text;
      if (
        expectedText !== undefined &&
        typeof rowText === "string" &&
        rowText.length > 0 &&
        rowText !== expectedText
      ) {
        continue;
      }
      if (row.source === "pact" || Boolean(row.evidence) || Boolean(pactOrderFromStreamRow(row))) {
        foundInPact = true;
        matchedPactRow = row;
        break;
      }
      foundStrongLive = true;
      if (!bestTier || bestTier === "hook") bestTier = "transcript";
    }

    const tailDelivery = Array.isArray(tailSnap?.deliveryEvents) ? tailSnap.deliveryEvents : [];
    for (const ev of tailDelivery) {
      if (!ev || typeof ev !== "object") continue;
      const cid = typeof ev.clientMessageId === "string" ? ev.clientMessageId.trim() : "";
      if (!cid || !idSet.has(cid)) continue;
      if (ev.state === "failed") {
        hasFailedDelivery = true;
        continue;
      }
      if (!isNexusDeliveryConfirmed(ev)) continue;
      const tier = nexusConfirmationTier(ev);
      const orderKey = extractNormalizedOrderKey(ev);
      if (orderKey && (bestOrderKey?.kind !== "proxy" || orderKey.kind === "proxy")) {
        bestOrderKey = orderKey;
      }
      if (ev.provider && !bestProvider) bestProvider = ev.provider;
      if (ev.state === "in_context") {
        foundInPact = true;
      } else if (tier === "proxy" || tier === "transcript") {
        foundStrongLive = true;
        if (!bestTier || tier === "proxy") {
          bestTier = tier;
        }
      }
    }

    const tailEvents = Array.isArray(tailSnap?.events) ? tailSnap.events : [];
    for (const row of tailEvents) {
      if (!row || typeof row !== "object") continue;
      const op = operatorInput(row);
      const cid = typeof op?.clientMessageId === "string" ? op.clientMessageId.trim() : "";
      const mid = typeof row.messageId === "string" ? row.messageId.trim() : "";
      const rid = typeof row.id === "string" ? row.id.trim() : "";
      if (!((cid && idSet.has(cid)) || (mid && idSet.has(mid)) || (rid && idSet.has(rid)))) {
        continue;
      }
      const rowText = op?.text ?? row.text;
      if (
        expectedText !== undefined &&
        typeof rowText === "string" &&
        rowText.length > 0 &&
        rowText !== expectedText
      ) {
        continue;
      }
      if (row.source === "pact" || Boolean(row.evidence) || Boolean(pactOrderFromStreamRow(row))) {
        foundInPact = true;
        if (!matchedPactRow) matchedPactRow = row;
      } else {
        foundStrongLive = true;
        if (!bestTier || bestTier === "hook") bestTier = "transcript";
      }
    }

    if (queueSnap && typeof queueSnap === "object") {
      const commands = Array.isArray(queueSnap.commands)
        ? (queueSnap.commands as Array<Record<string, unknown>>)
        : [];
      for (const cmd of commands) {
        const cid = typeof cmd?.clientMessageId === "string" ? cmd.clientMessageId.trim() : "";
        const state = typeof cmd?.state === "string" ? cmd.state : "";
        // Only genuinely in-flight queue states suppress retry; "completed" does not
        // prove the model/PACT accepted the message (e.g. HTTP 429/500 or 30s drop).
        if (
          cid &&
          idSet.has(cid) &&
          (state === "queued" || state === "claimed" || state === "started")
        ) {
          foundInFlightQueue = true;
          if (!bestTier) bestTier = "hook";
        }
      }
    }

    const strongProofAccepted = !hasFailedDelivery && !alreadyHadStrongTier && (foundStrongLive || foundInFlightQueue);

    if (foundInPact || strongProofAccepted) {
      if (matchedPactRow) {
        this.sessionStream.apply({
          session: target,
          laneKey,
          runtimeSessionId: observeArgs.sessionId,
          op: "upsert",
          row: matchedPactRow,
        });
      }
      for (const ev of tailDelivery) {
        if (!ev || typeof ev !== "object") continue;
        const evIds = deliveryStatusClientIds(ev);
        if (!evIds.some((cid) => idSet.has(cid)) || !isNexusDeliveryConfirmed(ev)) continue;
        this.sessionStream.apply({
          session: target,
          laneKey,
          runtimeSessionId: observeArgs.sessionId,
          op: "delivery_status",
          delivery: ev,
        });
      }
      if (this.isSessionLaneObserved(laneKey)) {
        this.sessionBootstraps.delete(laneKey);
        void this.hydrateLatestSessionPage(target, authority).catch(() => undefined);
      }
    }

    if (foundInPact) {
      return {
        delivered: true,
        status: "in_context",
        tier: "pact",
        ...(bestOrderKey ? { orderKey: bestOrderKey } : {}),
        ...(bestProvider ? { provider: bestProvider } : {}),
      };
    }
    if (hasFailedDelivery) {
      return { delivered: false };
    }
    if (strongProofAccepted) {
      return {
        delivered: true,
        status: "sent",
        tier: bestTier ?? "transcript",
        ...(bestOrderKey ? { orderKey: bestOrderKey } : {}),
        ...(bestProvider ? { provider: bestProvider } : {}),
      };
    }
    return this.inspectLocalDeliveryProof(laneKey, idSet, expectedText, {
      isManualRetry: true,
      currentTier: context?.currentTier,
    });
  }

  retrySessionOutgoing(target: string, rowId: string, authority?: NexusSessionLaneAuthority) {
    return this.sessionOutgoing.retry(
      this.sessionLaneKey(target, authority), rowId,
      () => this.createSessionMessageId(target),
    );
  }

  /** X on a dead-lettered row: discard the DLQ entry in Nexus, then hide the
   * row the way a dismissed queue row is hidden (the daemon keeps the failed
   * intent, so the durable dismissal keeps it hidden after a reload). */
  async discardQueuedMessage(
    target: string,
    commandId: string,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const outcome = await this.mutateDeadLetteredQueueRow(target, commandId, authority, "discard");
    // No DLQ routes on this Gateway: X falls back to the row's ordinary dismiss.
    if (outcome === "unsupported") await this.dismissQueueMessage(target, commandId, authority);
  }

  /** A row's dead-letter identity, unless this source's Gateway has no DLQ routes. */
  private deadLetterFor(command: NexusQueueCommand) {
    if (
      this.dlqUnsupportedSource !== null &&
      this.dlqUnsupportedSource === this.sessionSourceGeneration
    ) {
      return null;
    }
    return deadLetteredQueueRow(command);
  }

  /** Retry/Discard of one dead-lettered row through the Gateway DLQ routes.
   * Event-driven: a requeue arrives as the command's own queued transition;
   * nothing here polls. Any failure stays on the row as visible text. */
  private async mutateDeadLetteredQueueRow(
    target: string,
    commandId: string,
    authority: NexusSessionLaneAuthority | undefined,
    action: "retry" | "discard",
  ): Promise<"done" | "unsupported"> {
    const label = action === "retry" ? "Retry" : "Discard";
    const key = this.sessionLaneKey(target, authority);
    const row = this.sessionStream.getSnapshot(key).queueCommands.get(commandId);
    const deadLetter = row ? this.deadLetterFor(row) : null;
    if (!row || !deadLetter) {
      throw new Error(`${label} failed: this message is no longer dead-lettered.`);
    }
    const fail = (message: string): never => {
      const text = `${label} failed: ${message}`;
      this.sessionStream.setQueueActionError(key, commandId, text);
      throw new Error(text);
    };
    try {
      this.assertGatewayOnline();
    } catch (error) {
      fail(error instanceof Error ? error.message : "Gateway offline");
    }
    if (!this.laneSourceCurrent(authority)) {
      fail("this conversation is linked on another Gateway");
    }
    const normalized = normalizeSessionLaneAuthority(authority);
    const member = this.memberForAgent(target, authority);
    const node =
      authority !== undefined ? normalized?.node : (remoteNodeOf(member) ?? undefined);
    if (node) fail("dead-letter actions run on the agent's own machine");
    const gateway = this.laneGateway(authority);
    const sessionId =
      row.sessionId ?? this.sessionStream.getSnapshot(key).runtimeSessionId;
    const sourceGeneration = this.sessionSourceGeneration;
    const sourceEpoch = this.sessionSourceEpoch;
    if (this.disposed || this.sessionLoginPending || !sourceGeneration || !gateway || !sessionId) {
      fail("no current authenticated Nexus source");
    }
    this.sessionStream.setQueueActionError(key, commandId, undefined);
    const stale = () =>
      this.disposed ||
      sourceEpoch !== this.sessionSourceEpoch ||
      sourceGeneration !== this.sessionSourceGeneration ||
      key !== this.sessionLaneKey(target, authority);
    let result: unknown;
    try {
      result = await this.ctx.backend.invoke<unknown>(
        action === "retry" ? "dlq_retry" : "dlq_discard",
        {
          name: target,
          ...(member?.agentId ? { agentId: member.agentId } : {}),
          sessionId,
          gateway,
          sourceGeneration,
          commandId: row.commandId,
          inFlightId: deadLetter.inFlightId,
        },
      );
    } catch (error) {
      if (stale()) throw error;
      fail(
        error instanceof Error && error.message
          ? error.message.slice(0, 300)
          : "Nexus did not answer",
      );
    }
    if (stale()) return "done";
    const wire =
      result && typeof result === "object"
        ? (result as Record<string, unknown>)
        : {};
    if (
      wire.inFlightId !== deadLetter.inFlightId ||
      wire.sessionId !== sessionId ||
      wire.sourceGeneration !== sourceGeneration ||
      typeof wire.count !== "number"
    ) {
      fail("Nexus returned an acknowledgement for a different message");
    }
    if (wire.unsupported === true) {
      // This Gateway has no DLQ routes (Nexus before 8.3.73). Hide the DLQ
      // affordances for the source; the caller runs the pre-DLQ behaviour.
      this.dlqUnsupportedSource = sourceGeneration;
      this.sessionStream.touch(key);
      return "unsupported";
    }
    if (action === "retry") {
      // count 0: the entry is gone (retried or discarded elsewhere).
      if (wire.count === 0) fail("this message is no longer in Nexus's dead-letter queue");
      return "done";
    }
    // Discarded at the source (or already gone): the row is done.
    try {
      await this.dismissQueueMessage(target, commandId, authority);
    } catch {
      // The session may have stopped, so no exact binding can persist the
      // dismissal; the DLQ entry is gone, so hide it in this view anyway.
    }
    if (!this.sessionStream.isQueueCommandDismissed(key, commandId)) {
      this.sessionStream.dismissQueueCommand(key, commandId);
    }
    return "done";
  }

  /** Retry a confirmed-failed durable prompt row using the exact same `clientMessageId`
   * so daemon idempotency prevents duplicate deliveries. Uncertain (`-32011`) rows
   * cannot be retried automatically. */
  async retryQueuedMessage(
    target: string,
    commandId: string,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const lane = this.captureQueueLane(target, authority);
    const { key } = lane;
    const snapshot = this.sessionStream.getSnapshot(key);
    const row =
      snapshot.queueCommands.get(commandId) ??
      [...snapshot.queueCommands.values()].find(
        (entry) => entry.clientMessageId === commandId,
      );
    if (!row) {
      await this.retrySessionOutgoing(target, commandId, authority);
      return;
    }
    if (row.state !== "failed") {
      return;
    }
    if (
      this.deadLetterFor(row) &&
      (await this.mutateDeadLetteredQueueRow(target, row.commandId, authority, "retry")) ===
        "done"
    ) {
      return;
    }
    // No DLQ routes on this Gateway: the row is an ordinary failed prompt.
    const uncertain =
      row.errorCode === -32011 ||
      row.deliveryEvidence === "ack_pending_uncertain" ||
      row.deliveryEvidence === "terminal_uncertain" ||
      row.deliveryEvidence === "reconciling";
    if (uncertain) {
      throw new Error(
        "Delivery outcome for this message is unconfirmed; dismiss it rather than retrying to avoid duplicates.",
      );
    }
    const clientMessageId = row.clientMessageId?.trim();
    const text = row.text;
    if (!clientMessageId || !text) {
      throw new Error(
        "Failed queue message is missing its clientMessageId or text and cannot be retried.",
      );
    }
    const sourceEpoch = this.sessionSourceEpoch;
    this.sessionStream.apply({
      session: target,
      laneKey: key,
      runtimeSessionId: lane.args.sessionId,
      op: "queue_transition",
      command: {
        ...row,
        state: "saving",
        error: undefined,
        errorCode: undefined,
        errorReason: undefined,
        deliveryEvidence: undefined,
      },
      correlationCurrent: true,
    });
    let outcome: unknown;
    try {
      outcome = await this.ctx.backend.invoke<unknown>("prompt", {
        ...lane.args,
        message: text,
        clientMessageId,
        retry: true,
      });
    } catch (error) {
      outcome = {
        disposition: "ack_pending_uncertain",
        sessionId: lane.args.sessionId,
        clientMessageId,
        error:
          error instanceof Error
            ? error.message.slice(0, 1000)
            : "Retry submission reply unavailable",
      };
    }
    const wire =
      outcome && typeof outcome === "object"
        ? (outcome as Record<string, unknown>)
        : {};
    if (sourceEpoch !== this.sessionSourceEpoch) return;
    if (
      lane.isCurrent() &&
      wire.disposition === "rejected_before_submission" &&
      wire.clientMessageId === clientMessageId &&
      wire.sessionId === lane.args.sessionId &&
      typeof wire.error === "string"
    ) {
      const rejection = new Error(wire.error);
      this.sessionStream.apply({
        session: target,
        laneKey: key,
        runtimeSessionId: lane.args.sessionId,
        op: "queue_transition",
        command: {
          ...row,
          state: "failed",
          error: rejection.message,
        },
        correlationCurrent: true,
      });
      throw rejection;
    }
    this.startSubmissionRecovery(target, authority, true);
    const exact =
      sourceEpoch === this.sessionSourceEpoch &&
      lane.isCurrent() &&
      (!this.sessionSourceGeneration ||
        wire.sourceGeneration === this.sessionSourceGeneration) &&
      wire.clientMessageId === clientMessageId &&
      wire.sessionId === lane.args.sessionId;
    const receipt =
      exact &&
      wire.disposition === "acknowledged" &&
      isQueueReceipt(wire.receipt) &&
      wire.receipt.clientMessageId === clientMessageId &&
      wire.receipt.sessionId === lane.args.sessionId
        ? wire.receipt
        : null;
    if (receipt) {
      this.sessionStream.apply({
        session: target,
        laneKey: key,
        runtimeSessionId: receipt.sessionId ?? lane.args.sessionId,
        op: "queue_transition",
        command: {
          commandId: receipt.commandId,
          clientMessageId: receipt.clientMessageId ?? clientMessageId,
          sessionId: receipt.sessionId ?? lane.args.sessionId,
          text,
          state: receipt.state,
          createdAt: Date.now(),
          revision: receipt.revision,
          sequence: receipt.seq,
          correlationOwned: true,
        },
        queueRevision: receipt.revision,
        queueSequence: receipt.seq,
        correlationCurrent: true,
      });
      return;
    }
    if (lane.isCurrent()) {
      this.sessionStream.apply({
        session: target,
        laneKey: key,
        runtimeSessionId: lane.args.sessionId,
        op: "queue_transition",
        command: {
          ...row,
          state: "saving",
          deliveryEvidence: "ack_pending_uncertain",
          ...(typeof wire.error === "string" ? { error: wire.error } : {}),
        },
        correlationCurrent: true,
      });
    }
  }

  dismissSessionOutgoing(target: string, rowId: string, authority?: NexusSessionLaneAuthority): boolean {
    return this.sessionOutgoing.dismiss(this.sessionLaneKey(target, authority), rowId);
  }

  markQueueFailed(
    target: string,
    text: string,
    clientMessageId: string,
    error: unknown,
    authority?: NexusSessionLaneAuthority,
  ): void {
    const sessionId = this.sessionForAgent(target, authority);
    this.sessionStream.apply({
      session: target,
      laneKey: this.sessionLaneKey(target, authority),
      runtimeSessionId: sessionId,
      op: "queue_transition",
      command: {
        commandId: clientMessageId,
        clientMessageId,
        sessionId,
        text,
        state: "failed",
        createdAt: Date.now(),
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }

  private captureQueueLane(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ) {
    const key = this.sessionLaneKey(target, authority);
    const captured = this.captureSessionMutation(target, authority);
    const args = captured.args;
    const gateway = this.store.getSnapshot().status?.gatewayUrl;
    const runtimeSessionId =
      this.sessionStream.getSnapshot(key).runtimeSessionId;
    return {
      key,
      args,
      isCurrent: () => {
        const currentArgs = this.sessionBackendArgs(target, authority);
        return (
          captured.isCurrent() &&
          gateway === this.store.getSnapshot().status?.gatewayUrl &&
          key === this.sessionLaneKey(target, authority) &&
          runtimeSessionId ===
            this.sessionStream.getSnapshot(key).runtimeSessionId &&
          args.agentId === currentArgs.agentId &&
          args.sessionId === currentArgs.sessionId
        );
      },
    };
  }

  /** The native send key releases every queued input on the captured lane. */
  async sendQueuedNow(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const lane = this.captureQueueLane(target, authority);
    const streamSnap = this.sessionStream.getSnapshot(lane.key);
    if (!streamSnap.queueAuthority.available) {
      throw new Error("Queue state unavailable");
    }
    const nq = streamSnap.nativeQueue;
    const bindingLost = this.hasPositiveBindingLossWitness(
      target,
      authority,
      streamSnap,
    );
    const observableTrayWaiting = Boolean(
      !bindingLost &&
        nq &&
        nq.trayObservable &&
        nq.sessionId === lane.args.sessionId &&
        nq.trayCount > 0 &&
        !nq.sending,
    );
    const waiting =
      observableTrayWaiting ||
      this.queueProjection(target, authority).messages.some(
        (message) =>
          message.deliveryEvidence === "native_queued" &&
          message.sessionId === lane.args.sessionId,
      );
    if (!waiting) {
      throw new Error("No messages are waiting in this agent's queue");
    }
    const { agentId, sessionId, expectedGatewayUrl: gateway, node } = lane.args;
    const status = this.store.getSnapshot().status;
    if (status?.sendNowAvailable !== true || status.gatewayUrl !== gateway) {
      throw new Error("Send queued now is unavailable on this Nexus daemon");
    }
    const key = sessionModelBindingKey({
      gateway,
      agentId,
      sessionId,
      ...(node ? { node } : {}),
    });
    const epoch = this.store.getSnapshot().sourceEpoch;
    const inflight = this.queuedSends.get(key);
    let send: Promise<unknown>;
    if (inflight) {
      if (inflight.epoch !== epoch) {
        throw new Error("Send now is already in progress for this agent; try again");
      }
      send = inflight.send;
    } else {
      const entry = {
        epoch,
        send: this.ctx.backend.invoke("send_now", lane.args).finally(() => {
          if (this.queuedSends.get(key) === entry) this.queuedSends.delete(key);
        }),
      };
      this.queuedSends.set(key, entry);
      send = entry.send;
    }
    await send;
    if (!lane.isCurrent()) {
      throw new Error("Send queued now completed after the captured session binding changed");
    }
  }

  async mutateQueue(
    target: string,
    action: "cancel" | "edit" | "reorder" | "redirect_now",
    options: {
      commandId?: string;
      text?: string;
      commandIds?: string[];
      expectedRevision?: number;
      expectedRevisions?: { commandId: string; revision: number }[];
    },
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const lane = this.captureQueueLane(target, authority);
    const { key } = lane;
    type MutationReceipt = {
      commandId?: string | null;
      sessionId?: string | null;
      state: NexusQueueState;
      steerCapability: NexusRedirectMode;
      revision?: number | null;
      seq: number;
    };
    const invokeMutation = (
      mutationOptions: typeof options,
    ): Promise<MutationReceipt> =>
      this.ctx.backend.invoke<MutationReceipt>("queue_mutate", {
        ...lane.args,
        action,
        ...mutationOptions,
        clientMutationId: makeClientCommandId(target),
      });
    let receipt: MutationReceipt | null = null;
    let mutationOptions = options;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        receipt = await invokeMutation(mutationOptions);
        break;
      } catch (error) {
        if (!lane.isCurrent()) return;
        if (!isSettledQueueMutationConflict(error)) throw error;
        await this.refreshQueueProjection(target, authority);
        if (!lane.isCurrent()) return;
        const current = options.commandId
          ? this.sessionStream
              .getSnapshot(key)
              .queueCommands.get(options.commandId)
          : null;
        // A stale Cancel is already satisfied when daemon truth no longer has
        // a pending command. Reconcile silently instead of stacking toasts.
        if (action === "cancel" && (!current || current.state !== "queued")) {
          return;
        }
        if (
          action === "cancel" &&
          attempt === 0 &&
          current?.revision !== undefined &&
          current.revision !== mutationOptions.expectedRevision
        ) {
          mutationOptions = {
            ...mutationOptions,
            expectedRevision: current.revision,
          };
          continue;
        }
        throw error;
      }
    }
    if (!receipt || !lane.isCurrent()) return;
    if (receipt.sessionId !== lane.args.sessionId) {
      throw new Error(
        `${action === "reorder" ? "Reorder" : "Queue"} outcome unconfirmed: acknowledgement does not match the captured runtime session`,
      );
    }
    if (action === "reorder") {
      if (!lane.args.sessionId || receipt.sessionId !== lane.args.sessionId) {
        throw new Error(
          "Reorder outcome unconfirmed: acknowledgement does not match the captured runtime session",
        );
      }
      try {
        await this.refreshQueueProjection(target, authority, receipt.seq);
      } catch (error) {
        throw new Error(
          `Reorder accepted, but queue projection refresh failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }
    const commandId = receipt.commandId ?? options.commandId;
    const current = commandId
      ? this.sessionStream.getSnapshot(key).queueCommands.get(commandId)
      : null;
    if (current && commandId) {
      this.sessionStream.apply({
        session: target,
        laneKey: key,
        runtimeSessionId:
          receipt.sessionId ?? this.sessionForAgent(target, authority),
        op: "queue_transition",
        command: {
          ...current,
          commandId,
          state: receipt.state,
          ...(action === "edit" && options.text ? { text: options.text } : {}),
          ...(action === "redirect_now" ? { mode: "redirect" } : {}),
          ...(receipt.revision !== null && receipt.revision !== undefined
            ? { revision: receipt.revision }
            : {}),
          sequence: receipt.seq,
        },
        queueRevision: receipt.seq,
        queueSequence: receipt.seq,
        redirectMode: receipt.steerCapability,
      });
    }
  }

  async refreshQueueProjection(
    target: string,
    authority?: NexusSessionLaneAuthority,
    minimumSequence?: number,
  ): Promise<void> {
    if (this.isSessionUnretained(target, authority)) return;
    const lane = this.captureQueueLane(target, authority);
    if (lane.args.node) return;
    const capturedMountEpoch = this.currentObserverMountEpoch(lane.key);
    const observationReadCurrent = this.sessionStream.captureActivityRead(
      lane.key,
    );
    const snapshot = await this.readSessionSource<unknown>("queue_snapshot", {
      name: lane.args.name,
      agentId: lane.args.agentId,
      sessionId: lane.args.sessionId,
      gateway: lane.args.expectedGatewayUrl,
    });
    if (!lane.isCurrent()) return;
    const mountEpochCurrent =
      this.currentObserverMountEpoch(lane.key) === capturedMountEpoch;
    if (isQueueSnapshotSessionNotRetained(snapshot)) {
      this.retireUnretainedSession(target, authority, {
        gateway: lane.args.expectedGatewayUrl,
        agentId: lane.args.agentId,
        sessionId: lane.args.sessionId,
      });
      return;
    }
    const mutation = normalizeQueueSnapshot(target, snapshot);
    if (
      minimumSequence !== undefined &&
      (!mutation || (mutation.queueSequence ?? 0) < minimumSequence)
    ) {
      throw new Error(
        "queue snapshot is older than the accepted reorder receipt",
      );
    }
    const runtimeSessionId = queueSnapshotSessionId(snapshot);
    if (
      minimumSequence !== undefined &&
      runtimeSessionId !== lane.args.sessionId
    ) {
      throw new Error(
        "queue snapshot does not match the captured runtime session",
      );
    }
    // Reorder confirmation never rebinds a lane. Ordinary refresh retains its
    // existing daemon-authoritative rollover behavior.
    let runtimeChanged = false;
    if (runtimeSessionId && minimumSequence === undefined) {
      runtimeChanged = this.bindRuntimeSession(
        target,
        runtimeSessionId,
        authority,
      );
      if (runtimeChanged && mountEpochCurrent) {
        void this.bootstrapSession(
          target,
          runtimeSessionId,
          false,
          authority,
        ).catch((error) =>
          this.ctx.fail(`nexus.observe_tail(${target})`, error),
        );
      }
    }
    if (mutation) {
      this.sessionStream.apply({
        ...mutation,
        correlationCurrent:
          mutation.sourceGeneration !== undefined &&
          mutation.sourceGeneration === this.sessionSourceGeneration,
        laneKey: lane.key,
        observationReadCurrent: mountEpochCurrent && observationReadCurrent(),
        liveTurnObserved: mountEpochCurrent,
      });
    }
  }

  /** Full-history Gateway polling reconciliation is permanently deleted.
   * Delivery confirmation is driven strictly by Nexus `delivery_status` events
   * and bounded cursor catch-up on reconnect/reopen; headless and headed lanes
   * never invoke `reconcile_native_queued` history rescans. */
  async reconcileNativeQueued(
    _target: string,
    _authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    return;
  }

  private startSubmissionRecovery(
    target: string,
    authority?: NexusSessionLaneAuthority,
    newSubmission = false,
  ): void {
    if (this.disposed || this.isSessionUnretained(target, authority)) return;
    const key = this.sessionLaneKey(target, authority);
    const existing = this.submissionRecoveryWatches.get(key);
    if (existing?.isCurrent()) {
      if (newSubmission) existing.wake();
      return;
    }
    existing?.unsubscribe();
    let lane: ReturnType<NexusUi["captureQueueLane"]>;
    try {
      lane = this.captureQueueLane(target, authority);
    } catch {
      return;
    }
    if (lane.args.node) return;
    let reconciled: { clientMessageId: string; commandId: string }[] = [];
    const inspectedSelectors = new Set<string>();
    let selectorEpoch = this.sessionSourceEpoch;
    const syncSelectorScope = () => {
      if (selectorEpoch === this.sessionSourceEpoch) return;
      selectorEpoch = this.sessionSourceEpoch;
      inspectedSelectors.clear();
    };
    const rememberSelector = (selector: NexusQueueDismissal) => {
      const id = JSON.stringify([
        selector.commandId,
        selector.clientMessageId ?? null,
      ]);
      const added = !inspectedSelectors.has(id);
      inspectedSelectors.delete(id);
      inspectedSelectors.add(id);
      // One viewport plus one bounded journal result; LRU refresh protects
      // still-visible IDs from old journal identities evicting them.
      while (inspectedSelectors.size > 256)
        inspectedSelectors.delete(inspectedSelectors.values().next().value!);
      return added;
    };
    const queueSelectors = () =>
      [...this.sessionStream.getSnapshot(key).queueCommands.values()]
        .filter((command) => !command.localProjectionId)
        .slice(-128)
        .map((command) => this.queueDismissalSelector(command));
    const labelInspection = (active: boolean) => {
      if (this.disposed || !lane.isCurrent()) return;
      for (const command of this.sessionStream
        .getSnapshot(key)
        .queueCommands.values()) {
        if (
          command.sequence ||
          command.localProjectionId ||
          command.correlationOwned === false ||
          !["ack_pending_uncertain", "reconciling"].includes(
            command.deliveryEvidence ?? "",
          )
        )
          continue;
        this.sessionStream.apply({
          session: target,
          laneKey: key,
          runtimeSessionId: lane.args.sessionId,
          op: "queue_transition",
          command: {
            ...command,
            deliveryEvidence: active ? "reconciling" : "ack_pending_uncertain",
          },
        });
      }
    };
    const inspect = async () => {
      if (this.disposed || !lane.isCurrent()) return false;
      if (lane.args.node) return false;
      labelInspection(true);
      if (!this.store.getSnapshot().status?.connected) return true;
      syncSelectorScope();
      const queueEntries = queueSelectors();
      for (const selector of queueEntries) rememberSelector(selector);
      const result = await this.readSessionSource<unknown>(
        "submission_recovery",
        {
          name: lane.args.name,
          agentId: lane.args.agentId,
          sessionId: lane.args.sessionId,
          gateway: lane.args.expectedGatewayUrl,
          reconciled,
          queueEntries,
        },
      );
      if (this.disposed || !lane.isCurrent()) return false;
      if (!result || typeof result !== "object")
        throw new Error("Invalid submission inspection");
      const wire = result as Record<string, unknown>;
      if (isQueueSnapshotSessionNotRetained(wire)) {
        this.retireUnretainedSession(target, authority, {
          gateway: lane.args.expectedGatewayUrl,
          agentId: lane.args.agentId,
          sessionId: lane.args.sessionId,
        });
        return false;
      }
      if (
        wire.sessionId !== lane.args.sessionId ||
        !Array.isArray(wire.entries) ||
        wire.entries.length > 128 ||
        typeof wire.sourceGeneration !== "string" ||
        wire.sourceGeneration !== this.sessionSourceGeneration
      )
        throw new Error("Foreign submission inspection");
      // A missing list can only show rows again (never hide one); the backend always sends it.
      const dismissed = parseQueueDismissals(wire.dismissed ?? []);
      if (!dismissed) throw new Error("Invalid queue dismissal inspection");
      syncSelectorScope();
      for (const selector of queueEntries) rememberSelector(selector);
      this.sessionStream.restoreQueueDismissals(key, dismissed);
      reconciled = [];
      for (const value of wire.entries) {
        if (!value || typeof value !== "object") continue;
        const entry = value as Record<string, unknown>;
        if (
          typeof entry.clientMessageId !== "string" ||
          !entry.clientMessageId ||
          typeof entry.text !== "string" ||
          (entry.operation !== "prompt" && entry.operation !== "steer")
        )
          continue;
        const original = [
          ...this.sessionStream.getSnapshot(key).queueCommands.values(),
        ].find((command) =>
          this.isCurrentQueueCorrelation(
            command,
            entry.clientMessageId as string,
          ),
        );
        const command =
          entry.status === "accepted"
            ? normalizeQueueSnapshot(target, {
                sessionId: lane.args.sessionId,
                commands: [entry.command],
              })?.commands?.[0]
            : null;
        if (
          command &&
          command.correlationOwned === true &&
          command.clientMessageId === entry.clientMessageId &&
          command.sessionId === lane.args.sessionId &&
          (command.sequence ?? 0) > 0 &&
          (command.revision ?? 0) > 0
        ) {
          rememberSelector(this.queueDismissalSelector(command));
          this.sessionStream.apply({
            session: target,
            laneKey: key,
            runtimeSessionId: lane.args.sessionId,
            op: "queue_inspection",
            command: { ...command, text: command.text || entry.text },
            correlationCurrent: true,
            queueSequence:
              typeof entry.lookupSequence === "number"
                ? entry.lookupSequence
                : undefined,
            queueRevision:
              typeof entry.lookupRevision === "number"
                ? entry.lookupRevision
                : undefined,
          });
          const applied = this.sessionStream
            .getSnapshot(key)
            .queueCommands.get(command.commandId);
          // Retire the journal record only once the daemon's own command
          // ledger shows a terminal state. A still queued/claimed/started
          // command keeps being inspected (bounded schedule) so its
          // completion settles Dispatching even when observe is down.
          if (
            applied?.correlationOwned === true &&
            applied.clientMessageId === entry.clientMessageId &&
            applied.deliveryEvidence !== "terminal_uncertain" &&
            ["completed", "failed", "cancelled"].includes(applied.state)
          ) {
            reconciled.push({
              clientMessageId: entry.clientMessageId,
              commandId: command.commandId,
            });
          }
        } else if (!original) {
          rememberSelector({
            commandId: entry.clientMessageId,
            clientMessageId: entry.clientMessageId,
          });
          this.sessionStream.apply({
            session: target,
            laneKey: key,
            runtimeSessionId: lane.args.sessionId,
            op: "queue_transition",
            command: {
              commandId: entry.clientMessageId,
              clientMessageId: entry.clientMessageId,
              sessionId: lane.args.sessionId,
              text: entry.text,
              mode: entry.operation === "steer" ? "redirect" : "queue",
              state: "saving",
              createdAt:
                typeof entry.createdAt === "number"
                  ? entry.createdAt
                  : Date.now(),
              deliveryEvidence: "reconciling",
            },
          });
        }
      }
      return wire.entries.length > 0;
    };
    const exhausted = () => labelInspection(false);
    const wake = () => this.submissionRecovery.wake(key, inspect, exhausted);
    let previousCommands = this.sessionStream.getSnapshot(key).queueCommands;
    for (const selector of queueSelectors()) rememberSelector(selector);
    const unsubscribe = this.sessionStream.subscribe(() => {
      if (this.disposed || !lane.isCurrent()) return;
      const commands = this.sessionStream.getSnapshot(key).queueCommands;
      if (
        commands === previousCommands &&
        selectorEpoch === this.sessionSourceEpoch
      ) return;
      previousCommands = commands;
      syncSelectorScope();
      let added = false;
      for (const selector of queueSelectors()) {
        if (rememberSelector(selector)) added = true;
      }
      // Only newly visible selectors rearm reads. Text, sequence, and activity
      // changes do not reset the bounded original-submission recovery budget.
      if (added) wake();
    });
    this.submissionRecoveryWatches.set(key, {
      isCurrent: lane.isCurrent,
      wake,
      unsubscribe,
    });
    if (newSubmission || existing) wake();
    else this.submissionRecovery.ensure(key, inspect, exhausted);
  }

  private queueDismissalSelector(
    command: NexusQueueCommand,
  ): NexusQueueDismissal {
    return {
      commandId: command.commandId,
      ...(command.clientMessageId &&
      this.isCurrentQueueCorrelation(command, command.clientMessageId)
        ? { clientMessageId: command.clientMessageId }
        : {}),
    };
  }

  async dismissQueueMessage(
    target: string,
    commandId: string,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    this.assertGatewayOnline();
    const key = this.sessionLaneKey(target, authority);
    const command = this.sessionStream
      .getSnapshot(key)
      .queueCommands.get(commandId);
    if (!command) return;
    // Unbound local failures and revoked local projections have no current
    // authenticated remote identity. They remain local viewport cleanup.
    if (
      command.localProjectionId ||
      (!command.sessionId && !this.memberForAgent(target, authority))
    ) {
      this.sessionStream.dismissQueueCommand(key, commandId);
      return;
    }
    const lane = this.captureQueueLane(target, authority);
    const sourceGeneration = this.sessionSourceGeneration;
    const sourceEpoch = this.sessionSourceEpoch;
    if (this.disposed || this.sessionLoginPending || !sourceGeneration)
      throw new Error(
        "Queue dismissal requires a current authenticated source",
      );
    if (command.sessionId && command.sessionId !== lane.args.sessionId)
      throw new Error(
        "Queue dismissal does not match the captured runtime session",
      );
    const selector = this.queueDismissalSelector(command);
    // What the row showed when clicked, recorded for diagnostics only: the
    // dismissal is final whatever evidence arrives later.
    const evidence = UNCONFIRMED_DELIVERY.has(command.deliveryEvidence ?? "")
      ? "unconfirmed"
      : "other";
    const result = await this.ctx.backend.invoke<unknown>("queue_dismiss", {
      name: lane.args.name,
      agentId: lane.args.agentId,
      sessionId: lane.args.sessionId,
      gateway: lane.args.expectedGatewayUrl,
      sourceGeneration,
      ...selector,
      evidence,
    });
    if (
      this.disposed ||
      !lane.isCurrent() ||
      sourceEpoch !== this.sessionSourceEpoch ||
      sourceGeneration !== this.sessionSourceGeneration
    ) return;
    const wire =
      result && typeof result === "object"
        ? (result as Record<string, unknown>)
        : null;
    const dismissed = parseQueueDismissals(wire?.dismissed);
    if (
      wire?.sourceGeneration !== sourceGeneration ||
      wire.sessionId !== lane.args.sessionId ||
      !dismissed ||
      dismissed.length !== 1 ||
      dismissed[0]?.commandId !== selector.commandId ||
      (dismissed[0].clientMessageId !== undefined &&
        dismissed[0].clientMessageId !== selector.clientMessageId) ||
      (dismissed[0].evidence !== undefined &&
        dismissed[0].evidence !== evidence)
    )
      throw new Error(
        "Queue dismissal acknowledgement does not match the captured row",
      );
    this.sessionStream.restoreQueueDismissals(key, [{ ...dismissed[0]!, evidence }]);
  }

  /** Immediate redirect through the daemon-advertised adapter. */
  async steerSession(
    target: string,
    text: string,
    clientMessageId = this.createSessionMessageId(target),
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const lane = this.captureSessionMutation(target, authority);
    if (lane.args.node && !this.isOwnerRemoteNode(lane.args.node)) {
      throw new Error("Cannot steer a non-owner remote peer session.");
    }
    const safeText = this.prepareSessionPromptText(target, text, authority);
    const sourceEpoch = this.sessionSourceEpoch;
    this.beginSessionOutgoing(target, safeText, clientMessageId, authority, "steer");
    this.markQueueSaving(target, safeText, clientMessageId, authority);
    let result: Record<string, unknown>;
    try {
      result = await this.ctx.backend.invoke<Record<string, unknown>>("steer", {
        ...lane.args,
        message: safeText,
        clientMessageId,
      });
    } catch (error) {
      result = {
        error:
          error instanceof Error
            ? error.message.slice(0, 1000)
            : "Redirect reply unavailable",
      };
    }
    if (!lane.isCurrent()) {
      // Dispatch may already have happened on the captured lane. A throw
      // would restore the draft for a fresh-ID send on the replacement.
      // Keep the original backend inspection; do not mutate the new lane.
      return;
    }
    if (sourceEpoch !== this.sessionSourceEpoch) return;
    if (
      result?.disposition === "rejected_before_submission" &&
      result.clientMessageId === clientMessageId &&
      result.sessionId === lane.args.sessionId &&
      typeof result.error === "string"
    ) {
      const error = new Error(result.error);
      this.markQueueFailed(target, text, clientMessageId, error, authority);
      const laneKey = this.sessionLaneKey(target, authority);
      if (isActiveTurnRequiredError(error)) {
        // Nexus proved zero side effects (`rejected_before_submission`) because no turn is
        // active. Remove the rejected steer artifacts, clear stale busy/turn-active state even if a
        // stale observation owner is held, and send the message as a normal new prompt.
        this.sessionOutgoing.discard(laneKey, clientMessageId);
        this.sessionStream.dismissQueueCommand(laneKey, clientMessageId);
        try {
          await this.refreshQueueProjection(target, authority);
        } catch (refreshError) {
          this.ctx.fail(`nexus.queue_snapshot(${target})`, refreshError);
        }
        if (lane.isCurrent()) {
          this.sessionStream.apply({
            session: laneKey,
            laneKey,
            runtimeSessionId: lane.args.sessionId,
            op: "turn_active",
            turnActive: false,
            turnEndObserved: false,
            forceClearIdle: true,
          });
        }
        if (lane.isCurrent() && sourceEpoch === this.sessionSourceEpoch) {
          await this.send("session", target, text, {
            sessionAuthority: authority,
          });
          return;
        }
        throw error;
      }
      const inBubble = this.sessionOutgoing.refuse(
        laneKey, clientMessageId, error.message, true,
      );
      if (inBubble) return;
      throw error;
    }
    // Even a successful native acknowledgement has no durable command mapping
    // here. The original-ID read supplies that mapping without dispatching.
    this.sessionStream.apply({
      session: target,
      laneKey: this.sessionLaneKey(target, authority),
      runtimeSessionId: lane.args.sessionId,
      op: "queue_transition",
      command: {
        commandId: clientMessageId,
        clientMessageId,
        sessionId: lane.args.sessionId,
        text,
        mode: "redirect",
        state: "saving",
        createdAt: Date.now(),
        deliveryEvidence: "reconciling",
      },
    });
    this.startSubmissionRecovery(target, authority, true);
  }

  /** Stop the active turn without replacement input (the visible session
   * Stop). The backend returns only after the interrupt.ack AND the
   * completed caller-bound command.receipt both arrive. */
  async interruptSession(
    target: string,
    clientMessageId = this.createSessionMessageId(target),
    authority?: NexusSessionLaneAuthority,
    options?: { clientClickedAtMs?: number },
  ): Promise<{ interrupted: boolean; held?: boolean; reason?: string }> {
    const clientClickedAtMs = options?.clientClickedAtMs ?? Date.now();
    const lane = this.captureSessionMutation(target, authority);
    const stopLaneKey = this.sessionLaneKey(target, authority);
    // Coalesce concurrent Stop/Retry invocations on the same lane so rapid retries while
    // a cancel is in flight are strictly idempotent.
    const existingInterrupt = stopLaneKey
      ? this.pendingInterruptByLane.get(stopLaneKey)
      : undefined;
    if (existingInterrupt) {
      return existingInterrupt;
    }
    if (stopLaneKey) {
      this.apiErrorAutoContinue.markOperatorStop(stopLaneKey);
    }
    this.registerPendingStopDiagnostic({
      target,
      authority,
      laneArgs: lane.args,
      clientMessageId,
      clickedAtMs: clientClickedAtMs,
    });
    const runInterrupt = (async (): Promise<{
      interrupted: boolean;
      held?: boolean;
      reason?: string;
    }> => {
      let result: {
        sessionId?: string;
        interrupted?: boolean;
        held?: boolean;
        reason?: string;
      };
      try {
        result = await this.ctx.backend.invoke<{
          sessionId?: string;
          interrupted?: boolean;
          held?: boolean;
          reason?: string;
        }>("interrupt", {
          ...lane.args,
          clientMessageId,
          clientClickedAtMs,
        });
      } catch (error) {
        this.pendingStopDiagnostics.delete(clientMessageId);
        throw error;
      }
      if (!lane.isCurrent() || result?.sessionId !== lane.args.sessionId) {
        this.pendingStopDiagnostics.delete(clientMessageId);
        throw new Error(
          "Interrupt acknowledgement does not match the captured session binding",
        );
      }
      if (result?.reason === "idle" && stopLaneKey) {
        // Nexus explicitly verified this session is already idle; clear any stale
        // local turnActive flag immediately (even if a stale observation owner is held).
        this.sessionStream.apply({
          session: stopLaneKey,
          laneKey: stopLaneKey,
          runtimeSessionId: lane.args.sessionId,
          op: "turn_active",
          turnActive: false,
          turnEndObserved: true,
          forceClearIdle: true,
        });
      }
      const pending = this.pendingStopDiagnostics.get(clientMessageId);
      if (pending) {
        pending.rpcSettled = true;
        pending.rpcInterrupted =
          typeof result?.interrupted === "boolean" ? result.interrupted : null;
        if (pending.pendingClear) {
          this.pendingStopDiagnostics.delete(clientMessageId);
          this.emitStopClearDiagnostic(
            clientMessageId,
            pending.sessionId,
            pending.isRemote,
            pending.pendingClear,
            pending.rpcInterrupted,
          );
        }
      }
      return {
        interrupted: result?.interrupted === true,
        ...(typeof result?.held === "boolean" ? { held: result.held } : {}),
        ...(typeof result?.reason === "string" && result.reason.trim()
          ? { reason: result.reason.trim() }
          : {}),
      };
    })();
    if (stopLaneKey) {
      this.pendingInterruptByLane.set(stopLaneKey, runInterrupt);
    }
    try {
      return await runInterrupt;
    } finally {
      if (stopLaneKey && this.pendingInterruptByLane.get(stopLaneKey) === runInterrupt) {
        this.pendingInterruptByLane.delete(stopLaneKey);
      }
    }
  }

  private emitStopClearDiagnostic(
    clientMessageId: string,
    sessionId: string,
    isRemote: boolean,
    clear: {
      clearedAtMs: number;
      elapsedMs: number;
      hasObservationOwner: boolean;
      observationRevision: number | null;
      verifiedOwnedIdle: boolean;
    },
    rpcInterrupted: boolean | null,
  ): void {
    if (typeof this.ctx.backend?.invoke !== "function") return;
    const attribution: "effect" | "observation" =
      rpcInterrupted === true && clear.verifiedOwnedIdle
        ? "effect"
        : "observation";
    void Promise.resolve(
      this.ctx.backend.invoke("stop_diag", {
        clientMessageId,
        sessionId,
        isRemote,
        clearedAtMs: clear.clearedAtMs,
        hasObservationOwner: clear.hasObservationOwner,
        observationRevision: clear.observationRevision,
        elapsedMs: clear.elapsedMs,
        attribution,
        ...(typeof rpcInterrupted === "boolean"
          ? { interrupted: rpcInterrupted }
          : {}),
      }),
    ).catch((err) => {
      console.warn("[lens.nexus] stop_diag emit failed:", err);
    });
  }

  private registerPendingStopDiagnostic(input: {
    target: string;
    authority?: NexusSessionLaneAuthority;
    laneArgs: {
      agentId: string;
      sessionId: string;
      expectedGatewayUrl: string;
      node?: string;
    };
    clientMessageId: string;
    clickedAtMs: number;
  }): void {
    try {
      const exactAuthority: NexusSessionLaneAuthority = {
        agentId: input.laneArgs.agentId,
        sessionId: input.laneArgs.sessionId,
        gatewayUrl: input.laneArgs.expectedGatewayUrl,
        ...(input.laneArgs.node ? { node: input.laneArgs.node } : {}),
      };
      const primaryKey = this.sessionLaneKey(input.target, input.authority);
      const exactKey = this.sessionLaneKey(input.target, exactAuthority);
      let laneKey = primaryKey;
      if (input.authority === undefined && exactKey !== primaryKey) {
        const exactSnap = this.sessionStream.getSnapshot(exactKey);
        const primarySnap = this.sessionStream.getSnapshot(primaryKey);
        if (
          exactSnap.runtimeSessionId === input.laneArgs.sessionId ||
          exactSnap.revision > 0
        ) {
          laneKey = exactKey;
        } else if (
          primarySnap.runtimeSessionId === input.laneArgs.sessionId ||
          primarySnap.revision > 0
        ) {
          laneKey = primaryKey;
        } else {
          laneKey = exactKey;
        }
      }
      const snap = this.sessionStream.getSnapshot(laneKey);
      const isLiveForSession =
        snap.revision > 0 &&
        snap.runtimeSessionId === input.laneArgs.sessionId &&
        snap.observation?.state !== "unknown" &&
        snap.observation?.state !== "unavailable";
      if (this.pendingStopDiagnostics.size >= 32) {
        const oldest = this.pendingStopDiagnostics.keys().next().value;
        if (typeof oldest === "string") {
          this.pendingStopDiagnostics.delete(oldest);
        }
      }
      this.pendingStopDiagnostics.set(input.clientMessageId, {
        laneKey,
        sessionId: input.laneArgs.sessionId,
        isRemote: Boolean(input.laneArgs.node),
        clickedAtMs: input.clickedAtMs,
        registeredAtMs: Date.now(),
        sawTurnActiveTrue: isLiveForSession && snap.turnActive,
        sawLiveSnapshot: isLiveForSession,
        rpcSettled: false,
        rpcInterrupted: null,
      });
    } catch {
      // Diagnostic only; never interfere with Stop execution.
    }
  }

  private checkPendingStopDiagnostics(): void {
    if (this.disposed || this.pendingStopDiagnostics.size === 0) return;
    try {
      const nowMs = Date.now();
      for (const [clientMessageId, entry] of this.pendingStopDiagnostics) {
        if (nowMs - entry.registeredAtMs > 60_000) {
          this.pendingStopDiagnostics.delete(clientMessageId);
          continue;
        }
        const snap = this.sessionStream.getSnapshot(entry.laneKey);
        if (snap.revision === 0 || !snap.runtimeSessionId) {
          // Stream/cache eviction or discard must never be misclassified as UI clear.
          if (entry.sawLiveSnapshot) {
            this.pendingStopDiagnostics.delete(clientMessageId);
          }
          continue;
        }
        if (snap.runtimeSessionId !== entry.sessionId) {
          this.pendingStopDiagnostics.delete(clientMessageId);
          continue;
        }
        if (
          snap.observation?.state === "unknown" ||
          snap.observation?.state === "unavailable"
        ) {
          continue;
        }
        entry.sawLiveSnapshot = true;
        if (snap.turnActive) {
          entry.sawTurnActiveTrue = true;
          entry.pendingClear = undefined;
          continue;
        }
        if (entry.sawTurnActiveTrue && !snap.turnActive) {
          const clearedAtMs = Date.now();
          const clear = {
            clearedAtMs,
            elapsedMs: Math.max(0, clearedAtMs - entry.clickedAtMs),
            hasObservationOwner: Boolean(snap.observation?.owner),
            observationRevision: snap.observation?.revision ?? null,
            verifiedOwnedIdle:
              snap.observation?.state === "verifiedIdle" &&
              Boolean(snap.observation?.owner),
          };
          if (entry.rpcSettled) {
            this.pendingStopDiagnostics.delete(clientMessageId);
            this.emitStopClearDiagnostic(
              clientMessageId,
              entry.sessionId,
              entry.isRemote,
              clear,
              entry.rpcInterrupted,
            );
          } else {
            entry.pendingClear = clear;
          }
        }
      }
    } catch {
      // Diagnostic only; never affect UI state or throw.
    }
  }

  /** Open a conversation as a SIDE CHAT in the right rail (Operator's "side
   * chat" — inspect a thread/lane without leaving the current view). */
  openSideChat(
    mode: ConversationMode,
    target: string | undefined,
    me?: string,
    view?: "brief",
    options: OpenSideChatOptions = {},
  ): void {
    const trimmedTarget = target?.trim();
    if (!trimmedTarget) return;
    const { params, chatBinding } = this.buildConversationOpenSpec(mode, trimmedTarget, {
      authority: options.authority,
      me,
      view,
    });
    if (mode === "dm" && options.moveToRegion) {
      this.markDraftTransferForDm({
        gatewayUrl: params.gatewayUrl,
        target: params.target,
        agentId: params.agentId,
        node: params.node,
        me: params.me,
      });
    } else if (mode === "thread" && options.moveToRegion) {
      this.markDraftTransferForThread({
        gatewayUrl:
          typeof params.gatewayUrl === "string"
            ? params.gatewayUrl
            : this.store.getSnapshot().status?.gatewayUrl,
        threadId: typeof params.threadId === "string" ? params.threadId : undefined,
        target: trimmedTarget,
      });
    }
    this.ctx.nav.openSurface(NEXUS_CONVERSATION_SURFACE_ID, params, {
      title: conversationTitle(mode, trimmedTarget),
      chatBinding,
      regionAffinity: "right",
      ...(options.placement ? { placement: options.placement } : {}),
      ...(options.moveToRegion ? { moveToRegion: true } : {}),
      ...(options.floating ? { floating: true } : {}),
    });
  }

  isOwnerRemoteNode(node: string | null | undefined): boolean {
    return lookupOwnerRemoteNode(this.store, node);
  }

  /** Open an agent SESSION: the transcript in the main lane AND the brief
   * in the right rail (the i chip). Clicking an agent must never hide the
   * messages/history — the brief rides alongside, not instead. Moves an
   * already-open rail/floating tab for the same session instead of duplicating. */
  openAgentSession(
    target: string | undefined,
    authority?: NexusSessionLaneAuthority,
    options?: { asTab?: boolean },
  ): void {
    if (!target) return;
    const { target: openTarget, exact, isRemote } =
      resolveIntentionalAgentOpenTarget(this, target, authority);
    const openNode =
      exact?.node ?? remoteNodeOf(this.memberForAgent(openTarget, exact)) ?? null;
    const openMode =
      !isRemote || resolveUiOwnerRemoteNode(this, openNode) ? "session" : "dm";
    if (openMode === "session" && exact) {
      this.markDraftTransferForSession(exact);
    }
    this.openConversation(openMode, openTarget, exact, {
      moveToRegion: true,
      ...(options?.asTab ? { asTab: true } : {}),
    });
    // The phone has one page, not a companion rail. Its header opens the
    // exact lane's Brief on request; auto-opening it would cover the chat.
    const phone = typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-phone");
    if (!phone && openMode === "session" && !this.store.getSnapshot().gatewayOffline) {
      this.openAgentBrief(openTarget, exact);
    }
  }

  /** Open an agent SESSION in the right rail (real move if already open in
   * main/floating, no duplicates; same exact session authority as openAgentSession). */
  openAgentSessionInRail(
    target: string | undefined,
    authority?: NexusSessionLaneAuthority,
    placement: "rail" | "float" = "rail",
  ): void {
    if (!target) return;
    if (typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-phone")) {
      this.openAgentSession(target, authority);
      return;
    }
    const { target: openTarget, exact, isRemote } =
      resolveIntentionalAgentOpenTarget(this, target, authority);
    const openNode =
      exact?.node ?? remoteNodeOf(this.memberForAgent(openTarget, exact)) ?? null;
    const openMode =
      !isRemote || resolveUiOwnerRemoteNode(this, openNode) ? "session" : "dm";
    if (openMode === "session" && exact) {
      this.markDraftTransferForSession(exact);
    }
    this.openSideChat(openMode, openTarget, undefined, undefined, {
      authority: exact,
      moveToRegion: true,
      ...(placement === "float" ? { floating: true } : {}),
    });
  }

  private readonly pendingDraftTransfers = new Map<
    string,
    { deadline: number; claimedBySurfaceId?: string | null }
  >();

  markDraftTransferForSession(authority: NexusSessionLaneAuthority): void {
    const gatewayUrl =
      authority.gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl ?? "";
    if (!gatewayUrl || !authority.agentId || !authority.sessionId) return;
    const node = authority.node?.trim().toLowerCase() || "";
    const key = node
      ? JSON.stringify([gatewayUrl.trim(), authority.agentId.trim(), authority.sessionId.trim(), node])
      : JSON.stringify([gatewayUrl.trim(), authority.agentId.trim(), authority.sessionId.trim()]);
    this.pendingDraftTransfers.set(key, { deadline: Date.now() + 2_000 });
  }

  markDraftTransferForDm(input: {
    gatewayUrl?: string | null;
    target?: string | null;
    agentId?: string | null;
    node?: string | null;
    me?: string | null;
    operator?: string | null;
  }): void {
    const key = dmDraftTransferKey({
      ...input,
      gatewayUrl: input.gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl ?? "",
      operator: input.operator ?? this.identityName(),
    });
    if (!key) return;
    this.pendingDraftTransfers.set(key, { deadline: Date.now() + 2_000 });
  }

  markDraftTransferForThread(input: {
    gatewayUrl?: string | null;
    threadId?: string | null;
    target?: string | null;
  }): void {
    const gatewayUrl = (
      input.gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl ?? ""
    ).trim();
    if (!gatewayUrl) return;
    const threadId = input.threadId?.trim() ?? "";
    const target = input.target?.trim() ?? "";
    const key = threadId
      ? JSON.stringify(["thread", gatewayUrl, threadId])
      : target
        ? JSON.stringify(["thread-name", gatewayUrl, target])
        : null;
    if (!key) return;
    this.pendingDraftTransfers.set(key, { deadline: Date.now() + 2_000 });
  }

  consumeDraftTransferForSession(
    key: string,
    targetSurfaceId?: string | null,
  ): boolean {
    const entry = this.pendingDraftTransfers.get(key);
    if (!entry || entry.deadline <= Date.now()) {
      this.pendingDraftTransfers.delete(key);
      return false;
    }
    if (targetSurfaceId) {
      if (
        entry.claimedBySurfaceId &&
        entry.claimedBySurfaceId !== targetSurfaceId
      ) {
        return false;
      }
      entry.claimedBySurfaceId = targetSurfaceId;
      return true;
    }
    this.pendingDraftTransfers.delete(key);
    return true;
  }

  /** Open an agent's SESSION BRIEF in the right rail. The brief surface has
   * presentation:"inspector" — the header strip shows it under the ⓘ chip
   * (highlighted while active), never as a named tab. Named side-chat tabs
   * are for DMs. */
  openAgentBrief(target: string | undefined, authority?: NexusSessionLaneAuthority): void {
    if (!target) return;
    const member = this.memberForAgent(target, authority);
    const memberNode = remoteNodeOf(member);
    const exact = normalizeSessionLaneAuthority(
      authority ??
        (member?.agentId && member.sessionId
          ? {
              agentId: member.agentId,
              sessionId: member.sessionId,
              ...(memberNode ? { node: memberNode } : {}),
            }
          : undefined),
    );
    if (exact?.node && !resolveUiOwnerRemoteNode(this, exact.node)) return;
    // The brief of a captured lane (the ⓘ gesture passes the active lane's
    // ids) stays on that lane's captured Gateway.
    const lane = this.lane;
    const laneGateway =
      lane?.gatewayUrl && lane.target === target && exact &&
      lane.agentId === exact.agentId && lane.sessionId === exact.sessionId &&
      (lane.node ?? null) === (exact.node ?? null)
        ? lane.gatewayUrl : undefined;
    const params = {
      target,
      ...(exact ?? {}),
      gatewayUrl: exact?.gatewayUrl ?? laneGateway ?? this.store.getSnapshot().status?.gatewayUrl ?? "",
    };
    this.ctx.nav.openSurface(
      "nexus-agent-brief",
      params,
      { title: member?.name ?? target },
    );
    // Retarget an already-open brief (kernel dedupes by surface identity).
    window.dispatchEvent(
      new CustomEvent("lens:nexus-agent-brief-params", { detail: params }),
    );
  }

  /** Open a THREAD's brief in the right rail — the ⓘ gesture for thread
   * lanes. Same inspector pattern as the agent brief: one shared kernel
   * renderer, thread-lane contract. */
  openThreadBrief(
    target: string | undefined,
    gatewayUrl?: string,
    threadId?: string,
  ): void {
    if (!target) return;
    const lane = this.lane;
    const laneGateway =
      lane?.mode === "thread" && lane.target === target && lane.gatewayUrl
        ? lane.gatewayUrl
        : undefined;
    const snapshot = this.store.getSnapshot();
    const resolvedGateway =
      gatewayUrl ?? laneGateway ?? snapshot.status?.gatewayUrl ?? undefined;
    const resolvedThreadId =
      threadId ??
      snapshot.threads.find((candidate) => candidate.name === target)?.threadId ??
      undefined;
    const params = {
      target,
      ...(resolvedGateway ? { gatewayUrl: resolvedGateway } : {}),
      ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
    };
    this.ctx.nav.openSurface(
      "nexus-thread-brief",
      params,
      { title: `#${target}` },
    );
    window.dispatchEvent(
      new CustomEvent("lens:nexus-thread-brief-params", { detail: params }),
    );
  }

  /** Sync cache lookup for a bus message; a miss kicks off the async fetch
   * so the conversation's 2s live-follow tick picks it up next rebuild. */
  resolvedMessage(id: string): NexusResolvedMessage | null {
    const hit = this.messageCache.get(id);
    if (hit) {
      this.messageCache.delete(id);
      this.messageCache.set(id, hit);
      return hit;
    }
    if (!this.messageInFlight.has(id) && !this.messageFailed.has(id)) {
      this.messageInFlight.add(id);
      void this.ctx.backend
        .invoke<NexusResolvedMessage | null>("read_message", { id })
        .then((message) => {
          if (message) {
            this.messageCache.delete(id);
            this.messageCache.set(id, message);
            while (this.messageCache.size > NexusUi.MESSAGE_CACHE_MAX) {
              const oldest = this.messageCache.keys().next().value;
              if (oldest === undefined) break;
              this.messageCache.delete(oldest);
            }
          } else {
            this.messageFailed.delete(id);
            this.messageFailed.add(id);
            while (this.messageFailed.size > NexusUi.MESSAGE_FAILED_MAX) {
              const oldest = this.messageFailed.values().next().value;
              if (oldest === undefined) break;
              this.messageFailed.delete(oldest);
            }
          }
        })
        .catch(() => {
          // Routine, not an error: ids outside the operator's read scope
          // won't resolve — the chip keeps its raw payload. Remember the
          // failure so the 2s live-follow tick doesn't retry forever.
          this.messageFailed.delete(id);
          this.messageFailed.add(id);
          while (this.messageFailed.size > NexusUi.MESSAGE_FAILED_MAX) {
            const oldest = this.messageFailed.values().next().value;
            if (oldest === undefined) break;
            this.messageFailed.delete(oldest);
          }
        })
        .finally(() => this.messageInFlight.delete(id));
    }
    return null;
  }

  /** Create a channel then refresh (+ optionally open it). */
  async createThread(
    name: string,
    members: string[] = [],
    options?: { expectedGatewayUrl?: string | null; open?: boolean },
  ): Promise<void> {
    this.assertGatewayOnline();
    const clean = name.trim().replace(/^#+\s*/, "");
    if (!clean) return;
    try {
      await this.ctx.backend.invoke("create_thread", {
        name: clean,
        ...(members.length ? { members } : {}),
        ...(options?.expectedGatewayUrl
          ? { expectedGatewayUrl: options.expectedGatewayUrl }
          : {}),
      });
      await this.store.refresh();
      if (options?.open !== false) {
        this.openConversation("thread", clean);
      }
    } catch (error) {
      this.ctx.fail("nexus.create_thread", error);
      throw error;
    }
  }

  async renameThread(name: string, nextName: string): Promise<string | null> {
    this.assertGatewayOnline();
    const oldName = name.trim().replace(/^#+\s*/, "");
    const clean = nextName.trim().replace(/^#+\s*/, "");
    if (!oldName || !clean) return null;
    if (oldName === clean) return clean;
    try {
      await this.ctx.backend.invoke("rename_thread", {
        name: oldName,
        newName: clean,
      });
      await this.store.refresh();
      this.openConversation("thread", clean);
      return clean;
    } catch (error) {
      this.ctx.fail(`nexus.rename_thread(${oldName})`, error);
      throw error;
    }
  }

  private remoteAgentMutationError(
    action: "rename" | "kill" | "delete",
    source: string,
    currentName?: string,
    authority?: { node?: string | null },
  ): string | null {
    const verb = action === "kill" ? "stopped" : `${action}d`;
    const explicitNode = authority?.node?.trim().toLowerCase() || null;
    if (explicitNode) {
      if (action === "rename" || !resolveUiOwnerRemoteNode(this, explicitNode)) {
        return `Remote agents cannot be ${verb} from this machine.`;
      }
      return null;
    }
    const stableSource = source.trim();
    const cleanName = currentName?.trim() ?? "";
    const members = this.store.getSnapshot().members;
    const bySource = members.filter(
      (member) =>
        member.agentId?.trim() === stableSource ||
        member.sessionId?.trim() === stableSource ||
        member.name === stableSource,
    );
    const exactNamed = cleanName
      ? bySource.filter((member) => member.name === cleanName)
      : [];
    const candidates =
      exactNamed.length > 0
        ? exactNamed
        : cleanName
          ? members.filter((member) => member.name === cleanName)
          : bySource;
    if (candidates.length > 0 && candidates.every((member) => isRemoteMember(member))) {
      const candidateNodes = new Set(
        candidates.map((member) => remoteNodeOf(member)).filter((n): n is string => Boolean(n)),
      );
      const uniqueOwnerNode =
        action !== "rename" &&
        candidateNodes.size === 1 &&
        resolveUiOwnerRemoteNode(this, [...candidateNodes][0]!);
      if (!uniqueOwnerNode) {
        return `Remote agents cannot be ${verb} from this machine.`;
      }
    }
    return null;
  }

  /** Rename a Nexus identity through the daemon's admin command spine.
   * ``source`` is immutable identity, never the mutable roster label. */
  async renameAgent(
    source: string,
    currentName: string,
    nextName: string,
    authority?: { node?: string | null },
  ): Promise<string | null> {
    this.assertGatewayOnline();
    const stableSource = source.trim();
    const previous = currentName.trim();
    const clean = nextName.trim();
    if (!stableSource || !previous || !clean) return null;
    if (previous === clean) return clean;
    try {
      const remoteError = this.remoteAgentMutationError(
        "rename",
        stableSource,
        previous,
        authority,
      );
      if (remoteError) {
        throw new Error(remoteError);
      }
      const result = await this.ctx.backend.invoke<{
        name: string;
        agentId?: string;
        sessionId?: string;
      }>("rename_agent", { source: stableSource, newName: clean });
      await this.store.refresh();
      if (this.lane?.mode === "session" && this.lane.target === previous) {
        const laneAuthority = normalizeSessionLaneAuthority({
          agentId: result.agentId ?? this.lane.agentId ?? stableSource,
          sessionId: result.sessionId ?? this.lane.sessionId ?? "",
        });
        this.openAgentSession(result.name, laneAuthority ?? undefined);
      }
      return result.name;
    } catch (error) {
      this.ctx.fail(`nexus.rename_agent(${stableSource})`, error);
      throw error;
    }
  }

  /** Persist or clear an agent's neutral metadata.role without altering Gateway auth roles. */
  async setAgentJobRole(
    agentRef: string,
    jobRole: string | null,
    expectedGatewayUrl?: string,
  ): Promise<void> {
    this.assertGatewayOnline();
    const ref = agentRef.trim();
    if (!ref) return;
    const snapshot = this.store.getSnapshot();
    const exactById = snapshot.members.find((member) => member.agentId === ref);
    const targetRef = exactById?.agentId?.trim() || ref;
    const gatewayUrl =
      expectedGatewayUrl?.trim() ||
      (snapshot.status?.connected === true ? snapshot.status.gatewayUrl?.trim() : undefined) ||
      undefined;
    const cleanRole = typeof jobRole === "string" ? jobRole.trim() || null : null;
    try {
      await this.ctx.backend.invoke("set_agent_job_role", {
        agentRef: targetRef,
        jobRole: cleanRole,
        ...(gatewayUrl ? { expectedGatewayUrl: gatewayUrl } : {}),
      });
      await this.store.refresh();
    } catch (error) {
      this.ctx.fail(`nexus.set_agent_job_role(${targetRef})`, error);
      throw error;
    }
  }

  subscribeAgentLifecycle = (listener: () => void): (() => void) =>
    this.agentLifecycle.subscribe(listener);

  getAgentLifecycleSnapshot = (): ReadonlyMap<string, AgentLifecycleOperation> =>
    this.agentLifecycle.getSnapshot();

  getAgentLifecycleSettledResult = (
    gatewayUrl: string,
    agentId: string,
    sessionId: string,
    node?: string | null,
  ) => this.agentLifecycle.getSettledResult(gatewayUrl, agentId, sessionId, node);

  /** Switch a live session between headed and headless transport modes. */
  async switchSessionMode(
    target: string,
    mode: "headed" | "headless",
    authority?: NexusSessionLaneAuthority,
  ): Promise<{
    ok: boolean;
    sessionId: string;
    agentId: string;
    mode: "headed" | "headless";
    transportMode: string;
    runtimeId?: string;
  }> {
    const lane = this.captureSessionMutation(target, authority);
    if (lane.args.node && !resolveUiOwnerRemoteNode(this, lane.args.node)) {
      const err = new Error(
        "Mode switching on remote agents requires an Owner peer link.",
      );
      this.ctx.fail(`nexus.switch_mode(${target})`, err);
      throw err;
    }
    try {
      const result = await this.ctx.backend.invoke<{
        ok: boolean;
        sessionId: string;
        agentId: string;
        mode: "headed" | "headless";
        transportMode: string;
        runtimeId?: string;
      }>("switch_mode", {
        ...lane.args,
        mode,
      });
      if (!this.disposed) {
        void this.store.refresh();
      }
      return result;
    } catch (error) {
      this.ctx.fail(`nexus.switch_mode(${target})`, error);
      throw error;
    }
  }

  /** Submit an exact-target operator lifecycle action (restart|stop|resume). */
  async runAgentLifecycleAction(
    member: Pick<
      NexusMember,
      "agentId" | "sessionId" | "kind" | "agent" | "name" | "remote" | "node"
    >,
    action: RuntimeLifecycleAction,
  ): Promise<AgentLifecycleOperation | null> {
    if (this.disposed) {
      throw new Error("Session runtime was disposed.");
    }
    if (this.sessionLoginPending) {
      throw new Error("Sign-in is in progress; agent lifecycle action cancelled.");
    }
    this.assertGatewayOnline();
    const snapshot = this.store.getSnapshot();
    if (!isRosterCurrentForAuthority(snapshot)) {
      throw new Error("Roster is refreshing after an authority change; try again.");
    }
    const remoteNode = remoteNodeOf(member);
    if (isRemoteMember(member) && !resolveUiOwnerRemoteNode(this, remoteNode)) {
      const err = new Error(
        "Remote agent lifecycle actions require an Owner peer link.",
      );
      this.ctx.fail(`nexus.agent_lifecycle(${action})`, err);
      throw err;
    }
    if (!canUseAgentLifecycleControls(snapshot.status)) {
      const err = new Error(
        "Operator lifecycle authority required (verified human admin with agent:lifecycle scope).",
      );
      this.ctx.fail(`nexus.agent_lifecycle(${action})`, err);
      throw err;
    }
    const target = resolveAgentLifecycleTarget(snapshot.status?.gatewayUrl, member);
    if (!target) {
      const err = new Error(
        `Cannot ${action} agent without exact agentId and sessionId.`,
      );
      this.ctx.fail(`nexus.agent_lifecycle(${action})`, err);
      throw err;
    }
    const status = snapshot.status!;
    const operatorName = status.localOperatorName?.trim() || "";
    const operatorProject = status.localOperatorProject?.trim() || "";
    const sourceGeneration = status.sourceGeneration?.trim() || "";
    const context: LifecycleAuthorityContext = {
      authorityKey: JSON.stringify([
        status.gatewayUrl,
        snapshot.sourceEpoch ?? 0,
        status.sourceGeneration ?? null,
        status.localOperatorName ?? null,
        status.localOperatorProject ?? null,
      ]),
      gatewayUrl: target.gatewayUrl,
      ...(operatorName && operatorProject
        ? {
            expectedOperator: {
              localOperatorName: operatorName,
              localOperatorProject: operatorProject,
            },
          }
        : {}),
      ...(sourceGeneration
        ? { expectedSourceGeneration: sourceGeneration }
        : {}),
    };
    return await this.agentLifecycle.submit(target, action, context);
  }

  /** Stop the live process while preserving the daemon-owned identity. */
  async killAgent(
    source: string,
    authority?: { node?: string | null },
  ): Promise<void> {
    this.assertGatewayOnline();
    const stableSource = source.trim();
    if (!stableSource) return;
    try {
      const remoteError = this.remoteAgentMutationError(
        "kill",
        stableSource,
        undefined,
        authority,
      );
      if (remoteError) {
        throw new Error(remoteError);
      }
      const explicitNode = authority?.node?.trim().toLowerCase() || null;
      const resolvedRemoteNode =
        explicitNode ??
        (() => {
          const matches = this.store.getSnapshot().members.filter(
            (m) =>
              m.agentId?.trim() === stableSource ||
              m.sessionId?.trim() === stableSource ||
              m.name === stableSource,
          );
          if (matches.length > 0 && matches.every((m) => isRemoteMember(m))) {
            return remoteNodeOf(matches[0]) ?? null;
          }
          return null;
        })();
      await this.ctx.backend.invoke("kill_agent", {
        name: stableSource,
        ...(resolvedRemoteNode ? { node: resolvedRemoteNode } : {}),
      });
      await this.refreshAgentUntil(
        stableSource,
        (member) => member == null || !isLivePresence(member.presence),
        resolvedRemoteNode,
      );
    } catch (error) {
      this.ctx.fail(`nexus.kill_agent(${stableSource})`, error);
      throw error;
    }
  }

  private evaluateDestructiveAgentActionGuard(
    source: string,
    currentName: string,
    consent?: DestructiveAgentConsent,
  ) {
    this.assertGatewayOnline();
    const stableSource = source.trim();
    const name = currentName.trim();
    const failGuard: (message: string, target?: string) => never = (
      message,
      target = stableSource || "unknown",
    ) => {
      const error = new Error(message);
      this.ctx.fail(
        target === "unknown" && !stableSource
          ? "nexus.delete_agent()"
          : `nexus.delete_agent(${target})`,
        error,
      );
      throw error;
    };
    if (this.disposed) {
      failGuard("Session runtime was disposed.");
    }
    if (this.sessionLoginPending) {
      failGuard(
        "Sign-in is in progress; cannot delete agent until authentication settles.",
      );
    }
    const before = this.store.getSnapshot();
    if (before.status !== null && !isRosterCurrentForAuthority(before)) {
      failGuard(
        "Roster is refreshing after an authority change; cannot delete agent yet.",
      );
    }
    if (!stableSource || !name) {
      failGuard("Cannot delete agent without a stable agent id.");
    }
    const remoteError = this.remoteAgentMutationError(
      "delete",
      stableSource,
      name,
      consent as { node?: string | null } | undefined,
    );
    if (remoteError) {
      failGuard(remoteError, stableSource);
    }
    const capturedSourceEpoch = before.sourceEpoch ?? 0;
    const capturedRosterEpoch = before.rosterEpoch ?? null;
    const capturedGateway =
      before.status === null ? null : (before.status.gatewayUrl?.trim() ?? "");
    const capturedSourceGeneration =
      before.status?.sourceGeneration?.trim() || null;
    const capturedSessionSourceGeneration = this.sessionSourceGeneration;
    if (
      capturedSessionSourceGeneration !== null &&
      capturedSourceGeneration !== null &&
      capturedSessionSourceGeneration !== capturedSourceGeneration
    ) {
      failGuard(
        "Gateway session scope changed; cannot delete agent until roster refreshes.",
      );
    }
    if (consent !== undefined) {
      if (
        consent.sourceEpoch !== undefined &&
        consent.sourceEpoch !== capturedSourceEpoch
      ) {
        failGuard(
          "Gateway authority changed since confirmation opened; agent deletion cancelled.",
        );
      }
      if (
        consent.rosterEpoch !== undefined &&
        consent.rosterEpoch !== capturedRosterEpoch
      ) {
        failGuard(
          "Roster changed since confirmation opened; agent deletion cancelled.",
        );
      }
      if (
        consent.gatewayUrl !== undefined &&
        (consent.gatewayUrl?.trim() ?? "") !== (capturedGateway ?? "")
      ) {
        failGuard(
          "Gateway changed since confirmation opened; agent deletion cancelled.",
        );
      }
      if (consent.sourceGeneration !== undefined) {
        const consentGeneration = consent.sourceGeneration?.trim() || null;
        if (consentGeneration !== capturedSourceGeneration) {
          failGuard(
            "Gateway authentication changed since confirmation opened; agent deletion cancelled.",
          );
        }
        if (
          capturedSessionSourceGeneration !== null &&
          consentGeneration !== capturedSessionSourceGeneration
        ) {
          failGuard(
            "Gateway authentication changed since confirmation opened; agent deletion cancelled.",
          );
        }
      }
    }
    const capturedOperator =
      before.status?.localOperatorName?.trim() &&
      before.status?.localOperatorProject?.trim()
        ? {
            localOperatorName: before.status.localOperatorName.trim(),
            localOperatorProject: before.status.localOperatorProject.trim(),
          }
        : null;
    const explicitNode = consent?.node?.trim().toLowerCase() || null;
    const rawMatchedMembers = before.members.filter(
      (candidate) =>
        (candidate.agentId?.trim() &&
          candidate.agentId.trim() === stableSource) ||
        (candidate.sessionId?.trim() &&
          candidate.sessionId.trim() === stableSource),
    );
    const inferredRemoteNode =
      !explicitNode &&
      rawMatchedMembers.length > 0 &&
      rawMatchedMembers.every((candidate) => isRemoteMember(candidate))
        ? (remoteNodeOf(
            rawMatchedMembers.find((candidate) => candidate.name === name) ??
              rawMatchedMembers[0],
          ) ?? null)
        : null;
    const targetNode = explicitNode ?? inferredRemoteNode;
    const matchedMembers = rawMatchedMembers.filter(
      (candidate) => (remoteNodeOf(candidate) ?? null) === targetNode,
    );
    const matchedAgentId =
      matchedMembers
        .map((candidate) => candidate.agentId?.trim() || null)
        .find((agentId): agentId is string => Boolean(agentId)) ?? null;
    const hasIdlessNameMatch = before.members.some(
      (candidate) =>
        candidate.name === stableSource &&
        !candidate.agentId?.trim() &&
        (remoteNodeOf(candidate) ?? null) === targetNode,
    );
    const durableAgentId =
      matchedAgentId ??
      (matchedMembers.length === 0 &&
      !hasIdlessNameMatch &&
      stableSource.startsWith("a_")
        ? stableSource
        : null);
    if (!durableAgentId) {
      failGuard("Cannot delete agent without a stable agent id.", stableSource);
    }
    if (consent?.agentId !== undefined) {
      const consentAgentId = consent.agentId?.trim() || null;
      if (!consentAgentId || consentAgentId !== durableAgentId) {
        failGuard(
          "Confirmed agent identity no longer matches; agent deletion cancelled.",
          durableAgentId,
        );
      }
    }
    const capturedSessionId =
      matchedMembers
        .map((candidate) => candidate.sessionId?.trim() || null)
        .find((sessionId): sessionId is string => Boolean(sessionId)) ??
      (this.lane?.mode === "session" &&
      this.lane.agentId === durableAgentId &&
      (this.lane.node ?? null) === targetNode &&
      this.lane.sessionId?.trim()
        ? this.lane.sessionId.trim()
        : null);
    if (
      this.store.hasDeletedAgentTombstone({
        gatewayUrl: capturedGateway,
        agentId: durableAgentId,
        sessionId: consent?.sessionId ?? capturedSessionId,
        node: targetNode,
      })
    ) {
      failGuard(
        "Agent has already been deleted on this Gateway.",
        durableAgentId,
      );
    }
    const authorityUnchanged = (): boolean => {
      if (this.disposed || this.sessionLoginPending) return false;
      if (
        capturedSessionSourceGeneration !== null &&
        this.sessionSourceGeneration !== capturedSessionSourceGeneration
      ) {
        return false;
      }
      if (before.status === null) return true;
      const snap = this.store.getSnapshot();
      const snapOperatorName = snap.status?.localOperatorName?.trim() ?? "";
      const snapOperatorProject = snap.status?.localOperatorProject?.trim() ?? "";
      const sameOperator =
        capturedOperator === null
          ? !snapOperatorName && !snapOperatorProject
          : snapOperatorName === capturedOperator.localOperatorName &&
            snapOperatorProject === capturedOperator.localOperatorProject;
      const snapSourceGeneration = snap.status?.sourceGeneration?.trim() || null;
      return (
        !snap.gatewayOffline &&
        (snap.status?.gatewayUrl?.trim() ?? "") === capturedGateway &&
        (snap.sourceEpoch ?? 0) === capturedSourceEpoch &&
        sameOperator &&
        snapSourceGeneration === capturedSourceGeneration
      );
    };
    return {
      durableAgentId,
      name,
      targetNode,
      capturedGateway,
      capturedSourceGeneration,
      capturedOperator,
      matchedMembers,
      capturedSessionId,
      authorityUnchanged,
    };
  }

  /** Delete an agent from a confirmation dialog carrying its open-time consent witness. */
  async deleteAgentConfirmed(
    source: string,
    currentName: string,
    consent: DestructiveAgentConsent,
  ): Promise<void> {
    return this.deleteAgent(source, currentName, consent);
  }

  /** Delete the daemon-owned identity; durable PACT history is not touched. */
  async deleteAgent(
    source: string,
    currentName: string,
    consent?: DestructiveAgentConsent,
  ): Promise<void> {
    const {
      durableAgentId,
      name,
      targetNode,
      capturedGateway,
      capturedSourceGeneration,
      capturedOperator,
      matchedMembers,
      capturedSessionId,
      authorityUnchanged,
    } = this.evaluateDestructiveAgentActionGuard(source, currentName, consent);
    try {
      try {
        await this.ctx.backend.invoke("delete_agent", {
          name: durableAgentId,
          ...(targetNode ? { node: targetNode } : {}),
          ...(capturedGateway ? { expectedGatewayUrl: capturedGateway } : {}),
          ...(capturedOperator ? { expectedOperator: capturedOperator } : {}),
          ...(capturedGateway && capturedSourceGeneration
            ? { expectedSourceGeneration: capturedSourceGeneration }
            : {}),
        });
      } catch (error) {
        if (!isAgentAlreadyGoneError(error)) {
          throw error;
        }
      }
      const provedSessionIds = new Set<string>();
      if (capturedSessionId) provedSessionIds.add(capturedSessionId);
      for (const member of matchedMembers) {
        const sid = member.sessionId?.trim();
        if (
          sid &&
          (!member.agentId?.trim() || member.agentId.trim() === durableAgentId)
        ) {
          provedSessionIds.add(sid);
        }
      }
      if (authorityUnchanged()) {
        for (const member of this.store.getSnapshot().members) {
          if (
            member.agentId?.trim() === durableAgentId &&
            (remoteNodeOf(member) ?? null) === targetNode
          ) {
            const sid = member.sessionId?.trim();
            if (sid) provedSessionIds.add(sid);
          }
        }
        if (
          this.lane?.mode === "session" &&
          this.lane.agentId?.trim() === durableAgentId &&
          (this.lane.node ?? null) === targetNode &&
          (!capturedGateway ||
            !this.lane.gatewayUrl ||
            this.lane.gatewayUrl.trim() === capturedGateway)
        ) {
          const sid = this.lane.sessionId?.trim();
          if (sid) provedSessionIds.add(sid);
        }
        for (const warm of this.warmSessionObservers.values()) {
          if (
            warm.authority.agentId === durableAgentId &&
            (warm.authority.node ?? null) === targetNode &&
            (!capturedGateway || !warm.gateway || warm.gateway === capturedGateway)
          ) {
            const warmSid = warm.sessionId?.trim();
            const authSid = warm.authority.sessionId?.trim();
            if (warmSid) provedSessionIds.add(warmSid);
            if (authSid) provedSessionIds.add(authSid);
          }
        }
        for (const binding of this.sessionModelBindings.values()) {
          if (
            binding.agentId === durableAgentId &&
            (binding.node ?? null) === targetNode &&
            (!capturedGateway || binding.gateway === capturedGateway)
          ) {
            const sid = binding.sessionId?.trim();
            if (sid) provedSessionIds.add(sid);
          }
        }
        for (const entry of this.sessionObserverRefs.values()) {
          const refGateway =
            (entry.authority?.gatewayUrl ?? entry.gateway)?.trim() || null;
          if (capturedGateway && refGateway && refGateway !== capturedGateway) {
            continue;
          }
          if ((entry.authority?.node ?? null) !== targetNode) {
            continue;
          }
          const refAgentId = entry.authority?.agentId?.trim() || null;
          const entrySessionId = entry.sessionId?.trim() || null;
          const authSessionId = entry.authority?.sessionId?.trim() || null;
          const matchesProvedSession =
            !refAgentId &&
            Boolean(
              (entrySessionId && provedSessionIds.has(entrySessionId)) ||
                (authSessionId && provedSessionIds.has(authSessionId)),
            );
          if (refAgentId === durableAgentId || matchesProvedSession) {
            if (entrySessionId) provedSessionIds.add(entrySessionId);
            if (authSessionId) provedSessionIds.add(authSessionId);
          }
        }
      }
      if (matchedMembers.length > 0) {
        for (const member of matchedMembers) {
          this.store.retireDeletedAgent({
            gatewayUrl: capturedGateway,
            agentId: member.agentId,
            sessionId: member.sessionId,
            node: remoteNodeOf(member) ?? targetNode,
          });
        }
      }
      for (const sessionId of provedSessionIds) {
        this.store.retireDeletedAgent({
          gatewayUrl: capturedGateway,
          agentId: durableAgentId,
          sessionId,
          node: targetNode,
        });
      }
      if (matchedMembers.length === 0 && provedSessionIds.size === 0) {
        this.store.retireDeletedAgent({
          gatewayUrl: capturedGateway,
          agentId: durableAgentId,
          sessionId: null,
          node: targetNode,
        });
      }
      if (!authorityUnchanged()) {
        return;
      }
      this.flushWarmSessionObservers(
        (warm) =>
          warm.authority.agentId === durableAgentId &&
          (warm.authority.node ?? null) === targetNode &&
          (!capturedGateway ||
            !warm.gateway ||
            warm.gateway === capturedGateway),
      );
      const stopTargets =
        provedSessionIds.size > 0 ? [...provedSessionIds] : [null];
      for (const sessionId of stopTargets) {
        if (!authorityUnchanged()) {
          return;
        }
        try {
          await this.ctx.backend.invoke("observe_stop", {
            name,
            agentId: durableAgentId,
            ...(targetNode ? { node: targetNode } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(capturedGateway ? { gateway: capturedGateway } : {}),
          }, {
            cleanup: observerCleanupKey({
              name,
              agentId: durableAgentId,
              sessionId,
              gateway: capturedGateway ?? undefined,
              node: targetNode,
            }),
          });
        } catch (error) {
          if (!isAgentAlreadyGoneError(error)) {
            this.ctx.fail(`nexus.observe_stop(${name})`, error);
          }
        }
      }
      if (!authorityUnchanged()) {
        return;
      }
      const after = this.store.getSnapshot();
      const matchesDeletedIdentity = (
        agentId: string | null | undefined,
        sessionId: string | null | undefined,
        gatewayUrl?: string | null | undefined,
        node?: string | null | undefined,
      ): boolean => {
        const cleanAgentId = agentId?.trim() || null;
        const cleanSessionId = sessionId?.trim() || null;
        const cleanGateway = gatewayUrl?.trim() || null;
        const cleanNode = node?.trim().toLowerCase() || null;
        if (cleanNode !== targetNode) {
          return false;
        }
        if (
          capturedGateway &&
          cleanGateway &&
          cleanGateway !== capturedGateway
        ) {
          return false;
        }
        if (cleanAgentId) {
          return cleanAgentId === durableAgentId;
        }
        return Boolean(
          cleanSessionId && provedSessionIds.has(cleanSessionId),
        );
      };
      const boundSessionForName = this.sessionBindings.get(name)?.trim() || null;
      const streamSessionForName =
        this.sessionStream.getSnapshot(name).runtimeSessionId?.trim() || null;
      const nameOwnedByOtherIdentity =
        after.members.some(
          (member) =>
            member.name === name &&
            !matchesDeletedIdentity(
              member.agentId,
              member.sessionId,
              capturedGateway,
              remoteNodeOf(member),
            ),
        ) ||
        (this.lane?.mode === "session" &&
          this.lane.target === name &&
          Boolean(this.lane.agentId || this.lane.sessionId) &&
          !matchesDeletedIdentity(
            this.lane.agentId,
            this.lane.sessionId,
            this.lane.gatewayUrl,
            this.lane.node,
          )) ||
        Boolean(
          boundSessionForName &&
            provedSessionIds.size > 0 &&
            !provedSessionIds.has(boundSessionForName),
        ) ||
        Boolean(
          streamSessionForName &&
            provedSessionIds.size > 0 &&
            !provedSessionIds.has(streamSessionForName),
        );
      this.pendingSessionMutations = this.pendingSessionMutations.filter(
        (mutation) => {
          if (mutation.agentId || mutation.runtimeSessionId) {
            return !matchesDeletedIdentity(
              mutation.agentId,
              mutation.runtimeSessionId,
              mutation.gateway,
              mutation.node,
            );
          }
          if (nameOwnedByOtherIdentity) return true;
          if ((mutation.node?.trim().toLowerCase() || null) !== targetNode) return true;
          return mutation.session !== name;
        },
      );
      const laneKeysToClear = new Set<string>();
      if (capturedGateway) {
        for (const sessionId of provedSessionIds) {
          laneKeysToClear.add(
            this.sessionLaneKey(name, {
              agentId: durableAgentId,
              sessionId,
              gatewayUrl: capturedGateway,
              ...(targetNode ? { node: targetNode } : {}),
            }),
          );
        }
      }
      if (!nameOwnedByOtherIdentity) {
        laneKeysToClear.add(name);
      }
      let deletedObserverRefs = false;
      for (const [refKey, entry] of [...this.sessionObserverRefs.entries()]) {
        const refGateway =
          (entry.authority?.gatewayUrl ?? entry.gateway)?.trim() || null;
        if (capturedGateway && refGateway && refGateway !== capturedGateway) {
          continue;
        }
        const refAgentId = entry.authority?.agentId?.trim() || null;
        const refNode = entry.authority?.node?.trim().toLowerCase() || null;
        const entrySessionId = entry.sessionId?.trim() || null;
        const authSessionId = entry.authority?.sessionId?.trim() || null;
        const matchedRef =
          refAgentId || entrySessionId || authSessionId
            ? matchesDeletedIdentity(refAgentId, authSessionId, refGateway, refNode) ||
              (entrySessionId !== authSessionId &&
                matchesDeletedIdentity(refAgentId, entrySessionId, refGateway, refNode))
            : !nameOwnedByOtherIdentity && refNode === targetNode && entry.target === name;
        if (!matchedRef) continue;
        this.sessionObserverRefs.delete(refKey);
        deletedObserverRefs = true;
        const observerLaneKey = this.sessionLaneKey(entry.target, entry.authority);
        if (!nameOwnedByOtherIdentity || refKey !== name) {
          laneKeysToClear.add(refKey);
        }
        if (!nameOwnedByOtherIdentity || observerLaneKey !== name) {
          laneKeysToClear.add(observerLaneKey);
          this.stopFollowingSavedHistory(observerLaneKey);
          this.sessionStream.clearCompaction(observerLaneKey);
          this.keptSessionLoads.delete(observerLaneKey);
          this.pactAuthoritativeLanes.delete(observerLaneKey);
          this.cachedOnlyLanes.delete(observerLaneKey);
          this.observedTailRevisions.delete(observerLaneKey);
          this.observedLiveAnchors.delete(observerLaneKey);
        }
      }
      if (deletedObserverRefs) {
        this.notifyObservedLanes();
      }
      for (const laneKey of laneKeysToClear) {
        this.pendingTranscriptPushSeq.delete(laneKey);
        this.clearTranscriptPushCoalesce(laneKey);
        this.observedBaselineActivityRevisions.delete(laneKey);
        this.sessionBootstraps.delete(laneKey);
        this.sessionPactGenerations.delete(laneKey);
        this.sessionPageLoads.delete(laneKey);
        this.sessionDeltaLoads.delete(laneKey);
        this.blockedSessionBeforeCursors.delete(laneKey);
        this.sessionStream.discard(laneKey);
      }
      for (const sessionId of provedSessionIds) {
        this.discardSessionModelBinding(
          name,
          sessionId,
          {
            agentId: durableAgentId,
            sessionId,
            ...(capturedGateway ? { gatewayUrl: capturedGateway } : {}),
            ...(targetNode ? { node: targetNode } : {}),
          },
          capturedGateway ?? undefined,
        );
      }
      for (const binding of [...this.sessionModelBindings.values()]) {
        if (
          binding.agentId === durableAgentId &&
          (binding.node?.trim().toLowerCase() || null) === targetNode &&
          (!capturedGateway || binding.gateway === capturedGateway)
        ) {
          this.discardSessionModelBinding(
            name,
            binding.sessionId,
            {
              agentId: binding.agentId,
              sessionId: binding.sessionId,
              gatewayUrl: binding.gateway,
              ...(binding.node ? { node: binding.node } : {}),
            },
            binding.gateway,
          );
        }
      }
      const matchesActiveLane =
        this.lane?.mode === "session" &&
        (this.lane.agentId || this.lane.sessionId
          ? matchesDeletedIdentity(
              this.lane.agentId,
              this.lane.sessionId,
              this.lane.gatewayUrl,
              this.lane.node,
            )
          : !nameOwnedByOtherIdentity &&
            (this.lane.node?.trim().toLowerCase() || null) === targetNode &&
            this.lane.target === name &&
            (!capturedGateway ||
              !this.lane.gatewayUrl ||
              this.lane.gatewayUrl === capturedGateway));
      if (matchesActiveLane) {
        this.lane = null;
        for (const listener of this.laneListeners) listener();
        this.ctx.nav.openSurface("nexus", {}, { title: "Nexus" });
      }
      try {
        await this.refreshAgentUntil(
          durableAgentId,
          (member) => member == null,
          targetNode,
        );
      } catch {
        // Refresh failure does not undo an already-confirmed/idempotent deletion.
      }
    } catch (error) {
      this.ctx.fail(`nexus.delete_agent(${durableAgentId})`, error);
      throw error;
    }
  }

  private async refreshAgentUntil(
    source: string,
    settled: (member: NexusMember | null) => boolean,
    targetNode: string | null = null,
  ): Promise<void> {
    const normalizedNode = targetNode?.trim().toLowerCase() || null;
    const findMember = () =>
      this.store
        .getSnapshot()
        .members.find(
          (candidate) =>
            (remoteNodeOf(candidate)?.trim().toLowerCase() || null) === normalizedNode &&
            (candidate.agentId === source ||
              candidate.sessionId === source ||
              (!candidate.agentId?.trim() && candidate.name === source)),
        ) ?? null;

    await this.store.refresh();
    if (settled(findMember())) return;

    // Wait for the Gateway's push update on lens.nexus/agents instead of
    // re-reading on a tight loop; do one bounded fallback refresh on timeout.
    const arrivedByPush = await new Promise<boolean>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;
      const finish = (matched: boolean) => {
        if (done) return;
        done = true;
        if (timer !== undefined) globalThis.clearTimeout(timer);
        unsubscribe?.();
        resolve(matched);
      };
      unsubscribe = this.store.subscribe(() => {
        if (settled(findMember())) finish(true);
      });
      if (settled(findMember())) {
        finish(true);
        return;
      }
      timer = globalThis.setTimeout(() => finish(false), LIFECYCLE_SETTLE_TIMEOUT_MS);
    });
    if (!arrivedByPush && !settled(findMember())) {
      await this.store.refresh();
    }
  }

  async deleteThread(
    name: string,
    options?: {
      expectedGatewayUrl?: string | null;
      expectedThreadId?: string | null;
      navigate?: boolean;
    },
  ): Promise<void> {
    this.assertGatewayOnline();
    const clean = name.trim().replace(/^#+\s*/, "");
    if (!clean) return;
    const before = this.store.getSnapshot();
    const capturedSourceEpoch = before.sourceEpoch ?? 0;
    const expectedGatewayUrl = options?.expectedGatewayUrl?.trim() || null;
    const expectedThreadId = options?.expectedThreadId?.trim() || null;
    const currentGateway = before.status?.gatewayUrl ?? null;
    if (expectedGatewayUrl && currentGateway !== expectedGatewayUrl) {
      throw new Error("Connected Gateway changed; channel delete cancelled.");
    }
    const capturedGateway = expectedGatewayUrl ?? currentGateway;
    const deletedThreadId =
      expectedThreadId ??
      before.threads.find((t) => t.name === clean)?.threadId?.trim() ??
      null;
    const capturedLane =
      this.lane?.mode === "thread" && this.lane.target === clean ? this.lane : null;
    const capturedLaneToken = capturedLane ? this.laneToken : null;
    const isSameAuthority = (): boolean => {
      const snap = this.store.getSnapshot();
      return (
        !this.disposed &&
        snap.status?.connected === true &&
        snap.status.gatewayUrl === capturedGateway &&
        (snap.sourceEpoch ?? 0) === capturedSourceEpoch
      );
    };
    try {
      await this.ctx.backend.invoke("delete_thread", {
        name: clean,
        ...(expectedGatewayUrl ? { expectedGatewayUrl } : {}),
        ...(expectedThreadId ? { expectedThreadId } : {}),
      });
    } catch (error) {
      this.ctx.fail(`nexus.delete_thread(${clean})`, error);
      throw error;
    }
    // Retire this exact deleted thread incarnation immediately, even before or
    // regardless of store.refresh(), so any mounted pane for the old incarnation
    // becomes read-only even if the same name is recreated or refresh fails.
    this.recordDeletedThread(capturedGateway, deletedThreadId);
    // Gateway deletion already committed on `capturedGateway`. Never treat a
    // subsequent authority switch or refresh hiccup as a failed delete, and
    // never clear a different Gateway/epoch's lane or a newly opened same-name
    // replacement lane occurrence.
    if (!isSameAuthority()) return;
    try {
      await this.store.refresh();
    } catch {
      // Refresh failure does not undo the committed Gateway deletion.
    }
    if (!isSameAuthority()) return;
    if (
      capturedLane !== null &&
      this.lane === capturedLane &&
      this.laneToken === capturedLaneToken &&
      (!deletedThreadId || !this.laneThreadId || this.laneThreadId === deletedThreadId) &&
      this.lane.mode === "thread" &&
      this.lane.target === clean &&
      (!this.lane.gatewayUrl || this.lane.gatewayUrl === capturedGateway)
    ) {
      this.lane = null;
      this.laneThreadId = null;
      for (const listener of this.laneListeners) listener();
      if (options?.navigate !== false) {
        this.ctx.nav.openSurface("nexus", {}, { title: "Nexus" });
      }
    }
  }

  private membershipTarget(name: string, source?: ChannelMembershipSource) {
    const snapshot = this.store.getSnapshot();
    if (!source) return snapshot.threads.find(thread => thread.name === name);
    if (source.threadId && this.isThreadIncarnationDeleted(source.gatewayUrl, source.threadId)) {
      throw new Error("Channel membership source has changed. Reopen Members.");
    }
    const thread = membershipThread(snapshot, name, source);
    if (!thread) throw new Error("Channel membership source has changed. Reopen Members.");
    return thread;
  }

  async addThreadMember(name: string, member: string, source?: ChannelMembershipSource): Promise<void> {
    this.assertGatewayOnline();
    const clean = name.trim().replace(/^#+\s*/, "");
    const cleanMember = member.trim();
    if (!clean || !cleanMember) return;
    const thread = this.membershipTarget(clean, source);
    if (thread?.members.includes(cleanMember)) return;
    try {
      await this.ctx.backend.invoke("add_thread_member", {
        name: clean,
        member: cleanMember,
        ...(source && { expectedGatewayUrl: source.gatewayUrl }),
      });
      await this.store.refresh();
    } catch (error) {
      this.ctx.fail(`nexus.add_thread_member(${clean})`, error);
      throw error;
    }
  }

  async removeThreadMember(name: string, member: string, source?: ChannelMembershipSource): Promise<void> {
    this.assertGatewayOnline();
    const clean = name.trim().replace(/^#+\s*/, "");
    const cleanMember = member.trim();
    if (!clean || !cleanMember) return;
    const thread = this.membershipTarget(clean, source);
    if (!thread?.members.includes(cleanMember)) return;
    try {
      await this.ctx.backend.invoke("remove_thread_member", {
        name: clean,
        member: cleanMember,
        ...(source && { expectedGatewayUrl: source.gatewayUrl }),
      });
      await this.store.refresh();
    } catch (error) {
      this.ctx.fail(`nexus.remove_thread_member(${clean})`, error);
      throw error;
    }
  }

  /**
   * The roster of ONE Gateway, read only from that Gateway (`channel_roster`:
   * the backend's captured client; another connection reads nothing and
   * throws). Used by channel sender verification and the membership dialog.
   */
  async channelRoster(
    gatewayUrl: string,
  ): Promise<readonly ChannelRosterMember[]> {
    const result = await this.ctx.backend.invoke<{
      members?: readonly ChannelRosterMember[];
    }>("channel_roster", { expectedGatewayUrl: gatewayUrl }, { read: true });
    return Array.isArray(result?.members) ? result.members : [];
  }

  async threadDescription(name: string): Promise<string> {
    try {
      const result = await this.ctx.backend.invoke<{
        metadata?: { description?: unknown };
      }>("thread_metadata", { name }, { read: true });
      const description = result.metadata?.description;
      return typeof description === "string" ? description : "";
    } catch (error) {
      this.ctx.fail(`nexus.thread_metadata(${name})`, error);
      return "";
    }
  }

  async setThreadDescription(name: string, description: string): Promise<void> {
    this.assertGatewayOnline();
    try {
      await this.ctx.backend.invoke("set_thread_description", {
        name,
        description,
      });
    } catch (error) {
      this.ctx.fail(`nexus.set_thread_description(${name})`, error);
      throw error;
    }
  }

  // Discovered command catalogs per exact session identity (Gateway, agentId,
  // sessionId), never per display name; null = the gateway answered nothing
  // (predates the command surface) — stay passthrough. A cached catalog and
  // its in-flight read each carry an owner token: the source epoch it was
  // asked under (historySourceEpoch: replaced on a Gateway switch, a source
  // generation replacement and sign-in) plus its exact session. An owner
  // whose epoch was replaced, or whose session left the roster, is retired,
  // and only the live token for a key may fill or clear that key.
  private commandCatalogs = new Map<
    string,
    { owner: CommandCatalogOwner; catalog: NexusCommandCatalog | null }
  >();
  private commandCatalogFetches = new Map<string, CommandCatalogOwner>();
  private commandCatalogListeners = new Set<() => void>();
  private sessionSkills = new Map<
    string,
    { owner: SessionSkillsOwner; skills: readonly AgentSkillEntry[] }
  >();
  private sessionSkillsFetches = new Map<string, SessionSkillsOwner>();
  private sessionSkillsListeners = new Set<() => void>();
  private recentCommandsCache = new Map<string, readonly string[]>();
  private recentCommandsListeners = new Set<() => void>();

  subscribeCommandCatalog = (listener: () => void) => {
    this.commandCatalogListeners.add(listener);
    return () => { this.commandCatalogListeners.delete(listener); };
  };

  subscribeSessionSkills = (listener: () => void) => {
    this.sessionSkillsListeners.add(listener);
    return () => { this.sessionSkillsListeners.delete(listener); };
  };

  subscribeRecentCommands = (listener: () => void) => {
    this.recentCommandsListeners.add(listener);
    return () => { this.recentCommandsListeners.delete(listener); };
  };

  recentCommandsFor(scopeKey: string): readonly string[] {
    const key = scopeKey.trim();
    if (!key) return EMPTY_RECENT_COMMANDS;
    const cached = this.recentCommandsCache.get(key);
    if (cached !== undefined) return cached;
    const loaded = readStoredRecentCommands(this.ctx.storage, key);
    const stable = loaded.length > 0 ? loaded : EMPTY_RECENT_COMMANDS;
    this.recentCommandsCache.set(key, stable);
    return stable;
  }

  recordRecentCommand(scopeKey: string, commandName: string): void {
    const key = scopeKey.trim();
    if (!key || !commandName.trim()) return;
    const next = writeStoredRecentCommand(this.ctx.storage, key, commandName);
    this.recentCommandsCache.set(key, next.length > 0 ? next : EMPTY_RECENT_COMMANDS);
    for (const listener of this.recentCommandsListeners) listener();
  }

  /** The catalog identity and request args a lane may use right now, or null
   * when it may not read one: captured on another Gateway, or an exact
   * selection that left the roster (never fall back to the name). A captured
   * lane is keyed by its captured Gateway; others by the connected one. */
  private commandCatalogRequest(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): {
    key: string;
    args: NonNullable<ReturnType<NexusUi["sessionReadArgs"]>>;
    agentId: string | null;
    sessionId: string | null;
  } | null {
    const exact = normalizeSessionLaneAuthority(authority);
    if (authority !== undefined && !exact) return null;
    if (exact && (!this.laneSourceCurrent(exact) || !this.memberForAgent(target, exact))) {
      return null;
    }
    const args = this.sessionReadArgs(target, exact ?? undefined);
    if (!args) return null;
    const gateway = this.laneGateway(exact) ?? "";
    const agentId = args.agentId ?? null;
    const sessionId = args.sessionId ?? null;
    return {
      key: JSON.stringify(
        agentId && sessionId
          ? [gateway, agentId, sessionId, ...(args.node ? [args.node] : [])]
          : [gateway, agentId, sessionId, target],
      ),
      args,
      agentId,
      sessionId,
    };
  }

  private commandCatalogLive(owner: CommandCatalogOwner): boolean {
    if (owner.epoch !== this.historySourceEpoch) return false;
    if (!owner.agentId || !owner.sessionId) return true;
    return this.store.getSnapshot().members.some(
      (member) =>
        member.agentId === owner.agentId && member.sessionId === owner.sessionId,
    );
  }

  /** Store-change seam (beside pruneSessionModelBindings): retire catalogs
   * and in-flight reads whose source epoch was replaced or whose exact
   * session left the roster, so an A→B→A or S1→S2→S1 return starts fresh. */
  private pruneCommandCatalogs(): void {
    for (const [key, entry] of this.commandCatalogs) {
      if (!this.commandCatalogLive(entry.owner)) this.commandCatalogs.delete(key);
    }
    for (const [key, owner] of this.commandCatalogFetches) {
      if (!this.commandCatalogLive(owner)) this.commandCatalogFetches.delete(key);
    }
    for (const [key, entry] of this.sessionSkills) {
      if (!this.sessionSkillsOwnerLive(entry.owner)) this.sessionSkills.delete(key);
    }
    for (const [key, owner] of this.sessionSkillsFetches) {
      if (!this.sessionSkillsOwnerLive(owner)) this.sessionSkillsFetches.delete(key);
    }
  }

  private sessionSkillsRequest(
    target: string,
    authority?: NexusSessionLaneAuthority,
    runtimeInfo?: { harness?: string | null; cwd?: string | null },
  ): {
    key: string;
    gatewayUrl: string;
    harness: string;
    cwd: string;
    agentId: string | null;
    sessionId: string | null;
  } | null {
    const exact = normalizeSessionLaneAuthority(authority);
    if (authority !== undefined && !exact) return null;
    if (exact && (!this.laneSourceCurrent(exact) || !this.memberForAgent(target, exact))) {
      return null;
    }
    const args = this.sessionReadArgs(target, exact ?? undefined);
    if (!args) return null;
    const harness = normalizeHarnessName(runtimeInfo?.harness);
    if (!harness) return null;
    const gatewayUrl = this.laneGateway(exact) ?? "";
    const cwd = (runtimeInfo?.cwd ?? "").trim();
    return {
      key: `${gatewayUrl}|${harness}|${cwd}`,
      gatewayUrl,
      harness,
      cwd,
      agentId: args.agentId ?? null,
      sessionId: args.sessionId ?? null,
    };
  }

  private sessionSkillsOwnerLive(owner: SessionSkillsOwner): boolean {
    if (owner.epoch !== this.historySourceEpoch) return false;
    if (!owner.agentId || !owner.sessionId) return true;
    return this.store.getSnapshot().members.some(
      (member) =>
        member.agentId === owner.agentId && member.sessionId === owner.sessionId,
    );
  }

  ensureSessionSkills(
    target: string,
    authority?: NexusSessionLaneAuthority,
    runtimeInfo?: { harness?: string | null; cwd?: string | null },
  ): void {
    if (this.sessionLoginPending) return;
    const request = this.sessionSkillsRequest(target, authority, runtimeInfo);
    if (!request) return;
    const now = Date.now();
    const { key } = request;
    const cached = this.sessionSkills.get(key);
    if (
      cached &&
      this.sessionSkillsOwnerLive(cached.owner) &&
      now - cached.owner.fetchedAt < SESSION_SKILLS_TTL_MS
    ) {
      return;
    }
    const pending = this.sessionSkillsFetches.get(key);
    if (pending && this.sessionSkillsOwnerLive(pending)) return;
    const owner: SessionSkillsOwner = {
      epoch: this.historySourceEpoch,
      agentId: request.agentId,
      sessionId: request.sessionId,
      gatewayUrl: request.gatewayUrl,
      harness: request.harness,
      cwd: request.cwd,
      fetchedAt: 0,
    };
    this.sessionSkillsFetches.set(key, owner);
    const accept = (skills: readonly AgentSkillEntry[]) => {
      if (
        this.disposed ||
        this.sessionSkillsFetches.get(key) !== owner ||
        !this.sessionSkillsOwnerLive(owner) ||
        this.sessionSkillsRequest(target, authority, runtimeInfo)?.key !== key
      ) {
        return;
      }
      this.sessionSkills.set(key, {
        owner: { ...owner, fetchedAt: Date.now() },
        skills: skills.length > 0 ? skills : EMPTY_AGENT_SKILLS,
      });
      for (const listener of this.sessionSkillsListeners) listener();
    };
    void this.ctx.backend
      .invoke<SessionSkillsResult>("session_skills", {
        harness: request.harness,
        ...(request.cwd ? { cwd: request.cwd } : {}),
        ...(request.gatewayUrl ? { expectedGatewayUrl: request.gatewayUrl } : {}),
      }, { read: true })
      .then(
        (result) => accept(Array.isArray(result?.skills) ? result.skills : EMPTY_AGENT_SKILLS),
        () => accept(EMPTY_AGENT_SKILLS),
      )
      .finally(() => {
        if (this.sessionSkillsFetches.get(key) === owner) {
          this.sessionSkillsFetches.delete(key);
        }
      });
  }

  sessionSkillsFor(
    target: string,
    authority?: NexusSessionLaneAuthority,
    runtimeInfo?: { harness?: string | null; cwd?: string | null },
  ): readonly AgentSkillEntry[] {
    const request = this.sessionSkillsRequest(target, authority, runtimeInfo);
    const cached = request ? this.sessionSkills.get(request.key) : undefined;
    return cached && this.sessionSkillsOwnerLive(cached.owner)
      ? cached.skills
      : EMPTY_AGENT_SKILLS;
  }

  /** Fire-and-forget discovery (spec §13.6): routing always uses whatever is
   * loaded RIGHT NOW; a fetch never blocks or queues composer text. */
  ensureCommandCatalog(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    // A read started while sign-in is changing would outlive its credentials.
    if (this.sessionLoginPending) return;
    const request = this.commandCatalogRequest(target, authority);
    if (!request) return;
    const { key, args } = request;
    const cached = this.commandCatalogs.get(key);
    if (cached && this.commandCatalogLive(cached.owner)) return;
    const pending = this.commandCatalogFetches.get(key);
    if (pending && this.commandCatalogLive(pending)) return;
    // Whatever older entry this key held is retired; this request owns it.
    this.commandCatalogs.delete(key);
    const owner: CommandCatalogOwner = {
      epoch: this.historySourceEpoch,
      agentId: request.agentId,
      sessionId: request.sessionId,
    };
    this.commandCatalogFetches.set(key, owner);
    // A late answer (or failure) fills the key only while this request is
    // still its live owner and the lane still resolves to the same identity.
    const accept = (catalog: NexusCommandCatalog | null) => {
      if (
        this.disposed ||
        this.commandCatalogFetches.get(key) !== owner ||
        !this.commandCatalogLive(owner) ||
        this.commandCatalogRequest(target, authority)?.key !== key
      )
        return;
      this.commandCatalogs.set(key, { owner, catalog });
      for (const listener of this.commandCatalogListeners) listener();
    };
    void this.ctx.backend
      .invoke<NexusCommandCatalog>("commands", args, { read: true })
      .then(accept, () => accept(null))
      .finally(() => {
        // A retired request's cleanup never touches its replacement.
        if (this.commandCatalogFetches.get(key) === owner) {
          this.commandCatalogFetches.delete(key);
        }
      });
  }

  commandCatalogFor(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): NexusCommandCatalog | null {
    const request = this.commandCatalogRequest(target, authority);
    const cached = request ? this.commandCatalogs.get(request.key) : undefined;
    return cached && this.commandCatalogLive(cached.owner) ? cached.catalog : null;
  }

  private exactCompactReservationKey(authority?: NexusSessionLaneAuthority | null): string | null {
    const exact = normalizeSessionLaneAuthority(authority ?? undefined);
    if (!exact) return null;
    const gateway = (exact.gatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl)?.trim() ?? "";
    if (!gateway) return null;
    return sessionModelBindingKey({
      gateway,
      agentId: exact.agentId,
      sessionId: exact.sessionId,
      ...(exact.node ? { node: exact.node } : {}),
    });
  }

  isSessionLoginPending = (): boolean => this.sessionLoginPending;

  unresolvedCompactReservation = (
    authority?: NexusSessionLaneAuthority | null,
  ): UnresolvedCompactReservation | null => {
    const key = this.exactCompactReservationKey(authority);
    return key ? (this.unresolvedCompactReservations.get(key) ?? null) : null;
  };

  reserveCompactAttempt = (
    authority: { gatewayUrl: string; agentId: string; sessionId: string; node?: string },
    details: {
      clientCommandId: string;
      reason: string;
      preDispatch?: boolean;
      viaPrompt?: boolean;
      awaitNativeCompletion?: boolean;
      replacePreDispatchId?: string;
      text?: string;
      draftKey?: number;
      draftRevision?: number;
    },
  ): UnresolvedCompactReservation | null => {
    const laneKey = this.exactCompactReservationKey(authority);
    if (!laneKey) return null;
    const existing = this.unresolvedCompactReservations.get(laneKey);
    if (existing) {
      const canAdopt =
        Boolean(details.replacePreDispatchId) &&
        existing.status === "pending" &&
        existing.preDispatch === true &&
        existing.clientCommandId === details.replacePreDispatchId;
      if (!canAdopt) return existing;
    }
    const gatewayUrl = authority.gatewayUrl.trim();
    const agentId = authority.agentId.trim();
    const sessionId = authority.sessionId.trim();
    const clientCommandId = details.clientCommandId.trim();
    if (!gatewayUrl || !agentId || !sessionId || !clientCommandId) return null;
    const dispatchRevision = details.awaitNativeCompletion
      ? this.sessionStream.getSnapshot(laneKey).revision
      : undefined;
    const dispatchSequence = details.awaitNativeCompletion
      ? this.compactionReceiveSequence
      : undefined;
    this.unresolvedCompactReservations.set(laneKey, {
      laneKey,
      gatewayUrl,
      agentId,
      sessionId,
      clientCommandId,
      status: "pending",
      ...(details.preDispatch ? { preDispatch: true } : {}),
      ...(details.viaPrompt ? { viaPrompt: true } : {}),
      ...(details.awaitNativeCompletion
        ? {
            awaitNativeCompletion: true,
            dispatchRevision,
            dispatchSequence,
          }
        : {}),
      reason: details.reason,
      ...(details.text !== undefined ? { text: details.text } : {}),
      ...(details.draftKey !== undefined ? { draftKey: details.draftKey } : {}),
      ...(details.draftRevision !== undefined ? { draftRevision: details.draftRevision } : {}),
    });
    this.reservationCompactSnapshots.delete(laneKey);
    this.notifyComposerCompact();
    return null;
  };

  acceptCompactStartReceipt = (
    authority: { gatewayUrl: string; agentId: string; sessionId: string; node?: string },
    clientCommandId: string,
  ): boolean => {
    const laneKey = this.exactCompactReservationKey(authority);
    if (!laneKey) return false;
    const existing = this.unresolvedCompactReservations.get(laneKey);
    if (!existing || existing.clientCommandId !== clientCommandId) return false;
    const hasComposerEntry = this.composerCompactRequests.has(laneKey);
    if (hasComposerEntry) {
      if (existing.pendingNativeTerminal === "ended") {
        return this.releaseUnresolvedCompactReservation(laneKey, clientCommandId);
      }
      if (existing.pendingNativeTerminal && typeof existing.pendingNativeTerminal === "object") {
        return this.releaseUnresolvedCompactReservation(
          laneKey,
          clientCommandId,
          existing.pendingNativeTerminal.failed,
        );
      }
    }
    const next: UnresolvedCompactReservation = {
      ...existing,
      awaitNativeCompletion: true,
      startReceiptAccepted: true,
      ...(!hasComposerEntry && !existing.episode
        ? {
            dispatchRevision: this.sessionStream.getSnapshot(laneKey).revision,
            dispatchSequence: this.compactionReceiveSequence,
          }
        : {}),
    };
    delete next.preDispatch;
    delete next.pendingNativeTerminal;
    this.unresolvedCompactReservations.set(laneKey, next);
    this.reservationCompactSnapshots.delete(laneKey);
    this.notifyComposerCompact();
    return true;
  };

  markCompactReservationDispatched = (
    authority: { gatewayUrl?: string; agentId: string; sessionId: string; node?: string },
    clientCommandId: string,
    meta?: { dispatchRevision?: number; dispatchSequence?: number },
  ): boolean => {
    const laneKey = this.exactCompactReservationKey(authority);
    if (!laneKey) return false;
    const existing = this.unresolvedCompactReservations.get(laneKey);
    if (!existing || existing.clientCommandId !== clientCommandId) return false;
    if (
      !existing.preDispatch &&
      meta?.dispatchRevision === undefined &&
      meta?.dispatchSequence === undefined
    ) {
      return true;
    }
    const next: UnresolvedCompactReservation = {
      ...existing,
      ...(meta?.dispatchRevision !== undefined ? { dispatchRevision: meta.dispatchRevision } : {}),
      ...(meta?.dispatchSequence !== undefined ? { dispatchSequence: meta.dispatchSequence } : {}),
    };
    delete next.preDispatch;
    this.unresolvedCompactReservations.set(laneKey, next);
    this.reservationCompactSnapshots.delete(laneKey);
    this.notifyComposerCompact();
    return true;
  };

  promoteCompactReservationToUncertain = (
    authority: { gatewayUrl: string; agentId: string; sessionId: string; node?: string },
    clientCommandId: string,
    reason: string,
    extra?: {
      text?: string;
      draftKey?: number;
      draftRevision?: number;
    },
  ): boolean => {
    const laneKey = this.exactCompactReservationKey(authority);
    if (!laneKey) return false;
    const existing = this.unresolvedCompactReservations.get(laneKey);
    if (!existing || existing.clientCommandId !== clientCommandId) return false;
    this.unresolvedCompactReservations.set(laneKey, {
      ...existing,
      status: "uncertain",
      reason: reason || existing.reason,
      ...(extra?.text !== undefined ? { text: extra.text } : {}),
      ...(extra?.draftKey !== undefined ? { draftKey: extra.draftKey } : {}),
      ...(extra?.draftRevision !== undefined ? { draftRevision: extra.draftRevision } : {}),
    });
    this.reservationCompactSnapshots.delete(laneKey);
    this.notifyComposerCompact();
    return true;
  };

  reserveUncertainCompact = (
    authority: { gatewayUrl: string; agentId: string; sessionId: string; node?: string },
    details: {
      clientCommandId: string;
      reason: string;
      text?: string;
      draftKey?: number;
      draftRevision?: number;
    },
  ): void => {
    const laneKey = this.exactCompactReservationKey(authority);
    if (!laneKey) return;
    const gatewayUrl = authority.gatewayUrl.trim();
    const agentId = authority.agentId.trim();
    const sessionId = authority.sessionId.trim();
    const clientCommandId = details.clientCommandId.trim();
    if (!gatewayUrl || !agentId || !sessionId || !clientCommandId) return;
    const existing = this.unresolvedCompactReservations.get(laneKey);
    this.unresolvedCompactReservations.set(laneKey, {
      laneKey,
      gatewayUrl,
      agentId,
      sessionId,
      clientCommandId,
      status: "uncertain",
      reason: details.reason,
      ...(details.text !== undefined
        ? { text: details.text }
        : existing?.text !== undefined
          ? { text: existing.text }
          : {}),
      ...(details.draftKey !== undefined
        ? { draftKey: details.draftKey }
        : existing?.draftKey !== undefined
          ? { draftKey: existing.draftKey }
          : {}),
      ...(details.draftRevision !== undefined
        ? { draftRevision: details.draftRevision }
        : existing?.draftRevision !== undefined
          ? { draftRevision: existing.draftRevision }
          : {}),
    });
    this.reservationCompactSnapshots.delete(laneKey);
    this.notifyComposerCompact();
  };

  releaseCompactReservation = (
    authority: { gatewayUrl: string; agentId: string; sessionId: string; node?: string },
    clientCommandId: string,
    failureReason?: string,
  ): boolean => {
    const laneKey = this.exactCompactReservationKey(authority);
    if (!laneKey) return false;
    return this.releaseUnresolvedCompactReservation(laneKey, clientCommandId, failureReason);
  };

  releaseUnresolvedCompactReservation = (
    laneKey: string,
    clientCommandId: string,
    failureReason?: string,
  ): boolean => {
    const existing = this.unresolvedCompactReservations.get(laneKey);
    if (!existing || existing.clientCommandId !== clientCommandId) return false;
    this.unresolvedCompactReservations.delete(laneKey);
    this.reservationCompactSnapshots.delete(laneKey);
    const entry = this.composerCompactRequests.get(laneKey);
    if (
      entry &&
      entry.request.outcome.kind === "uncertain" &&
      entry.request.outcome.clientCommandId === clientCommandId
    ) {
      if (failureReason) {
        entry.request = {
          ...entry.request,
          settled: true,
          outcome: { kind: "failed", reason: failureReason },
        };
      } else {
        this.composerCompactRequests.delete(laneKey);
      }
    }
    this.notifyComposerCompact();
    return true;
  };

  private acceptCompactCommandReceipt(
    receipt: NexusTerminalCommandReceipt &
      Readonly<{ session: string; laneKey?: string }>,
  ): void {
    if (
      receipt.commandKind !== "harness.compact" &&
      receipt.commandKind !== "harness.prompt"
    ) {
      return;
    }
    const gateway = this.store.getSnapshot().status?.gatewayUrl?.trim() ?? "";
    if (!gateway) return;
    for (const [laneKey, reservation] of this.unresolvedCompactReservations) {
      if (
        reservation.gatewayUrl !== gateway ||
        reservation.sessionId !== receipt.sessionId ||
        reservation.clientCommandId !== receipt.clientId
      ) {
        continue;
      }
      if (receipt.state === "completed") {
        // A completed `harness.prompt` receipt only proves prompt delivery,
        // NOT that native compaction has finished; only `harness.compact`
        // completion releases the shared exact-lane reservation.
        if (receipt.commandKind === "harness.compact") {
          this.releaseUnresolvedCompactReservation(laneKey, receipt.clientId);
        } else if (reservation.viaPrompt && !reservation.promptAdmitted) {
          this.unresolvedCompactReservations.set(laneKey, {
            ...reservation,
            promptAdmitted: true,
          });
        }
        continue;
      }
      if (receipt.state === "failed") {
        if (receipt.commandKind === "harness.prompt" && reservation.episode) {
          continue;
        }
        const errCode = receipt.error?.code;
        const errMsg = receipt.error?.message?.trim() ?? "";
        const isUncertainFailure =
          errCode === -32011 ||
          errCode === 504 ||
          isUncertainCompactionClearDetail(errMsg);
        if (!isUncertainFailure) {
          this.releaseUnresolvedCompactReservation(
            laneKey,
            receipt.clientId,
            errMsg || "Could not compact.",
          );
        }
      }
    }
    if (receipt.commandKind === "harness.compact" && receipt.state === "completed") {
      let cleared = false;
      for (const [laneKey, entry] of this.composerCompactRequests) {
        if (
          !this.unresolvedCompactReservations.has(laneKey) &&
          entry.sessionId === receipt.sessionId &&
          entry.request.id === receipt.clientId &&
          entry.request.outcome.kind === "failed"
        ) {
          this.composerCompactRequests.delete(laneKey);
          cleared = true;
        }
      }
      if (cleared) this.notifyComposerCompact();
    }
  }

  private acceptCompactQueueTerminal(
    laneKey: string,
    command: NexusQueueCommand,
  ): void {
    if (command.correlationOwned !== true || !command.clientMessageId) return;
    const reservation = this.unresolvedCompactReservations.get(laneKey);
    if (
      !reservation ||
      reservation.sessionId !== command.sessionId ||
      reservation.clientCommandId !== command.clientMessageId
    ) {
      return;
    }
    if (command.state === "completed") {
      if (reservation.viaPrompt && (command.sequence ?? 0) > 0 && !reservation.promptAdmitted) {
        this.unresolvedCompactReservations.set(laneKey, {
          ...reservation,
          promptAdmitted: true,
        });
      }
      return;
    }
    if (command.state === "failed" || command.state === "cancelled") {
      if (reservation.episode) return;
      const errMsg = command.error?.trim() ?? "";
      const isUncertainFailure =
        command.deliveryEvidence === "terminal_uncertain" ||
        command.errorCode === -32011 ||
        command.errorCode === 504 ||
        isUncertainCompactionClearDetail(errMsg);
      if (!isUncertainFailure) {
        this.releaseUnresolvedCompactReservation(
          laneKey,
          command.clientMessageId,
          errMsg || "Could not compact.",
        );
      }
    }
  }

  private hasCallerOwnedPromptAdmission(
    laneKey: string,
    clientMessageId: string,
    sessionId: string,
    reservation?: Pick<UnresolvedCompactReservation, "clientCommandId" | "promptAdmitted"> | null,
  ): boolean {
    if (
      reservation &&
      reservation.clientCommandId === clientMessageId &&
      reservation.promptAdmitted === true
    ) {
      return true;
    }
    return [...this.sessionStream.getSnapshot(laneKey).queueCommands.values()].some(
      (command) =>
        command.clientMessageId === clientMessageId &&
        command.sessionId === sessionId &&
        command.correlationOwned === true &&
        (command.sequence ?? 0) > 0 &&
        ["queued", "claimed", "started", "completed"].includes(command.state),
    );
  }

  composerCompactRequest = (laneKey: string): ComposerCompactRequest | null => {
    const existing = this.composerCompactRequests.get(laneKey)?.request;
    if (existing) return existing;
    const reservation = this.unresolvedCompactReservations.get(laneKey);
    if (!reservation) return null;
    let cached = this.reservationCompactSnapshots.get(laneKey);
    if (!cached) {
      cached =
        reservation.status === "pending"
          ? {
              id: reservation.clientCommandId,
              text: reservation.text ?? "/compact",
              draftKey: reservation.draftKey ?? 0,
              draftRevision: reservation.draftRevision ?? 0,
              dispatchRevision: null,
              ...(reservation.episode ? { episode: reservation.episode } : {}),
              settled: false,
              outcome: { kind: "requested" },
            }
          : {
              id: reservation.clientCommandId,
              text: reservation.text ?? "/compact",
              draftKey: reservation.draftKey ?? 0,
              draftRevision: reservation.draftRevision ?? 0,
              dispatchRevision: null,
              settled: true,
              outcome: {
                kind: "uncertain",
                clientCommandId: reservation.clientCommandId,
                reason: reservation.reason,
              },
            };
      this.reservationCompactSnapshots.set(laneKey, cached);
    }
    return cached;
  };

  subscribeComposerCompact = (listener: () => void): (() => void) => {
    this.composerCompactListeners.add(listener);
    return () => { this.composerCompactListeners.delete(listener); };
  };

  private notifyComposerCompact(): void {
    for (const listener of this.composerCompactListeners) listener();
  }

  private clearComposerCompactRequests(options?: { preserveUnresolvedReservations?: boolean }): void {
    let reservationChanged = false;
    if (!options?.preserveUnresolvedReservations) {
      if (this.unresolvedCompactReservations.size > 0) {
        this.unresolvedCompactReservations.clear();
        this.reservationCompactSnapshots.clear();
        reservationChanged = true;
      }
    } else {
      for (const [laneKey, reservation] of [...this.unresolvedCompactReservations.entries()]) {
        if (reservation.preDispatch) {
          this.unresolvedCompactReservations.delete(laneKey);
          this.reservationCompactSnapshots.delete(laneKey);
          reservationChanged = true;
        } else if (reservation.status !== "uncertain") {
          const entry = this.composerCompactRequests.get(laneKey);
      // Keep any bound episode on a start-only remote reservation across reconnect too.
      if (
        !reservation.episode &&
        entry?.request.episode &&
        ((entry.request.id === reservation.clientCommandId && entry.viaPrompt) ||
          reservation.awaitNativeCompletion)
      ) {
        const next: UnresolvedCompactReservation = {
          ...reservation,
          episode: entry.request.episode,
          status: "uncertain",
          reason:
            "Connection dropped while compaction was in progress; wait before trying again.",
        };
        delete next.preDispatch;
        this.unresolvedCompactReservations.set(laneKey, next);
        this.reservationCompactSnapshots.delete(laneKey);
        reservationChanged = true;
      } else {
        const next: UnresolvedCompactReservation = {
          ...reservation,
          status: "uncertain",
          reason:
            "Connection dropped while compaction was in progress; wait before trying again.",
        };
        delete next.preDispatch;
        this.unresolvedCompactReservations.set(laneKey, next);
        this.reservationCompactSnapshots.delete(laneKey);
        reservationChanged = true;
      }
        }
      }
    }
    if (!this.composerCompactRequests.size) {
      if (reservationChanged) this.notifyComposerCompact();
      return;
    }
    const entries = [...this.composerCompactRequests.values()];
    this.composerCompactRequests.clear();
    for (const entry of entries) {
      entry.abortController?.abort();
      entry.wake?.();
    }
    this.notifyComposerCompact();
  }

  private failUnobservedComposerCompact(laneKey: string, id: string, reason: string): void {
    const entry = this.composerCompactRequests.get(laneKey);
    if (entry?.request.id !== id || entry.request.outcome.kind === "failed" ||
        entry.request.outcome.kind === "uncertain" ||
        entry.request.episode || entry.request.settled) return;
    entry.request = { ...entry.request, outcome: { kind: "failed", reason } };
    this.notifyComposerCompact();
  }

  private observeComposerCompact(laneKey: string, observation: NexusCompactionObservation): void {
    const reservation = this.unresolvedCompactReservations.get(laneKey);
    const entry = this.composerCompactRequests.get(laneKey);
    if (
      reservation?.status === "uncertain" ||
      (reservation && !entry) ||
      entry?.request.outcome.kind === "uncertain"
    ) {
      // Bare `/compact` (`viaPrompt !== true` and `!awaitNativeCompletion`)
      // uncertain reservations recover ONLY via correlated `harness.compact`
      // `command_receipt` — never via unrelated compaction episodes.
      // Noted `/compact <note>` (`viaPrompt === true`) and accepted start-only
      // remote peer receipts (`awaitNativeCompletion === true`) NEVER adopt an
      // unbound episode after reconnect (`status === "uncertain"`): only an
      // already-bound episode can release on matching `{ operationId, source }`.
      if (!reservation || (!reservation.viaPrompt && !reservation.awaitNativeCompletion)) {
        return;
      }
      const { episode } = observation;
      if (reservation.episode) {
        if (
          observation.kind === "started" ||
          !sameCompactionKey(reservation.episode, episode)
        ) {
          return;
        }
        if (observation.kind === "ended") {
          if (reservation.awaitNativeCompletion && !reservation.startReceiptAccepted && reservation.status === "pending") {
            this.unresolvedCompactReservations.set(laneKey, {
              ...reservation,
              pendingNativeTerminal: "ended",
            });
            return;
          }
          this.releaseUnresolvedCompactReservation(
            laneKey,
            reservation.clientCommandId,
          );
        } else if (observation.kind === "cleared") {
          const detail = observation.detail.trim();
          if (!isUncertainCompactionClearDetail(detail)) {
            const failure = detail || "Could not compact.";
            if (reservation.awaitNativeCompletion && !reservation.startReceiptAccepted && reservation.status === "pending") {
              this.unresolvedCompactReservations.set(laneKey, {
                ...reservation,
                pendingNativeTerminal: { failed: failure },
              });
              return;
            }
            this.releaseUnresolvedCompactReservation(
              laneKey,
              reservation.clientCommandId,
              failure,
            );
          }
        }
        return;
      }
      // Bind a strictly post-acceptance compaction episode for an active
      // start-only remote peer receipt (e.g. Brief Compact with no composer entry).
      // Never bind before startReceiptAccepted (pre-admission episodes could belong
      // to another operator). Accept explicit manual triggers and triggerless Codex
      // App Server contextCompaction events while still ignoring automatic compactions.
      if (
        reservation.awaitNativeCompletion &&
        reservation.startReceiptAccepted &&
        reservation.status === "pending" &&
        observation.kind === "started" &&
        (observation.episode.trigger === "manual" ||
          (observation.episode.trigger == null &&
            observation.episode.source === "codex")) &&
        observation.revision > (reservation.dispatchRevision ?? -1) &&
        (observation.receiveSequence === undefined ||
          reservation.dispatchSequence === undefined ||
          observation.receiveSequence > reservation.dispatchSequence)
      ) {
        this.unresolvedCompactReservations.set(laneKey, {
          ...reservation,
          episode: { operationId: episode.operationId, source: episode.source },
        });
        this.reservationCompactSnapshots.delete(laneKey);
        this.notifyComposerCompact();
      }
      return;
    }
    if (!entry) return;
    const { request, pendingBareReply } = entry;
    if (request.outcome.kind === "failed") {
      // A late compaction completion on the lane supersedes a stale "Could not compact" failure cue.
      if (!reservation && observation.kind === "ended") {
        this.composerCompactRequests.delete(laneKey);
        this.notifyComposerCompact();
      }
      return;
    }
    if (request.settled || request.dispatchRevision === null || pendingBareReply?.terminal) return;
    const { episode } = observation;
    const knownEpisode = pendingBareReply?.episode ?? request.episode;
    if (knownEpisode) {
      if (observation.kind === "started" || !sameCompactionKey(knownEpisode, episode)) return;
      const reason = observation.kind === "cleared" ? observation.detail : "";
      const outcome: CompactRequestOutcome = reason ? { kind: "failed", reason } : request.outcome;
      if (pendingBareReply) {
        pendingBareReply.terminal = outcome;
        if (reservation?.awaitNativeCompletion && reservation.status === "pending") {
          this.unresolvedCompactReservations.set(laneKey, {
            ...reservation,
            pendingNativeTerminal:
              outcome.kind === "failed" ? { failed: outcome.reason } : "ended",
          });
        }
        return;
      }
      entry.request = { ...request, settled: true, outcome };
      this.releaseUnresolvedCompactReservation(
        laneKey,
        reservation?.awaitNativeCompletion && reservation.status === "pending"
          ? reservation.clientCommandId
          : request.id,
        outcome.kind === "failed" ? outcome.reason : undefined,
      );
    } else {
      if (observation.kind !== "started" || observation.episode.trigger !== "manual" ||
          observation.revision <= request.dispatchRevision ||
          (observation.receiveSequence !== undefined && entry.dispatchSequence !== undefined &&
            observation.receiveSequence <= entry.dispatchSequence)) return;
      // The bare RPC has already crossed its exact-lane dispatch guard. The
      // prompt path also needs caller-owned queue admission before a native start.
      if (
        entry.viaPrompt &&
        !this.hasCallerOwnedPromptAdmission(
          laneKey,
          request.id,
          entry.sessionId,
          reservation,
        )
      ) {
        return;
      }
      const key = { operationId: episode.operationId, source: episode.source };
      if (pendingBareReply) {
        pendingBareReply.episode = key;
        if (reservation?.awaitNativeCompletion && reservation.status === "pending") {
          this.unresolvedCompactReservations.set(laneKey, {
            ...reservation,
            episode: key,
          });
        }
        return;
      }
      entry.request = { ...request, episode: key };
      if (
        reservation &&
        ((reservation.clientCommandId === request.id && reservation.viaPrompt) ||
          (reservation.awaitNativeCompletion && reservation.status === "pending"))
      ) {
        this.unresolvedCompactReservations.set(laneKey, {
          ...reservation,
          episode: key,
        });
      }
    }
    this.notifyComposerCompact();
  }

  runComposerCompact(
    target: string,
    authority: NexusSessionLaneAuthority | undefined,
    command: CompactCommand,
    support: CompactSupport,
    draft: Pick<ComposerCompactRequest, "text" | "draftKey" | "draftRevision">,
  ): Promise<CompactRequestOutcome> | null {
    if (!this.store.getSnapshot().status?.writeAuthenticated) {
      throw new Error("Sign in to compact this agent.");
    }
    const requestedNode = authority?.node?.trim().toLowerCase() || undefined;
    if (requestedNode && !resolveUiOwnerRemoteNode(this, requestedNode)) {
      throw new Error("Compaction is not available on non-Owner remote peer sessions.");
    }
    const lane = this.captureSessionMutation(target, authority);
    if (lane.args.node && !resolveUiOwnerRemoteNode(this, lane.args.node)) {
      throw new Error("Compaction is not available on non-Owner remote peer sessions.");
    }
    const bound = {
      agentId: lane.args.agentId,
      sessionId: lane.args.sessionId,
      gatewayUrl: lane.args.expectedGatewayUrl,
      ...(lane.args.node ? { node: lane.args.node } : {}),
    };
    const key = this.sessionLaneKey(target, bound);
    const initial = this.sessionStream.getSnapshot(key);
    const request = this.composerCompactRequest(key);
    if (
      this.unresolvedCompactReservations.has(key) ||
      (request?.outcome.kind === "requested" && !request.settled) ||
      request?.outcome.kind === "uncertain"
    ) {
      return null;
    }
    const id = this.createSessionMessageId(target);
    const abortController = new AbortController();
    const entry: ComposerCompactEntry = {
      request: { ...draft, id, dispatchRevision: null, outcome: { kind: "requested" } },
      sessionId: bound.sessionId,
      viaPrompt: Boolean(command.note),
      pendingBareReply: command.note ? undefined : {},
      abortController,
    };
    // Reserve the exact lane synchronously across BOTH Composer and Brief (including
    // noted `/compact <note>` prompts and while waiting on a busy turn).
    const preReserved = this.reserveCompactAttempt(bound, {
      clientCommandId: id,
      reason: "Compaction is in progress; wait before trying again.",
      preDispatch: true,
      viaPrompt: Boolean(command.note),
      text: entry.request.text,
      draftKey: entry.request.draftKey,
      draftRevision: entry.request.draftRevision,
    });
    if (preReserved) {
      return null;
    }
    this.composerCompactRequests.set(key, entry);
    this.notifyComposerCompact();

    const deliver = async (send: (authority: NexusSessionLaneAuthority, dispatched: () => void) => Promise<void>) => {
      const isCurrent = () => !this.disposed && !this.sessionLoginPending &&
        this.composerCompactRequests.get(key) === entry && lane.isCurrent() &&
        this.store.getSnapshot().status?.writeAuthenticated === true;
      const isBusy = (state: typeof initial) => state.turnActive || state.compaction.active !== null;
      const heldAt = isBusy(initial) ? initial.revision : null;
      const baseline = initial.observation;
      const observer = this.sessionObserverRefs.get(key);
      const canDispatch = () => {
        const state = this.sessionStream.getSnapshot(key);
        if (isBusy(state)) return false;
        if (heldAt === null) return true;
        // An unmounted watch cannot provide new evidence for the held request.
        const watching = !observer || (this.sessionObserverRefs.get(key)?.count ?? 0) > 0;
        if (!watching) return false;
        const evidence = state.nativeTurnEvidence;
        if (baseline?.owner || state.observation?.owner || evidence) {
          return evidence !== undefined && evidence.liveIdleRevision > heldAt && (
            evidence.observation.owner !== baseline?.owner ||
            (evidence.observation.revision ?? -1) > (baseline?.revision ?? -1)
          );
        }
        return state.turnEndRevision > heldAt;
      };
      while (isCurrent() && !canDispatch()) {
        await new Promise<void>((resolve) => {
          const check = () => {
            if (isCurrent() && !canDispatch()) return;
            unsubscribeStream();
            unsubscribeStore();
            entry.wake = undefined;
            resolve();
          };
          const unsubscribeStream = this.sessionStream.subscribe(check);
          const unsubscribeStore = this.store.subscribe(check);
          entry.wake = check;
          check();
        });
      }
      if (!isCurrent()) throw new Error("The captured session changed before compaction could start.");
      await send(bound, () => {
        entry.dispatchSequence = this.compactionReceiveSequence;
        entry.request = { ...entry.request, dispatchRevision: this.sessionStream.getSnapshot(key).revision };
        this.notifyComposerCompact();
      });
    };
    const capturedSnap = this.store.getSnapshot();
    const capturedSourceEpoch = capturedSnap.sourceEpoch ?? 0;
    const capturedSourceGeneration = capturedSnap.status?.sourceGeneration?.trim() || "";
    const sameSource = () => {
      if (this.disposed || this.sessionLoginPending) return false;
      const now = this.store.getSnapshot();
      return (
        !now.gatewayOffline &&
        now.status?.connected === true &&
        now.status?.gatewayUrl === bound.gatewayUrl &&
        (now.sourceEpoch ?? 0) === capturedSourceEpoch &&
        (now.status?.sourceGeneration?.trim() || "") === capturedSourceGeneration
      );
    };
    return requestCompact(command, support, {
      compact: () =>
        deliver((bound, dispatched) =>
          compactLane(this, target, bound, bound.gatewayUrl, dispatched, {
            signal: abortController.signal,
            isActive: () => !this.disposed && this.composerCompactRequests.get(key) === entry,
            replacePreDispatchId: id,
            reservationMeta: {
              text: entry.request.text,
              draftKey: entry.request.draftKey,
              draftRevision: entry.request.draftRevision,
            },
          }),
        ),
      sendPrompt: (text) =>
        deliver((bound, dispatched) =>
          this.send("session", target, text, {
            sessionAuthority: bound,
            clientMessageId: id,
            compactNote: true,
            onCompactDispatch: () => {
              dispatched();
              this.markCompactReservationDispatched(bound, id, {
                dispatchRevision: entry.request.dispatchRevision ?? undefined,
                dispatchSequence: entry.dispatchSequence,
              });
            },
          }),
        ),
    }).then((outcome) => {
      if (this.composerCompactRequests.get(key) !== entry) return outcome;
      if (!sameSource()) {
        this.composerCompactRequests.delete(key);
        this.notifyComposerCompact();
        return outcome;
      }
      const pendingBareReply = entry.pendingBareReply;
      if (pendingBareReply) {
        if (this.composerCompactRequests.get(key) !== entry) {
          // If cancelled before compactLane adopted the pre-dispatch reservation, release it.
          const currentRes = this.unresolvedCompactReservations.get(key);
          if (currentRes?.clientCommandId === id && currentRes.preDispatch) {
            this.releaseCompactReservation(bound, id);
          }
          return outcome;
        }
        entry.pendingBareReply = undefined;
        const currentRes = this.unresolvedCompactReservations.get(key);
        if (currentRes?.clientCommandId === id && currentRes.preDispatch) {
          this.releaseCompactReservation(bound, id, outcome.kind === "failed" ? outcome.reason : undefined);
        }
        if (outcome.kind === "failed") {
          entry.request = { ...entry.request, outcome };
        } else if (outcome.kind === "uncertain") {
          this.reserveUncertainCompact(bound, {
            clientCommandId: outcome.clientCommandId,
            reason: outcome.reason,
            text: entry.request.text,
            draftKey: entry.request.draftKey,
            draftRevision: entry.request.draftRevision,
          });
          // Uncorrelated provisional episodes must never override uncertainty.
          entry.request = {
            ...entry.request,
            episode: undefined,
            settled: true,
            outcome,
          };
        } else {
          const { episode, terminal } = pendingBareReply;
          // Codex's triggerless native episodes drive the lane display. Its
          // correlated command reply releases the composer reservation.
          entry.request = {
            ...entry.request,
            episode,
            settled: terminal !== undefined || (support === "no-note" && !episode),
            outcome: terminal ?? outcome,
          };
        }
        this.notifyComposerCompact();
        return entry.request.outcome;
      }
      // Noted `/compact <note>` path: release cleanly once settled or on proven pre-write refusal;
      // keep the exact-lane reservation active while queued/running or after reconnect until terminal.
      const stillCurrent = this.composerCompactRequests.get(key) === entry;
      if (outcome.kind === "requested") {
        if (stillCurrent && entry.request.settled === true) {
          this.releaseCompactReservation(bound, id);
        }
      } else if (outcome.kind === "failed") {
        const currentRes = this.unresolvedCompactReservations.get(key);
        const shouldRelease =
          currentRes?.clientCommandId === id &&
          (currentRes.preDispatch === true ||
            (currentRes.status !== "uncertain" &&
              !currentRes.episode &&
              !isUncertainCompactionClearDetail(outcome.reason)));
        if (shouldRelease) {
          this.releaseCompactReservation(bound, id, outcome.reason);
        }
        this.failUnobservedComposerCompact(key, id, outcome.reason);
        if (entry.request.episode) return entry.request.outcome;
      }
      return outcome;
    });
  }

  subscribeSessionModel = (listener: () => void): (() => void) =>
    this.sessionModels.subscribe(listener);

  sessionModelSnapshot(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): SessionModelSnapshot {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding
      ? this.sessionModels.getSnapshot(binding)
      : EMPTY_SESSION_MODEL_SNAPSHOT;
  }

  async refreshSessionModelCatalog(
    target: string,
    authority?: NexusSessionLaneAuthority,
    options?: { reuseWarm?: boolean; automatic?: boolean },
  ): Promise<SessionModelSnapshot> {
    // A lane captured on another Gateway reads no model list at all.
    if (!this.laneSourceCurrent(authority)) {
      throw new Error("This conversation is linked on another Gateway");
    }
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    const args = binding ? this.sessionReadArgs(target, authority) : null;
    if (!binding || !args) {
      throw new Error(
        "session model catalog requires a connected gateway, stable agent id, and runtime session id",
      );
    }
    const sourceEpoch = this.provenSourceEpoch();
    const warmKey = sessionModelBindingKey(binding);
    const warm = this.warmModelCatalogFetches.get(warmKey);
    // One read per session at a time, whoever asks (picker open included).
    if (warm && warm.epoch === sourceEpoch && warm.inFlight) return warm.inFlight;
    const runtimeIncarnation = this.sessionRuntimeIncarnation(binding);
    if (options?.reuseWarm || options?.automatic) {
      // A session that answered "no catalog" (an error, an empty or an
      // unsupported catalog) is not asked again on telemetry ticks, model
      // evidence, roster churn or a source epoch change: only a `session.model`
      // push for it, an explicit picker open, or a replaced runtime (another
      // runtime id, incarnation or start) reads it again.
      if (warm?.unsupported && !runtimeReplaced(warm.runtimeIncarnation ?? null, runtimeIncarnation)) {
        return this.sessionModels.getSnapshot(binding);
      }
      if (warm && warm.epoch === sourceEpoch) {
        const current = this.sessionModels.getSnapshot(binding);
        if (
          options.reuseWarm &&
          warm.settledAt !== undefined &&
          Date.now() - warm.settledAt < NexusUi.WARM_MODEL_CATALOG_TTL_MS &&
          (current.catalog || current.acpCatalog) &&
          !current.catalogError
        ) {
          return current;
        }
      }
    }
    const requestGeneration = this.beginSessionModelCatalogRequest(binding);
    let fetchPromise!: Promise<SessionModelSnapshot>;
    fetchPromise = (async () => {
      let catalog: unknown;
      try {
        catalog = await this.ctx.backend.invoke("models", args, { read: true });
      } catch (error) {
        if (this.warmModelCatalogFetches.get(warmKey)?.inFlight === fetchPromise) {
          this.warmModelCatalogFetches.set(warmKey, { epoch: sourceEpoch, unsupported: true, runtimeIncarnation });
        }
        if (
          this.isCurrentSessionModelCatalogRequest(
            target,
            binding,
            requestGeneration,
            authority,
          )
        ) {
          this.publishSessionCatalog(binding, sourceEpoch, null, error instanceof Error ? error.message : String(error));
        }
        throw error;
      }
      if (
        !this.isCurrentSessionModelCatalogRequest(
          target,
          binding,
          requestGeneration,
          authority,
        )
      ) {
        if (this.warmModelCatalogFetches.get(warmKey)?.inFlight === fetchPromise) {
          this.warmModelCatalogFetches.delete(warmKey);
        }
        const current = this.reconcileSessionModelBinding(
          target,
          undefined,
          authority,
        );
        return current
          ? this.sessionModels.getSnapshot(current)
          : EMPTY_SESSION_MODEL_SNAPSHOT;
      }
      // A catalog read under one viewer is never published for another.
      this.publishSessionCatalog(binding, sourceEpoch, catalog);
      const settled = this.sessionModels.getSnapshot(binding);
      this.warmModelCatalogFetches.set(warmKey, sessionModelCatalogUsable(settled, catalog)
        ? { epoch: sourceEpoch, settledAt: Date.now() }
        : { epoch: sourceEpoch, unsupported: true, runtimeIncarnation });
      return settled;
    })();
    this.warmModelCatalogFetches.set(warmKey, {
      epoch: sourceEpoch,
      inFlight: fetchPromise,
    });
    return fetchPromise;
  }

  /** Model-switch confirmation is now push-driven via Gateway `session.model`. */
  watchNativeModelConfirmation(_target: string, _requestId: number, _authority?: NexusSessionLaneAuthority): () => void {
    return () => {};
  }

  async configureSessionModel(
    target: string, choice: NativeChoice, effort?: string, authority?: NexusSessionLaneAuthority,
    runtimeSnapshot?: RuntimeSnapshotState | null,
  ): Promise<void> {
    if (!this.laneSourceCurrent(authority)) throw new Error("This conversation is linked on another Gateway");
    const binding = this.reconcileSessionModelBinding(target, undefined, authority);
    const args = binding ? this.sessionReadArgs(target, authority) : null;
    if (!binding || !args) throw new Error("Model switching requires the connected exact session");
    const member = this.memberForAgent(target, authority);
    if (!member || !isLivePresence(member.presence)) {
      throw new Error("Model switching requires a live agent runtime");
    }
    const modelSourceEpoch = this.provenSourceEpoch();
    // Admission: the clicked choice's own offer (load stamp, binding, runtime,
    // revision, model, config, efforts) must be in the current catalog, and
    // that catalog must have been read under the current, proven viewer.
    const offeredBy = this.sessionModels.getSnapshot(binding).acpCatalog;
    if (offeredBy && !catalogRuntimeCurrent(offeredBy.runtimeId, runtimeSnapshot)) {
      throw new Error("Model switching requires a live agent runtime");
    }
    if (!this.admitOffer(choice, offeredBy, offeredBy?.choices.filter(value => value.id === choice.id), modelSourceEpoch)) {
      throw Object.assign(new Error("This model is no longer offered by the exact session. Reopen the menu to see the current choices."),
        { selectionFailure: "offer_changed" });
    }
    const request = this.sessionModels.beginNativeSwitch(binding, choice, effort);
    if (!request) throw new Error("Model switching is unavailable or already awaiting confirmation");
    this.nativeSwitchEpochs.set(request.id, modelSourceEpoch);
    // A reply that lands after the viewer changed retires A's operation and
    // touches nothing of B's: no receipt, catalog or settlement, no retry.
    const retiredByViewerChange = () => {
      if (this.sessionResultCurrent(modelSourceEpoch)) return false;
      this.sessionModels.retireNativeSwitch(binding, request.id);
      return true;
    };
    const viewerChanged = "The viewer changed while this model change was sent. Its outcome is unknown; it was not retried.";
    let value: unknown;
    try {
      value = await this.ctx.backend.invoke("configure_model", {
        name: target, agentId: binding.agentId, sessionId: binding.sessionId,
        expectedGatewayUrl: binding.gateway, runtimeId: request.runtimeId, revision: request.revision,
        ...(binding.node ? { node: binding.node } : {}),
        modelId: choice.id, ...(request.offerBindingId ? { nativeBindingId: request.offerBindingId } : {}), ...(choice.configId ? { configId: choice.configId } : {}), ...(effort ? { effort } : {}),
      });
    } catch {
      if (retiredByViewerChange()) throw new NativeModelSwitchOutcomeError("unknown", viewerChanged);
      if (!this.laneSourceCurrent(authority) || this.reconcileSessionModelBinding(target, undefined, authority) !== binding
        || this.sessionModels.getSnapshot(binding).nativeSwitch?.id !== request.id) return;
      // Invocation errors cannot prove that no native mutation occurred.
      this.sessionModels.settleNativeSwitch(binding, request.id, "unknown");
      throw new NativeModelSwitchOutcomeError(this.sessionModels.getSnapshot(binding).nativeSwitch?.status);
    }
    if (retiredByViewerChange()) throw new NativeModelSwitchOutcomeError("unknown", viewerChanged);
    if (!this.laneSourceCurrent(authority) || this.reconcileSessionModelBinding(target, undefined, authority) !== binding
      || this.sessionModels.getSnapshot(binding).nativeSwitch?.id !== request.id) return;
    const result = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
    const expectedMethod = choice.configId ? "session/set_config_option" : "_nexus/session/queue_model_switch";
    // A generic RPC error carries no proof of which layer refused the change.
    // Only the bridge's explicit pre-dispatch disposition proves it was unsent.
    const status = result?.method === null && result.status === "rejected" && result.errorCode === -32602 ? "not-sent"
      : result?.method === expectedMethod && result.status === "acknowledged" ? "acknowledged" : "unknown";
    if (status === "acknowledged") this.sessionModels.bindNativeMutationReceipt(binding, request.id, result?.nativeRequest);
    if (result?.catalog) {
      const currentCatalog = this.sessionModels.getSnapshot(binding).acpCatalog;
      const returned = result.catalog as Record<string, unknown>;
      if (!currentCatalog || (typeof returned.revision === "number" && returned.revision >= currentCatalog.revision)) {
        this.publishSessionCatalog(binding, modelSourceEpoch, result.catalog);
      }
    }
    if (status === "acknowledged") this.sessionModels.acceptNativeConfiguredReceipt(binding, request.id, result?.configured);
    this.sessionModels.settleNativeSwitch(binding, request.id, status === "acknowledged" ? "pending" : status,
      status === "not-sent" && result?.refusalReason === "catalog_changed" ? "catalog_changed" : undefined);
    const outcome = this.sessionModels.getSnapshot(binding).nativeSwitch;
    if (status !== "acknowledged" && outcome?.id === request.id) throw new NativeModelSwitchOutcomeError(outcome.status);
  }

  /** One non-model session option (ACP thought level, mode). One RPC, never retried. */
  async configureSessionOption(
    target: string, offer: Pick<NativeConfigOption, "configId" | "offerKey">, value: string,
    authority?: NexusSessionLaneAuthority, runtimeSnapshot?: RuntimeSnapshotState | null,
  ): Promise<void> {
    const configId = offer.configId;
    if (!this.laneSourceCurrent(authority)) throw new Error("This conversation is linked on another Gateway");
    const binding = this.reconcileSessionModelBinding(target, undefined, authority);
    const args = binding ? this.sessionReadArgs(target, authority) : null;
    if (!binding || !args) throw new Error("Changing this option requires the connected exact session");
    const member = this.memberForAgent(target, authority);
    if (!member || !isLivePresence(member.presence)) {
      throw new Error("Changing this option requires a live agent runtime");
    }
    const snapshot = this.sessionModels.getSnapshot(binding);
    const catalog = snapshot.acpCatalog;
    if (catalog && !catalogRuntimeCurrent(catalog.runtimeId, runtimeSnapshot)) {
      throw new Error("Changing this option requires a live agent runtime");
    }
    // Admission rechecks the displayed offer itself: a control rendered for an
    // earlier runtime, revision or value set never writes to the current one.
    const option = catalog?.options.find(candidate =>
      candidate.offerKey === offer.offerKey && candidate.configId === configId);
    // The offer must also come from a catalog read under the current, proven
    // viewer: a pending authority, stale roster or retired operator refuses.
    const sourceEpoch = this.provenSourceEpoch();
    if (!option?.writable || !option.values.some(candidate => candidate.id === value)
      || !this.admitOffer(offer, catalog, catalog?.options.filter(candidate => candidate.configId === configId), sourceEpoch)
      || !catalog) {
      throw Object.assign(new Error("This option is no longer offered by the exact session. Reopen the menu to see the current choices."),
        { selectionFailure: "offer_changed" });
    }
    // Only a switch begun under this viewer locks the options.
    if (snapshot.nativeSwitch && !nativeSwitchSettled(snapshot.nativeSwitch.status)
      && this.admit(this.nativeSwitchEpochs.get(snapshot.nativeSwitch.id), sourceEpoch)) {
      throw new Error("Wait for the model change to finish");
    }
    const key = sessionModelBindingKey(binding);
    if (this.nativeOptionWrites.has(key)) throw new Error("Another option change is still being sent");
    this.nativeOptionWrites.add(key);
    let result: Record<string, unknown> | null = null;
    try {
      const raw = await this.ctx.backend.invoke("configure_option", {
        name: target, agentId: binding.agentId, sessionId: binding.sessionId,
        expectedGatewayUrl: binding.gateway, runtimeId: catalog.runtimeId, revision: catalog.revision,
        ...(binding.node ? { node: binding.node } : {}),
        configId, value,
      });
      result = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    } catch {
      throw new Error("The option change outcome is unknown. Check the agent terminal; it was not retried.");
    } finally {
      this.nativeOptionWrites.delete(key);
    }
    if (!this.laneSourceCurrent(authority) || this.reconcileSessionModelBinding(target, undefined, authority) !== binding) return;
    // The viewer changed while sending: never publish the old viewer's result.
    if (!this.sessionResultCurrent(sourceEpoch)) {
      throw new Error("The option change outcome is unknown. Check the agent terminal; it was not retried.");
    }
    if (result?.catalog) {
      const currentCatalog = this.sessionModels.getSnapshot(binding).acpCatalog;
      const returned = result.catalog as Record<string, unknown>;
      if (!currentCatalog || (typeof returned.revision === "number" && returned.revision >= currentCatalog.revision)) {
        this.publishSessionCatalog(binding, sourceEpoch, result.catalog);
      }
    }
    if (result?.status === "rejected") {
      const stale = result.method === null && result.errorCode === -32602 && result.refusalReason === "catalog_changed";
      throw Object.assign(new Error(stale ? "The catalog changed. Reopen the picker." : "The option change was rejected."),
        { selectionFailure: stale ? "catalog_changed" : "refused" });
    }
    if (result?.status !== "acknowledged" || result.method !== "session/set_config_option") {
      throw new Error("The option change outcome is unknown. Check the agent terminal; it was not retried.");
    }
  }

  /** The store's source epoch while its viewer is proven: connected, not
   * awaiting a replacement authority, and with a roster read under it. */
  private provenSourceEpoch(): number | null {
    const snapshot = this.store.getSnapshot();
    if (!snapshot.status?.connected || this.store.replacingPublishedAuthority
      || snapshot.sourceEpoch == null || snapshot.rosterEpoch !== snapshot.sourceEpoch) return null;
    return snapshot.sourceEpoch;
  }

  /** The single fence for every async session-model result (catalog read
   * success or failure, model reply, option reply): it may change state only
   * while the proven source epoch it started under is still current. */
  private sessionResultCurrent(sourceEpoch: number | null): boolean {
    return this.admit(sourceEpoch);
  }

  /** THE admission rule for every session-model offer and async result:
   * the captured proof (the source epoch a catalog was read, a switch began
   * or a request started under) must equal the current proof, and both must
   * be positive. Missing, null or pending proof never matches anything, not
   * even another missing proof: absent proof fails closed. */
  private admit(captured: number | null | undefined, current: number | null = this.provenSourceEpoch()): boolean {
    return typeof captured === "number" && typeof current === "number" && captured === current;
  }

  /** admit() for a clicked model or option offer: its full opaque identity
   * (load stamp, Gateway, agent/session, runtime, revision and offered
   * values) must match a candidate of the current catalog, and that catalog's
   * read epoch must pass admit(). A missing key never matches. */
  private admitOffer(
    offer: { offerKey?: string } | null | undefined,
    catalog: AcpModelCatalog | null | undefined,
    candidates: readonly { offerKey?: string }[] | undefined,
    current: number | null,
  ): boolean {
    const key = offer?.offerKey;
    return typeof key === "string" && key.length > 0 && Boolean(catalog)
      && Boolean(candidates?.some(candidate => candidate.offerKey === key))
      && this.admit(catalog ? this.catalogSourceEpochs.get(catalog) : undefined, current);
  }

  /** Every write of a native catalog (or its load error) goes through here:
   * fenced by the epoch it was read under, and stamped with it. */
  private publishSessionCatalog(
    binding: SessionModelBinding, sourceEpoch: number | null, value: unknown, loadError?: string,
  ): boolean {
    if (!this.sessionResultCurrent(sourceEpoch)) return false;
    this.sessionModels.replaceCatalog(binding, value, loadError);
    const catalog = this.sessionModels.getSnapshot(binding).acpCatalog;
    if (catalog && sourceEpoch !== null) this.catalogSourceEpochs.set(catalog, sourceEpoch);
    return true;
  }

  setDesiredSessionModel(
    target: string,
    selection: DesiredSessionModelSelection | null,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding ? this.sessionModels.setDesired(binding, selection) : false;
  }

  freezeSessionModelPrompt(
    target: string,
    input: Readonly<{ clientMessageId: string; text: string }>,
    authority?: NexusSessionLaneAuthority,
  ): FrozenSessionModelPrompt | null {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding ? this.sessionModels.freezePrompt(binding, input) : null;
  }

  freezeSessionModelRetry(
    target: string,
    clientMessageId: string,
    authority?: NexusSessionLaneAuthority,
  ): FrozenSessionModelPrompt | null {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding
      ? this.sessionModels.freezeRetry(binding, clientMessageId)
      : null;
  }

  rollbackSessionModelRetry(
    target: string,
    clientMessageId: string,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding
      ? this.sessionModels.rollbackRetry(binding, clientMessageId)
      : false;
  }

  markSessionModelRetryQueued(
    target: string,
    clientMessageId: string,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding
      ? this.sessionModels.markRetryQueued(binding, clientMessageId)
      : false;
  }

  /**
   * The operator's DM to one agent by its stable id, sent only while this
   * plugin is connected to `gatewayUrl` (the runtime link's captured source),
   * with an idempotency key; the backend answers with a typed outcome
   * (`nexus.dm_agent`). Used by Lens comment delivery (C35/C40).
   */
  async sendAgentDm(input: {
    voiceContext?: import("@/ports/chat/ChatPort").ChatInput["voiceContext"];
    agentId: string;
    name: string;
    node?: string;
    message: string;
    idempotencyKey: string;
    gatewayUrl: string;
  }): Promise<unknown> {
    this.assertGatewayOnline();
    // an Action Board comment goes as the operator's DM, marked in
    // metadata as the board relaying it; the body agents act on is unchanged.
    const relay = actionBoardRelayMetadata(input.message, () => this.identityName());
    const voice = input.voiceContext ? { origin: "voice" as const, voiceContext: input.voiceContext } : null;
    const metadata = voice || relay ? { ...voice, ...relay } : null;
    return this.ctx.backend.invoke("dm_agent", {
      agentId: input.agentId,
      name: input.name,
      ...(input.node ? { node: input.node } : {}),
      message: input.message,
      idempotencyKey: input.idempotencyKey,
      expectedGatewayUrl: input.gatewayUrl,
      ...(metadata && { metadata }),
    });
  }

  private capturedDmRetryBucketKey(recipient: {
    gatewayUrl?: string | null;
    target?: string | null;
    name?: string | null;
    agentId?: string | null;
    node?: string | null;
  }): string {
    const gatewayUrl = typeof recipient.gatewayUrl === "string" ? recipient.gatewayUrl : "";
    const target = typeof recipient.target === "string"
      ? recipient.target.trim()
      : typeof recipient.name === "string"
        ? recipient.name.trim()
        : "";
    const agentId = typeof recipient.agentId === "string" ? recipient.agentId.trim() : "";
    const node = typeof recipient.node === "string" ? recipient.node.trim().toLowerCase() : "";
    const viewer = this.store.cacheAuthority ?? "";
    const operator = this.identityName();
    return JSON.stringify([gatewayUrl, target, agentId, node, viewer, operator]);
  }

  private rememberCapturedDmRetryKey(
    bucketKey: string,
    message: string,
    idempotencyKey: string,
    everUncertain: boolean,
  ): void {
    this.capturedDmRetryKeys.delete(bucketKey);
    while (this.capturedDmRetryKeys.size >= NexusUi.CAPTURED_DM_RETRY_KEY_MAX) {
      const oldest = this.capturedDmRetryKeys.keys().next().value;
      if (oldest === undefined) break;
      this.capturedDmRetryKeys.delete(oldest);
    }
    this.capturedDmRetryKeys.set(bucketKey, { message, idempotencyKey, everUncertain });
  }

  verifyCapturedDmRecipient(
    captured: CapturedDmRecipient,
    snapshot: NexusSnapshot = this.store.getSnapshot(),
  ): CapturedDmVerification {
    const expectedGateway =
      typeof captured.gatewayUrl === "string" && captured.gatewayUrl.trim()
        ? captured.gatewayUrl
        : null;
    const expectedAgentId =
      typeof captured.agentId === "string" && captured.agentId.trim()
        ? captured.agentId.trim()
        : null;
    const expectedNode =
      typeof captured.node === "string" && captured.node.trim()
        ? captured.node.trim().toLowerCase()
        : null;
    const hasRecipientCapture = Boolean(expectedAgentId || expectedNode);
    const targetName = captured.target.trim();
    if (
      snapshot.gatewayOffline ||
      snapshot.status?.connected !== true ||
      this.store.replacingPublishedAuthority
    ) {
      return {
        ok: false,
        reason:
          "This direct chat's Gateway is not connected; nothing was sent. Reopen this agent when connected.",
      };
    }
    const liveGateway = snapshot.status.gatewayUrl ?? "";
    if (!liveGateway) {
      return {
        ok: false,
        reason: "Nexus is not connected to a Gateway; nothing was sent.",
      };
    }
    if (expectedGateway !== null && liveGateway !== expectedGateway) {
      return {
        ok: false,
        reason:
          "This direct chat was opened on another Gateway; nothing was sent. Reopen this agent on the current Gateway.",
      };
    }
    if (hasRecipientCapture) {
      if (!expectedGateway) {
        return {
          ok: false,
          reason:
            "This direct chat's Gateway source is missing; nothing was sent. Reopen this agent from Nexus or its project.",
        };
      }
      if (!expectedAgentId) {
        return {
          ok: false,
          reason:
            "This direct chat has no verified recipient identity; nothing was sent. Reopen this agent from Nexus or its project.",
        };
      }
      if (!targetName) {
        return {
          ok: false,
          reason:
            "This direct chat has no recipient name; nothing was sent. Reopen this agent from Nexus or its project.",
        };
      }
      if (!isRosterCurrentForAuthority(snapshot)) {
        return {
          ok: false,
          reason:
            "Roster is refreshing; recipient cannot be verified yet. Nothing was sent.",
        };
      }
      const matches = snapshot.members.filter(
        (member) =>
          member.name === targetName &&
          member.agentId?.trim() === expectedAgentId &&
          (remoteNodeOf(member) ?? null) === expectedNode,
      );
      if (matches.length !== 1) {
        return {
          ok: false,
          reason:
            "This direct chat's recipient changed or can no longer be verified; nothing was sent. Reopen this agent to send.",
        };
      }
      return {
        ok: true,
        gatewayUrl: expectedGateway,
        exactRecipient: {
          agentId: expectedAgentId,
          name: targetName,
          gatewayUrl: expectedGateway,
          ...(expectedNode ? { node: expectedNode } : {}),
        },
      };
    }
    if (!expectedGateway) {
      return {
        ok: false,
        reason:
          "This direct chat's Gateway source is missing; nothing was sent.",
      };
    }
    return {
      ok: true,
      gatewayUrl: expectedGateway,
      exactRecipient: null,
    };
  }

  async send(
    mode: ConversationMode,
    target: string,
    body: string,
    options: {
      metadata?: { origin: "voice"; voiceContext: NonNullable<import("@/ports/chat/ChatPort").ChatInput["voiceContext"]> };
      clientMessageId?: string;
      /** A headed Claude compaction note is sent through the prompt path. */
      compactNote?: boolean;
      onCompactDispatch?: () => void;
      modelPrompt?: FrozenSessionModelPrompt;
      sessionAuthority?: NexusSessionLaneAuthority;
      /** A linked interrupted resend already has its original presentation row. */
      reuseInterruptedRow?: boolean;
      dmRecipient?: CapturedDmRecipient;
      dmAttempt?: DmAttemptOptions;
      threadAttempt?: {
        clientMessageId: string;
        expectedThreadId: string | null;
        sourceGeneration?: string;
        settle: (receipt: { status?: string; messageId?: string | null; reason?: string }) => void;
      };
      /** The Gateway a thread post or a DM is fenced to (a linked thread, or
       * answers bound to the Gateway their conversation was read from). */
      gatewayUrl?: string;
    } = {},
  ): Promise<void> {
    this.assertGatewayOnline();
    const voice = options.metadata ? {metadata:options.metadata} : {};
    if (mode === "thread" || mode === "dm") {
      if (mode === "dm" && options.dmRecipient) {
        const verification = this.verifyCapturedDmRecipient(options.dmRecipient);
        if (!verification.ok) {
          throw new Error(verification.reason);
        }
        const dmAttempt = options.dmAttempt;
        if (dmAttempt && !verification.exactRecipient) {
          throw new Error(
            "This direct chat has no verified recipient identity; nothing was sent. Reopen this agent from Nexus or its project.",
          );
        }
        if (verification.exactRecipient) {
          if (dmAttempt) {
            if (!/^[A-Za-z0-9._:-]+$/.test(dmAttempt.idempotencyKey)) {
              throw new Error("Invalid DM idempotency key; nothing was sent.");
            }
            const liveSnapshot = this.store.getSnapshot();
            const liveViewer = this.store.cacheAuthority;
            const liveOperator = this.identityName();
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
            if (
              (dmAttempt.viewer !== undefined &&
                dmAttempt.viewer !== liveViewer) ||
              (dmAttempt.operator !== undefined &&
                dmAttempt.operator !== liveOperator) ||
              (dmAttempt.sourceGeneration !== undefined &&
                dmAttempt.sourceGeneration !== liveSourceGeneration)
            ) {
              throw new Error(
                "This direct chat's viewer or source changed; nothing was sent.",
              );
            }
          }
          const bucketKey = dmAttempt
            ? null
            : this.capturedDmRetryBucketKey(verification.exactRecipient);
          const explicitKey =
            dmAttempt?.idempotencyKey ??
            (options.clientMessageId && /^[A-Za-z0-9._:-]+$/.test(options.clientMessageId)
              ? options.clientMessageId
              : null);
          const existingRetry =
            !dmAttempt && !explicitKey && bucketKey !== null
              ? this.capturedDmRetryKeys.get(bucketKey)
              : undefined;
          if (!dmAttempt && !explicitKey && bucketKey !== null && existingRetry && existingRetry.message !== body) {
            this.capturedDmRetryKeys.delete(bucketKey);
          }
          const idempotencyKey =
            explicitKey ??
            (existingRetry && existingRetry.message === body
              ? existingRetry.idempotencyKey
              : makeDmIdempotencyKey());
          const settle = (outcome: "accepted" | "refused" | "unknown") => {
            if (dmAttempt) {
              dmAttempt.onSettlement?.(outcome);
              return;
            }
            if (bucketKey === null) return;
            if (outcome === "accepted") {
              this.capturedDmRetryKeys.delete(bucketKey);
            } else if (outcome === "refused") {
              const current = this.capturedDmRetryKeys.get(bucketKey);
              if (!current?.everUncertain) {
                this.capturedDmRetryKeys.delete(bucketKey);
              }
            } else if (!explicitKey) {
              this.rememberCapturedDmRetryKey(bucketKey, body, idempotencyKey, true);
            }
          };
          let result:
            | {
                status?: string;
                messageId?: string | null;
                reason?: string;
                queued?: boolean;
                deliveryStatus?: string;
                waitingReason?: string;
              }
            | undefined;
          try {
            result = await this.ctx.backend.invoke<{
              status?: string;
              messageId?: string | null;
              reason?: string;
              queued?: boolean;
              deliveryStatus?: string;
              waitingReason?: string;
            }>("dm_agent", {
              ...voice,
              agentId: verification.exactRecipient.agentId,
              name: verification.exactRecipient.name,
              message: body,
              idempotencyKey,
              expectedGatewayUrl: verification.exactRecipient.gatewayUrl,
            });
          } catch (error) {
            settle("unknown");
            throw error;
          }
          if (result && typeof result === "object" && "status" in result) {
            if (result.status === "accepted") {
              // 201 queued: the peer is away; the Gateway holds it and delivers on reconnect.
              if (
                result.queued === true &&
                typeof result.messageId === "string" &&
                result.messageId &&
                result.deliveryStatus === "waiting_for_peer"
              ) {
                this.notePeerQueuedDm(
                  result.messageId,
                  result.waitingReason?.trim() || "Waiting for the remote machine",
                  verification.exactRecipient.node ?? null,
                );
              }
              settle("accepted");
              return;
            }
            settle(result.status === "refused" ? "refused" : "unknown");
            throw new Error(
              typeof result.reason === "string" && result.reason.trim()
                ? result.reason.trim()
                : result.status === "unknown"
                  ? "Couldn't confirm delivery: Nexus did not confirm the message; it may have been sent. Check before resending."
                  : "Direct message was refused; nothing was sent.",
            );
          }
          settle("accepted");
          return;
        }
        await this.ctx.backend.invoke("dm", {
          ...voice,
          name: target,
          message: body,
          expectedGatewayUrl: verification.gatewayUrl,
        });
        return;
      }
      const gatewayUrl = options.gatewayUrl;
      if (gatewayUrl !== undefined) {
        const status = this.store.getSnapshot().status;
        if (!gatewayUrl || status?.connected !== true || status.gatewayUrl !== gatewayUrl) {
          throw new Error(
            mode === "thread"
              ? "This thread is linked on another Gateway; nothing was sent."
              : "This direct chat was read on another Gateway; nothing was sent.",
          );
        }
      }
      const fence = gatewayUrl === undefined ? {} : { expectedGatewayUrl: gatewayUrl };
      if (mode === "thread") {
        const attempt = options.threadAttempt;
        if (attempt) {
          const result = await this.ctx.backend.invoke<{ status?: string; messageId?: string | null; reason?: string }>(
            "post", { thread: target, message: body, ...fence, ...voice,
              clientMessageId: attempt.clientMessageId,
              ...(attempt.expectedThreadId ? { expectedThreadId: attempt.expectedThreadId } : {}),
              ...(attempt.sourceGeneration ? { expectedSourceGeneration: attempt.sourceGeneration } : {}),
            },
          );
          attempt.settle(result ?? {});
        } else {
          await this.ctx.backend.invoke("post", { thread: target, message: body, ...fence, ...voice });
        }
      } else {
        await this.ctx.backend.invoke("dm", { name: target, message: body, ...fence, ...voice });
      }
    } else {
      const lane = this.captureSessionMutation(
        target,
        options.sessionAuthority,
      );
      if (
        options.sessionAuthority !== undefined &&
        !this.memberForAgent(target, options.sessionAuthority)
      ) {
        throw new Error(
          "session prompt no longer matches the exact selected agent and runtime session",
        );
      }
      this.ensureCommandCatalog(target, options.sessionAuthority);
      const routed = routeComposerText(
        this.commandCatalogFor(target, options.sessionAuthority),
        body,
      );
      if (routed.kind === "command" && !options.compactNote) {
        if (options.modelPrompt) {
          throw new Error(
            "configured model selection cannot be applied to a harness command",
          );
        }
        await this.ctx.backend.invoke("command", {
          ...lane.args,
          command: routed.name,
          ...(Object.keys(routed.args).length > 0 ? { args: routed.args } : {}),
          clientCommandId: makeClientCommandId(target),
        });
        if (!lane.isCurrent())
          throw new Error(
            "Command completed after the captured session binding changed",
          );
        return;
      }
      if (!options.compactNote) {
        body = this.prepareSessionPromptText(
          target,
          body,
          options.sessionAuthority,
        );
      }
      const clientMessageId =
        options.clientMessageId ?? this.createSessionMessageId(target);
      const modelPrompt = options.modelPrompt;
      const modelBinding = modelPrompt
        ? this.reconcileSessionModelBinding(
            target,
            undefined,
            options.sessionAuthority,
          )
        : null;
      const catalog = modelBinding
        ? this.sessionModels.getSnapshot(modelBinding).catalog
        : null;
      if (
        modelPrompt &&
        (!modelBinding ||
          options.clientMessageId !== modelPrompt.clientMessageId ||
          clientMessageId !== modelPrompt.clientMessageId ||
          body !== modelPrompt.text ||
          modelPrompt.selection.expectedSessionId !== modelBinding.sessionId ||
          !catalog ||
          modelPrompt.selection.catalogRevision !== catalog.catalogRevision ||
          modelPrompt.selection.expectedRuntimeId !== catalog.runtimeId ||
          modelPrompt.selection.expectedAdapterGeneration !==
            catalog.adapterGeneration ||
          !this.sessionModels.isFrozenPromptPending(modelBinding, modelPrompt))
      ) {
        if (modelBinding) {
          this.sessionModels.cancelFrozenPrompt(modelBinding, modelPrompt);
        }
        throw new Error(
          "configured prompt no longer matches the exact bound session catalog",
        );
      }
      const sourceEpoch = this.sessionSourceEpoch;
      const originalLaneKey = this.sessionLaneKey(
        target,
        options.sessionAuthority,
      );
      // idempotent send guard: if an explicit clientMessageId is already
      // proven delivered in this lane (delivery status, live transcript, PACT,
      // or active queue command), repair its display status and never resend.
      if (options.clientMessageId && !options.compactNote) {
        const existingDelivery = this.inspectLocalDeliveryProof(
          originalLaneKey,
          new Set([clientMessageId]),
          body,
        );
        if (existingDelivery.delivered) {
          this.sessionOutgoing.repairDelivered(originalLaneKey, clientMessageId, existingDelivery);
          return;
        }
      }
      if (!options.compactNote && !options.reuseInterruptedRow) {
        this.beginSessionOutgoing(
          target, body, clientMessageId, options.sessionAuthority, "prompt", !modelPrompt,
        );
      }
      if (!isAutoContinueClientMessageId(clientMessageId)) {
        this.apiErrorAutoContinue.markOperatorSend(originalLaneKey);
      }
      if (
        ![
          ...this.sessionStream
            .getSnapshot(originalLaneKey)
            .queueCommands.values(),
        ].some((command) =>
          this.isCurrentQueueCorrelation(command, clientMessageId),
        )
      )
        this.markQueueSaving(
          target,
          body,
          clientMessageId,
          options.sessionAuthority,
        );
      let outcome: unknown;
      const compactPrompt = options.compactNote
        ? this.rememberCompactPrompt(originalLaneKey, clientMessageId, body)
        : undefined;
      try {
        options.onCompactDispatch?.();
        outcome = await this.ctx.backend.invoke<unknown>("prompt", {
          ...voice,
          ...lane.args,
          message: body,
          clientMessageId,
          ...(modelPrompt ? { modelSelection: modelPrompt.selection } : {}),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : typeof error === "string" ? error : "";
        // The portable prompt raises this only when enqueue itself rejects.
        // Keep receipt recovery for a bridge failure after possible admission.
        if (options.compactNote && reason.includes("Nexus session prompt was rejected:")) {
          if (compactPrompt) compactPrompt.rejected = true;
          if (lane.isCurrent()) this.markQueueFailed(target, body, clientMessageId, new Error(reason), options.sessionAuthority);
          throw error;
        }
        // Invocation may have crossed enqueue even when its reply is lost.
        // Only validation above this boundary can restore a fresh-ID draft.
        outcome = {
          disposition: "ack_pending_uncertain",
          sessionId: lane.args.sessionId,
          clientMessageId,
          error: reason.slice(0, 1000) || "Submission reply unavailable",
        };
      }
      const wire =
        outcome && typeof outcome === "object"
          ? (outcome as Record<string, unknown>)
          : {};
      if (sourceEpoch !== this.sessionSourceEpoch) return;
      if (
        lane.isCurrent() &&
        wire.disposition === "rejected_before_submission" &&
        wire.clientMessageId === clientMessageId &&
        wire.sessionId === lane.args.sessionId &&
        typeof wire.error === "string"
      ) {
        const rejection = new Error(wire.error);
        if (compactPrompt) compactPrompt.rejected = true;
        this.markQueueFailed(
          target,
          body,
          clientMessageId,
          rejection,
          options.sessionAuthority,
        );
        this.sessionStream.clearInterruptedPromptReplacement(
          originalLaneKey,
          clientMessageId,
        );
        if (!modelPrompt && this.sessionOutgoing.refuse(
          originalLaneKey, clientMessageId, rejection.message, true,
        )) return;
        throw rejection;
      }
      this.startSubmissionRecovery(target, options.sessionAuthority, true);
      const exact =
        sourceEpoch === this.sessionSourceEpoch &&
        lane.isCurrent() &&
        (!this.sessionSourceGeneration ||
          wire.sourceGeneration === this.sessionSourceGeneration) &&
        wire.clientMessageId === clientMessageId &&
        wire.sessionId === lane.args.sessionId;
      const receipt =
        exact &&
        wire.disposition === "acknowledged" &&
        isQueueReceipt(wire.receipt) &&
        wire.receipt.clientMessageId === clientMessageId &&
        wire.receipt.sessionId === lane.args.sessionId
          ? wire.receipt
          : null;
      const terminal = exact
        ? parseTerminalCommandReceipt(wire.terminal)
        : null;
      const validTerminal =
        terminal &&
        terminal.clientId === clientMessageId &&
        terminal.sessionId === lane.args.sessionId &&
        ["harness.prompt", "harness.steer"].includes(terminal.commandKind) &&
        wire.disposition ===
          (terminal.state === "failed" && terminal.error?.code === -32011
            ? "terminal_uncertain"
            : "acknowledged");
      const queueTerminal =
        exact && wire.queueTerminal
          ? normalizeQueueSnapshot(target, {
              sessionId: lane.args.sessionId,
              commands: [wire.queueTerminal],
            })?.commands?.[0]
          : null;
      const validQueueTerminal =
        queueTerminal &&
        queueTerminal.clientMessageId === clientMessageId &&
        queueTerminal.sessionId === lane.args.sessionId &&
        ["completed", "failed", "cancelled"].includes(queueTerminal.state) &&
        (queueTerminal.sequence ?? 0) > 0 &&
        (queueTerminal.revision ?? 0) > 0 &&
        wire.disposition ===
          (queueTerminal.state === "failed" &&
          queueTerminal.errorCode === -32011
            ? "terminal_uncertain"
            : "acknowledged");
      if (!receipt) {
        const key = originalLaneKey;
        const prior = [
          ...this.sessionStream.getSnapshot(key).queueCommands.values(),
        ].find((command) =>
          this.isCurrentQueueCorrelation(command, clientMessageId),
        );
        // A response that proves Nexus accepted/acknowledged the prompt clears
        // the local Dispatching row immediately without waiting for extra correlation.
        const acknowledgedByNexus =
          sourceEpoch === this.sessionSourceEpoch &&
          lane.isCurrent() &&
          (!this.sessionSourceGeneration ||
            !wire.sourceGeneration ||
            wire.sourceGeneration === this.sessionSourceGeneration) &&
          wire.clientMessageId === clientMessageId &&
          wire.sessionId === lane.args.sessionId &&
          wire.receipt === undefined &&
          (wire.disposition === "acknowledged" || wire.accepted === true);
        if (
          prior &&
          !["completed", "failed", "cancelled"].includes(prior.state)
        ) {
          this.sessionStream.apply({
            session: target,
            laneKey: key,
            runtimeSessionId: lane.args.sessionId,
            op: "queue_transition",
            ...(validTerminal && !validQueueTerminal
              ? {
                  terminalReceiptOnly: true,
                  ...(terminal.state === "completed" &&
                  terminal.commandKind === "harness.prompt" &&
                  (terminal.result as { delivered?: unknown } | undefined)
                    ?.delivered === true
                    ? { terminalReceiptProvesDelivered: true }
                    : {}),
                }
              : {}),
            command: {
              ...prior,
              ...(validTerminal
                ? {
                    commandId: terminal.commandId,
                    state: terminal.state,
                    revision: terminal.revision,
                    sequence: terminal.seq,
                    error: terminal.error?.message,
                    errorCode: terminal.error?.code,
                    correlationOwned: true,
                  }
                : acknowledgedByNexus && !validQueueTerminal
                  ? {
                      state: "completed" as const,
                      correlationOwned: true,
                    }
                  : {}),
              ...(validQueueTerminal
                ? { ...queueTerminal, text: prior.text, correlationOwned: true }
                : {}),
              deliveryEvidence:
                (validTerminal || validQueueTerminal) &&
                wire.disposition === "terminal_uncertain"
                  ? "terminal_uncertain"
                  : validTerminal || validQueueTerminal || acknowledgedByNexus
                    ? undefined
                    : "ack_pending_uncertain",
              ...(!(validTerminal || validQueueTerminal || acknowledgedByNexus) &&
              typeof wire.error === "string"
                ? { error: wire.error }
                : {}),
            },
            correlationCurrent: true,
          });
        }
        if (validTerminal && modelBinding)
          this.sessionModels.acceptReceipt(modelBinding, terminal);
        if (validQueueTerminal && modelBinding)
          this.sessionModels.retireTerminal(modelBinding, clientMessageId);
        if (
          (validTerminal && terminal?.state === "completed") ||
          (validQueueTerminal && queueTerminal?.state === "completed")
        ) {
          this.sessionStream.confirmInterruptedPromptReplacement(
            key,
            clientMessageId,
          );
        } else if (
          (validTerminal &&
            wire.disposition !== "terminal_uncertain" &&
            terminal?.state === "failed") ||
          (validQueueTerminal &&
            wire.disposition !== "terminal_uncertain" &&
            (queueTerminal?.state === "failed" ||
              queueTerminal?.state === "cancelled"))
        ) {
          this.sessionStream.clearInterruptedPromptReplacement(
            key,
            clientMessageId,
          );
        }
        return;
      }
      if (isQueueReceipt(receipt)) {
        const key = this.sessionLaneKey(target, options.sessionAuthority);
        const current = this.sessionStream
          .getSnapshot(key)
          .queueCommands.get(clientMessageId);
        this.sessionStream.confirmInterruptedPromptReplacement(
          key,
          receipt.clientMessageId ?? clientMessageId,
        );
        this.sessionStream.apply({
          session: target,
          laneKey: key,
          runtimeSessionId:
            receipt.sessionId ??
            this.sessionForAgent(target, options.sessionAuthority),
          op: "queue_transition",
          ...(receipt.state === "completed"
            ? { terminalReceiptOnly: true }
            : {}),
          command: {
            commandId: receipt.commandId,
            clientMessageId: receipt.clientMessageId ?? clientMessageId,
            sessionId:
              receipt.sessionId ??
              this.sessionForAgent(target, options.sessionAuthority),
            text: body,
            state: receipt.state,
            createdAt: current?.createdAt ?? Date.now(),
            revision: receipt.revision,
            sequence: receipt.seq,
            correlationOwned: true,
          },
          queueRevision: receipt.revision,
          queueSequence: receipt.seq,
          correlationCurrent: true,
        });
      }
    }
  }

  /** Allocate the identity shared by the optimistic row, gateway input
   * envelope, and canonical WebStream user echo. */
  createSessionMessageId(target: string): string {
    return makeClientMessageId(target);
  }

  private isCurrentQueueCorrelation(
    command: NexusQueueCommand,
    clientId: string,
  ): boolean {
    return (
      command.clientMessageId === clientId &&
      (command.correlationOwned === true ||
        (!command.sequence &&
          command.correlationOwned !== false &&
          !command.localProjectionId &&
          (command.state === "saving" || command.state === "failed")))
    );
  }

  sessionTextUsesPrompt(
    target: string,
    body: string,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    return (
      routeComposerText(this.commandCatalogFor(target, authority), body)
        .kind !== "command"
    );
  }

  sessionTransportFor(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): string | null {
    const member = this.memberForAgent(target, authority);
    if (!member) return null;
    const runtime = findExactRuntimeForMember(
      this.store.getSnapshot().runtimes,
      member,
    );
    return runtime?.transport ?? null;
  }

  prepareSessionPromptText(
    target: string,
    body: string,
    authority?: NexusSessionLaneAuthority,
  ): string {
    const guarded = guardAcpComposerText(body, {
      transport: this.sessionTransportFor(target, authority),
      catalog: this.commandCatalogFor(target, authority),
    });
    if (guarded.kind === "reject") {
      throw new Error(guarded.message);
    }
    return guarded.text;
  }

  // -- lookups -------------------------------------------------------------------
  memberForAgent(
    name: string,
    authority?: NexusSessionLaneAuthority,
  ): NexusMember | null {
    const snapshot = this.store.getSnapshot();
    const members = snapshot.members;
    if (authority !== undefined) {
      const exact = normalizeSessionLaneAuthority(authority);
      if (!exact) return null;
      if (
        exact.gatewayUrl &&
        snapshot.status?.gatewayUrl &&
        snapshot.status.gatewayUrl !== exact.gatewayUrl
      ) {
        return null;
      }
      const expectedNode = exact.node ?? null;
      const matches = members.filter(
        (member) =>
          member.agentId === exact.agentId &&
          member.sessionId === exact.sessionId &&
          remoteNodeOf(member) === expectedNode &&
          isRemoteMember(member) === (expectedNode !== null),
      );
      return matches.length === 1 ? matches[0]! : null;
    }
    const matches = members.filter((member) => member.name === name);
    return matches.length === 1 ? matches[0] : null;
  }

  /** Resolve an unambiguous live successor on the same (agentId, locality/node, gateway)
   * when an explicit authority's exact sessionId is absent or stopped/offline.
   * Exact session queue reads, mutations, and pinned briefs stay on strict `memberForAgent`. */
  liveSuccessorMemberForAgent(
    name: string,
    authority?: NexusSessionLaneAuthority,
  ): NexusMember | null {
    if (authority === undefined) {
      return this.memberForAgent(name);
    }
    const snapshot = this.store.getSnapshot();
    const members = snapshot.members;
    const runtimes = snapshot.runtimes;
    const exact = normalizeSessionLaneAuthority(authority);
    if (!exact) return null;
    if (
      exact.gatewayUrl &&
      snapshot.status?.gatewayUrl &&
      snapshot.status.gatewayUrl !== exact.gatewayUrl
    ) {
      return null;
    }
    const exactMatch = this.memberForAgent(name, exact);
    if (
      exactMatch &&
      isLivePresence(exactMatch.presence) &&
      !isExactMemberRuntimeStopped(exactMatch, runtimes)
    ) {
      return null;
    }
    const expectedNode = exact.node ?? null;
    const liveSuccessors = members.filter(
      (member) =>
        member.agentId === exact.agentId &&
        remoteNodeOf(member) === expectedNode &&
        isRemoteMember(member) === (expectedNode !== null) &&
        member.sessionId !== exact.sessionId &&
        isLivePresence(member.presence) &&
        !isExactMemberRuntimeStopped(member, runtimes),
    );
    if (liveSuccessors.length === 1) {
      return liveSuccessors[0]!;
    }
    // if multiple live members exist for the same agent (e.g. lingering
    // legacy row alongside the canonical active ACP runtime), prefer the unique
    // member backed by an `active === true` runtime.
    if (liveSuccessors.length > 1 && runtimes?.length) {
      const activeMemberSuccessors = liveSuccessors.filter((member) =>
        runtimes.some(
          (row) =>
            row.active === true &&
            row.stoppedAt == null &&
            row.agentId === member.agentId &&
            row.runtimeId === member.sessionId &&
            isLocalityCompatibleRuntime(member, row),
        ),
      );
      if (activeMemberSuccessors.length === 1) {
        return activeMemberSuccessors[0]!;
      }
      return null;
    }
    // if `snapshot.runtimes` already carries the unambiguous
    // canonical active live runtime on the same (agentId, locality) before
    // `snapshot.members` catches up, resolve it directly so open panes rebind
    // immediately instead of staying pinned to a dead legacy runtime.
    if (liveSuccessors.length === 0 && runtimes?.length) {
      const activeRuntimes = runtimes.filter((row) => {
        const rowNode = row.node?.trim().toLowerCase() || null;
        return (
          row.active === true &&
          row.stoppedAt == null &&
          row.agentId === exact.agentId &&
          Boolean(row.runtimeId) &&
          row.runtimeId !== exact.sessionId &&
          isLivePresence(row.presence) &&
          rowNode === expectedNode &&
          Boolean(row.remote) === (expectedNode !== null)
        );
      });
      if (activeRuntimes.length === 1) {
        const rt = activeRuntimes[0]!;
        const runtimeId = rt.runtimeId?.trim() ?? "";
        if (runtimeId) {
          return {
            name: exactMatch?.name?.trim() || name,
            agentId: rt.agentId,
            sessionId: runtimeId,
            agent: rt.harness ?? exactMatch?.agent ?? "agent",
            role: exactMatch?.role ?? null,
            currentWork: exactMatch?.currentWork ?? null,
            presence: rt.presence ?? "online",
            ...(rt.remote ? { remote: true } : {}),
            ...(rt.node ? { node: rt.node } : {}),
          };
        }
      }
    }
    return null;
  }

  sessionForAgent(
    name: string,
    authority?: NexusSessionLaneAuthority,
  ): string | null {
    return this.memberForAgent(name, authority)?.sessionId ?? null;
  }

  private sessionHistoryArgs(target: string, authority?: NexusSessionLaneAuthority): Record<string, unknown> {
    const exact = normalizeSessionLaneAuthority(authority);
    return {
      ...this.sessionBackendArgs(target, authority),
      // History may outlive the roster. An explicit retained identity is still
      // read authority; display names never replace a missing exact binding.
      ...(authority ? { agentId: authority.agentId, sessionId: authority.sessionId } : {}),
      ...(exact?.node ? { node: exact.node } : {}),
      // A captured lane reads from its captured Gateway, never the newest one.
      expectedGatewayUrl: this.laneGateway(authority),
    };
  }

  private readSessionHistory(
    target: string,
    authority: NexusSessionLaneAuthority | undefined,
    page: Record<string, unknown>,
  ): Promise<NexusTranscriptPageWire> {
    // no history settles while a newer source generation awaits its viewer proof.
    if (this.awaitingGenerationProof !== null) {
      return Promise.reject(new Error("Session authentication source changed during read"));
    }
    // Reject only the history read. Live observation and input/control retain
    // their own authority and must still hydrate when recording is unavailable.
    if (this.store.getSnapshot().status?.recordingMode !== "gateway") {
      return Promise.reject(new Error("Gateway recording unavailable: this backend does not advertise Gateway-owned recording"));
    }
    if (!this.laneSourceCurrent(authority)) {
      return Promise.reject(new Error("This conversation is linked on another Gateway"));
    }
    const args = this.sessionHistoryArgs(target, authority);
    if (!args.expectedGatewayUrl || !args.agentId || !args.sessionId) {
      return Promise.reject(new Error("Gateway recording unavailable: history requires exact Gateway, agentId and sessionId"));
    }
    return this.readGateway<NexusTranscriptPageWire>("session_transcript", { ...args, ...page }, String(args.expectedGatewayUrl));
  }

  /**
   * Gateway saved history first. When that read fails for a local lane, read
   * the same page from the session's PACT recording on the desktop
   * (session_transcript_recording: the recorder's read-only history path, run
   * by the desktop backend, so the phone reaches it over the mobile transport
   * like any other read). Rows, ids, cursors and created_at are the Gateway's
   * own, so a later Gateway page reconciles by row id. Only the failed read
   * triggers it; the next Gateway read (push, reveal, reconnect) clears it.
   */
  private async readSessionHistoryOrRecording(
    target: string,
    authority: NexusSessionLaneAuthority | undefined,
    page: Record<string, unknown>,
  ): Promise<NexusTranscriptPageWire> {
    const key = this.sessionLaneKey(target, authority);
    try {
      const result = await this.readSessionHistory(target, authority, page);
      if (this.sessionLaneKey(target, authority) === key) this.setSessionHistoryFromRecording(key, false);
      return result;
    } catch (error) {
      if (!this.canReadRecordingFallback(error, authority)) throw error;
      const args = this.sessionHistoryArgs(target, authority);
      const epoch = this.store.getSnapshot().sourceEpoch;
      let recorded: NexusTranscriptPageWire;
      try {
        recorded = await this.ctx.backend.invoke<NexusTranscriptPageWire>(
          "session_transcript_recording",
          { ...args, ...page },
          { read: true },
        );
      } catch (fallbackError) {
        if (isInterruptedHistoryRead(fallbackError) || isStaleSourceRead(fallbackError)) throw error;
        // The Gateway failure stays the failure (same error, same handling);
        // its message says honestly that the recording was tried too.
        const note = `. The saved recording could not be read either: ${errorText(fallbackError)}`;
        if (!(error instanceof Error)) throw new Error(errorText(error) + note);
        if (!error.message.includes(". The saved recording could not be read either: ")) {
          error.message += note;
        }
        throw error;
      }
      if (this.disposed) throw new Error("Session runtime was disposed during read");
      if (epoch !== this.store.getSnapshot().sourceEpoch) {
        throw new Error("Session authentication source changed during read");
      }
      // Only a recording page stands in for history; anything else is no fallback.
      if (recorded?.history_source !== "recording" || !Array.isArray(recorded.events)) throw error;
      if (this.sessionLaneKey(target, authority) === key) this.setSessionHistoryFromRecording(key, true);
      return recorded;
    }
  }

  /** Only a real Gateway history failure for a local, exactly bound lane. */
  private canReadRecordingFallback(error: unknown, authority?: NexusSessionLaneAuthority): boolean {
    if (this.disposed || this.awaitingGenerationProof !== null) return false;
    if (normalizeSessionLaneAuthority(authority)?.node) return false;
    const snap = this.store.getSnapshot();
    if (snap.gatewayOffline || snap.status?.recordingMode !== "gateway") return false;
    if (
      isInterruptedHistoryRead(error) ||
      isStaleSourceRead(error) ||
      isSupersededHistoryDelta(error) ||
      isMessageStreamAnchorInvalidation(error)
    ) {
      return false;
    }
    const message = errorText(error);
    return !RECORDING_FALLBACK_REFUSED_MARKERS.some((marker) => message.includes(marker));
  }

  private captureHistoryRead(target: string, authority?: NexusSessionLaneAuthority): () => boolean {
    const epoch = this.historySourceEpoch;
    const scope = JSON.stringify(this.sessionHistoryArgs(target, authority));
    return () => !this.disposed && !this.store.getSnapshot().gatewayOffline && !this.store.replacingPublishedAuthority && epoch === this.historySourceEpoch &&
      this.laneSourceCurrent(authority) &&
      scope === JSON.stringify(this.sessionHistoryArgs(target, authority));
  }

  private validateEvidenceOverlap(key: string, rows: readonly NexusStreamRow[]): void {
    const retained = this.sessionStream.getSnapshot(key).rows;
    for (const row of rows) {
      const old = retained.get(rowIdentity(row));
      if (row.evidence && old?.evidence &&
          JSON.stringify(row.evidence.entry) !== JSON.stringify(old.evidence.entry))
        throw new Error("Gateway evidence identity conflict; saved history was not replaced");
    }
  }

  /** Manual Retry for a lane whose observe stream stopped on a repeating
   * error: restarts that reader once. Event-driven only; never scheduled. */
  async retrySessionStream(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const args = this.sessionReadArgs(target, authority);
    if (!args) return;
    const laneKey = this.sessionLaneKey(target, authority);
    const gateway =
      args.gateway ?? args.expectedGatewayUrl ?? this.store.getSnapshot().status?.gatewayUrl;
    await this.ctx.backend.invoke("observe_retry", {
      ...args,
      ...(gateway ? { gateway } : {}),
      ...(this.sessionSourceGeneration
        ? { sourceGeneration: this.sessionSourceGeneration }
        : {}),
    });
    // Clear only once the retry was accepted, so a failed retry (e.g. the
    // phone offline) keeps the banner and its Retry. The reader also emits
    // the clear; this covers a reader that is gone.
    this.sessionStream.apply({ session: target, laneKey, op: "stream_error", active: false });
  }

  private sessionBackendArgs(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): {
    name: string;
    agentId?: string;
    sessionId?: string;
    node?: string;
    gateway?: string;
  } {
    const member = this.memberForAgent(target, authority);
    const sessionId = authority
      ? member?.sessionId
      : (this.sessionBindings.get(target) ?? member?.sessionId ?? null);
    const normalized = normalizeSessionLaneAuthority(authority);
    const captured = normalized?.gatewayUrl;
    // Never infer a remote node from the roster when an explicit authority was
    // supplied: omitted node on an exact authority means local-only.
    const node =
      authority !== undefined
        ? normalized?.node
        : (remoteNodeOf(member) ?? undefined);
    return {
      name: target,
      ...(member?.agentId ? { agentId: member.agentId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(node ? { node } : {}),
      // Lets the observe/queue routes scope by source; readSessionSource
      // refuses such a read while connected elsewhere.
      ...(captured ? { gateway: captured } : {}),
    };
  }

  /** Args for the read routes the backend source-checks (`models`,
   * `observe_tail`, `commands`): the existing args plus, for a lane with a
   * captured Gateway, that Gateway as `expectedGatewayUrl`. A lane without
   * one sends exactly the existing args (omission stays legal there).
   * An explicit authority reads only its own exact session: malformed, or no
   * longer in the roster, it is refused (null) and never becomes a name read.
   * Recorded history keeps its own exact selectors (sessionHistoryArgs). */
  private sessionReadArgs(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): (ReturnType<NexusUi["sessionBackendArgs"]> & { expectedGatewayUrl?: string }) | null {
    if (authority === undefined) return this.sessionBackendArgs(target);
    const exact = normalizeSessionLaneAuthority(authority);
    if (!exact || !this.memberForAgent(target, exact)) return null;
    return {
      ...this.sessionBackendArgs(target, exact),
      agentId: exact.agentId,
      sessionId: exact.sessionId,
      ...(exact.gatewayUrl ? { expectedGatewayUrl: exact.gatewayUrl } : {}),
    };
  }

  /** Capture dispatch selectors once; later roster/config changes cannot retarget them. */
  private captureSessionMutation(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ) {
    this.assertGatewayOnline();
    // The captured source of the lane is both what is validated and what is
    // sent; a lane linked on another Gateway cannot mutate at all. Check this
    // before member resolution so cross-Gateway sends report the Gateway mismatch
    // instead of a missing-member binding error.
    if (!this.laneSourceCurrent(authority)) {
      throw new Error("This conversation is linked on another Gateway; reconnect to that Gateway to use it");
    }
    const exactAuthority =
      authority === undefined ? null : normalizeSessionLaneAuthority(authority);
    const member = this.memberForAgent(target, authority);
    if (
      authority !== undefined &&
      (!exactAuthority || !member || member.sessionId !== exactAuthority.sessionId)
    ) {
      throw new Error(
        "Session mutation requires a unique captured gateway, agent and runtime session binding",
      );
    }
    const gateway = this.laneGateway(authority);
    const agentId = member?.agentId;
    const sessionId = member?.sessionId;
    if (!agentId?.trim() || !sessionId?.trim() || !gateway?.trim()) {
      throw new Error(
        "Session mutation requires a unique captured gateway, agent and runtime session binding",
      );
    }
    const bound = this.sessionBindings.get(target);
    if (authority === undefined && bound && bound !== sessionId) {
      throw new Error(
        "Session mutation no longer matches the captured runtime session binding",
      );
    }
    // Explicit authorities carry exact local (undefined) vs exact peer (node);
    // never infer or adopt a peer node at mutation time.
    const node =
      authority !== undefined
        ? normalizeSessionLaneAuthority(authority)?.node
        : (remoteNodeOf(member) ?? undefined);
    const exact = { agentId, sessionId, ...(node ? { node } : {}) };
    const epoch = this.store.getSnapshot().sourceEpoch;
    return {
      args: {
        name: target,
        agentId,
        sessionId,
        expectedGatewayUrl: gateway,
        ...(node ? { node } : {}),
      },
      isCurrent: () =>
        this.store.getSnapshot().sourceEpoch === epoch &&
        this.store.getSnapshot().status?.gatewayUrl === gateway &&
        this.memberForAgent(target, exact)?.sessionId === sessionId &&
        (authority !== undefined ||
          !this.sessionBindings.get(target) ||
          this.sessionBindings.get(target) === sessionId),
    };
  }

  private bindRuntimeSession(
    target: string,
    runtimeSessionId: string,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const exact = normalizeSessionLaneAuthority(authority);
    if (authority !== undefined && !exact) {
      throw new Error("session lane authority is incomplete");
    }
    if (exact) {
      if (
        runtimeSessionId !== exact.sessionId ||
        !this.memberForAgent(target, exact)
      ) {
        throw new Error(
          "session projection no longer matches the exact selected agent and runtime session",
        );
      }
      const key = this.sessionLaneKey(target, exact);
      const current = this.sessionStream.getSnapshot(key);
      this.reconcileSessionModelBinding(target, runtimeSessionId, exact);
      if (current.runtimeSessionId === runtimeSessionId) return false;
      if (current.runtimeSessionId) {
        this.sessionOutgoing.markRuntimeRestarted(key, {
          previousSessionId: current.runtimeSessionId,
        });
      }
      this.sessionPactGenerations.set(
        key,
        (this.sessionPactGenerations.get(key) ?? 0) + 1,
      );
      this.sessionBootstraps.delete(key);
      this.sessionPageLoads.delete(key);
      this.sessionDeltaLoads.delete(key);
      this.pactAuthoritativeLanes.delete(key);
      this.cachedOnlyLanes.delete(key);
      this.blockedSessionBeforeCursors.delete(key);
      this.sessionStream.bindRuntimeSession(key, runtimeSessionId);
      return true;
    }
    const previous = this.sessionBindings.get(target);
    if (previous === runtimeSessionId) {
      this.reconcileSessionModelBinding(target, runtimeSessionId);
      return false;
    }
    if (previous) {
      this.discardSessionModelBinding(target, previous);
    }
    // A name can be reused by a different runtime session. Its retained rows
    // and cursor belong to the old exact binding even if the name is identical.
    const oldSession = this.sessionStream.getSnapshot(target).runtimeSessionId;
    if (oldSession && oldSession !== runtimeSessionId) {
      this.sessionOutgoing.markRuntimeRestarted(target, {
        previousSessionId: oldSession,
      });
      this.sessionStream.discard(target);
    }
    this.keptSessionLoads.delete(target);
    this.pactAuthoritativeLanes.delete(target);
    this.cachedOnlyLanes.delete(target);
    this.observedTailRevisions.delete(target);
    this.observedLiveAnchors.delete(target);
    this.sessionBindings.set(target, runtimeSessionId);
    this.reconcileSessionModelBinding(target, runtimeSessionId);
    this.sessionPactGenerations.set(
      target,
      (this.sessionPactGenerations.get(target) ?? 0) + 1,
    );
    this.sessionBootstraps.delete(target);
    this.sessionPageLoads.delete(target);
    this.sessionDeltaLoads.delete(target);
    this.blockedSessionBeforeCursors.delete(target);
    this.sessionStream.bindRuntimeSession(target, runtimeSessionId);
    return true;
  }

  private reconcileSessionModelBinding(
    target: string,
    runtimeSessionId?: string | null,
    authority?: NexusSessionLaneAuthority,
  ): SessionModelBinding | null {
    const snapshot = this.store.getSnapshot();
    const gateway = snapshot.status?.gatewayUrl?.trim() ?? "";
    const connected = snapshot.status?.connected === true;
    const exact =
      authority === undefined ? null : normalizeSessionLaneAuthority(authority);
    if (authority !== undefined && !exact) return null;
    const member = exact
      ? this.memberForAgent(target, exact)
      : runtimeSessionId
        ? uniqueMember(
            snapshot.members.filter(
              (candidate) =>
                candidate.name === target &&
                candidate.sessionId === runtimeSessionId,
            ),
          )
        : this.memberForAgent(target);
    const agentId = member?.agentId?.trim() ?? "";
    const sessionId = (
      exact?.sessionId ??
      runtimeSessionId ??
      (authority === undefined ? this.sessionBindings.get(target) : null) ??
      member?.sessionId ??
      ""
    ).trim();
    const node = exact ? exact.node : (remoteNodeOf(member) ?? undefined);
    const next =
      connected && gateway && agentId && sessionId
        ? { gateway, agentId, sessionId, ...(node ? { node } : {}) }
        : null;
    if (!next) return null;
    const key = sessionModelBindingKey(next);
    const current = this.sessionModelBindings.get(key);
    if (current) return current;
    this.sessionModelBindings.set(key, next);
    this.sessionModels.replaceBinding(null, next);
    return next;
  }

  private pruneSessionModelBindings(): void {
    const snapshot = this.store.getSnapshot();
    const gateway = snapshot.status?.gatewayUrl?.trim() ?? "";
    const connected = snapshot.status?.connected === true;
    for (const binding of this.sessionModelBindings.values()) {
      const expectedNode = binding.node?.trim().toLowerCase() ?? null;
      const stillExact =
        connected &&
        binding.gateway === gateway &&
        snapshot.members.some(
          (member) =>
            member.agentId === binding.agentId &&
            member.sessionId === binding.sessionId &&
            remoteNodeOf(member) === expectedNode,
        );
      if (stillExact) continue;
      this.removeSessionModelBindingReference(binding);
    }
  }

  private isCurrentSessionModelCatalogRequest(
    target: string,
    binding: SessionModelBinding,
    requestGeneration: number,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const current = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return (
      this.sessionModelCatalogRequests.get(sessionModelBindingKey(binding)) ===
        requestGeneration &&
      current?.gateway === binding.gateway &&
      current.agentId === binding.agentId &&
      current.sessionId === binding.sessionId &&
      (current.node ?? null) === (binding.node ?? null)
    );
  }

  private acceptSessionModelReceipt(
    receipt: NexusTerminalCommandReceipt &
      Readonly<{ session: string; laneKey?: string }>,
  ): void {
    const gateway = this.store.getSnapshot().status?.gatewayUrl?.trim() ?? "";
    if (receipt.laneKey) {
      const binding = this.sessionModelBindings.get(receipt.laneKey);
      if (
        !binding ||
        binding.gateway !== gateway ||
        binding.sessionId !== receipt.sessionId
      ) {
        return;
      }
      this.sessionModels.acceptReceipt(binding, receipt);
      return;
    }
    const matches = [...this.sessionModelBindings.values()].filter(
      (binding) =>
        binding.gateway === gateway && binding.sessionId === receipt.sessionId,
    );
    if (matches.length !== 1) return;
    this.sessionModels.acceptReceipt(matches[0], receipt);
  }

  private discardSessionModelBinding(
    target: string,
    sessionId: string | null,
    authority?: NexusSessionLaneAuthority,
    gateway?: string,
    preservePending = false,
  ): void {
    const exact = normalizeSessionLaneAuthority(authority);
    const exactGateway = gateway?.trim() || null;
    const exactNode = exact?.node?.trim().toLowerCase() || null;
    const matches = exact
      ? [...this.sessionModelBindings.values()].filter(
          (binding) =>
            binding.agentId === exact.agentId &&
            binding.sessionId === exact.sessionId &&
            (binding.node?.trim().toLowerCase() || null) === exactNode &&
            (!exactGateway || binding.gateway === exactGateway),
        )
      : sessionId
        ? [...this.sessionModelBindings.values()].filter(
            (binding) => binding.sessionId === sessionId,
          )
        : (() => {
            const member = this.memberForAgent(target);
            if (!member?.agentId) return [];
            const memberNode = remoteNodeOf(member)?.trim().toLowerCase() || null;
            return [...this.sessionModelBindings.values()].filter(
              (binding) =>
                binding.agentId === member.agentId &&
                binding.sessionId === member.sessionId &&
                (binding.node?.trim().toLowerCase() || null) === memberNode,
            );
          })();
    if (matches.length !== 1) return;
    const binding = matches[0];
    const bindingNode = binding.node?.trim().toLowerCase() || null;
    const pending = this.sessionModels.getSnapshot(binding).nativeSwitch;
    const snapshot = this.store.getSnapshot();
    // Closing a pane cannot cancel an already dispatched native operation, nor
    // discard a warm model catalog while the session stays live on the roster.
    // Source/owner invalidation uses the unconditional discard path instead.
    if (
      preservePending &&
      snapshot.status?.connected &&
      snapshot.status.gatewayUrl === binding.gateway &&
      snapshot.members.some(
        (member) =>
          member.agentId === binding.agentId &&
          member.sessionId === binding.sessionId &&
          (remoteNodeOf(member)?.trim().toLowerCase() || null) === bindingNode,
      ) &&
      ((pending && !nativeSwitchSettled(pending.status)) ||
        this.warmModelCatalogFetches.has(sessionModelBindingKey(binding)))
    ) {
      return;
    }
    const key = sessionModelBindingKey(binding);
    // A remembered "no catalog" answer outlives the pane, so reopening the chat
    // does not ask again; a usable warm catalog is dropped with its binding.
    if (!this.warmModelCatalogFetches.get(key)?.unsupported) this.warmModelCatalogFetches.delete(key);
    this.removeSessionModelBindingReference(matches[0]);
  }

  private beginSessionModelCatalogRequest(
    binding: SessionModelBinding,
  ): number {
    const key = sessionModelBindingKey(binding);
    const generation = ++this.sessionModelCatalogRequestCounter;
    this.sessionModelCatalogRequests.delete(key);
    this.sessionModelCatalogRequests.set(key, generation);
    while (this.sessionModelCatalogRequests.size > 128) {
      const oldest = this.sessionModelCatalogRequests.keys().next().value;
      if (typeof oldest !== "string") break;
      this.sessionModelCatalogRequests.delete(oldest);
    }
    return generation;
  }

  private removeSessionModelBindingReference(
    binding: SessionModelBinding,
  ): void {
    const key = sessionModelBindingKey(binding);
    this.sessionModelBindings.delete(key);
    this.sessionModelCatalogRequests.delete(key);
    this.sessionModels.discard(binding);
  }

  kindForAgent(name: string): string {
    const member = this.memberForAgent(name);
    if (member) {
      return isHumanMember(member) ? "human" : (member.agent ?? "other");
    }
    const operator = this.localOperatorName();
    if (operator && name === operator) return "human";
    return "other";
  }

  projectForAgent(name: string): string | null {
    return this.memberForAgent(name)?.project ?? null;
  }
}

export function conversationTitle(
  mode: ConversationMode,
  target: string,
): string {
  if (mode === "thread") return `# ${target}`;
  if (mode === "dm") return `\u2709 ${target}`;
  return target;
}

function nexusBindingKind(mode: ConversationMode): string {
  if (mode === "thread") return "lens.plugins.nexus.thread";
  if (mode === "dm") return "lens.plugins.nexus.dm";
  return "lens.plugins.nexus.agent";
}

function sessionModelBindingKey(binding: SessionModelBinding): string {
  const node = binding.node?.trim().toLowerCase();
  return node
    ? JSON.stringify([binding.gateway, binding.agentId, binding.sessionId, node])
    : JSON.stringify([binding.gateway, binding.agentId, binding.sessionId]);
}

function lookupOwnerRemoteNode(
  store: Pick<NexusUi["store"], "getSnapshot" | "cacheAuthority"> | undefined,
  node: string | null | undefined,
): boolean {
  const cleanNode = remoteNodeOf({ node });
  if (!cleanNode || !store) return false;
  const snapshot = store.getSnapshot();
  const gatewayUrl = snapshot?.status?.connected
    ? (snapshot.status.gatewayUrl ?? null)
    : null;
  if (!gatewayUrl) return false;
  const scopeKey = peerLinksLookupScopeKey(
    snapshot.sourceEpoch,
    snapshot.status?.sourceGeneration,
    store.cacheAuthority,
  );
  if (hasPeerLinksCacheEntry(gatewayUrl, scopeKey)) {
    return isOwnerPeerLink(getCachedPeerLink(gatewayUrl, cleanNode, scopeKey));
  }
  return isOwnerPeerLink(getCachedPeerLink(gatewayUrl, cleanNode));
}

function resolveUiOwnerRemoteNode(
  ui: Partial<NexusUi>,
  node: string | null | undefined,
): boolean {
  const cleanNode = remoteNodeOf({ node });
  if (!cleanNode) return false;
  if (typeof ui.isOwnerRemoteNode === "function") {
    return ui.isOwnerRemoteNode(cleanNode);
  }
  return lookupOwnerRemoteNode(ui.store, cleanNode);
}

function resolveIntentionalAgentOpenTarget(
  ui: NexusUi,
  target: string,
  authority?: NexusSessionLaneAuthority,
): {
  target: string;
  exact: NexusSessionLaneAuthority | undefined;
  isRemote: boolean;
} {
  const exactMember = ui.memberForAgent(target, authority);
  const runtimes = ui.store.getSnapshot().runtimes;
  const successor =
    authority !== undefined &&
    (!exactMember ||
      !isLivePresence(exactMember.presence) ||
      isExactMemberRuntimeStopped(exactMember, runtimes)) &&
    typeof ui.liveSuccessorMemberForAgent === "function"
      ? ui.liveSuccessorMemberForAgent(target, authority)
      : null;
  const member = successor ?? exactMember;
  const effectiveAuthority =
    successor && authority
      ? {
          ...(authority.gatewayUrl ? { gatewayUrl: authority.gatewayUrl } : {}),
          agentId: successor.agentId ?? authority.agentId,
          sessionId: successor.sessionId,
          ...(remoteNodeOf(successor) ? { node: remoteNodeOf(successor)! } : {}),
        }
      : authority;
  const effectiveTarget = successor?.name ? successor.name : target;
  return {
    target: effectiveTarget,
    ...resolveAgentOpenSpec(member, effectiveAuthority),
  };
}

function resolveAgentOpenSpec(
  member: NexusMember | null,
  authority?: NexusSessionLaneAuthority,
): { exact: NexusSessionLaneAuthority | undefined; isRemote: boolean } {
  const memberNode = remoteNodeOf(member);
  const exact =
    normalizeSessionLaneAuthority(
      authority ??
        (member?.agentId && member.sessionId
          ? {
              agentId: member.agentId,
              sessionId: member.sessionId,
              ...(memberNode ? { node: memberNode } : {}),
            }
          : undefined),
    ) ?? undefined;
  return { exact, isRemote: Boolean(exact?.node || memberNode) };
}

function isExactMemberRuntimeStopped(
  member: NexusMember,
  runtimes: readonly NexusRuntime[] | null | undefined,
): boolean {
  if (!runtimes?.length) return false;
  const agentId = member.agentId?.trim();
  const sessionId = member.sessionId?.trim();
  if (!agentId || !sessionId) return false;
  const runtime = runtimes.find(
    (row) =>
      row.agentId === agentId &&
      row.runtimeId === sessionId &&
      isLocalityCompatibleRuntime(member, row),
  );
  if (!runtime) return false;
  return (
    runtime.active === false ||
    runtime.stoppedAt != null ||
    runtime.presence === "offline"
  );
}

function normalizeSessionLaneAuthority(
  value: NexusSessionLaneAuthority | undefined,
): NexusSessionLaneAuthority | null {
  const agentId = value?.agentId?.trim() ?? "";
  const sessionId = value?.sessionId?.trim() ?? "";
  // The captured Gateway is kept verbatim: it is compared exactly with the
  // connected status and sent as given.
  const gatewayUrl =
    typeof value?.gatewayUrl === "string" && value.gatewayUrl.trim() ? value.gatewayUrl : undefined;
  const node =
    typeof value?.node === "string" && value.node.trim()
      ? value.node.trim().toLowerCase()
      : undefined;
  return agentId && sessionId
    ? {
        agentId,
        sessionId,
        ...(gatewayUrl ? { gatewayUrl } : {}),
        ...(node ? { node } : {}),
      }
    : null;
}

function sameActiveLane(
  current: NexusActiveLane | null,
  mode: ConversationMode,
  target: string,
  authority: NexusSessionLaneAuthority | null,
): boolean {
  return (
    current?.mode === mode &&
    current.target === target &&
    (current.agentId ?? null) === (authority?.agentId ?? null) &&
    (current.sessionId ?? null) === (authority?.sessionId ?? null) &&
    (current.node ?? null) === (authority?.node ?? null)
  );
}

function uniqueMember(members: readonly NexusMember[]): NexusMember | null {
  return members.length === 1 ? members[0] : null;
}

function nexusBindingLabel(mode: ConversationMode, target: string): string {
  if (mode === "thread") return `#${target}`;
  if (mode === "dm") return `@${target}`;
  return target;
}

type HistoryEntry = {
  messageId?: string | null;
  /** Provenance kind of the sender (e.g. "notification"), when the Gateway sends it. */
  fromKind?: string | null;
  /** Peer DM queue state from the origin bus row, when the Gateway exposes it. */
  deliveryStatus?: string | null;
  waitingReason?: string | null;
  deliveryError?: string | null;
  from: string;
  when: number;
  summary?: string | null;
  body: string;
  replies?: unknown;
  replyCount?: unknown;
  reply_count?: unknown;
  replyAuthors?: unknown;
  reply_authors?: unknown;
  repliers?: unknown;
  lastReplyAt?: unknown;
  last_reply_at?: unknown;
  lastAt?: unknown;
};

/** A queued peer DM's status line, from the Gateway's delivery fields:
 * waiting_for_peer shows its waiting reason, not_delivered its error, and
 * delivered (or no field) shows the normal row. */
export function peerDmDeliveryOf(
  entry: Pick<HistoryEntry, "deliveryStatus" | "waitingReason" | "deliveryError">,
): { outgoingStatus: "waiting" | "not_delivered"; outgoingReason?: string } | null {
  if (entry.deliveryStatus === "waiting_for_peer") {
    const reason = typeof entry.waitingReason === "string" ? entry.waitingReason.trim() : "";
    return { outgoingStatus: "waiting", outgoingReason: reason || "Waiting for the remote machine" };
  }
  if (entry.deliveryStatus === "not_delivered") {
    const error = typeof entry.deliveryError === "string" ? entry.deliveryError.trim() : "";
    return { outgoingStatus: "not_delivered", ...(error ? { outgoingReason: error } : {}) };
  }
  return null;
}

function historyEntryKey(entry: HistoryEntry): string {
  if (entry.messageId) return `message:${entry.messageId}`;
  const identity = JSON.stringify([
    entry.from,
    entry.when,
    entry.summary ?? null,
    entry.body,
  ]);
  return [
    "history",
    identity.length.toString(36),
    hashString(identity, 2166136261),
    hashString(identity, 0x9e3779b9),
  ].join(":");
}

function hashString(value: string, seed: number): string {
  let hash = seed;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

// A queued prompt can be recorded between two deltas of one display item.
// Only bridge that boundary when the producer and the recording both agree.
function splitReplyAroundPrompt(
  events: readonly NexusStreamRow[],
  index: number,
  breaks: ReadonlySet<string>,
): string | null {
  const before = events[index - 1];
  const prompt = events[index]!;
  const after = events[index + 1];
  if (!before || !after || breaks.has(rowIdentity(prompt)) || breaks.has(rowIdentity(after))) return null;
  const center = pactOrderFromStreamRow(prompt);
  const left = pactOrderFromStreamRow(before);
  const right = pactOrderFromStreamRow(after);
  if (!center || !left || !right ||
      left.fileIdentity !== center.fileIdentity || right.fileIdentity !== center.fileIdentity ||
      left.revision !== center.revision || right.revision !== center.revision ||
      left.ordinal + 1 !== center.ordinal || center.ordinal + 1 !== right.ordinal) return null;
  const a = savedHookDocument(before);
  const b = savedHookDocument(after);
  if (a?.kind !== "text" || b?.kind !== "text") return null;
  const id = savedHookItemId(a.data);
  const stamp = a.data.createdAt;
  if (!id || id !== savedHookItemId(b.data) ||
      typeof stamp !== "number" || !Number.isFinite(stamp) || stamp <= 0 || stamp !== b.data.createdAt ||
      savedProducerOccurrenceId(before, a.data).occurrenceId !== savedProducerOccurrenceId(after, b.data).occurrenceId)
    return null;
  const turn = nonEmptyIdentity(a.data.turnId ?? a.data.turn_id ?? before.turnId);
  const nextTurn = nonEmptyIdentity(b.data.turnId ?? b.data.turn_id ?? after.turnId);
  return turn === nextTurn ? id : null;
}

function savedHookItemId(data: Record<string, unknown>): string | null {
  if (typeof data.itemId === "string" && data.itemId.trim()) {
    return data.itemId.trim();
  }
  if (typeof data.item_id === "string" && data.item_id.trim()) {
    return data.item_id.trim();
  }
  return null;
}

function isTransparentHookDocument(
  kind: string,
  data: Record<string, unknown>,
): boolean {
  return (
    kind === "compaction" ||
    (kind === "thinking" && data.status === "compaction") ||
    kind === "commands" ||
    kind === "plan"
  );
}

function observeEventKey(event: NexusStreamRow): string {
  if (event.occurrenceId) return event.occurrenceId;
  const streamEventId = event.streamEventId;
  const rowId = event.id ?? event.messageId;
  if (
    streamEventId !== null &&
    streamEventId !== undefined &&
    String(streamEventId)
  ) {
    return rowId !== null && rowId !== undefined && String(rowId)
      ? `${String(streamEventId)}:${String(rowId)}`
      : `stream:${String(streamEventId)}`;
  }
  if (rowId !== null && rowId !== undefined && String(rowId)) {
    return String(rowId);
  }
  return rowIdentity(event);
}

function coercePositiveEpochMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value < 100_000_000_000 ? Math.trunc(value * 1000) : Math.trunc(value);
}

function createdAtMsToMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return 0;
  }
  return value;
}

const ASCII_DIGITS_RE = /^[0-9]+$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const NS_PER_MS_BIGINT = 1_000_000n;

function createdAtNsToMs(value: unknown): number {
  if (typeof value === "string") {
    if (!ASCII_DIGITS_RE.test(value)) return 0;
    const ns = BigInt(value);
    if (ns <= 0n) return 0;
    const ms = ns / NS_PER_MS_BIGINT;
    const clamped = ms > 0n ? ms : 1n;
    return clamped <= MAX_SAFE_BIGINT ? Number(clamped) : 0;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.max(1, Math.floor(value / 1_000_000));
}

function extractLegacyDataTsMs(data: Record<string, unknown> | undefined): number {
  if (!data) return 0;
  const nativePos = data.nativePosition;
  if (nativePos && typeof nativePos === "object" && !Array.isArray(nativePos)) {
    const posMs = coercePositiveEpochMs((nativePos as Record<string, unknown>).tsMs);
    if (posMs > 0) return posMs;
  }
  for (const key of ["ts", "timestampMs", "timestamp_ms", "when"] as const) {
    const ms = coercePositiveEpochMs(data[key]);
    if (ms > 0) return ms;
  }
  return 0;
}

function pactRowWhenMs(
  event: NexusStreamRow,
  data?: Record<string, unknown>,
  legacyDeliveryTs?: ReadonlyMap<string, number>,
): number {
  if (typeof event.when === "number" && Number.isFinite(event.when) && event.when > 0) {
    return event.when;
  }
  const entry = event.evidence?.entry as
    | {
        created_at_ms?: unknown;
        created_at_ns?: unknown;
        record?: { created_at_ms?: unknown; created_at_ns?: unknown };
      }
    | undefined;
  const entryMs = createdAtMsToMs(entry?.created_at_ms);
  if (entryMs > 0) return entryMs;
  const recordMs = createdAtMsToMs(entry?.record?.created_at_ms);
  if (recordMs > 0) return recordMs;
  const entryNsMs = createdAtNsToMs(entry?.created_at_ns);
  if (entryNsMs > 0) return entryNsMs;
  const recordNsMs = createdAtNsToMs(entry?.record?.created_at_ns);
  if (recordNsMs > 0) return recordNsMs;
  const dataMs = extractLegacyDataTsMs(data);
  if (dataMs > 0) return dataMs;
  if (data && legacyDeliveryTs && typeof data.clientMessageId === "string") {
    const cid = data.clientMessageId.trim();
    const correlated = cid ? legacyDeliveryTs.get(cid) : undefined;
    if (correlated && correlated > 0) return correlated;
  }
  return 0;
}

function transcriptPageMeta(
  page: NexusTranscriptPageWire,
): NexusTranscriptPageMeta {
  const before = page.cursors?.before;
  const after = page.cursors?.after;
  const beforeCursor =
    before && typeof before.row_id === "string"
      ? { rowId: before.row_id, seq: before.seq ?? null }
      : null;
  const hasBefore = Boolean(page.has_before);
  const events = page.events ?? [];
  const firstSaved = events.find((row) => Boolean(row.evidence));
  // Only non-append Gateway pages guarantee that cursors.before precedes
  // events[0]; append deltas may be sliced after header.revision, and callers
  // may later rewrite beforeCursor/hasBefore with the mounted viewport edge.
  const pageCut =
    page.mode !== "append" &&
    firstSaved &&
    hasBefore &&
    beforeCursor &&
    beforeCursor.rowId
      ? {
          firstRowId: rowIdentity(firstSaved),
          beforeCursor,
          hasBefore: true,
        }
      : null;
  const pageCuts = Array.isArray(page.page_cuts)
    ? page.page_cuts
        .filter(
          (entry): entry is { first_row_id: string; before: { row_id: string; seq?: number | null } } =>
            Boolean(
              entry &&
                typeof entry.first_row_id === "string" &&
                entry.first_row_id &&
                entry.before &&
                typeof entry.before.row_id === "string" &&
                entry.before.row_id,
            ),
        )
        .map((entry) => ({
          firstRowId: entry.first_row_id,
          beforeCursor: {
            rowId: entry.before.row_id,
            seq: entry.before.seq ?? null,
          },
          hasBefore: true,
        }))
    : undefined;
  return {
    canonicalRowIds: events.map(rowIdentity),
    canonicalContent: events,
    pageCut,
    ...(pageCuts && pageCuts.length > 0 ? { pageCuts } : {}),
    ...(page.before_synthetic === true ? { beforeCursorSynthetic: true } : {}),
    hasBefore,
    hasAfter: Boolean(page.has_after),
    beforeCursor,
    afterCursor:
      after && typeof after.row_id === "string"
        ? { rowId: after.row_id, seq: after.seq ?? null }
        : null,
    headRootId: page.head?.root_id ?? null,
    headRevision: page.head?.revision ?? null,
  };
}

function sessionCursorKey(cursor: NexusStreamCursor): string {
  return `${cursor.rowId}\u0000${cursor.seq ?? ""}`;
}

function isSyntheticGatewayCursor(cursor: NexusStreamCursor): boolean {
  const id = cursor.rowId.trim();
  return id.startsWith("nexus-hook:") || id.startsWith("nexus-occurrence:");
}

function isMessageStreamAnchorInvalidation(error: unknown): boolean {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  if (message.includes("invalid_cursor") || message.includes("invalid cursor")) {
    return true;
  }
  return (
    message.includes("message stream anchor") &&
    (message.includes("stale") || message.includes("not found"))
  );
}


function sessionPageMovesBefore(
  anchor: NexusStreamCursor,
  rows: readonly NexusStreamRow[],
  page: NexusTranscriptPageMeta,
): boolean {
  if (rows.length === 0) return !page.hasBefore;
  const next = page.beforeCursor;
  if (!next || sessionCursorKey(next) === sessionCursorKey(anchor))
    return false;
  if (
    anchor.seq !== null &&
    anchor.seq !== undefined &&
    next.seq !== null &&
    next.seq !== undefined &&
    next.seq >= anchor.seq
  ) {
    return false;
  }
  return true;
}

/** How long a live stream may stay behind its saved history before the lane follows the history. */
const HISTORY_FOLLOW_AFTER_MS = 10_000;

function normalizeSettledBody(text: string): string {
  return text.replace(/\r\n?/g, "\n").trimEnd();
}

// Replay after compaction can issue fresh occurrence keys for a single
// submission. Only collapse matching operator text with positive identity
// on this exact session lane; keep interruption and unread-gap evidence.
function collapsePromptReplays(rows: HistoryRow[]): HistoryRow[] {
  const seen = new Map<string, number>();
  const result: HistoryRow[] = [];
  let gap = false;
  for (const row of rows) {
    if (row.mine && !row.channel && !row.tool && !row.evidence) {
      const id = stableProducerId(row.clientMessageId) ?? stableProducerId(row.messageId);
      if (id) {
        const previous = seen.get(id);
        if (previous !== undefined && result[previous]!.body === row.body) {
          const first = result[previous]!;
          if (row.deliveryStatus && !first.deliveryStatus) {
            result[previous] = { ...first, deliveryStatus: row.deliveryStatus,
              deliveryReason: row.deliveryReason, interrupted: row.interrupted };
          }
          gap ||= !!row.gapBefore;
          continue;
        }
        seen.set(id, result.length);
      }
    }
    result.push(gap ? { ...row, gapBefore: true } : row);
    gap = false;
  }
  return result.length === rows.length ? rows : result;
}

// Replayed tail rows may carry the scoped occurrence key in messageId alone.
// Indexing and collision checks must agree on which occurrence was observed.
function liveOccurrenceId(row: NexusStreamRow): string | null {
  const explicit = nonEmptyIdentity(row.occurrenceId);
  if (explicit) return explicit;
  const id = nonEmptyIdentity(row.messageId);
  const prefix = "nexus-occurrence:v1:";
  return id?.startsWith(prefix) && id.length > prefix.length ? id : null;
}

function liveProducerId(row: NexusStreamRow): string | null {
  return stableProducerId(row.messageId);
}

function stableProducerId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  if (
    !id ||
    id.startsWith("nexus-occurrence:v1:") ||
    id.startsWith("legacy:") ||
    id.startsWith("legacy-block:")
  ) {
    return null;
  }
  return id;
}

function reconcilePactAndLiveRows(
  durableRows: readonly NexusStreamRow[],
  liveRows: readonly NexusStreamRow[],
): NexusStreamRow[] {
  const rows = new Map<string, NexusStreamRow>();
  for (const row of durableRows) {
    const id = rowIdentity(row);
    const existing = rows.get(id);
    if (
      existing &&
      existing.occurrenceId &&
      existing.occurrenceId === row.occurrenceId &&
      existing.tool &&
      row.tool
    ) {
      rows.set(id, mergeToolOccurrenceRows(existing, row));
    } else {
      rows.set(id, row);
    }
  }
  for (const row of liveRows) {
    const id = rowIdentity(row);
    const existing = rows.get(id);
    if (
      existing &&
      row.occurrenceId &&
      existing.occurrenceId === row.occurrenceId &&
      existing.tool &&
      row.tool &&
      (hasContinuationProvenance(row) ||
        (hasContinuationProvenance(existing) &&
          !isSourceNewer(row.sourceSeq, existing.sourceSeq)))
    ) {
      if (hasContinuationProvenance(row)) {
        rows.set(id, mergeToolOccurrenceRows(existing, row));
      } else if (isSourceNewer(existing.sourceSeq, row.sourceSeq)) {
        rows.set(id, mergeToolOccurrenceRows(row, existing));
      } else if (
        isContinuationToolRow(existing) &&
        ((existing.toolArgsMode !== "replace" &&
          !hasNonEmptyToolArgs(existing.tool.args) &&
          hasNonEmptyToolArgs(row.tool.args)) ||
          row.tool.result.length > existing.tool.result.length)
      ) {
        rows.set(id, row);
      } else if (
        !hasNonEmptyToolArgs(existing.tool.args) &&
        hasNonEmptyToolArgs(row.tool.args)
      ) {
        rows.set(id, mergeToolOccurrenceRows(row, existing));
      }
      continue;
    }
    // A settled occurrence replaces its stale live partial. Only a newer
    // source frame can override it; unmarked legacy rows keep their behavior.
    if (
      row.occurrenceId &&
      existing?.occurrenceId === row.occurrenceId &&
      !isSourceNewer(row.sourceSeq, existing.sourceSeq)
    ) {
      if (
        existing.tool &&
        row.tool &&
        !hasNonEmptyToolArgs(existing.tool.args) &&
        hasNonEmptyToolArgs(row.tool.args)
      ) {
        rows.set(id, mergeToolOccurrenceRows(row, existing));
      }
      continue;
    }
    // an unrecorded live tail row must never downgrade an already-recorded
    // PACT row sharing the same identity; once PACT catches up, PACT wins in place.
    if (existing?.evidence && !row.evidence && !existing.tool) {
      continue;
    }
    // Map replacement keeps the durable row's chronological slot.
    rows.set(id, row);
  }
  return [...rows.values()];
}

function makeClientMessageId(target: string): string {
  return `lens:nexus:${target}:${Date.now().toString(36)}:${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

/** Delivery evidence shown as Unconfirmed (recorded on a dismissal for diagnostics). */
const UNCONFIRMED_DELIVERY: ReadonlySet<string> = new Set([
  "reconciling",
  "ack_pending_uncertain",
  "terminal_uncertain",
]);

function parseQueueDismissals(value: unknown): NexusQueueDismissal[] | null {
  if (!Array.isArray(value) || value.length > 256) return null;
  const selectors: NexusQueueDismissal[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const wire = item as Record<string, unknown>;
    if (
      typeof wire.commandId !== "string" ||
      !wire.commandId.trim() ||
      (wire.clientMessageId != null &&
        (typeof wire.clientMessageId !== "string" ||
          !wire.clientMessageId.trim())) ||
      (wire.evidence != null &&
        wire.evidence !== "unconfirmed" &&
        wire.evidence !== "other")
    )
      return null;
    selectors.push({
      commandId: wire.commandId,
      ...(typeof wire.clientMessageId === "string"
        ? { clientMessageId: wire.clientMessageId }
        : {}),
      ...(wire.evidence === "unconfirmed" || wire.evidence === "other"
        ? { evidence: wire.evidence }
        : {}),
    });
  }
  return selectors;
}

function normalizeQueueSnapshot(
  target: string,
  value: unknown,
): NexusSessionStreamMutation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const wire = value as Record<string, unknown>;
  const rawCommands = Array.isArray(wire.commands) ? wire.commands : [];
  if (
    [wire.seq, wire.revision].some(
      (value) =>
        value !== undefined &&
        (typeof value !== "number" ||
          !Number.isSafeInteger(value) ||
          value < 0),
    )
  )
    return null;
  if (rawCommands.length > 128) return null;
  const commands: NexusQueueCommand[] = [];
  for (const raw of rawCommands.slice(0, 128)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const command = raw as Record<string, unknown>;
    if (typeof command.commandId !== "string" || !command.commandId.trim())
      return null;
    if (!isQueueState(command.state)) return null;
    if (
      command.correlationOwned !== undefined &&
      typeof command.correlationOwned !== "boolean"
    )
      return null;
    if (
      command.errorCode !== undefined &&
      (typeof command.errorCode !== "number" ||
        !Number.isInteger(command.errorCode) ||
        command.errorCode < -2147483648 ||
        command.errorCode > 2147483647)
    )
      return null;
    if (
      [command.seq, command.sequence, command.revision].some(
        (value) =>
          value !== undefined &&
          (typeof value !== "number" ||
            !Number.isSafeInteger(value) ||
            value < 0),
      )
    )
      return null;
    commands.push({
      commandId: command.commandId,
      ...(typeof command.clientMessageId === "string"
        ? { clientMessageId: command.clientMessageId }
        : {}),
      ...(typeof command.sessionId === "string"
        ? { sessionId: command.sessionId }
        : {}),
      text: typeof command.text === "string" ? command.text : "",
      state: command.state,
      ...(command.state === "completed" && command.nativeQueued === true
        ? { nativeQueued: true }
        : {}),
      ...(typeof command.mode === "string" ? { mode: command.mode } : {}),
      createdAt: finiteNumber(command.createdAt),
      revision: finiteNumber(command.revision),
      sequence: finiteNumber(command.seq ?? command.sequence),
      ...(typeof command.error === "string" ? { error: command.error } : {}),
      ...(typeof command.errorCode === "number" &&
      Number.isInteger(command.errorCode) &&
      command.errorCode >= -2147483648 &&
      command.errorCode <= 2147483647
        ? { errorCode: command.errorCode }
        : {}),
      ...(typeof command.errorReason === "string" &&
      command.errorReason.length > 0 &&
      command.errorReason.length <= 64
        ? { errorReason: command.errorReason }
        : {}),
      ...(typeof command.correlationOwned === "boolean"
        ? { correlationOwned: command.correlationOwned }
        : {}),
    });
  }
  const capability = isRedirectMode(wire.steerCapability)
    ? wire.steerCapability
    : "none";
  return {
    session: target,
    ...(typeof wire.sourceGeneration === "string"
      ? { sourceGeneration: wire.sourceGeneration }
      : {}),
    runtimeSessionId:
      typeof wire.sessionId === "string" ? wire.sessionId : null,
    op: "queue_snapshot",
    commands,
    queueRevision: finiteNumber(wire.revision),
    queueSequence: finiteNumber(wire.seq),
    redirectMode: capability,
    observation: normalizeTurnObservation(
      wire.observation,
      typeof wire.sessionId === "string" ? wire.sessionId : null,
    ),
    nativeQueue: normalizeNativeQueueState(
      wire.nativeQueue,
      typeof wire.sessionId === "string" ? wire.sessionId : null,
    ),
    // Activity is applied separately through the observation read fence.
    // Queue payloads never override it, including their own turnActive bit.
  };
}

function queueSnapshotSessionId(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const sessionId = (value as Record<string, unknown>).sessionId;
  return typeof sessionId === "string" && sessionId ? sessionId : null;
}

function isQueueSnapshotSessionNotRetained(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.sessionNotRetained === true ||
    record.retiredReason === "session_not_retained"
  );
}

function isSettledQueueMutationConflict(error: unknown): boolean {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  return (
    message.includes("no longer queued") ||
    message.includes("revision changed") ||
    message.includes("already settled")
  );
}

function isActiveTurnRequiredError(error: unknown): boolean {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  return (
    message.includes("active_turn_required") ||
    (message.includes("no active turn") && message.includes("steer"))
  );
}

function sessionObserverKey(target: string, sessionId: string | null): string {
  return `${target}\u0000${sessionId ?? ""}`;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function isQueueState(value: unknown): value is NexusQueueState {
  return (
    value === "queued" ||
    value === "claimed" ||
    value === "started" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled"
  );
}

function isQueueReceipt(value: unknown): value is NexusQueueReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  return (
    typeof receipt.commandId === "string" &&
    receipt.commandId.trim().length > 0 &&
    isQueueState(receipt.state) &&
    receipt.state !== "saving" &&
    typeof receipt.revision === "number" &&
    Number.isSafeInteger(receipt.revision) &&
    receipt.revision >= 0 &&
    typeof receipt.seq === "number" &&
    Number.isSafeInteger(receipt.seq) &&
    receipt.seq >= 0
  );
}

function isRedirectMode(value: unknown): value is NexusRedirectMode {
  return (
    value === "native_steer" ||
    value === "interrupt_and_send" ||
    value === "none"
  );
}

function makeClientCommandId(target: string): string {
  return `lens:nexuscmd:${target}:${Date.now().toString(36)}:${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

let dmIdempotencySeq = 0;

export function makeDmIdempotencyKey(): string {
  dmIdempotencySeq = (dmIdempotencySeq + 1) % 1_000_000;
  return `dm:${Date.now().toString(36)}:${dmIdempotencySeq.toString(36)}:${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

function normalizeReplies(entry: HistoryEntry): NexusReplyInfo | null {
  const replyObject =
    entry.replies && typeof entry.replies === "object"
      ? (entry.replies as Record<string, unknown>)
      : null;
  const count = numberValue(
    replyObject?.count ?? entry.replyCount ?? entry.reply_count,
  );
  if (!count || count <= 0) return null;
  const repliers = stringArray(
    replyObject?.repliers ??
      replyObject?.authors ??
      entry.replyAuthors ??
      entry.reply_authors ??
      entry.repliers,
  );
  const lastAt = numberValue(
    replyObject?.lastAt ??
      replyObject?.lastReplyAt ??
      replyObject?.last_reply_at ??
      entry.lastReplyAt ??
      entry.last_reply_at ??
      entry.lastAt,
  );
  return {
    count,
    repliers,
    lastAt: lastAt ?? null,
  };
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
}

/**
 * Deduplicates `channel: "compaction"` rows when saved PACT history and
 * the live observer stream (or legacy unkeyed + canonical keyed records) emit
 * copies of the same compaction episode. Preserves chronological position,
 * upgrades `"started"` to `"ended"` when either side completed, and keeps
 * unread-history `gapBefore` dividers intact.
 */
function dedupeCompactionHistoryRows(rows: HistoryRow[]): HistoryRow[] {
  let compactionCount = 0;
  for (const row of rows) {
    if (row.channel === "compaction" && row.compaction) {
      compactionCount += 1;
      if (compactionCount >= 2) break;
    }
  }
  if (compactionCount < 2) return rows;

  const isKeyedEpisode = (row: HistoryRow): boolean =>
    Boolean(row.compaction?.operationId && row.compaction.operationId !== row.key);
  const canonicalKey = (row: HistoryRow): string | null =>
    isKeyedEpisode(row)
      ? JSON.stringify([row.compaction!.source ?? "", row.compaction!.operationId])
      : null;
  const compatible = (a: NexusCompactionEpisode, b: NexusCompactionEpisode): boolean =>
    (!a.source || !b.source || a.source === b.source) &&
    (!a.trigger || !b.trigger || a.trigger === b.trigger) &&
    (!a.clientMessageId || !b.clientMessageId || a.clientMessageId === b.clientMessageId);
  const mergeEpisode = (
    first: HistoryRow,
    second: HistoryRow,
  ): HistoryRow => {
    const a = first.compaction!;
    const b = second.compaction!;
    const ended = a.phase === "ended" || b.phase === "ended";
    const primary = isKeyedEpisode(second) && !isKeyedEpisode(first) ? b : a;
    const secondary = primary === a ? b : a;
    const merged: NexusCompactionEpisode = {
      ...secondary,
      ...primary,
      operationId: primary.operationId,
      phase: ended ? "ended" : "started",
      source: primary.source ?? secondary.source ?? null,
      trigger: primary.trigger ?? secondary.trigger ?? null,
      vendorVersion: primary.vendorVersion ?? secondary.vendorVersion ?? null,
      clientMessageId: primary.clientMessageId ?? secondary.clientMessageId ?? null,
      startedAt: a.startedAt ?? b.startedAt ?? null,
      ...(ended
        ? {
            endedAt: b.endedAt ?? a.endedAt ?? null,
            durationMs: b.durationMs ?? a.durationMs ?? null,
          }
        : {}),
    };
    return {
      ...first,
      compaction: merged,
    };
  };

  const out: HistoryRow[] = [];
  const keyedIndex = new Map<string, number>();
  // Tracks adjacent compaction row indices since the last non-compaction message/break.
  let recentCompactionIndices: number[] = [];
  // Carries an unread-history divider forward when a late duplicate compaction row
  // is dropped, so the divider stays at the exact boundary instead of jumping back.
  let carryGap: boolean = false;

  for (const row of rows) {
    if (row.channel !== "compaction" || !row.compaction) {
      recentCompactionIndices = [];
      const emitted =
        carryGap && !row.gapBefore && out.length > 0
          ? { ...row, gapBefore: true }
          : row;
      carryGap = false;
      out.push(emitted);
      continue;
    }
    const hasGap: boolean = Boolean(row.gapBefore || carryGap);
    if (hasGap) {
      // Unkeyed compaction correlation never crosses an unread-history gap.
      recentCompactionIndices = [];
    }
    const key = canonicalKey(row);
    if (key !== null && keyedIndex.has(key)) {
      const idx = keyedIndex.get(key)!;
      out[idx] = mergeEpisode(out[idx]!, row);
      carryGap = hasGap;
      continue;
    }
    let mergedIntoRecent = false;
    for (const idx of recentCompactionIndices) {
      const prev = out[idx]!;
      if (!prev.compaction) continue;
      const prevKey = canonicalKey(prev);
      // Require exact canonical identity when both sides are keyed; only allow
      // compatibility collapse when at least one side is unkeyed in the same
      // contiguous (gap-free) window.
      const canCollapseUnkeyed =
        (key === null || prevKey === null) && compatible(prev.compaction, row.compaction);
      if (canCollapseUnkeyed) {
        out[idx] = mergeEpisode(prev, row);
        const mergedKey = canonicalKey(out[idx]!);
        if (mergedKey !== null) keyedIndex.set(mergedKey, idx);
        mergedIntoRecent = true;
        break;
      }
    }
    if (mergedIntoRecent) {
      carryGap = hasGap;
      continue;
    }

    const emitted =
      hasGap && !row.gapBefore && out.length > 0
        ? { ...row, gapBefore: true }
        : row;
    carryGap = false;
    const nextIdx = out.length;
    out.push(emitted);
    if (key !== null) keyedIndex.set(key, nextIdx);
    recentCompactionIndices.push(nextIdx);
  }
  return out;
}

const BARE_COMPACT_RE = /^\/compact$/i;

function isBareCompactBubble(row: HistoryRow): boolean {
  return (
    Boolean(row.mine) &&
    !row.tool &&
    !row.evidence &&
    !row.channel &&
    BARE_COMPACT_RE.test(row.body.trim())
  );
}

/**
 * Fold bare `/compact` operator bubbles into an immediately following
 * affirmatively-matched manual compaction episode (`compaction.trigger === "manual"`),
 * preserving any `gapBefore` boundary. Automatic (`trigger: "auto"`) or unlabelled
 * compactions never absorb a bare `/compact` request and never have a manual trigger
 * invented from adjacency alone. When the compaction episode carries a producer
 * `clientMessageId` request witness, folding requires an exact witness match with the
 * bare `/compact` bubble (otherwise both rows stay visible so a manual compaction from
 * another console cannot swallow an unrelated `/compact`). `/compact <note>` stays visible.
 */
function foldBareCompactBubbles(rows: HistoryRow[]): HistoryRow[] {
  let hasBareCompact = false;
  for (const row of rows) {
    if (isBareCompactBubble(row)) {
      hasBareCompact = true;
      break;
    }
  }
  if (!hasBareCompact) return rows;

  const work = [...rows];
  const out: HistoryRow[] = [];
  const consumedCompactions = new Set<number>();
  for (let i = 0; i < work.length; i += 1) {
    const row = work[i]!;
    if (!isBareCompactBubble(row)) {
      out.push(row);
      continue;
    }
    const rowWitness = row.clientMessageId?.trim() || null;
    let compactionIndex = -1;
    for (let j = i + 1; j < work.length; j += 1) {
      const candidate = work[j]!;
      if (candidate.gapBefore) break;
      if (candidate.evidence) continue;
      if (
        !consumedCompactions.has(j) &&
        candidate.channel === "compaction" &&
        candidate.compaction?.trigger === "manual"
      ) {
        const compactionWitness =
          candidate.compaction.clientMessageId?.trim() ||
          candidate.clientMessageId?.trim() ||
          null;
        const witnessCompatible =
          compactionWitness === null ||
          (rowWitness !== null && rowWitness === compactionWitness);
        if (witnessCompatible) {
          compactionIndex = j;
        }
      }
      break;
    }
    if (compactionIndex >= 0) {
      consumedCompactions.add(compactionIndex);
      const target = work[compactionIndex]!;
      work[compactionIndex] = {
        ...target,
        ...(row.gapBefore ? { gapBefore: true } : {}),
      };
      continue;
    }
    out.push(row);
  }
  return out;
}

/**
 * errors that only mean "this read raced a source or credential rotation and was
 * discarded". They are not failures of the lane: keep its rows and re-read quietly.
 */
const STALE_SOURCE_READ_MARKERS = [
  "Gateway source scope changed; discard stale read",
  // backend.py _gateway_session_transcript (the recording history read).
  "Gateway history scope changed; discard stale read",
  "Gateway history scope changed; discard stale authentication",
  "Gateway or operator changed; discard stale lane read",
  "Gateway or operator changed; discard stale earlier page",
  "Session authentication source changed during read",
  "Gateway source generation changed before read",
  "Gateway source generation changed before dispatch",
  "Gateway control scope changed before dispatch",
  "Gateway control scope changed before authentication",
  "Gateway control HTTP scope changed before dispatch",
  "Gateway control HTTP scope changed during client resolution",
  "Gateway HTTP source changed during client resolution",
] as const;

/** a saved-history delta that no longer continues the lane's cursor (a re-read fixes it). */
const SUPERSEDED_HISTORY_DELTA = "Gateway history delta was superseded by a newer read of the lane";

export function isSupersededHistoryDelta(error: unknown): boolean {
  return error instanceof Error && error.message === SUPERSEDED_HISTORY_DELTA;
}

/** readSessionHistory's own refusals: no Gateway read happened, so no fallback. */
const RECORDING_FALLBACK_REFUSED_MARKERS = [
  "this backend does not advertise Gateway-owned recording",
  "history requires exact Gateway, agentId and sessionId",
  "This conversation is linked on another Gateway",
];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isInterruptedHistoryRead(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "LENS_DISCONNECTED";
}

const TRANSIENT_HISTORY_READ_MARKERS = [
  "timeout",
  "timed out",
  "econnrefused",
  "econnreset",
  "etimedout",
  "fetch failed",
  "network error",
  "mobile bridge is busy",
  "temporarily unavailable",
  "recording_locked",
  "database is locked",
  "sqlite_busy",
  "invalid bearer token",
  "http 401",
  "401 unauthorized",
  "backpressure",
  "http 502",
  "http 503",
  "http 504",
  "502 bad gateway",
  "503 service unavailable",
  "504 gateway timeout",
  // Gateway discovery outages (gateway.json missing, no healthy
  // candidate). Recovery must re-read the lane, not freeze it until Retry.
  "nexus gateway not configured",
  "no healthy nexus gateway",
] as const;

export function isTransientHistoryReadError(error: unknown): boolean {
  if (isInterruptedHistoryRead(error)) return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  const message = (
    error instanceof Error ? error.message : typeof error === "string" ? error : ""
  ).toLowerCase();
  return TRANSIENT_HISTORY_READ_MARKERS.some((marker) => message.includes(marker));
}

export function isStaleSourceRead(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return STALE_SOURCE_READ_MARKERS.some((marker) => message.includes(marker));
}

/**
 * a viewer key (store.cacheAuthority, [gateway, writeAuthenticated, name, project]) that
 * names a minted local-operator identity, else null. Unknown viewers never compare equal.
 */
export function provenViewerKey(key: string | null | undefined): string | null {
  if (typeof key !== "string" || !key) return null;
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [gateway, , name, project] = parsed as unknown[];
    if (typeof gateway !== "string" || !gateway) return null;
    if (typeof name !== "string" || !name.trim() || typeof project !== "string" || !project.trim()) return null;
    return key;
  } catch {
    return null;
  }
}

function isInterruptedTurnEndData(data: Record<string, unknown>): boolean {
  const rawReason =
    typeof data.reason === "string" ? data.reason.trim().toLowerCase() : "";
  const rawStatus =
    typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
  return (
    rawReason === "interrupted" ||
    rawStatus === "interrupted" ||
    rawReason === "cancelled" ||
    rawStatus === "cancelled" ||
    data.interrupted === true
  );
}

function interruptedTurnEndReason(data: Record<string, unknown>): string {
  const rawError = typeof data.error === "string" ? data.error.trim() : "";
  if (rawError) {
    if (rawError.toLowerCase() === "prompt interrupted before reply") {
      return "Interrupted before reply";
    }
    return rawError;
  }
  const rawReason =
    typeof data.reason === "string" ? data.reason.trim().toLowerCase() : "";
  const rawStatus =
    typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
  if (rawReason === "cancelled" || rawStatus === "cancelled") {
    return "Cancelled before reply";
  }
  return "Interrupted before reply";
}

/** Sender-visible text for a Nexus dead-letter reason (reviewer, error_json.reason). */
export const DEAD_LETTER_REASON_TEXT = {
  runtime_stopped: "agent's session stopped",
  undeliverable: "couldn't be delivered within 1h",
} as const;

/** Nexus moved this prompt/steer to its dead-letter queue (error_json
 * `{code:-32004, reason, dlqInFlightId:"dlq_<commandId>"}`). The queue
 * projection carries `errorReason` on both snapshot and transition and
 * `errorCode` on the snapshot; the in-flight id is derived from the command
 * id exactly as the daemon mints it, so no DLQ read is needed. */
export function deadLetteredQueueRow(
  command: NexusQueueCommand,
): { inFlightId: string; reasonText: string } | null {
  if (command.state !== "failed" || command.localProjectionId) return null;
  const reason = command.errorReason;
  if (reason !== "runtime_stopped" && reason !== "undeliverable") return null;
  if (command.errorCode !== undefined && command.errorCode !== -32004) return null;
  const commandId = command.commandId?.trim();
  if (!commandId) return null;
  return {
    inFlightId: `dlq_${commandId}`,
    reasonText: DEAD_LETTER_REASON_TEXT[reason],
  };
}

function cancelledQueueDeliveryReason(command: NexusQueueCommand): string {
  const rawError = typeof command.error === "string" ? command.error.trim() : "";
  if (rawError) {
    if (rawError.toLowerCase() === "prompt interrupted before reply") {
      return "Interrupted before reply";
    }
    return rawError;
  }
  if (command.errorReason === "interrupted" || command.errorCode === -32004) {
    return "Interrupted before reply";
  }
  return "Cancelled before reply";
}

function annotateInterruptedUserRows(
  rows: readonly HistoryRow[],
  queueCommands: ReadonlyMap<string, NexusQueueCommand>,
  isDismissed: (commandId: string) => boolean,
  interruptedByPact?: ReadonlyMap<string, string>,
  interruptedPrompts?: ReadonlySet<string>,
  resolvedInterruptedPrompts?: ReadonlySet<string>,
  resolvedInterruptedReplacements?: ReadonlyMap<string, readonly string[]>,
): HistoryRow[] {
  const isResolved = (row: HistoryRow): boolean => {
    if (!resolvedInterruptedPrompts?.size) return false;
    const cid = row.clientMessageId?.trim();
    const mid = typeof row.messageId === "string" ? row.messageId.trim() : "";
    return Boolean(
      (cid && resolvedInterruptedPrompts.has(cid)) ||
        (mid && resolvedInterruptedPrompts.has(mid)),
    );
  };
  // when an accepted replacement row arrives for a resolved interrupted
  // prompt whose original row is already in the transcript, collapse the
  // replacement into the original row so a resent message never shows twice.
  // Also preserve the replacement chain so if the replacement itself is later
  // interrupted by Stop, the single visible row regains Not delivered + Resend.
  const duplicateReplacementIds = new Set<string>();
  const replacementByOriginal = new Map<string, string>();
  if (resolvedInterruptedReplacements?.size) {
    const presentRowIds = new Set<string>();
    for (const row of rows) {
      if (!row.mine || row.tool || row.channel || row.evidence) continue;
      const cid = row.clientMessageId?.trim();
      const mid = typeof row.messageId === "string" ? row.messageId.trim() : "";
      if (cid) presentRowIds.add(cid);
      if (mid) presentRowIds.add(mid);
    }
    for (const [replacementId, originalIds] of resolvedInterruptedReplacements) {
      for (const origId of originalIds) {
        replacementByOriginal.set(origId, replacementId);
      }
      if (originalIds.some((id) => presentRowIds.has(id))) {
        duplicateReplacementIds.add(replacementId);
      }
    }
  }
  const latestReplacementFor = (id: string | null): string | null => {
    if (!id || !replacementByOriginal.size) return null;
    let cur = id;
    const seen = new Set<string>([cur]);
    while (replacementByOriginal.has(cur)) {
      const nextId = replacementByOriginal.get(cur)!;
      if (seen.has(nextId)) break;
      seen.add(nextId);
      cur = nextId;
    }
    return cur === id ? null : cur;
  };
  const cancelledById = new Map<string, string>();
  if (interruptedPrompts) {
    for (const cid of interruptedPrompts) {
      cancelledById.set(cid, "Interrupted before reply");
    }
  }
  for (const command of queueCommands.values()) {
    if (command.state !== "cancelled") continue;
    const interrupted =
      command.errorReason === "interrupted" ||
      (command.errorReason === undefined &&
        (command.errorCode === -32004 ||
          (typeof command.error === "string" &&
            command.error.toLowerCase().includes("interrupt"))));
    if (
      !interrupted &&
      isDismissed(command.localProjectionId ?? command.commandId)
    ) {
      continue;
    }
    const reason = cancelledQueueDeliveryReason(command);
    if (command.commandId) cancelledById.set(command.commandId, reason);
    if (command.clientMessageId) {
      cancelledById.set(command.clientMessageId, reason);
    }
  }
  if (
    !cancelledById.size &&
    !interruptedByPact?.size &&
    !interruptedPrompts?.size &&
    !resolvedInterruptedPrompts?.size &&
    !duplicateReplacementIds.size
  ) {
    return rows as HistoryRow[];
  }
  let changed = false;
  const next: HistoryRow[] = [];
  for (const row of rows) {
    if (!row.mine || row.tool || row.channel || row.evidence) {
      next.push(row);
      continue;
    }
    const cid = row.clientMessageId?.trim() || null;
    const mid =
      typeof row.messageId === "string" && row.messageId.trim()
        ? row.messageId.trim()
        : null;
    if (
      duplicateReplacementIds.size &&
      ((cid && duplicateReplacementIds.has(cid)) ||
        (mid && duplicateReplacementIds.has(mid)))
    ) {
      changed = true;
      continue;
    }
    if (isResolved(row)) {
      const activeReplacement =
        latestReplacementFor(cid) ?? latestReplacementFor(mid);
      const replacementResolved =
        activeReplacement !== null &&
        Boolean(resolvedInterruptedPrompts?.has(activeReplacement));
      const replacementStrictlyInterrupted =
        activeReplacement !== null &&
        !replacementResolved &&
        Boolean(interruptedPrompts?.has(activeReplacement));
      const replacementReason =
        activeReplacement !== null && !replacementResolved
          ? (interruptedByPact?.get(activeReplacement) ??
            cancelledById.get(activeReplacement))
          : undefined;
      if (replacementReason || replacementStrictlyInterrupted) {
        const nextReason = replacementReason ?? "Interrupted before reply";
        if (
          row.deliveryStatus === "not_delivered" &&
          row.deliveryReason === nextReason &&
          Boolean(row.interrupted) === replacementStrictlyInterrupted &&
          row.clientMessageId === activeReplacement
        ) {
          next.push(row);
        } else {
          changed = true;
          next.push({
            ...row,
            clientMessageId: activeReplacement!,
            deliveryStatus: "not_delivered" as const,
            deliveryReason: nextReason,
            ...(replacementStrictlyInterrupted ? { interrupted: true } : {}),
          });
        }
        continue;
      }
      if (row.deliveryStatus !== undefined || row.deliveryReason !== undefined || row.interrupted) {
        changed = true;
        const { deliveryStatus: _ds, deliveryReason: _dr, interrupted: _int, ...rest } = row;
        next.push(rest);
      } else {
        next.push(row);
      }
      continue;
    }
    const strictlyInterrupted = Boolean(
      (cid && interruptedPrompts?.has(cid)) || (mid && interruptedPrompts?.has(mid)),
    );
    const reason =
      (cid ? interruptedByPact?.get(cid) : undefined) ??
      (mid ? interruptedByPact?.get(mid) : undefined) ??
      (cid ? cancelledById.get(cid) : undefined) ??
      (mid ? cancelledById.get(mid) : undefined);
    if (!reason && !strictlyInterrupted) {
      next.push(row);
      continue;
    }
    const nextReason = reason ?? "Interrupted before reply";
    if (
      row.deliveryStatus === "not_delivered" &&
      row.deliveryReason === nextReason &&
      Boolean(row.interrupted) === strictlyInterrupted
    ) {
      next.push(row);
      continue;
    }
    changed = true;
    next.push({
      ...row,
      deliveryStatus: "not_delivered" as const,
      deliveryReason: nextReason,
      ...(strictlyInterrupted ? { interrupted: true } : {}),
    });
  }
  return changed ? next : (rows as HistoryRow[]);
}

