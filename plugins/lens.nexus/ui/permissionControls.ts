// Project Gateway-owned permissions and form elicitations into the existing chat control request capability.
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import type {
  ControlRequestContract,
  ControlRequestFormField,
  ControlRequestFormFieldOption,
  ControlRequestFormOtherField,
  ControlRequestFormPrompt,
  ControlRequestSettledNotice,
} from "@/ui/workbench/contracts/types";
import {
  extractControlCommandPreview,
  extractControlRequestDetails,
} from "@/ui/features/chat/controlRequestFormat";
import type { ExactAgentIdentity } from "./exactAgentSideChat";
import type { HookRequestStore, LaneHookRequest, RuleDispatchOutcome } from "./hookRequests";

export type PermissionRuleConfirmation = {
  requestId: string;
  projectId: string;
  toolId: string;
  commandLabel?: string;
  actionDigest: string;
  confirm(): Promise<RuleDispatchOutcome>;
};

type Permission = Extract<LaneHookRequest, { method: "session/request_permission" }>;
type FormElicitation = Extract<LaneHookRequest, { method: "elicitation/create" }> & { mode: "form" };
const EMPTY: readonly LaneHookRequest[] = [];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `_meta.isSecret === true` on a requested-schema property. */
function isSecretProp(value: unknown): boolean {
  return isPlainObject(value) && isPlainObject(value._meta) && value._meta.isSecret === true;
}

/**
 * An unpaired `<base>_other` free-text field (its base has no choices) is secret when its base
 * question is secret, independently of choice pairing.
 */
function isWriteInOf(properties: Record<string, unknown>, id: string): boolean {
  if (!id.endsWith("_other")) return false;
  const baseId = id.slice(0, -"_other".length);
  return baseId.length > 0 && Object.hasOwn(properties, baseId);
}

function isSecretBaseOfOther(properties: Record<string, unknown>, id: string): boolean {
  if (!id.endsWith("_other")) return false;
  const baseId = id.slice(0, -"_other".length);
  return baseId.length > 0 && Object.hasOwn(properties, baseId) && isSecretProp(properties[baseId]);
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readOptionDescription(rec: Record<string, unknown>): string | undefined {
  const direct = trimmedString(rec.description);
  if (direct) return direct;
  if (isPlainObject(rec._meta)) {
    return trimmedString(rec._meta.description);
  }
  return undefined;
}

function readChoiceArray(raw: unknown): ControlRequestFormFieldOption[] {
  if (!Array.isArray(raw)) return [];
  const out: ControlRequestFormFieldOption[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.const !== "string") continue;
    const description = readOptionDescription(item);
    out.push({
      value: item.const,
      label: trimmedString(item.title) ?? item.const,
      ...(description ? { description } : {}),
    });
  }
  return out;
}

function readSchemaOptions(prop: Record<string, unknown>): ControlRequestFormFieldOption[] {
  const fromOneOf = readChoiceArray(prop.oneOf);
  if (fromOneOf.length > 0) return fromOneOf;
  const fromAnyOf = readChoiceArray(prop.anyOf);
  if (fromAnyOf.length > 0) return fromAnyOf;
  if (Array.isArray(prop.enum)) {
    const names = Array.isArray(prop.enumNames) ? prop.enumNames : [];
    const out: ControlRequestFormFieldOption[] = [];
    for (let i = 0; i < prop.enum.length; i += 1) {
      const value = prop.enum[i];
      if (typeof value !== "string") continue;
      out.push({
        value,
        label: trimmedString(names[i]) ?? value,
      });
    }
    if (out.length > 0) return out;
  }
  return [];
}

function isPlainTextOtherProp(raw: unknown): raw is Record<string, unknown> {
  if (!isPlainObject(raw)) return false;
  if (raw.type !== undefined && raw.type !== "string") return false;
  return readSchemaOptions(raw).length === 0;
}

