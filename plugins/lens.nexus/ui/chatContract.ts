// nexus conversation → ChatContract: the SINGLE-RENDERER mapping. The
// conversation surface renders through LensChatHistory (the real Lens chat
// plane) — no custom presenter exists in this plugin.
//
// This adapter consumes the P1-8 `ctx.chatPlane` member: the plugin hands the
// kernel a transcript + submit handler and the kernel returns the house chat
// contract. Nexus owns only row metadata and plugin render kinds.
import type {
  ChatControlRequestsAddOnCapability,
  ChatPlaneContract,
  ChatPlaneMessage,
  ChatQueueAddOnCapability,
  ChatPlaneStreamRow,
} from "./plugin-api";
import { PHONE_GATEWAY_OFF } from "@/runtime/mobile";
import type { ChatInput, ChatMediaAttachment, ReasoningEffort } from "@/ports/chat/ChatPort";
import type { ProviderGroup, ToolCallChip, ToolCallGroup } from "@/lib/types";
import type {
  ConversationMode,
  NexusConversationIdentity,
  NexusObserveToolCall,
  NexusResolvedMessage,
} from "./runtime";
import { deriveNexusConversationIdentity, NativeModelSwitchOutcomeError } from "./runtime";
import { logInteraction } from "@/lib/interactionLog";
export { deriveNexusConversationIdentity };
import {
  INVALID_SESSION_MODEL_CATALOG,
  nativeSwitchSettled,
  type DesiredSessionModelSelection,
  type SessionModelCatalog,
  type SessionModelSnapshot,
} from "./sessionModelState";
import { NEXUS_CHANNEL_MESSAGE_KIND } from "./channelMessage";
import { NEXUS_CHANNEL_INTRO_KIND } from "./channelIntro";
import { isLivePresence } from "./model";
import { catalogRuntimeCurrent, runtimeUnhealthyReason, type RuntimeSnapshotState } from "./runtimeSnapshotState";
import { parseCompactCommand, type CompactCommand } from "./composerCompact";
import { resolveHeadedActiveChoice, type AcpModelCatalog, type NativeChoice, type NativeConfigOption } from "./acpModelCatalog";
import type { NexusComposerWorkingDirectory } from "./composerWorkingDirectory";
import type { NexusSessionRuntimeMode } from "./sessionRuntimeMode";
import { NEXUS_SIGNAL_KIND } from "./signalTile";
import { NEXUS_HARNESS_NOTICE_KIND } from "./harnessNotice";
import {
  classifyMarkedSystemRow,
  hasRecordedOperatorOrigin,
  NEXUS_SYSTEM_NOTICE_KIND,
  parseInjectedSystemNotice,
} from "./injectedSystemNotice";
import { NEXUS_COMPACTION_KIND } from "./components/CompactionTranscriptMarker";
import {
  NEXUS_SLASH_COMMAND_KIND,
  parseControlSlashCommand,
  type NexusSlashCommandPayload,
} from "./components/SlashCommandMarker";
import type { NexusCompactionEpisode } from "./sessionStreamStore";
import { commentStep, stepOutcome } from "./commentStep";
import { discussionExtras, isDecisionDiscussion, isFileDiscussion, parseTaskDiscussion, readableMessage } from "./messageThread";
import { inputWords, programWords } from "./programWords";
import { parseHarnessNotice } from "./harnessNoticeParser";
import { hasPastedContentWrapper, unwrapPastedContent } from "./pastedContent";
import { sessionDelivery } from "./laneInbox";
import { ticketNoticeLines, ticketNoticeSentAsPerson } from "./ticketNotice";
import {
  NEXUS_HISTORY_GAP_KIND,
  NEXUS_RECORDING_EVIDENCE_KIND,
  type RecordingEvidence,
} from "./recordingEvidence";
import { NEXUS_INTERACTIVE_ELEMENT_KIND, NEXUS_INTERACTIVE_REFERENCE_KIND, type NexusInteractiveProjection } from "./interactiveElements";
import { INTERACTIVE_ELEMENT_ID_KEY, INTERACTIVE_REFERENCE_LABEL_KEY } from "@/ui/features/chat/interactive/InteractiveElementFrame";
import { formatEffortLabel } from "./briefLiveFacts";
import { modelDisplayName } from "./modelDisplayName";

export type NexusRowStepOrder = {
  kind: "step";
  step: number;
  liveSeq?: number;
  bridgeSeq?: number;
};

export type NexusRowPactOrder = {
  kind: "pact";
  fileIdentity: string;
  revision: number;
  ordinal: number;
};

export type NexusRowProxyOrder = {
  kind: "proxy";
  index?: number;
  tsMs?: number;
};

export type NexusRowTranscriptOrder = {
  kind: "transcript";
  index?: number;
  tsMs?: number;
};

export type NexusRowArrivalOrder = {
  kind: "arrival";
  tsMs: number;
  /** Pre-reopen causal ceiling: live row whose saved head precedes later PACT revisions. */
  beforePact?: { rootId: string | null; revision: number | null };
  /** Immediate following matched-anchor key/marker for an unmatched live row preceding a shared anchor. */
  beforeAnchor?: string;
  /** Predecessor row keys/markers when neither proxy, transcript, nor PACT is available yet. */
  afterAnchors?: readonly string[];
  /** True when the lane was empty at send time and no later timestamp placed the row. */
  emptyLaneAtSend?: boolean;
  /** Queue command tie-breaker (interrupted live prompts ahead of newer saved prompts). */
  queueCreatedAt?: number;
  queueSequence?: number;
  /** Place explicitly by arrival metadata (ceiling / queue / anchor / tsMs) relative to base rows. */
  placeByOrder?: boolean;
};

/**
 * Single conversation-row ordering descriptor across all surfaces:
 *   1. `proxy`: position in model request observed by nexus-proxy (proxy-routed sessions only)
 *   2. `transcript`: harness transcript JSON position (primary when no proxy / direct)
 *   3. `pact`: recorded PACT coordinates (authoritative for history/reload when no proxy/transcript key is present)
 *   4. `arrival`: last-resort arrival fallback
 */
export type NexusRowOrder =
  | NexusRowStepOrder
  | NexusRowProxyOrder
  | NexusRowTranscriptOrder
  | NexusRowPactOrder
  | NexusRowArrivalOrder;

export type NexusRowSource = "pact" | "live" | "cache" | "channel" | "dm" | "peek";

export type NexusConversationRow = {
  evidence?: RecordingEvidence;
  /** Explicit origin marker for the row: never overloaded onto `evidence`. */
  rowSource?: NexusRowSource;
  /** Single source of truth for row order: proxy -> transcript -> pact -> arrival. */
  order?: NexusRowOrder;
  /** Recorded PACT coordinates retained alongside proxy/transcript order so PACT agreement is audited without overriding. */
  pactOrder?: NexusRowPactOrder;
  /** Saved history the lane has not read lies just before this row: drawn as
   * one quiet divider, so rows on either side never read as one run. */
  gapBefore?: boolean;
  /** That stretch comes after the saved window, not before it. */
  gapReadsOn?: boolean;
  projection?: "live-aggregate";
  key: string;
  channel?: "reasoning" | "compaction" | "command" | null;
  compaction?: NexusCompactionEpisode | null;
  slashCommand?: NexusSlashCommandPayload | null;
  /** Presentation identity for a marked source occurrence, never native provenance. */
  occurrenceId?: string | null;
  /** Stable upstream message identity, separate from the render key's stream
   * cursor prefix. Used to reconcile an optimistic WebStream input echo. */
  messageId?: string | null;
  /** Native harness message/entry identity (e.g. Claude JSONL uuid, OpenCode message id). */
  nativeMessageId?: string | null;
  /** Native harness turn identity (e.g. Codex app-server turnId). */
  nativeTurnId?: string | null;
  /** Producer clientMessageId correlation on operator input rows (preserved on
   * PACT user_input records as well as live operator rows). */
  clientMessageId?: string | null;
  /** Structured Claude/harness marks proving a row originated outside the operator. */
  turnOrigin?: string | null;
  isMeta?: boolean;
  wakeupSource?: string | null;
  /** Monotonic Nexus core step/helper fields passed through verbatim from Nexus. */
  stepNumber?: number | null;
  stepId?: string | null;
  turnId?: string | null;
  helperId?: string | null;
  parentTurnId?: string | null;
  /** Synthetic API/transport error flag carried from the stream projection. */
  isApiErrorMessage?: boolean;
  /** Delivery outcome when an accepted operator turn was subsequently rewound
   * or cancelled before reply. Never hides the bubble — renders Not delivered
   * with Resend. */
  deliveryStatus?: "not_delivered";
  deliveryReason?: string | null;
  /** `waiting` / `not_delivered`: a DM to an away peer the Gateway queued
   * (`outgoingReason` carries its waiting reason or delivery error). */
  outgoingStatus?: "sending" | "sent" | "in_context" | "delivered" | "unconfirmed" | "failed" | "waiting" | "not_delivered";
  outgoingWaiting?: "busy" | "compacting" | "harness_queued";
  outgoingReason?: string;
  /** Who a peer DM did not reach (its peer reported the failure): the
   * Not delivered line names them. */
  outgoingRecipient?: string;
  outgoingErrorCode?: string;
  /** One readable system line, not a message (e.g. a peer delivery report
   * that names no message shown here). */
  systemLine?: boolean;
  outgoingRetryable?: boolean;
  outgoingTier?: "proxy" | "transcript" | "hook" | "pact" | "acp";
  outgoingRetryAfterMs?: number;
  outgoingExchangeId?: string;
  outgoingDeliveryStage?: "queued" | "in_request" | "answered" | "recorded";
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
  replies?: {
    count: number;
    repliers: readonly string[];
    lastAt: number | null;
  } | null;
  tool?: NexusObserveToolCall | null;
  /** Affirmative exact-version settlement for static Markdown parsing only. */
  markdownSettled?: boolean;
  /** Bridge block/step identity used to join live pieces with saved history without scroll jumps. */
  bridgeAgentId?: string | null;
  bridgeHelperId?: string | null;
  bridgeTurnId?: string | null;
  bridgePieceSeq?: number | null;
  bridgePieceParts?: readonly Readonly<{ pieceSeq: number; text: string }>[];
  bridgeExpectedPieces?: number | null;
  bridgeTurnComplete?: boolean;
  bridgeUnsaved?: boolean;
  bridgeFinalizedAt?: number | null;
  bridgeMissingPieceSeqs?: readonly number[];
  bridgeStepId?: string | null;
  bridgePartIndex?: number | null;
  bridgeFinished?: boolean;
  bridgeBlockId?: string | null;
  bridgeTruncated?: boolean;
  bridgeFullBytes?: number | null;
  /** A saved turn-end follows this exact final text/tool item. */
  recordedTurnEnded?: boolean;
  /** An authoritative live RUN_FINISHED closed the turn at this final item. */
  liveTurnEnded?: boolean;
  /** The line that says why the turn failed. It is no answer. */
  turnFailed?: boolean;
  /** Set by the conversation; the proof list item answers need. In a channel
   * or DM: this row's exact sender is an agent by a roster read bound to the
   * same Gateway, in the same source epoch, as the history it came from. In
   * an agent's session lane: the row is that agent's settled message, in a
   * lane bound to its exact session in the current source visit. */
  boundAgent?: boolean;
};

export type NexusSessionModelProfile = NonNullable<
  NonNullable<
    Parameters<ChatPlaneContract["buildConversation"]>[0]["addOns"]
  >["profile"]
