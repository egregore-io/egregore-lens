/**
 * Shared pure human-readable label formatters for Lens surfaces.
 * Keeps raw internal IDs, snake_case/kebab-case enum keys, and transport
 * tokens out of user-facing UI across Action Board, Projects, Decisions,
 * Chat, Nexus, Review, and Settings.
 */

const OPAQUE_AGENT_ID = /^(?:a_|agt_)[A-Za-z0-9][A-Za-z0-9_-]*$/;
const OPAQUE_SESSION_ID = /^s_[A-Za-z0-9][A-Za-z0-9_-]*$/;
const OPAQUE_PERSON_ID = /^p_[A-Za-z0-9][A-Za-z0-9_-]*$/;
const OPAQUE_ACCOUNT_ID = /^(?:acc|acct|usr|org|sub|id)_[A-Za-z0-9_-]{6,}$/i;
const OPAQUE_PREFIXED_ID =
  /^(?:board-[0-9a-f]{8,}|(?:prj|proj|dev|node|peer|run|job|loop|req|grt|thr|msg|lnk|upd|set|ctx|ask)_[A-Za-z0-9_-]{4,})$/i;
const OPAQUE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_LONG_HEX = /^[0-9a-f]{24,}$/i;

export function isOpaqueAgentId(value: string | null | undefined): boolean {
  return typeof value === "string" && OPAQUE_AGENT_ID.test(value.trim());
}

export function isOpaquePersonId(value: string | null | undefined): boolean {
  return typeof value === "string" && OPAQUE_PERSON_ID.test(value.trim());
}

export function isOpaqueSessionId(value: string | null | undefined): boolean {
  return typeof value === "string" && OPAQUE_SESSION_ID.test(value.trim());
}

export function isOpaqueInternalId(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    OPAQUE_AGENT_ID.test(trimmed) ||
    OPAQUE_SESSION_ID.test(trimmed) ||
    OPAQUE_PERSON_ID.test(trimmed) ||
    OPAQUE_ACCOUNT_ID.test(trimmed) ||
    OPAQUE_PREFIXED_ID.test(trimmed) ||
    OPAQUE_UUID.test(trimmed) ||
    OPAQUE_LONG_HEX.test(trimmed)
  );
}

/**
 * Return a human-readable display name, falling back to plain words whenever
 * the candidate is blank, repeats the entity's own ID, or looks like an opaque
 * internal identifier. Never returns an internal ID.
 */
export function humanDisplayName(
  name: string | null | undefined,
  fallback: string,
  internalId?: string | null,
): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) return fallback;
  const idTrimmed = typeof internalId === "string" ? internalId.trim() : "";
  if (idTrimmed && trimmed === idTrimmed) return fallback;
  if (isOpaqueInternalId(trimmed)) return fallback;
  return trimmed;
}

export function humanAgentName(name: string | null | undefined, agentId?: string | null): string {
  return humanDisplayName(name, "Agent without a name", agentId);
}

export function humanProjectName(name: string | null | undefined, projectId?: string | null): string {
  return humanDisplayName(name, "Project without a name", projectId);
}

export function humanAccountName(name: string | null | undefined, accountId?: string | null): string {
  return humanDisplayName(name, "Account without a name", accountId);
}

export function humanPersonName(name: string | null | undefined, personId?: string | null): string {
  return humanDisplayName(name, "Person without a name", personId);
}

export function humanDeviceName(name: string | null | undefined, deviceId?: string | null): string {
  return humanDisplayName(name, "Linked computer", deviceId);
}

export function humanSessionName(name: string | null | undefined, sessionId?: string | null): string {
  return humanDisplayName(name, "Session without a title", sessionId);
}

export function humanProviderName(name: string | null | undefined, providerId?: string | null): string {
  return humanDisplayName(name, "Provider without a name", providerId);
}

export function humanPluginName(name: string | null | undefined, pluginId?: string | null): string {
  return humanDisplayName(name, "Plugin without a name", pluginId);
}

