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
  render: SettingsRenderRef;
}>;

export type SettingsRoute = Readonly<{
  pageId: string;
  sectionId?: string;
}>;

export type SettingsRailEntry = Readonly<{
  label: string;
  icon?: string;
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
    throw new Error(
      `Settings contribution "${contribution.id}" is already registered.`,
    );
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
