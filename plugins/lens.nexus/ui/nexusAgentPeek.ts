import { hasRecordedOperatorOrigin } from "./injectedSystemNotice";
import { programWords } from "./programWords";
// Live agent peek session bridge for Nexus @agent references.
// Projects real sessionStream rows, running tool calls, hookRequests, and
// exact-session prompt/open actions with zero fabricated state.
import { extractControlCommandPreview } from "@/ui/features/chat/controlRequestFormat";
import { decodePeekMessageText } from "@/ui/features/references/chips/peekMessageContent";
import type {
  AgentPeekLiveState,
  AgentPeekMessage,
  AgentPeekSession,
  AgentPeekSettledNotice,
  AgentPeekWaitingRequest,
} from "@/ui/features/references/references";
import type {
  HookRequestAnswer,
  HookRequestStore,
  HookSettlement,
  LaneHookRequest,
  RuleDispatchOutcome,
} from "./hookRequests";
import { remoteNodeOf, type NexusMember, type NexusStatus } from "./model";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import { selectObservedModelSlot } from "./briefLiveFacts";
import { buildTelemetrySummary } from "./telemetryBrief";
import { commentStep } from "./commentStep";
import { parseTaskDiscussion, readableMessage } from "./messageThread";
import { hasPastedContentWrapper, unwrapPastedContent } from "./pastedContent";
import { sessionDelivery } from "./laneInbox";
import { inputInWords } from "./agentSessionSelectors";
import {
  orderPeekMessages,
} from "./conversationOrder";
import { formatNexusAttachmentBody, type NexusConversationRow } from "./chatContract";
import { parseRequestedSchema } from "./requestFormSchema";
import type { NexusSessionStreamStore, NexusStreamRow } from "./sessionStreamStore";
import type { NexusSnapshot } from "./store";

export type NexusAgentAuthority = Readonly<{
  gatewayUrl: string;
  agentId: string;
  sessionId: string;
  node?: string;
}>;

export type NexusAgentPeekRuntime = {
  store: {
    getSnapshot(): NexusSnapshot;
    subscribe(listener: () => void): () => void;
  };
  sessionStream: Pick<NexusSessionStreamStore, "getSnapshot" | "subscribe"> &
    Partial<Pick<NexusSessionStreamStore, "subscribeLane">>;
  hookRequests: Pick<HookRequestStore, "watchLane" | "forLane" | "subscribe" | "reply" | "alwaysAllow">;
  identityName(): string;
  sessionLaneKey(target: string, authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string }): string;
  sessionConversationRows(
    target: string,
    me?: string,
    authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string },
  ): readonly {
    key: string;
    occurrenceId?: string | null;
    messageId?: string | null;
    clientMessageId?: string | null;
    author: string;
    authorKind?: string;
    mine: boolean;
    when: number;
    body: string;
    channel?: "reasoning" | "compaction" | "command" | null;
    tool?: unknown;
    evidence?: unknown;
    markdownSettled?: boolean;
  }[];
  queueProjection?(
    target: string,
    authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string },
  ): {
    messages: readonly {
      id: string;
      commandId?: string;
      clientMessageId?: string;
      content: string;
      timestamp: number;
      state?: string;
    }[];
  };
  retainSessionObserver?(
    target: string,
    sessionId: string | null,
    authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string },
  ): () => void;
  restoreKeptSession?(
    target: string,
    authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string },
  ): Promise<void>;
  bootstrapSession?(
    target: string,
    runtimeSessionId: string | null,
    verifyRuntime?: boolean,
    authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string },
  ): Promise<void>;
  send(
    mode: "session",
    target: string,
    body: string,
    options?: { sessionAuthority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string } },
  ): Promise<void>;
  openAgentSession(
    target: string | undefined,
    authority?: { agentId: string; sessionId: string; node?: string },
  ): void;
  /** the peek's "Open in right rail" moves THIS session's chat into
   *  the rail (from main or floating too), never only refocusing it elsewhere. */
  openAgentSessionInRail?(
    target: string | undefined,
    authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string },
  ): void;
};

