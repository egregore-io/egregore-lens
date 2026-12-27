import { createElement, lazy, Suspense } from "react";
import { Globe } from "lucide-react";
import { registerPaneContribution, type PaneContribution } from "@/ui/workbench/protocol";
import { BROWSER_SURFACE_ID, BROWSER_SURFACE_TITLE } from "./browserSurface";
import { browserSurfaceState } from "./browserSurfaceState";

const LazyBrowserSurface = lazy(() =>
  import("./BrowserSurfaceView").then((m) => ({ default: m.BrowserSurface })),
);

const lazyBrowserPaneContribution: PaneContribution = {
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
  Render: (props) => createElement(Suspense, { fallback: null }, createElement(LazyBrowserSurface, props)),
};

let registered = false;

export function registerBrowserPane(): void {
  if (registered) return;
  registered = true;
  registerPaneContribution(lazyBrowserPaneContribution);
}
