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

const listeners = new Set<() => void>();
const DEFAULT_ROLE_LIST: JobRoleDefinition[] = DEFAULT_JOB_ROLES.map((role) => ({ ...role }));

let unsaved: JobRoleDefinition[] | null = null;
let cachedRaw: string | null | undefined = undefined;
let cachedRoles: JobRoleDefinition[] | null = null;

function cloneDefaultRoles(): JobRoleDefinition[] {
  return DEFAULT_JOB_ROLES.map((role) => ({ ...role }));
}

function normalizeJobRoles(input: unknown): JobRoleDefinition[] {
  if (!Array.isArray(input)) {
    return cloneDefaultRoles();
  }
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

function notify(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function writeJobRoles(next: JobRoleDefinition[]): JobRoleDefinition[] {
  const normalized = next.map((role) => ({ ...role }));
  if (typeof window === "undefined") {
    unsaved = normalized;
    cachedRoles = normalized;
    cachedRaw = undefined;
    notify();
    return normalized;
  }
  const serialized = JSON.stringify(normalized);
  try {
    window.localStorage.setItem(STORAGE_KEY, serialized);
    unsaved = null;
    cachedRaw = serialized;
    cachedRoles = normalized;
  } catch {
    unsaved = normalized;
    cachedRaw = undefined;
    cachedRoles = normalized;
  }
  notify();
  return normalized;
}

export function readJobRoles(): JobRoleDefinition[] {
  if (typeof window === "undefined") {
    return unsaved ?? DEFAULT_ROLE_LIST;
  }
  if (unsaved !== null) {
    return unsaved;
  }
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    if (cachedRoles) return cachedRoles;
    cachedRaw = undefined;
    cachedRoles = cloneDefaultRoles();
    return cachedRoles;
  }
  if (cachedRoles !== null && raw === cachedRaw) {
    return cachedRoles;
  }
  if (raw === null) {
    cachedRaw = null;
    cachedRoles = cloneDefaultRoles();
    return cachedRoles;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const normalized = normalizeJobRoles(parsed);
    cachedRaw = raw;
    cachedRoles = normalized;
    return cachedRoles;
  } catch {
    cachedRaw = raw;
    cachedRoles = cloneDefaultRoles();
    return cachedRoles;
  }
}

function slugifyRoleLabel(label: string): string {
  const base = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "role";
}

function uniqueRoleId(label: string, existing: readonly JobRoleDefinition[]): string {
  const taken = new Set(existing.map((role) => role.id.toLowerCase()));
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
  const current = readJobRoles();
  const duplicate = current.some(
    (role) => role.label.trim().toLowerCase() === label.toLowerCase(),
  );
  if (duplicate) {
    throw new Error(`A job role named "${label}" already exists.`);
  }
  const created: JobRoleDefinition = {
    id: uniqueRoleId(label, current),
    label,
    icon: isJobRoleIconId(input.icon) ? input.icon : "tag",
    color: isJobRoleColorToken(input.color) ? input.color : "neutral",
  };
  writeJobRoles([...current, created]);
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
  const current = readJobRoles();
  const index = current.findIndex((role) => role.id === id);
  if (index < 0) {
    throw new Error(`Job role "${id}" does not exist.`);
  }
  const existing = current[index]!;
  let nextLabel = existing.label;
  if (patch.label !== undefined) {
    const trimmed = patch.label.trim();
    if (!trimmed) {
      throw new Error("Role name cannot be empty.");
    }
    const duplicate = current.some(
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
  const next = current.map((role, idx) => (idx === index ? updated : role));
  writeJobRoles(next);
  return updated;
}

export function deleteJobRole(id: string): void {
  const current = readJobRoles();
  const next = current.filter((role) => role.id !== id);
  if (next.length === current.length) return;
  writeJobRoles(next);
}

export function resetJobRoles(): JobRoleDefinition[] {
  return writeJobRoles(cloneDefaultRoles());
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
  const lower = trimmed.toLowerCase();
  const byLabel = roles.find((role) => role.label.trim().toLowerCase() === lower);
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
  return () => {
    listeners.delete(listener);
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
  unsaved = null;
  cachedRaw = undefined;
  cachedRoles = null;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage errors in test teardown.
    }
  }
  notify();
}