const WAITING_PRESENCE = new Set(["waiting", "needs_input", "awaiting_input"]);
const DONE_TOOL_STATUSES = new Set(["completed", "done", "succeeded", "error", "failed", "cancelled"]);
const SETTLED_NOTICE_TTL_MS = 4000;

function extractCwd(rawInput: unknown): string | null {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const cwd = (rawInput as Record<string, unknown>).cwd;
  return typeof cwd === "string" && cwd.trim() ? cwd.trim() : null;
}

function runningToolLine(rows: ReadonlyMap<string, NexusStreamRow>): { name: string; title: string } | null {
  let active: { name: string; title: string } | null = null;
  for (const row of rows.values()) {
    if (!row.tool) continue;
    const status = row.tool.status.trim().toLowerCase();
    if (DONE_TOOL_STATUSES.has(status) || row.settled) {
      if (active) active = null;
      continue;
    }
    const args = row.tool.args.trim().replace(/\s+/g, " ");
    const title = args ? `${row.tool.name} ${args}` : row.tool.name;
    const step = commentStep(row.tool.name, { args: row.tool.args }, "open");
    active = step ? { name: "comment", title: step.title } : { name: row.tool.name, title: title.slice(0, 240) };
  }
  return active;
}

function projectState(
  member: NexusMember,
  turnActive: boolean,
  waitingRequest: AgentPeekWaitingRequest | null,
): string {
  const presence = member.presence.trim().toLowerCase();
  if (presence === "offline") return "offline";
  if (waitingRequest || WAITING_PRESENCE.has(presence)) return "waiting";
  if (turnActive || presence === "busy" || presence === "working") return "working";
  if (presence === "online" || presence === "active") return "online";
  if (presence === "idle") return "idle";
  return member.presence || "idle";
}

function findExactRuntime(
  snapshot: NexusSnapshot,
  authority: NexusAgentAuthority,
) {
  const expectedNode = authority.node?.trim().toLowerCase() || null;
  return snapshot.runtimes.find(
    (row) =>
      row.agentId === authority.agentId &&
      row.runtimeId === authority.sessionId &&
      remoteNodeOf(row) === expectedNode &&
      Boolean(row.remote || remoteNodeOf(row)) === Boolean(expectedNode),
  );
}

function peekMetrics(row: ReturnType<typeof findExactRuntime>) {
  if (!row) return {};
  if (row.modelReport == null) return { model: row.model?.trim() || null };
  try {
    const report = parseRuntimeModelReport(row.modelReport);
    const usage = buildTelemetrySummary(report.telemetry).rows.find(
      item => item.id === "usage" && item.status === "observed",
    );
    return { model: selectObservedModelSlot(report)?.modelId ?? null, usage: usage?.summary ?? null };
  } catch {
    return {};
  }
}

function isExactRuntimeStopped(exactRuntime: ReturnType<typeof findExactRuntime>): boolean {
  if (!exactRuntime) return false;
  return (
    exactRuntime.active === false ||
    (exactRuntime as { stoppedAt?: number | null }).stoppedAt != null ||
    (exactRuntime.presence != null &&
      exactRuntime.presence.trim().toLowerCase() === "offline")
  );
}

function isLensConfirmedSettlement(
  receipt: HookSettlement | null | undefined,
  expectedRequestId: string,
  expectedOptionId: string | null,
): boolean {
  if (
    !receipt ||
    receipt.firstWinner !== true ||
    receipt.requestId !== expectedRequestId ||
    receipt.state !== "settled" ||
    receipt.resolvedBy !== "lens"
  ) {
    return false;
  }
  if (expectedOptionId === null) {
    return receipt.selectedOptionId === undefined;
  }
  return receipt.selectedOptionId === undefined || receipt.selectedOptionId === expectedOptionId;
}

