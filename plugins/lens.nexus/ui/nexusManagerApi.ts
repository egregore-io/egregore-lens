/**
 * Provider-agnostic Nexus Manager client & local UI preferences (§9.2–9.3).
 *
 * Talks exclusively to Gateway's neutral `/api/v1/accounts*` and
 * `/api/v1/identities/:agentId/accounts/*` surface via `lens.nexus` backend commands.
 * Never hardcodes or names any third-party accounts plugin, handles no OAuth itself,
 * and keys all local UI preferences strictly by opaque `account_ref` (never mutable label
 * or legacy numeric slots). Sign-in starts the harness's OWN login through
 * Nexus (accounts_login_*); Lens never sees or stores credentials.
 */
import type { PluginContext } from "./plugin-api";
import { getBridgeAccountsForBackend } from "./bridgeAccounts";

export type PluginBackend = PluginContext["backend"];

export interface AllowanceWindowView {
  label: string;
  weekly: boolean;
  percentLeft: number | null;
  resetsAt?: string | null;
}

export interface AttachedIdentityView {
  agentId: string;
  name?: string;
  presence?: string;
}

export interface AccountUsageView {
  windows: AllowanceWindowView[];
  observedAt?: string | null;
  stale: boolean;
}

export interface AccountView {
  id: string;
  harness: string;
  label: string;
  profileMode: "host_default" | "isolated";
  expectedHandle?: string | null;
  status:
    | "pending_signin"
    | "active"
    | "disabled"
    | "archived"
    | "missing_local"
    | "provider_disabled";
  signinHint?: string | null;
  configVersion: number;
  configDrifted: boolean;
  authRevision: number;
  lastVerifiedAt?: string | null;
  attachedIdentities: AttachedIdentityView[];
  usage: AccountUsageView;
  /** The CLI proxy this account routes through; null/absent = no proxy. */
  proxyUrl?: string | null;
  /** Accounts with the very same login, as Nexus says; absent = it does not say. */
  sameLoginAs?: { id: string; label: string }[];
}

export interface AccountDetailView extends AccountView {
  configManifest?: {
    version: number;
    manifestSha256?: string | null;
    files: Record<string, string>;
  } | null;
}

export interface AccountsListResponse {
  accounts: AccountView[];
  providerAvailable: boolean;
  /** This Nexus can remove an account. */
  canRemove?: boolean;
}

/** What removing an account would mean. Null is what Nexus does not say. */
export interface AccountRemoval {
  removable: boolean;
  reason: "own_account" | "signing_in" | null;
  /** The state these facts are about; Nexus removes nothing that has changed since. */
  revision: string;
  agents: { agentId: string; name: string | null; running: boolean | null }[];
  folderBytes: number | null;
  onlyCopyInFolder: boolean | null;
  onThisComputer: boolean;
}

export type AccountRemoved =
  | { outcome: "removed"; folderRemoved: boolean | null; kept: boolean; canShow: boolean; onThisComputer: boolean }
  /** They still run on it, also when they belong to another account by now. */
  | { outcome: "agents_running"; agents: { agentId: string | null; name: string | null }[] }
  | { outcome: "agents_attached" | "own_account" | "only_copy_in_folder" | "changed" | "unknown" };

export interface IdentityAttachResponse {
  agentId: string;
  byHarness: Record<string, string>;
  version: number;
}

/** One harness Nexus can sign in from Lens (accounts_login_harnesses). Only
 * registered, installed harnesses are listed. `harness` is passed back to
 * accounts_login_start as is ("antigravity", not "agy"). */
export interface LoginHarnessView {
  harness: string;
  label: string;
  modes: LoginMode[];
  defaultMode: LoginMode;
}

export type LoginMode = "browser" | "device_code" | "terminal";
export type LoginState = "pending" | "succeeded" | "failed" | "expired" | "cancelled";

export interface LoginStartArgs {
  harness: string;
  label?: string;
  /** Re-sign-in an existing account (token expired or rejected). */
  accountId?: string;
  proxyUrl?: string;
  preferDeviceCode?: boolean;
}

export interface LoginFlowView {
  loginId: string;
  accountId: string;
  harness: string;
  mode: LoginMode;
  url?: string | null;
  userCode?: string | null;
  argv?: string[] | null;
  commandDisplay?: string | null;
  expiresAt?: string | null;
}

