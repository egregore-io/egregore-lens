import {
  hmrCanReplaceRegistrations,
  warnHmrReplacement,
} from "@/lib/hmrRegistry";

export type BindingRefNode = Readonly<{
  kind: string;
  id: string;
  role?: string;
  label?: string;
}>;

export type ChatBindingRef = Readonly<{
  scope?: BindingRefNode;
  subject: BindingRefNode;
  title?: string;
}>;

export type ChatPaneBinding = Readonly<{
  resolverId: string;
  target: Readonly<Record<string, unknown>>;
  bindingRef?: ChatBindingRef;
  metadata?: Readonly<Record<string, unknown>>;
}>;

export type ResolvedChatPaneBinding = Readonly<{
  binding: ChatPaneBinding;
  chatId: string;
  title?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
}>;

export type ChatPaneBindingResolver = Readonly<{
  id: string;
  resolve(binding: ChatPaneBinding): ResolvedChatPaneBinding | null;
  normalizeTarget?(
    target: Readonly<Record<string, unknown>>,
  ): Readonly<Record<string, unknown>>;
}>;

/**
 * Who registered a plugin resolver, stamped by the HOST (C13 §1): the plugin
 * id and the activation that was current when it registered. A caller cannot
 * supply it; built-in (core) registrations carry none.
 */
export type ChatPaneBindingResolverOwner = Readonly<{
  pluginId: string;
  activation: object;
}>;

/**
 * The host's resolver lifetime for ONE plugin activation, separate from the
 * host's own activation bookkeeping. While `activating` the plugin may
 * register; only after `markReady` may its resolvers serve backing; `revoke`
 * closes both synchronously and removes exactly this lifetime's entries. Only
 * lifetimes created here are honoured.
 */
export type ChatPaneBindingResolverLifetime = Readonly<{
  owner: ChatPaneBindingResolverOwner;
  markReady(): void;
  revoke(): void;
}>;

export type ChatPaneBindingResolverRegistration = Readonly<{
  id: string;
  owner: ChatPaneBindingResolverOwner | null;
  /** May serve backing now: always for built-ins, only a ready lifetime's for plugins. */
  ready: boolean;
}>;

type LifetimeRecord = {
  readonly owner: ChatPaneBindingResolverOwner;
  state: "activating" | "ready" | "revoked";
  readonly entries: Set<ResolverEntry>;
};

// Each registration is its own entry object, so a disposer removes only the
// entry it created: a stale or repeated disposer never removes a successor,
// even one that re-registered the same resolver object.
type ResolverEntry = Readonly<{
  id: string;
  owner: ChatPaneBindingResolverOwner | null;
  lifetime: LifetimeRecord | null;
  resolve(binding: ChatPaneBinding): ResolvedChatPaneBinding | null;
  normalizeTarget?(
    target: Readonly<Record<string, unknown>>,
  ): Readonly<Record<string, unknown>>;
}>;

const resolvers = new Map<string, ResolverEntry>();
const lifetimeRecords = new WeakMap<object, LifetimeRecord>();
const normalizerReadyListeners = new Set<() => void>();

function notifyNormalizerReady(): void {
  for (const listener of [...normalizerReadyListeners]) {
    try {
      listener();
    } catch {
      // Keep registry notifications isolated from listener failures.
    }
  }
}

export function subscribeChatPaneBindingNormalizers(
  listener: () => void,
): () => void {
  normalizerReadyListeners.add(listener);
  return () => {
    normalizerReadyListeners.delete(listener);
  };
}

