import { humanDisplayName } from "@/lib/humanLabels";
import type { LensRuntimeContract } from "@/runtime";
import type {
  ActiveProfileResult,
  ProfileMeta,
} from "@/runtime/types/profiles";
import type {
  InitResult,
  RewindSnapshotMeta,
  SessionDetailsResult,
  SessionMeta,
} from "@/runtime/types/sessions";
import type { RuntimeEventMeta } from "@/runtime/types/events";
import {
  CHAT_CACHE_SCHEMA_VERSION,
  type ChatCacheIdentity,
  type ChatUiRow,
} from "@/stores/session/sessions/displayShape/chatRowCache";
import type { SessionUiState } from "@/lib/sessionEvents";
import { useSessionStore } from "@/stores/session/store/sessionStore";
import { removeAgentLanesForSession } from "@/stores/session/agentLanes";
import { clearAguiComponentsForSession } from "./aguiComponentStore";
import type { ReasoningEffort } from "./types";
import { isRecord, numberFromUnknown, stringFromUnknown } from "./trace";

export function nestedRecord(
  value: Record<string, unknown> | null | undefined,
  key: string,
): Record<string, unknown> | null {
  const nested = value?.[key];
  return isRecord(nested) ? nested : null;
}

export function sessionMeta(details?: SessionDetailsResult | null): Record<string, unknown> {
  return isRecord(details?.meta) ? details.meta : {};
}

export function sessionProfileId(details?: SessionDetailsResult | null): string | null {
  const meta = sessionMeta(details);
  const profileSnapshot = nestedRecord(meta, "profile_snapshot");
  return (
    stringFromUnknown(meta.profile_id) ??
    stringFromUnknown(meta.source_profile_id) ??
    stringFromUnknown(profileSnapshot?.profile_id) ??
    stringFromUnknown(profileSnapshot?.source_profile_id) ??
    null
  );
}

export function sessionHistoryId(sessionId: string, details?: SessionDetailsResult | null): string {
  const meta = sessionMeta(details);
  return (
    stringFromUnknown(meta.history_id) ??
    stringFromUnknown(meta.agent_id) ??
    stringFromUnknown(meta.id) ??
    sessionId
  );
}

export function sessionCycleNumber(details?: SessionDetailsResult | null): number | null {
  const meta = sessionMeta(details);
  const currentCycle = nestedRecord(meta, "current_cycle");
  return (
    numberFromUnknown(meta.current_cycle_number) ??
    numberFromUnknown(meta.current_cycle) ??
    numberFromUnknown(currentCycle?.number) ??
    numberFromUnknown(currentCycle?.cycle) ??
    null
  );
}

export function sessionLatestEventSeq(details?: SessionDetailsResult | null): number | null {
  return numberFromUnknown(sessionMeta(details).latest_event_seq);
}

export function headMessageId(rows: readonly ChatUiRow[]): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const messageId = rows[index]?.payload.message?.id;
    if (messageId) return messageId;
  }
  return null;
}

export function messageRowCount(rows: readonly ChatUiRow[]): number {
  return rows.reduce(
    (total, row) => total + (row.kind === "message" ? 1 : 0),
    0,
  );
}

export function toolRowCount(rows: readonly ChatUiRow[]): number {
  return rows.reduce(
    (total, row) => total + (row.kind === "tool_call" ? 1 : 0),
    0,
  );
}

export function sessionToolEventCount(details?: SessionDetailsResult | null): number {
  return numberFromUnknown(sessionMeta(details).tool_event_count) ?? 0;
}

export function sessionChatHead(details?: SessionDetailsResult | null): {
  message_count: number | null;
  head_message_id: string | null;
} | null {
  const chatHead = nestedRecord(sessionMeta(details), "chat_head");
  if (!chatHead) return null;
  return {
    message_count: numberFromUnknown(chatHead.message_count),
    head_message_id: stringFromUnknown(chatHead.head_message_id),
  };
}

