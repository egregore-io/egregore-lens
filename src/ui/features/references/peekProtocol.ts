// Shared Peek Protocol — host registry, validation, bounds, and theme resolution (T-1739).
// Implements Timber's signed-off v2 contract (docs/contracts/shared-peek-protocol.md):
// - One owner per (plugin, kind) across both built-in and manifest plugins
// - Identical ownership, duplicate, version, mode, and binding checks
// - Dispatch-once semantics (no secondary fallback when a confirmed provider returns null/denied/error)
// - Bounded, validated snapshots (max 8 sections, 20 rows/section, 4 unique plugin action IDs)
// - Scoped plugin & project themes via T-1740 ThemeScope / ProjectThemeScope (no global CSS)
import type { ComponentType } from "react";
import type { ThemeAttributes } from "@/ui/design/ThemeScope";
import type { ThemeTab } from "@/ui/extensions/projects-dashboard/projectAppearance";
import type { ReferenceScope } from "./references";

export const PEEK_PROTOCOL_VERSION = 1 as const;
export const MAX_PEEK_SECTIONS = 8;
export const MAX_PEEK_ROWS = 20;
export const MAX_PEEK_ACTIONS = 4;

const PEEK_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const TOKEN_KEY_RE = /^[a-z][a-z0-9._-]{0,63}$/i;
const RESERVED_BUILTIN_PREFIXES = ["lens.", "host.", "builtin."] as const;

export type PeekMode = "description" | "custom";

export type PeekDeclaration = Readonly<{
  id: string;
  version: 1;
  mode: PeekMode;
  referenceKind?: string;
}>;

export type PeekProtocolTarget = Readonly<{
  plugin: string;
  kind: string;
  id: string;
  nodeId?: string;
}>;

export type PeekPriorityKey = "urgent" | "high" | "medium" | "low" | "none";

export type PeekStatusKey =
  | "todo"
  | "in_progress"
  | "in_review"
  | "done"
  | "blocked"
  | "cancelled"
  | "open"
  | "decided"
  | "online"
  | "working"
  | "offline"
  | "error";

export type PeekIconKey =
  | "ticket"
  | "decision"
  | "document"
  | "agent"
  | "channel"
  | "file"
  | "job"
  | "discussion"
  | "music"
  | "play"
  | "pause"
  | "copy"
  | "open"
  | "check"
  | "pin"
  | "sparkle"
  | "message"
  | "info";

export const KNOWN_PEEK_PRIORITIES: ReadonlySet<string> = new Set<PeekPriorityKey>([
  "urgent",
  "high",
  "medium",
  "low",
  "none",
]);

export const KNOWN_PEEK_STATUSES: ReadonlySet<string> = new Set<PeekStatusKey>([
  "todo",
  "in_progress",
  "in_review",
  "done",
  "blocked",
  "cancelled",
  "open",
  "decided",
  "online",
  "working",
  "offline",
  "error",
]);

export const KNOWN_PEEK_ICONS: ReadonlySet<string> = new Set<PeekIconKey>([
  "ticket",
  "decision",
  "document",
  "agent",
  "channel",
  "file",
  "job",
  "discussion",
  "music",
  "play",
  "pause",
  "copy",
  "open",
  "check",
  "pin",
  "sparkle",
  "message",
  "info",
]);

export type PeekFieldValue =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "ref" | "person"; target: PeekProtocolTarget }>
  | Readonly<{ kind: "priority"; key: string }>;

export type PeekField = Readonly<{
  label: string;
  value: PeekFieldValue;
}>;

export type PeekProtocolAction = Readonly<{
  id: string;
  label: string;
  icon?: string;
  disabledReason?: string;
}>;

export type PeekListRow = Readonly<{
  label: string;
  actionId?: string;
}>;

export type PeekStreamRow = Readonly<{
  id: string;
  text: string;
  at?: string;
}>;

export type PeekSection =
  | Readonly<{ type: "text"; text: string }>
  | Readonly<{ type: "markdown"; source: string }>
  | Readonly<{ type: "fields"; rows: readonly PeekField[] }>
  | Readonly<{ type: "list"; rows: readonly PeekListRow[] }>
  | Readonly<{ type: "timeline" | "stream"; rows: readonly PeekStreamRow[] }>;

export type PeekThemeSpec = Readonly<{
  variant: string;
  art?: string;
  /** Optional confirmed owning project ID for built-in project theme scoping (T-1740). */
  projectId?: string | null;
  /** Optional explicit project tab override (Board / Nerve / Jobs / Threads). */
  tab?: ThemeTab;
}>;