export function createChatPaneBindingResolverLifetime(
  pluginId: string,
  activation: object,
): ChatPaneBindingResolverLifetime {
  const record: LifetimeRecord = {
    owner: Object.freeze({ pluginId, activation }),
    state: "activating",
    entries: new Set(),
  };
  const lifetime: ChatPaneBindingResolverLifetime = Object.freeze({
    owner: record.owner,
    markReady() {
      if (record.state === "activating") {
        record.state = "ready";
        let hasNormalizer = false;
        for (const entry of record.entries) {
          if (entry.normalizeTarget && resolvers.get(entry.id) === entry) {
            hasNormalizer = true;
            break;
          }
        }
        if (hasNormalizer) notifyNormalizerReady();
      }
    },
    revoke() {
      record.state = "revoked";
      for (const entry of record.entries) {
        if (resolvers.get(entry.id) === entry) resolvers.delete(entry.id);
      }
      record.entries.clear();
    },
  });
  lifetimeRecords.set(lifetime, record);
  return lifetime;
}

/** Built-in (core) resolvers: unowned, no namespace fence (C13 §1 `egregore.*`). */
export function registerChatPaneBindingResolver(
  resolver: ChatPaneBindingResolver,
): () => void {
  const id = normalizeResolverId(resolver.id);
  const existing = resolvers.get(id);

  if (existing) {
    // HMR re-runs plugin activation while this registry survives the swap; the plugin's
    // own disposer died with its old module instance. Replace (loudly) in dev; the hard
    // error stays everywhere else — it catches real cross-plugin id collisions.
    if (!hmrCanReplaceRegistrations()) {
      throw new Error(
        `Chat pane binding resolver "${id}" is already registered.`,
      );
    }
    warnHmrReplacement("chat-pane", id);
  }

  const registeredResolver = id === resolver.id ? resolver : { ...resolver, id };
  const normalizeTarget = registeredResolver.normalizeTarget;
  return insertResolverEntry({
    id,
    owner: null,
    lifetime: null,
    resolve: (binding) => registeredResolver.resolve(binding),
    ...(typeof normalizeTarget === "function"
      ? {
          normalizeTarget: (target) =>
            Reflect.apply(normalizeTarget, registeredResolver, [target]),
        }
      : {}),
  });
}

/**
 * Plugin resolvers (the `ctx.chatPlane` door). The host passes the
 * activation's lifetime; the caller supplies only the resolver. `id` and
 * `resolve` are read exactly once, then admission is checked, so a getter
 * cannot retire it unseen. The id must be `<pluginId>.<name>` with a dot-free
 * name: the owner is the id without its last segment, so nested plugin ids
 * never share a namespace. Nothing calls `resolve` to check ownership.
 */
export function registerOwnedChatPaneBindingResolver(
  lifetime: ChatPaneBindingResolverLifetime,
  resolver: unknown,
): () => void {
  const record = lifetimeRecords.get(lifetime);
  if (!record) {
    throw new Error("[plugin-gate] chat pane binding resolver lifetime was not issued by the host.");
  }
  const { pluginId, activation } = record.owner;
  const gate = (message: string) =>
    new Error(`[plugin-gate] ${pluginId}: chat pane binding resolver ${message}`);
  let rawId: unknown;
  let resolve: unknown;
  let normalizeTarget: unknown;
  try {
    const candidate = resolver as {
      id?: unknown;
      resolve?: unknown;
      normalizeTarget?: unknown;
    };
    rawId = candidate.id;
    resolve = candidate.resolve;
    normalizeTarget = candidate.normalizeTarget;
  } catch {
    throw gate("could not be read.");
  }
  if (typeof rawId !== "string" || !rawId.trim()) {
    throw gate("id must be a non-empty string.");
  }
  const id = rawId.trim();
  if (record.state === "revoked") {
    throw gate(`${JSON.stringify(id)} cannot be registered by a retired activation.`);
  }
  if (!isPluginResolverId(pluginId, id)) {
    throw gate(`${JSON.stringify(id)} must be "${pluginId}.<name>".`);
  }
  if (typeof resolve !== "function") throw gate(`${JSON.stringify(id)}: resolve must be a function.`);
  if (normalizeTarget !== undefined && typeof normalizeTarget !== "function") {
    throw gate(`${JSON.stringify(id)}: normalizeTarget must be a function.`);
  }

  const existing = resolvers.get(id);
  if (existing) {
    // Under HMR only the same plugin's earlier activation is replaced; a
    // built-in or another owner's entry stays a hard error.
    if (
      !hmrCanReplaceRegistrations() ||
      existing.owner?.pluginId !== pluginId
    ) {
      throw new Error(`Chat pane binding resolver "${id}" is already registered.`);
    }
    warnHmrReplacement("chat-pane", id);
  }

  return insertResolverEntry({
    id,
    owner: Object.freeze({ pluginId, activation }),
    lifetime: record,
    resolve: (binding) =>
      Reflect.apply(resolve as ChatPaneBindingResolver["resolve"], resolver, [binding]),
    ...(typeof normalizeTarget === "function"
      ? {
          normalizeTarget: (target: Readonly<Record<string, unknown>>) =>
            Reflect.apply(
              normalizeTarget as NonNullable<ChatPaneBindingResolver["normalizeTarget"]>,
              resolver,
              [target],
            ),
        }
      : {}),
  });
}

