import { cloneAndValidateSurfaceState, type JsonObject } from "./surfaceInstanceState";

/** One-off native window transfer, never part of layout or surface params. */
export type NativeSurfaceStateTransfer = {
  surfaceId: string;
  snapshot: JsonObject;
};

export function validateNativeSurfaceState(value: unknown): NativeSurfaceStateTransfer {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid native surface state transfer.");
  }
  const transfer = value as Record<string, unknown>;
  if (typeof transfer.surfaceId !== "string" || !transfer.surfaceId.trim() || transfer.surfaceId.length > 512) {
    throw new Error("Invalid native surface identity.");
  }
  return {
    surfaceId: transfer.surfaceId,
    snapshot: cloneAndValidateSurfaceState(transfer.snapshot),
  };
}

export function nativeSurfaceStateFragment(value?: NativeSurfaceStateTransfer): string {
  if (value === undefined) return "";
  return new URLSearchParams({ surfaceState: JSON.stringify(validateNativeSurfaceState(value)) }).toString();
}

export function parseNativeSurfaceStateFragment(hash: string): NativeSurfaceStateTransfer | undefined {
  const raw = new URLSearchParams(hash.replace(/^#/, "")).get("surfaceState");
  if (raw === null) return undefined;
  return validateNativeSurfaceState(JSON.parse(raw));
}
