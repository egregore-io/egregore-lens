import { useSyncExternalStore } from "react";
import {
  isJobRoleColorToken,
  isJobRoleIconId,
  type JobRoleColorToken,
  type JobRoleIconId,
} from "@/ui/design/patterns/badges/jobRoleVisuals";

export type JobRoleDefinition = Readonly<{
  id: string;
  label: string;
  icon: JobRoleIconId;
  color: JobRoleColorToken;
}>;

export type ResolvedJobRole = Readonly<{
  id: string;
  label: string;
  icon: JobRoleIconId;
  color: JobRoleColorToken;
  custom: boolean;
}>;

export const STORAGE_KEY = "lens.agent-job-roles.v1";

export const DEFAULT_JOB_ROLES: readonly JobRoleDefinition[] = [
  { id: "pm", label: "PM", icon: "compass", color: "amber" },
  { id: "designer", label: "Designer", icon: "palette", color: "pink" },
  { id: "builder-backend", label: "Builder backend", icon: "server", color: "blue" },
  { id: "builder-ui", label: "Builder UI", icon: "layout", color: "indigo" },
  { id: "reviewer", label: "Reviewer", icon: "shield-check", color: "purple" },
  { id: "evaluator", label: "Evaluator", icon: "gauge", color: "green" },
  { id: "integrator", label: "Integrator", icon: "git-merge", color: "orange" },
  { id: "researcher", label: "Researcher", icon: "search", color: "red" },
  { id: "assistant", label: "Assistant", icon: "sparkles", color: "neutral" },
];

type JobRolesStorageState = {
  roles: JobRoleDefinition[];
  retiredIds: string[];
};

const listeners = new Set<() => void>();
const DEFAULT_ROLE_LIST: JobRoleDefinition[] = DEFAULT_JOB_ROLES.map((role) => ({ ...role }));
const DEFAULT_ROLE_ID_SET = new Set(DEFAULT_JOB_ROLES.map((role) => role.id));

let unsavedState: JobRolesStorageState | null = null;
let cachedRaw: string | null | undefined = undefined;
let cachedRoles: JobRoleDefinition[] | null = null;
let cachedRetiredIds: string[] = [];
// T-1154: Avoid synchronous localStorage.getItem() on every AgentMentionChip
// render / useSyncExternalStore check while active subscribers hold a storage
// listener. Cleared on cross-window storage events, explicit writes, and when
// the last subscriber unsubscribes (keeping direct localStorage test setups fresh).
let cachedHydrated = false;
let storageListenerAttached = false;

function onWindowStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== STORAGE_KEY) return;
  cachedHydrated = false;
  cachedRaw = undefined;
  notify();
}

function syncStorageListener(): void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  if (listeners.size > 0 && !storageListenerAttached) {
    window.addEventListener("storage", onWindowStorage);
    storageListenerAttached = true;
  } else if (listeners.size === 0 && storageListenerAttached) {
    window.removeEventListener("storage", onWindowStorage);
    storageListenerAttached = false;
    cachedHydrated = false;
  }
}

function cloneDefaultRoles(): JobRoleDefinition[] {
  return DEFAULT_JOB_ROLES.map((role) => ({ ...role }));
}

function normalizeJobRolesArray(input: readonly unknown[]): JobRoleDefinition[] {
  const seen = new Set<string>();
  const out: JobRoleDefinition[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const label = typeof record.label === "string" ? record.label.trim() : "";
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label,
      icon: isJobRoleIconId(record.icon) ? record.icon : "tag",
      color: isJobRoleColorToken(record.color) ? record.color : "neutral",
    });
  }
  return out;
}

function normalizeRetiredIds(
  input: unknown,
  activeRoles: readonly JobRoleDefinition[],
): string[] {
  if (!Array.isArray(input)) return [];
  const active = new Set(activeRoles.map((role) => role.id.toLowerCase()));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed || active.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
  }
  return out;
}

function normalizeStoragePayload(input: unknown): JobRolesStorageState {
  if (Array.isArray(input)) {
    return {
      roles: normalizeJobRolesArray(input),
      retiredIds: [],
    };
  }
  if (input && typeof input === "object") {
    const record = input as Record<string, unknown>;
    if (Array.isArray(record.roles)) {
      const roles = normalizeJobRolesArray(record.roles);
      return {
        roles,
        retiredIds: normalizeRetiredIds(record.retiredIds, roles),
      };
    }
  }
  return {
    roles: cloneDefaultRoles(),
    retiredIds: [],
  };
}

