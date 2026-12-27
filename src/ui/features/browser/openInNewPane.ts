import { paneSplittingEnabled } from "@/lib/buildFeatures";
import type { BrowserTab } from "@/ui/features/explorer/browserTabs";
import type { SurfaceContract } from "@/ui/workbench/contracts";
import { BROWSER_SURFACE_ID } from "./browserSurface";

export const NEW_PANE_LABEL = paneSplittingEnabled ? "Open in a new pane" : "Open in a tab of its own";

/** Shows the site also in a pane of its own, or says that there is no room for one. */
export function openInNewPane(tab: BrowserTab, contract: SurfaceContract): boolean {
  if (contract.capabilities.layout.available !== true) return false;
  contract.capabilities.layout.openSurface({
    kind: BROWSER_SURFACE_ID,
    title: tab.title,
    placement: "split",
    regionAffinity: "right",
    params: {
      tabs: [tab],
      activeTabId: tab.id,
    },
  });
  return true;
}
