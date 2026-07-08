type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { readonly [key: string]: JsonValue };

/**
 * C18 durable, opaque reference to a terminal endpoint. `providerId` is a namespaced string
 * owned by a terminal provider (e.g. `lens.plugins.<plugin>.terminal`); core validates its
 * namespace shape but never enumerates specific plugin ids. `endpointId` is opaque provider
 * data. Identity is `providerId + endpointId` only.
 */
export type TerminalEndpointRef = Readonly<{
  providerId: string;
  endpointId: string;
  title?: string;
  /** Input authority only. Does not imply authority to resize the backing PTY. */
  writable?: boolean;
  /** Explicit authority to mutate the backing PTY winsize. Viewports default to local-only resize. */
  resizePty?: boolean;
  metadata?: JsonValue;
}>;

export type TerminalPaneBinding = Readonly<{
  endpoint: TerminalEndpointRef;
}>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function isDurableJsonValue(value: unknown, seen = new Set<object>()): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);

  if (Array.isArray(value)) {
    const keys = Reflect.ownKeys(value);
    for (const key of keys) {
      if (typeof key === "symbol") return false;
      if (key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !("value" in descriptor)) return false;
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= value.length) return false;
      if (String(index) !== key) return false;
    }
    return value.every((item) => isDurableJsonValue(item, seen));
  }

  if (!isPlainObject(value)) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) return false;
    if (!isDurableJsonValue(descriptor.value, seen)) return false;
  }
  return true;
}

function isNamespace(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9-]*)+$/.test(value)
  );
}

export function isTerminalEndpointRef(value: unknown): value is TerminalEndpointRef {
  if (!isDurableJsonValue(value) || !isPlainObject(value)) return false;
  if (!isNamespace(value.providerId)) return false;
  if (typeof value.endpointId !== "string" || value.endpointId.trim() === "") {
    return false;
  }
  if (value.title !== undefined && typeof value.title !== "string") return false;
  if (value.writable !== undefined && typeof value.writable !== "boolean") return false;
  if (value.resizePty !== undefined && typeof value.resizePty !== "boolean") return false;
  return true;
}

export function isTerminalPaneBinding(value: unknown): value is TerminalPaneBinding {
  if (!isDurableJsonValue(value) || !isPlainObject(value)) return false;
  return isTerminalEndpointRef(value.endpoint);
}

export function terminalEndpointRefEquals(
  a: TerminalEndpointRef,
  b: TerminalEndpointRef,
): boolean {
  return a.providerId === b.providerId && a.endpointId === b.endpointId;
}
