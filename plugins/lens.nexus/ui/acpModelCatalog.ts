import type { SessionModelBinding } from "./sessionModelState";

type NativeValue = { id: string; label: string };
type NativeChoice = NativeValue & { configId: string };

export type AcpModelCatalog = {
  runtimeId: string;
  revision: number;
  current: NativeValue | null;
  effort: NativeValue | null;
  displayModels: NativeValue[];
  choices: NativeChoice[];
  readOnlyReason: string | null;
};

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
    return row && text(row.value) && text(row.name) ? [{ id: row.value, label: row.name }] : [];
  });
}

// Gateway r8a reports native model evidence here; this is not a configured-
// prompt apply receipt and must not grant Lens selection or submit authority.
function validReportedActive(value: unknown): boolean {
  if (value === null) return true;
  const report = object(value);
  return report !== null && (report.kind === "configured" || report.kind === "responseReported")
    && text(report.modelId) && text(report.source) && Number.isSafeInteger(report.observedAt)
    && (report.effort === undefined || typeof report.effort === "string");
}

function displayed(id: unknown, options: NativeValue[]): NativeValue | null {
  return text(id) ? options.find(option => option.id === id) ?? { id, label: id } : null;
}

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
  const displayModels = Array.from(names).flatMap(([id, label]) => label === null ? [] : [{ id, label }]);
  const currentId = currentIds.length === 0 ? legacyId
    : currentIds.length === 1 && (!text(legacyId) || currentIds[0] === legacyId) ? currentIds[0] : null;
  const effort = payload.configOptions.map(object).find(option => option?.type === "select" &&
    (option.category === "thought_level" ||
      (option.category == null && (option.id === "reasoning" || option.id === "effort"))));
  return {
    runtimeId: source.runtimeId, revision: Number(payload.revision),
    current: displayed(currentId, displayModels), displayModels,
    effort: displayed(effort?.currentValue, values(effort ?? null)), choices,
    readOnlyReason: choices.length ? null : "Switching models from Lens is not wired for this agent yet",
  };
}
