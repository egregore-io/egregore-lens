import { resolveDesign, type ProjectDesign } from "./projectDesign";
import "./projectThemeScope.css";

export const controlLayouts = [
  "horizon", "spotlight", "focus", "desk", "workbench", "library",
  "sections", "team", "mosaic", "reader", "gallery",
] as const;
export const nerveLayouts = controlLayouts;
export const boardLayouts = ["comfortable", "compact", "cards"] as const;
export const jobLayouts = boardLayouts;
export type BoardLayout = typeof boardLayouts[number];
export const threadLayouts = ["conversation", "focus", "compact"] as const;
export type JobsLayout = typeof jobLayouts[number];
export type ThreadsLayout = typeof threadLayouts[number];
export const tabLayouts = {
  control: controlLayouts, nerve: nerveLayouts, board: boardLayouts, jobs: jobLayouts, threads: threadLayouts,
};
export const themeTabs = ["control", "nerve", "board", "jobs", "threads"] as const;
export type ThemeTab = typeof themeTabs[number];
export const accents = ["Default", "Blue", "Green", "Gold", "Coral"] as const;
export const finishes = ["Glass", "Solid", "Outline"] as const;
export type Center = "control" | "nerve";
type Theme = { accent: typeof accents[number]; finish: typeof finishes[number] };
type Style<T extends string> = {
  design?: ProjectDesign;
  layout: T;
  accent: Theme["accent"] | "Inherit";
  finish: Theme["finish"] | "Inherit";
};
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
  defaults?: Partial<Theme> & { design?: ProjectDesign };
  control: Style<typeof controlLayouts[number]> & { widgets?: GlanceWidget[] };
  nerve: Style<typeof nerveLayouts[number]>;
  board: Style<BoardLayout>;
  jobs: Style<JobsLayout>;
  threads: Style<ThreadsLayout>;
};
export const DEFAULT_APPEARANCE: Appearance = {
  control: { layout: "horizon", accent: "Inherit", finish: "Inherit" },
  nerve: { layout: "horizon", accent: "Inherit", finish: "Inherit" },
  board: { layout: "comfortable", accent: "Inherit", finish: "Inherit" },
  jobs: { layout: "comfortable", accent: "Inherit", finish: "Inherit" },
  threads: { layout: "conversation", accent: "Inherit", finish: "Inherit" },
};
// Saved Default/Solid are explicit Lens choices. Only Inherit follows
// project defaults, so adding defaults never changes a legacy tab.
export function resolveProjectTheme(appearance: Appearance, tab?: ThemeTab): Theme {
  const style = tab && appearance[tab];
  return {
    accent: style && style.accent !== "Inherit" ? style.accent : appearance.defaults?.accent ?? "Default",
    finish: style && style.finish !== "Inherit" ? style.finish : appearance.defaults?.finish ?? "Solid",
  };
}

export function projectThemeScope(appearance: Appearance, tab: ThemeTab | undefined, lens: ProjectDesign) {
  const { accent, finish } = resolveProjectTheme(appearance, tab);
  return { "data-pc-design": resolveDesign(appearance, tab, lens), "data-pc-accent": accent, "data-pc-finish": finish };
}

export type ThemeBundle = { version: 1; name: string; appearance: Appearance; templates?: { slug: string; content: string }[] };

function only(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}
function validDesign(value: unknown) {
  return value === undefined || value === "deco" || value === "starlight";
}
function validDefaults(value: unknown): value is Partial<Theme> {
  return only(value, ["accent", "finish", "design"]) && validDesign(value.design)
    && (value.accent === undefined || accents.some(key => key === value.accent))
    && (value.finish === undefined || finishes.some(key => key === value.finish));
}
function validStyle<T extends ThemeTab>(tab: T, fields: unknown): fields is Appearance[T] {
  return only(fields, ["layout", "accent", "finish", "widgets", "design"]) && validDesign(fields.design)
    && (fields.widgets === undefined || (tab === "control" && validWidgets(fields.widgets)))
    && tabLayouts[tab].some(key => key === fields.layout)
    && (fields.accent === "Inherit" || accents.some(key => key === fields.accent))
    && (fields.finish === "Inherit" || finishes.some(key => key === fields.finish));
}

// Before scheduled jobs had their own tab, "jobs" meant the Action Board.
// Normalize before merging an import so it cannot overwrite a schedule theme.
function migrateTabs(stored: Record<string, unknown>): Record<string, unknown> {
  if ("board" in stored || !("jobs" in stored)) return stored;
  const { jobs, ...rest } = stored;
  return { ...rest, board: jobs };
}

// Older projects and bundles carry just the two center selections. A missing
// or retired preset in stored data must not reset the other tabs.
export function readAppearance(value: unknown): Appearance {
  if (!value || typeof value !== "object" || Array.isArray(value)) return DEFAULT_APPEARANCE;
  const stored = migrateTabs(value as Record<string, unknown>);
  return {
    ...(validDefaults(stored.defaults) ? { defaults: stored.defaults } : {}),
    control: validStyle("control", stored.control) ? stored.control : DEFAULT_APPEARANCE.control,
    nerve: validStyle("nerve", stored.nerve) ? stored.nerve : DEFAULT_APPEARANCE.nerve,
    board: validStyle("board", stored.board) ? stored.board : DEFAULT_APPEARANCE.board,
    jobs: validStyle("jobs", stored.jobs) ? stored.jobs : DEFAULT_APPEARANCE.jobs,
    threads: validStyle("threads", stored.threads) ? stored.threads : DEFAULT_APPEARANCE.threads,
  };
}

function validBundleAppearance(value: unknown): value is Record<string, unknown> {
  return only(value, [...themeTabs, "defaults"])
    && (value.defaults === undefined || validDefaults(value.defaults))
    && themeTabs.every(tab =>
      ((tab !== "control" && tab !== "nerve") && !(tab in value)) || validStyle(tab, value[tab]));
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
    version: 1, name: value.name, appearance: readAppearance({ ...current, ...migrateTabs(value.appearance) }),
    ...(list === undefined ? {} : { templates: list }),
  };
}
