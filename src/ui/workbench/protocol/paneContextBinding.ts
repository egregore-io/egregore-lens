import type { ChatBindingRef, ChatPaneBinding } from "./chatPaneBinding";
import type { SurfaceAssociation } from "./panes";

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

function hasOnlyEnumerableStringProperties(value: Record<string, unknown>): boolean {
  return Object.getOwnPropertyNames(value).every((key) =>
    Object.prototype.propertyIsEnumerable.call(value, key),
  );
}

function hasOnlyDenseArrayProperties(value: readonly unknown[]): boolean {
  // Reject symbol keys, and require every own index to be an enumerable DATA
  // property at a valid dense position — so non-enumerable indices, accessor
  // (getter) indices (a live-object smuggle path), sparse holes, and extra
  // named props are all rejected. Matches the chatPaneBinding array rule.
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  return Object.getOwnPropertyNames(value).every((key) => {
    if (key === "length") return true;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    const index = Number(key);
    return (
      descriptor !== undefined &&
      descriptor.enumerable === true &&
      Object.prototype.hasOwnProperty.call(descriptor, "value") &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < value.length &&
      String(index) === key
    );
  });
}

/** Strict structural durability (I11 denylist), matching the chatPaneBinding
 * durable-JSON rules: strings, finite numbers, booleans, null, DENSE arrays
 * with no extra props, and plain objects with only enumerable string keys.
 * Rejects functions, symbols, bigints, undefined, non-finite numbers, class
 * instances (Date/Map/Set/…), symbol-keyed or non-enumerable props, sparse or
 * extra-prop arrays, and cycles. Structural only — semantics are I12. */
function isDurableJsonValue(value: unknown, seen: WeakSet<object> = new WeakSet()): boolean {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);

  if (Array.isArray(value)) {
    if (seen.has(value) || !hasOnlyDenseArrayProperties(value)) return false;
    seen.add(value);
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value) || !isDurableJsonValue(value[index], seen)) return false;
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

  return false; // function, symbol, bigint, undefined, Date, Map, Set, class instance, …
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isPaneContextRef(value: unknown): value is PaneContextRef {
  if (!isPlainObject(value)) return false;
  // Whole-object durability rejects non-durable extra fields on the ref (I11).
  if (!isDurableJsonValue(value)) return false;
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
  // Whole-object durability first (§2.2/I11): rejects any non-durable value
  // ANYWHERE — extra keys on the binding, nested inside refs/origin, sparse or
  // extra-prop arrays, symbol-keyed or non-enumerable data — before the shape
  // checks. This is the carrier-door guard T6 relies on.
  if (!isDurableJsonValue(value)) return false;
  const b = value as Partial<PaneContextBinding>;
  return (
    isPaneContextRef(b.subject) &&
    (b.purpose === undefined || typeof b.purpose === "string") &&
    (b.scope === undefined || isPaneContextRef(b.scope)) &&
    (b.origin === undefined || isPaneContextOrigin(b.origin)) &&
    (b.refs === undefined || isRefArray(b.refs)) &&
    (b.metadata === undefined || isPlainObject(b.metadata))
  );
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((v) => typeof v === "string"));
}

/** Validates a `PaneContextRequirement` shape (B3): each match field is a
 * string array (or absent), `disabledReason` a string (or absent). */
export function isPaneContextRequirement(value: unknown): value is PaneContextRequirement {
  if (!isPlainObject(value)) return false;
  const r = value as Partial<PaneContextRequirement>;
  return (
    isOptionalStringArray(r.subjectKinds) &&
    isOptionalStringArray(r.scopeKinds) &&
    isOptionalStringArray(r.refKinds) &&
    isOptionalStringArray(r.purposes) &&
    (r.disabledReason === undefined || typeof r.disabledReason === "string")
  );
}

/** Validates a `PaneContextOpenSpec` (B3): `source` is none/active/static;
 * a `static` value must be a durable `PaneContextBinding`; an `active` spec's
 * `appendRefs`/`metadata` must be durable. Runs at registration so a malformed
 * or non-durable plugin-declared spec fails loud before open. */