>;
type ChatModelOptions = NonNullable<NexusSessionModelProfile["modelOptions"]>;
type ChatModelOptionControl = ChatModelOptions["controls"][number];
export type NexusComposerTelemetry = NonNullable<NonNullable<
  Parameters<ChatPlaneContract["buildConversation"]>[0]["addOns"]
>["telemetry"]>;
export type NexusComposerSubagents = NonNullable<NonNullable<
  Parameters<ChatPlaneContract["buildConversation"]>[0]["addOns"]
>["subagents"]>;

const NEXUS_ATTACHMENT_HEADER = "Attachments:";

/** Session tool row → the house ToolCallChip, so agent-session lanes render
 * the same kind-tinted chips as any Lens chat. toolCallName carries the
 * literal command for shell calls — surface it as params.command so the
 * shell chip path (terminal styling, command-led summary) engages. */
const MESSAGE_ID_RE = /m_[0-9a-f]{16,}/;

/** The chip of a row as long as that row exists, without the message its result names. */
const PLAIN_TOOL_CHIPS = new WeakMap<NexusConversationRow, {
  tool: NexusObserveToolCall; chip: ToolCallChip; name: string; args: string; status: string; result: string;
}>();
/** What a step does with a comment is told by what other rows have said about its place, so it is read every time. */
const MAY_NAME_A_DISCUSSION = /TH-|\\u00/i;

function toToolChip(
  row: NexusConversationRow,
  tool: NexusObserveToolCall,
  resolveMessage?: (id: string) => NexusResolvedMessage | null,
): ToolCallChip {
  const known = PLAIN_TOOL_CHIPS.get(row);
  let chip: ToolCallChip;
  if (known && known.tool === tool && known.name === tool.name && known.args === tool.args &&
      known.status === tool.status && known.result === tool.result) {
    chip = known.chip;
  } else {
    chip = plainToolChip(row, tool);
    if (!chip.words && !MAY_NAME_A_DISCUSSION.test(`${tool.name}\n${tool.args}\n${tool.summary ?? ""}`)) {
      PLAIN_TOOL_CHIPS.set(row, { tool, chip, name: tool.name, args: tool.args, status: tool.status, result: tool.result });
    }
  }
  // Nexus calls whose result names a message id get the O1 envelope: the
  // full message (from / lane / body) resolved from bus history by id. The
  // answer can change at any time, so it is asked for on every build.
  if (chip.words || !resolveMessage || !chip.name.startsWith("nexus")) return chip;
  const messageId = tool.result.match(MESSAGE_ID_RE)?.[0];
  const resolved = messageId ? resolveMessage(messageId) : null;
  if (!resolved) return chip;
  const fanout = tool.result.match(/\(fanout (\d+)\)/)?.[1];
  return {
    ...chip,
    params: { ...chip.params, nexusMessage: { ...resolved, fanout: fanout ? Number(fanout) : null } },
  };
}

function plainToolChip(row: NexusConversationRow, tool: NexusObserveToolCall): ToolCallChip {
  const looksLikeCommand = /\s/.test(tool.name) || tool.name.startsWith("/");
  let params: Record<string, unknown> = looksLikeCommand
    ? { command: tool.name }
    : {};
  let rawArgs: string | undefined;
  if (tool.args) {
    const parsed = parseToolArgsMemoized(tool);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      params = { ...(parsed as Record<string, unknown>), ...params };
    } else if (parsed !== undefined) {
      params = { args: parsed, ...params };
    } else {
      rawArgs = tool.args;
    }
  } else if (tool.summary && !params.command && !params.description) {
    params = { description: tool.summary, ...params };
  }
  const anonymous = !looksLikeCommand && (tool.name === "tool" || !tool.name);
  const isShell =
    looksLikeCommand ||
    (anonymous &&
      (typeof params.command === "string" ||
        typeof params.cmd === "string" ||
        tool.id.startsWith("exec-")));
  const name = isShell
    ? "shell"
    : tool.name && tool.name !== "tool"
      ? tool.name
      : "tool";
  // What an agent does with a comment reads as that, whichever program and shell it used.
  const step = commentStep(name === "shell" ? "" : name, params, stepOutcome(tool));
  const bridgeTurnId =
    typeof row.bridgeTurnId === "string" && row.bridgeTurnId.trim()
      ? row.bridgeTurnId.trim()
      : null;
  if (step) {
    return {
      id: `nexus-tool:${row.occurrenceId || tool.id}`,
      kind: "tool_call",
      name: "comment",
      ...(row.projection ? { rowSource: row.projection } : {}),
      params: {},
      words: step,
      status:
        tool.status === "running" || tool.status === "error" || tool.status === "unknown" || tool.status === "stopped"
          ? tool.status
          : "done",
      timestamp: row.when,
      toolCallId: tool.id,
      sessionId: row.sessionId,
      ...(bridgeTurnId ? { turnId: bridgeTurnId } : {}),
    };
  }
  return {
    id: `nexus-tool:${row.occurrenceId || tool.id}`,
    kind: "tool_call",
    name,
    ...(row.projection ? { rowSource: row.projection } : {}),
    params,
    status:
      tool.status === "running" || tool.status === "error" || tool.status === "unknown" || tool.status === "stopped"
        ? tool.status
        : "done",
    result: tool.result || undefined,
    ...(rawArgs ? { rawArgs } : {}),
    ...(tool.detailsOmitted ? { detailsOmitted: true } : {}),
    timestamp: row.when,
    toolCallId: tool.id,
    sessionId: row.sessionId,
    ...(typeof row.bridgeTurnId === "string" && row.bridgeTurnId.trim()
      ? { turnId: row.bridgeTurnId.trim() }
      : {}),
  };
}

const PARSED_TOOL_ARGS_CACHE = new WeakMap<
  NexusObserveToolCall,
  { raw: string; parsed: unknown }
>();

/** Memoize parsed tool args per tool object so chat re-renders never
 * re-parse large live JSON payloads. */
function parseToolArgsMemoized(tool: NexusObserveToolCall): unknown {
  const cached = PARSED_TOOL_ARGS_CACHE.get(tool);
  if (cached && cached.raw === tool.args) {
    return cached.parsed;
  }
  const parsed = parseToolArgs(tool.args);
  PARSED_TOOL_ARGS_CACHE.set(tool, { raw: tool.args, parsed });
  return parsed;
}

/** Args arrive JSON-encoded — and from claude-harness sessions DOUBLE-encoded
 * (a JSON string whose content is the JSON object). Unwrap up to twice so
 * `params.command` surfaces and Bash calls get the ShellTerminal rendering. */
function parseToolArgs(raw: string): unknown {
  let value: unknown = raw;
  for (let pass = 0; pass < 2 && typeof value === "string"; pass += 1) {
    try {
      value = JSON.parse(value);
    } catch {
      return pass === 0 ? undefined : value;
    }
  }
  return value;
}

/** editor's blessed shape (chat-plane ruling): metadata.author = WHO;
 * role stays layout-only. SESSION rows keep the 1:1 bubbles — and carry NO
 * author metadata at all: a 1:1 lane repeating "faye AGENT claude · s_…"
 * on every turn is noise. Threads and synthetic DM
 * threads keep the byline, including the RAW harness for the avatar mark. */
/** An agent session lane's input row draws what the harness's paste
 * envelope holds (a Nexus batch, a pasted text), never the envelope: the
 * live stream, the Gateway history and the PACT recording all carry the raw
 * user-turn text and all pass through here. Display only. */
function unwrapSessionInput(row: NexusConversationRow, mode: ConversationMode): NexusConversationRow {
  if (mode !== "session" || !row.mine || row.evidence || row.tool) return row;
  if (!hasPastedContentWrapper(row.body)) return row;
  return { ...row, body: unwrapPastedContent(row.body) };
}

function isRecordingRow(row: NexusConversationRow): boolean {
  return Boolean(row.evidence) || row.authorKind === "evidence";
}

const CODEX_ACP_COMPACTION_SENTINEL =
  "*Context compacted to fit the model's context window.*";

type CodexCompactionSegment =
  | { readonly kind: "compaction"; readonly index: number }
  | { readonly kind: "text"; readonly body: string; readonly index: number };

/**
 * Legacy headless Codex (`codex-acp`) sessions recorded auto-compaction
 * notices as plain italic assistant text (`*Context compacted to fit the model's
 * context window.*`), often coalesced directly onto the top of the next reply.
 * Split standalone sentinel lines (outside fenced code blocks) into structured
 * compaction divider segments + clean assistant text segments.
 */
function splitCodexAcpCompactionBody(body: string): readonly CodexCompactionSegment[] | null {
  if (!body.includes(CODEX_ACP_COMPACTION_SENTINEL)) return null;
  const lines = body.split(/\r?\n/);
  const segments: CodexCompactionSegment[] = [];
  let textLines: string[] = [];
  let sawSentinel = false;
  let openFence: { char: "`" | "~"; len: number } | null = null;
  let segIndex = 0;

  const flushText = () => {
    const joined = textLines.join("\n").trim();
    textLines = [];
    if (joined) {
      segments.push({ kind: "text", body: joined, index: segIndex++ });
    }
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const char = marker[0] as "`" | "~";
      const rest = fenceMatch[2] ?? "";
      if (!openFence) {
        if (char !== "`" || !rest.includes("`")) {
          openFence = { char, len: marker.length };
        }
      } else if (
        char === openFence.char &&
        marker.length >= openFence.len &&
        rest.trim().length === 0
      ) {
        openFence = null;
      }
      textLines.push(line);
      continue;
    }

    if (!openFence && line.trim() === CODEX_ACP_COMPACTION_SENTINEL) {
      sawSentinel = true;
      flushText();
      // Collapse back-to-back duplicate sentinels (e.g. item/completed + thread/compacted).
      if (segments[segments.length - 1]?.kind !== "compaction") {
        segments.push({ kind: "compaction", index: segIndex++ });
      }
      continue;
    }

    textLines.push(line);
  }

  if (!sawSentinel) return null;
  flushText();
  return segments;
}

function hasOperatorClientMessageId(clientMessageId?: string | null): boolean {
  const trimmed = clientMessageId?.trim();
  if (!trimmed) return false;
  // Gateway synthesizes `nexus_prompt_<id>` fallbacks for non-operator prompts,
  // so that prefix does not establish human operator provenance.
  return !trimmed.startsWith("nexus_prompt_");
}

/** Where an agent's words stand in its recording. One message there can hold several texts, so the
 * message id alone would not tell them apart; the row therefore carries none. */
export function recordedMessageAddress(row: NexusConversationRow): string | null {
  if (row.mine || row.tool || (row.rowSource !== "pact" && row.rowSource !== "live")) return null;
  const step = row.bridgeStepId?.trim();
  return step ? `${step}:${row.bridgePartIndex ?? 0}` : row.bridgeBlockId?.trim() || null;
}

export function toChatMessage(
  row: NexusConversationRow,
  mode: ConversationMode = "thread",
  laneOwner?: string,
): ChatPlaneMessage {
  // The line of a channel message depends on what other comments have said; a session's row only on itself.
  if (mode !== "session") return newChatMessage(row, mode, laneOwner);
  const known = SESSION_MESSAGES.get(row);
  if (known && known.laneOwner === laneOwner) return known.message;
  const message = newChatMessage(row, mode, laneOwner);
  SESSION_MESSAGES.set(row, { laneOwner, message });
  return message;
}

