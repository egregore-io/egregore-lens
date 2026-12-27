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
import { useSyncExternalStore } from "react";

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
  /** C15 addendum: the page's sections, in display order. Keys are stable
   * route segments (`lens://settings/<page>/<section>`). */
  sections?: readonly SettingsSectionDef[];
  /** C15 addendum: searchable rows. Each row names the section it lives in. */
  rows?: readonly SettingsRowDef[];
  /** C15 addendum: the host draws the section tab bar (subnav, and a
   * "Section" select on phone). Leave unset when the page draws its own. */
  sectionTabs?: boolean;
  /** C15 addendum: "project" pages get a host project picker and keep their
   * last section per project. Default "workspace". */
  scope?: SettingsScope;
}>;

export type SettingsScope = "workspace" | "project";

export type SettingsSectionDef = Readonly<{
  key: string;
  title: string;
  keywords?: readonly string[];
}>;

export type SettingsRowDef = Readonly<{
  id: string;
  label: string;
  /** Key of a section declared in `sections`. */
  section: string;
  keywords?: readonly string[];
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
  /** Optional parent settings contribution id under which this page sits indented. */
  parentId?: string;
  /** C15 addendum: keep the page out of the rail. It stays reachable through
   * search, the command palette and deep links (e.g. a project-scoped page
   * that other pages link to). While it is open, the rail marks the owner's
   * listed page. */
  hidden?: boolean;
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
const listeners = new Set<() => void>();
let snapshot: readonly SettingsContribution[] = [];

function publish(): void {
  snapshot = [...contributions.values()].sort(
    (left, right) => (left.rail.order ?? 0) - (right.rail.order ?? 0),
  );
  for (const listener of listeners) listener();
}

export function subscribeSettingsContributions(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Live list of registered settings pages (re-renders on register/unregister). */
export function useSettingsContributions(): readonly SettingsContribution[] {
  return useSyncExternalStore(
    subscribeSettingsContributions,
    () => snapshot,
    () => snapshot,
  );
}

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
  publish();
  return contribution;
}

export function unregisterSettingsContribution(id: string): void {
  if (contributions.delete(id)) publish();
}

export function listSettingsContributions(): readonly SettingsContribution[] {
  return snapshot;
}

import { isCoreModuleSettingsId } from "@/stores/extensions/coreModules";

export type SettingsRailGroup = Readonly<{
  id: "lens" | "plugins";
  label: string;
  items: readonly SettingsContribution[];
}>;

function orderWithIndentedChildren(
  items: readonly SettingsContribution[],
): readonly SettingsContribution[] {
  const byId = new Set(items.map((item) => item.id));
  const childrenByParent = new Map<string, SettingsContribution[]>();
  const roots: SettingsContribution[] = [];
  for (const item of items) {
    const parentId = item.rail.parentId;
    if (parentId && byId.has(parentId)) {
      const bucket = childrenByParent.get(parentId) ?? [];
      bucket.push(item);
      childrenByParent.set(parentId, bucket);
    } else {
      roots.push(item);
    }
  }
  const ordered: SettingsContribution[] = [];
  for (const root of roots) {
    ordered.push(root);
    const children = childrenByParent.get(root.id);
    if (children) ordered.push(...children);
  }
  return ordered;
}

export function isIndentedSettingsContribution(
  contribution: SettingsContribution,
  all: readonly SettingsContribution[],
): boolean {
  const parentId = contribution.rail.parentId;
  return Boolean(parentId && all.some((item) => item.id === parentId));
}

/** rail: Lens pages (and core modules such as Nexus) above a divider,
 * optional plugin pages (sorted by display name) below it. An empty plugin
 * group is omitted. Child entries with `rail.parentId` stay directly beneath
 * their parent. */
export function groupSettingsContributions(
  list: readonly SettingsContribution[],
): readonly SettingsRailGroup[] {
  const listed = list.filter((item) => !item.rail.hidden);
  const lens = orderWithIndentedChildren(
    listed.filter(
      (item) => item.owner === "core" || isCoreModuleSettingsId(item.id),
    ),
  );
  const plugins = orderWithIndentedChildren(
    listed
      .filter((item) => item.owner !== "core" && !isCoreModuleSettingsId(item.id))
      .sort((left, right) =>
        left.rail.label.localeCompare(right.rail.label, undefined, {
          sensitivity: "base",
        }),
      ),
  );
  const groups: SettingsRailGroup[] = [{ id: "lens", label: "Lens", items: lens }];
  if (plugins.length) groups.push({ id: "plugins", label: "Plugins", items: plugins });
  return groups;
}

/** The rail entry to mark for a page: the page itself, or, for a hidden
 * page, the first listed page with the same owner. */
export function settingsRailPageFor(
  list: readonly SettingsContribution[],
  pageId: string,
): SettingsContribution | null {
  const page = list.find((item) => item.route.pageId === pageId) ?? null;
  if (!page?.rail.hidden) return page;
  return list.find((item) => item.owner === page.owner && !item.rail.hidden) ?? null;
}

export function getSettingsContributionByPageId(
  pageId: string,
): SettingsContribution | null {
  return snapshot.find((item) => item.route.pageId === pageId) ?? null;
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
  publish();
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
  validateSections(contribution);
}

// Keys and ids become deep-link path segments, so they may not contain "/".
const SEGMENT = /^[^/\s?#]+$/;

function validateSections(contribution: SettingsContribution): void {
  const where = `Settings contribution "${contribution.id}"`;
  const keys = new Set<string>();
  for (const section of contribution.sections ?? []) {
    if (!SEGMENT.test(section.key)) {
      throw new Error(`${where}: section key ${JSON.stringify(section.key)} must be one path segment.`);
    }
    if (!section.title.trim()) {
      throw new Error(`${where}: section "${section.key}" needs a title.`);
    }
    if (keys.has(section.key)) {
      throw new Error(`${where}: duplicate section key "${section.key}".`);
    }
    keys.add(section.key);
  }
  const rowIds = new Set<string>();
  for (const row of contribution.rows ?? []) {
    if (!SEGMENT.test(row.id)) {
      throw new Error(`${where}: row id ${JSON.stringify(row.id)} must be one path segment.`);
    }
    if (!row.label.trim()) {
      throw new Error(`${where}: row "${row.id}" needs a label.`);
    }
    if (rowIds.has(row.id)) {
      throw new Error(`${where}: duplicate row id "${row.id}".`);
    }
    if (!keys.has(row.section)) {
      throw new Error(`${where}: row "${row.id}" names undeclared section "${row.section}".`);
    }
    rowIds.add(row.id);
  }
  if (contribution.sectionTabs && keys.size === 0) {
    throw new Error(`${where}: sectionTabs needs at least one section.`);
  }
}
