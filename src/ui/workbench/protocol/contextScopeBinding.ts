import type { ChatPaneBinding } from "./chatPaneBinding";
import type { PaneContextBinding } from "./paneContextBinding";
import type { SurfaceAssociation } from "./panes";

export type DurableMetadata = Readonly<Record<string, unknown>>;

export type ContextRef = Readonly<{
  kind: string;
  id: string;
  label?: string;
  role?: string;
  metadata?: DurableMetadata;
}>;

export type ContextScopeBinding =
  | Readonly<{
      mode: "fixed";
      target: ContextRef;
    }>
  | Readonly<{
      mode: "scope";
      scope: ContextRef;
      accepts?: readonly string[];
    }>;

export type ContextScopeSnapshot = Readonly<{
  sourceSurfaceId?: string;
  activeMainSurface?: Readonly<{
    surfaceId: string;
    contextScopeBinding?: ContextScopeBinding;
    sessionRef?: ContextRef;
  }>;
}>;

export type ContextScopeOpenSpec =
  | Readonly<{ source: "none" }>
  | Readonly<{ source: "active" }>
  | Readonly<{ source: "static"; value: ContextScopeBinding }>;

export function isContextScopeOpenSpec(
  value: unknown,
): value is ContextScopeOpenSpec {
  if (!isDurableJsonValue(value) || !isPlainRecord(value)) return false;
  if (value.source === "none" || value.source === "active") {
    return keysAre(value, ["source"]);
  }
  if (value.source === "static") {
    return keysAre(value, ["source", "value"]) &&
      isContextScopeBinding(value.value);
  }
  return false;
}

export function contextRefEquals(a: ContextRef, b: ContextRef): boolean {
  return a.kind === b.kind && a.id === b.id;
}

export function isContextRef(value: unknown): value is ContextRef {
  if (!isDurableJsonValue(value) || !isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !["kind", "id", "label", "role", "metadata"].includes(key))) {
    return false;
  }
  return (
    isNonEmptyString(value.kind) &&
    isNonEmptyString(value.id) &&
    optionalString(value.label) &&
    optionalString(value.role) &&
    (value.metadata === undefined || isPlainRecord(value.metadata))
  );
}

export function isContextScopeBinding(
  value: unknown,
): value is ContextScopeBinding {
  if (!isDurableJsonValue(value) || !isPlainRecord(value)) return false;
  if (value.mode === "fixed") {
    return (
      keysAre(value, ["mode", "target"]) &&
      isContextRef(value.target)
    );
  }
  if (value.mode === "scope") {
    return (
      keysAre(value, ["mode", "scope", "accepts"]) &&
      isContextRef(value.scope) &&
      (value.accepts === undefined ||
        (Array.isArray(value.accepts) &&
          value.accepts.every(isNonEmptyString)))
    );
  }
  return false;
}

export function resolveContextScopeBinding(
  binding: ContextScopeBinding | undefined,
  snapshot: ContextScopeSnapshot,
): ContextRef | null {
  if (!binding) return null;
  if (binding.mode === "fixed") return binding.target;

  const main = snapshot.activeMainSurface;
  if (!main?.contextScopeBinding || !main.sessionRef) return null;
  if (main.contextScopeBinding.mode !== "scope") return null;
  if (!contextRefEquals(main.contextScopeBinding.scope, binding.scope)) return null;
  if (binding.accepts && !binding.accepts.includes(main.sessionRef.kind)) {
    return null;
  }
  return main.sessionRef;
}

export function assertContextScopeCompatible(args: {
  chatBinding?: ChatPaneBinding;
  paneContextBinding?: PaneContextBinding;
  associations?: readonly SurfaceAssociation[];
  contextScopeBinding?: ContextScopeBinding;
}): void {
  const binding = args.contextScopeBinding;
  if (!binding) return;

  const context = contextScopePrimaryRef(binding);
  const chatSubject = args.chatBinding?.bindingRef?.subject;
  if (
    chatSubject &&
    chatSubject.kind === context.ref.kind &&
    chatSubject.id !== context.ref.id
  ) {
    throw new Error(
      `contextScopeBinding ${context.role} (${context.ref.kind}:${context.ref.id}) conflicts with ` +
        `chatBinding subject (${chatSubject.kind}:${chatSubject.id})`,
    );
  }

  const chatScope = args.chatBinding?.bindingRef?.scope;
  if (
    context.role === "scope" &&
    chatScope &&
    chatScope.kind === context.ref.kind &&
    chatScope.id !== context.ref.id
  ) {
    throw new Error(
      `contextScopeBinding scope (${context.ref.kind}:${context.ref.id}) conflicts with ` +
        `chatBinding scope (${chatScope.kind}:${chatScope.id})`,
    );
  }

  for (const paneRef of paneContextRefsOfKind(
    args.paneContextBinding,
    context.ref.kind,
  )) {
    if (paneRef.id !== context.ref.id) {
      throw new Error(
        `contextScopeBinding ${context.role} (${context.ref.kind}:${context.ref.id}) conflicts with ` +
          `paneContextBinding ref (${paneRef.kind}:${paneRef.id})`,
      );
    }
  }

  for (const association of args.associations ?? []) {
    const projected = associationToContextScopeRef(association);
    if (projected.kind !== context.ref.kind) continue;
    if (projected.id !== context.ref.id) {
      throw new Error(
        `contextScopeBinding ${context.role} (${context.ref.kind}:${context.ref.id}) conflicts with ` +
          `surface association (${projected.kind}:${projected.id})`,
      );
    }
  }
}

function contextScopePrimaryRef(binding: ContextScopeBinding): {
  role: "subject" | "scope";
  ref: ContextRef;
} {
  return binding.mode === "fixed"
    ? { role: "subject", ref: binding.target }
    : { role: "scope", ref: binding.scope };
}

function paneContextRefsOfKind(
  binding: PaneContextBinding | undefined,
  kind: string,
): ContextRef[] {
  if (!binding) return [];
  const refs: ContextRef[] = [binding.subject];
  if (binding.scope) refs.push(binding.scope);
  if (binding.origin) {
    refs.push(binding.origin.source);
    binding.origin.via?.forEach((ref) => refs.push(ref));
  }
  binding.refs?.forEach((ref) => refs.push(ref));
  return refs.filter((ref) => ref.kind === kind);
}

function associationToContextScopeRef(association: SurfaceAssociation): ContextRef {
  switch (association.type) {
    case "project":
      return { kind: "lens.project", id: association.projectId };
    case "session":
      return { kind: "egregore.session", id: association.sessionId };
    case "artifact":
      return { kind: "lens.artifact", id: association.artifactId };
    case "workspace-resource":
      return { kind: "lens.workspace-resource", id: association.resourceId };
    case "scaffold":
      return { kind: "lens.scaffold", id: association.scaffoldKey };
  }
}

function keysAre(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}

function isDurableJsonValue(value: unknown, seen = new Set<object>()): boolean {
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
  if (Object.getPrototypeOf(value) !== Object.prototype && !Array.isArray(value)) {
    return false;
  }

  seen.add(value);
  if (Array.isArray(value)) {
    if (!hasOnlyDenseArrayProperties(value)) return false;
    return value.every((entry) => isDurableJsonValue(entry, seen));
  }

  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) return false;
    if (!isDurableJsonValue(descriptor.value, seen)) return false;
  }
  return true;
}

function hasOnlyDenseArrayProperties(value: readonly unknown[]): boolean {
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (key === "length") continue;
    if (!descriptor.enumerable || !("value" in descriptor)) return false;
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= value.length) return false;
    if (String(index) !== key) return false;
  }
  return true;
}