/** The message of a session's row as long as that row exists. A row that changes is a new object. */
const SESSION_MESSAGES = new WeakMap<NexusConversationRow, { laneOwner: string | undefined; message: ChatPlaneMessage }>();

function newChatMessage(
  row: NexusConversationRow,
  mode: ConversationMode,
  laneOwner?: string,
): ChatPlaneMessage {
  const bridgeTurnId =
    typeof row.bridgeTurnId === "string" && row.bridgeTurnId.trim()
      ? row.bridgeTurnId.trim()
      : null;
  const bridgeTurnMeta = bridgeTurnId ? { bridgeTurnId } : {};
  if (row.evidence) return {
    id: row.key,
    // Layout envelope only, never a source/provider/PACT role.
    role: "system",
    content: row.body,
    renderKind: NEXUS_RECORDING_EVIDENCE_KIND,
    timestamp: row.when,
    metadata: { source: "nexus-recording-evidence", recordingEvidence: row.evidence, ...bridgeTurnMeta },
  };
  if (row.systemLine) return {
    id: row.key,
    role: "system",
    content: row.body,
    renderKind: NEXUS_SYSTEM_NOTICE_KIND,
    timestamp: row.when,
    metadata: { source: "nexus-system-line", ...bridgeTurnMeta },
  };
  if (row.channel === "compaction") return {
    id: row.key,
    role: "system",
    content: row.body,
    renderKind: NEXUS_COMPACTION_KIND,
    timestamp: row.when,
    metadata: { source: "nexus-compaction", compaction: row.compaction ?? null, ...bridgeTurnMeta },
  };
  if (row.channel === "command") {
    const parsed = row.slashCommand ?? parseControlSlashCommand(row.body);
    const command = parsed?.command?.trim().replace(/^\/+/, "").toLowerCase()
      || row.body.trim().replace(/^\/+/, "").split(/\s+/)[0]?.toLowerCase()
      || "command";
    const slashCommand: NexusSlashCommandPayload = {
      command,
      ...(parsed && "args" in parsed && parsed.args ? { args: parsed.args } : {}),
      phase: row.slashCommand?.phase ?? "sent",
      ...(row.slashCommand?.detail ? { detail: row.slashCommand.detail } : {}),
    };
    return {
      id: row.key,
      role: "system",
      content: row.body,
      renderKind: NEXUS_SLASH_COMMAND_KIND,
      timestamp: row.when,
      metadata: { source: "nexus-slash-command", slashCommand, ...bridgeTurnMeta },
    };
  }
  const summaryText = row.summary ?? summarizeBody(row.body);
  const summary = mode === "session" ? summaryText : readableMessage(summaryText, row.mine);
  const authorKind = row.authorKind === "human" ? "human" : "agent";
  const harness = row.authorKind === "human" ? "human" : row.authorKind;
  const replyPayload =
    row.replies && row.replies.count > 0
      ? {
          count: row.replies.count,
          repliers: row.replies.repliers,
          lastAt: row.replies.lastAt,
        }
      : null;
  // A DM queued for an away peer reuses the existing delivery line: waiting
  // reads as the Gateway's reason ("Waiting for the other computer"), a failed
  // flush as Not delivered with its error.
  const outgoing = row.mine && row.outgoingStatus === "waiting"
    ? {
        outgoingStatus: "sent" as const,
        outgoingRowId: row.key,
        outgoingWaiting: "peer" as const,
        ...(row.outgoingReason ? { outgoingReason: row.outgoingReason } : {}),
      }
    : row.mine && row.outgoingStatus === "not_delivered"
    ? {
        deliveryStatus: "not_delivered" as const,
        ...(row.outgoingReason ? { deliveryReason: row.outgoingReason } : {}),
        ...(row.outgoingErrorCode ? { deliveryErrorCode: row.outgoingErrorCode } : {}),
        ...(row.outgoingRecipient ? { deliveryRecipient: row.outgoingRecipient } : {}),
      }
    : row.mine && row.outgoingStatus
    ? {
        outgoingStatus: row.outgoingStatus,
        outgoingRowId: row.key,
        ...(row.outgoingWaiting ? { outgoingWaiting: row.outgoingWaiting } : {}),
        ...(row.outgoingReason ? { outgoingReason: row.outgoingReason } : {}),
        ...(row.outgoingRetryable === true ? { outgoingRetryable: true } : {}),
        ...(row.outgoingTier ? { outgoingTier: row.outgoingTier } : {}),
        ...(typeof row.outgoingRetryAfterMs === "number" ? { outgoingRetryAfterMs: row.outgoingRetryAfterMs } : {}),
        ...(row.outgoingExchangeId ? { outgoingExchangeId: row.outgoingExchangeId } : {}),
        ...(row.outgoingDeliveryStage ? { outgoingDeliveryStage: row.outgoingDeliveryStage } : {}),
      }
    : {};
  return {
    id: row.key,
    role: row.mine ? "user" : "assistant",
    content: row.body,
    ...(mode === "session" && row.mine && hasRecordedOperatorOrigin(row) ? { xmlKind: "none" as const } : {}),
    ...(row.channel === "reasoning" && !row.mine ? { renderKind: "provider_reasoning" } : {}),
    timestamp: row.when,
    metadata:
      mode === "session"
        ? {
            source: "nexus",
            ...outgoing,
            ...bridgeTurnMeta,
            laneOwner: laneOwner ?? null,
            ...(row.projection ? { projection: row.projection } : {}),
            // False says that it is being written now; without it nobody knows.
            ...(row.markdownSettled === undefined ? {} : { markdownSettled: row.markdownSettled }),
            ...(row.bridgeTruncated === true && row.bridgeBlockId
              ? {
                  bridgeTruncated: true,
                  bridgeBlockId: row.bridgeBlockId,
                  ...(typeof row.bridgeFullBytes === "number"
                    ? { bridgeFullBytes: row.bridgeFullBytes }
                    : {}),
                }
              : {}),
            ...(row.recordedTurnEnded || row.liveTurnEnded ? { turnEnded: true } : {}),
            ...(row.mine && row.deliveryStatus === "not_delivered"
              ? {
                  deliveryStatus: "not_delivered" as const,
                  ...(row.deliveryReason ? { deliveryReason: row.deliveryReason } : {}),
                }
              : {}),
            ...(row.mine && row.interrupted === true ? { interrupted: true } : {}),
            // The lane's agent's settled message, answerable item by item
            // (no byline: the session row stays a 1:1 bubble).
            ...(row.boundAgent === true && row.messageId
              ? { nexusSession: { messageId: row.messageId, boundAgent: true } }
              : row.boundAgent === true && recordedMessageAddress(row)
                ? { nexusSession: { messageId: recordedMessageAddress(row), boundAgent: true, recorded: true } }
                : {}),
          }
        : {
            author: {
              id: row.sessionId ?? row.author,
              name: row.author,
              kind: authorKind,
              // The RAW harness (claude/codex/opencode/egregore/human/other)
              // stays beside the core two-value taxonomy for plugin row UI.
              harness,
              model: row.model ?? null,
              currentWork: row.currentWork ?? null,
              summary,
              presence: row.presence ?? null,
              lastSeen: row.when,
              sessionId: row.sessionId,
              sessionChip: row.mine
                ? "operator"
                : [
                    row.authorKind !== "human" ? row.authorKind : null,
                    row.sessionId ? row.sessionId.slice(0, 10) : null,
                  ]
                    .filter(Boolean)
                    .join(" · "),
            },
            source: "nexus",
            ...outgoing,
            ...bridgeTurnMeta,
            ...(row.projection ? { projection: row.projection } : {}),
            nexus: {
              mode,
              target: laneOwner ?? null,
              messageId: row.messageId ?? row.key,
              // The producer's own bus id, only when the bus gave one (a row
              // without one keeps the render key above for ordinary quotes).
              ...(row.messageId ? { producerMessageId: row.messageId } : {}),
              ...(row.boundAgent === true ? { boundAgent: true } : {}),
              summary,
              replies: replyPayload,
            },
          },
  };
}

/** hide only the composed text of a completed Claude no-op turn.
 * Tools and other non-text rows do not change the turn's text or disappear. */
function claudeNoOpTextRows(
  rows: readonly NexusConversationRow[],
  { hasBefore, inFlight, interactive }: {
    hasBefore: boolean;
    inFlight: boolean;
    interactive?: NexusInteractiveProjection;
  },
): Set<NexusConversationRow> {
  const hidden = new Set<NexusConversationRow>();
  let text: NexusConversationRow[] = [];
  let completeStart = !hasBefore;
  let hasInteractiveText = false;
  const flush = (completed: boolean, recorded = false) => {
    if (
      completed && completeStart && !hasInteractiveText &&
      text.map((row) => row.body).join("").trim() === "No response requested." &&
      text.every((row) => row.markdownSettled === true ||
        (recorded && (row.projection !== "live-aggregate" || row.recordedTurnEnded === true)))
    ) {
      for (const row of text) hidden.add(row);
    }
    text = [];
    hasInteractiveText = false;
  };
  for (const row of rows) {
    if (row.gapBefore) {
      flush(false);
      completeStart = false;
    }
    if (isRecordingRow(row)) continue;
    if (row.tool) {
      if (row.recordedTurnEnded) {
        flush(true, true);
        completeStart = true;
      } else if (row.liveTurnEnded) {
        flush(true, false);
        completeStart = true;
      }
      continue;
    }
    if (row.mine) {
      const delivery = sessionDelivery(row, "session");
      if (row.channel || (delivery && !delivery.typed)) continue;
      // A new visible operator turn bounds the preceding reply; individual
      // live items still need affirmative settlement.
      flush(true);
      completeStart = true;
    } else if (!row.channel) {
      if (interactive?.rowRoles.has(row.key)) hasInteractiveText = true;
      else text.push(row);
      if (row.recordedTurnEnded) {
        flush(true, true);
        completeStart = true;
      } else if (row.liveTurnEnded) {
        flush(true, false);
        completeStart = true;
      }
    }
  }
  flush(!inFlight);
  return hidden;
}

