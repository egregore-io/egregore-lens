// Local bridge accounts & vendor sign-in client for Lens Nexus Manager.
// Routes operator-only account reads (`core.query "accounts.*"`) and signed
// mutations (`live.command "accounts.*"`) over the local `nexus-lens` bridge
// when the bridge advertises `"accounts"` and the local bridge switch is on,
// with zero Gateway calls and defensive secret scrubbing on every payload.

import { signInUrl } from "@/lib/signInPage";
import { canBridgeTakeOverLocalNode, LOCAL_BRIDGE_AUTHORITY } from "./bridgeAgents";
import type { BridgeLiveHub, BridgeLiveHubEvent } from "./bridgeChatReader";
import { isBridgeFeatureEnabled } from "./bridgeSwitches";
import type { NexusStatus } from "./model";
import type {
  AccountDetailView,
  AccountRemoval,
  AccountRemoved,
  AccountsListResponse,
  AccountView,
  IdentityAttachResponse,
  IdentityProxyView,
  LoginHarnessView,
  LoginStartArgs,
  LoginStartResponse,
  LoginStatusResponse,
  PluginBackend,
} from "./nexusManagerApi";

const ACCOUNTS_CHANGED_EVENT = "lens:nexus-accounts-changed";

const REMOVAL_REFUSAL_CODES = new Set([
  "agents_attached",
  "agents_running",
  "own_account",
  "only_copy_in_folder",
  "changed",
] as const);

const SENSITIVE_KEY_SUBSTRINGS: readonly string[] = [
  "envoverride",
  "envunset",
  "credential",
  "token",
  "apikey",
  "secret",
  "password",
  "passwd",
  "passphrase",
  "cookie",
  "authorization",
  "privatekey",
  "signingkey",
  "sessionkey",
  "oauth",
  "jwt",
  "bearer",
  "xapikey",
  "setcookie",
  "keptat",
];

const SENSITIVE_EXACT_KEYS = new Set(["env", "auth"]);