export function humanRoleName(name: string | null | undefined, roleId?: string | null): string {
  return humanDisplayName(name, "Role", roleId);
}

export function humanPaneTitle(title: string | null | undefined, surfaceId?: string | null): string {
  return humanDisplayName(title, "Untitled pane", surfaceId);
}

/**
 * Format key/value support diagnostics for a "Copy details" clipboard action
 * without rendering internal IDs directly on screen.
 */
export function formatSupportDetails(
  entries: ReadonlyArray<readonly [label: string, value: string | null | undefined]>,
): string {
  return entries
    .map(([label, value]) => {
      const cleanLabel = label.trim();
      const cleanValue = typeof value === "string" ? value.trim() : "";
      return cleanLabel && cleanValue ? `${cleanLabel}: ${cleanValue}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Convert an unknown snake_case, kebab-case, or dot-separated token to sentence case. */
export function humanizeEnumToken(raw: string | null | undefined, fallback = ""): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return fallback;
  const spaced = trimmed.replace(/[._-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!spaced) return fallback;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

const PRIORITY_LABELS: Record<string, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "None",
};

export function humanPriorityLabel(raw: string | null | undefined, fallback = "None"): string {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!key) return fallback;
  return PRIORITY_LABELS[key] ?? humanizeEnumToken(raw, fallback);
}

const TASK_TYPE_LABELS: Record<string, string> = {
  bug: "Bug",
  feature: "Feature",
  improvement: "Improvement",
  chore: "Chore",
  task: "Task",
  ticket: "Ticket",
  story: "Story",
  epic: "Epic",
  decision: "Decision",
  idea: "Idea",
  docs: "Docs",
  refactor: "Refactor",
  perf: "Performance",
  security: "Security",
};

export function humanTaskTypeLabel(raw: string | null | undefined, fallback = "Ticket"): string {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!key) return fallback;
  return TASK_TYPE_LABELS[key] ?? humanizeEnumToken(raw, fallback);
}

const UI_PART_LABELS: Record<string, string> = {
  ui: "UI",
  both: "Both",
  backend: "Backend",
  none: "No UI",
  no_ui: "No UI",
  "no-ui": "No UI",
};

export function humanUiPartLabel(raw: string | null | undefined): string {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!key) return "";
  return UI_PART_LABELS[key] ?? humanizeEnumToken(raw);
}

const VERDICT_LABELS: Record<string, string> = {
  pass: "Passed",
  passed: "Passed",
  hold: "Held",
  held: "Held",
  superseded: "Superseded",
  sent_to_review: "Sent to review",
  awaiting_review: "Awaiting review",
};

export function humanVerdictLabel(raw: string | null | undefined, fallback = ""): string {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!key) return fallback;
  return VERDICT_LABELS[key] ?? humanizeEnumToken(raw, fallback);
}

const TRUST_LEVEL_LABELS: Record<string, string> = {
  trusted: "Trusted",
  "read-only": "Read-only",
  read_only: "Read-only",
  readonly: "Read-only",
  restricted: "Restricted",
  untrusted: "Untrusted",
};

export function humanTrustLevelLabel(raw: string | null | undefined, readOnly = false): string {
  if (readOnly) return "Read-only";
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!key) return "Trusted";
  return TRUST_LEVEL_LABELS[key] ?? humanizeEnumToken(raw, "Trusted");
}

const AUTH_ROLE_LABELS: Record<string, string> = {
  local_operator: "Owner",
  operator: "Owner",
  owner: "Owner",
  human: "Human",
  remote_peer: "Linked peer",
  peer: "Linked peer",
  trusted_agent: "Agent",
  agent: "Agent",
  admin: "Admin",
  system: "System",
};

export function humanAuthRoleLabel(raw: string | null | undefined, fallback = "Agent"): string {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!key) return fallback;
  return AUTH_ROLE_LABELS[key] ?? humanizeEnumToken(raw, fallback);
}

const ACCOUNT_STATUS_LABELS: Record<string, string> = {
  active: "Ready",
  ready: "Ready",
  ok: "Ready",
  disabled: "Disabled",
  paused: "Paused",
  rate_limited: "Rate limited",
  "rate-limited": "Rate limited",
  pending_signin: "Sign-in required",
  pending_sign_in: "Sign-in required",
  unauthenticated: "Sign-in required",
  expired: "Expired",
  error: "Error",
  failed: "Error",
};

export function humanAccountStatusLabel(raw: string | null | undefined, fallback = "Unknown"): string {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!key) return fallback;
  return ACCOUNT_STATUS_LABELS[key] ?? humanizeEnumToken(raw, fallback);
}

const AGENT_STATUS_LABELS: Record<string, string> = {
  idle: "Quiet",
  busy: "Working",
  working: "Working",
  running: "Working",
  active: "Working",
  in_progress: "Working",
  turn_active: "Working",
  streaming: "Working",
  thinking: "Working",
  waiting: "Waiting on you",
  waiting_on_user: "Waiting on you",
  waiting_for_approval: "Waiting on you",
  paused: "Paused",
  held: "Paused",
  offline: "Offline",
  disconnected: "Offline",
  stopped: "Stopped",
  unreachable: "Unreachable",
  stalled: "Stalled",
  starting: "Starting",
  reconnecting: "Reconnecting",
  error: "Error",
  failed: "Error",
  unknown: "Status unavailable",
  "status unknown": "Status unavailable",
};

export function humanAgentStatusLabel(raw: string | null | undefined, fallback = "Status unavailable"): string {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!key) return fallback;
  return AGENT_STATUS_LABELS[key] ?? humanizeEnumToken(raw, fallback);
}

const ACTION_OWNER_LABELS: Record<string, string> = {
  unassigned: "Unassigned",
  human: "You",
  agent: "Agent",
  mixed: "Team",
};

export function humanActionOwnerLabel(raw: string | null | undefined): string {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!key) return "";
  return ACTION_OWNER_LABELS[key] ?? humanizeEnumToken(raw);
}

const AUDIT_KIND_LABELS: Record<string, string> = {
  "file.edit": "File edit",
  "file.write": "File edit",
  "git.commit": "Git commit",
  "git.branch": "Git branch",
  "git.worktree": "Git worktree",
  "git.push": "Git push",
  "git.merge": "Git merge",
  "cmd.exec": "Command",
  "doc.upsert": "Document updated",
  "test.run": "Test run",
  "build.run": "Build",
};

export function humanAuditKindLabel(kind: string): string {
  const clean = (kind ?? "").trim();
  if (!clean) return "Activity";
  return (
    AUDIT_KIND_LABELS[clean.toLowerCase()] ??
    clean
      .split(/[._-]+/)
      .filter(Boolean)
      .map((part, idx) => (idx === 0 ? `${part[0]!.toUpperCase()}${part.slice(1).toLowerCase()}` : part.toLowerCase()))
      .join(" ")
  );
}

const AUDIT_REASON_LABELS: Record<string, string> = {
  no_active_ticket: "No active ticket",
  unknown_ref: "Unknown ticket reference",
  ambiguous_ticket: "Multiple matching tickets",
  outside_workspace: "Outside linked workspace",
  dismissed: "Dismissed",
};

export function humanAuditReasonLabel(reason: string | null | undefined): string {
  const clean = (reason ?? "").trim();
  if (!clean) return "";
  return (
    AUDIT_REASON_LABELS[clean.toLowerCase()] ??
    clean
      .split(/[._-]+/)
      .filter(Boolean)
      .map((part, idx) => (idx === 0 ? `${part[0]!.toUpperCase()}${part.slice(1).toLowerCase()}` : part.toLowerCase()))
      .join(" ")
  );
}

const GENERIC_LOCAL_USERS = new Set(["user", "local_user", "operator"]);

export function isGenericLocalActor(raw: string | null | undefined): boolean {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return !key || GENERIC_LOCAL_USERS.has(key);
}

export function humanLocalActorName(raw: string | null | undefined, operatorName?: string | null): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (isGenericLocalActor(trimmed)) {
    return operatorName?.trim() || "You";
  }
  return trimmed;
}

/** Return the last path segment for display while preserving full paths in hover tooltips. */
export function shortPathLabel(raw: string | null | undefined, fallback = ""): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return fallback;
  const segments = trimmed.split(/[\\/]/).filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1]! : trimmed;
}

export type DecisionAskerInput = {
  askedBy?: { type?: string | null; id?: string | null; label?: string | null } | null;
  asker?: { kind?: string | null; id?: string | null } | null;
};

/**
 * Resolve a human display label for who asked/proposed a decision:
 * - Prefers an agent `asker` resolved through `resolveOwner`
 * - Falls back to `askedBy.label` unless it is generic ("User" / "local_user" / empty)
 * - Maps local user / person askers to `operatorName` or "You"
 */
export function humanDecisionAskerLabel(
  decision: DecisionAskerInput,
  resolveOwner?: (id: string) => { name: string; unknown?: boolean },
  operatorName?: string | null,
): { label: string; isAgent: boolean } {
  const askerId = decision.asker?.id?.trim() || "";
  const askerKind = decision.asker?.kind?.trim().toLowerCase() || "";
  if (askerKind === "agent" && askerId) {
    const resolved = resolveOwner ? resolveOwner(askerId) : null;
    if (resolved?.name && !isOpaqueInternalId(resolved.name)) {
      return { label: resolved.name, isAgent: true };
    }
    if (!isOpaqueInternalId(askerId)) {
      return { label: askerId, isAgent: true };
    }
    return { label: "Agent", isAgent: true };
  }
  if (askerKind === "system") {
    return { label: "System", isAgent: false };
  }
  const askedLabel = decision.askedBy?.label?.trim() || "";
  const askedId = decision.askedBy?.id?.trim() || "";
  const askedType = decision.askedBy?.type?.trim().toLowerCase() || "";
  if (askedType === "agent") {
    const resolvedFromId = askedId && resolveOwner ? resolveOwner(askedId) : null;
    if (askedLabel && !isOpaqueInternalId(askedLabel)) {
      return { label: askedLabel, isAgent: true };
    }
    if (resolvedFromId?.name && !isOpaqueInternalId(resolvedFromId.name)) {
      return { label: resolvedFromId.name, isAgent: true };
    }
    const resolvedFromLabel = askedLabel && resolveOwner ? resolveOwner(askedLabel) : null;
    if (resolvedFromLabel?.name && !isOpaqueInternalId(resolvedFromLabel.name)) {
      return { label: resolvedFromLabel.name, isAgent: true };
    }
    if (askedId && !isOpaqueInternalId(askedId)) {
      return { label: askedId, isAgent: true };
    }
    return { label: "Agent", isAgent: true };
  }
  if (askedLabel && !isGenericLocalActor(askedLabel)) {
    if (isOpaqueInternalId(askedLabel)) {
      const resolved = resolveOwner ? resolveOwner(askedLabel) : null;
      return { label: resolved?.name && !isOpaqueInternalId(resolved.name) ? resolved.name : "Agent", isAgent: true };
    }
    return { label: askedLabel, isAgent: false };
  }
  if (askedId && !isGenericLocalActor(askedId)) {
    if (isOpaqueInternalId(askedId)) {
      const resolved = resolveOwner ? resolveOwner(askedId) : null;
      return { label: resolved?.name && !isOpaqueInternalId(resolved.name) ? resolved.name : "Agent", isAgent: true };
    }
    return { label: askedId, isAgent: false };
  }
  return { label: operatorName?.trim() || "You", isAgent: false };
}
