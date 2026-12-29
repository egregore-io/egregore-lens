import type { SessionModelBinding } from "./sessionModelState";

type NativeValue = { id: string; label: string; description?: string };
export type EffortAvailability = "available" | "unavailable" | "unsupported";
export type NativeChoice = NativeValue & {
  configId?: string;
  efforts?: string[];
  effortAvailability?: EffortAvailability;
  resolvedModelId?: string;
  alias?: boolean;
  offerKey?: string;
};
export type NativeModelObservation = {
  kind: "configured" | "responseReported";
  modelId: string;
  source: string;
  observedAt: number;
  effort?: string;
  choiceId?: string;
};
export type NativeSwitchFact = {
  modelId: string; observedAt: number; requestedModelId?: string; effort?: string; requestId?: number; bindingId?: string;
  /** Wire producer evidence; a generic rejected slot is not a provider refusal. */
  failure?: "not-sent" | "native-refusal";
  modelNotFound?: true;
};
export type NativeSwitchWait = "waiting_for_turn" | "waiting_for_native_proof" | "waiting_for_composer";
export type NativeSwitchFacts = { wait?: NativeSwitchWait; requested?: NativeSwitchFact; sent?: NativeSwitchFact; confirmed?: NativeSwitchFact; rejected?: NativeSwitchFact; notSent?: NativeSwitchFact; unconfirmed?: NativeSwitchFact };

/** A session select option beside the model, such as an ACP thought level or mode. */
export type NativeConfigOption = {
  configId: string;
  label: string;
  /** "reasoning" marks the effort control, whatever id the agent gave it. */
  role?: "reasoning";
  current: NativeValue | null;
  values: NativeValue[];
  /** The exact session offers session/set_config_option for it. */
  writable: boolean;
  /** Opaque identity of this displayed offer: Gateway, exact agent/session,
   * native runtime, catalog revision, option and its values. A control
   * rendered for one runtime cannot write to a replacement. */
  offerKey: string;
};

export type SessionHistoryCapabilities = {
  canFork: boolean;
  canRewind: boolean;
  forkReason?: string | null;
  rewindReason?: string | null;
  restoresFiles: boolean;
  granularity: "message" | "turn";
  rewindInPlace?: boolean;
};

export type AcpModelCatalog = {
  runtimeId: string;
  /** Stable binding key for the exact Gateway/agent/session/runtime owner
   * across catalog reads and revisions. */
  bindingKey?: string;
  backend: "acp" | "headed" | "unsupported";
  historyCapabilities?: SessionHistoryCapabilities;
  reported: NativeModelObservation | null;
  switchFacts: NativeSwitchFacts;
  globalDefaultRisk: boolean;
  nativeBindingId?: string;
  note?: string;
  revision: number;
  current: NativeValue | null;
  effort: NativeValue | null;
  /** Non-model select options in the agent's order; the reasoning one first. */
  options: NativeConfigOption[];
  displayModels: NativeValue[];
  choices: NativeChoice[];
  effortAvailability?: EffortAvailability;
  effortReason?: string;
  readOnlyReason: string | null;
};

