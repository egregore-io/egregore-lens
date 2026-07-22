import type { RegionId, SurfaceInstance } from "@/ui/workbench/protocol/tiling";

export type JsonPrimitive = null | boolean | number | string;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export const MAX_SURFACE_INSTANCE_STATE_BYTES = 65_536;

export type SurfaceStateCreateInput = {
  surface: SurfaceInstance;
  regionId: RegionId;
};

export type SurfaceInstanceStateDefinition = {
  create(input: SurfaceStateCreateInput): JsonObject;
  dispose?(snapshot: Readonly<JsonObject>): void;
};

export type SurfaceInstanceStateContract = {
  snapshot: Readonly<JsonObject>;
  patch(patch: JsonObject): void;
  reset(): void;
};

const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);

export function cloneAndValidateSurfaceState(value: unknown): JsonObject {
  assertPlainJsonObject(value, "$");
  assertJsonValue(value, "$");
  const encoded = JSON.stringify(value);
  if (
    new TextEncoder().encode(encoded).byteLength >
    MAX_SURFACE_INSTANCE_STATE_BYTES
  ) {
    throw new Error("Surface instance state exceeds 65536 bytes.");
  }
  return deepFreeze(JSON.parse(encoded) as JsonObject);
}

function assertJsonValue(value: unknown, path: string): void {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return;
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      throw new Error(
        `Surface instance state must use plain JSON arrays at ${path}.`,
      );
    }
    value.forEach((item, index) => assertJsonValue(item, `${path}[${index}]`));
    return;
  }
  assertPlainJsonObject(value, path);
  for (const [key, child] of Object.entries(value)) {
    if (forbiddenKeys.has(key)) {
      throw new Error(`Forbidden surface instance state key: ${key}`);
    }
    assertJsonValue(child, `${path}.${key}`);
  }
}

function assertPlainJsonObject(
  value: unknown,
  path: string,
): asserts value is JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `Surface instance state must be a JSON object at ${path}.`,
    );
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(
      `Surface instance state must use plain JSON objects at ${path}.`,
    );
  }
  if (Reflect.ownKeys(value).some((key) => typeof key !== "string")) {
    throw new Error(
      `Surface instance state cannot contain symbol keys at ${path}.`,
    );
  }
}

function deepFreeze<T extends JsonValue>(value: T): T {
  if (value && typeof value === "object") {
    Object.values(value).forEach((child) => deepFreeze(child));
    Object.freeze(value);
  }
  return value;
}