export function buildNexusChatContract(options: {
  chatPlane: ChatPlaneContract;
  mode: ConversationMode;
  target: string;
  operatorName: string;
  rows: readonly NexusConversationRow[];
  interactive?: NexusInteractiveProjection;
  membersCount?: number;
  readOnly?: boolean;
  attachmentsUnavailable?: string;
  /** Optional explicit composer placeholder override (e.g. unreachable remote node). */
  placeholderOverride?: string;
  inFlight: boolean;
  /** True when live background work/subagents remain active. */
  backgroundWorkActive?: boolean;
  /** Set only by the owner of an exact, current Claude Code session lane. */
  claudeSession?: boolean;
  programName?: string;
  identity?: NexusConversationIdentity;
  prepareSubmit?: (input: ChatInput) => ChatInput;
  commands?: NonNullable<Parameters<ChatPlaneContract["buildConversation"]>[0]["addOns"]>["commands"];
  onCompact?: (text: string, command: CompactCommand) => void;
  onCompactRefused?: (text: string, reason: string) => void;
  /** `sourceKey`: the text carries a quote, reply or answer bound to that source visit. */
  onSubmit: (text: string, clientMessageId?: string, sourceKey?: string, mentionText?: string, voiceContext?: ChatInput["voiceContext"]) => Promise<void>;
  /** Explicit mid-turn injection when supported by the target harness.
   * Availability never makes ordinary session Send choose strict steer. */
  onSteer?: (text: string) => Promise<void>;
  retryOutgoing?: (rowId: string) => Promise<void> | void;
  dismissOutgoing?: (rowId: string) => Promise<void> | void;
  /** Stop the active turn without replacement input (visible session Stop).
   * Agent-session mode only — thread/DM never wire it. */
  onStop?: () => Promise<void | { alreadyIdle?: boolean }>;
  redirectMode?: "native_steer" | "interrupt_and_send" | "none";
  queue?: ChatQueueAddOnCapability;
  profile?: NexusSessionModelProfile;
  telemetry?: NexusComposerTelemetry;
  subagents?: NexusComposerSubagents;
  history?: NonNullable<Parameters<ChatPlaneContract["buildConversation"]>[0]["addOns"]>["history"];
  workingDirectory?: NexusComposerWorkingDirectory;
  runtimeMode?: NexusSessionRuntimeMode;
  terminalDoor?: Parameters<ChatPlaneContract["buildConversation"]>[0]["composer"]["terminalDoor"];
  compactAction?: Parameters<ChatPlaneContract["buildConversation"]>[0]["composer"]["compactAction"];
  inspectBrief?: Parameters<ChatPlaneContract["buildConversation"]>[0]["composer"]["inspectBrief"];
  inspectBriefUnavailableReason?: Parameters<ChatPlaneContract["buildConversation"]>[0]["composer"]["inspectBriefUnavailableReason"];
  projectScope?: Parameters<ChatPlaneContract["buildConversation"]>[0]["composer"]["projectScope"];
  channelFooter?: Parameters<ChatPlaneContract["buildConversation"]>[0]["composer"]["channelFooter"];
  controlRequests?: ChatControlRequestsAddOnCapability;
  pagination?: {
    hasBefore: boolean;
    hasAfter?: boolean;
    canAutoFillBefore?: boolean;
    /** Goes to the newest messages, however often the way is cut off. The result gives that up. */
    returnToLatest?(byHand?: boolean): (() => void) | void;
    /** This view's reader is further up, until the result is called. All views of a chat share its rows. */
    readFurtherUp?(): () => void;
    /** Another view's reader is further up: the newest messages come only when this one's reader asks. */
    heldByReader?: boolean;
    /** So many new messages wait for the way back to the end, and are not among the rows. */
    waitingMessages?: number;
    loadingBefore: boolean;
    loadBefore(): Promise<void> | void;
    loadBeforeError?: string | null;
    retryLoadBefore?(): Promise<void> | void;
  };
  loadFullBlock?(blockId: string): Promise<boolean>;
  onVisibleTurnIdsChange?(turnIds: ReadonlySet<string>, ownerId?: string): void;
  resolveMessage?: (id: string) => NexusResolvedMessage | null;
  /** Filled with each Nexus delivery's row key and the drawn row where it
   * arrived (session lanes: deliveries are not drawn; the inbox shows the
   * place). */
  landings?: Map<string, string>;
}) {
  // Message rows keep the 1:1 bubbles; consecutive tool rows collapse into
  // one tool_call_group so the house turn builder renders them as chips.
  const messages: ChatPlaneMessage[] = [];
  const rows: ChatPlaneStreamRow[] = [];
  let openGroup: ToolCallGroup | null = null;
  const identity =
    options.identity ??
    deriveNexusConversationIdentity({
      mode: options.mode,
      target: options.target,
    });
  if (!identity) {
    throw new Error("Nexus conversation identity is unavailable");
  }
  // raw recording DTOs stay with the recording/log owners. Neither
  // transcript collection carries them, and no count/placeholder is drawn.
  let historyGapPending = false;
  let gapReadsOn = false;
  const beforeVisibleRow = (row: NexusConversationRow) => {
    if (!historyGapPending) return;
    historyGapPending = false;
    const side = gapReadsOn ? "below" : "above";
    gapReadsOn = false;
    if (rows.length === 0) return;
    openGroup = null;
    rows.push({
      id: `nexus-history-gap:${row.key}`, role: "system", content: "", timestamp: row.when,
      kind: "message", renderKind: NEXUS_HISTORY_GAP_KIND, metadata: { source: "nexus-history-gap", side },
    });
  };
  // Keep the inbox as the delivery record. While work is under way also
  // project its arrivals as system events, never as operator bubbles.
  let working = false;
  // For each source row: whether it was a delivery and how many rows were
  // drawn before it (worked into landings after the loop).
  const marks: Array<{ key: string; delivery: boolean; before: number }> = [];
  const hiddenText = options.mode === "session" && options.claudeSession
    ? claudeNoOpTextRows(options.rows, {
        hasBefore: options.pagination?.hasBefore === true,
        inFlight: options.inFlight,
        interactive: options.interactive,
      })
    : null;
  for (const sourceRow of options.rows) {
    historyGapPending ||= sourceRow.gapBefore === true;
    gapReadsOn ||= sourceRow.gapReadsOn === true;
    if (isRecordingRow(sourceRow)) {
      continue;
    }
    const personal = options.mode === "session" && sourceRow.mine && hasRecordedOperatorOrigin(sourceRow) &&
      // What a program reports in the middle of a turn is recorded with the origin of that turn, the person's.
      (sourceRow.clientMessageId?.startsWith("lens:nexus:") === true || !parseHarnessNotice(sourceRow.body));
    const input = unwrapSessionInput(sourceRow, options.mode);
    const answer = options.mode === "session" && !input.mine && !input.tool && !input.channel
      ? programWords(input.body, true) : input.body;
    const row = answer === input.body ? input : { ...input, body: answer };
    // The one classification shared with the inbox, made on the row as it
    // came (it removes the paste envelope itself).
    const delivery = sessionDelivery(sourceRow, options.mode);
    marks.push({ key: row.key, delivery: delivery !== null, before: rows.length });
    if (delivery) {
      const message = toChatMessage(row, options.mode, options.target);
      // Preserve the original once, even when a batch has several senders.
      messages.push(message);
      if (working && delivery.items.length) {
        beforeVisibleRow(row);
        openGroup = null;
        for (const [index, item] of delivery.items.entries()) {
          const sender = item.kind === "agent" && item.category !== "notification" ? item.from : "";
          const previous = rows.at(-1);
          if (sender && previous?.kind === "message" && previous.metadata?.incomingSender === sender) {
            marks[marks.length - 1]!.before = rows.length - 1;
            rows[rows.length - 1] = {
              ...previous, content: previous.content + "\n\n" + item.body,
              metadata: { ...previous.metadata, incomingCount: Number(previous.metadata.incomingCount) + 1 },
            };
          } else {
            rows.push({
              id: `${row.key}:incoming:${index}`, kind: "message", role: "system",
              renderKind: NEXUS_SYSTEM_NOTICE_KIND, timestamp: row.when, content: item.body,
              metadata: { incomingSender: sender, incomingCount: 1 },
            });
          }
        }
      } else for (const [at, line] of delivery.items.flatMap((item) => ticketNoticeLines(item.from, item.body)).entries()) {
        beforeVisibleRow(row);
        openGroup = null;
        rows.push({ ...toChatMessage({ ...row, key: `${row.key}:ticket:${at}`, body: line, systemLine: true }, options.mode, options.target), kind: "message" as const });
      }
      // What the person typed after a paste stays theirs, in the conversation.
      const typed = delivery.typed;
      if (typed) {
        working = false;
        beforeVisibleRow(row);
        openGroup = null;
        const harnessNotice = parseHarnessNotice(typed);
        const markedNotice = harnessNotice ? null : classifyMarkedSystemRow(typed, row);
        const hasOperatorProvenance = hasOperatorClientMessageId(row.clientMessageId);
        const systemNotice =
          markedNotice ??
          (harnessNotice || hasOperatorProvenance
            ? null
            : parseInjectedSystemNotice(typed));
        rows.push({
          ...message,
          id: `${row.key}:typed`,
          content: typed,
          kind: "message" as const,
          ...(harnessNotice
            ? { renderKind: NEXUS_HARNESS_NOTICE_KIND }
            : systemNotice
              ? {
                  role: "system" as const,
                  renderKind: NEXUS_SYSTEM_NOTICE_KIND,
                  metadata: {
                    ...message.metadata,
                    systemNoticeSender: systemNotice.sender,
                    systemNoticeKind: systemNotice.kind,
                    ...(markedNotice
                      ? {
                          systemNoticeJobKind: markedNotice.jobKind,
                          ...(row.turnOrigin ? { turnOrigin: row.turnOrigin } : {}),
                          ...(row.isMeta === true ? { isMeta: true } : {}),
                          ...(row.wakeupSource ? { wakeupSource: row.wakeupSource } : {}),
                        }
                      : {}),
                  },
                }
              : {}),
        });
      }
      continue;
    }
    if (hiddenText?.has(sourceRow)) {
      messages.push(toChatMessage(row, options.mode, options.target));
      openGroup = null;
      continue;
    }
    beforeVisibleRow(row);
    if ((row.tool && !row.evidence) || row.channel === "reasoning") working = true;
    else if (!row.mine || row.evidence || row.channel || options.interactive?.rowRoles.has(row.key)) working = false;
    if (options.mode === "session" && row.mine && !personal && !row.channel && !row.tool &&
        row.body.includes("<") && !parseHarnessNotice(row.body) && !parseTaskDiscussion(row.body) &&
        // A cut-off message still names its sender.
        !parseInjectedSystemNotice(row.body)) {
      const words = inputWords(row.body, row);
      if (words !== row.body) {
        openGroup = null;
        const label = options.programName ? `Note from ${options.programName}` : "Program note";
        const content = words.trim() || label;
        const note = {
          id: row.key, role: "system" as const, renderKind: "unknown_xml" as const, timestamp: row.when,
          content, metadata: { noteLabel: label, sourceText: sourceRow.body },
        };
        messages.push(note);
        rows.push({ ...note, kind: "message" });
        continue;
      }
    }
    const ticketNotice = options.mode === "session" && row.mine && !personal ? ticketNoticeSentAsPerson(row.body) : null;
    if (ticketNotice) {
      working = false;
      openGroup = null;
      const line = toChatMessage({ ...row, body: ticketNotice.line, systemLine: true }, options.mode, options.target);
      messages.push(line);
      rows.push({ ...line, kind: "message" as const });
      if (ticketNotice.note) {
        const typed = toChatMessage({ ...row, key: `${row.key}:note`, body: ticketNotice.note }, options.mode, options.target);
        rows.push({ ...typed, kind: "message" as const });
      }
      continue;
    }
    if (row.systemLine) {
      openGroup = null;
      const message = toChatMessage(row, options.mode, options.target);
      messages.push(message);
      rows.push({ ...message, kind: "message" as const });
      continue;
    }
    // Any conversation: the projection decides per mode what it draws.
    const interactive = options.interactive?.rowRoles.get(row.key);
    if (interactive) {
      openGroup = null;
      const message = toChatMessage(row, options.mode, options.target);
      const isElement = interactive.kind === "element";
      const projected = {
        ...message,
        content: isElement ? interactive.fallbackText : row.body || interactive.label,
        renderKind: isElement ? NEXUS_INTERACTIVE_ELEMENT_KIND : NEXUS_INTERACTIVE_REFERENCE_KIND,
        metadata: {
          ...message.metadata,
          [INTERACTIVE_ELEMENT_ID_KEY]: interactive.elementId,
          ...(!isElement && { [INTERACTIVE_REFERENCE_LABEL_KEY]: interactive.label }),
        },
      };
      messages.push(projected);
      rows.push({ ...projected, kind: "message" });
      continue;
    }
    if (row.tool && !row.evidence) {
      const chip = toToolChip(row, row.tool, options.resolveMessage);
      if (openGroup) {
        openGroup.calls.push(chip);
      } else {
        openGroup = {
          id: `nexus-tools:${chip.id}`,
          kind: "tool_call_group",
          calls: [chip],
        };
        rows.push(openGroup);
      }
      if (row.recordedTurnEnded || row.liveTurnEnded) openGroup.turnEnded = true;
      continue;
    }
    openGroup = null;
    if (
      options.mode === "session" &&
      !row.mine &&
      !row.tool &&
      !row.evidence &&
      !row.channel &&
      row.authorKind.trim().toLowerCase() === "codex"
    ) {
      const split = splitCodexAcpCompactionBody(row.body);
      if (split && split.length > 0) {
        const textSegments = split.filter((seg) => seg.kind === "text");
        for (const seg of split) {
          if (seg.kind === "compaction") {
            const prev = rows[rows.length - 1];
            if (prev?.kind === "message" && prev.renderKind === NEXUS_COMPACTION_KIND) {
              continue;
            }
            const compRow: NexusConversationRow = {
              ...row,
              key: split.length === 1 ? row.key : `${row.key}:compaction:${seg.index}`,
              body: "",
              channel: "compaction",
              compaction: {
                operationId: `legacy-codex-acp:${row.key}:${seg.index}`,
                phase: "ended",
                source: "codex-acp",
                trigger: "auto",
                ...(typeof row.when === "number" && Number.isFinite(row.when) && row.when > 0
                  ? { endedAt: row.when }
                  : {}),
              },
            };
            const compMsg = toChatMessage(compRow, options.mode, options.target);
            messages.push(compMsg);
            rows.push({
              ...compMsg,
              kind: "message" as const,
              renderKind: NEXUS_COMPACTION_KIND,
              ...(options.readOnly
                ? { metadata: { ...compMsg.metadata, readOnly: true } }
                : {}),
            });
            continue;
          }
          const textRow: NexusConversationRow = {
            ...row,
            key: textSegments.length === 1 ? row.key : `${row.key}:text:${seg.index}`,
            body: seg.body,
            summary: summarizeBody(seg.body),
          };
          const textMsg = toChatMessage(textRow, options.mode, options.target);
          messages.push(textMsg);
          rows.push({
            ...textMsg,
            kind: "message" as const,
            ...(options.readOnly
              ? { metadata: { ...textMsg.metadata, readOnly: true } }
              : {}),
          });
        }
        continue;
      }
    }
    const controlCommand =
      options.mode === "session" &&
      row.mine &&
      !row.tool &&
      !row.evidence &&
      !row.channel
        ? parseControlSlashCommand(row.body)
        : null;
    const effectiveRow: NexusConversationRow = controlCommand
      ? {
          ...row,
          channel: "command",
          slashCommand: {
            command: controlCommand.command,
            ...(controlCommand.args ? { args: controlCommand.args } : {}),
            phase: "sent",
          },
        }
      : row;
    const discussion =
      !personal &&
      !effectiveRow.evidence &&
      effectiveRow.channel !== "reasoning" &&
      effectiveRow.channel !== "compaction" &&
      effectiveRow.channel !== "command"
        ? parseTaskDiscussion(effectiveRow.body)
        : null;
    const message = toChatMessage(
      discussion
        ? { ...effectiveRow, body: discussion.content, summary: summarizeBody(discussion.content) }
        : effectiveRow,
      options.mode,
      options.target,
    );
    if (discussion) {
      // Task, decision, and file discussions each carry their own metadata key
      // so no reader ever mistakes one subject kind for another.
      const extras = discussionExtras(discussion);
      const place = isFileDiscussion(discussion)
        ? {
            fileDiscussion: {
              fileKind: discussion.fileKind,
              threadRef: discussion.threadRef,
              sender: row.author,
              ...(discussion.at ? { at: discussion.at } : {}),
              ...(discussion.filePath ? { filePath: discussion.filePath } : {}),
              ...(discussion.fileName ? { fileName: discussion.fileName } : {}),
              ...(discussion.link ? { link: discussion.link } : {}),
              ...(discussion.lines ? { lines: discussion.lines } : {}),
              ...(discussion.markLabel ? { markLabel: discussion.markLabel } : {}),
              ...(discussion.drifted ? { drifted: true } : {}),
              ...extras,
            },
          }
        : isDecisionDiscussion(discussion)
          ? { decisionDiscussion: { decisionRef: discussion.decisionRef, threadRef: discussion.threadRef, sender: row.author, ...extras } }
          : { taskDiscussion: { taskRef: discussion.taskRef, threadRef: discussion.threadRef, sender: row.author, ...extras } };
      const projected = {
        ...message, renderKind: NEXUS_SIGNAL_KIND,
        metadata: { ...message.metadata, ...place, ...(discussion.quiet ? {} : { sourceText: effectiveRow.body }) },
      };
      messages.push(projected);
      rows.push({ ...projected, kind: "message" });
      continue;
    }
    messages.push(message);
    // Threads and DM threads keep the channel renderer. In SESSION lanes the
    // turns Nexus delivered were drawn as inbox traces above; any other row
    // that merely mentions a <nexus …> tag (prose, a code block, a quote, the
    // agent's own text) stays whole as typed. Input rows that are wholly one
    // supported harness notice get the notice tile (presentation only, never
    // authority).
    const markedSystemNotice =
      options.mode === "session" &&
      effectiveRow.mine &&
      !effectiveRow.evidence &&
      !effectiveRow.channel &&
      !parseHarnessNotice(effectiveRow.body)
        ? classifyMarkedSystemRow(effectiveRow.body, effectiveRow)
        : null;
    const systemNotice =
      markedSystemNotice ??
      (options.mode === "session" &&
      effectiveRow.mine &&
      !personal && !hasOperatorClientMessageId(effectiveRow.clientMessageId) &&
      !effectiveRow.evidence &&
      !effectiveRow.channel &&
      !parseHarnessNotice(effectiveRow.body)
        ? parseInjectedSystemNotice(effectiveRow.body)
        : null);
    const renderKind =
      effectiveRow.evidence
        ? NEXUS_RECORDING_EVIDENCE_KIND
        : effectiveRow.channel === "compaction"
          ? NEXUS_COMPACTION_KIND
          : effectiveRow.channel === "command"
            ? NEXUS_SLASH_COMMAND_KIND
            : effectiveRow.channel === "reasoning" && !effectiveRow.mine
              ? "provider_reasoning"
              : options.mode === "thread" || options.mode === "dm"
                ? NEXUS_CHANNEL_MESSAGE_KIND
                : effectiveRow.mine && !personal && parseHarnessNotice(effectiveRow.body)
                  ? NEXUS_HARNESS_NOTICE_KIND
                  : systemNotice
                    ? NEXUS_SYSTEM_NOTICE_KIND
                    : null;
    // Drawn without the envelope it came in; what came can still be opened.
    const sourceText = input !== sourceRow ? sourceRow.body : null;
    const rowMetadata =
      systemNotice || options.readOnly || sourceText
        ? {
            ...message.metadata,
            ...(sourceText ? { sourceText } : {}),
            ...(systemNotice
              ? {
                  systemNoticeSender: systemNotice.sender,
                  systemNoticeKind: systemNotice.kind,
                  ...(markedSystemNotice
                    ? {
                        systemNoticeJobKind: markedSystemNotice.jobKind,
                        ...(effectiveRow.turnOrigin ? { turnOrigin: effectiveRow.turnOrigin } : {}),
                        ...(effectiveRow.isMeta === true ? { isMeta: true } : {}),
                        ...(effectiveRow.wakeupSource ? { wakeupSource: effectiveRow.wakeupSource } : {}),
                      }
                    : {}),
                }
              : {}),
            ...(options.readOnly ? { readOnly: true } : {}),
          }
        : undefined;
    if (effectiveRow.mine && !systemNotice && renderKind !== NEXUS_HARNESS_NOTICE_KIND) working = false;
    rows.push({
      ...message,
      ...(systemNotice ? { role: "system" as const } : {}),
      kind: "message" as const,
      ...(renderKind ? { renderKind } : {}),
      ...(rowMetadata ? { metadata: rowMetadata } : {}),
    });
  }
  // Preserve transport boundaries for the transcript. The chat groups work across them.
  for (const mark of marks) {
    const next = mark.delivery ? rows[mark.before] : undefined;
    if (!next) continue;
    if (next.kind === "message") rows[mark.before] = { ...next, metadata: { ...next.metadata, startsTurn: true } };
    else if (next.kind === "tool_call_group") next.startsTurn = true;
  }
  if (options.landings) {
    // A delivery lands on the first message row drawn after it (its own
    // typed text, or the next message), else the last one drawn before it.
    // Message rows carry the row marker the conversation can find.
    for (const mark of marks) {
      if (!mark.delivery) continue;
      let landing: string | undefined;
      for (let index = mark.before; landing === undefined && index < rows.length; index += 1) {
        const candidate = rows[index]!;
        if (candidate.kind === "message" && candidate.renderKind !== NEXUS_HISTORY_GAP_KIND) landing = candidate.id;
      }
      for (let index = mark.before - 1; landing === undefined && index >= 0; index -= 1) {
        const candidate = rows[index]!;
        if (candidate.kind === "message" && candidate.renderKind !== NEXUS_HISTORY_GAP_KIND) landing = candidate.id;
      }
      if (landing) options.landings.set(mark.key, landing);
    }
  }
  // Thread transcripts open with the channel intro hero (#39) — a plugin
  // render kind, sorted strictly before the earliest real message.
  if (options.mode === "thread") {
    const firstWhen = options.rows.find(row => !isRecordingRow(row))?.when ?? 1;
    rows.unshift({
      id: `nexus-intro:${options.target}`,
      role: "assistant",
      content: "",
      timestamp: firstWhen - 1,
      kind: "message" as const,
      renderKind: NEXUS_CHANNEL_INTRO_KIND,
      metadata: {
        channel: options.target,
        ...(options.readOnly ? { readOnly: true } : {}),
        source: "nexus",
        ...(options.membersCount ? { membersCount: options.membersCount } : {}),
      },
    });
  }
  const tryCompact = (text: string, attachments: ChatInput["attachments"]) => {
    if (!options.onCompact) return false;
    const command = parseCompactCommand(text);
    if (!command) return false;
    if (attachments?.length) {
      const reason = "Remove the attachment to compact";
      options.onCompactRefused?.(text, reason);
      throw new Error(reason);
    }
    options.onCompact(text, command);
    return true;
  };
  return options.chatPlane.buildConversation({
    identity: {
      ...identity,
      scope: "primary",
      presentation: options.mode === "session" ? "conversation" : "thread",
      messageAction: options.mode === "thread" ? "reply" : "quote",
    },
    transcript: {
      messages,
      rows,
      ...(options.pagination ? { pagination: options.pagination } : {}),
      ...(options.loadFullBlock ? { loadFullBlock: options.loadFullBlock } : {}),
      ...(options.onVisibleTurnIdsChange
        ? { onVisibleTurnIdsChange: options.onVisibleTurnIdsChange }
        : {}),
    },
    composer: {
      readonly: options.readOnly,
      placeholder:
        options.placeholderOverride ??
        composerPlaceholder(options.mode, options.target, options.inFlight),
      inFlight: options.inFlight,
      ...(options.retryOutgoing ? { retryOutgoing: options.retryOutgoing } : {}),
      ...(options.dismissOutgoing ? { dismissOutgoing: options.dismissOutgoing } : {}),
      // Default busy native_steer sessions (e.g. Codex app-server) to immediate
      // steer instead of holding in the durable queue until turn end.
      ...(options.mode === "session" && options.redirectMode !== "native_steer"
        ? { defaultSubmitMode: "submit" as const }
        : {}),
      // A session prompt carries its clientMessageId end to end: the phone
      // transport queues it in order while the link reconnects.
      ...(options.mode === "session" ? { queuesWhileReconnecting: true } : {}),
      ...(options.mode === "session" && options.workingDirectory
        ? { workingDirectory: options.workingDirectory }
        : {}),
      ...(options.mode === "session" && options.runtimeMode
        ? { runtimeMode: options.runtimeMode }
        : {}),
      ...(options.mode === "session" && options.terminalDoor
        ? { terminalDoor: options.terminalDoor }
        : {}),
      ...(options.mode === "session" && options.compactAction
        ? { compactAction: options.compactAction }
        : {}),
      ...(options.mode === "session" && options.inspectBrief
        ? { inspectBrief: options.inspectBrief }
        : {}),
      ...(options.mode === "session" && options.inspectBriefUnavailableReason
        ? { inspectBriefUnavailableReason: options.inspectBriefUnavailableReason }
        : {}),
      ...(options.mode === "session" && options.projectScope
        ? { projectScope: options.projectScope }
        : {}),
      ...(options.mode === "thread" && options.channelFooter
        ? { channelFooter: options.channelFooter }
        : {}),
      ...(options.prepareSubmit
        ? { prepareSubmit: options.prepareSubmit }
        : {}),
      submit: async (input) => {
        if (tryCompact(input.text, input.attachments)) return;
        const body = formatNexusAttachmentBody(input.text.trim(), input.attachments);
        if (body) {
          const authored = input.mentionText ?? input.text;
          if (input.voiceContext) {
            await options.onSubmit(body, input.clientMessageId, input.sourceKey,
              options.mode !== "session" && authored.includes("@") ? authored : undefined, input.voiceContext);
          } else if (options.mode !== "session" && authored.includes("@")) {
            await options.onSubmit(body, input.clientMessageId, input.sourceKey, authored);
          } else if (input.sourceKey) {
            // Answers bound to a source visit go only to that source.
            await options.onSubmit(body, input.clientMessageId, input.sourceKey);
          } else if (input.clientMessageId) {
            await options.onSubmit(body, input.clientMessageId);
          } else {
            await options.onSubmit(body);
          }
        }
      },
      ...(options.onSteer
        ? {
            steer: async (input: ChatInput) => {
              if (tryCompact(input.text, input.attachments)) return;
              const body = formatNexusAttachmentBody(input.text.trim(), input.attachments);
              if (body) await options.onSteer!(body);
            },
          }
        : {}),
      ...(options.onStop ? { stop: options.onStop } : {}),
      ...(options.redirectMode ? { redirectMode: options.redirectMode } : {}),
    },
    ...(options.backgroundWorkActive
      ? { lifecycle: { backgroundWorkActive: true } }
      : {}),
    addOns: {
      unavailableReason: "nexus conversations carry no session add-ons",
      attachments: options.attachmentsUnavailable ? {
        available: false, reason: options.attachmentsUnavailable,
      } : {
        available: true,
        kinds: ["image", "file"],
      },
      ...(options.queue ? { queue: options.queue } : {}),
      ...(options.mode === "session" && options.commands ? { commands: options.commands } : {}),
      ...(options.mode === "session" && options.controlRequests ? { controlRequests: options.controlRequests } : {}),
      // Thread mode only: the posting-identity chip is Nexus chrome.
      // Exact-session model state uses the generic profile seat and cannot
      // appear on thread/DM lanes.
      custom:
        options.mode === "thread"
          ? [
              {
                id: "nexus-identity",
                label: `posting as ${options.operatorName}`,
                capability: { available: true },
              },
            ]
          : [],
      profile: options.mode === "session" ? options.profile : undefined,
      ...(options.mode === "session" && options.telemetry ? { telemetry: options.telemetry } : {}),
      ...(options.mode === "session" && options.subagents ? { subagents: options.subagents } : {}),
      ...(options.mode === "session" && options.history ? { history: options.history } : {}),
    },
  });
}