export function isPaneContextOpenSpec(value: unknown): value is PaneContextOpenSpec {
  if (!isPlainObject(value)) return false;
  const s = value as { source?: unknown };
  if (s.source === "none") return true;
  if (s.source === "active") {
    const a = value as { purpose?: unknown; appendRefs?: unknown; metadata?: unknown };
    return (
      (a.purpose === undefined || typeof a.purpose === "string") &&
      (a.appendRefs === undefined ||
        (Array.isArray(a.appendRefs) && a.appendRefs.every(isPaneContextRef))) &&
      (a.metadata === undefined || (isPlainObject(a.metadata) && isDurableJsonValue(a.metadata)))
    );
  }
  if (s.source === "static") {
    return isPaneContextBinding((value as { value?: unknown }).value);
  }
  return false;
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

function dedupeRefs(refs: readonly PaneContextRef[]): PaneContextRef[] {
  const out: PaneContextRef[] = [];
  for (const ref of refs) {
    if (!out.some((existing) => paneContextRefEquals(existing, ref))) out.push(ref);
  }
  return out;
}

function refAppearsIn(binding: PaneContextBinding, target: PaneContextRef): boolean {
  const candidates: PaneContextRef[] = [];
  if (binding.scope) candidates.push(binding.scope);
  if (binding.origin) {
    candidates.push(binding.origin.source);
    binding.origin.via?.forEach((r) => candidates.push(r));
  }
  binding.refs?.forEach((r) => candidates.push(r));
  return candidates.some((c) => paneContextRefEquals(c, target));
}

/** Apply the §2.5 deterministic materialization law. Returns the pane context
 * to attach to the resulting SurfaceOpenInput, or undefined for none. Throws
 * (fail loud) on any illegal combination — callers must never open on a throw. */
export function materializePaneContext(
  input: PaneContextMaterializeInput,
): PaneContextBinding | undefined {
  const { activeContextSnapshot, requiresContext, paneContext } = input;
  const active = activeContextSnapshot.paneContextBinding;

  // Rule 2: requiresContext present must match, else forced select fails loud.
  if (requiresContext && !matchesPaneContextRequirement(activeContextSnapshot, requiresContext)) {
    throw new Error("pane context requirement not satisfied by active snapshot");
  }

  // Rule 5: {source:none}.
  if (paneContext?.source === "none") {
    if (requiresContext) {
      throw new Error("{source:none} is illegal with requiresContext (§2.5 rule 5)");
    }
    return undefined;
  }

  // Rule 4 / implicit rule 3.
  if (paneContext === undefined) {
    if (requiresContext) {
      if (!active) throw new Error("requiresContext matched but active context missing");
      return active; // implicit {source:active}
    }
    return undefined;
  }

  // Rule 6: {source:active}.
  if (paneContext.source === "active") {
    if (!active) throw new Error("{source:active} requires an active pane context");
    const refs = dedupeRefs([...(active.refs ?? []), ...(paneContext.appendRefs ?? [])]);
    return {
      ...active,
      ...(paneContext.purpose !== undefined ? { purpose: paneContext.purpose } : {}),
      ...(refs.length > 0 ? { refs } : {}),
      ...(paneContext.metadata !== undefined
        ? { metadata: { ...(active.metadata ?? {}), ...paneContext.metadata } }
        : {}),
    };
  }

  // Rule 7: {source:static}.
  const value = paneContext.value;
  if (requiresContext) {
    const satisfies = matchesPaneContextRequirement(
      { sourcePaneId: activeContextSnapshot.sourcePaneId, paneContextBinding: value },
      requiresContext,
    );
    const carriesActiveSubject = active !== undefined && refAppearsIn(value, active.subject);
    if (!satisfies && !carriesActiveSubject) {
      throw new Error("static pane context incompatible with active context (§2.5 rule 7)");
    }
  }
  return value;
}

/** Project a core SurfaceAssociation onto a durable ref for §2.3 compatibility.
 * One arm per CORE variant (Integrator-ratified namespace). These are core Lens
 * concepts, not plugin-namespaced kinds, so this does not violate I10/rule-8.
 * Used ONLY for compatibility/conflict detection — never routing, dedupe,
 * capability, or settings route. */
function associationToContextRef(a: SurfaceAssociation): PaneContextRef {
  switch (a.type) {
    case "project":
      return { kind: "lens.project", id: a.projectId };
    case "session":
      return { kind: "lens.session", id: a.sessionId };
    case "artifact":
      return { kind: "lens.artifact", id: a.artifactId };
    case "workspace-resource":
      return { kind: "lens.workspace-resource", id: a.resourceId };
    case "scaffold":
      return { kind: "lens.scaffold", id: a.scaffoldKey };
  }
}

/** Every durable ref carried anywhere in a binding (subject/scope/origin/refs),
 * filtered to one kind — the comparison surface for kind-overlap conflict. */
function bindingRefsOfKind(ctx: PaneContextBinding, kind: string): PaneContextRef[] {
  const all: PaneContextRef[] = [ctx.subject];
  if (ctx.scope) all.push(ctx.scope);
  if (ctx.origin) {
    all.push(ctx.origin.source);
    ctx.origin.via?.forEach((r) => all.push(r));
  }
  ctx.refs?.forEach((r) => all.push(r));
  return all.filter((r) => r.kind === kind);
}

/** §2.3 / I7: when paneContextBinding overlaps chatBinding.bindingRef OR a
 * SurfaceAssociation on the same durable KIND, their id must agree. A same-kind
 * ref naming a different id is a contract violation and must fail loud before
 * render. Non-overlapping kinds are a no-op. Labels/roles are never identity. */
export function assertPaneContextCompatible(args: {
  chatBinding?: ChatPaneBinding;
  associations?: readonly SurfaceAssociation[];
  paneContextBinding?: PaneContextBinding;
}): void {
  const ctx = args.paneContextBinding;
  if (!ctx) return;

  const ref: ChatBindingRef | undefined = args.chatBinding?.bindingRef;
  if (ref?.subject && !paneContextRefEquals(ref.subject, ctx.subject)) {
    throw new Error(
      `pane context subject (${ctx.subject.kind}:${ctx.subject.id}) conflicts with ` +
        `chatBinding subject (${ref.subject.kind}:${ref.subject.id})`,
    );
  }
  if (ref?.scope && ctx.scope && !paneContextRefEquals(ref.scope, ctx.scope)) {
    throw new Error(
      `pane context scope (${ctx.scope.kind}:${ctx.scope.id}) conflicts with ` +
        `chatBinding scope (${ref.scope.kind}:${ref.scope.id})`,
    );
  }

  // Kind-overlap rule (Integrator-ratified): compare each projected association ref
  // ONLY to context refs of the same kind; same kind + different id → fail loud.
  for (const assoc of args.associations ?? []) {
    const projected = associationToContextRef(assoc);
    for (const same of bindingRefsOfKind(ctx, projected.kind)) {
      if (!paneContextRefEquals(projected, same)) {
        throw new Error(
          `pane context ref (${same.kind}:${same.id}) conflicts with ` +
            `surface association (${projected.kind}:${projected.id})`,
        );
      }
    }
  }
}
