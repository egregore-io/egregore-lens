export type UsageProvider = "claude" | "codex" | "agy" | "opencode-go" | "glm";
export type OAuthProvider = "claude" | "codex" | "agy";
export type KeyProvider = "opencode-go" | "glm";
export interface SignInAttempt {
  status: "pending" | "complete" | "unconfigured";
  login_id: string | null;
  authorization_url: null;
  callback_required: false;
}
export interface SignInPollStatus {
  status: "pending" | "complete" | "failed" | "expired";
  step?: string | null;
  detail?: string | null;
  error?: string | null;
}
export type ResetOutcome = "reset" | "already_redeemed" | "uncertain" | "refused";

export interface UsageWindow {
  key: string;
  label: string;
  /** Governing weekly allowance for history and threshold notifications. */
  weekly: boolean;
  percent_left: number | null;
  remaining_amount: number | null;
  resets_at: number | null;
}

export interface UsageAccount {
  provider: UsageProvider;
  slot: number;
  label?: string | null;
  enabled: boolean;
  connected: boolean;
  account_version: string | null;
  stale: boolean;
  auth_state: "ok" | "expired" | "no_access" | "not_seen";
  windows: UsageWindow[];
  observed_at: number | null;
  next_check_at: number | null;
  plan: string | null;
  reset_credits: { available_count: number; applicable_count?: number | null; expires_at: number[] } | null;
  history: { at: number; percent_left: number }[];
}

export interface UsageDashboard {
  accounts: UsageAccount[];
  warn: number;
  alert: number;
}

export interface ActiveProviderAgent {
  name: string;
  agentId?: string;
  sessionId?: string;
  presence: string;
  project?: string;
}

export type ActiveProviderAgentsResult =
  | { status: "available"; agents: ActiveProviderAgent[] }
  | { status: "unavailable"; reason?: string | null; agents: [] };

export function parseActiveProviderAgentsResult(raw: unknown): ActiveProviderAgentsResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { status: "unavailable", reason: "invalid_response", agents: [] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.status === "unavailable") {
    const reason = typeof obj.reason === "string" && obj.reason.trim() ? obj.reason : "provider_unavailable";
    return { status: "unavailable", reason, agents: [] };
  }
  if (obj.status !== "available" || !Array.isArray(obj.agents)) {
    return { status: "unavailable", reason: "invalid_response", agents: [] };
  }
  const agents: ActiveProviderAgent[] = [];
  for (const item of obj.agents) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { status: "unavailable", reason: "invalid_response", agents: [] };
    }
    const row = item as Record<string, unknown>;
    if (typeof row.name !== "string" || !row.name.trim()) {
      return { status: "unavailable", reason: "invalid_response", agents: [] };
    }
    if (typeof row.presence !== "string" || !row.presence.trim()) {
      return { status: "unavailable", reason: "invalid_response", agents: [] };
    }
    if (row.agentId !== undefined && typeof row.agentId !== "string") {
      return { status: "unavailable", reason: "invalid_response", agents: [] };
    }
    if (row.sessionId !== undefined && typeof row.sessionId !== "string") {
      return { status: "unavailable", reason: "invalid_response", agents: [] };
    }
    if (row.project !== undefined && typeof row.project !== "string") {
      return { status: "unavailable", reason: "invalid_response", agents: [] };
    }
    agents.push({
      name: row.name,
      ...(row.agentId !== undefined ? { agentId: row.agentId } : {}),
      ...(row.sessionId !== undefined ? { sessionId: row.sessionId } : {}),
      presence: row.presence,
      ...(row.project !== undefined ? { project: row.project } : {}),
    });
  }
  return { status: "available", agents };
}

export interface UsageTransport {
  dashboard(): Promise<UsageDashboard>;
  refresh(): Promise<UsageDashboard>;
  setEnabled(provider: UsageProvider, enabled: boolean, slot?: number): Promise<UsageDashboard>;
  setThresholds(warn: number, alert: number): Promise<UsageDashboard>;
  addAccount(provider: UsageProvider): Promise<{slot: number; dashboard: UsageDashboard}>;
  removeAccount(provider: UsageProvider, slot: number, accountVersion: string | null): Promise<UsageDashboard>;
  renameAccount?(provider: UsageProvider, slot: number, label: string | null): Promise<UsageDashboard>;
  beginSignIn(provider: OAuthProvider, slot: number): Promise<SignInAttempt>;
  completeSignIn(provider: OAuthProvider, slot: number, loginId: string): Promise<SignInPollStatus>;
  cancelSignIn(provider: OAuthProvider, slot: number, loginId: string): Promise<{status: "cancelled"; in_flight?: boolean}>;
  connectKey(provider: KeyProvider, slot: number, apiKey: string): Promise<UsageDashboard>;
  redeemReset(slot: number, accountVersion: string, requestId: string): Promise<{outcome: ResetOutcome; dashboard: UsageDashboard}>;
  listActiveAgents(provider: string): Promise<ActiveProviderAgentsResult>;
}
