import type { ComponentType } from "react";
import type { ChatPaneBinding } from "./chatPaneBinding";
import { isChatPaneBinding } from "./chatPaneBinding";
import type { PluginPanePickerDrawing, PluginPanePickerHue } from "@/plugin/schema/generated";
import type { RegionId, SurfaceKind, SurfaceOpenInput } from "./tiling";
import type {
  PaneContextBinding,
  PaneContextOpenSpec,
  PaneContextRequirement,
  PaneContextSnapshot,
} from "./paneContextBinding";
import {
  isPaneContextOpenSpec,
  isPaneContextRequirement,
  materializePaneContext,
  matchesPaneContextRequirement,
} from "./paneContextBinding";
import type {
  ContextScopeBinding,
  ContextScopeOpenSpec,
} from "./contextScopeBinding";
import {
  assertContextScopeCompatible,
  isContextScopeOpenSpec,
} from "./contextScopeBinding";
import {
  isTerminalPaneBinding,
  type TerminalPaneBinding,
} from "./terminalBinding";

export type ContextScopeRequirement = Readonly<{
  modes?: readonly ContextScopeBinding["mode"][];
  kinds?: readonly string[];
  disabledReason?: string;
}>;

export type PanePickerSnapshot = PaneContextSnapshot &
  Readonly<{
    contextScopeBinding?: ContextScopeBinding;
  }>;

export type PanePickerContribution = Readonly<{
  id: string;
  owner: "core" | `plugin:${string}`;
  title: string;
  description?: string;
  icon?: string;
  Icon?: ComponentType<{ className?: string }>;
  category?: string;
  /** Place among the entries before the person chose an order. Lower comes first. */
  order?: number;
  /** False: waits under "Not on this page" until the person adds it. */
  atFirst?: boolean;
  hue?: PluginPanePickerHue;
  drawing?: PluginPanePickerDrawing;
  /** Wakes the owner, which then registers what it says (`panePickerSource`). */
  wake?: () => void;
  capabilities?: readonly string[];
  /** C16: gate this entry on the active pane context (generic exact-match). */
  requiresContext?: PaneContextRequirement;
  /** C17: gate this entry on the active context scope. */
  requiresContextScope?: ContextScopeRequirement;
  open: PanePickerOpenSpec;
}>;

export type PanePickerOpenSpec = Readonly<{
  surfaceId: SurfaceKind | string;
  defaultRegion?: "main" | "right" | "floating";
  defaultPlacement?: "tab" | "split";
  params?: Readonly<Record<string, unknown>>;
  chatBinding?: ChatPaneBinding;
  terminalBinding?: TerminalPaneBinding;
  /** C16: how to materialize pane context into the resulting open input. */
  paneContext?: PaneContextOpenSpec;
  /** C17: how to materialize execution/read context into the open input. */
  contextScopeBinding?: ContextScopeOpenSpec;
}>;

/** C16: is this contribution selectable given the captured active-context
 * snapshot? Generic exact-match only; no ambient globals. */
export function isPanePickerEligible(
  contribution: PanePickerContribution,
  snapshot: PanePickerSnapshot,
): boolean {
  const paneEligible =
    contribution.requiresContext === undefined
      ? true
      : matchesPaneContextRequirement(snapshot, contribution.requiresContext);
  return (
    paneEligible &&
    matchesContextScopeRequirement(snapshot, contribution.requiresContextScope)
  );
}

const contributions = new Map<string, PanePickerContribution>();
const listeners = new Set<() => void>();
let listed: readonly PanePickerContribution[] | null = null;

function changed(): void {
  listed = null;
  for (const listener of [...listeners]) listener();
}