function isEffortAvailability(value: unknown): value is EffortAvailability {
  return value === "available" || value === "unavailable" || value === "unsupported";
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// ACP select options can be flat or grouped once. IDs stay opaque.
function values(option: Record<string, unknown> | null): NativeValue[] {
  if (!Array.isArray(option?.options)) return [];
  const rows = option.options.flatMap(raw => {
    const group = object(raw);
    return Array.isArray(group?.options) ? group.options : [raw];
  });
  return rows.flatMap(raw => {
    const row = object(raw);
    return row && text(row.value) && text(row.name)
      ? [{ id: row.value, label: row.name, ...(text(row.description) ? { description: row.description } : {}) }] : [];
  });
}

// Gateway r8a reports native model evidence here; this is not a configured-
// prompt apply receipt and must not grant Lens selection or submit authority.
function validReportedActive(value: unknown): boolean {
  if (value === null) return true;
  const report = object(value);
  return report !== null && (report.kind === "configured" || report.kind === "responseReported")
    && text(report.modelId) && text(report.source) && Number.isSafeInteger(report.observedAt)
    && (report.effort === undefined || report.effort === null || typeof report.effort === "string")
    && (report.choiceId === undefined || report.choiceId === null || text(report.choiceId));
}

function switchFacts(value: unknown): NativeSwitchFacts {
  const state = object(value);
  const facts: NativeSwitchFacts = {};
  for (const slot of ["requested", "sent", "confirmed", "rejected", "notSent", "unconfirmed"] as const) {
    const fact = object(state?.[slot]);
    if (fact && text(fact.modelId) && Number.isSafeInteger(fact.observedAt)
      && (slot !== "confirmed" || text(fact.source))) {
      const notSent = slot === "notSent" || (slot === "rejected" && fact.reason === "model_command_not_sent");
      const nativeRefusal = slot === "rejected" && (
        (fact.source === "codex.appserver.turn/start" && fact.reason === "turn_start_rejected") ||
        (fact.source === "codex.appserver.turn_error" && fact.reason === "model_not_found")
      );
      facts[slot] = { modelId: fact.modelId, observedAt: Number(fact.observedAt),
        ...(notSent ? { failure: "not-sent" as const } : nativeRefusal ? { failure: "native-refusal" as const } : {}),
        ...(nativeRefusal && fact.reason === "model_not_found" ? { modelNotFound: true as const } : {}),
        ...(text(fact.requestedModelId) ? { requestedModelId: fact.requestedModelId } : {}),
        ...(typeof fact.effort === "string" ? { effort: fact.effort } : {}),
        ...(text(fact.bindingId) && fact.bindingId.length <= 256 ? { bindingId: fact.bindingId } : {}),
        ...(Number.isSafeInteger(fact.requestId) && Number(fact.requestId) > 0 ? { requestId: Number(fact.requestId) } : {}) };
    }
  }
  if (state?.reason === "waiting_for_turn" || state?.reason === "waiting_for_composer") {
    facts.wait = state.reason;
  } else if (state?.reason === "waiting_for_native_proof" || state?.reason === "waiting_for_idle") {
    // Older headed daemons use this generic label even when idle is unknown.
    facts.wait = "waiting_for_native_proof";
  }
  return facts;
}

function displayed(id: unknown, options: NativeValue[]): NativeValue | null {
  return text(id) ? options.find(option => option.id === id) ?? { id, label: id } : null;
}

// Each parse mints a load number that never repeats in this page. Every model
// and option offer carries it, so a control rendered from an earlier load is
// refused even when a later load has the same wire tuple (A -> B -> A source
// retirement, or an identical re-read under another viewer).
let catalogLoads = 0;

/** Gateway reason that gates native model switching only; other advertised
 * native options stay writable under it. */
const MODEL_ONLY_UNAVAILABLE = "native_model_configuration_unverified";

export function parseAcpModelCatalog(
  payload: Record<string, unknown>, binding: SessionModelBinding,
): AcpModelCatalog | null {
  const source = object(payload.binding);
  if (payload.version !== 1 || source?.agentId !== binding.agentId || source.sessionId !== binding.sessionId
    || !text(source.runtimeId) || !Number.isSafeInteger(payload.revision) || Number(payload.revision) < 0
    || (payload.backend !== "acp" && payload.backend !== "headed" && payload.backend !== "unsupported")
    || (payload.availability !== "available" && payload.availability !== "unavailable" && payload.availability !== "unsupported")
    || (payload.reason !== null && typeof payload.reason !== "string") || !validReportedActive(payload.reportedActive)
    || !Array.isArray(payload.configOptions) || !Array.isArray(payload.selectors)
    || !Array.isArray(payload.configured) || !Array.isArray(payload.methods)
    || !payload.methods.every(method => typeof method === "string")) return null;

  const choices: NativeChoice[] = [];
  const headed = object(payload.modelCatalog);
  const rawPayloadEffortAvailability = payload.effortAvailability;
  const rawHeadedEffortAvailability = headed?.effortAvailability;
  if (
    (rawPayloadEffortAvailability !== undefined && rawPayloadEffortAvailability !== null && !isEffortAvailability(rawPayloadEffortAvailability))
    || (rawHeadedEffortAvailability !== undefined && rawHeadedEffortAvailability !== null && !isEffortAvailability(rawHeadedEffortAvailability))
  ) {
    return null;
  }
  const topEffortAvailability: EffortAvailability | undefined =
    rawHeadedEffortAvailability === "unavailable" || rawHeadedEffortAvailability === "unsupported"
      ? rawHeadedEffortAvailability
      : rawPayloadEffortAvailability === "unavailable" || rawPayloadEffortAvailability === "unsupported"
        ? rawPayloadEffortAvailability
        : isEffortAvailability(rawHeadedEffortAvailability)
          ? rawHeadedEffortAvailability
          : isEffortAvailability(rawPayloadEffortAvailability)
            ? rawPayloadEffortAvailability
            : undefined;
  if (payload.backend === "headed" && headed) {
    if (!text(headed.source) || !Array.isArray(headed.options)
      || (headed.globalDefaultRisk !== undefined && typeof headed.globalDefaultRisk !== "boolean")
      || (headed.note !== undefined && headed.note !== null && typeof headed.note !== "string")
      || (headed.effortReason !== undefined && headed.effortReason !== null && typeof headed.effortReason !== "string")) return null;
    for (const raw of headed.options) {
      const option = object(raw);
      if (!option || !text(option.modelId) || typeof option.name !== "string"
        || !Array.isArray(option.efforts) || !option.efforts.every(v => typeof v === "string")
        || (option.alias !== undefined && option.alias !== null && typeof option.alias !== "boolean")
        || (option.description !== undefined && option.description !== null && typeof option.description !== "string")
        || (option.effortAvailability !== undefined && option.effortAvailability !== null && !isEffortAvailability(option.effortAvailability))
        || (option.resolvedModelId !== undefined && option.resolvedModelId !== null && !text(option.resolvedModelId))
        || (option.resolvedModel !== undefined && option.resolvedModel !== null && !text(option.resolvedModel))) return null;
      const resolvedModelId = text(option.resolvedModelId)
        ? option.resolvedModelId
        : text(option.resolvedModel)
          ? option.resolvedModel
          : undefined;
      if (payload.availability === "available" && payload.methods.includes("_nexus/session/queue_model_switch")) {
        choices.push({
          id: option.modelId,
          // lens-id-allow: model identifier recognized by users
          label: option.name || option.modelId,
          efforts: option.efforts,
          ...(isEffortAvailability(option.effortAvailability) ? { effortAvailability: option.effortAvailability } : {}),
          ...(resolvedModelId ? { resolvedModelId } : {}),
          ...(option.alias === true ? { alias: true } : {}),
          ...(text(option.description) ? { description: option.description } : {}),
        });
      }
    }
  }
  const currentIds: string[] = [];
  const names = new Map<string, string | null>();
  function recordName(id: string, label: string) {
    const previous = names.get(id);
    names.set(id, previous === undefined || previous === label ? label : null);
  }
  const configured = new Map(payload.configured.map(raw => {
    const entry = object(raw);
    return [entry?.configId, entry?.value];
  }));
  const canConfigure = payload.availability === "available" && payload.methods.includes("session/set_config_option");
  // Option writability is separate from model writability: a model-only gate
  // leaves the session's advertised non-model selects writable. Any other
  // unavailable/unsupported state keeps them read-only.
  const canConfigureOptions = payload.backend === "acp" && payload.methods.includes("session/set_config_option")
    && (payload.availability === "available"
      || (payload.availability === "unavailable" && payload.reason === MODEL_ONLY_UNAVAILABLE));
  const load = ++catalogLoads;
  for (const raw of payload.selectors) {
    const selector = object(raw);
    if (selector?.type !== "select" || selector.category !== "model" || !text(selector.id)) continue;
    const configId = selector.id;
    const options = values(selector);
    const currentId = configured.get(configId);
    if (text(currentId)) currentIds.push(currentId);
    for (const value of options) {
      recordName(value.id, value.label);
      if (canConfigure) choices.push({ ...value, configId });
    }
  }
  // Native legacy models can supply the configured identity, but the Gateway
  // offers no legacy set_model method. Never derive writable options from them.
  const models = object(payload.models);
  const legacyId = models?.currentModelId;
  if (Array.isArray(models?.availableModels)) {
    for (const raw of models.availableModels) {
      const model = object(raw);
      if (text(model?.modelId) && text(model.name)) recordName(model.modelId, model.name);
    }
  }
  if (headed && Array.isArray(headed.options)) {
    for (const raw of headed.options) {
      const option = object(raw);
      // lens-id-allow: model identifier recognized by users
      if (option && text(option.modelId) && typeof option.name === "string") recordName(option.modelId, option.name || option.modelId);
    }
  }
  // Ambiguous selector IDs cannot be selected through a model-only chip.
  const switchOwner = object(payload.modelSwitch)?.bindingId;
  const nativeBindingId = text(switchOwner) && switchOwner.length <= 256 ? switchOwner : undefined;
  const choiceCounts = new Map<string, number>();
  for (const choice of choices) choiceCounts.set(choice.id, (choiceCounts.get(choice.id) ?? 0) + 1);
  const uniqueChoices = choices.filter(choice => choiceCounts.get(choice.id) === 1).map(choice => ({ ...choice,
    // Same full identity as option offers, including this read's load stamp.
    offerKey: JSON.stringify([load, binding.gateway, binding.agentId, binding.sessionId, source.runtimeId, payload.revision,
      choice.id, choice.configId ?? null, choice.efforts ?? [], nativeBindingId ?? null]),
  }));
  const displayModels = Array.from(names).flatMap(([id, label]) => label === null ? [] : [{ id, label }]);
  const currentId = currentIds.length === 0 ? legacyId
    : currentIds.length === 1 ? currentIds[0] : null;
  const isEffort = (option: Record<string, unknown> | null) => option?.type === "select" &&
    (option.category === "thought_level" ||
      ((option.category == null || option.category === "" || option.category === "other") &&
        typeof option.id === "string" &&
        /^(reasoning|reasoning_effort|effort|thought_level|thinking_level)$/i.test(option.id)));
  const effort = payload.configOptions.map(object).find(isEffort);
  // Every other select the agent offers besides its model, such as a mode.
  // Model selectors stay on the model list; booleans need a native opt-in.
  const modelConfigIds = new Set(payload.selectors.flatMap(raw => {
    const selector = object(raw);
    return selector && text(selector.id) ? [selector.id] : [];
  }));
  const optionIds = new Set<string>();
  const options = payload.configOptions.map(object).flatMap((option): NativeConfigOption[] => {
    if (option?.type !== "select" || !text(option.id) || option.category === "model"
      || modelConfigIds.has(option.id) || optionIds.has(option.id)) return [];
    const offered = values(option);
    if (offered.length === 0) return [];
    optionIds.add(option.id);
    return [{
      configId: option.id,
      label: text(option.name) ? option.name : option.id,
      ...(isEffort(option) ? { role: "reasoning" as const } : {}),
      current: displayed(option.currentValue, offered),
      values: offered,
      writable: canConfigureOptions,
      offerKey: JSON.stringify([load, binding.gateway, binding.agentId, binding.sessionId, source.runtimeId,
        payload.revision, option.id, offered.map(value => value.id)]),
    }];
  }).sort((left, right) => Number(right.role === "reasoning") - Number(left.role === "reasoning"));
  const rawHistoryCaps = object(payload.historyCapabilities);
  const historyCapabilities: SessionHistoryCapabilities | undefined =
    rawHistoryCaps &&
    typeof rawHistoryCaps.canFork === "boolean" &&
    typeof rawHistoryCaps.canRewind === "boolean"
      ? {
          canFork: rawHistoryCaps.canFork,
          canRewind: rawHistoryCaps.canRewind,
          forkReason: typeof rawHistoryCaps.forkReason === "string" ? rawHistoryCaps.forkReason : null,
          rewindReason: typeof rawHistoryCaps.rewindReason === "string" ? rawHistoryCaps.rewindReason : null,
          restoresFiles: rawHistoryCaps.restoresFiles === true,
          granularity: rawHistoryCaps.granularity === "message" ? "message" : "turn",
          ...(typeof rawHistoryCaps.rewindInPlace === "boolean"
            ? { rewindInPlace: rawHistoryCaps.rewindInPlace }
            : {}),
        }
      : undefined;
  return {
    runtimeId: source.runtimeId,
    ...(nativeBindingId
      ? { bindingKey: JSON.stringify([binding.gateway, binding.agentId, binding.sessionId, source.runtimeId, nativeBindingId]) }
      : {}),
    backend: payload.backend, revision: Number(payload.revision),
    ...(historyCapabilities ? { historyCapabilities } : {}),
    reported: payload.reportedActive as NativeModelObservation | null,
    switchFacts: switchFacts(payload.modelSwitch), ...(nativeBindingId ? { nativeBindingId } : {}), globalDefaultRisk: headed?.globalDefaultRisk === true,
    ...(typeof headed?.note === "string" ? { note: headed.note } : {}),
    current: displayed(currentId, displayModels), displayModels,
    effort: displayed(effort?.currentValue, values(effort ?? null)), options, choices: uniqueChoices,
    ...(isEffortAvailability(topEffortAvailability) ? { effortAvailability: topEffortAvailability } : {}),
    ...(text(headed?.effortReason) ? { effortReason: headed.effortReason } : {}),
    readOnlyReason: uniqueChoices.length ? null : payload.reason === "native_model_configuration_unverified"
      ? "Model switching is disabled until it is verified for this agent."
      : "Switching models from Lens is not wired for this agent yet",
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function resolveHeadedActiveChoice(
  catalog: AcpModelCatalog,
  activeId: string | null,
): { choice: NativeChoice; effort: string | null; aliasMatch: boolean } | null {
  if (!activeId || catalog.backend !== "headed") return null;
  const sameReport = catalog.reported?.modelId === activeId ? catalog.reported : null;
  // Exact same-snapshot choiceId evidence from reportedActive (e.g. Claude statusline).
  if (sameReport?.choiceId) {
    const byChoiceId = catalog.choices.find((value) => value.id === sameReport.choiceId);
    if (byChoiceId) {
      return {
        choice: byChoiceId,
        effort: sameReport.effort ?? null,
        aliasMatch: byChoiceId.id !== activeId,
      };
    }
  }
  const exact = catalog.choices.find((value) => value.id === activeId);
  if (exact) {
    const effort =
      sameReport?.effort
        ? sameReport.effort
        : catalog.switchFacts.confirmed?.modelId === exact.id
          ? catalog.switchFacts.confirmed.effort ?? null
          : null;
    return { choice: exact, effort, aliasMatch: false };
  }
  // Effort-suffixed response ids (e.g. Antigravity's "<modelId>-<effort>").
  const suffixed = catalog.choices.flatMap((choice) => {
    const level = choice.efforts?.find((candidate) => activeId === `${choice.id}-${candidate}`);
    return level ? [{ choice, level }] : [];
  });
  if (suffixed.length === 1) {
    const { choice, level } = suffixed[0]!;
    const reportedEffort = sameReport?.effort ?? null;
    return { choice, effort: reportedEffort ?? level, aliasMatch: false };
  }
  // Explicit resolvedModelId match (e.g. Claude CLI initialize rows and "default").
  // When both an explicit row and "default" resolve to the same concrete model,
  // prefer the explicit non-default choice so exactly one row is highlighted.
  // Effort is attached ONLY when catalog.reported belongs to this exact activeId.
  const resolvedMatches = catalog.choices.filter((choice) => choice.resolvedModelId === activeId);
  if (resolvedMatches.length > 0) {
    const explicit = resolvedMatches.filter((choice) => choice.id !== "default");
    const chosen = explicit.length === 1 ? explicit[0] : resolvedMatches.length === 1 ? resolvedMatches[0] : null;
    if (chosen) {
      return {
        choice: chosen,
        effort: sameReport?.effort ?? null,
        aliasMatch: chosen.id !== activeId,
      };
    }
  }
  // Unambiguous family-alias match when a headed harness reports a versioned model id.
  // Effort is attached ONLY when catalog.reported belongs to this exact activeId.
  const aliasMatches = catalog.choices.filter((choice) => {
    if (!choice.alias || !choice.id.trim()) return false;
    const token = new RegExp(`(?:^|[-_/:])${escapeRegExp(choice.id)}(?:$|[-_/:])`, "i");
    return token.test(activeId);
  });
  if (aliasMatches.length === 1) {
    return {
      choice: aliasMatches[0]!,
      effort: sameReport?.effort ?? null,
      aliasMatch: true,
    };
  }
  return null;
}
