import type { ChatPaneBinding } from "./chatPaneBinding";
import { isChatPaneBinding } from "./chatPaneBinding";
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

export type PanePickerContribution = Readonly<{
  id: string;
  owner: "core" | `plugin:${string}`;
  title: string;
  description?: string;
  icon?: string;
  category?: string;
  capabilities?: readonly string[];
  /** C16: gate this entry on the active pane context (generic exact-match). */
  requiresContext?: PaneContextRequirement;
  open: PanePickerOpenSpec;
}>;

export type PanePickerOpenSpec = Readonly<{
  surfaceId: SurfaceKind | string;
  defaultRegion?: "main" | "right" | "floating";
  defaultPlacement?: "tab" | "split";
  params?: Readonly<Record<string, unknown>>;
  chatBinding?: ChatPaneBinding;
  /** C16: how to materialize pane context into the resulting open input. */
  paneContext?: PaneContextOpenSpec;
}>;

/** C16: is this contribution selectable given the captured active-context
 * snapshot? Generic exact-match only; no ambient globals. */
export function isPanePickerEligible(
  contribution: PanePickerContribution,
  snapshot: PaneContextSnapshot,
): boolean {
  return contribution.requiresContext === undefined
    ? true
    : matchesPaneContextRequirement(snapshot, contribution.requiresContext);
}

const contributions = new Map<string, PanePickerContribution>();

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
  return contribution;
}

export function listPanePickerContributions(): readonly PanePickerContribution[] {
  return [...contributions.values()];
}

export function clearPanePickerContributionsForTest(): void {
  contributions.clear();
}

export function unregisterPanePickerContributionsByOwner(
  owner: PanePickerContribution["owner"],
): void {
  for (const [id, contribution] of contributions) {
    if (contribution.owner === owner) contributions.delete(id);
  }
}

export function panePickerOpenInput(
  contribution: PanePickerContribution,
  snapshot?: PaneContextSnapshot,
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
  let paneContextBinding: PaneContextBinding | undefined;
  if (isContextful) {
    if (!snapshot) {
      throw new Error(
        `Pane picker "${contribution.id}" requires an active-context snapshot to open ` +
          `(§2.5 rule 2: forced select without context fails loud).`,
      );
    }
    paneContextBinding = materializePaneContext({
      activeContextSnapshot: snapshot,
      requiresContext: contribution.requiresContext,
      paneContext: contribution.open.paneContext,
    });
  }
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
    ...(paneContextBinding ? { paneContextBinding } : {}),
  };
}

function pluginOwnerId(owner: PanePickerContribution["owner"]): string | null {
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
}

function isDurableRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return isPlainObject(value) && isDurableJsonValue(value, new WeakSet(), true);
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