/** Stands for a model that nobody has named yet. */
export const LOADING_MODEL = "Loading model…";

export function createNexusSessionModelProfile(options: {
  snapshot: SessionModelSnapshot;
  runtimeSnapshot?: RuntimeSnapshotState | null;
  /** Read the current runtime snapshot at activation time (e.g. a menu held
   * open across a runtime health transition). Falls back to `runtimeSnapshot`. */
  readRuntimeSnapshot?(): RuntimeSnapshotState | null | undefined;
  refreshCatalog(): Promise<SessionModelSnapshot>;
  readSnapshot(): SessionModelSnapshot;
  setDesired(selection: DesiredSessionModelSelection): boolean;
  configureNative?(choice: NativeChoice, effort?: string): Promise<void>;
  dismissSelectionError?(id: number): void;
  /** Set a non-model session option such as an ACP thought level or mode.
   * The rendered offer travels with the pick so admission can refuse it
   * once the runtime, revision or offered values have changed. */
  configureOption?(offer: NativeConfigOption, value: string): Promise<void>;
  /** Display name of the agent program, such as "Claude Code". */
  programLabel?: string;
  /** Display only during launch, before any session model is known. */
  fallbackProgram?: string;
  retryMissingModels?: boolean;
  programModels?: readonly { id: string; name: string }[];
  holdChoice?: (id: string, label: string) => void;
  heldLabel?: string;
}): NexusSessionModelProfile {
  // The model report is display evidence, not a catalog or native apply ack.
  // Omitted preserves the legacy applied-ack path; null means no live report.
  const readRuntimeSnapshot = () =>
    options.readRuntimeSnapshot ? options.readRuntimeSnapshot() : options.runtimeSnapshot;
  const catalogEvidence = options.snapshot.acpCatalog;
  const catalog = options.snapshot.acpCatalog;
  const catalogCurrent = Boolean(catalog && catalogRuntimeCurrent(catalog.runtimeId, options.runtimeSnapshot));
  const nativeReport = catalogEvidence && catalogCurrent ? catalogEvidence.reported : null;
  const runtimeReport = composerReportedModel(options.runtimeSnapshot);
  const preferNativeConfiguration = nativeReport?.kind === "configured" && (
    runtimeReport?.description !== "configured"
    || (nativeReport.source === "antigravity.native.model_footer"
      && nativeReport.observedAt > (runtimeReport?.observedAt ?? -Infinity))
  );
  const catalogReport = nativeReport ? {
    modelId: nativeReport.modelId, description: nativeReport.kind === "responseReported" ? "response" : "configured",
    brand: undefined,
    title: (label: string) => nativeReport.kind === "responseReported" ? `Running ${label} (response-reported).` : `Configured ${label}.`,
  } : null;
  const reported = preferNativeConfiguration ? catalogReport : runtimeReport ?? catalogReport;
  const configured = catalog && catalogCurrent ? catalog.current : null;
  const receipt = options.runtimeSnapshot === undefined ? options.snapshot.reportedActive : null;
  const activeId = reported?.modelId ?? configured?.id ?? receipt?.modelId;
  const reportCatalog = reported && catalog && catalogCurrent
    && (nativeReport || options.runtimeSnapshot?.runtime?.runtimeId === catalog.runtimeId)
    ? catalog : undefined;
  const matchesConfigured = configured && configured.id === activeId && (!reported || !!reportCatalog);
  const effort = matchesConfigured ? catalog?.effort : null;
  const desired = options.snapshot.desired;
  const julyCatalog = options.snapshot.catalog;
  const julyCatalogCurrent = Boolean(julyCatalog && catalogRuntimeCurrent(julyCatalog.runtimeId, options.runtimeSnapshot));
  const nativeRequest = options.snapshot.nativeSwitch;
  // Until the program confirms a change, it is shown as one: never as the model in use.
  // A failed or uncertain outcome falls back to independently known values.
  const pendingChoice = nativeRequest?.status === "sending" || nativeRequest?.status === "pending"
    ? nativeRequest : undefined;
  const nativeBusy = nativeRequest && !nativeSwitchSettled(nativeRequest.status);
  const nativeChoiceLabel = pendingChoice &&
    // lens-id-allow: model identifier recognized by users
    (pendingChoice.modelLabel ?? catalog?.displayModels.find(value => value.id === pendingChoice.modelId)?.label ?? pendingChoice.modelId);
  const chosenEffortLabel = pendingChoice?.effort ? formatEffortLabel(pendingChoice.effort) : null;
  const change = nativeRequest?.effort && nativeRequest.modelId === activeId
    ? "Effort change" : "Model change";
  const failure = nativeRequest?.status === "not-sent"
    ? nativeRequest.failureReason === "catalog_changed"
      ? "Catalog changed. Reopen the picker and choose again."
      : change + " not sent. Reopen the picker to try again."
    : nativeRequest?.status === "rejected"
      ? nativeRequest.failureReason === "model_not_found"
        ? catalog?.backend === "headed"
          ? "Model not found. Restart the agent to refresh its models or choose another."
          : "Model not found. Choose another model."
        : change + " rejected by the agent."
      : nativeRequest?.status === "unknown"
        ? nativeRequest.failureReason === "gateway_off" ? PHONE_GATEWAY_OFF : change + " unconfirmed."
        : undefined;
  const configureNative = options.configureNative;
  const configureNativeWithFeedback = configureNative && (async (choice: NativeChoice, effort?: string) => {
    try {
      await configureNative(choice, effort);
    } catch (error) {
      if (!(error instanceof NativeModelSwitchOutcomeError)) throw error;
      // The exact-session store owns inline feedback, including late daemon facts.
      // A retired request must not put an error on its replacement.
      logInteraction("nexus", "model.change:outcome", { status: error.status ?? "unknown" });
    }
  });
  const nativeSelectable = Boolean(options.configureNative && catalogCurrent && catalog?.choices.length);
  const julySelectable = Boolean(julyCatalogCurrent && julyCatalog?.availability === "selectable");
  const provisional = options.holdChoice && !catalog?.choices.length && !julyCatalog?.models?.length &&
    options.snapshot.catalogError !== INVALID_SESSION_MODEL_CATALOG
    ? options.programModels?.map(({ id, name }) => ({
      provider: id, available: true, models: [{ id, model: id, label: name, catalogOffer: "program:" + id }],
    })) : undefined;
  const readOnly = Boolean(nativeBusy) || (!julySelectable && !nativeSelectable && !provisional?.length);
  const canRefresh = options.retryMissingModels && !nativeBusy && !catalog?.choices.length && !julyCatalog?.models?.length;
  const unhealthyReason = runtimeUnhealthyReason(catalog?.runtimeId ?? julyCatalog?.runtimeId, options.runtimeSnapshot);
  const catalogError = options.snapshot.catalogError;
  // Only an invalid catalog earns the chip warning. A failed read (transport,
  // 502, no ACP state) keeps the last good catalog and says nothing: Lens shows
  // the reported model or "Model not reported" instead.
  const catalogInvalid = catalogError === INVALID_SESSION_MODEL_CATALOG;
  const catalogWarning = !catalogInvalid || pendingChoice
    ? undefined
    : "The session returned an invalid model catalog.";
  const binding = options.runtimeSnapshot?.report.binding;
  const boundCatalog = julyCatalog && binding?.runtimeId === julyCatalog.runtimeId
    && binding.agentId === julyCatalog.agentId && catalogRuntimeCurrent(julyCatalog.runtimeId, options.runtimeSnapshot)
    ? julyCatalog : null;
  const receiptCatalog = julyCatalog && receipt?.runtimeId === julyCatalog.runtimeId
    && receipt.catalogRevision === julyCatalog.catalogRevision && receipt.adapterGeneration === julyCatalog.adapterGeneration
    ? julyCatalog : null;
  const agyResponseChoice = reported && reportCatalog?.backend === "headed"
    ? reportCatalog.choices.find(choice =>
        choice.efforts?.some(level => reported.modelId === `${choice.id}-${level}`))
    : undefined;
  const headedMatch = catalog && catalogCurrent && catalog.backend === "headed"
    ? resolveHeadedActiveChoice(catalog, activeId ?? null)
    : null;
  const runningLabel = catalog?.backend === "headed" && activeId ? claudeVersionLabel(activeId) : undefined;
  const currentLabel = runningLabel ?? (reported
    ? reportCatalog?.displayModels.find(model => model.id === reported.modelId)?.label
      ?? (agyResponseChoice ? agyResponseChoice.label : undefined)
      ?? headedMatch?.choice.label
      ?? julyModelLabel(boundCatalog, reported.modelId)
    : configured?.label ?? (receipt && julyModelLabel(receiptCatalog, receipt.modelId)));
  // Desired state carries the catalog revision but no runtime or adapter identity.
  const desiredCatalog = boundCatalog ?? receiptCatalog;
  const desiredLabel = desired && julyModelLabel(
    desired.catalogRevision === desiredCatalog?.catalogRevision ? desiredCatalog : null, desired.modelId,
  );
  const fallback = !activeId && !desired ? options.fallbackProgram : undefined;
  let currentTitle: string;
  if (reported && currentLabel) currentTitle = reported.title(currentLabel);
  else if (configured) currentTitle = `Configured ${configured.label}.`;
  else if (currentLabel) currentTitle = `Acknowledged ${currentLabel}.`;
  else if (desired) currentTitle = "No model is reported as running.";
  else if (fallback) currentTitle = fallback + ".";
  else currentTitle = readOnly ? "No model reported." : "No model selected.";
  if (reported && configured && reported.modelId !== configured.id) currentTitle += ` Configured ${configured.label} for the next turn.`;
  if (effort) currentTitle += ` Configured effort is ${effort.label}.`;
  const headedEffort = !effort && headedMatch?.effort ? headedMatch.effort
    : !effort && catalog?.backend === "headed" && catalog.reported?.effort
      && catalog.reported.modelId === activeId ? catalog.reported.effort : undefined;
  if (headedEffort) currentTitle += ` Effort is ${formatEffortLabel(headedEffort)}.`;
  const retryChoice = nativeRequest && catalogCurrent && !catalogInvalid && configureNativeWithFeedback &&
    nativeSwitchSettled(nativeRequest.status) && !nativeRequest.failureReason
    ? catalog?.choices.find(choice => choice.id === nativeRequest.modelId &&
        choice.configId === nativeRequest.configId &&
        (!nativeRequest.effort || choice.efforts?.includes(nativeRequest.effort))) : undefined;
  const selectionError = nativeRequest?.feedbackDismissed ? undefined
    : nativeRequest?.status === "unchanged" && currentLabel
      ? "Still on " + [currentLabel, effort?.label ?? (headedEffort && formatEffortLabel(headedEffort))].filter(Boolean).join(" · ") + "."
      : failure;
  const selectedNative = [nativeChoiceLabel, chosenEffortLabel].filter(Boolean).join(" · ");
  const selectedTitle = selectedNative ? `Changing to ${selectedNative}. `
    : desiredLabel ? `Selected ${desiredLabel} for the next turn. ` : "";
  const julyUnsupportedReason =
    julyCatalogCurrent && julyCatalog?.availability === "unsupported"
      ? julyCatalog.reason?.message?.trim()
        ? `Model switching is not supported for this session: ${julyCatalog.reason.message.trim()}`
        : "Model switching is not supported for this session."
      : julyCatalogCurrent && julyCatalog?.availability === "unavailable"
        ? julyCatalog.reason?.message?.trim()
          ? `Model switching is currently unavailable: ${julyCatalog.reason.message.trim()}`
          : "Model switching is currently unavailable."
        : undefined;
  let actionTitle: string;
  if (catalogWarning) actionTitle = catalogWarning;
  else if (pendingChoice) actionTitle = "";
  else if (canRefresh) actionTitle = "Open to check for models again.";
  else if (!catalog && !julyCatalog) actionTitle = "Awaiting the session model catalog.";
  else if (readOnly) actionTitle = unhealthyReason ?? catalog?.readOnlyReason ?? julyUnsupportedReason ?? "Model selection is read-only in Lens.";
  else actionTitle = currentLabel || desired ? "Click to switch model." : "Click to pick one.";
  const refresh = async () => {
    await options.refreshCatalog();
  };
  const liveModelGroups = catalogInvalid
    ? undefined
    : snapshotModelGroups(options.snapshot, Boolean(options.configureNative), options.runtimeSnapshot, activeId);
  return {
    presentation: {
      label: options.heldLabel ? `Waiting for ${options.heldLabel}` : nativeChoiceLabel ? `Changing to ${nativeChoiceLabel}` : desiredLabel ?? currentLabel ?? fallback,
      ...(fallback === LOADING_MODEL && !nativeChoiceLabel && !desiredLabel && !currentLabel ? { pending: true } : {}),
      ...(pendingChoice && !pendingChoice.configId ? { effortLabel: chosenEffortLabel } : {}),
      title: `${selectedTitle}${currentTitle}${actionTitle ? ` ${actionTitle}` : ""}`,
      readOnly,
      ...(catalogWarning && { catalogWarning }),
      ...(selectionError && nativeRequest && {
        selectionError, selectionErrorId: nativeRequest.id, selectionErrorStatus: nativeRequest.status,
        dismissSelectionError: () => options.dismissSelectionError?.(nativeRequest.id),
        ...(retryChoice && configureNativeWithFeedback && {
          retrySelection: async () => {
            const live = options.readSnapshot();
            if (live.nativeSwitch?.id !== nativeRequest.id || live.acpCatalog !== catalog) return;
            await configureNativeWithFeedback(retryChoice, nativeRequest.effort);
          },
        }),
      }),
      ...(readOnly && {
        readOnlyReason: nativeBusy ? "Model selection is read-only in Lens."
          : unhealthyReason ?? catalog?.readOnlyReason ?? julyUnsupportedReason ??
            (canRefresh ? "The agent has not supplied its model list yet. Reopen to check again." : fallback ? "This chat has not said which models it offers." : "Model selection is read-only in Lens."),
        // A chat that has just opened keeps the picker of the page it came from.
        ...((fallback || canRefresh) && { explains: true }),
      }),
    },
    ...(catalog && catalogCurrent && !catalogInvalid ? {
      modelOptions: sessionModelOptions({
        catalog,
        modelId: catalog.backend === "headed" ? activeId ?? null : configured?.id ?? activeId ?? null,
        observedEffort: headedMatch?.effort ?? undefined,
        busyReason: nativeBusy ? "Model options are read-only in Lens." : undefined,
        isRuntimeCurrent: () => catalogRuntimeCurrent(catalog.runtimeId, readRuntimeSnapshot()),
        configureNative: configureNativeWithFeedback,
        configureOption: options.configureOption,
        programLabel: options.programLabel,
      }),
    } : {}),
    activeModel: activeId
      ? { provider: activeId, reasoningEffort: profileEffort(effort?.id ?? headedEffort) }
      : null,
    ...(headedMatch ? { activeChoiceId: headedMatch.choice.id } : {}),
    ...(reported ? {
      activeModelDescription: effort ? `${reported.description} · configured effort is ${effort.label}` : reported.description,
      activeModelBrand: reported.brand,
    } : configured ? {
      activeModelDescription: [configured.label, "configured", effort?.label].filter(Boolean).join(" · "),
    } : {}),
    desiredModel: desired
      ? { provider: desired.modelId, reasoningEffort: "auto" }
      : null,
    activeProfile: null,
    apiMode: "stream",
    modelGroups: provisional?.length ? provisional : liveModelGroups,
    listModelGroups: async () => {
      const snapshot = await options.refreshCatalog();
      const groups = snapshot.catalogError === INVALID_SESSION_MODEL_CATALOG
        ? undefined
        : snapshotModelGroups(snapshot, Boolean(options.configureNative), readRuntimeSnapshot(), activeId);
      if (!groups?.length && provisional?.length && snapshot.catalogError !== INVALID_SESSION_MODEL_CATALOG) return provisional;
      if (snapshot.catalogError && !groups?.length) throw new Error(snapshot.catalogError);
      return groups ?? [];
    },
    refreshProfiles: refresh,
    setApiMode() {
      throw new Error("Nexus session model routing does not change API mode");
    },
    setModel(selection) {
      const offered = provisional?.find(group => group.provider === selection.provider);
      if (offered && selection.catalogOffer === "program:" + selection.provider && options.holdChoice) {
        options.holdChoice(selection.provider, offered.models[0]!.label);
        return;
      }
      const snapshot = options.readSnapshot();
      const currentRuntime = readRuntimeSnapshot();
      if (snapshot.acpCatalog && configureNativeWithFeedback) {
        if (!catalogRuntimeCurrent(snapshot.acpCatalog.runtimeId, currentRuntime)) {
          throw new Error("Model switching requires a live agent runtime");
        }
        const choice = typeof selection.catalogOffer === "string"
          ? snapshot.acpCatalog.choices.find(value => value.id === selection.provider && value.offerKey === selection.catalogOffer) : undefined;
        if (!choice) throw Object.assign(new Error("This model is no longer offered by the exact session"),
          { selectionFailure: "offer_changed" });
        const effortVetoed =
          choice.effortAvailability === "unavailable"
          || choice.effortAvailability === "unsupported"
          || snapshot.acpCatalog.effortAvailability === "unavailable"
          || snapshot.acpCatalog.effortAvailability === "unsupported";
        const effort = !effortVetoed && choice.efforts?.includes(selection.reasoningEffort)
          ? selection.reasoningEffort
          : undefined;
        return configureNativeWithFeedback(choice, effort);
      }
      const catalog = snapshot.catalog;
      if (
        catalog?.availability !== "selectable" ||
        !catalogRuntimeCurrent(catalog.runtimeId, currentRuntime) ||
        !catalog.models?.some((model) => model.id === selection.provider)
      ) {
        throw new Error(
          "Nexus session model selection requires the current exact-session catalog",
        );
      }
      if (
        !options.setDesired({
          catalogRevision: catalog.catalogRevision,
          modelId: selection.provider,
        })
      ) {
        throw new Error("Nexus session model selection became stale");
      }
    },
    switchProfile() {
      throw new Error("Nexus session model routing has no profile authority");
    },
  };
}


