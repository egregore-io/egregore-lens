import { SurfacePending } from "@/ui/design/primitives/display/SurfacePending";
import { lazy, Suspense } from "react";
import { SquareTerminal } from "lucide-react";
import type { PaneContribution } from "@/ui/workbench/protocol";
import { registerPaneContribution } from "@/ui/workbench/protocol";
import {
  createElectronTerminalProvider,
  LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
} from "./provider/electronTerminalProvider";
import { registerTerminalProvider } from "./provider/terminalProviderRegistry";

const LazyTerminalPane = lazy(() =>
  import("./TerminalPane").then((m) => ({ default: m.TerminalPane })),
);

/**
 * Native `terminal` surface. The contribution id matches
 * `SURFACE_TO_PANE_CONTRIBUTION.terminal`. Keeping the dynamic import reachable
 * from the app entry ensures the production build still emits the Ghostty WASM
 * engine asset while keeping it out of the initial startup chunk.
 */
export const terminalPaneContribution: PaneContribution = {
  id: "terminal",
  kind: "native",
  title: "Terminal",
  Icon: SquareTerminal,
  headerInset: "offset",
  detachable: true,
  Render: ({ pane }) => (
    <Suspense fallback={<SurfacePending />}>
      <LazyTerminalPane pane={pane} />
    </Suspense>
  ),
};

export function registerTerminalPane(): void {
  registerPaneContribution(terminalPaneContribution);
  try {
    registerTerminalProvider(
      LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      createElectronTerminalProvider(),
    );
  } catch (error) {
    if (!String(error).includes("Terminal provider already registered")) {
      throw error;
    }
  }
}
