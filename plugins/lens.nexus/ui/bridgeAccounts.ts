// Local SDK accounts & vendor sign-in client for Lens Nexus Manager.
// Routes operator-only account reads and signed mutations through `@egregore/nexus-sdk/objects`
// `Account` over the shared main-process SDK transport when this window targets a confirmed
// local Nexus, keeping the bridge hub strictly for live `live.accounts` change notifications
// and applying defensive secret scrubbing on every payload.

import { Account, Agent, type Answer, type ObjectBinding } from "@egregore/nexus-sdk/objects";
import { signInUrl } from "@/lib/signInPage";
import { LOCAL_BRIDGE_AUTHORITY } from "./bridgeAgents";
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

function dispatchAccountsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(ACCOUNTS_CHANGED_EVENT));
  }
}

function sanitizeLoginUrlField(raw: Record<string, unknown>): string | null {
  if (typeof raw.url !== "string" || !raw.url.trim()) return null;
  return signInUrl(raw.url) ?? null;
}

function unwrapAccountObject(raw: unknown): AccountView {
  const obj = asRecord(raw);
  const inner = obj && asRecord(obj.account) ? obj.account : obj;
  if (!inner) {
    throw new Error("Unexpected response from local Nexus accounts.");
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

function normalizeUrl(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

function classifyRemovalRefusal(reason: string): AccountRemoved | null {
  const lowered = reason.toLowerCase();
  if (lowered.includes("agents_running") || lowered.includes("still running") || lowered.includes("running on this account")) {
    return { outcome: "agents_running", agents: [] };
  }
  if (lowered.includes("agents_attached") || lowered.includes("still attached") || lowered.includes("uses this account")) {
    return { outcome: "agents_attached" };
  }
  if (lowered.includes("own_account") || lowered.includes("own account")) {
    return { outcome: "own_account" };
  }
  if (lowered.includes("only_copy_in_folder") || lowered.includes("only copy")) {
    return { outcome: "only_copy_in_folder" };
  }
  if (
    lowered.includes("changed") ||
    lowered.includes("in progress") ||
    lowered.includes("revision") ||
    lowered.includes("conflict")
  ) {
    return { outcome: "changed" };
  }
  return null;
}

export interface BridgeAccountsAuthorityOptions {
  readonly connectNexus?: () => Promise<ObjectBinding>;
  readonly isReplacingAuthority?: () => boolean;
  readonly getSourceSignature?: () => string;
  readonly storage?: Storage | null;
}

export class BridgeAccountsClient {
  private unsubscribe: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private lastCapReady = false;
  private readonly connectNexus?: () => Promise<ObjectBinding>;
  private readonly isReplacingAuthority: () => boolean;
  private readonly getSourceSignature: () => string;
  private readonly storage?: Storage | null;

  constructor(
    private readonly hub: BridgeLiveHub,
    private readonly getGatewayStatus: () => NexusStatus | null,
    private readonly getBridgeNodeId: () => string | null,
    optionsOrStorage?: BridgeAccountsAuthorityOptions | Storage | null,
  ) {
    const isOptions =
      optionsOrStorage && typeof optionsOrStorage === "object" && !("getItem" in optionsOrStorage);
    const opts = isOptions ? (optionsOrStorage as BridgeAccountsAuthorityOptions) : undefined;
    this.connectNexus = opts?.connectNexus;
    this.isReplacingAuthority = opts?.isReplacingAuthority ?? (() => false);
    this.getSourceSignature = opts?.getSourceSignature ?? (() => this.defaultSourceSignature());
    this.storage = isOptions ? opts?.storage : (optionsOrStorage as Storage | null | undefined);
  }

  private defaultSourceSignature(): string {
    const status = this.getGatewayStatus();
    return [
      this.isReplacingAuthority() ? "1" : "0",
      status?.connected ? "1" : "0",
      status?.recordingMode ?? "",
      status?.gatewayUrl?.trim() ?? "",
      status?.localGatewayUrl?.trim() ?? "",
      status?.nodeId?.trim() ?? "",
      status?.sourceGeneration?.trim() ?? "",
    ].join("\0");
  }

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

  private isConfirmedLocalAuthority(): boolean {
    if (this.isReplacingAuthority()) return false;
    const status = this.getGatewayStatus();
    if (!status) return false;
    const gatewayUrl = status.gatewayUrl?.trim() ?? "";
    if (status.recordingMode === "bridge" || gatewayUrl === LOCAL_BRIDGE_AUTHORITY) {
      return true;
    }
    const localGatewayUrl = status.localGatewayUrl?.trim() ?? "";
    if (gatewayUrl && localGatewayUrl && normalizeUrl(gatewayUrl) === normalizeUrl(localGatewayUrl)) {
      return true;
    }
    const bridgeNodeId = this.getBridgeNodeId()?.trim() ?? "";
    const statusNodeId = status.nodeId?.trim() ?? "";
    if (bridgeNodeId && statusNodeId && bridgeNodeId === statusNodeId) {
      return true;
    }
    return false;
  }

  /**
   * True when local SDK account reads are active (SDK connector present and
   * this window targets confirmed local Nexus authority).
   */
  isReadActive(): boolean {
    return typeof this.connectNexus === "function" && this.isConfirmedLocalAuthority();
  }

  /**
   * True when local SDK signed account mutations and vendor sign-in are active
   * (requires the bridge Send switch alongside confirmed local authority).
   */
  isWriteActive(): boolean {
    return this.isReadActive() && isBridgeFeatureEnabled("send", this.storage);
  }

  /**
   * Whenever local SDK accounts are active for this computer — or authority is
   * mid-transition (even without an SDK connector) — no account UI component
   * may fall back to the Gateway HTTP API.
   */
  shouldBlockGatewayFallback(): boolean {
    if (this.isReplacingAuthority()) return true;
    return this.isReadActive();
  }

  private assertSourceUnchanged(startSource: string): void {
    if (
      this.isReplacingAuthority() ||
      this.getSourceSignature() !== startSource ||
      !this.isConfirmedLocalAuthority()
    ) {
      throw new Error("Nexus source changed while accessing accounts.");
    }
  }

  private async runSdk<T>(
    label: string,
    op: (binding: ObjectBinding) => Promise<Answer<T>>,
    options?: { mutation?: boolean },
  ): Promise<Answer<T>> {
    if (this.isReplacingAuthority()) {
      throw new Error("Nexus source is switching while accessing accounts.");
    }
    if (options?.mutation && !this.isWriteActive()) {
      throw new Error(
        "Enable bridge sending to change accounts without the Gateway.",
      );
    }
    if (!this.isReadActive() || !this.connectNexus) {
      throw new Error(`Local Nexus accounts are unavailable for ${label}.`);
    }
    const startSource = this.getSourceSignature();
    const binding = await this.connectNexus();
    this.assertSourceUnchanged(startSource);
    if (options?.mutation && !this.isWriteActive()) {
      throw new Error(
        "Enable bridge sending to change accounts without the Gateway.",
      );
    }
    const answer = await op(binding);
    this.assertSourceUnchanged(startSource);
    return answer;
  }

  private requireDone<T>(answer: Answer<T>, fallbackMessage: string): T {
    if (answer.state === "done") return answer.value;
    if (answer.state === "refused" && answer.reason) {
      throw new Error(redactAccountString(answer.reason));
    }
    throw new Error(fallbackMessage);
  }

  async listAccounts(): Promise<AccountsListResponse> {
    const answer = await this.runSdk("list", (binding) => Account.list(binding));
    const value = this.requireDone(answer, "Local Nexus could not list accounts.");
    const clean = scrubAccountSecrets(value);
    return {
      accounts: Array.isArray(clean.accounts) ? (clean.accounts as unknown as AccountView[]) : [],
      providerAvailable: clean.providerAvailable === true,
      canRemove: clean.canRemove === true,
    };
  }

  async getAccount(id: string): Promise<AccountDetailView> {
    const cleanId = id.trim();
    const answer = await this.runSdk("get", (binding) => Account.get(binding, cleanId));
    const value = this.requireDone(answer, "Local Nexus could not read this account.");
    return unwrapAccountObject(value) as AccountDetailView;
  }

  async renameAccount(id: string, label: string): Promise<AccountView> {
    const cleanId = id.trim();
    const cleanLabel = label.trim();
    const answer = await this.runSdk(
      "rename",
      (binding) => new Account(binding, { id: cleanId }).rename(cleanLabel),
      { mutation: true },
    );
    const value = this.requireDone(answer, "Local Nexus could not rename this account.");
    return unwrapAccountObject(value);
  }

  async pauseAccount(id: string): Promise<AccountView> {
    const cleanId = id.trim();
    const answer = await this.runSdk(
      "pause",
      (binding) => new Account(binding, { id: cleanId }).pause(),
      { mutation: true },
    );
    const value = this.requireDone(answer, "Local Nexus could not pause this account.");
    return unwrapAccountObject(value);
  }

  async resumeAccount(id: string): Promise<AccountView> {
    const cleanId = id.trim();
    const answer = await this.runSdk(
      "resume",
      (binding) => new Account(binding, { id: cleanId }).resume(),
      { mutation: true },
    );
    const value = this.requireDone(answer, "Local Nexus could not resume this account.");
    return unwrapAccountObject(value);
  }

  async refreshUsage(id: string): Promise<AccountView> {
    const cleanId = id.trim();
    const answer = await this.runSdk(
      "refreshUsage",
      (binding) => new Account(binding, { id: cleanId }).refreshUsage(),
      { mutation: true },
    );
    const value = this.requireDone(answer, "Local Nexus could not refresh account usage.");
    return unwrapAccountObject(value);
  }

  async removalOf(id: string): Promise<AccountRemoval> {
    const cleanId = id.trim();
    const answer = await this.runSdk("removal", (binding) =>
      new Account(binding, { id: cleanId }).removalPlan(),
    );
    const raw = this.requireDone(
      answer,
      "Nexus can’t say right now which agents use this account.",
    );
    const clean = scrubAccountSecrets(raw) as Record<string, unknown>;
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
    const cleanId = id.trim();
    const cleanRev = revision.trim();
    const answer = await this.runSdk(
      "remove",
      (binding) => new Account(binding, { id: cleanId }).remove(cleanRev),
      { mutation: true },
    );
    if (answer.state === "unknown") {
      return { outcome: "unknown" };
    }
    if (answer.state === "refused") {
      const reason = answer.reason ? redactAccountString(answer.reason) : "";
      const classified = classifyRemovalRefusal(reason);
      if (classified) return classified;
      throw new Error(reason || "Local Nexus refused removing this account.");
    }
    if (answer.state !== "done") {
      throw new Error("Local Nexus could not be reached to remove this account.");
    }
    const raw = asRecord(answer.value);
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
  }

  async showKept(_id: string): Promise<unknown> {
    throw new Error("Open the kept folder from your file manager on this computer.");
  }

  async attachIdentityAccount(
    agentId: string,
    accountId: string,
    replace = false,
  ): Promise<IdentityAttachResponse> {
    const cleanAgentId = agentId.trim();
    const cleanAccountId = accountId.trim();
    const answer = await this.runSdk(
      "attach",
      async (binding) => {
        // Ensure both Agent and Account (including newly signed-in accounts) are bound in
        // this window's main-process scope before submitting the signed attach command.
        const [roster, accounts] = await Promise.all([
          Agent.list(binding),
          Account.list(binding),
        ]);
        if (roster.state !== "done" || accounts.state !== "done") {
          return roster.state === "refused"
            ? roster
            : accounts.state === "refused"
              ? accounts
              : { state: "not_reached" as const, callId: roster.callId };
        }
        if (!this.isWriteActive()) {
          throw new Error("Enable bridge sending to change accounts without the Gateway.");
        }
        return new Account(binding, { id: cleanAccountId }).attachToAgent(cleanAgentId, {
          replace: Boolean(replace),
        });
      },
      { mutation: true },
    );
    const value = this.requireDone(answer, "Local Nexus could not attach this account.");
    return unwrapAttachmentsObject(value, cleanAgentId);
  }

  async detachIdentityAccount(
    agentId: string,
    harness: string,
  ): Promise<IdentityAttachResponse> {
    const cleanAgentId = agentId.trim();
    const cleanHarness = harness.trim();
    const answer = await this.runSdk(
      "detach",
      async (binding) => {
        const roster = await Agent.list(binding);
        if (roster.state !== "done") {
          return roster.state === "refused"
            ? roster
            : { state: "not_reached" as const, callId: roster.callId };
        }
        if (!this.isWriteActive()) {
          throw new Error("Enable bridge sending to change accounts without the Gateway.");
        }
        return Account.detachFromAgent(binding, cleanAgentId, cleanHarness);
      },
      { mutation: true },
    );
    const value = this.requireDone(answer, "Local Nexus could not detach this account.");
    return unwrapAttachmentsObject(value, cleanAgentId);
  }

  async loginHarnesses(): Promise<{ harnesses: LoginHarnessView[] }> {
    const answer = await this.runSdk("loginHarnesses", (binding) =>
      Account.loginHarnesses(binding),
    );
    const value = this.requireDone(answer, "Local Nexus could not list sign-in harnesses.");
    const clean = scrubAccountSecrets(value);
    return {
      harnesses: Array.isArray(clean) ? (clean as unknown as LoginHarnessView[]) : [],
    };
  }

  async loginStart(args: LoginStartArgs): Promise<LoginStartResponse> {
    const input = {
      harness: args.harness.trim(),
      ...(args.label !== undefined && args.label.trim() ? { label: args.label.trim() } : {}),
      ...(args.accountId !== undefined && args.accountId.trim()
        ? { accountId: args.accountId.trim() }
        : {}),
      ...(args.proxyUrl !== undefined
        ? { proxyUrl: args.proxyUrl.trim() ? args.proxyUrl.trim() : null }
        : {}),
      ...(args.preferDeviceCode !== undefined
        ? { preferDeviceCode: Boolean(args.preferDeviceCode) }
        : {}),
    };
    const answer = await this.runSdk(
      "loginStart",
      (binding) => Account.startLogin(binding, input),
      { mutation: true },
    );
    const value = this.requireDone(answer, "Nexus did not start the sign-in.");
    const raw = asRecord(value);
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
    const cleanId = loginId.trim();
    const answer = await this.runSdk("loginStatus", (binding) =>
      Account.loginStatus(binding, cleanId),
    );
    const value = this.requireDone(answer, "Could not read the sign-in status from Nexus.");
    const raw = asRecord(value);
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
    const cleanId = loginId.trim();
    const answer = await this.runSdk(
      "loginCancel",
      (binding) => Account.cancelLogin(binding, cleanId),
      { mutation: true },
    );
    const value = this.requireDone(answer, "Local Nexus could not cancel the sign-in.");
    return scrubAccountSecrets(value);
  }

  async setAccountProxy(id: string, proxyUrl: string | null): Promise<AccountView> {
    const cleanId = id.trim();
    const cleanProxy = proxyUrl && proxyUrl.trim() ? proxyUrl.trim() : null;
    const answer = await this.runSdk(
      "setProxy",
      (binding) => new Account(binding, { id: cleanId }).setProxy(cleanProxy),
      { mutation: true },
    );
    const value = this.requireDone(answer, "Local Nexus could not update the account proxy.");
    return unwrapAccountObject(value);
  }

  async getIdentityProxy(agentId: string): Promise<IdentityProxyView> {
    const cleanAgentId = agentId.trim();
    const answer = await this.runSdk("getIdentityProxy", (binding) =>
      Account.agentProxy(binding, cleanAgentId),
    );
    const value = this.requireDone(answer, "Local Nexus could not read the agent proxy.");
    const clean = scrubAccountSecrets(value);
    return {
      agentId: clean.agentId || cleanAgentId,
      proxyUrl: clean.proxyUrl ?? null,
      effectiveProxyUrl: clean.effectiveProxyUrl ?? null,
      inheritedFromAccountId: clean.inheritedFromAccountId ?? null,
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