/** The current model's options: headed per-model efforts, or ACP config selects. */
export function sessionModelOptions(input: {
  catalog: AcpModelCatalog;
  modelId: string | null;
  observedEffort?: string;
  busyReason?: string;
  isRuntimeCurrent?(): boolean;
  configureNative?(choice: NativeChoice, effort?: string): Promise<void>;
  configureOption?(offer: NativeConfigOption, value: string): Promise<void>;
  programLabel?: string;
}): ChatModelOptions {
  const { catalog, modelId, observedEffort, busyReason } = input;
  const bindingKey = catalog.bindingKey;
  const headedResolved = catalog.backend === "headed" ? resolveHeadedActiveChoice(catalog, modelId) : null;
  const modelLabel = headedResolved?.choice.label
    // lens-id-allow: model identifier recognized by users
    ?? (modelId ? catalog.displayModels.find(model => model.id === modelId)?.label ?? modelId : undefined);
  const controls: ChatModelOptionControl[] = [];
  let reasoningUnavailableReason: string | undefined;
  if (catalog.backend === "headed") {
    const resolved = headedResolved;
    const choice = resolved?.choice;
    const efforts = choice?.efforts ?? [];
    const configureNative = input.configureNative;
    const effectiveAvailability =
      choice?.effortAvailability === "unavailable" || choice?.effortAvailability === "unsupported"
        ? choice.effortAvailability
        : catalog.effortAvailability === "unavailable" || catalog.effortAvailability === "unsupported"
          ? catalog.effortAvailability
          : choice?.effortAvailability ?? catalog.effortAvailability;
    if (effectiveAvailability === "unsupported") {
      reasoningUnavailableReason =
        catalog.effortReason ?? `${modelLabel ?? input.programLabel ?? "This model"} doesn't support effort levels.`;
    } else if (effectiveAvailability === "unavailable") {
      reasoningUnavailableReason =
        catalog.effortReason ?? `Effort levels are unavailable for ${modelLabel ?? input.programLabel ?? "this session"} right now.`;
    } else if (choice && efforts.length > 0 && configureNative) {
      const current = observedEffort ?? resolved?.effort ?? null;
      controls.push({
        id: "effort", label: "Reasoning", role: "reasoning",
        ...(choice.offerKey ? { offerKey: choice.offerKey } : {}),
        ...(bindingKey ? { bindingKey } : {}),
        current: current && efforts.includes(current) ? current : null,
        choices: efforts.map(id => ({ id, label: formatEffortLabel(id) })),
        ...(busyReason ? { disabledReason: busyReason } : {}),
        select: (effort) => {
          if (input.isRuntimeCurrent && !input.isRuntimeCurrent()) {
            throw new Error("Model switching requires a live agent runtime");
          }
          return configureNative(choice, effort);
        },
      });
    } else if (catalog.choices.length > 0 && catalog.choices.every(value => !value.efforts?.length)) {
      reasoningUnavailableReason = `${input.programLabel ?? "This agent"} doesn't tell Lens its effort levels, so effort can't be set from here yet.`;
    } else if (!choice) {
      reasoningUnavailableReason = modelLabel
        ? `Lens can't set effort for ${modelLabel}. Pick a listed model first.`
        : "Effort levels appear once the agent reports its model.";
    } else {
      reasoningUnavailableReason = `${modelLabel ?? "This model"} has no effort levels.`;
    }
  } else if (catalog.backend === "acp") {
    for (const option of catalog.options) {
      const configureOption = input.configureOption;
      const disabledReason = !option.writable || !configureOption
        ? "This agent doesn't let Lens change it."
        : busyReason;
      controls.push({
        id: option.configId,
        label: option.label,
        ...(option.role ? { role: option.role } : {}),
        ...(option.offerKey ? { offerKey: option.offerKey } : {}),
        ...(bindingKey ? { bindingKey } : {}),
        current: option.current?.id ?? null,
        choices: option.values.map(value => ({
          id: value.id, label: value.label, ...(value.description ? { description: value.description } : {}),
        })),
        ...(disabledReason ? { disabledReason } : {}),
        select: (value) => {
          if (!configureOption) throw new Error("This agent doesn't let Lens change it.");
          if (input.isRuntimeCurrent && !input.isRuntimeCurrent()) {
            throw new Error("Changing this option requires a live agent runtime");
          }
          return configureOption(option, value);
        },
      });
    }
    if (!controls.some(control => control.role === "reasoning")) {
      reasoningUnavailableReason = `${input.programLabel ?? "This agent"} doesn't offer effort levels.`;
    }
  } else {
    reasoningUnavailableReason = "This agent doesn't offer effort levels.";
  }
  return {
    ...(modelLabel ? { modelLabel } : {}),
    controls,
    ...(reasoningUnavailableReason ? { reasoningUnavailableReason } : {}),
  };
}

