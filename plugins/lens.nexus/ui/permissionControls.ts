// Project Gateway-owned permissions and elicitations into shared control requests.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type {
  ControlRequestContract,
  ControlRequestSettledNotice,
} from "@/ui/workbench/contracts/types";
import {
  extractControlCommandPreview,
  extractControlRequestDetails,
} from "@/ui/features/chat/controlRequestFormat";
import type { ExactAgentIdentity } from "./exactAgentSideChat";
import {
  codexGaveUp,
  isCodexNeutralResolution,
  isUnknownHookResolver,
  type FormElicitation,
  type NativeEvidence,
} from "./hookRequestTypes";
import type { HookRequestStore, LaneHookRequest, RuleDispatchOutcome } from "./hookRequests";
import { parseRequestedSchema } from "./requestFormSchema";

export { codexGaveUp, parseRequestedSchema };

export type PermissionRuleConfirmation = {
  requestId: string;
  projectId: string;
  toolId: string;
  commandLabel?: string;
  actionDigest: string;
  confirm(): Promise<RuleDispatchOutcome>;
};

type Permission = Extract<LaneHookRequest, { method: "session/request_permission" }>;
type Elicitation = Extract<LaneHookRequest, { method: "elicitation/create" }>;
const EMPTY: readonly LaneHookRequest[] = [];

export type LateAnswerOffer = Readonly<Pick<LaneHookRequest, "gatewayUrl" | "agentId" | "sessionId" | "runtimeId" | "requestId">>;
type SendLateAnswer = (text: string, offer: LateAnswerOffer) => Promise<void>;

// The store publishes one immutable settled row per exact offer for all panes.
// Weak keys let its normal watch and receipt eviction reclaim the claim as well.
const lateAnswerStates = new WeakMap<FormElicitation, "sending" | "handled">();
const lateAnswerListeners = new Set<() => void>();
let lateAnswerRevision = 0;
const lateAnswerSnapshot = () => lateAnswerRevision;
function subscribeLateAnswers(listener: () => void) {
  lateAnswerListeners.add(listener);
  return () => { lateAnswerListeners.delete(listener); };
}
function setLateAnswerState(request: FormElicitation, state: "sending" | "handled" | undefined) {
  if (state) lateAnswerStates.set(request, state);
  else lateAnswerStates.delete(request);
  lateAnswerRevision++;
  for (const listener of lateAnswerListeners) listener();
}

function formatPermissionTitle(toolCall: Permission["toolCall"]): string {
  const kind = toolCall.kind?.trim();
  if (!kind) return toolCall.title;
  const prefix = `${kind}:`;
  if (toolCall.title.toLowerCase().startsWith(prefix.toLowerCase())) {
    return toolCall.title;
  }
  return `${kind}: ${toolCall.title}`;
}

function settledDetailOf(row: LaneHookRequest): string {
  return row.method === "session/request_permission" ? row.toolCall.title : row.message;
}

function controlRequestKey(request: LaneHookRequest): string {
  return JSON.stringify([
    request.gatewayUrl,
    request.agentId,
    request.sessionId,
    request.runtimeId,
    request.streamIncarnation,
    request.offerSeq,
    request.requestId,
    ...(request.offerInstance !== undefined ? [request.offerInstance] : []),
  ]);
}

function buildSettledNotice(rows: readonly LaneHookRequest[]): ControlRequestSettledNotice | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (
      row.state === "pending" ||
      row.settledAtMs === undefined ||
      // B2: a settlement restored from the asks table after a reload
      // is history, not news: it never brings the brief notice back.
      row.restored
    ) {
      continue;
    }
    const key = `${row.requestId}:${row.streamIncarnation}:${row.offerSeq}:${row.offerInstance ?? ""}:${row.settledAtMs}:${row.state}:${row.resolvedBy ?? ""}`;
    if (row.state === "delivery_unknown") {
      return {
        key,
        state: "unknown",
        summary:
          row.error === "request_detached"
            ? "Request detached"
            : row.error === "persistence_failed"
              ? "Could not save response"
              : "Outcome unknown",
        detail: "Check the terminal",
        settledAtMs: row.settledAtMs,
      };
    }
    if (isCodexNeutralResolution(row)) continue;
    if (row.resolvedBy === "native" || isUnknownHookResolver(row.resolvedBy)) {
      return {
        key,
        state: "neutral",
        summary: "Request resolved",
        settledAtMs: row.settledAtMs,
      };
    }
    if (row.state === "expired") {
      return {
        key,
        state: "expired",
        summary: "Expired",
        detail: settledDetailOf(row),
        settledAtMs: row.settledAtMs,
      };
    }
    if (row.state === "dismissed") {
      return {
        key,
        state: row.resolvedBy === "tui" ? "tui" : "expired",
        summary: row.resolvedBy === "cancelled" ? "Cancelled" : "Dismissed",
        detail: settledDetailOf(row),
        settledAtMs: row.settledAtMs,
      };
    }
    if (row.resolvedBy === "tui") {
      return {
        key,
        state: "tui",
        summary: "Answered",
        detail: settledDetailOf(row),
        settledAtMs: row.settledAtMs,
      };
    }
    return {
      key,
      state: "lens",
      summary: row.approvalRuleId
        ? "Allowed by rule"
        : row.resolvedBy === "policy"
          ? "Allowed by policy"
          : "Answered in Lens",
      detail: settledDetailOf(row),
      settledAtMs: row.settledAtMs,
    };
  }
  return null;
}

