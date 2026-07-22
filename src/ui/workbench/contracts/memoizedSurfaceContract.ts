import {
  buildSurfaceContractFromInstance,
  type BuildSurfaceContractFromInstanceInput,
} from "./buildSurfaceContract";
import type { SurfaceContract } from "./types";
import type { SurfaceInstance } from "../protocol/tiling";

let nextTag = 1;
const tags = new WeakMap<object, number>();
function objectTag(obj: object | null | undefined): string {
  if (!obj) return "0";
  let tag = tags.get(obj);
  if (tag === undefined) {
    tag = nextTag++;
    tags.set(obj, tag);
  }
  return String(tag);
}

function contractSignature(input: BuildSurfaceContractFromInstanceInput): string {
  return [
    input.active ? "1" : "0",
    input.frame ?? "tile",
    input.regionId ?? input.surface.regionAffinity,
    input.safeAreaClassName ?? "",
    input.splitDirection ?? "row",
    objectTag(input.header),
    objectTag(input.layoutActions),
    objectTag(input.bus),
    objectTag(input.storage),
    objectTag(input.capabilities),
    objectTag(input.associations),
    objectTag(input.instanceState),
  ].join("|");
}

// Per-surface cache of contracts keyed by input signature. ONE surface record is
// legitimately built with DIFFERENT inputs by different call sites — e.g. AppHeader
// builds a header-only contract while TiledWorkbench builds one carrying
// bus/capabilities/layout actions. A single-entry cache would let those two
// signatures evict each other on every render (the active surface would churn
// forever); a per-signature map keeps each call site's contract referentially
// stable. Bounded so pathological signature churn cannot grow without limit.
const MAX_SIGNATURES_PER_SURFACE = 8;
const cache = new WeakMap<SurfaceInstance, Map<string, SurfaceContract>>();

export function surfaceContractFor(
  input: BuildSurfaceContractFromInstanceInput,
): SurfaceContract {
  const signature = contractSignature(input);
  let bySignature = cache.get(input.surface);
  if (!bySignature) {
    bySignature = new Map();
    cache.set(input.surface, bySignature);
  }
  const hit = bySignature.get(signature);
  if (hit) return hit;
  const contract = buildSurfaceContractFromInstance(input);
  if (bySignature.size >= MAX_SIGNATURES_PER_SURFACE) {
    // Evict the oldest signature (insertion order) to bound memory.
    const oldest = bySignature.keys().next().value;
    if (oldest !== undefined) bySignature.delete(oldest);
  }
  bySignature.set(signature, contract);
  return contract;
}