/**
 * Host-held registration record; never calls the resolver. A retired owner is
 * never returned (its entries are gone); `ready` says whether it may serve
 * backing now.
 */
export function getChatPaneBindingResolverRegistration(
  resolverId: string,
): ChatPaneBindingResolverRegistration | null {
  const entry = resolvers.get(resolverId);
  if (!entry || entry.lifetime?.state === "revoked") return null;
  return Object.freeze({
    id: entry.id,
    owner: entry.owner,
    ready: entry.lifetime === null || entry.lifetime.state === "ready",
  });
}

function insertResolverEntry(fields: ResolverEntry): () => void {
  const entry: ResolverEntry = Object.freeze({ ...fields });
  const replaced = resolvers.get(entry.id);
  replaced?.lifetime?.entries.delete(replaced);
  resolvers.set(entry.id, entry);
  entry.lifetime?.entries.add(entry);
  if (
    entry.normalizeTarget &&
    (!entry.lifetime || entry.lifetime.state === "ready")
  ) {
    notifyNormalizerReady();
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    entry.lifetime?.entries.delete(entry);
    if (resolvers.get(entry.id) === entry) {
      resolvers.delete(entry.id);
    }
  };
}

function isPluginResolverId(pluginId: string, id: string): boolean {
  const prefix = `${pluginId}.`;
  if (!id.startsWith(prefix)) return false;
  const name = id.slice(prefix.length);
  return name.length > 0 && !name.includes(".");
}

export function resolveChatPaneBinding(
  binding: ChatPaneBinding | null | undefined,
): ResolvedChatPaneBinding | null {
  if (!isChatPaneBinding(binding)) {
    return null;
  }

  const entry = resolvers.get(binding.resolverId);
  if (!entry?.lifetime) return entry?.resolve(binding) ?? null;
  // A plugin resolver serves backing only while its lifetime is ready, and a
  // result is dropped when the call retired the lifetime or replaced the entry.
  if (entry.lifetime.state !== "ready") return null;
  const resolved = entry.resolve(binding);
  if (entry.lifetime.state !== "ready" || resolvers.get(binding.resolverId) !== entry) {
    return null;
  }
  return resolved ?? null;
}

export function isChatPaneBinding(value: unknown): value is ChatPaneBinding {
  if (!isPlainObject(value)) {
    return false;
  }

  const candidate = value as Partial<ChatPaneBinding>;
  return (
    typeof candidate.resolverId === "string" &&
    candidate.resolverId.trim().length > 0 &&
    isDurableTarget(candidate.target) &&
    (candidate.bindingRef === undefined ||
      isChatBindingRef(candidate.bindingRef)) &&
    (candidate.metadata === undefined ||
      isDurableRecord(candidate.metadata))
  );
}

export function chatPaneBindingEquals(
  left: ChatPaneBinding | null | undefined,
  right: ChatPaneBinding | null | undefined,
): boolean {
  if (!left || !right) {
    return left === right;
  }

  return chatPaneBindingKey(left) === chatPaneBindingKey(right);
}