function permissionControl(
  request: Permission,
  agentLabel: string,
  canAnswer: boolean,
  reply: HookRequestStore["reply"],
  preferDiff: boolean,
  viewerOwnsSession = true,
  ownerName?: string | null,
): ControlRequestContract {
  // Visitor must-hold (remote-talk revision 1): a permission request in a remote session
  // the viewer does not own is NEVER drawn with Allow, Deny, or Cancel buttons.
  if (!viewerOwnsSession) {
    const waitingTitle = ownerName?.trim()
      ? `Waiting for ${ownerName.trim()} to approve`
      : "Waiting on its owner";
    return {
      id: request.requestId,
      key: controlRequestKey(request),
      targetId: request.agentId,
      sessionId: request.sessionId,
      purpose: "tool_permission",
      audience: "user",
      placement: "dock",
      resolution: null,
      answering: true,
      instructions: waitingTitle,
      allowedActions: [],
      metadata: { ownerOnlyBlocked: true },
      presentation: {
        kind: "permission",
        kicker: `${agentLabel} · ${request.harness}`,
        title: waitingTitle,
        detail: ownerName?.trim()
          ? `Only ${ownerName.trim()} can answer permission prompts for this session.`
          : "Only the session owner can answer permission prompts for this session.",
        actionLabels: {},
        actionTones: {},
        actionShortcuts: {},
      },
      async respond() {
        throw new Error("Only the session owner can answer permission prompts.");
      },
    };
  }
  // Persistent approval requires an explicit, scoped Lens rule.
  const options = request.options.filter((option) => option.kind !== "allow_always");
  const allowedActions = options.map((option) => option.optionId);
  let cancel = "cancel";
  while (allowedActions.includes(cancel)) cancel += "_";
  const actionLabels = Object.fromEntries([
    ...options.map((option) => [option.optionId, option.name]),
    [cancel, "Cancel request"],
  ]);
  const actionTones = Object.fromEntries< "primary" | "default" | "danger" >([
    ...options.map((option): [string, "primary" | "default" | "danger"] => [
      option.optionId,
      option.kind === "allow_once"
        ? "primary"
        : option.kind === "reject_once" || option.kind === "reject_always"
          ? "danger"
          : "default",
    ]),
    [cancel, "danger"],
  ]);
  const actionShortcuts = Object.fromEntries(
    options.slice(0, 4).map((option, index) => [option.optionId, String(index + 1)]),
  );
  const promptedKicker = request.promptedBy
    ? `${agentLabel} · ${request.harness} · asked while ${request.promptedBy.callerQualified} was prompting · Only you can answer`
    : `${agentLabel} · ${request.harness}`;
  return {
    id: request.requestId,
    key: controlRequestKey(request),
    targetId: request.agentId,
    sessionId: request.sessionId,
    purpose: "tool_permission",
    audience: "user",
    placement: "dock",
    resolution: null,
    answering: request.submitting || !canAnswer,
    instructions: request.toolCall.title,
    allowedActions: [...allowedActions, cancel],
    metadata: request.promptedBy ? { promptedBy: request.promptedBy } : {},
    presentation: {
      kind: "permission",
      kicker: promptedKicker,
      title: formatPermissionTitle(request.toolCall),
      detail: extractControlCommandPreview(request.toolCall.rawInput),
      actionLabels,
      actionTones,
      actionShortcuts,
      ...(request.deadlineAtMs !== undefined
        ? { deadlineAtMs: request.deadlineAtMs, deadlineMs: request.deadlineMs }
        : {}),
      details: extractControlRequestDetails(
        request.toolCall.rawInput,
        request.toolCall.content,
        preferDiff,
      ),
    },
    async respond(action) {
      if (!canAnswer || request.submitting) throw new Error("This request is read-only.");
      if (action === cancel) return reply(request, { outcome: { outcome: "cancelled" } });
      if (!allowedActions.includes(action)) throw new Error("Choose an offered permission option.");
      return reply(request, { outcome: { outcome: "selected", optionId: action } });
    },
  };
}