export function parseRequestedSchema(schema: Record<string, unknown> | undefined): {
  prompt: ControlRequestFormPrompt;
  hasExoticSchema: boolean;
} {
  let hasExoticSchema = false;
  const properties = isPlainObject(schema?.properties) ? schema.properties : {};
  if (schema && schema.properties !== undefined && !isPlainObject(schema.properties)) {
    hasExoticSchema = true;
  }
  const requiredSet = new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );

  // Detect Slice 2C paired `<id>` + `<id>_other` companion fields so they render as one logical question.
  const pairedOtherByBase = new Map<string, ControlRequestFormOtherField>();
  const pairedOtherIds = new Set<string>();
  for (const [id, rawProp] of Object.entries(properties)) {
    if (!isPlainObject(rawProp)) continue;
    const isSingle = readSchemaOptions(rawProp).length > 0;
    const isMulti =
      rawProp.type === "array" && isPlainObject(rawProp.items) && readSchemaOptions(rawProp.items).length > 0;
    if (!isSingle && !isMulti) continue;
    const otherId = `${id}_other`;
    if (!Object.hasOwn(properties, otherId)) continue;
    const otherRaw = properties[otherId];
    if (!isPlainTextOtherProp(otherRaw)) continue;
    const description = trimmedString(otherRaw.description);
    // The free-text companion of a secret question is secret too.
    const otherSecret = isSecretProp(otherRaw) || isSecretProp(rawProp);
    pairedOtherByBase.set(id, {
      id: otherId,
      label: trimmedString(otherRaw.title) ?? `${trimmedString(rawProp.title) ?? id} (Other)`,
      ...(description ? { description } : {}),
      ...(otherSecret ? { secret: true } : {}),
    });
    pairedOtherIds.add(otherId);
  }

  const fields: ControlRequestFormField[] = [];
  const initialValues: Record<string, unknown> = {};

  for (const [id, rawProp] of Object.entries(properties)) {
    if (pairedOtherIds.has(id)) continue;
    const required = requiredSet.has(id);
    if (!isPlainObject(rawProp)) {
      hasExoticSchema = true;
      fields.push({ id, label: id, type: "text", required });
      continue;
    }
    const label = trimmedString(rawProp.title) ?? id;
    const description = trimmedString(rawProp.description);
    const otherField = pairedOtherByBase.get(id);
    // T-479: an Other box starts empty. A provider default there would be posted as if the
    // operator had typed it, overriding the base question's own default.

    const singleOptions = readSchemaOptions(rawProp);
    if (singleOptions.length > 0) {
      fields.push({
        id,
        label,
        type: "single",
        required,
        ...(description ? { description } : {}),
        options: singleOptions,
        ...(otherField ? { otherField } : {}),
      });
      if (typeof rawProp.default === "string") initialValues[id] = rawProp.default;
      continue;
    }

    if (rawProp.type === "array") {
      const multiOptions = isPlainObject(rawProp.items) ? readSchemaOptions(rawProp.items) : [];
      if (multiOptions.length > 0) {
        fields.push({
          id,
          label,
          type: "multi",
          required,
          ...(description ? { description } : {}),
          options: multiOptions,
          ...(otherField ? { otherField } : {}),
        });
        if (Array.isArray(rawProp.default)) {
          initialValues[id] = rawProp.default.filter((item): item is string => typeof item === "string");
        }
        continue;
      }
      hasExoticSchema = true;
      fields.push({
        id,
        label,
        type: "text",
        required,
        ...(description ? { description } : {}),
      });
      continue;
    }

    if (rawProp.type === "boolean") {
      fields.push({
        id,
        label,
        type: "bool",
        required,
        ...(description ? { description } : {}),
      });
      if (typeof rawProp.default === "boolean") initialValues[id] = rawProp.default;
      continue;
    }

    if (rawProp.type === "number" || rawProp.type === "integer") {
      fields.push({
        id,
        label,
        type: "number",
        required,
        ...(description ? { description } : {}),
      });
      if (typeof rawProp.default === "number" && Number.isFinite(rawProp.default)) {
        initialValues[id] = rawProp.default;
      }
      continue;
    }

    if (rawProp.type !== undefined && rawProp.type !== "string") {
      hasExoticSchema = true;
    }
    const writeIn = isWriteInOf(properties, id);
    fields.push({
      id,
      label,
      type: "text",
      required,
      ...(description ? { description } : {}),
      ...(isSecretProp(rawProp) || isSecretBaseOfOther(properties, id) ? { secret: true } : {}),
      ...(writeIn ? { writeIn: true } : {}),
    });
    // An unpaired write-in starts empty too; ordinary text fields keep their default.
    if (!writeIn && typeof rawProp.default === "string") initialValues[id] = rawProp.default;
  }

  return {
    prompt: {
      fields,
      ...(Object.keys(initialValues).length > 0 ? { initialValues } : {}),
    },
    hasExoticSchema,
  };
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
      (row.method === "elicitation/create" && row.mode !== "form")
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
): ControlRequestContract {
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
    metadata: {},
    presentation: {
      kind: "permission",
      kicker: `${agentLabel} · ${request.harness}`,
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
  request: FormElicitation,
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

/**
 * T-465 follow-up: Codex closed this question itself before anyone answered (its terminal gives
 * up after ~2 minutes). Nexus settles that as expired/timeout. The card stays, saying so, and an
 * answer typed into it afterwards goes to the agent as an ordinary message.
 */
export function codexGaveUp(row: LaneHookRequest): row is FormElicitation {
  return (
    row.harness === "codex" &&
    row.method === "elicitation/create" &&
    row.mode === "form" &&
    row.state === "expired" &&
    row.resolvedBy === "timeout"
  );
}

/** Any field of the offered form is secret: a late answer would be recorded in the transcript. */
function hasSecretField(request: FormElicitation): boolean {
  const props = isPlainObject(request.requestedSchema?.properties) ? request.requestedSchema.properties : {};
  return Object.values(props).some((prop) => isSecretProp(prop));
}

/** The message a late answer sends: the question's headings and the answers, as plain text. */
export function lateAnswerText(request: FormElicitation, content: Record<string, unknown>): string {
  const { prompt } = parseRequestedSchema(request.requestedSchema);
  const parts: string[] = [];
  for (const field of prompt.fields) {
    const other = field.otherField ? content[field.otherField.id] : undefined;
    const value = typeof other === "string" && other.trim() ? other : content[field.id];
    if (value === undefined || value === null || value === "") continue;
    const text = Array.isArray(value) ? value.map(String).join(", ") : String(value);
    parts.push(`${field.label}: ${text}`);
  }
  const answer = parts.length > 0 ? parts.join("; ") : "(no answer)";
  return `Your question "${request.message}" timed out before I answered. My answer: ${answer}`;
}

function lateAnswerControl(
  request: FormElicitation,
  agentLabel: string,
  sendLateAnswer: ((text: string) => Promise<void>) | undefined,
  dismiss: () => void,
): ControlRequestContract {
  const secret = hasSecretField(request);
  const canSend = Boolean(sendLateAnswer) && !secret;
  const base = formElicitationControl(request, agentLabel, true, async () => undefined);
  return {
    ...base,
    key: `${base.key}:gave-up`,
    answering: false,
    allowedActions: canSend ? ["accept", "decline"] : ["decline"],
    presentation: {
      ...base.presentation!,
      kicker: `${agentLabel} · codex`,
      title: canSend ? "Codex gave up waiting" : "Codex gave up waiting · answer in the terminal",
      detail: canSend ? `${request.message} · your answer will be sent as a message` : request.message,
      actionLabels: { accept: "Send late answer", decline: "Dismiss" },
      actionTones: { accept: "primary", decline: "default" },
      ...(canSend ? {} : { formPrompt: { fields: [] } }),
    },
    async respond(action, payload) {
      if (action === "decline" || action === "cancel") {
        dismiss();
        return;
      }
      if (action !== "accept" || !canSend || !sendLateAnswer) throw new Error("This question can only be answered in the terminal.");
      await sendLateAnswer(lateAnswerText(request, (payload ?? {}) as Record<string, unknown>));
      dismiss();
    },
  };
}

export function usePermissionControls(
  store: Pick<HookRequestStore, "watchLane" | "forLane" | "subscribe" | "reply" | "alwaysAllow">,
  lane: ExactAgentIdentity | null,
  agentLabel: string,
  canAnswer: boolean,
  /** Sends a message to this lane's agent; enables late answers after Codex gave up waiting. */
  sendLateAnswer?: (text: string) => Promise<void>,
) {
  useEffect(() => (lane ? store.watchLane(lane) : undefined), [lane, store]);
  const [dismissedGaveUp, setDismissedGaveUp] = useState<ReadonlySet<string>>(() => new Set());
  const snapshot = useCallback(() => (lane ? store.forLane(lane) : EMPTY), [lane, store]);
  const rows = useSyncExternalStore(store.subscribe, snapshot, snapshot);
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
      await store.reply(request, answer);
    };
    const pending = rows.filter(
      (request): request is Permission | FormElicitation =>
        request.state === "pending" &&
        (request.method === "session/request_permission" ||
          (request.method === "elicitation/create" && request.mode === "form")),
    );
    const gaveUp = rows.filter(
      (row): row is FormElicitation => codexGaveUp(row) && !dismissedGaveUp.has(row.requestId),
    );
    const requests = [
      ...pending.map((request) =>
        request.method === "session/request_permission"
          ? permissionControl(request, agentLabel, canAnswer, reply)
          : formElicitationControl(request, agentLabel, canAnswer, reply),
      ),
      ...gaveUp.map((request) =>
        lateAnswerControl(request, agentLabel, canAnswer ? sendLateAnswer : undefined, () =>
          setDismissedGaveUp((previous) => new Set(previous).add(request.requestId)),
        ),
      ),
    ];
    const settledNotice = requests.length === 0 ? buildSettledNotice(rows) : null;
    const ruleOffers: PermissionRuleConfirmation[] = [];
    for (const request of pending) {
      if (request.method !== "session/request_permission" || !canAnswer || request.submitting || !request.ruleOffer) {
        continue;
      }
      const { projectId, toolId, actionDigest, commandLabel } = request.ruleOffer;
      ruleOffers.push({
        requestId: request.requestId,
        projectId,
        toolId,
        actionDigest,
        commandLabel,
        async confirm() {
          if (!binding.active) throw new Error("This lane is no longer active.");
          return store.alwaysAllow(request);
        },
      });
    }
    const ruleSettlements = rows.flatMap((request) =>
      request.state === "settled" && request.resolvedBy === "lens" && request.approvalRuleId
        ? [{ requestId: request.requestId, ruleId: request.approvalRuleId }]
        : [],
    );
    return { requests, settledNotice, ruleOffers, ruleSettlements };
  }, [rows, lane, agentLabel, canAnswer, binding, store, sendLateAnswer, dismissedGaveUp]);
}