function notify(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function writeJobRolesState(
  nextRoles: readonly JobRoleDefinition[],
  nextRetiredIds: readonly string[],
): JobRolesStorageState {
  const normalizedRoles = nextRoles.map((role) => ({ ...role }));
  const normalizedRetired = normalizeRetiredIds(nextRetiredIds, normalizedRoles);
  const nextState: JobRolesStorageState = {
    roles: normalizedRoles,
    retiredIds: normalizedRetired,
  };
  if (typeof window === "undefined") {
    unsavedState = nextState;
    cachedRoles = normalizedRoles;
    cachedRetiredIds = normalizedRetired;
    cachedRaw = undefined;
    notify();
    return nextState;
  }
  const serialized = JSON.stringify(nextState);
  try {
    window.localStorage.setItem(STORAGE_KEY, serialized);
    unsavedState = null;
    cachedRaw = serialized;
    cachedRoles = normalizedRoles;
    cachedRetiredIds = normalizedRetired;
    cachedHydrated = listeners.size > 0;
  } catch {
    unsavedState = nextState;
    cachedRaw = undefined;
    cachedRoles = normalizedRoles;
    cachedRetiredIds = normalizedRetired;
    cachedHydrated = false;
  }
  notify();
  return nextState;
}

function readState(): JobRolesStorageState {
  if (typeof window === "undefined") {
    return {
      roles: unsavedState?.roles ?? DEFAULT_ROLE_LIST,
      retiredIds: unsavedState?.retiredIds ?? [],
    };
  }
  if (unsavedState !== null) {
    return unsavedState;
  }
  if (listeners.size > 0 && cachedHydrated && cachedRoles !== null) {
    return { roles: cachedRoles, retiredIds: cachedRetiredIds };
  }
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    if (cachedRoles) {
      return { roles: cachedRoles, retiredIds: cachedRetiredIds };
    }
    cachedRaw = undefined;
    cachedRoles = cloneDefaultRoles();
    cachedRetiredIds = [];
    return { roles: cachedRoles, retiredIds: cachedRetiredIds };
  }
  if (cachedRoles !== null && raw === cachedRaw) {
    if (listeners.size > 0) cachedHydrated = true;
    return { roles: cachedRoles, retiredIds: cachedRetiredIds };
  }
  if (raw === null) {
    cachedRaw = null;
    cachedRoles = cloneDefaultRoles();
    cachedRetiredIds = [];
    if (listeners.size > 0) cachedHydrated = true;
    return { roles: cachedRoles, retiredIds: cachedRetiredIds };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const normalized = normalizeStoragePayload(parsed);
    cachedRaw = raw;
    cachedRoles = normalized.roles;
    cachedRetiredIds = normalized.retiredIds;
    if (listeners.size > 0) cachedHydrated = true;
    return { roles: cachedRoles, retiredIds: cachedRetiredIds };
  } catch {
    cachedRaw = raw;
    cachedRoles = cloneDefaultRoles();
    cachedRetiredIds = [];
    if (listeners.size > 0) cachedHydrated = true;
    return { roles: cachedRoles, retiredIds: cachedRetiredIds };
  }
}

export function readJobRoles(): JobRoleDefinition[] {
  return readState().roles;
}

export function isRetiredJobRoleId(rawId: string | null | undefined): boolean {
  const trimmed = typeof rawId === "string" ? rawId.trim() : "";
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return readState().retiredIds.some((id) => id.toLowerCase() === lower);
}

function slugifyRoleLabel(label: string): string {
  const base = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "role";
}