export type PeekView = Readonly<{
  header: Readonly<{
    title: string;
    subtitle?: string;
    mark?: string;
    status?: string;
    copyValue?: string;
  }>;
  theme?: PeekThemeSpec;
  sections: readonly PeekSection[];
  actions: readonly PeekProtocolAction[];
}>;

export type PeekVisit = Readonly<{
  read(): PeekView;
  subscribe(invalidate: () => void): () => void;
  run(actionId: string, signal: AbortSignal): Promise<void>;
  dispose(): void;
}>;

export type PeekBodyProps = Readonly<{
  view: PeekView;
  signal: AbortSignal;
  expanded: boolean;
  invoke: (id: string) => Promise<void>;
}>;

export type PeekProvider = Readonly<{
  resolve(
    target: PeekProtocolTarget,
    scope: ReferenceScope,
    signal: AbortSignal,
  ): Promise<PeekVisit | null>;
  Body?: ComponentType<PeekBodyProps>;
}>;

export type PeekOwner = Readonly<{
  /** Optional scoped confirmation gate for non-reference components bound via ctx.peeks.bind. */
  confirm?(target: PeekProtocolTarget, scope: ReferenceScope): boolean;
  peekProvider: PeekProvider;
  /** Optional registered theme variant resolver returning semantic `data-*` attributes only. */
  resolveTheme?(target: PeekProtocolTarget, view: PeekView): ThemeAttributes | null;
}>;

export type RegisteredPeekEntry = Readonly<{
  key: string;
  pluginId: string;
  declaration: PeekDeclaration;
  owner: PeekOwner;
  source: "builtin" | "manifest";
}>;

export type ValidatedPeekView = Readonly<{
  header: Readonly<{
    title: string;
    subtitle?: string;
    mark?: PeekIconKey;
    statusKey?: PeekStatusKey;
    statusFallbackText?: string;
    copyValue?: string;
  }>;
  theme?: PeekThemeSpec;
  sections: readonly PeekSection[];
  actions: readonly PeekProtocolAction[];
  allowedActionIds: ReadonlySet<string>;
}>;

export class PeekRegistrationError extends Error {
  readonly code:
    | "reserved_namespace"
    | "invalid_id"
    | "invalid_version"
    | "invalid_mode"
    | "duplicate_owner"
    | "missing_provider"
    | "mode_body_mismatch"
    | "custom_requires_ui";

  constructor(code: PeekRegistrationError["code"], message: string) {
    super(message);
    this.name = "PeekRegistrationError";
    this.code = code;
  }
}

const registry = new Map<string, RegisteredPeekEntry>();
const byReferenceKind = new Map<string, string>(); // `${pluginId}:${referenceKind}` -> registry key
const customAssets = new Map<string, ReadonlySet<string>>(); // pluginId -> allowed registered art keys
const themeResolvers = new Map<string, (target: PeekProtocolTarget, view: PeekView) => ThemeAttributes | null>();
const listeners = new Set<() => void>();
const invalidateListeners = new Set<(pluginId: string | null) => void>();
let revision = 0;

function notify(): void {
  revision += 1;
  for (const listener of [...listeners]) listener();
}

function notifyInvalidate(pluginId: string | null): void {
  for (const listener of [...invalidateListeners]) listener(pluginId);
}

/** Subscribe to plugin revocation / test reset invalidation events (null = clear all). */
export function onPeekProtocolInvalidate(listener: (pluginId: string | null) => void): () => void {
  invalidateListeners.add(listener);
  return () => {
    invalidateListeners.delete(listener);
  };
}

export function peekOwnerKey(pluginId: string, kind: string): string {
  return `${pluginId}:${kind}`;
}

export function peekRegistryRevision(): number {
  return revision;
}

