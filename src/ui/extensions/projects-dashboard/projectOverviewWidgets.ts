/**
 * The project Overview's widgets: every block of the page except the header,
 * the tab strip and the Nerve center footer. The dashboard owns this list,
 * the layout slots, the widget frame and edit mode; a contributed widget
 * (Action Board, Agents and channels) draws only its inside, through the
 * project integration port. Every widget is shown by default.
 *
 * Slots: `top` spans the page; `main` is the large left column; `below`
 * sits under it; `rail` is the slim right column, which drops below the main
 * area at narrow widths. The order here is the page's reading and focus
 * order (top, main, below, rail), as the narrow layout shows it.
 */
export const PROJECT_OVERVIEW_WIDGETS = Object.freeze([
  { id: "stats", title: "Stats", slot: "top" },
  { id: "action-board", title: "Action Board", slot: "main" },
  { id: "trackers", title: "Trackers", slot: "below" },
  { id: "activity", title: "Activity", slot: "below" },
  { id: "needs-you", title: "Needs you", slot: "rail" },
  { id: "agents", title: "Agents and channels", slot: "rail" },
  // Folders, repos and media: the widget id stays "repos" (stored layouts use it).
  { id: "repos", title: "Folders", slot: "rail" },
  { id: "metrics", title: "Metrics", slot: "rail" },
] as const);

export type ProjectOverviewWidget = (typeof PROJECT_OVERVIEW_WIDGETS)[number];
export type ProjectOverviewWidgetId = ProjectOverviewWidget["id"];
export type ProjectOverviewSlot = ProjectOverviewWidget["slot"];

const WIDGET_IDS: ReadonlySet<string> = new Set(PROJECT_OVERVIEW_WIDGETS.map((widget) => widget.id));

export function isProjectOverviewWidgetId(value: unknown): value is ProjectOverviewWidgetId {
  return typeof value === "string" && WIDGET_IDS.has(value);
}

export function projectOverviewWidget(id: ProjectOverviewWidgetId): ProjectOverviewWidget {
  return PROJECT_OVERVIEW_WIDGETS.find((widget) => widget.id === id)!;
}

/** The widgets of `slot`, in page order. */
export function projectOverviewSlotWidgets(slot: ProjectOverviewSlot): readonly ProjectOverviewWidget[] {
  return PROJECT_OVERVIEW_WIDGETS.filter((widget) => widget.slot === slot);
}
