// The Control Center's own view in Back/Forward (C-005): its tab and, on the
// Nerve Center tab, the page shown. Overview with no page is the default view
// and has no sub-view (extensionSubView.ts: the default is always "none").
import type { ExtensionSubView } from "@/stores/workbench/navigation/extensionSubView";
import type { ProjectWikiKind } from "../project-wiki/projectWikiModel";
import { PROJECT_DASHBOARD_TABS, type ActiveProjectDashboardTab } from "./projectDashboardTabs";

export const PROJECTS_DASHBOARD_SURFACE_ID = "projects-dashboard";

export type DashboardPlace = Readonly<{
  tab: ActiveProjectDashboardTab;
  page: Readonly<{ kind: ProjectWikiKind; slug: string }> | null;
}>;

const KINDS: readonly ProjectWikiKind[] = ["plans", "docs", "reports"];

export function dashboardSubView(place: DashboardPlace): ExtensionSubView | null {
  const page = place.tab === "nerve-center" && place.page ? `${place.page.kind}:${place.page.slug}` : null;
  if (place.tab === "overview" && !page) return null;
  return { tab: place.tab, ...(page ? { page } : {}) };
}

export function dashboardPlaceFromSubView(subView: ExtensionSubView | null): DashboardPlace {
  const tab = subView?.tab;
  const validTab =
    typeof tab === "string" &&
    ((PROJECT_DASHBOARD_TABS as readonly string[]).includes(tab) || tab.startsWith("integration:"))
      ? (tab as ActiveProjectDashboardTab)
      : "overview";
  const raw = typeof subView?.page === "string" ? subView.page : "";
  const at = raw.indexOf(":");
  const kind = raw.slice(0, at) as ProjectWikiKind;
  const slug = raw.slice(at + 1);
  const page = validTab === "nerve-center" && at > 0 && KINDS.includes(kind) && slug ? { kind, slug } : null;
  return { tab: validTab, page };
}
