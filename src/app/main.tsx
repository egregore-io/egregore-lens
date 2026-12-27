import React from "react";
import ReactDOM from "react-dom/client";
// layer-order.css MUST be the first stylesheet in the bundle — before App's
// transitive feature-shard imports — so the cascade layer order is declared
// before any @layer rule fixes its own position. See layer-order.css.
import "./layer-order.css";
import App from "./App";
import "./styles.css";
import { installInteractionLogging } from "@/lib/interactionLog";
import { installPressDiagnostics } from "@/lib/pressDiagnostics";
import { installPageClicks } from "@/lib/pageClicks";
import "@/lib/pageClicks.css";
import { endPaneTabDrag, isPaneTabDragActive } from "@/ui/workbench/layout/paneTabStripModel";
import {
  clearFloatingDrags, clearPanelDrags, isFloatingDragActive, isPanelDragActive,
} from "@/ui/workbench/routing/panelDragSignals";
import { installRendererLogging } from "@/lib/rendererLog";
import { installResponsivenessObserver } from "@/lib/responsivenessObserver";
import { currentWindowId, isPopoutWindowId } from "@/stores/workbench/windows/osWindows";
import { OpeningHost } from "@/ui/workbench/surfaces/Opening";
import { beginFirstChatBoot } from "@/ui/workbench/surfaces/firstChatIntro";

const mainWindow = !isPopoutWindowId(currentWindowId());
const opening = mainWindow && (!window.lensElectron || window.lensElectron.initialAppLoad)
  ? beginFirstChatBoot(!!window.lensElectron) : null;
installRendererLogging();
installInteractionLogging();
const stopPressDiagnostics = installPressDiagnostics(mainWindow ? "main" : "popout", isPaneTabDragActive);
// After the diagnostics: they name a drag that is still marked before it is cleared.
const stopPageClicks = installPageClicks(mainWindow ? "main" : "popout", [
  { name: "resize", active: isPanelDragActive, clear: clearPanelDrags },
  { name: "floating", active: isFloatingDragActive, clear: clearFloatingDrags },
  { name: "tab", active: isPaneTabDragActive, clear: endPaneTabDrag, native: true },
]);
import.meta.hot?.dispose(() => { stopPressDiagnostics(); stopPageClicks(); });
installResponsivenessObserver();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
    {mainWindow && window.lensElectron && <OpeningHost initial={opening} />}
  </React.StrictMode>,
);
