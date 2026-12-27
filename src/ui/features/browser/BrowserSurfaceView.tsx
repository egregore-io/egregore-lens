import { Globe } from "lucide-react";
import { usePhoneDrawerClose } from "@/ui/workbench/layout/PhoneDrawerContext";
import type { PaneContribution, PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { BROWSER_SURFACE_ID, BROWSER_SURFACE_TITLE } from "./browserSurface";
import { browserSurfaceState } from "./browserSurfaceState";
import { DesktopBrowser } from "./DesktopBrowser";
import { PhoneBrowser } from "./PhoneBrowser";
import { useBrowserSites } from "./useBrowserSites";
import "@/ui/features/explorer/ExplorerSurface.css";
import "./browser.css";

export { PHONE_MAX_MOUNTED_IFRAMES } from "./PhoneBrowser";

export const browserPaneContribution: PaneContribution = {
  id: BROWSER_SURFACE_ID,
  kind: "native",
  title: BROWSER_SURFACE_TITLE,
  Icon: Globe,
  defaultPane: {
    active: true,
    chrome: "inspector",
    kind: "browser",
    open: true,
    order: 1,
    pinned: true,
    slot: "right",
  },
  cardinality: 1,
  headerInset: "offset",
  detachable: true,
  instanceState: browserSurfaceState,
  Render: BrowserSurface,
};

export function BrowserSurface({ contract, pane }: Partial<PaneContributionRenderProps>) {
  if (!contract) throw new Error("Browser surface requires a reconciled surface contract.");
  const paneId = pane?.id ?? contract.identity.surfaceId;
  const sites = useBrowserSites(contract, paneId);
  const closeDrawer = usePhoneDrawerClose();
  const phone = Boolean(closeDrawer) || document.documentElement.hasAttribute("data-lens-mobile");
  return phone
    ? <PhoneBrowser sites={sites} contract={contract} closeDrawer={closeDrawer ?? null} />
    : <DesktopBrowser sites={sites} contract={contract} paneId={paneId} active={pane?.active !== false} />;
}
