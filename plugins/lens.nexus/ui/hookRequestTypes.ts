// Volatile, source-bound projection of the Gateway's T-118 ACP requests.
import type { ExactAgentIdentity } from "./exactAgentSideChat";
import { lateAnswerForm } from "./requestFormSchema";

export type PermissionOption = {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
};
// The plugin backend alone projects this optional context after authenticating the offer.
export type LensRuleOffer = {
  projectId: string;
  toolId: string;
  actionDigest: string;
  commandLabel?: string;
  onceOptionId: string;
};

export type RuleDispatchOutcome = {
  status: "no_match" | "busy" | "unavailable" | "answered" | "already_settled" | "delivery_unknown";
  ruleSaved: boolean;
  ruleId?: string;
};

type Permission = {
  method: "session/request_permission";
  toolCall: { toolCallId: string; title: string; kind?: string; rawInput?: unknown; content?: unknown };
  options: readonly PermissionOption[];
  ruleOffer?: LensRuleOffer;
};
type Elicitation = {
  method: "elicitation/create";
  mode: "form" | "url";
  message: string;
  requestedSchema?: Record<string, unknown>;
  lateAnswer?: ReturnType<typeof lateAnswerForm>;
  url?: string;
  elicitationId?: string;
};

export type HookDeliveryError = "persistence_failed" | "request_detached";

export type NativeEvidence = {
  trackerContinuous: boolean;
  keyInputAfterAsk: boolean | null;
  /** Null when Codex reported no answers (its standard notification carries only ids). */
  emptyAnswers: boolean | null;
  elapsedMs: number;
};

export type HookSettlement = {
  requestId: string;
  state: "settled" | "dismissed" | "expired" | "delivery_unknown";
  resolvedBy: string;
  selectedOptionId?: string;
  settledAtMs: number;
  error?: HookDeliveryError;
  nativeEvidence?: NativeEvidence;
  /** Backend-attested HTTP 200 first-winner provenance (only present on hook_request_reply responses). */
  firstWinner?: boolean;
};
export type HookOfferWitness = { streamIncarnation: string; offerSeq: number; offerInstance?: number };

export type HookPromptedBy = {
  peerNode: string;
  callerName: string;
  callerQualified: string;
  at: number;
};

export type LaneHookRequest = ExactAgentIdentity &
  HookOfferWitness &
  (Permission | Elicitation) & {
    node?: string;
    promptedBy?: HookPromptedBy;
    requestId: string;
    runtimeId: string;
    harness: string;
    createdAtMs: number;
    /** Absent for an untimed request: it waits until answered, with no countdown. */
    deadlineMs?: number;
    deadlineAtMs?: number;
    state: "pending" | HookSettlement["state"];
    resolvedBy?: HookSettlement["resolvedBy"];
    selectedOptionId?: string;
    settledAtMs?: number;
    error?: HookDeliveryError;
    nativeEvidence?: NativeEvidence;
    approvalRuleId?: string;
    /** T-1170 B2: rebuilt from the asks table after a reload, not seen settling now. */
    restored?: boolean;
    submitting: boolean;
  };
export type FormElicitation = Extract<LaneHookRequest, { method: "elicitation/create" }> & { mode: "form" };

export function codexGaveUp(row: LaneHookRequest): row is FormElicitation {
  return row.harness === "codex" && row.method === "elicitation/create" && row.mode === "form" &&
    row.state === "expired" && row.resolvedBy === "timeout";
}

const knownResolvers = new Set(["tui", "lens", "policy", "timeout", "cancelled", "native"]);

export function isUnknownHookResolver(resolvedBy: string | undefined): boolean {
  return resolvedBy !== undefined && !knownResolvers.has(resolvedBy);
}

export function isCodexNeutralResolution(row: LaneHookRequest): row is FormElicitation {
  return row.harness === "codex" && row.method === "elicitation/create" && row.mode === "form" &&
    row.state !== "pending" && row.state !== "delivery_unknown" &&
    ((row.state === "dismissed" && row.resolvedBy === "native") || isUnknownHookResolver(row.resolvedBy));
}