function buildWaitingRequest(
  row: LaneHookRequest | undefined,
  hookRequests: NexusAgentPeekRuntime["hookRequests"],
  setSettled: (text: string) => void,
  assertLiveBinding: () => void,
): AgentPeekWaitingRequest | null {
  if (!row || row.state !== "pending") return null;
  if (row.method === "session/request_permission") {
    const once = row.options.find((option) => option.kind === "allow_once")
      ?? row.options.find((option) => option.kind !== "reject_once" && option.kind !== "reject_always" && option.kind !== "allow_always");
    const denyOption = row.options.find((option) => option.kind === "reject_once")
      ?? row.options.find((option) => option.kind === "reject_always");
    const command = extractControlCommandPreview(row.toolCall.rawInput) ?? row.toolCall.title;
    return {
      id: row.requestId,
      kind: "permission",
      title: row.toolCall.title,
      command,
      cwd: extractCwd(row.toolCall.rawInput),
      alwaysLabel: row.ruleOffer?.commandLabel ?? null,
      submitting: row.submitting,
      ...(once
        ? {
            allowOnce: async () => {
              assertLiveBinding();
              const receipt = await hookRequests.reply(row, {
                outcome: { outcome: "selected", optionId: once.optionId },
              });
              if (isLensConfirmedSettlement(receipt, row.requestId, once.optionId)) {
                setSettled("Allowed once · answered in Lens");
              }
            },
          }
        : {}),
      ...(row.ruleOffer
        ? {
            alwaysAllow: async () => {
              assertLiveBinding();
              const outcome: RuleDispatchOutcome = await hookRequests.alwaysAllow(row);
              if (outcome.status === "answered") {
                const label = row.ruleOffer?.commandLabel;
                setSettled(
                  outcome.ruleSaved && label
                    ? `Always allowed for ${label} · answered in Lens`
                    : "Allowed once · answered in Lens",
                );
              } else if (outcome.status !== "already_settled") {
                throw new Error(`Approval rule status: ${outcome.status}`);
              }
            },
          }
        : {}),
      deny: async () => {
        assertLiveBinding();
        const answer: HookRequestAnswer = denyOption
          ? { outcome: { outcome: "selected", optionId: denyOption.optionId } }
          : { outcome: { outcome: "cancelled" } };
        const receipt = await hookRequests.reply(row, answer);
        if (isLensConfirmedSettlement(receipt, row.requestId, denyOption ? denyOption.optionId : null)) {
          setSettled("Denied · answered in Lens");
        }
      },
    };
  }
  if (row.method === "elicitation/create" && row.mode === "form") {
    const { prompt } = parseRequestedSchema(row.requestedSchema);
    const choiceField = prompt.fields.find((field) => field.type === "single" || field.type === "multi");
    const textField = prompt.fields.find((field) => field.type === "text");
    const options = (choiceField?.options ?? []).slice(0, 6).map((option) => ({
      key: option.value,
      label: option.label,
      description: option.description ?? null,
    }));
    const allowCustom = Boolean(choiceField?.otherField || textField || prompt.fields.length === 0);
    return {
      id: row.requestId,
      kind: "question",
      title: row.message,
      text: choiceField?.description ?? textField?.description ?? null,
      options,
      allowCustom,
      submitting: row.submitting,
      answer: async (choiceOrText: string, isCustom = false) => {
        assertLiveBinding();
        let content: Record<string, unknown>;
        if (!isCustom && choiceField) {
          content = {
            [choiceField.id]: choiceField.type === "multi" ? [choiceOrText] : choiceOrText,
          };
        } else if (choiceField?.otherField) {
          content = { [choiceField.otherField.id]: choiceOrText };
        } else if (textField) {
          content = { [textField.id]: choiceOrText };
        } else if (choiceField) {
          content = {
            [choiceField.id]: choiceField.type === "multi" ? [choiceOrText] : choiceOrText,
          };
        } else {
          content = { answer: choiceOrText };
        }
        const receipt = await hookRequests.reply(row, { action: "accept", content });
        if (isLensConfirmedSettlement(receipt, row.requestId, "accept")) {
          const matchedLabel = !isCustom ? options.find((opt) => opt.key === choiceOrText)?.label : null;
          setSettled(`${matchedLabel ?? choiceOrText} · answered in Lens`);
        }
      },
      decline: async () => {
        assertLiveBinding();
        const receipt = await hookRequests.reply(row, { action: "decline" });
        if (isLensConfirmedSettlement(receipt, row.requestId, "decline")) {
          setSettled("Declined · answered in Lens");
        }
      },
    };
  }
  return null;
}