export interface LoginStartResponse extends LoginFlowView {
  ok: boolean;
}

export interface LoginStatusResponse extends LoginFlowView {
  state: LoginState;
  accountLabel?: string | null;
  expectedHandle?: string | null;
  account?: AccountView | null;
  error?: string | null;
}

export interface IdentityProxyView {
  agentId: string;
  /** The agent's own override; null = use the account's route. */
  proxyUrl: string | null;
  effectiveProxyUrl: string | null;
  inheritedFromAccountId?: string | null;
}

export const NEXUS_MANAGER_PREFS_STORAGE_KEY = "lens.nexus.manager.prefs.v1";

export interface NexusManagerPreferences {
  schemaVersion: 1;
  /** Opaque `account_ref` IDs pinned in the rail footer usage strip (order preserved). */
  pinnedAccountRefs: string[];
  /** Distinguish an intentionally empty strip from the default active accounts. */
  stripCustomized?: boolean;
  /** Local UI warning threshold (% remaining). */
  warnThreshold: number;
  /** Local UI critical alert threshold (% remaining). */
  alertThreshold: number;
  /** Dismissed alert banners keyed by opaque `account_ref`. */
  dismissedAlerts: string[];
}

export const DEFAULT_NEXUS_MANAGER_PREFS: NexusManagerPreferences = {
  schemaVersion: 1,
  pinnedAccountRefs: [],
  warnThreshold: 25,
  alertThreshold: 10,
  dismissedAlerts: [],
};

export function loadNexusManagerPreferences(
  storage: Pick<Storage, "getItem"> | null | undefined = typeof window !== "undefined"
    ? window.localStorage
    : null,
): NexusManagerPreferences {
  if (!storage) return { ...DEFAULT_NEXUS_MANAGER_PREFS };
  try {
    const raw = storage.getItem(NEXUS_MANAGER_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_NEXUS_MANAGER_PREFS };
    const parsed = JSON.parse(raw) as Partial<NexusManagerPreferences> & {
      pinned?: unknown;
    };
    const warn =
      typeof parsed.warnThreshold === "number" &&
      parsed.warnThreshold >= 2 &&
      parsed.warnThreshold <= 99
        ? Math.round(parsed.warnThreshold)
        : DEFAULT_NEXUS_MANAGER_PREFS.warnThreshold;
    const alert =
      typeof parsed.alertThreshold === "number" &&
      parsed.alertThreshold >= 1 &&
      parsed.alertThreshold < warn
        ? Math.round(parsed.alertThreshold)
        : Math.min(DEFAULT_NEXUS_MANAGER_PREFS.alertThreshold, warn - 1);
    // Strictly opaque string `account_ref` IDs — legacy `(provider, slot)` entries reset cleanly.
    const pinnedAccountRefs = Array.isArray(parsed.pinnedAccountRefs)
      ? Array.from(
          new Set(
            parsed.pinnedAccountRefs.filter(
              (v): v is string => typeof v === "string" && v.trim().length > 0,
            ),
          ),
        )
      : [];
    const dismissedAlerts = Array.isArray(parsed.dismissedAlerts)
      ? Array.from(
          new Set(
            parsed.dismissedAlerts.filter(
              (v): v is string => typeof v === "string" && v.trim().length > 0,
            ),
          ),
        )
      : [];
    return {
      schemaVersion: 1,
      pinnedAccountRefs,
      ...(parsed.stripCustomized === true ? { stripCustomized: true } : {}),
      warnThreshold: warn,
      alertThreshold: alert,
      dismissedAlerts,
    };
  } catch {
    return { ...DEFAULT_NEXUS_MANAGER_PREFS };
  }
}

/** What becomes of an agent that is taken off its account. Nexus does not tell Lens which account it will choose. */
export const afterDetaching = (name: string) =>
  `From its next start, Nexus chooses the account ${name} runs on. It can be another of your accounts.`;

export const MANAGER_PREFS_CHANGED = "lens:nexus-manager-preferences";
export const ACCOUNTS_CHANGED = "lens:nexus-accounts-changed";

