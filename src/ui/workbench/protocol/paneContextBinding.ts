export type DurableMetadata = Readonly<Record<string, unknown>>;

export type PaneContextRef = Readonly<{
  kind: string;
  id: string;
  role?: string;
  label?: string;
}>;

export type PaneContextOrigin = Readonly<{
  source: PaneContextRef;
  via?: readonly PaneContextRef[];
  reason?: string;
}>;

export type PaneContextBinding = Readonly<{
  subject: PaneContextRef;
  purpose?: string;
  scope?: PaneContextRef;
  origin?: PaneContextOrigin;
  refs?: readonly PaneContextRef[];
  metadata?: DurableMetadata;
}>;

export type PaneContextRequirement = Readonly<{
  subjectKinds?: readonly string[];
  scopeKinds?: readonly string[];
  refKinds?: readonly string[];
  purposes?: readonly string[];
  disabledReason?: string;
}>;

export type PaneContextOpenSpec =
  | Readonly<{ source: "none" }>
  | Readonly<{
      source: "active";
      purpose?: string;
      appendRefs?: readonly PaneContextRef[];
      metadata?: DurableMetadata;
    }>
  | Readonly<{ source: "static"; value: PaneContextBinding }>;

export type PaneContextSnapshot = Readonly<{
  sourcePaneId: string;
  paneContextBinding?: PaneContextBinding;
}>;

export type PaneContextMaterializeInput = Readonly<{
  activeContextSnapshot: PaneContextSnapshot;
  requiresContext?: PaneContextRequirement;
  paneContext?: PaneContextOpenSpec;
}>;

// --- durability (I11 structural denylist) --------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Structural durability: strings, finite numbers, booleans, null, arrays,
 * plain objects only. Rejects functions, symbols, class instances (Date/Map/
 * Set/etc.), undefined, and cycles. This is the I11 validator-enforced denylist;
 * it is intentionally structural and does NOT judge semantics (that is I12). */
function isDurableJson(value: unknown, seen: WeakSet<object> = new WeakSet()): boolean {
  if (value === null) return true;
  const t = typeof value;
  if (t === "string" || t === "boolean") return true;
  if (t === "number") return Number.isFinite(value as number);
  if (t === "function" || t === "symbol" || t === "undefined" || t === "bigint") return false;
  if (Array.isArray(value)) {
    if (seen.has(value)) return false;
    seen.add(value);
    return value.every((v) => isDurableJson(v, seen));
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) return false;
    seen.add(value);
    return Object.values(value).every((v) => isDurableJson(v, seen));
  }
  return false; // Date, Map, Set, class instances, etc.
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isPaneContextRef(value: unknown): value is PaneContextRef {
  if (!isPlainObject(value)) return false;
  const r = value as Partial<PaneContextRef>;
  return (
    isNonEmptyString(r.kind) &&
    isNonEmptyString(r.id) &&
    (r.role === undefined || typeof r.role === "string") &&
    (r.label === undefined || typeof r.label === "string")
  );
}

function isRefArray(value: unknown): value is readonly PaneContextRef[] {
  return Array.isArray(value) && value.every(isPaneContextRef);
}

function isPaneContextOrigin(value: unknown): value is PaneContextOrigin {
  if (!isPlainObject(value)) return false;
  const o = value as Partial<PaneContextOrigin>;
  return (
    isPaneContextRef(o.source) &&
    (o.via === undefined || isRefArray(o.via)) &&
    (o.reason === undefined || typeof o.reason === "string")
  );
}

export function isPaneContextBinding(value: unknown): value is PaneContextBinding {
  if (!isPlainObject(value)) return false;
  const b = value as Partial<PaneContextBinding>;
  return (
    isPaneContextRef(b.subject) &&
    (b.purpose === undefined || typeof b.purpose === "string") &&
    (b.scope === undefined || isPaneContextRef(b.scope)) &&
    (b.origin === undefined || isPaneContextOrigin(b.origin)) &&
    (b.refs === undefined || isRefArray(b.refs)) &&
    (b.metadata === undefined || (isPlainObject(b.metadata) && isDurableJson(b.metadata)))
  );
}

/** Two refs are the same durable ref iff kind and id are equal. role/label are
 * descriptive and excluded (contract §150). Used for compatibility, conflict
 * detection, static-context compatibility, and dedupe-exclusion. */
export function paneContextRefEquals(a: PaneContextRef, b: PaneContextRef): boolean {
  return a.kind === b.kind && a.id === b.id;
}

/** Generic exact-match of a requirement against a snapshot's context. Empty
 * requirement fields impose no constraint. A missing binding fails any present
 * constraint. Core never branches on plugin-specific kind values (I8). */
export function matchesPaneContextRequirement(
  snapshot: PaneContextSnapshot,
  requirement: PaneContextRequirement,
): boolean {
  const binding = snapshot.paneContextBinding;
  const has = (kinds: readonly string[] | undefined, actual: string | undefined): boolean =>
    kinds === undefined || (actual !== undefined && kinds.includes(actual));

  if (!has(requirement.subjectKinds, binding?.subject.kind)) return false;
  if (!has(requirement.scopeKinds, binding?.scope?.kind)) return false;
  if (!has(requirement.purposes, binding?.purpose)) return false;

  if (requirement.refKinds !== undefined) {
    const refKinds = new Set<string>();
    if (binding) {
      refKinds.add(binding.subject.kind);
      if (binding.scope) refKinds.add(binding.scope.kind);
      if (binding.origin) {
        refKinds.add(binding.origin.source.kind);
        binding.origin.via?.forEach((r) => refKinds.add(r.kind));
      }
      binding.refs?.forEach((r) => refKinds.add(r.kind));
    }
    if (!requirement.refKinds.some((k) => refKinds.has(k))) return false;
  }
  return true;
}
