export type UsageProvider = "claude" | "codex" | "agy" | "opencode-go" | "glm";
export type NativeUsageProvider = "claude" | "agy";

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
  enabled: boolean;
  stale: boolean;
  auth_state: "ok" | "expired" | "no_access" | "not_seen";
  windows: UsageWindow[];
  observed_at: number | null;
  next_check_at: number | null;
  plan: string | null;
  reset_credits: { available_count: number; applicable_count?: number | null; expires_at: number[] } | null;
  history: { at: number; percent_left: number }[];
  capture_command?: string | null;
}

export interface UsageDashboard {
  accounts: UsageAccount[];
  warn: number;
  alert: number;
}

export interface UsageTransport {
  dashboard(): Promise<UsageDashboard>;
  refresh(): Promise<UsageDashboard>;
  setEnabled(provider: UsageProvider, enabled: boolean, slot?: number): Promise<UsageDashboard>;
  setThresholds(warn: number, alert: number): Promise<UsageDashboard>;
  addProfile(provider: NativeUsageProvider): Promise<UsageDashboard>;
  removeProfile(provider: NativeUsageProvider, slot: number): Promise<UsageDashboard>;
  redeem(requestId: string): Promise<string>;
}