export function saveNexusManagerPreferences(
  prefs: NexusManagerPreferences,
  storage: Pick<Storage, "setItem"> | null | undefined = typeof window !== "undefined"
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  try {
    storage.setItem(NEXUS_MANAGER_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    if (typeof window !== "undefined" && storage === window.localStorage) {
      window.dispatchEvent(new Event(MANAGER_PREFS_CHANGED));
    }
  } catch {
    // ignore storage quota / private mode failures
  }
}

/** Nothing of an account that is gone stays in what this window remembers. */
export function forgetAccount(id: string): void {
  const prefs = loadNexusManagerPreferences();
  const without = (ids: string[]) => ids.filter((one) => one !== id);
  saveNexusManagerPreferences({ ...prefs, pinnedAccountRefs: without(prefs.pinnedAccountRefs), dismissedAlerts: without(prefs.dismissedAlerts) });
}

/** "Same login as Work": two such accounts share one limit. */
export const sameLogin = ({ sameLoginAs }: Pick<AccountView, "sameLoginAs">) =>
  sameLoginAs?.length ? `Same login as ${new Intl.ListFormat("en").format(sameLoginAs.map(({ label }) => label))}` : null;

/** The accounts on the usage strip, in order: the pins, or every active
 * account until the strip is customised. */
export function stripAccountRefs(
  accounts: Pick<AccountView, "id" | "status">[],
  prefs: Pick<NexusManagerPreferences, "pinnedAccountRefs" | "stripCustomized">,
): string[] {
  return prefs.stripCustomized || prefs.pinnedAccountRefs.length
    ? prefs.pinnedAccountRefs
    : accounts.filter((a) => a.status === "active").map((a) => a.id);
}

export function lowestWindowPercentLeft(account: AccountView): number | null {
  let lowest: number | null = null;
  for (const w of account.usage.windows) {
    if (typeof w.percentLeft !== "number" || !Number.isFinite(w.percentLeft)) continue;
    if (lowest === null || w.percentLeft < lowest) {
      lowest = w.percentLeft;
    }
  }
  return lowest;
}

export function alertToneForAccount(
  account: AccountView,
  prefs: Pick<NexusManagerPreferences, "warnThreshold" | "alertThreshold">,
): "ok" | "warn" | "alert" {
  if (
    account.status === "pending_signin" ||
    account.status === "missing_local" ||
    account.status === "provider_disabled"
  ) {
    return "warn";
  }
  const lowest = lowestWindowPercentLeft(account);
  if (lowest === null) return "ok";
  if (lowest <= prefs.alertThreshold) return "alert";
  if (lowest <= prefs.warnThreshold) return "warn";
  return "ok";
}

export function countManagerAlerts(
  accounts: AccountView[],
  prefs: NexusManagerPreferences,
): { total: number; critical: number; warnings: number } {
  let critical = 0;
  let warnings = 0;
  for (const acc of accounts) {
    if (acc.status === "archived" || acc.status === "disabled") continue;
    if (prefs.dismissedAlerts.includes(acc.id)) continue;
    const tone = alertToneForAccount(acc, prefs);
    if (tone === "alert") critical += 1;
    else if (tone === "warn") warnings += 1;
  }
  return { total: critical + warnings, critical, warnings };
}

const localSourceWaits = new WeakMap<object, () => Promise<unknown>>();

export function registerLocalSourceWaitForBackend(
  backend: PluginBackend | null | undefined,
  wait: (() => Promise<unknown>) | null,
): () => void {
  if (!backend) return () => {};
  if (wait) localSourceWaits.set(backend, wait);
  else localSourceWaits.delete(backend);
  return () => {
    if (localSourceWaits.get(backend) === wait) localSourceWaits.delete(backend);
  };
}

export function createNexusManagerClient(
  backend: PluginBackend,
  options?: { guard?: () => void; waitForLocalSource?: () => Promise<unknown> },
) {
  const waitForLocalSource = options?.waitForLocalSource ?? localSourceWaits.get(backend);
  const runGuarded = async <T>(task: () => Promise<T>): Promise<T> => {
    options?.guard?.();
    const result = await task();
    options?.guard?.();
    return result;
  };
  const bridge = () => {
    const candidate = getBridgeAccountsForBackend(backend);
    return candidate?.shouldBlockGatewayFallback() ? candidate : null;
  };
  return {
    listAccounts(): Promise<AccountsListResponse> {
      return runGuarded(async () => {
        await waitForLocalSource?.();
        const b = bridge();
        if (b) return b.listAccounts();
        return backend.invoke("accounts_list", {}) as Promise<AccountsListResponse>;
      });
    },
    getAccount(id: string): Promise<AccountDetailView> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.getAccount(id);
        return backend.invoke("accounts_get", { id }) as Promise<AccountDetailView>;
      });
    },
    renameAccount(id: string, label: string): Promise<AccountView> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.renameAccount(id, label);
        return backend.invoke("accounts_rename", { id, label }) as Promise<AccountView>;
      });
    },
    pauseAccount(id: string): Promise<AccountView> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.pauseAccount(id);
        return backend.invoke("accounts_pause", { id }) as Promise<AccountView>;
      });
    },
    resumeAccount(id: string): Promise<AccountView> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.resumeAccount(id);
        return backend.invoke("accounts_resume", { id }) as Promise<AccountView>;
      });
    },
    refreshUsage(id: string): Promise<AccountView> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.refreshUsage(id);
        return backend.invoke("accounts_refresh_usage", { id }) as Promise<AccountView>;
      });
    },
    removalOf(id: string): Promise<AccountRemoval> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.removalOf(id);
        return backend.invoke("accounts_removal", { id }) as Promise<AccountRemoval>;
      });
    },
    removeAccount(id: string, revision: string): Promise<AccountRemoved> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.removeAccount(id, revision);
        return backend.invoke("accounts_remove", { id, revision }) as Promise<AccountRemoved>;
      });
    },
    /** Opens what was kept of a removed account in the file manager. */
    showKept(id: string): Promise<unknown> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.showKept(id);
        return backend.invoke("accounts_show_kept", { id });
      });
    },
    attachIdentityAccount(
      agentId: string,
      accountId: string,
      replace = false,
    ): Promise<IdentityAttachResponse> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.attachIdentityAccount(agentId, accountId, replace);
        return backend.invoke("identity_attach_account", {
          agentId,
          accountId,
          replace,
        }) as Promise<IdentityAttachResponse>;
      });
    },
    detachIdentityAccount(agentId: string, harness: string): Promise<IdentityAttachResponse> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.detachIdentityAccount(agentId, harness);
        return backend.invoke("identity_detach_account", {
          agentId,
          harness,
        }) as Promise<IdentityAttachResponse>;
      });
    },
    loginHarnesses(): Promise<{ harnesses: LoginHarnessView[] }> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.loginHarnesses();
        return backend.invoke("accounts_login_harnesses", {}) as Promise<{ harnesses: LoginHarnessView[] }>;
      });
    },
    loginStart(args: LoginStartArgs): Promise<LoginStartResponse> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.loginStart(args);
        return backend.invoke("accounts_login_start", { ...args }) as Promise<LoginStartResponse>;
      });
    },
    loginStatus(loginId: string): Promise<LoginStatusResponse> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.loginStatus(loginId);
        return backend.invoke("accounts_login_status", { loginId }) as Promise<LoginStatusResponse>;
      });
    },
    loginCancel(loginId: string): Promise<unknown> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.loginCancel(loginId);
        return backend.invoke("accounts_login_cancel", { loginId });
      });
    },
    setAccountProxy(id: string, proxyUrl: string | null): Promise<AccountView> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.setAccountProxy(id, proxyUrl);
        return backend.invoke("accounts_set_proxy", { id, proxyUrl }) as Promise<AccountView>;
      });
    },
    getIdentityProxy(agentId: string): Promise<IdentityProxyView> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.getIdentityProxy(agentId);
        return backend.invoke("identity_get_proxy", { agentId }) as Promise<IdentityProxyView>;
      });
    },
    setIdentityProxy(agentId: string, proxyUrl: string | null): Promise<IdentityProxyView> {
      return runGuarded(() => {
        const b = bridge();
        if (b) return b.setIdentityProxy(agentId, proxyUrl);
        return backend.invoke("identity_set_proxy", { agentId, proxyUrl }) as Promise<IdentityProxyView>;
      });
    },
  };
}