function julyModelLabel(catalog: SessionModelCatalog | null, id: string): string {
  return catalog?.models?.find(model => model.id === id)?.displayName ?? modelDisplayName(id);
}

function profileEffort(value: string | undefined): ReasoningEffort {
  switch (value) {
    case "none": case "minimal": case "low": case "medium": case "high": case "xhigh":
      return value;
    default:
      return "auto";
  }
}

function composerReportedModel(snapshot: RuntimeSnapshotState | null | undefined) {
  if (!snapshot || snapshot.phase !== "ready" || snapshot.closed || snapshot.report.invalid) return null;
  const runtime = snapshot.runtime;
  const binding = snapshot.report.binding;
  const report = runtime?.modelReport;
  if (!runtime || runtime.agentId !== binding.agentId || runtime.runtimeId !== binding.runtimeId
    || !runtime.active || !isLivePresence(runtime.presence) || runtime.stoppedAt != null || !report?.observerActive) return null;
  // prefer the harness's selected (`configured`) model over per-turn or per-response
  // fallback so auxiliary/side-call responses never override the selected model.
  for (const [slot, description, title] of [
    [report.configured, "configured", (label: string) => `Configured ${label}.`],
    [report.turnSelected, "turn selection", (label: string) => `Selected ${label} for this turn.`],
    [report.responseReported, "response", (label: string) => `Running ${label} (response-reported).`],
  ] as const) {
    if (slot.status === "observed") return {
      modelId: slot.observation.modelId,
      observedAt: slot.observation.nativeReportedAt ?? slot.observation.observedAt,
      description,
      title,
      brand: slot.observation.providerId ?? runtime.harness,
    };
  }
  return null;
}

