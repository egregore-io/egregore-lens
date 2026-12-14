// The Control Center's own view in Back/Forward (C-005): its tab and, on the
// Nerve Center tab, the section open (C-018) and the page shown. Overview with no page is the default view
// and has no sub-view (extensionSubView.ts: the default is always "none").
import type { ExtensionSubView } from "@/ui/extensions/host";
import type { ProjectWikiKind } from "../project-wiki/projectWikiModel";
import { PROJECT_DASHBOARD_TABS, type ActiveProjectDashboardTab } from "./projectDashboardTabs";

export const PROJECTS_DASHBOARD_SURFACE_ID = "projects-dashboard";

export type DashboardPlace = Readonly<{
  tab: ActiveProjectDashboardTab;
  page: Readonly<{ kind: ProjectWikiKind; slug: string }> | null;
  /** The Nerve Center section open in the tab (null or absent: the home). */
  section?: string | null;
  taskId?: string;
  threadId?: string;
}>;

const KINDS: readonly ProjectWikiKind[] = ["plans", "docs", "reports"];

export function dashboardSubView(place: DashboardPlace): ExtensionSubView | null {
  if (place.tab === "action-board" && place.taskId) {
    return { tab: place.tab, taskId: place.taskId, ...(place.threadId ? { threadId: place.threadId } : {}) };
  }
  const page = place.tab === "nerve-center" && place.page ? `${place.page.kind}:${place.page.slug}` : null;
  const section = place.tab === "nerve-center" && place.section ? place.section : null;
  if (place.tab === "overview" && !page) return null;
  return { tab: place.tab, ...(section ? { section } : {}), ...(page ? { page } : {}) };
}

export function dashboardPlaceFromSubView(subView: ExtensionSubView | null): DashboardPlace {
  const tab = subView?.tab;
  const validTab =
    typeof tab === "string" &&
    (tab === "statistics" || tab === "reports" || (PROJECT_DASHBOARD_TABS as readonly string[]).includes(tab) || tab.startsWith("integration:"))
      ? (tab as ActiveProjectDashboardTab)
      : "overview";
  if (validTab === "action-board" && typeof subView?.taskId === "string" && subView.taskId.trim()) {
    return { tab: validTab, page: null, taskId: subView.taskId,
      ...(typeof subView.threadId === "string" && subView.threadId.trim() ? { threadId: subView.threadId } : {}) };
  }
  const raw = typeof subView?.page === "string" ? subView.page : "";
  const at = raw.indexOf(":");
  const kind = raw.slice(0, at) as ProjectWikiKind;
  const slug = raw.slice(at + 1);
  const page = validTab === "nerve-center" && at > 0 && KINDS.includes(kind) && slug ? { kind, slug } : null;
  const rawSection = typeof subView?.section === "string" ? subView.section.trim() : "";
  const section = validTab === "nerve-center" && rawSection ? rawSection : null;
  return { tab: validTab, page, ...(section ? { section } : {}) };
}