function formElicitationControl(
  request: Elicitation,
  agentLabel: string,
  canAnswer: boolean,
  reply: HookRequestStore["reply"],
): ControlRequestContract {
  const { prompt, hasExoticSchema } = parseRequestedSchema(request.requestedSchema);
  let formattedArgs: string | undefined;
  if (hasExoticSchema && request.requestedSchema) {
    try {
      formattedArgs = JSON.stringify(request.requestedSchema, null, 2);
    } catch {
      formattedArgs = undefined;
    }
  }
  return {
    id: request.requestId,
    key: controlRequestKey(request),
    targetId: request.agentId,
    sessionId: request.sessionId,
    purpose: "elicitation_form",
    audience: "user",
    placement: "dock",
    resolution: null,
    answering: request.submitting || !canAnswer,
    instructions: request.message,
    allowedActions: ["accept", "decline"],
    metadata: {},
    presentation: {
      kind: "form",
      kicker: `${agentLabel} · ${request.harness}`,
      title: request.message,
      actionLabels: { accept: "Accept", decline: "Decline" },
      actionTones: { accept: "primary", decline: "danger" },
      ...(request.deadlineAtMs !== undefined
        ? { deadlineAtMs: request.deadlineAtMs, deadlineMs: request.deadlineMs }
        : {}),
      formPrompt: prompt,
      ...(formattedArgs ? { details: { formattedArgs } } : {}),
    },
    async respond(action, payload) {
      if (!canAnswer || request.submitting) throw new Error("This request is read-only.");
      if (action === "decline" || action === "cancel") {
        return reply(request, { action });
      }
      if (action !== "accept") throw new Error("Choose an offered response.");
      return reply(request, { action: "accept", content: payload ?? {} });
    },
  };
}

/** The message a late answer sends: the question's headings and the answers, as plain text. */
export function lateAnswerText(request: FormElicitation, content: Record<string, unknown>): string {
  const parts: string[] = [];
  const fields = request.lateAnswer?.fields ?? [];
  const writeIns = new Set(fields.filter((field) => field.writeIn).map((field) => field.id));
  for (const field of fields) {
    // A write-in is reported under its question: Codex takes the Other answer over the base one,
    // also when the base is free text.
    if (field.writeIn) continue;
    const otherId = field.otherField?.id ?? (writeIns.has(`${field.id}_other`) ? `${field.id}_other` : undefined);
    const other = otherId ? content[otherId] : undefined;
    const value = typeof other === "string" && other.trim() ? other : content[field.id];
    if (value === undefined || value === null || value === "") continue;
    const text = Array.isArray(value) ? value.map(String).join(", ") : String(value);
    parts.push(`${field.label}: ${text}`);
  }
  const answer = parts.length > 0 ? parts.join("; ") : "(no answer)";
  const question = `"${request.message}"`;
  return codexGaveUp(request)
    ? `Your question ${question} timed out before I answered. My answer: ${answer}`
    : `Following up on your question ${question}. My answer: ${answer}`;
}

const evidenceSeconds = new Intl.NumberFormat("en", {
  style: "unit",
  unit: "second",
  unitDisplay: "long",
});

function describeNativeEvidence(evidence: NativeEvidence): string {
  const typing = evidence.keyInputAfterAsk === null
    ? "Typing could not be checked"
    : evidence.keyInputAfterAsk
      ? "Typing seen after it was asked"
      : "No typing seen since it was asked";
  return [
    evidence.trackerContinuous ? "Terminal tracked throughout" : "Terminal tracking was interrupted or unavailable",
    typing,
    evidence.emptyAnswers === null
      ? "Answers were not reported"
      : evidence.emptyAnswers ? "Answers were empty" : "Answers contained content",
    `Resolved after ${evidenceSeconds.format(evidence.elapsedMs / 1000)}`,
  ].join("\n");
}