function claudeVersionLabel(id: string): string | undefined {
  const match = /^claude-(opus|sonnet|haiku|fable)-(\d+)[.-](\d+)(?:-\d{8})?$/.exec(id);
  if (!match) return undefined;
  const family = match[1]!;
  return family.charAt(0).toUpperCase() + family.slice(1) + " " + match[2] + "." + match[3];
}

function snapshotModelGroups(
  snapshot: SessionModelSnapshot,
  configureNative: boolean,
  runtimeSnapshot: RuntimeSnapshotState | null | undefined,
  activeId?: string,
): ProviderGroup[] | undefined {
  const acpCatalog = configureNative ? snapshot.acpCatalog : null;
  const catalog = acpCatalog ?? snapshot.catalog;
  if (!catalog || !catalogRuntimeCurrent(catalog.runtimeId, runtimeSnapshot)) return undefined;
  if (acpCatalog) {
    const groups: ProviderGroup[] = acpCatalog.choices.map((choice) => {
      const version = choice.resolvedModelId;
      return {
        provider: choice.id,
        available: true,
        models: [{
          id: choice.id,
          label: choice.label,
          model: choice.id,
          catalogOffer: choice.offerKey,
          ...(version && version !== choice.id ? { version } : {}),
        }],
      };
    });
    if (activeId && acpCatalog.backend === "headed" && groups.length && !resolveHeadedActiveChoice(acpCatalog, activeId)) {
      const label = claudeVersionLabel(activeId);
      if (label) groups.unshift({
        provider: activeId,
        available: true,
        models: [{ id: activeId, model: activeId, label: label + ", running now" }],
      });
    }
    return groups;
  }
  return sessionModelGroups(snapshot.catalog);
}

function sessionModelGroups(
  catalog: SessionModelCatalog | null,
): ProviderGroup[] {
  if (catalog?.availability !== "selectable" || !catalog.models?.length) {
    return [];
  }
  const groups = new Map<string, ProviderGroup>();
  for (const descriptor of catalog.models) {
    const provider = descriptor.providerId?.trim() || descriptor.id;
    const group = groups.get(provider) ?? {
      provider,
      available: true,
      models: [],
    };
    group.models.push({
      id: descriptor.id,
      label: descriptor.displayName,
      model: descriptor.id,
    });
    groups.set(provider, group);
  }
  return [...groups.values()];
}

export function formatNexusAttachmentBody(
  text: string,
  attachments: readonly ChatMediaAttachment[] | null | undefined,
): string {
  const lines = text.trim() ? [text.trim()] : [];
  const refs = (attachments ?? [])
    .filter(
      (attachment) =>
        (attachment.media_kind === "image" || attachment.media_kind === "file") &&
        attachment.path,
    )
    .map((attachment) => {
      const label =
        attachment.label?.trim() ||
        fileNameFromPath(attachment.path) ||
        (attachment.media_kind === "file" ? "file" : "image");
      if (attachment.media_kind === "file") {
        const mimeType = attachment.mime_type?.trim() || "application/octet-stream";
        const sizeLabel =
          typeof attachment.bytes === "number" && attachment.bytes > 0
            ? formatAttachmentBytes(attachment.bytes)
            : null;
        return [
          `- ${label}: ${attachment.path}`,
          `  type: ${mimeType}`,
          sizeLabel ? `  size: ${sizeLabel}` : null,
        ].filter((line): line is string => Boolean(line));
      }
      return [
        `- ${label}: ${attachment.path}`,
        attachment.thumb_path ? `  thumbnail: ${attachment.thumb_path}` : null,
      ].filter((line): line is string => Boolean(line));
    });
  if (!refs.length) return lines.join("\n");
  if (lines.length) lines.push("");
  lines.push(NEXUS_ATTACHMENT_HEADER);
  for (const ref of refs) lines.push(...ref);
  return lines.join("\n");
}

function formatAttachmentBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return mb >= 10
      ? `${Math.round(mb)} MB`
      : `${mb.toFixed(1).replace(/\.0$/, "")} MB`;
  }
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function fileNameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  return normalized.split("/").filter(Boolean).pop() ?? path;
}

function composerPlaceholder(mode: ConversationMode, target: string, inFlight = false): string {
  if (mode === "session") {
    if (inFlight) return `Queue a follow-up for ${target}…`;
    return `Message ${target}…`;
  }
  if (mode === "dm") return `DM ${target}…`;
  return `Message # ${target}…`;
}

const SUMMARY_MAX_CHARS = 260;

/** Collapse whitespace runs and return up to 260 chars without scanning a
 * 512 KB body via a full-string regex on every projection pass. */
export function summarizeBody(body: string): string {
  let out = "";
  let inSpace = false;
  for (let i = 0; i < body.length && out.length < SUMMARY_MAX_CHARS; i += 1) {
    const ch = body.charCodeAt(i);
    // Fast-path ASCII whitespace; fall back to /\s/ only for non-ASCII chars.
    const isSpace =
      ch <= 0x20
        ? ch === 0x20 || ch === 0x0a || ch === 0x0d || ch === 0x09 || ch === 0x0c || ch === 0x0b
        : ch >= 0xa0 && /\s/.test(body[i]!);
    if (isSpace) {
      if (out.length > 0) inSpace = true;
      continue;
    }
    if (inSpace) {
      out += " ";
      inSpace = false;
      if (out.length >= SUMMARY_MAX_CHARS) break;
    }
    out += body[i]!;
  }
  return out;
}