export function subscribePeekRegistry(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isReservedPeekNamespace(pluginId: string): boolean {
  const clean = pluginId.trim().toLowerCase();
  return RESERVED_BUILTIN_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

function validateDeclarationAndOwner(
  pluginId: string,
  decl: PeekDeclaration,
  owner: PeekOwner,
  options: {
    source: "builtin" | "manifest";
    allowCustomUi: boolean;
    allowReservedNamespace?: boolean;
  },
): void {
  const cleanPlugin = pluginId.trim();
  if (!cleanPlugin) {
    throw new PeekRegistrationError("invalid_id", "Peek registration requires a non-empty plugin id.");
  }
  if (
    options.source === "manifest" &&
    !options.allowReservedNamespace &&
    isReservedPeekNamespace(cleanPlugin)
  ) {
    throw new PeekRegistrationError(
      "reserved_namespace",
      `Plugin "${cleanPlugin}" cannot claim reserved host peek namespace.`,
    );
  }
  if (typeof decl.id !== "string" || !PEEK_ID_RE.test(decl.id)) {
    throw new PeekRegistrationError(
      "invalid_id",
      `Peek "${String(decl.id)}" for "${cleanPlugin}" has an invalid id (expected ^[a-z][a-z0-9-]{0,31}$).`,
    );
  }
  if (decl.version !== PEEK_PROTOCOL_VERSION) {
    throw new PeekRegistrationError(
      "invalid_version",
      `Peek "${cleanPlugin}:${decl.id}" has unsupported version ${String(decl.version)}; expected ${PEEK_PROTOCOL_VERSION}.`,
    );
  }
  if (decl.mode !== "description" && decl.mode !== "custom") {
    throw new PeekRegistrationError(
      "invalid_mode",
      `Peek "${cleanPlugin}:${decl.id}" has invalid mode "${String(decl.mode)}"; expected "description" or "custom".`,
    );
  }
  if (!owner || !owner.peekProvider || typeof owner.peekProvider.resolve !== "function") {
    throw new PeekRegistrationError(
      "missing_provider",
      `Peek "${cleanPlugin}:${decl.id}" must provide peekProvider.resolve(target, scope, signal).`,
    );
  }
  if (decl.mode === "custom") {
    if (!options.allowCustomUi) {
      throw new PeekRegistrationError(
        "custom_requires_ui",
        `Peek "${cleanPlugin}:${decl.id}" uses custom mode, which requires a plugin allowed to render UI.`,
      );
    }
    if (typeof owner.peekProvider.Body !== "function") {
      throw new PeekRegistrationError(
        "mode_body_mismatch",
        `Peek "${cleanPlugin}:${decl.id}" declares mode "custom" and must supply peekProvider.Body.`,
      );
    }
  } else if (owner.peekProvider.Body !== undefined) {
    throw new PeekRegistrationError(
      "mode_body_mismatch",
      `Peek "${cleanPlugin}:${decl.id}" declares mode "description" and cannot supply peekProvider.Body.`,
    );
  }
  const key = peekOwnerKey(cleanPlugin, decl.id);
  if (registry.has(key)) {
    throw new PeekRegistrationError(
      "duplicate_owner",
      `Peek "${key}" is already registered; each component kind has exactly one owner.`,
    );
  }
  if (decl.referenceKind) {
    const refKey = peekOwnerKey(cleanPlugin, decl.referenceKind);
    if (byReferenceKind.has(refKey)) {
      throw new PeekRegistrationError(
        "duplicate_owner",
        `Reference kind "${refKey}" already has a registered peek owner.`,
      );
    }
  }
}

function insertOwner(
  pluginId: string,
  decl: PeekDeclaration,
  owner: PeekOwner,
  source: "builtin" | "manifest",
): () => void {
  const key = peekOwnerKey(pluginId, decl.id);
  const entry: RegisteredPeekEntry = Object.freeze({
    key,
    pluginId,
    declaration: Object.freeze({ ...decl }),
    owner: Object.freeze({ ...owner }),
    source,
  });
  registry.set(key, entry);
  if (decl.referenceKind) {
    byReferenceKind.set(peekOwnerKey(pluginId, decl.referenceKind), key);
  }
  notify();
  return () => {
    if (registry.get(key) !== entry) return;
    registry.delete(key);
    if (decl.referenceKind && byReferenceKind.get(peekOwnerKey(pluginId, decl.referenceKind)) === key) {
      byReferenceKind.delete(peekOwnerKey(pluginId, decl.referenceKind));
    }
    notify();
  };
}

/**
 * Register a built-in extension peek owner (Action Board, Projects, etc.) without
 * a manifest, applying the exact same validation & ownership checks as manifests.
 */
export function registerBuiltinPeekOwner(
  pluginId: string,
  declaration: PeekDeclaration,
  owner: PeekOwner,
): () => void {
  validateDeclarationAndOwner(pluginId, declaration, owner, {
    source: "builtin",
    allowCustomUi: true,
    allowReservedNamespace: true,
  });
  return insertOwner(pluginId, declaration, owner, "builtin");
}

/**
 * Register a manifest-declared plugin peek owner at activation.
 * `allowReservedNamespace` is true only for first-party bundled Lens manifests (e.g. `lens.nexus`).
 */
export function registerManifestPeekOwner(
  pluginId: string,
  declaration: PeekDeclaration,
  owner: PeekOwner,
  options: { allowCustomUi: boolean; allowReservedNamespace?: boolean },
): () => void {
  validateDeclarationAndOwner(pluginId, declaration, owner, {
    source: "manifest",
    allowCustomUi: options.allowCustomUi,
    allowReservedNamespace: options.allowReservedNamespace ?? false,
  });
  return insertOwner(pluginId, declaration, owner, "manifest");
}

/** Register allowed art asset keys for an owner (never arbitrary URLs). */
export function registerPeekAssetKeys(pluginId: string, assetKeys: readonly string[]): () => void {
  const valid = new Set(assetKeys.filter((k) => typeof k === "string" && TOKEN_KEY_RE.test(k)));
  customAssets.set(pluginId, valid);
  notify();
  return () => {
    if (customAssets.get(pluginId) === valid) {
      customAssets.delete(pluginId);
      notify();
    }
  };
}

/** Register a semantic theme attribute resolver for a plugin's peek variants. */
export function registerPeekThemeResolver(
  pluginId: string,
  resolver: (target: PeekProtocolTarget, view: PeekView) => ThemeAttributes | null,
): () => void {
  themeResolvers.set(pluginId, resolver);
  notify();
  return () => {
    if (themeResolvers.get(pluginId) === resolver) {
      themeResolvers.delete(pluginId);
      notify();
    }
  };
}

/** Remove every registered peek owner for a plugin (on deactivation / disable / revocation). */
export function unregisterPluginPeeks(pluginId: string): void {
  let removed = false;
  for (const [key, entry] of [...registry.entries()]) {
    if (entry.pluginId === pluginId) {
      registry.delete(key);
      if (entry.declaration.referenceKind) {
        const refKey = peekOwnerKey(pluginId, entry.declaration.referenceKind);
        if (byReferenceKind.get(refKey) === key) byReferenceKind.delete(refKey);
      }
      removed = true;
    }
  }
  if (customAssets.delete(pluginId)) removed = true;
  if (themeResolvers.delete(pluginId)) removed = true;
  if (removed) {
    notifyInvalidate(pluginId);
    notify();
  }
}

export function resolvePeekOwner(pluginId: string, kind: string): RegisteredPeekEntry | null {
  return registry.get(peekOwnerKey(pluginId, kind)) ?? null;
}

export function resolvePeekOwnerForReferenceKind(
  pluginId: string,
  referenceKind: string,
): RegisteredPeekEntry | null {
  const mappedKey = byReferenceKind.get(peekOwnerKey(pluginId, referenceKind));
  if (mappedKey) return registry.get(mappedKey) ?? null;
  return registry.get(peekOwnerKey(pluginId, referenceKind)) ?? null;
}

export function listPeekOwners(): readonly RegisteredPeekEntry[] {
  return [...registry.values()];
}

/** Map a confirmed target kind to its Projects theme tab per the contract table. */
export function resolvePeekProjectThemeTab(kind: string): ThemeTab | undefined {
  switch (kind) {
    case "ticket":
      return "board";
    case "doc":
    case "document":
      return "nerve";
    case "job":
      return "jobs";
    case "discussion":
    case "thread":
      return "threads";
    default:
      // project, decision, explicit membership without a tab -> project default (undefined)
      return undefined;
  }
}

/**
 * Resolve semantic `data-*` theme attributes for a plugin peek variant.
 * Sanitizes every key/value so only safe `data-[a-z][a-z0-9-]*` attributes survive.
 */
export function resolvePeekThemeAttributes(
  entry: RegisteredPeekEntry,
  target: PeekProtocolTarget,
  view: PeekView,
): ThemeAttributes | null {
  const rawFromOwner = entry.owner.resolveTheme?.(target, view) ?? null;
  const rawFromRegistry = themeResolvers.get(entry.pluginId)?.(target, view) ?? null;
  const base: Record<`data-${string}`, string> = {};

  const mergeAttrs = (attrs: ThemeAttributes | null) => {
    if (!attrs) return;
    for (const [k, v] of Object.entries(attrs)) {
      if (/^data-[a-z][a-z0-9-]*$/.test(k) && typeof v === "string" && v.length <= 128) {
        base[k as `data-${string}`] = v;
      }
    }
  };

  mergeAttrs(rawFromRegistry);
  mergeAttrs(rawFromOwner);

  if (view.theme?.variant && TOKEN_KEY_RE.test(view.theme.variant)) {
    base["data-peek-theme-variant"] = view.theme.variant;
  }
  if (view.theme?.art && TOKEN_KEY_RE.test(view.theme.art)) {
    const allowedAssets = customAssets.get(entry.pluginId);
    if (!allowedAssets || allowedAssets.has(view.theme.art)) {
      base["data-peek-theme-art"] = view.theme.art;
    }
  }
  if (Object.keys(base).length > 0 && TOKEN_KEY_RE.test(entry.pluginId)) {
    base["data-peek-plugin"] = entry.pluginId;
    return Object.freeze(base);
  }
  return null;
}

function cleanText(value: unknown, maxLen = 4000): string {
  if (typeof value !== "string") return "";
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function cleanOptionalText(value: unknown, maxLen = 500): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function validateTarget(raw: unknown): PeekProtocolTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const plugin = cleanOptionalText(r.plugin, 128);
  const kind = cleanOptionalText(r.kind, 64);
  const id = cleanOptionalText(r.id, 256);
  if (!plugin || !kind || !id) return null;
  const nodeId = cleanOptionalText(r.nodeId, 128);
  return nodeId ? { plugin, kind, id, nodeId } : { plugin, kind, id };
}

/**
 * Validate and bound a provider snapshot according to the Shared Peek Protocol v2 rules:
 * - At most 8 sections, 20 rows per section (streams keep the latest 20 rows with stable IDs)
 * - At most 4 unique plugin action IDs across footer actions and list row actionIds combined
 * - Unknown row actionIds rejected/stripped; unknown icons/assets fall back safely
 * - StatusKey and PriorityKey validated against host vocabulary (never interpret labels as IDs)
 */
export function validatePeekView(view: PeekView | null | undefined): ValidatedPeekView | null {
  if (!view || typeof view !== "object" || !view.header || typeof view.header !== "object") {
    return null;
  }
  const title = cleanOptionalText(view.header.title, 300);
  if (!title) return null;

  const subtitle = cleanOptionalText(view.header.subtitle, 300);
  const copyValue = cleanOptionalText(view.header.copyValue, 200);
  const rawMark = typeof view.header.mark === "string" ? view.header.mark.trim() : "";
  const mark = KNOWN_PEEK_ICONS.has(rawMark) ? (rawMark as PeekIconKey) : undefined;

  const rawStatus = typeof view.header.status === "string" ? view.header.status.trim() : "";
  let statusKey: PeekStatusKey | undefined;
  let statusFallbackText: string | undefined;
  if (rawStatus) {
    if (KNOWN_PEEK_STATUSES.has(rawStatus)) {
      statusKey = rawStatus as PeekStatusKey;
    } else {
      // Unknown keys get neutral text; never interpret a label as an ID.
      statusFallbackText = rawStatus.slice(0, 64);
    }
  }

  // First pass: collect unique declared footer actions up to MAX_PEEK_ACTIONS (4)
  const actions: PeekProtocolAction[] = [];
  const allowedActionIds = new Set<string>();
  const rawActions = Array.isArray(view.actions) ? view.actions : [];
  for (const raw of rawActions) {
    if (!raw || typeof raw !== "object") continue;
    const id = cleanOptionalText(raw.id, 64);
    const label = cleanOptionalText(raw.label, 80);
    if (!id || !label) continue;
    if (allowedActionIds.has(id)) continue;
    if (allowedActionIds.size >= MAX_PEEK_ACTIONS) break;
    const iconRaw = typeof raw.icon === "string" ? raw.icon.trim() : "";
    const icon = KNOWN_PEEK_ICONS.has(iconRaw) ? iconRaw : undefined;
    const disabledReason = cleanOptionalText(raw.disabledReason, 160);
    allowedActionIds.add(id);
    actions.push({
      id,
      label,
      ...(icon ? { icon } : {}),
      ...(disabledReason ? { disabledReason } : {}),
    });
  }

  // Second pass: validate and bound sections (max 8 sections, max 20 rows per section)
  const sections: PeekSection[] = [];
  const rawSections = Array.isArray(view.sections) ? view.sections : [];
  for (const raw of rawSections) {
    if (sections.length >= MAX_PEEK_SECTIONS) break;
    if (!raw || typeof raw !== "object") continue;
    switch (raw.type) {
      case "text": {
        const text = cleanText(raw.text, 4000);
        if (text.trim()) sections.push({ type: "text", text });
        break;
      }
      case "markdown": {
        const source = cleanText(raw.source, 8000);
        if (source.trim()) sections.push({ type: "markdown", source });
        break;
      }
      case "fields": {
        const rows: PeekField[] = [];
        for (const f of Array.isArray(raw.rows) ? raw.rows : []) {
          if (rows.length >= MAX_PEEK_ROWS) break;
          if (!f || typeof f !== "object") continue;
          const label = cleanOptionalText(f.label, 80);
          const v = f.value;
          if (!label || !v || typeof v !== "object") continue;
          if (v.kind === "text") {
            const text = cleanText(v.text, 500);
            if (text.trim()) rows.push({ label, value: { kind: "text", text } });
          } else if (v.kind === "priority") {
            const key = cleanOptionalText(v.key, 64);
            if (key) rows.push({ label, value: { kind: "priority", key } });
          } else if (v.kind === "ref" || v.kind === "person") {
            const target = validateTarget(v.target);
            if (target) rows.push({ label, value: { kind: v.kind, target } });
          }
        }
        if (rows.length > 0) sections.push({ type: "fields", rows });
        break;
      }
      case "list": {
        const rows: PeekListRow[] = [];
        for (const row of Array.isArray(raw.rows) ? raw.rows : []) {
          if (rows.length >= MAX_PEEK_ROWS) break;
          if (!row || typeof row !== "object") continue;
          const label = cleanOptionalText(row.label, 200);
          if (!label) continue;
          const rawActionId = cleanOptionalText(row.actionId, 64);
          // Row actionIds must reference an already-declared action within the 4-action budget;
          // repeated references share a slot; unknown actionIds are rejected/stripped.
          const actionId = rawActionId && allowedActionIds.has(rawActionId) ? rawActionId : undefined;
          rows.push(actionId ? { label, actionId } : { label });
        }
        if (rows.length > 0) sections.push({ type: "list", rows });
        break;
      }
      case "timeline":
      case "stream": {
        const rawRows = Array.isArray(raw.rows) ? raw.rows : [];
        // Bound streams to the LATEST 20 rows with stable unique IDs; timelines keep first 20.
        const slice = raw.type === "stream" ? rawRows.slice(-MAX_PEEK_ROWS) : rawRows.slice(0, MAX_PEEK_ROWS);
        const rows: PeekStreamRow[] = [];
        const seenIds = new Set<string>();
        for (const row of slice) {
          if (!row || typeof row !== "object") continue;
          const id = cleanOptionalText(row.id, 128);
          const text = cleanText(row.text, 1000);
          if (!id || !text.trim() || seenIds.has(id)) continue;
          seenIds.add(id);
          const at = cleanOptionalText(row.at, 64);
          rows.push(at ? { id, text, at } : { id, text });
        }
        if (rows.length > 0) sections.push({ type: raw.type, rows });
        break;
      }
      default:
        break;
    }
  }

  let theme: PeekThemeSpec | undefined;
  if (view.theme && typeof view.theme === "object") {
    const variant = cleanOptionalText(view.theme.variant, 64);
    const art = cleanOptionalText(view.theme.art, 64);
    const projectId = cleanOptionalText(view.theme.projectId, 128);
    const tab = view.theme.tab;
    if (variant || projectId) {
      theme = {
        variant: variant ?? "default",
        ...(art ? { art } : {}),
        ...(projectId ? { projectId } : {}),
        ...(tab ? { tab } : {}),
      };
    }
  }

  return Object.freeze({
    header: Object.freeze({
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(mark ? { mark } : {}),
      ...(statusKey ? { statusKey } : {}),
      ...(statusFallbackText ? { statusFallbackText } : {}),
      ...(copyValue ? { copyValue } : {}),
    }),
    ...(theme ? { theme } : {}),
    sections,
    actions,
    allowedActionIds,
  });
}

export function resetPeekProtocolForTests(): void {
  registry.clear();
  byReferenceKind.clear();
  customAssets.clear();
  themeResolvers.clear();
  notifyInvalidate(null);
  notify();
}