export function stringArrayFromUnknown(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function profileBundleFromRecord(
  profileId: string | null,
  raw: Record<string, unknown> | null | undefined,
  fallbackProvider?: string | null,
): ActiveProfileResult | null {
  if (!raw) return null;
  const id =
    profileId ??
    stringFromUnknown(raw.source_profile_id) ??
    stringFromUnknown(raw.id);
  if (!id) return null;
  const callModeRaw = stringFromUnknown(raw.call_mode);
  const callMode =
    callModeRaw === "call" ||
    callModeRaw === "acall" ||
    callModeRaw === "stream" ||
    callModeRaw === "astream" ||
    callModeRaw === "events"
      ? callModeRaw
      : "call";
  const scaffoldConfigs = isRecord(raw.scaffold_configs)
    ? raw.scaffold_configs
    : {};
  const agentSettings = isRecord(raw.agent_settings) ? raw.agent_settings : {};
  return {
    profile_id: id,
    source_profile_id: stringFromUnknown(raw.source_profile_id) ?? id,
    matched_profile_id: stringFromUnknown(raw.matched_profile_id),
    is_saved_match: Boolean(raw.is_saved_match ?? (!id.startsWith("current:"))),
    bundle: {
      id,
      source_profile_id: stringFromUnknown(raw.source_profile_id) ?? id,
      name: humanDisplayName(stringFromUnknown(raw.name), "Profile without a name", id),
      provider:
        stringFromUnknown(raw.provider) ?? fallbackProvider ?? "",
      scaffold_profile_id:
        stringFromUnknown(raw.scaffold_profile_id) ?? null,
      instructions:
        typeof raw.instructions === "string" ? raw.instructions : "",
      scaffolds: stringArrayFromUnknown(raw.scaffolds),
      scaffold_configs: scaffoldConfigs as Record<string, Record<string, unknown>>,
      call_mode: callMode as ActiveProfileResult["bundle"]["call_mode"],
      agent_settings: agentSettings,
      builtin: Boolean(raw.builtin),
      created_at: numberFromUnknown(raw.created_at) ?? 0,
      updated_at: numberFromUnknown(raw.updated_at) ?? 0,
    },
  };
}

export function activeProfileFromInit(init: InitResult): ActiveProfileResult | null {
  return profileBundleFromRecord(
    init.profile_id ?? null,
    isRecord(init.profile_bundle) ? init.profile_bundle : null,
    init.provider,
  );
}

export function sessionTerminalIsAssistant(session: SessionMeta | null | undefined) {
  const role =
    session?.terminal_chat_role ??
    session?.chat_head?.head_message_role ??
    null;
  return String(role ?? "").toLowerCase() === "assistant";
}


export function chatCacheIdentityForRows(
  sessionId: string,
  rows: readonly ChatUiRow[],
  details?: SessionDetailsResult | null,
  options: { preferSessionHead?: boolean } = {},
): ChatCacheIdentity {
  const orderedRows = rows.slice().sort((a, b) => a.seq - b.seq);
  const head = orderedRows[orderedRows.length - 1] ?? null;
  const authoritativeHead = options.preferSessionHead
    ? sessionChatHead(details)
    : null;
  return {
    schema_version: CHAT_CACHE_SCHEMA_VERSION,
    session_id: sessionId,
    history_id: sessionHistoryId(sessionId, details),
    profile_id: sessionProfileId(details),
    current_cycle_number: sessionCycleNumber(details),
    row_count: orderedRows.length,
    message_count:
      authoritativeHead?.message_count ?? messageRowCount(orderedRows),
    tool_count: toolRowCount(orderedRows),
    latest_event_seq: sessionLatestEventSeq(details),
    head_row_id: head?.row_id ?? null,
    head_message_id:
      authoritativeHead?.head_message_id ?? headMessageId(orderedRows),
  };
}

export function sameChatCacheIdentity(
  expected: ChatCacheIdentity,
  actual?: ChatCacheIdentity | null,
): boolean {
  if (!actual) return false;
  return (
    actual.schema_version === CHAT_CACHE_SCHEMA_VERSION &&
    actual.session_id === expected.session_id &&
    (actual.history_id ?? null) === (expected.history_id ?? null) &&
    (actual.profile_id ?? null) === (expected.profile_id ?? null) &&
    (actual.current_cycle_number ?? null) ===
      (expected.current_cycle_number ?? null) &&
    actual.row_count === expected.row_count &&
    (actual.message_count ?? null) === (expected.message_count ?? null) &&
    (actual.tool_count ?? null) === (expected.tool_count ?? null) &&
    (actual.latest_event_seq ?? null) === (expected.latest_event_seq ?? null) &&
    (actual.head_row_id ?? null) === (expected.head_row_id ?? null) &&
    (actual.head_message_id ?? null) === (expected.head_message_id ?? null)
  );
}

export function chatCacheIdentityFromUiState(
  state?: SessionUiState | null,
): ChatCacheIdentity | null {
  const identity = state?.payload?.chat_cache_identity;
  if (!isRecord(identity)) return null;
  if (typeof identity.session_id !== "string") return null;
  if (numberFromUnknown(identity.schema_version) !== CHAT_CACHE_SCHEMA_VERSION) {
    return null;
  }
  return {
    schema_version: CHAT_CACHE_SCHEMA_VERSION,
    session_id: identity.session_id,
    history_id: stringFromUnknown(identity.history_id),
    profile_id: stringFromUnknown(identity.profile_id),
    current_cycle_number: numberFromUnknown(identity.current_cycle_number),
    row_count: numberFromUnknown(identity.row_count) ?? 0,
    message_count: numberFromUnknown(identity.message_count),
    tool_count: numberFromUnknown(identity.tool_count),
    latest_event_seq: numberFromUnknown(identity.latest_event_seq),
    head_row_id: stringFromUnknown(identity.head_row_id),
    head_message_id: stringFromUnknown(identity.head_message_id),
  };
}

const ACTIVE_SESSION_STORAGE_KEY = "egregore-lens.active-session-id";

function browserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readRememberedActiveSessionId(): string | null {
  return browserStorage()?.getItem(ACTIVE_SESSION_STORAGE_KEY) ?? null;
}

export function rememberActiveSessionId(sessionId: string): void {
  browserStorage()?.setItem(ACTIVE_SESSION_STORAGE_KEY, sessionId);
}

export function forgetRememberedActiveSessionId(sessionId?: string | null): void {
  const storage = browserStorage();
  if (!storage) return;
  if (!sessionId || storage.getItem(ACTIVE_SESSION_STORAGE_KEY) === sessionId) {
    storage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
  }
}

export function isSessionNotFoundError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error ?? "");
  return /\bsession not found\b/i.test(message);
}

