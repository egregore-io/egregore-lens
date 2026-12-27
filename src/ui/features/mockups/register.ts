import { createElement, lazy, Suspense } from "react";
import { LayoutTemplate } from "lucide-react";
import { registerPaneContribution, type PaneContribution } from "@/ui/workbench/protocol";
import { MOCKUPS_SURFACE_ID, MOCKUPS_SURFACE_TITLE } from "./mockupsSurface";
import { mockupsSurfaceState } from "./mockupsSurfaceState";

const LazyMockupsSurface = lazy(() =>
  import("./MockupsSurfaceView").then((m) => ({ default: m.MockupsSurface })),
);

// Opened only by opening a mock-up (C47 P2): there is deliberately no
// New pane picker contribution for this pane.
export const mockupsPaneContribution: PaneContribution = {
  id: MOCKUPS_SURFACE_ID,
  kind: "native",
  title: MOCKUPS_SURFACE_TITLE,
  Icon: LayoutTemplate,
  // Not part of any default layout: the pane appears only when a mock-up is opened.
  defaultPane: {
    active: false,
    chrome: "inspector",
    kind: "mockups",
    open: false,
    order: 2,
    pinned: true,
    slot: "right",
  },
  cardinality: 1,
  headerInset: "offset",
  detachable: true,
  instanceState: mockupsSurfaceState,
  Render: (props) => createElement(Suspense, { fallback: null }, createElement(LazyMockupsSurface, props)),
};

let registered = false;

export function registerMockupsPane(): void {
  if (registered) return;
  registered = true;
  registerPaneContribution(mockupsPaneContribution);
}
