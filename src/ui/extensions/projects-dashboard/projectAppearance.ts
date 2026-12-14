export const controlLayouts = [
  "horizon", "spotlight", "focus", "desk", "workbench", "library",
  "sections", "team", "mosaic", "reader", "gallery",
] as const;
export const nerveLayouts = controlLayouts;
export const jobLayouts = ["comfortable", "compact", "cards"] as const;
export const threadLayouts = ["conversation", "focus", "compact"] as const;
export type JobsLayout = typeof jobLayouts[number];
export type ThreadsLayout = typeof threadLayouts[number];
export const tabLayouts = {
  control: controlLayouts, nerve: nerveLayouts, threads: threadLayouts, jobs: jobLayouts,
};
export const themeTabs = ["control", "nerve", "threads", "jobs"] as const;
export type ThemeTab = typeof themeTabs[number];
export const accents = ["Default", "Blue", "Green", "Gold", "Coral"] as const;
export const finishes = ["Glass", "Solid", "Outline"] as const;
export type Center = "control" | "nerve";
type Style<T extends string> = { layout: T; accent: typeof accents[number]; finish: typeof finishes[number] };
export const widgetLabels = {
  tiles: "Project counts", needs: "Needs you", reports: "Reports", folders: "Folders",
  metrics: "Metrics", work: "Work and decisions", activity: "Activity",
};
export type GlanceWidget = { id: keyof typeof widgetLabels; size: "full" | "half" };
export function defaultWidgets(layout: Appearance["control"]["layout"]): GlanceWidget[] {
  return (Object.keys(widgetLabels) as GlanceWidget["id"][]).map(id => ({
    id, size: layout === "workbench" && id !== "tiles" && id !== "work" ? "half" : "full",
  }));
}
function validWidgets(items: unknown) {
  return Array.isArray(items) && items.length === Object.keys(widgetLabels).length
    && items.every(item => only(item, ["id", "size"]) && typeof item.id === "string"
      && Object.prototype.hasOwnProperty.call(widgetLabels, item.id)
      && (item.size === "half" || item.size === "full"))
    && new Set(items.map(item => item.id)).size === items.length;
}
export type Appearance = {
  control: Style<typeof controlLayouts[number]> & { widgets?: GlanceWidget[] };
  nerve: Style<typeof nerveLayouts[number]>;
  jobs: Style<JobsLayout>;
  threads: Style<ThreadsLayout>;
};
export const DEFAULT_APPEARANCE: Appearance = {
  control: { layout: "horizon", accent: "Default", finish: "Solid" },
  nerve: { layout: "spotlight", accent: "Default", finish: "Solid" },
  jobs: { layout: "comfortable", accent: "Default", finish: "Solid" },
  threads: { layout: "conversation", accent: "Default", finish: "Solid" },
};
export type ThemeBundle = { version: 1; name: string; appearance: Appearance; templates?: { slug: string; content: string }[] };

function only(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}
function validStyle<T extends ThemeTab>(tab: T, fields: unknown): fields is Appearance[T] {
  return only(fields, ["layout", "accent", "finish", "widgets"])
    && (fields.widgets === undefined || (tab === "control" && validWidgets(fields.widgets)))
    && tabLayouts[tab].some(key => key === fields.layout)
    && accents.some(key => key === fields.accent)
    && finishes.some(key => key === fields.finish);
}

// Older projects and bundles carry just the two center selections. A missing
// or retired preset in stored data must not reset the other tabs.
export function readAppearance(value: unknown): Appearance {
  if (!value || typeof value !== "object" || Array.isArray(value)) return DEFAULT_APPEARANCE;
  const stored = value as Record<string, unknown>;
  return {
    control: validStyle("control", stored.control) ? stored.control : DEFAULT_APPEARANCE.control,
    nerve: validStyle("nerve", stored.nerve) ? stored.nerve : DEFAULT_APPEARANCE.nerve,
    jobs: validStyle("jobs", stored.jobs) ? stored.jobs : DEFAULT_APPEARANCE.jobs,
    threads: validStyle("threads", stored.threads) ? stored.threads : DEFAULT_APPEARANCE.threads,
  };
}

function validBundleAppearance(value: unknown): value is Record<string, unknown> {
  return only(value, [...themeTabs]) && themeTabs.every(tab =>
    ((tab === "jobs" || tab === "threads") && !(tab in value)) || validStyle(tab, value[tab]));
}

// The renderer only consumes named layout, token and finish choices. Templates stay
// inert until copied to the project's pending list and separately reviewed there.
export function parseThemeBundle(text: string, current = DEFAULT_APPEARANCE): ThemeBundle {
  if (text.length > 131072) throw new Error("Theme larger than 128K characters.");
  const value: unknown = JSON.parse(text);
  if (!only(value, ["version", "name", "appearance", "templates"]) || value.version !== 1 ||
    typeof value.name !== "string" || !value.name.trim() || value.name.length > 80 ||
    !validBundleAppearance(value.appearance)) throw new Error("Expected a version 1 Lens theme. Check the name, layouts, colours and card styles.");
  const list = value.templates;
  if (list !== undefined && (!Array.isArray(list) || list.length > 12 || list.some(t =>
    !only(t, ["slug", "content"]) || typeof t.slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(t.slug)
    || t.slug.length > 80 || typeof t.content !== "string" || !t.content.trim())
    || new Set(list.map(t => t.slug)).size !== list.length)) {
    throw new Error("Use up to 12 templates with unique lower-case names and page content.");
  }
  return {
    version: 1, name: value.name, appearance: readAppearance({ ...current, ...value.appearance }),
    ...(list === undefined ? {} : { templates: list }),
  };
}