function normalizedTargetForBinding(
  binding: ChatPaneBinding,
): Readonly<Record<string, unknown>> {
  const entry = resolvers.get(binding.resolverId);
  if (!entry?.normalizeTarget) return binding.target;
  if (entry.lifetime && entry.lifetime.state !== "ready") return binding.target;
  let normalized: unknown;
  try {
    normalized = entry.normalizeTarget(binding.target);
  } catch {
    return binding.target;
  }
  if (
    entry.lifetime &&
    (entry.lifetime.state !== "ready" || resolvers.get(binding.resolverId) !== entry)
  ) {
    return binding.target;
  }
  return isDurableTarget(normalized) ? normalized : binding.target;
}

export function normalizeChatPaneBinding(
  binding: ChatPaneBinding,
): ChatPaneBinding {
  if (!isChatPaneBinding(binding)) return binding;
  const normalized = normalizedTargetForBinding(binding);
  if (
    normalized === binding.target ||
    stableStringify(normalized) === stableStringify(binding.target)
  ) {
    return binding;
  }
  return { ...binding, target: normalized };
}

export function chatPaneBindingKey(binding: ChatPaneBinding): string {
  if (!isChatPaneBinding(binding)) {
    throw new Error("Invalid chat pane binding cannot produce a stable key.");
  }

  return `${binding.resolverId}:${stableStringify(normalizedTargetForBinding(binding))}`;
}

export const EGREGORE_SESSION_RESOLVER_ID = "egregore.session";
export const NEXUS_CONVERSATION_RESOLVER_ID = "lens.nexus.conversation";
const LEGACY_NEXUS_SIDE_CHAT_ID_PREFIX = "extension:lens.nexus:nexus-side-chat:";

/**
 * True when `binding` is a restored name-only Nexus conversation binding
 * (`mode` + `target` only, no `bindingRef` and no exact Gateway/session/agent/thread/me scope).
 */
export function isNameOnlyNexusChatBinding(binding: ChatPaneBinding): boolean {
  if (binding.resolverId !== NEXUS_CONVERSATION_RESOLVER_ID) return false;
  if (binding.bindingRef !== undefined) return false;
  const target = binding.target;
  for (const key of Object.keys(target)) {
    if (key !== "mode" && key !== "target") return false;
  }
  return (
    (target.mode === "thread" || target.mode === "dm" || target.mode === "session") &&
    typeof target.target === "string" &&
    target.target.trim().length > 0
  );
}

export function egregoreSessionChatBinding(sessionId: string): ChatPaneBinding {
  return {
    resolverId: EGREGORE_SESSION_RESOLVER_ID,
    target: { sessionId },
  };
}

export function egregoreSessionIdFromTargetBinding(
  binding: ChatPaneBinding | null | undefined,
): string | null {
  if (!binding || binding.resolverId !== EGREGORE_SESSION_RESOLVER_ID) {
    return null;
  }
  const target = binding.target;
  if (!target || typeof target.sessionId !== "string") return null;
  if (target.agentId !== undefined) return null;
  const sessionId = target.sessionId.trim();
  return sessionId || null;
}

export function chatPaneBindingSurfaceId(
  baseSurfaceId: string,
  binding: ChatPaneBinding,
): string {
  return `${baseSurfaceId}:chat-${hashString(chatPaneBindingKey(binding))}`;
}

/**
 * Classify whether `surfaceId` was deterministically derived from `binding`
 * via `chatPaneBindingSurfaceId(...)`:
 * - `"canonical"`: suffix matches the normalized binding key hash (on a non-legacy surface id)
 * - `"legacy-alias"`: suffix matches the un-normalized raw binding key hash,
 *   OR uses the retired `extension:lens.nexus:nexus-side-chat:` deterministic prefix
 * - `null`: independently minted surface id (such as an intentional split pane)
 */