export function subscribePanePickerContributions(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function registerPanePickerContribution(
  contribution: PanePickerContribution,
): PanePickerContribution {
  validatePanePickerContribution(contribution);
  if (contributions.has(contribution.id)) {
    throw new Error(
      `Pane picker contribution "${contribution.id}" is already registered.`,
    );
  }
  contributions.set(contribution.id, contribution);
  changed();
  return contribution;
}

export function listPanePickerContributions(): readonly PanePickerContribution[] {
  return (listed ??= [...contributions.values()]);
}

export function clearPanePickerContributionsForTest(): void {
  contributions.clear();
  changed();
}

export function unregisterPanePickerContributionsByOwner(
  owner: PanePickerContribution["owner"],
): void {
  let gone = false;
  for (const [id, contribution] of contributions) {
    if (contribution.owner === owner) gone = contributions.delete(id) || gone;
  }
  if (gone) changed();
}

export function panePickerOpenInput(
  contribution: PanePickerContribution,
  snapshot?: PanePickerSnapshot,
): SurfaceOpenInput {
  validatePanePickerContribution(contribution);
  const pluginId = pluginOwnerId(contribution.owner);
  const regionAffinity = tiledRegion(contribution.open.defaultRegion);
  // C16 §2.5: a contextful contribution (requiresContext OR paneContext) can only
  // be opened with an active-context snapshot. A forced/programmatic open with no
  // snapshot FAILS LOUD (rule 2) rather than silently opening contextless. Plain
  // (non-context) contributions keep 1-arg backward compatibility.
  const isContextful =
    contribution.requiresContext !== undefined ||
    contribution.open.paneContext !== undefined;
  const isContextScopeful =
    contribution.requiresContextScope !== undefined ||
    contribution.open.contextScopeBinding !== undefined;
  if ((isContextful || isContextScopeful) && !snapshot) {
    throw new Error(
      `Pane picker "${contribution.id}" requires an active-context snapshot to open ` +
        `(§2.5 rule 2: forced select without context fails loud).`,
    );
  }
  let paneContextBinding: PaneContextBinding | undefined;
  if (isContextful) {
    if (!snapshot) {
      throw new Error(
        `Pane picker "${contribution.id}" requires an active-context snapshot to open.`,
      );
    }
    paneContextBinding = materializePaneContext({
      activeContextSnapshot: snapshot,
      requiresContext: contribution.requiresContext,
      paneContext: contribution.open.paneContext,
    });
  }
  const contextScopeBinding = isContextScopeful
    ? materializeContextScopeBinding(
        contribution.open.contextScopeBinding,
        snapshot,
        contribution.requiresContextScope,
      )
    : undefined;
  assertContextScopeCompatible({
    chatBinding: contribution.open.chatBinding,
    paneContextBinding,
    contextScopeBinding,
  });
  return {
    kind: pluginId ? "extension" : (contribution.open.surfaceId as SurfaceKind),
    title: contribution.title,
    ...(pluginId
      ? {
          extensionId: pluginId,
          extensionSurfaceId: contribution.open.surfaceId,
        }
      : {}),
    ...(regionAffinity ? { regionAffinity } : {}),
    ...(contribution.open.defaultPlacement
      ? { placement: contribution.open.defaultPlacement }
      : {}),
    ...(contribution.open.params ? { params: contribution.open.params } : {}),
    ...(contribution.open.chatBinding
      ? { chatBinding: contribution.open.chatBinding }
      : {}),
    ...(contribution.open.terminalBinding
      ? { terminalBinding: contribution.open.terminalBinding }
      : {}),
    ...(paneContextBinding ? { paneContextBinding } : {}),
    ...(contextScopeBinding ? { contextScopeBinding } : {}),
  };
}

function matchesContextScopeRequirement(
  snapshot: PanePickerSnapshot,
  requirement?: ContextScopeRequirement,
): boolean {
  if (!requirement) return true;
  const binding = snapshot.contextScopeBinding;
  if (!binding) return false;
  if (requirement.modes && !requirement.modes.includes(binding.mode)) {
    return false;
  }
  const ref = binding.mode === "fixed" ? binding.target : binding.scope;
  if (requirement.kinds && !requirement.kinds.includes(ref.kind)) {
    return false;
  }
  return true;
}

function materializeContextScopeBinding(
  spec: ContextScopeOpenSpec | undefined,
  snapshot: PanePickerSnapshot | undefined,
  requirement?: ContextScopeRequirement,
): ContextScopeBinding | undefined {
  if (requirement && snapshot && !matchesContextScopeRequirement(snapshot, requirement)) {
    throw new Error("contextScope requirement not satisfied by active snapshot");
  }
  if (!spec || spec.source === "none") {
    if (requirement && spec?.source === "none") {
      throw new Error("{source:none} is illegal with requiresContextScope");
    }
    return undefined;
  }
  if (spec.source === "static") {
    if (
      requirement &&
      !matchesContextScopeRequirement(
        { sourcePaneId: snapshot?.sourcePaneId ?? "", contextScopeBinding: spec.value },
        requirement,
      )
    ) {
      throw new Error("static contextScopeBinding incompatible with active scope requirement");
    }
    return spec.value;
  }
  if (!snapshot) {
    throw new Error("ContextScopeBinding source:active requires a snapshot");
  }
  return snapshot.contextScopeBinding;
}

export function pluginOwnerId(owner: PanePickerContribution["owner"]): string | null {
  return owner.startsWith("plugin:") ? owner.slice("plugin:".length) : null;
}

function tiledRegion(region: PanePickerOpenSpec["defaultRegion"]): RegionId | null {
  if (region === "main" || region === "right") return region;
  return null;
}

function validatePanePickerContribution(
  contribution: PanePickerContribution,
): void {
  if (!contribution.id.trim()) {
    throw new Error("Pane picker contribution id must be non-empty.");
  }
  if (!contribution.title.trim()) {
    throw new Error("Pane picker contribution title must be non-empty.");
  }
  if (!contribution.owner.trim()) {
    throw new Error("Pane picker contribution owner must be non-empty.");
  }
  if (!contribution.open.surfaceId.trim()) {
    throw new Error("Pane picker contribution surfaceId must be non-empty.");
  }
  if (
    contribution.open.params !== undefined &&
    !isDurableRecord(contribution.open.params)
  ) {
    throw new Error("Pane picker contribution params must be durable.");
  }
  if (
    contribution.open.chatBinding !== undefined &&
    !isChatPaneBinding(contribution.open.chatBinding)
  ) {
    throw new Error("Pane picker contribution chatBinding must be durable.");
  }
  if (
    contribution.open.terminalBinding !== undefined &&
    !isTerminalPaneBinding(contribution.open.terminalBinding)
  ) {
    throw new Error("Pane picker contribution terminalBinding must be durable.");
  }
  // C16 B3: validate the context fields at REGISTRATION (fail-loud earlier than
  // the materializeSurface open-door backstop), incl. durability of a static value.
  if (
    contribution.requiresContext !== undefined &&
    !isPaneContextRequirement(contribution.requiresContext)
  ) {
    throw new Error("Pane picker requiresContext must be string-array requirement fields.");
  }
  if (
    contribution.open.paneContext !== undefined &&
    !isPaneContextOpenSpec(contribution.open.paneContext)
  ) {
    throw new Error("Pane picker paneContext must be a valid, durable PaneContextOpenSpec.");
  }
  if (
    contribution.requiresContextScope !== undefined &&
    !isContextScopeRequirement(contribution.requiresContextScope)
  ) {
    throw new Error(
      "Pane picker requiresContextScope must be a valid ContextScopeRequirement.",
    );
  }
  if (
    contribution.open.contextScopeBinding !== undefined &&
    !isContextScopeOpenSpec(contribution.open.contextScopeBinding)
  ) {
    throw new Error(
      "Pane picker contextScopeBinding must be a valid, durable ContextScopeOpenSpec.",
    );
  }
}

function isContextScopeRequirement(
  value: unknown,
): value is ContextScopeRequirement {
  if (!isDurableRecord(value)) return false;
  if (
    Object.keys(value).some(
      (key) => !["modes", "kinds", "disabledReason"].includes(key),
    )
  ) {
    return false;
  }
  const modes = value.modes;
  if (
    modes !== undefined &&
    (!Array.isArray(modes) ||
      modes.some((mode) => mode !== "fixed" && mode !== "scope"))
  ) {
    return false;
  }
  const kinds = value.kinds;
  if (
    kinds !== undefined &&
    (!Array.isArray(kinds) || kinds.some((kind) => !isNonEmptyStringValue(kind)))
  ) {
    return false;
  }
  return value.disabledReason === undefined ||
    typeof value.disabledReason === "string";
}

function isDurableRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return isPlainObject(value) && isDurableJsonValue(value, new WeakSet(), true);
}

function isNonEmptyStringValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDurableJsonValue(
  value: unknown,
  seen: WeakSet<object>,
  isTopLevel = false,
): boolean {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);

  if (Array.isArray(value)) {
    if (isTopLevel || seen.has(value) || !hasOnlyDenseArrayProperties(value)) {
      return false;
    }
    seen.add(value);
    return value.every((item) => isDurableJsonValue(item, seen));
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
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
    if (key === "length") return true;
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
