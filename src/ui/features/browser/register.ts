import { registerPaneContribution } from "@/ui/workbench/protocol";
import { browserPaneContribution } from "./BrowserSurface";

let registered = false;

export function registerBrowserPane(): void {
  if (registered) return;
  registered = true;
  registerPaneContribution(browserPaneContribution);
}