export function chatPaneBindingSurfaceIdKind(
  surfaceId: string,
  binding: ChatPaneBinding,
): "canonical" | "legacy-alias" | null {
  if (!isChatPaneBinding(binding)) return null;
  const isLegacySideChatId = surfaceId.startsWith(LEGACY_NEXUS_SIDE_CHAT_ID_PREFIX);
  const canonicalKey = chatPaneBindingKey(binding);
  const canonicalSuffix = `:chat-${hashString(canonicalKey)}`;
  if (
    surfaceId.length > canonicalSuffix.length &&
    surfaceId.endsWith(canonicalSuffix)
  ) {
    return isLegacySideChatId ? "legacy-alias" : "canonical";
  }
  const rawKey = `${binding.resolverId}:${stableStringify(binding.target)}`;
  if (rawKey !== canonicalKey) {
    const legacySuffix = `:chat-${hashString(rawKey)}`;
    if (
      surfaceId.length > legacySuffix.length &&
      surfaceId.endsWith(legacySuffix)
    ) {
      return "legacy-alias";
    }
  }
  return null;
}

function normalizeResolverId(id: string): string {
  const normalizedId = id.trim();
  if (!normalizedId) {
    throw new Error("Chat pane binding resolver id must be non-empty.");
  }
  return normalizedId;
}

function isDurableTarget(value: unknown): value is Readonly<Record<string, unknown>> {
  return isPlainObject(value) && isDurableJsonValue(value, new WeakSet(), true);
}

function isDurableRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return isPlainObject(value) && isDurableJsonValue(value, new WeakSet(), true);
}

function isBindingRefNode(value: unknown): value is BindingRefNode {
  if (!isPlainObject(value)) return false;
  const node = value as Partial<BindingRefNode>;
  return (
    typeof node.kind === "string" &&
    node.kind.trim().length > 0 &&
    typeof node.id === "string" &&
    node.id.trim().length > 0 &&
    (node.role === undefined || typeof node.role === "string") &&
    (node.label === undefined || typeof node.label === "string") &&
    isDurableRecord(value)
  );
}

function isChatBindingRef(value: unknown): value is ChatBindingRef {
  if (!isPlainObject(value)) return false;
  const ref = value as Partial<ChatBindingRef>;
  return (
    isBindingRefNode(ref.subject) &&
    (ref.scope === undefined || isBindingRefNode(ref.scope)) &&
    (ref.title === undefined || typeof ref.title === "string") &&
    isDurableRecord(value)
  );
}

function isDurableJsonValue(
  value: unknown,
  seen: WeakSet<object>,
  isTopLevelTarget = false,
): boolean {
  if (value === null) {
    return true;
  }

  if (typeof value === "string" || typeof value === "boolean") {
    return true;
  }

  if (typeof value === "number") {
    return Number.isFinite(value);
  }

  if (Array.isArray(value)) {
    if (isTopLevelTarget || seen.has(value)) {
      return false;
    }
    if (!hasOnlyDenseArrayProperties(value)) {
      return false;
    }
    seen.add(value);
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value) || !isDurableJsonValue(value[index], seen)) {
        return false;
      }
    }
    return true;
  }

  if (isPlainObject(value)) {
    if (
      seen.has(value) ||
      Object.getOwnPropertySymbols(value).length > 0 ||
      !hasOnlyEnumerableStringProperties(value)
    ) {
      return false;
    }
    seen.add(value);
    return Object.values(value).every((item) => isDurableJsonValue(item, seen));
  }

  return false;
}

function hasOnlyEnumerableStringProperties(value: Record<string, unknown>): boolean {
  return Object.getOwnPropertyNames(value).every((key) =>
    Object.prototype.propertyIsEnumerable.call(value, key),
  );
}

function hasOnlyDenseArrayProperties(value: readonly unknown[]): boolean {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return false;
  }

  return Object.getOwnPropertyNames(value).every((key) => {
    if (key === "length") {
      return true;
    }

    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    const index = Number(key);
    return (
      descriptor !== undefined &&
      descriptor.enumerable &&
      Object.prototype.hasOwnProperty.call(descriptor, "value") &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < value.length &&
      String(index) === key
    );
  });
}

function stableStringify(value: unknown): string {
  if (value === null) {
    return "null";
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }

  return JSON.stringify(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hashString(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