function uniqueRoleId(
  label: string,
  existing: readonly JobRoleDefinition[],
  retiredIds: readonly string[],
): string {
  const taken = new Set([
    ...existing.map((role) => role.id.toLowerCase()),
    ...retiredIds.map((id) => id.toLowerCase()),
  ]);
  const base = slugifyRoleLabel(label);
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

export function addJobRole(input: {
  label: string;
  icon?: JobRoleIconId;
  color?: JobRoleColorToken;
}): JobRoleDefinition {
  const label = input.label.trim();
  if (!label) {
    throw new Error("Role name cannot be empty.");
  }
  const current = readState();
  const duplicate = current.roles.some(
    (role) => role.label.trim().toLowerCase() === label.toLowerCase(),
  );
  if (duplicate) {
    throw new Error(`A job role named "${label}" already exists.`);
  }
  const created: JobRoleDefinition = {
    id: uniqueRoleId(label, current.roles, current.retiredIds),
    label,
    icon: isJobRoleIconId(input.icon) ? input.icon : "tag",
    color: isJobRoleColorToken(input.color) ? input.color : "neutral",
  };
  writeJobRolesState([...current.roles, created], current.retiredIds);
  return created;
}

export function updateJobRole(
  id: string,
  patch: {
    label?: string;
    icon?: JobRoleIconId;
    color?: JobRoleColorToken;
  },
): JobRoleDefinition {
  const current = readState();
  const index = current.roles.findIndex((role) => role.id === id);
  if (index < 0) {
    throw new Error(`Job role "${id}" does not exist.`);
  }
  const existing = current.roles[index]!;
  let nextLabel = existing.label;
  if (patch.label !== undefined) {
    const trimmed = patch.label.trim();
    if (!trimmed) {
      throw new Error("Role name cannot be empty.");
    }
    const duplicate = current.roles.some(
      (role) =>
        role.id !== id &&
        role.label.trim().toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      throw new Error(`A job role named "${trimmed}" already exists.`);
    }
    nextLabel = trimmed;
  }
  const updated: JobRoleDefinition = {
    id: existing.id,
    label: nextLabel,
    icon: patch.icon !== undefined && isJobRoleIconId(patch.icon) ? patch.icon : existing.icon,
    color: patch.color !== undefined && isJobRoleColorToken(patch.color) ? patch.color : existing.color,
  };
  const next = current.roles.map((role, idx) => (idx === index ? updated : role));
  writeJobRolesState(next, current.retiredIds);
  return updated;
}

export function deleteJobRole(id: string): JobRoleDefinition | null {
  const current = readState();
  const target = current.roles.find((role) => role.id === id) ?? null;
  if (!target) return null;
  const nextRoles = current.roles.filter((role) => role.id !== id);
  const nextRetired = current.retiredIds.some((item) => item.toLowerCase() === id.toLowerCase())
    ? current.retiredIds
    : [...current.retiredIds, target.id];
  writeJobRolesState(nextRoles, nextRetired);
  return target;
}

export function restoreJobRole(
  role: JobRoleDefinition,
  index?: number,
): JobRoleDefinition {
  const id = role.id.trim();
  const label = role.label.trim();
  if (!id || !label) {
    throw new Error("Cannot restore a job role without id and label.");
  }
  const current = readState();
  if (current.roles.some((item) => item.id.toLowerCase() === id.toLowerCase())) {
    throw new Error(`Job role ID "${id}" is already active.`);
  }
  if (current.roles.some((item) => item.label.trim().toLowerCase() === label.toLowerCase())) {
    throw new Error(`A job role named "${label}" already exists.`);
  }
  const restored: JobRoleDefinition = {
    id,
    label,
    icon: isJobRoleIconId(role.icon) ? role.icon : "tag",
    color: isJobRoleColorToken(role.color) ? role.color : "neutral",
  };
  const insertAt =
    typeof index === "number" && Number.isFinite(index)
      ? Math.max(0, Math.min(Math.trunc(index), current.roles.length))
      : current.roles.length;
  const nextRoles = [...current.roles];
  nextRoles.splice(insertAt, 0, restored);
  const nextRetired = current.retiredIds.filter(
    (item) => item.toLowerCase() !== id.toLowerCase(),
  );
  writeJobRolesState(nextRoles, nextRetired);
  return restored;
}

export function resetJobRoles(): JobRoleDefinition[] {
  const current = readState();
  const remainingRetired = current.retiredIds.filter(
    (id) => !DEFAULT_ROLE_ID_SET.has(id.toLowerCase()),
  );
  return writeJobRolesState(cloneDefaultRoles(), remainingRetired).roles;
}

export function resolveJobRole(
  roles: readonly JobRoleDefinition[],
  rawValue: string | null | undefined,
): ResolvedJobRole | null {
  const trimmed = typeof rawValue === "string" ? rawValue.trim() : "";
  if (!trimmed) return null;
  const byId = roles.find((role) => role.id === trimmed);
  if (byId) {
    return {
      id: byId.id,
      label: byId.label,
      icon: byId.icon,
      color: byId.color,
      custom: false,
    };
  }
  if (isRetiredJobRoleId(trimmed)) {
    return null;
  }
  const lowered = trimmed.toLowerCase();
  const byLabel = roles.find((role) => role.label.trim().toLowerCase() === lowered);
  if (byLabel) {
    return {
      id: byLabel.id,
      label: byLabel.label,
      icon: byLabel.icon,
      color: byLabel.color,
      custom: false,
    };
  }
  return {
    id: trimmed,
    label: trimmed,
    icon: "tag",
    color: "neutral",
    custom: true,
  };
}

export function subscribeJobRoles(listener: () => void): () => void {
  listeners.add(listener);
  syncStorageListener();
  return () => {
    listeners.delete(listener);
    syncStorageListener();
  };
}

export function useJobRoles(): readonly JobRoleDefinition[] {
  return useSyncExternalStore(
    subscribeJobRoles,
    readJobRoles,
    () => DEFAULT_ROLE_LIST,
  );
}

export function resetJobRolesStoreForTest(): void {
  unsavedState = null;
  cachedRaw = undefined;
  cachedRoles = null;
  cachedRetiredIds = [];
  cachedHydrated = false;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage errors in test teardown.
    }
  }
  notify();
}