function lateAnswerControl(
  request: FormElicitation,
  agentLabel: string,
  sendLateAnswer: ((text: string) => Promise<void>) | undefined,
  requireCurrentOffer: () => void,
): ControlRequestContract {
  const prompt = request.lateAnswer;
  const canSend = Boolean(sendLateAnswer && prompt?.fields.length &&
    prompt.fields.every((field) => field.secret === false && (!field.otherField || field.otherField.secret === false)));
  const neutral = isCodexNeutralResolution(request);
  const title = neutral
    ? "Resolved in Codex"
    : canSend ? "Codex gave up waiting" : "Codex gave up waiting · answer in the terminal";
  return {
    id: request.requestId,
    key: `${controlRequestKey(request)}:${neutral ? "resolved-in-codex" : "gave-up"}`,
    targetId: request.agentId,
    sessionId: request.sessionId,
    purpose: "elicitation_form",
    audience: "user",
    placement: "dock",
    resolution: null,
    answering: lateAnswerStates.get(request) === "sending",
    instructions: request.message,
    allowedActions: canSend ? ["accept", "decline"] : ["decline"],
    metadata: {},
    presentation: {
      kind: "form",
      kicker: `${agentLabel} · codex`,
      title,
      detail: canSend ? `${request.message} · your answer will be sent as a message` : request.message,
      actionLabels: { accept: "Send late answer", decline: "Dismiss" },
      actionTones: { accept: "primary", decline: "default" },
      formPrompt: canSend ? prompt : { fields: [] },
      ...(request.nativeEvidence ? { details: { formattedArgs: describeNativeEvidence(request.nativeEvidence) } } : {}),
    },
    async respond(action, payload) {
      requireCurrentOffer();
      if (lateAnswerStates.has(request)) return;
      if (action === "decline" || action === "cancel") {
        setLateAnswerState(request, "handled");
        return;
      }
      if (action !== "accept" || !canSend || !sendLateAnswer) {
        throw new Error(neutral
          ? "This conversation cannot send a late answer."
          : "This question can only be answered in the terminal.");
      }
      setLateAnswerState(request, "sending");
      try {
        await sendLateAnswer(lateAnswerText(request, payload ?? {}));
        setLateAnswerState(request, "handled");
      } catch (error) {
        setLateAnswerState(request, undefined);
        throw error;
      }
    },
  };
}

function signInControl(
  request: Elicitation,
  agentLabel: string,
  canAnswer: boolean,
  reply: HookRequestStore["reply"],
): ControlRequestContract {
  return {
    id: request.requestId,
    key: controlRequestKey(request),
    targetId: request.agentId,
    sessionId: request.sessionId,
    purpose: "elicitation_url",
    audience: "user",
    placement: "dock",
    resolution: null,
    answering: request.submitting || !canAnswer,
    instructions: request.message,
    allowedActions: ["accept", "decline"],
    metadata: {},
    presentation: {
      kind: "sign-in",
      kicker: `${agentLabel} · ${request.harness}`,
      title: request.message,
      signInUrl: request.url,
      actionLabels: { accept: "I signed in", decline: "Decline" },
      actionTones: { accept: "primary", decline: "danger" },
    },
    async respond(action) {
      if (!canAnswer || request.submitting) throw new Error("This request is read-only.");
      if (action !== "accept" && action !== "decline") throw new Error("Choose an offered response.");
      return reply(request, { action });
    },
  };
}

export function buildPermissionControl(
  request: LaneHookRequest,
  agentLabel: string,
  canAnswer: boolean,
  reply: HookRequestStore["reply"],
  {
    showDeadline = true,
    preferDiff = false,
    viewerOwnsSession = true,
    ownerName,
  }: {
    showDeadline?: boolean;
    preferDiff?: boolean;
    viewerOwnsSession?: boolean;
    ownerName?: string | null;
  } = {},
): ControlRequestContract {
  const control = request.method === "session/request_permission"
    ? permissionControl(
        request,
        agentLabel,
        canAnswer,
        reply,
        preferDiff,
        viewerOwnsSession,
        ownerName,
      )
    : request.mode === "form"
      ? formElicitationControl(request, agentLabel, canAnswer, reply)
      : signInControl(request, agentLabel, canAnswer, reply);
  if (showDeadline || control.presentation?.deadlineAtMs === undefined) return control;
  const { deadlineAtMs, deadlineMs, ...presentation } = control.presentation;
  return { ...control, presentation };
}

export function permissionRuleConfirmation(
  request: LaneHookRequest,
  canAnswer: boolean,
  alwaysAllow: HookRequestStore["alwaysAllow"],
  viewerOwnsSession = true,
): PermissionRuleConfirmation | undefined {
  if (
    !viewerOwnsSession ||
    request.method !== "session/request_permission" ||
    !canAnswer ||
    request.submitting ||
    !request.ruleOffer
  ) {
    return undefined;
  }
  const { projectId, toolId, actionDigest, commandLabel } = request.ruleOffer;
  return {
    requestId: request.requestId,
    projectId,
    toolId,
    actionDigest,
    commandLabel,
    async confirm() {
      return alwaysAllow(request);
    },
  };
}