type SessionCacheEvictor = (sessionId: string) => void;
const sessionCacheEvictors = new Set<SessionCacheEvictor>();

export function registerSessionCacheEvictor(
  evictor: SessionCacheEvictor,
): () => void {
  sessionCacheEvictors.add(evictor);
  return () => {
    sessionCacheEvictors.delete(evictor);
  };
}

export function removeLocalSessionCaches(sessionId: string): void {
  if (!sessionId) return;
  useSessionStore.getState().removeSlice(sessionId);
  removeAgentLanesForSession(sessionId);
  clearAguiComponentsForSession(sessionId);
  for (const evictor of [...sessionCacheEvictors]) {
    try {
      evictor(sessionId);
    } catch {
      // Cache eviction must never throw during session cleanup.
    }
  }
}

// Bootstrap fallback for the default profile: list providers, pick the
// first available model id, persist it back via save_current_profile_bundle
// so the next boot starts with a usable provider. Returns the new
// ActiveProfileResult, or null when nothing actionable was available.
export async function ensureProvider(
  active: ActiveProfileResult,
  runtime: LensRuntimeContract,
): Promise<ActiveProfileResult | null> {
  let providerId: string | null = null;
  try {
    const list = await runtime.providers.list();
    for (const g of list.groups) {
      if (!g.available) continue;
      if (g.models.length > 0) {
        providerId = g.models[0].id;
        break;
      }
    }
    if (!providerId) {
      // No credentialed provider — fall back to ANY model id so the
      // user at least sees something useful in the model chip and can
      // swap from there.
      for (const g of list.groups) {
        if (g.models.length > 0) {
          providerId = g.models[0].id;
          break;
        }
      }
    }
  } catch (e) {
    console.warn("[boot] list_providers failed", e);
    return null;
  }
  if (!providerId) return null;
  try {
    await runtime.profiles.saveCurrentBundle({
      ...active.bundle,
      provider: providerId,
      profile_id: null,
      session_id: null,
    });
    return await runtime.profiles.getActive();
  } catch (e) {
    console.warn("[boot] save_current_profile_bundle failed", e);
    return null;
  }
}

