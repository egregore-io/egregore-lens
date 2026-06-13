export type DashboardWidgetSpan = "half" | "full";

export type DashboardWidgetId =
  | "actions"
  | "projects"
  | "sessions"
  | "activity"
  | "fleet"
  | "fleetActivity";

export type DashboardLayoutItem = {
  widgetId: DashboardWidgetId;
  span: DashboardWidgetSpan;
  height?: number;
};

export type DashboardLayoutPayload = {
  schema: "lens.projects.dashboard-layout.v1";
  layout: DashboardLayoutItem[];
};

const DASHBOARD_LAYOUT_SCHEMA = "lens.projects.dashboard-layout.v1";
const MIN_WIDGET_HEIGHT = 160;
const MAX_WIDGET_HEIGHT = 520;

export const HOME_LAYOUT: DashboardLayoutItem[] = [
  { widgetId: "actions", span: "half" },
  { widgetId: "projects", span: "half" },
  { widgetId: "fleet", span: "half" },
  { widgetId: "fleetActivity", span: "half" },
  { widgetId: "activity", span: "full" },
];

export const PROJECT_LAYOUT: DashboardLayoutItem[] = [
  { widgetId: "actions", span: "half" },
  { widgetId: "sessions", span: "half" },
  { widgetId: "fleet", span: "half" },
  { widgetId: "fleetActivity", span: "half" },
  { widgetId: "activity", span: "full" },
];

export function dashboardLayoutPayload(
  layout: DashboardLayoutItem[],
): DashboardLayoutPayload {
  return {
    schema: DASHBOARD_LAYOUT_SCHEMA,
    layout: normalizeDashboardLayout(layout, layout),
  };
}

export function normalizeDashboardLayout(
  value: unknown,
  fallback: DashboardLayoutItem[],
): DashboardLayoutItem[] {
  const byId = new Map(fallback.map((item) => [item.widgetId, item]));
  const seen = new Set<DashboardWidgetId>();
  const source = Array.isArray(value)
    ? value
    : value && typeof value === "object" && Array.isArray((value as { layout?: unknown }).layout)
      ? (value as { layout: unknown[] }).layout
      : [];
  const normalized: DashboardLayoutItem[] = [];
  for (const raw of source) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Partial<DashboardLayoutItem>;
    const widgetId = record.widgetId;
    if (!widgetId || !byId.has(widgetId) || seen.has(widgetId)) continue;
    seen.add(widgetId);
    normalized.push({
      widgetId,
      span: record.span === "full" ? "full" : "half",
      ...(typeof record.height === "number"
        ? { height: clampWidgetHeight(record.height) }
        : {}),
    });
  }
  for (const item of fallback) {
    if (!seen.has(item.widgetId)) normalized.push({ ...item });
  }
  return normalized;
}

export function moveDashboardWidget(
  layout: DashboardLayoutItem[],
  widgetId: DashboardWidgetId,
  direction: -1 | 1,
) {
  const index = layout.findIndex((item) => item.widgetId === widgetId);
  const nextIndex = index + direction;
  if (index < 0 || nextIndex < 0 || nextIndex >= layout.length) return layout;
  const next = layout.map((item) => ({ ...item }));
  const [item] = next.splice(index, 1);
  next.splice(nextIndex, 0, item);
  return next;
}

export function moveDashboardWidgetTo(
  layout: DashboardLayoutItem[],
  widgetId: DashboardWidgetId,
  targetId: DashboardWidgetId,
) {
  const sourceIndex = layout.findIndex((item) => item.widgetId === widgetId);
  const targetIndex = layout.findIndex((item) => item.widgetId === targetId);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return layout;
  const next = layout.map((item) => ({ ...item }));
  const [item] = next.splice(sourceIndex, 1);
  next.splice(sourceIndex < targetIndex ? targetIndex - 1 : targetIndex, 0, item);
  return next;
}

export function toggleDashboardWidgetSpan(
  layout: DashboardLayoutItem[],
  widgetId: DashboardWidgetId,
): DashboardLayoutItem[] {
  return layout.map((item) =>
    item.widgetId === widgetId
      ? { ...item, span: item.span === "full" ? "half" : "full" }
      : item,
  );
}

export function setDashboardWidgetHeight(
  layout: DashboardLayoutItem[],
  widgetId: DashboardWidgetId,
  height: number,
): DashboardLayoutItem[] {
  return layout.map((item) =>
    item.widgetId === widgetId
      ? { ...item, height: clampWidgetHeight(height) }
      : item,
  );
}

export function clampWidgetHeight(value: number) {
  return Math.max(MIN_WIDGET_HEIGHT, Math.min(MAX_WIDGET_HEIGHT, Math.round(value)));
}