export function usePermissionControls(
  store: Pick<HookRequestStore, "watchLane" | "forLane" | "subscribe" | "reply" | "alwaysAllow">,
  lane: ExactAgentIdentity | null,
  agentLabel: string,
  canAnswer: boolean,
  /** Sends late answers to this lane's agent as ordinary messages. */
  sendLateAnswer?: SendLateAnswer,
  lateAnswerRuntimeId?: string,
  /** False for non-owned remote sessions (Talk-only peers): never render Allow/Deny buttons. */
  viewerOwnsSession = true,
  ownerName?: string | null,
) {
  useEffect(() => (lane ? store.watchLane(lane) : undefined), [lane, store]);
  const snapshot = useCallback(() => (lane ? store.forLane(lane) : EMPTY), [lane, store]);
  const rows = useSyncExternalStore(store.subscribe, snapshot, snapshot);
  const lateAnswerRevision = useSyncExternalStore(subscribeLateAnswers, lateAnswerSnapshot, lateAnswerSnapshot);
  const currentLateSender = useRef({ sendLateAnswer, lateAnswerRuntimeId });
  useLayoutEffect(() => {
    currentLateSender.current = { sendLateAnswer, lateAnswerRuntimeId };
  }, [sendLateAnswer, lateAnswerRuntimeId]);
  // Retained handlers from a previously displayed lane lose authority, even
  // when another surface still subscribes to that lane's background watch.
  const binding = useMemo(() => ({ active: false }), [lane, store, canAnswer]);
  useLayoutEffect(() => {
    binding.active = true;
    return () => {
      binding.active = false;
    };
  }, [binding]);
  return useMemo(() => {
    if (!lane) return undefined;
    const reply: HookRequestStore["reply"] = async (request, answer) => {
      if (!binding.active) throw new Error("This lane is no longer active.");
      if (!viewerOwnsSession && request.method === "session/request_permission") {
        throw new Error("Only the session owner can answer permission prompts.");
      }
      return store.reply(request, answer);
    };
    const pending = rows.filter((request) => request.state === "pending");
    const lateAnswers = rows.filter(
      (row): row is FormElicitation =>
        (codexGaveUp(row) || isCodexNeutralResolution(row)) && lateAnswerStates.get(row) !== "handled",
    );
    const requests = [
      ...pending.map((request) =>
        buildPermissionControl(request, agentLabel, canAnswer, reply, {
          viewerOwnsSession,
          ownerName,
        }),
      ),
      ...lateAnswers.map((request) => {
        const send = canAnswer && sendLateAnswer &&
          (lateAnswerRuntimeId === undefined || request.runtimeId === lateAnswerRuntimeId)
          ? async (text: string) => {
              const current = currentLateSender.current;
              if (!current.sendLateAnswer ||
                  (current.lateAnswerRuntimeId !== undefined && request.runtimeId !== current.lateAnswerRuntimeId)) {
                throw new Error("This conversation cannot send.");
              }
              await current.sendLateAnswer(text, request);
            }
          : undefined;
        return lateAnswerControl(request, agentLabel, send, () => {
          if (!binding.active || !store.forLane(lane).includes(request) ||
              request.gatewayUrl !== lane.gatewayUrl || request.agentId !== lane.agentId ||
              request.sessionId !== lane.sessionId) {
            throw new Error("This request is no longer active in this lane.");
          }
        });
      }),
    ];
    const settledNotice = requests.length === 0 ? buildSettledNotice(rows) : null;
    const ruleOffers: PermissionRuleConfirmation[] = [];
    for (const request of pending) {
      const offer = permissionRuleConfirmation(
        request,
        canAnswer,
        (captured) => {
          if (!binding.active) throw new Error("This lane is no longer active.");
          return store.alwaysAllow(captured);
        },
        viewerOwnsSession,
      );
      if (offer) ruleOffers.push(offer);
    }
    const ruleSettlements = rows.flatMap((request) =>
      request.state === "settled" && request.resolvedBy === "lens" && request.approvalRuleId
        ? [{ requestId: request.requestId, ruleId: request.approvalRuleId }]
        : [],
    );
    return { requests, settledNotice, ruleOffers, ruleSettlements };
  }, [rows, lane, agentLabel, canAnswer, binding, store, sendLateAnswer, lateAnswerRuntimeId, lateAnswerRevision, viewerOwnsSession, ownerName]);
}