export function effortRequiresReasoningModel(value: ReasoningEffort) {
  return value !== "auto" && value !== "none";
}

export function runtimeEventMatchesActiveSession(
  meta: { session_id?: string | null } | null | undefined,
  activeSessionId: string | null,
) {
  if (!meta?.session_id) return true;
  return meta.session_id === activeSessionId;
}

export function runtimeTokenEventKey(
  meta: RuntimeEventMeta | null | undefined,
): string | null {
  if (meta?.sequence == null) return null;
  return `${meta.session_id ?? ""}\u0000${meta.task_id ?? ""}\u0000${meta.sequence}`;
}

export function nearestSnapshotForMessageOrdinal(
  snapshots: RewindSnapshotMeta[],
  messageOrdinal: number,
): string | number | null {
  if (snapshots.length === 0) return null;
  const sorted = snapshots
    .slice()
    .sort((a, b) => a.message_cycle - b.message_cycle || a.index - b.index);
  let candidate = sorted[0];
  for (const snapshot of sorted) {
    if (snapshot.message_cycle > messageOrdinal) break;
    candidate = snapshot;
  }
  return candidate.id || candidate.index;
}

export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  switch (value) {
    case "none":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "auto":
      return value;
    default:
      return "auto";
  }
}

export function ensureActiveProfileMeta(
  profiles: ProfileMeta[],
  active: ActiveProfileResult,
): ProfileMeta[] {
  const id =
    active.is_saved_match && active.matched_profile_id
      ? active.matched_profile_id
      : active.profile_id;
  if (!id) {
    return profiles;
  }
  const existing = profiles.find((profile) => profile.id === id);
  const meta: ProfileMeta = {
    id,
    name: humanDisplayName(active.bundle.name, "Profile without a name", id),
    provider: active.bundle.provider,
    scaffold_profile_id: active.bundle.scaffold_profile_id ?? null,
    scaffolds: active.bundle.scaffolds,
    // The active matched profile already carries its authoritative origin in the
    // list; a saved-match active is the user's own pick, so default to "user".
    origin: existing?.origin ?? activeProfileMetaOrigin(id, active),
    created_at: active.bundle.created_at,
    updated_at: active.bundle.updated_at,
  };
  const index = profiles.findIndex((profile) => profile.id === meta.id);
  if (index < 0) return [meta, ...profiles];
  const next = profiles.slice();
  next[index] = { ...next[index], ...meta };
  return next;
}

function activeProfileMetaOrigin(
  profileId: string,
  active: ActiveProfileResult,
): ProfileMeta["origin"] {
  if (active.is_saved_match) return "user";
  if (profileId.startsWith("lens-")) return "extension";
  if (profileId.includes(":")) return "system";
  return "user";
}