const SECRET_VALUE_PATTERNS: readonly { pattern: RegExp; replacement: string }[] = [
  { pattern: /\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, replacement: "Bearer [hidden]" },
  { pattern: /\bBasic\s+[A-Za-z0-9._\-+/=]{8,}/gi, replacement: "Basic [hidden]" },
  {
    pattern: /\bsk-(?:(?:ant|proj|live|test|svcacct|admin|or-v1)-)?[A-Za-z0-9_-]{8,}/gi,
    replacement: "[hidden]",
  },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}/g, replacement: "[hidden]" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replacement: "[hidden]" },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/g,
    replacement: "[hidden]",
  },
  {
    pattern: /([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi,
    replacement: "$1[hidden]@",
  },
  {
    pattern:
      /([?&](?:access_token|refresh_token|id_token|api_key|apikey|client_secret|password|passwd|secret|token|code_verifier)=)[^&\s]+/gi,
    replacement: "$1[hidden]",
  },
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
}

function isSensitiveKey(key: string): boolean {
  const norm = normalizeKey(key);
  if (SENSITIVE_EXACT_KEYS.has(norm)) return true;
  return SENSITIVE_KEY_SUBSTRINGS.some((needle) => norm.includes(needle));
}

export function redactAccountString(raw: string): string {
  let out = raw;
  for (const { pattern, replacement } of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Defense-in-depth recursive sanitizer ensuring zero credentials, envOverrides,
 * tokens, or filesystem backup paths ever enter the Lens renderer or DOM.
 */
export function scrubAccountSecrets<T>(value: T): T {
  if (typeof value === "string") {
    return redactAccountString(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubAccountSecrets(item)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) continue;
      out[k] = scrubAccountSecrets(v);
    }
    return out as T;
  }
  return value;
}

let callCounter = 0;
function nextCallId(prefix: string): string {
  callCounter += 1;
  const randomPart =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${callCounter}`;
  return `${prefix}-${randomPart}`;
}

function dispatchAccountsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(ACCOUNTS_CHANGED_EVENT));
  }
}

function sanitizeLoginUrlField(raw: Record<string, unknown>): string | null {
  if (typeof raw.url !== "string" || !raw.url.trim()) return null;
  return signInUrl(raw.url) ?? null;
}

function unwrapCommandResult(raw: unknown): unknown {
  const obj = asRecord(raw);
  if (!obj) return raw;
  if (obj.ok === false) {
    const message =
      typeof obj.message === "string" && obj.message.trim()
        ? redactAccountString(obj.message)
        : "Account command failed.";
    const err = new Error(message) as Error & { code?: number; data?: unknown; kind?: string };
    if (typeof obj.code === "number") err.code = obj.code;
    if (obj.data !== undefined) err.data = scrubAccountSecrets(obj.data);
    if (typeof obj.status === "string") err.kind = obj.status;
    throw err;
  }
  if ("result" in obj) return obj.result;
  return raw;
}

function unwrapAccountObject(raw: unknown): AccountView {
  const obj = asRecord(raw);
  const inner = obj && asRecord(obj.account) ? obj.account : obj;
  if (!inner) {
    throw new Error("Unexpected response from local Nexus accounts bridge.");
  }
  return scrubAccountSecrets(inner) as unknown as AccountView;
}

function unwrapAttachmentsObject(raw: unknown, fallbackAgentId: string): IdentityAttachResponse {
  const obj = asRecord(raw);
  const inner = obj && asRecord(obj.attachments) ? obj.attachments : obj;
  const clean = scrubAccountSecrets(inner ?? {}) as Record<string, unknown>;
  const byHarnessRaw = asRecord(clean.byHarness) ?? {};
  const byHarness: Record<string, string> = {};
  for (const [k, v] of Object.entries(byHarnessRaw)) {
    if (typeof v === "string") byHarness[k] = v;
  }
  return {
    agentId: typeof clean.agentId === "string" && clean.agentId ? clean.agentId : fallbackAgentId,
    byHarness,
    version: typeof clean.version === "number" && Number.isFinite(clean.version) ? clean.version : 0,
  };
}

export class BridgeAccountsClient {
  private unsubscribe: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private lastCapReady = false;

  constructor(
    private readonly hub: BridgeLiveHub,
    private readonly getGatewayStatus: () => NexusStatus | null,
    private readonly getBridgeNodeId: () => string | null,
    private readonly storage?: Storage | null,
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.lastCapReady = this.isReadActive();
    this.unsubscribe = this.hub.onBridgeEvent((event) => this.handleBridgeEvent(event));
    if (this.lastCapReady) {
      this.notifyChanged();
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.lastCapReady = false;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyChanged(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
    dispatchAccountsChanged();
  }

  private handleBridgeEvent(event: BridgeLiveHubEvent): void {
    if (event.type === "event" && event.event === "live.accounts") {
      if (this.isReadActive()) {
        this.notifyChanged();
      }
      return;
    }
    if (event.type === "status" || event.type === "subscribed") {
      const ready = this.isReadActive();
      if (ready !== this.lastCapReady) {
        this.lastCapReady = ready;
        this.notifyChanged();
      } else if (event.type === "subscribed" && ready) {
        this.notifyChanged();
      }
    }
  }

  private isLocalBridgeAuthority(): boolean {
    const status = this.getGatewayStatus();
    if (
      !status ||
      status.connected !== true ||
      status.recordingMode === "bridge" ||
      status.gatewayUrl === LOCAL_BRIDGE_AUTHORITY
    ) {
      return true;
    }
    return canBridgeTakeOverLocalNode({
      bridgeNodeId: this.getBridgeNodeId(),
      gatewayStatus: status,
    });
  }

  /**
   * True when local bridge accounts reads are active (switch on, bridge live
   * and advertising `"accounts"`, targeting this computer rather than a remote Gateway).
   */
  isReadActive(): boolean {
    return (
      isBridgeFeatureEnabled("agents", this.storage) &&
      this.hub.isAvailable() &&
      this.hub.hasCapability("accounts") &&
      this.isLocalBridgeAuthority()
    );
  }

  /**
   * True when local bridge signed accounts mutations and vendor sign-in are active.
   */
  isWriteActive(): boolean {
    return (
      this.isReadActive() &&
      isBridgeFeatureEnabled("send", this.storage) &&
      this.hub.hasCapability("operator_proof")
    );
  }

  /**
   * Whenever the local bridge offers `"accounts"` under the active bridge switch,
   * NO account UI component may fall back to the Gateway HTTP API.
   */
  shouldBlockGatewayFallback(): boolean {
    return this.isReadActive();
  }

  private async query(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.isReadActive()) {
      throw new Error("Local Nexus accounts bridge is unavailable.");
    }
    return await this.hub.request("core.query", { method, params });
  }

  private async command(
    method: string,
    params: Record<string, unknown>,
    callIdPrefix: string,
  ): Promise<unknown> {
    if (!this.isWriteActive()) {
      throw new Error(
        "Enable bridge sending and wait for local operator signing to change accounts without the Gateway.",
      );
    }
    const raw = await this.hub.request("live.command", {
      callId: nextCallId(callIdPrefix),
      method,
      params,
    });
    return unwrapCommandResult(raw);
  }

  async listAccounts(): Promise<AccountsListResponse> {
    const raw = asRecord(await this.query("accounts.list", {}));
    const clean = scrubAccountSecrets(raw ?? {});
    const accounts = Array.isArray(clean.accounts) ? (clean.accounts as AccountView[]) : [];
    return {
      accounts,
      providerAvailable: clean.providerAvailable === true,
      canRemove: clean.canRemove === true,
    };
  }

  async getAccount(id: string): Promise<AccountDetailView> {
    const raw = await this.query("accounts.get", { id: id.trim() });
    return unwrapAccountObject(raw) as AccountDetailView;
  }

  async renameAccount(id: string, label: string): Promise<AccountView> {
    const raw = await this.command(
      "accounts.rename",
      { id: id.trim(), label: label.trim() },
      "acc-rename",
    );
    return unwrapAccountObject(raw);
  }

  async pauseAccount(id: string): Promise<AccountView> {
    const raw = await this.command("accounts.pause", { id: id.trim() }, "acc-pause");
    return unwrapAccountObject(raw);
  }

  async resumeAccount(id: string): Promise<AccountView> {
    const raw = await this.command("accounts.resume", { id: id.trim() }, "acc-resume");
    return unwrapAccountObject(raw);
  }

  async refreshUsage(id: string): Promise<AccountView> {
    const raw = await this.command("accounts.usage.refresh", { id: id.trim() }, "acc-refresh");
    return unwrapAccountObject(raw);
  }

  async removalOf(id: string): Promise<AccountRemoval> {
    const raw = asRecord(await this.query("accounts.removal", { id: id.trim() }));
    const clean = scrubAccountSecrets(raw ?? {});
    const agentsRaw = Array.isArray(clean.agents) ? clean.agents : null;
    const revision = typeof clean.revision === "string" && clean.revision ? clean.revision : null;
    if (!agentsRaw || !revision) {
      throw new Error("Nexus can’t say right now which agents use this account.");
    }
    const agents: AccountRemoval["agents"] = [];
    for (const item of agentsRaw) {
      const entry = asRecord(item);
      if (!entry || typeof entry.agentId !== "string") {
        throw new Error("Nexus can’t say right now which agents use this account.");
      }
      agents.push({
        agentId: entry.agentId,
        name: typeof entry.name === "string" ? entry.name : null,
        running: typeof entry.running === "boolean" ? entry.running : null,
      });
    }
    const reason =
      clean.reason === "own_account" || clean.reason === "signing_in" ? clean.reason : null;
    const folderBytes =
      typeof clean.folderBytes === "number" &&
      Number.isInteger(clean.folderBytes) &&
      clean.folderBytes >= 0
        ? clean.folderBytes
        : null;
    return {
      removable: clean.removable === true,
      reason,
      revision,
      agents,
      folderBytes,
      onlyCopyInFolder:
        typeof clean.onlyCopyInFolder === "boolean" ? clean.onlyCopyInFolder : null,
      onThisComputer: true,
    };
  }

  async removeAccount(id: string, revision: string): Promise<AccountRemoved> {
    try {
      const raw = asRecord(
        await this.command(
          "accounts.remove",
          { id: id.trim(), revision: revision.trim() },
          "acc-remove",
        ),
      );
      if (!raw || raw.removed !== true) {
        return { outcome: "unknown" };
      }
      // Inspect keptAt strictly as a boolean before dropping it; never expose raw filesystem paths.
      const kept = typeof raw.keptAt === "string" && raw.keptAt.trim().length > 0;
      const folderRemoved = typeof raw.folderRemoved === "boolean" ? raw.folderRemoved : null;
      return {
        outcome: "removed",
        folderRemoved,
        kept,
        canShow: false,
        onThisComputer: true,
      };
    } catch (error) {
      const errObj = error as Error & { kind?: string; code?: number; data?: unknown };
      if (errObj?.kind === "unknown" || errObj?.kind === "timeout") {
        return { outcome: "unknown" };
      }
      const data = asRecord(scrubAccountSecrets(errObj?.data));
      const errorCode = typeof data?.errorCode === "string" ? data.errorCode : "";
      if (errorCode === "agents_running") {
        const rawAgents = Array.isArray(data?.agents) ? data.agents : [];
        const agents = rawAgents
          .map((one) => {
            const rec = asRecord(one);
            if (!rec) return null;
            return {
              agentId: typeof rec.agentId === "string" && rec.agentId ? rec.agentId : null,
              name: typeof rec.name === "string" && rec.name ? rec.name : null,
            };
          })
          .filter((item): item is { agentId: string | null; name: string | null } => item !== null);
        return { outcome: "agents_running", agents };
      }
      if (
        REMOVAL_REFUSAL_CODES.has(
          errorCode as "agents_attached" | "agents_running" | "own_account" | "only_copy_in_folder" | "changed",
        )
      ) {
        return {
          outcome: errorCode as
            | "agents_attached"
            | "own_account"
            | "only_copy_in_folder"
            | "changed",
        };
      }
      if (errObj?.code === -32009) {
        return { outcome: "changed" };
      }
      throw error;
    }
  }

  async showKept(_id: string): Promise<unknown> {
    throw new Error("Open the kept folder from your file manager on this computer.");
  }

  async attachIdentityAccount(
    agentId: string,
    accountId: string,
    replace = false,
  ): Promise<IdentityAttachResponse> {
    const raw = await this.command(
      "accounts.attach",
      { agentId: agentId.trim(), accountId: accountId.trim(), replace: Boolean(replace) },
      "acc-attach",
    );
    return unwrapAttachmentsObject(raw, agentId.trim());
  }

  async detachIdentityAccount(
    agentId: string,
    harness: string,
  ): Promise<IdentityAttachResponse> {
    const raw = await this.command(
      "accounts.detach",
      { agentId: agentId.trim(), harness: harness.trim() },
      "acc-detach",
    );
    return unwrapAttachmentsObject(raw, agentId.trim());
  }

  async loginHarnesses(): Promise<{ harnesses: LoginHarnessView[] }> {
    const raw = asRecord(await this.query("accounts.login.harnesses", {}));
    const clean = scrubAccountSecrets(raw ?? {});
    return {
      harnesses: Array.isArray(clean.harnesses) ? (clean.harnesses as LoginHarnessView[]) : [],
    };
  }

  async loginStart(args: LoginStartArgs): Promise<LoginStartResponse> {
    const params: Record<string, unknown> = {
      harness: args.harness.trim(),
    };
    if (args.label !== undefined && args.label.trim()) {
      params.label = args.label.trim();
    }
    if (args.accountId !== undefined && args.accountId.trim()) {
      params.accountId = args.accountId.trim();
    }
    if (args.proxyUrl !== undefined) {
      params.proxyUrl = args.proxyUrl.trim() ? args.proxyUrl.trim() : null;
    }
    if (args.preferDeviceCode !== undefined) {
      params.preferDeviceCode = Boolean(args.preferDeviceCode);
    }
    const raw = asRecord(await this.command("accounts.login.start", params, "acc-login-start"));
    if (!raw) {
      throw new Error("Nexus did not start the sign-in.");
    }
    const safeUrl = sanitizeLoginUrlField(raw);
    const clean = scrubAccountSecrets(raw);
    return {
      ...(clean as unknown as LoginStartResponse),
      ok: clean.ok !== false,
      url: safeUrl,
    };
  }

  async loginStatus(loginId: string): Promise<LoginStatusResponse> {
    const raw = asRecord(
      await this.query("accounts.login.status", { loginId: loginId.trim() }),
    );
    if (!raw) {
      throw new Error("Could not read the sign-in status from Nexus.");
    }
    const safeUrl = sanitizeLoginUrlField(raw);
    const clean = scrubAccountSecrets(raw) as unknown as LoginStatusResponse;
    return {
      ...clean,
      url: safeUrl,
    };
  }

  async loginCancel(loginId: string): Promise<unknown> {
    const raw = await this.command(
      "accounts.login.cancel",
      { loginId: loginId.trim() },
      "acc-login-cancel",
    );
    return scrubAccountSecrets(raw);
  }

  async setAccountProxy(id: string, proxyUrl: string | null): Promise<AccountView> {
    const raw = await this.command(
      "accounts.proxy.set",
      { id: id.trim(), proxyUrl: proxyUrl && proxyUrl.trim() ? proxyUrl.trim() : null },
      "acc-proxy-set",
    );
    return unwrapAccountObject(raw);
  }

  async getIdentityProxy(agentId: string): Promise<IdentityProxyView> {
    const raw = asRecord(
      await this.query("accounts.proxy.get", { agentId: agentId.trim() }),
    );
    const clean = scrubAccountSecrets(raw ?? {});
    return {
      agentId:
        typeof clean.agentId === "string" && clean.agentId ? clean.agentId : agentId.trim(),
      proxyUrl: typeof clean.proxyUrl === "string" ? clean.proxyUrl : null,
      effectiveProxyUrl:
        typeof clean.effectiveProxyUrl === "string" ? clean.effectiveProxyUrl : null,
      inheritedFromAccountId:
        typeof clean.inheritedFromAccountId === "string" ? clean.inheritedFromAccountId : null,
    };
  }

  async setIdentityProxy(_agentId: string, _proxyUrl: string | null): Promise<IdentityProxyView> {
    throw new Error("Per-agent proxy overrides cannot be updated over the local bridge yet.");
  }
}

const bridgeAccountsByBackend = new WeakMap<PluginBackend, BridgeAccountsClient>();

export function registerBridgeAccountsForBackend(
  backend: PluginBackend | null | undefined,
  client: BridgeAccountsClient | null,
): void {
  if (!backend) return;
  if (client) bridgeAccountsByBackend.set(backend, client);
  else bridgeAccountsByBackend.delete(backend);
}

export function getBridgeAccountsForBackend(
  backend: PluginBackend | null | undefined,
): BridgeAccountsClient | null {
  return backend ? (bridgeAccountsByBackend.get(backend) ?? null) : null;
}
