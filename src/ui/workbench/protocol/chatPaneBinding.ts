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
}>;

const resolvers = new Map<string, ChatPaneBindingResolver>();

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
  resolvers.set(id, registeredResolver);

  return () => {
    if (resolvers.get(id) === registeredResolver) {
      resolvers.delete(id);
    }
  };
}

export function resolveChatPaneBinding(
  binding: ChatPaneBinding | null | undefined,
): ResolvedChatPaneBinding | null {
  if (!isChatPaneBinding(binding)) {
    return null;
  }

  return resolvers.get(binding.resolverId)?.resolve(binding) ?? null;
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

export function chatPaneBindingKey(binding: ChatPaneBinding): string {
  if (!isChatPaneBinding(binding)) {
    throw new Error("Invalid chat pane binding cannot produce a stable key.");
  }

  return `${binding.resolverId}:${stableStringify(binding.target)}`;
}

export function chatPaneBindingSurfaceId(
  baseSurfaceId: string,
  binding: ChatPaneBinding,
): string {
  return `${baseSurfaceId}:chat-${hashString(chatPaneBindingKey(binding))}`;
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