function sendReadiness(
  status: NexusStatus | null,
  gatewayOffline: boolean | undefined,
  member: NexusMember,
  expectedGatewayUrl: string,
  runtimeStopped: boolean,
): {
  canSend: boolean;
  cannotSendReason: string | null;
} {
  if (!status?.connected || gatewayOffline || status.gatewayUrl !== expectedGatewayUrl) {
    return { canSend: false, cannotSendReason: "Nexus is disconnected" };
  }
  if (member.presence.trim().toLowerCase() === "offline" || runtimeStopped) {
    return { canSend: false, cannotSendReason: "Offline" };
  }
  if (!status.writeAuthenticated) {
    return { canSend: false, cannotSendReason: "Sign in to message" };
  }
  return { canSend: true, cannotSendReason: null };
}

export function createNexusAgentPeekSession(
  runtime: NexusAgentPeekRuntime,
  memberName: string,
  authority: NexusAgentAuthority,
  findMember: (snapshot: NexusSnapshot) => NexusMember | null,
): AgentPeekSession {
  const listeners = new Set<() => void>();
  let cleanupFns: Array<() => void> = [];
  let settledNotice: AgentPeekSettledNotice | null = null;
  let settledTimer: ReturnType<typeof setTimeout> | null = null;
  let currentSnapshot: AgentPeekLiveState | null = null;
  let stopped = false;

  const clearSettled = () => {
    if (settledTimer) {
      clearTimeout(settledTimer);
      settledTimer = null;
    }
    settledNotice = null;
  };

  const assertLiveBinding = (): NexusMember => {
    const latest = runtime.store.getSnapshot();
    if (
      latest.status?.connected !== true ||
      latest.gatewayOffline === true ||
      latest.status.gatewayUrl !== authority.gatewayUrl
    ) {
      throw new Error("Agent peek no longer matches the connected Gateway.");
    }
    if (latest.status.writeAuthenticated !== true) {
      throw new Error("Sign in to message.");
    }
    const currentMember = findMember(latest);
    const expectedNode = authority.node?.trim().toLowerCase() || null;
    if (
      !currentMember ||
      currentMember.agentId !== authority.agentId ||
      currentMember.sessionId !== authority.sessionId ||
      remoteNodeOf(currentMember) !== expectedNode
    ) {
      throw new Error("Agent session is no longer active on this Gateway.");
    }
    if (currentMember.presence.trim().toLowerCase() === "offline" || isExactRuntimeStopped(findExactRuntime(latest, authority))) {
      throw new Error("Agent runtime is offline or stopped.");
    }
    return currentMember;
  };

  const setSettled = (text: string) => {
    if (stopped) {
      clearSettled();
      return;
    }
    try {
      assertLiveBinding();
    } catch {
      clearSettled();
      return;
    }
    if (settledTimer) clearTimeout(settledTimer);
    settledNotice = { text, at: Date.now() };
    recompute();
    settledTimer = setTimeout(() => {
      settledTimer = null;
      settledNotice = null;
      recompute();
    }, SETTLED_NOTICE_TTL_MS);
  };

  const buildSnapshot = (): AgentPeekLiveState | null => {
    const storeSnapshot = runtime.store.getSnapshot();
    const member = findMember(storeSnapshot);
    const expectedNode = authority.node?.trim().toLowerCase() || null;
    if (
      !member ||
      member.agentId !== authority.agentId ||
      member.sessionId !== authority.sessionId ||
      remoteNodeOf(member) !== expectedNode
    ) {
      return null;
    }
    const laneKey = runtime.sessionLaneKey(member.name, authority);
    const stream = runtime.sessionStream.getSnapshot(laneKey);
    const exactRuntime = findExactRuntime(storeSnapshot, authority);
    const runtimeStopped = isExactRuntimeStopped(exactRuntime);
    const gatewayCurrent =
      storeSnapshot.status?.connected === true &&
      storeSnapshot.gatewayOffline !== true &&
      storeSnapshot.status.gatewayUrl === authority.gatewayUrl;
    const sourceLive =
      gatewayCurrent &&
      !runtimeStopped &&
      member.presence.trim().toLowerCase() !== "offline";

    const hookRows = sourceLive ? runtime.hookRequests.forLane(authority) : [];
    const pendingHook = [...hookRows]
      .reverse()
      .find(
        (row) =>
          row.state === "pending" &&
          (row.method === "session/request_permission" ||
            (row.method === "elicitation/create" && row.mode === "form")),
      );
    const waitingRequest = sourceLive
      ? buildWaitingRequest(pendingHook, runtime.hookRequests, setSettled, assertLiveBinding)
      : null;
    const effectiveTurnActive = sourceLive && stream.turnActive;
    const state =
      !gatewayCurrent || runtimeStopped
        ? "offline"
        : projectState(member, effectiveTurnActive, waitingRequest);
    const liveTool = sourceLive && state === "working" ? runningToolLine(stream.rows) : null;
    const rows = runtime.sessionConversationRows(member.name, runtime.identityName(), authority);

    const seenIds = new Set<string>();
    const messages: AgentPeekMessage[] = [];
    for (const row of rows) {
      if (row.evidence || row.authorKind === "evidence") continue;
      if (row.channel === "reasoning" || row.channel === "compaction" || row.channel === "command") continue;
      if (row.tool) continue;
      let text = row.mine ? row.body : programWords(row.body, true);
      let aside = false;
      if (row.mine && !hasRecordedOperatorOrigin(row)) {
        if (hasPastedContentWrapper(text)) {
          text = unwrapPastedContent(text);
        }
        const delivery = sessionDelivery(row as unknown as NexusConversationRow, "session");
        if (delivery) {
          if (!delivery.typed.trim()) continue;
          text = delivery.typed;
        }
        const said = inputInWords(text);
        if (said && !said.byPerson) {
          text = said.words;
          aside = true;
        }
      }
      const discussion = parseTaskDiscussion(text);
      if (discussion) {
        text = readableMessage(text);
      }
      const decoded = decodePeekMessageText(text);
      if (!decoded) continue;
      const body = decoded.trim();
      if (!body) continue;
      // dedupe strictly by positive message identity (key/occurrenceId/
      // messageId/clientMessageId), never by text + time proximity.
      const duplicateByIdentity =
        seenIds.has(row.key) ||
        (Boolean(row.occurrenceId) && seenIds.has(row.occurrenceId!)) ||
        (Boolean(row.messageId) && seenIds.has(row.messageId!)) ||
        (Boolean(row.clientMessageId) && seenIds.has(row.clientMessageId!));
      if (duplicateByIdentity) continue;
      if (row.occurrenceId) seenIds.add(row.occurrenceId);
      if (row.messageId) seenIds.add(row.messageId);
      if (row.clientMessageId) seenIds.add(row.clientMessageId);
      seenIds.add(row.key);
      messages.push({
        id: row.key,
        mine: row.mine && !aside,
        ...(aside ? { aside } : {}),
        author: row.author,
        body: decoded,
        when: row.when,
        streaming: false,
        decoded: true,
      });
    }
    const pendingIndices = new Set<number>();
    const appendPending = (msg: AgentPeekMessage) => {
      pendingIndices.add(messages.length);
      messages.push(msg);
    };
    // Include active/pending queued commands not yet echoed into transcript rows:
    // - Reuse runtime.queueProjection when available (retaining active sends
    //   and completed+nativeQueued items awaiting exact native submission proof,
    //   while excluding terminal historical completed/cancelled/dismissed rows).
    // - Retire only by exact commandId/clientMessageId identity (never by
    //   matching prompt text).
    if (typeof runtime.queueProjection === "function") {
      for (const pending of runtime.queueProjection(member.name, authority).messages) {
        if (pending.state === "failed" || pending.state === "cancelled") continue;
        const commandId = pending.commandId ?? pending.id;
        if (
          seenIds.has(commandId) ||
          seenIds.has(pending.id) ||
          (pending.clientMessageId && seenIds.has(pending.clientMessageId))
        ) {
          continue;
        }
        if (!pending.content.trim()) continue;
        appendPending({
          id: commandId,
          mine: true,
          author: runtime.identityName(),
          body: pending.content,
          when: pending.timestamp,
          streaming: false,
          decoded: true,
        });
      }
    } else {
      for (const cmd of stream.queueCommands.values()) {
        if (cmd.state === "cancelled" || cmd.state === "failed") continue;
        if (seenIds.has(cmd.commandId) || (cmd.clientMessageId && seenIds.has(cmd.clientMessageId))) continue;
        const nativeSubmission = cmd.clientMessageId
          ? stream.nativeSubmissions?.get(cmd.clientMessageId)
          : undefined;
        const nativeConfirmed =
          nativeSubmission?.commandId === cmd.commandId &&
          nativeSubmission.text === cmd.text;
        if (nativeConfirmed) continue;
        if (cmd.state === "completed") {
          const awaitingNative =
            cmd.nativeQueued === true &&
            Boolean(cmd.clientMessageId) &&
            cmd.correlationOwned === true;
          if (!awaitingNative) continue;
        }
        if (!cmd.text.trim()) continue;
        appendPending({
          id: cmd.commandId,
          mine: true,
          author: runtime.identityName(),
          body: cmd.text,
          when: cmd.createdAt,
          streaming: false,
          decoded: true,
        });
      }
    }
    const ordered = pendingIndices.size > 0
      ? orderPeekMessages(messages, pendingIndices)
      : messages;
    const bounded = ordered.slice(-30);
    if (effectiveTurnActive && bounded.length > 0) {
      const lastIndex = bounded.length - 1;
      const last = bounded[lastIndex]!;
      const sourceRow = rows.find((candidate) => candidate.key === last.id);
      if (!last.mine && sourceRow && !sourceRow.evidence && !sourceRow.markdownSettled) {
        bounded[lastIndex] = { ...last, streaming: true };
      }
    }

    const { canSend, cannotSendReason } = sendReadiness(
      storeSnapshot.status,
      storeSnapshot.gatewayOffline,
      member,
      authority.gatewayUrl,
      runtimeStopped,
    );

    const authRole =
      member.tier?.trim() ||
      member.kind?.trim() ||
      (member.agent === "human" ? "human" : "agent");

    return {
      name: member.name,
      harness: member.agent || null,
      ...(sourceLive ? { ...peekMetrics(exactRuntime), turnActive: effectiveTurnActive } : {}),
      jobRole: member.jobRole?.trim() || null,
      authRole,
      state,
      work: sourceLive ? member.currentWork?.trim() || null : null,
      liveTool,
      messages: bounded,
      waitingRequest,
      settledNotice: sourceLive && !waitingRequest ? settledNotice : null,
      canSend,
      cannotSendReason,
      send: async (text, attachments) => {
        const currentMember = assertLiveBinding();
        await runtime.send("session", currentMember.name, attachments?.length ? formatNexusAttachmentBody(text, attachments) : text, { sessionAuthority: authority });
      },
      openMain: () => {
        const currentMember = currentOpenMember();
        if (!currentMember) return;
        const currentNode = remoteNodeOf(currentMember);
        runtime.openAgentSession(currentMember.name, {
          agentId: authority.agentId,
          sessionId: authority.sessionId,
          ...(currentNode ? { node: currentNode } : {}),
        });
      },
      ...(typeof runtime.openAgentSessionInRail === "function"
        ? {
            openRail: () => {
              const currentMember = currentOpenMember();
              if (!currentMember) return;
              const currentNode = remoteNodeOf(currentMember);
              runtime.openAgentSessionInRail!(currentMember.name, {
                agentId: authority.agentId,
                sessionId: authority.sessionId,
                gatewayUrl: authority.gatewayUrl,
                ...(currentNode ? { node: currentNode } : {}),
              });
            },
          }
        : {}),
    };
  };

  /** The member still bound to this peek's exact session on its Gateway, or null. */
  const currentOpenMember = (): NexusMember | null => {
    const latest = runtime.store.getSnapshot();
    if (
      latest.status?.connected !== true ||
      latest.gatewayOffline === true ||
      latest.status.gatewayUrl !== authority.gatewayUrl
    ) {
      return null;
    }
    const currentMember = findMember(latest);
    const expectedNode = authority.node?.trim().toLowerCase() || null;
    if (
      !currentMember ||
      currentMember.agentId !== authority.agentId ||
      currentMember.sessionId !== authority.sessionId ||
      remoteNodeOf(currentMember) !== expectedNode
    ) {
      return null;
    }
    return currentMember;
  };

  const recompute = () => {
    currentSnapshot = buildSnapshot();
    for (const listener of [...listeners]) listener();
  };

  const start = () => {
    if (cleanupFns.length > 0) return;
    stopped = false;
    const laneKey = runtime.sessionLaneKey(memberName, authority);
    let lastStream = runtime.sessionStream.getSnapshot(laneKey);
    let releaseObserver: (() => void) | undefined;
    let releaseHookWatch: (() => void) | undefined;
    const beginLive = () => {
      if (stopped) return;
      releaseObserver = runtime.retainSessionObserver?.(memberName, authority.sessionId, authority);
      releaseHookWatch = runtime.hookRequests.watchLane(authority);
      void runtime.bootstrapSession?.(memberName, authority.sessionId, true, authority)?.catch(() => undefined);
    };
    // Render cached rows immediately. A second tap opens the full conversation,
    // which owns the live observer and history request in that case.
    const phone = typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-phone");
    const timer = phone ? setTimeout(() => { if (currentOpenMember()) beginLive(); }, 300) : undefined;
    const offStore = runtime.store.subscribe(recompute);
    const streamListener = () => {
      const nextStream = runtime.sessionStream.getSnapshot(laneKey);
      if (nextStream === lastStream) return;
      lastStream = nextStream;
      recompute();
    };
    const offStream =
      typeof runtime.sessionStream.subscribeLane === "function"
        ? runtime.sessionStream.subscribeLane(laneKey, streamListener)
        : runtime.sessionStream.subscribe(streamListener);
    const offHooks = runtime.hookRequests.subscribe(recompute);
    cleanupFns = [
      () => clearTimeout(timer),
      () => releaseObserver?.(),
      () => releaseHookWatch?.(),
      offStore,
      offStream,
      offHooks,
    ];
    if (phone) {
      void runtime.restoreKeptSession?.(memberName, authority)?.catch(() => undefined);
    } else {
      beginLive();
    }
    currentSnapshot = buildSnapshot();
  };

  const stop = () => {
    stopped = true;
    clearSettled();
    const fns = cleanupFns.splice(0);
    for (const fn of fns) {
      try {
        fn();
      } catch {
        // Ignore teardown errors on unmounted peeks.
      }
    }
    currentSnapshot = null;
  };

  return {
    getSnapshot() {
      if (currentSnapshot === null) {
        currentSnapshot = buildSnapshot();
      }
      return currentSnapshot;
    },
    subscribe(listener) {
      if (listeners.size === 0) start();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
  };
}