export type HookRequestAnswer =
  | { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }
  | { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

export const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const nonempty = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const finite = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
/** An optional wire number: absent or null means "not set"; anything else must be finite. */
const optionalFinite = (v: unknown): boolean => v === undefined || v === null || finite(v);
function permissionOption(v: unknown): v is PermissionOption {
  return (
    object(v) &&
    nonempty(v.optionId) &&
    nonempty(v.name) &&
    ["allow_once", "allow_always", "reject_once", "reject_always"].some((kind) => kind === v.kind)
  );
}

function readPromptedBy(value: unknown): HookPromptedBy | undefined {
  if (!object(value)) return undefined;
  if (
    !nonempty(value.peerNode) ||
    !nonempty(value.callerName) ||
    !nonempty(value.callerQualified) ||
    !finite(value.at)
  ) {
    return undefined;
  }
  return {
    peerNode: value.peerNode,
    callerName: value.callerName,
    callerQualified: value.callerQualified,
    at: value.at,
  };
}

export function readHookRequest(
  v: unknown,
  lane: ExactAgentIdentity & { node?: string },
  runtimeId: string,
  witness: HookOfferWitness,
): LaneHookRequest | null {
  if (
    !object(v) ||
    !nonempty(v.requestId) ||
    !nonempty(v.harness) ||
    v.agentId !== lane.agentId ||
    v.sessionId !== lane.sessionId ||
    v.runtimeId !== runtimeId ||
    !finite(v.createdAtMs) ||
    !optionalFinite(v.deadlineMs) ||
    !optionalFinite(v.deadlineAtMs) ||
    // Both deadline fields, or neither: a one-sided pair is refused, as the Python model does.
    finite(v.deadlineMs) !== finite(v.deadlineAtMs) ||
    !object(v.params)
  )
    return null;
  const p = v.params;
  const promptedBy = readPromptedBy(v.promptedBy);
  const base = {
    ...witness,
    ...lane,
    ...(promptedBy ? { promptedBy } : {}),
    runtimeId,
    requestId: v.requestId,
    harness: v.harness,
    createdAtMs: v.createdAtMs,
    ...(finite(v.deadlineMs) && finite(v.deadlineAtMs)
      ? { deadlineMs: v.deadlineMs, deadlineAtMs: v.deadlineAtMs }
      : {}),
    state: "pending" as const,
    submitting: false,
  };
  if (v.method === "session/request_permission") {
    const tool = p.toolCall;
    if (
      p.sessionId !== lane.sessionId ||
      !object(tool) ||
      !nonempty(tool.title) ||
      !nonempty(tool.toolCallId) ||
      !Array.isArray(p.options) ||
      !p.options.length ||
      !p.options.every(permissionOption) ||
      new Set(p.options.map((o) => o.optionId)).size !== p.options.length
    )
      return null;
    const context = v.lensRuleContext;
    const once = p.options.filter((option) => option.kind === "allow_once");
    const ruleOffer =
      once.length === 1 &&
      object(context) &&
      nonempty(context.projectId) &&
      nonempty(context.toolId) &&
      typeof context.actionDigest === "string" &&
      /^[0-9a-f]{64}$/.test(context.actionDigest)
        ? {
            onceOptionId: once[0].optionId,
            projectId: context.projectId,
            toolId: context.toolId,
            actionDigest: context.actionDigest,
            commandLabel: nonempty(context.commandLabel) ? context.commandLabel : undefined,
          }
        : undefined;
    return {
      ...base,
      method: v.method,
      toolCall: {
        toolCallId: tool.toolCallId,
        title: tool.title,
        kind: typeof tool.kind === "string" ? tool.kind : undefined,
        ...("rawInput" in tool && tool.rawInput !== undefined ? { rawInput: tool.rawInput } : {}),
        ...("content" in tool && tool.content !== undefined ? { content: tool.content } : {}),
      },
      ruleOffer,
      options: p.options.map(({ optionId, name, kind }) => ({ optionId, name, kind })),
    };
  }
  if (v.method !== "elicitation/create" || (p.mode !== "url" && p.mode !== "form") || !nonempty(p.message))
    return null;
  if (
    (Object.hasOwn(p, "sessionId") && p.sessionId !== lane.sessionId) ||
    (Object.hasOwn(p, "session_id") && p.session_id !== lane.sessionId)
  )
    return null;
  if (p.mode === "url" ? !nonempty(p.url) : !object(p.requestedSchema)) return null;
  return {
    ...base,
    method: v.method,
    mode: p.mode,
    message: p.message,
    requestedSchema: object(p.requestedSchema) ? p.requestedSchema : undefined,
    url: typeof p.url === "string" ? p.url : undefined,
    elicitationId: typeof p.elicitationId === "string" ? p.elicitationId : undefined,
  };
}

function readNativeEvidence(value: unknown): NativeEvidence | undefined {
  if (!object(value)) return undefined;
  const { trackerContinuous, elapsedMs } = value;
  // The daemon omits unknown values; absent and null both mean unknown.
  const keyInputAfterAsk = value.keyInputAfterAsk === undefined ? null : value.keyInputAfterAsk;
  const emptyAnswers = value.emptyAnswers === undefined ? null : value.emptyAnswers;
  if (typeof trackerContinuous !== "boolean" ||
      (typeof keyInputAfterAsk !== "boolean" && keyInputAfterAsk !== null) ||
      (typeof emptyAnswers !== "boolean" && emptyAnswers !== null) ||
      typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs < 0) return undefined;
  return { trackerContinuous, keyInputAfterAsk, emptyAnswers, elapsedMs };
}

export function readSettlement(v: unknown): HookSettlement | null {
  if (!object(v) || !nonempty(v.requestId) || !finite(v.settledAtMs)) return null;
  const { state, resolvedBy } = v;
  if (state !== "settled" && state !== "dismissed" && state !== "expired" && state !== "delivery_unknown")
    return null;
  if (!nonempty(resolvedBy)) return null;
  const nativeEvidence = readNativeEvidence(v.nativeEvidence);
  return {
    requestId: v.requestId,
    state,
    resolvedBy,
    settledAtMs: v.settledAtMs,
    selectedOptionId: typeof v.selectedOptionId === "string" ? v.selectedOptionId : undefined,
    error:
      v.error === "persistence_failed" || v.error === "request_detached" ? v.error : undefined,
    ...(nativeEvidence ? { nativeEvidence } : {}),
    ...(typeof v.firstWinner === "boolean" ? { firstWinner: v.firstWinner } : {}),
  };
}

/** Scrub the live body. A late-answer card keeps only its display fields. */
export function retired(row: LaneHookRequest, receipt: HookSettlement): LaneHookRequest {
  const status = {
    state: receipt.state,
    settledAtMs: receipt.settledAtMs,
    resolvedBy: receipt.resolvedBy,
    selectedOptionId: receipt.selectedOptionId,
    error: receipt.error,
    ...(receipt.nativeEvidence ? { nativeEvidence: receipt.nativeEvidence } : {}),
    submitting: false,
  };
  const settled = { ...row, ...status };
  if (settled.method === "session/request_permission") {
    return {
      ...settled,
      toolCall: { toolCallId: settled.toolCall.toolCallId, title: "Tool approval" },
      options: [],
      ruleOffer: undefined,
    };
  }
  const canAnswerLate = codexGaveUp(settled) || isCodexNeutralResolution(settled);
  return {
    ...settled,
    message: canAnswerLate ? settled.message : "Request",
    lateAnswer: canAnswerLate ? lateAnswerForm(settled.requestedSchema) : undefined,
    url: undefined,
    requestedSchema: undefined,
    elicitationId: undefined,
  };
}
