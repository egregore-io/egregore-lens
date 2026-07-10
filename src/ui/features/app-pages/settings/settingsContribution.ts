import type {
  PaneContextBinding,
  PaneContextOpenSpec,
  PaneContextRequirement,
  PaneContextSnapshot,
} from "@/ui/workbench/protocol/paneContextBinding";
import {
  materializePaneContext,
  matchesPaneContextRequirement,
} from "@/ui/workbench/protocol/paneContextBinding";
import {
  hmrCanReplaceRegistrations,
  warnHmrReplacement,
} from "@/lib/hmrRegistry";

export type SettingsContribution = Readonly<{
  id: string;
  owner: "core" | `plugin:${string}`;
  title: string;
  description?: string;
  category: string;
  keywords?: readonly string[];
  route: SettingsRoute;
  rail: SettingsRailEntry;
  dataBoundary: SettingsDataBoundary;
  /** C16: gate this settings entry on the active pane context. Route stays
   * authoritative (SettingsRoute) — context only qualifies availability. */
  requiresContext?: PaneContextRequirement;
  /** C16: how to materialize context for ANNOTATION only. Never route. */
  paneContext?: PaneContextOpenSpec;
  render: SettingsRenderRef;
}>;

export type SettingsRoute = Readonly<{
  pageId: string;
  sectionId?: string;
}>;

export type SettingsRailEntry = Readonly<{
  label: string;
  icon?: string;
  /** settings-final design: mono glyph column in the nav (e.g. "\u25a6"). */
  glyph?: string;
  group?: string;
  order?: number;
}>;

export type SettingsDataBoundary = Readonly<{
  kind: "local" | "runtime" | "profile" | "plugin";
  readOnly?: boolean;
}>;

export type SettingsRenderRef = Readonly<{
  componentId?: string;
  surfaceId?: string;
}>;

const contributions = new Map<string, SettingsContribution>();

export function registerSettingsContribution(
  contribution: SettingsContribution,
): SettingsContribution {
  validateSettingsContribution(contribution);
  if (contributions.has(contribution.id)) {
    // HMR re-runs manifest/plugin registration while this registry survives the swap.
    // Replace (loudly) in dev; the hard error stays for real double-registrations.
    if (!hmrCanReplaceRegistrations()) {
      throw new Error(
        `Settings contribution "${contribution.id}" is already registered.`,
      );
    }
    warnHmrReplacement("settings-contribution", contribution.id);
  }
  contributions.set(contribution.id, contribution);
  return contribution;
}

export function listSettingsContributions(): readonly SettingsContribution[] {
  return [...contributions.values()].sort(
    (left, right) => (left.rail.order ?? 0) - (right.rail.order ?? 0),
  );
}

export function getSettingsContributionByRoute(
  route: SettingsRoute,
): SettingsContribution | null {
  return (
    listSettingsContributions().find(
      (item) =>
        item.route.pageId === route.pageId &&
        item.route.sectionId === route.sectionId,
    ) ?? null
  );
}

export function getSettingsContributionById(
  id: string,
): SettingsContribution | null {
  return contributions.get(id) ?? null;
}

/** C16: is this settings entry available given the captured active-context
 * snapshot? Generic exact-match; no ambient globals. Availability only —
 * route selection is unaffected. */
export function isSettingsContributionEligible(
  contribution: SettingsContribution,
  snapshot: PaneContextSnapshot,
): boolean {
  return contribution.requiresContext === undefined
    ? true
    : matchesPaneContextRequirement(snapshot, contribution.requiresContext);
}

/** C16: materialize the descriptive pane context a settings page is ABOUT, for
 * annotation/display. This never selects or overrides `SettingsContribution.route`
 * — route authority stays on the contribution (§2.5:265). */
export function settingsPaneContext(
  contribution: SettingsContribution,
  snapshot: PaneContextSnapshot,
): PaneContextBinding | undefined {
  return materializePaneContext({
    activeContextSnapshot: snapshot,
    requiresContext: contribution.requiresContext,
    paneContext: contribution.paneContext,
  });
}

export function clearSettingsContributionsForTest(): void {
  contributions.clear();
}

function validateSettingsContribution(
  contribution: SettingsContribution,
): void {
  if (!contribution.id.trim()) {
    throw new Error("Settings contribution id must be non-empty.");
  }
  if (!contribution.title.trim()) {
    throw new Error("Settings contribution title must be non-empty.");
  }
  if (!contribution.category.trim()) {
    throw new Error("Settings contribution category must be non-empty.");
  }
  if (!contribution.route.pageId.trim()) {
    throw new Error("Settings route pageId must be non-empty.");
  }
  if (!contribution.rail.label.trim()) {
    throw new Error("Settings rail label must be non-empty.");
  }
  if (!contribution.render.componentId && !contribution.render.surfaceId) {
    throw new Error(
      "Settings contribution render target must declare componentId or surfaceId.",
    );
  }
}
