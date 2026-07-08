import { SquareTerminal } from "lucide-react";
import type { PaneContribution } from "@/ui/workbench/protocol";
import { registerPaneContribution } from "@/ui/workbench/protocol";
import { TerminalPane } from "./TerminalPane";

/**
 * Native `terminal` surface. The contribution id matches
 * `SURFACE_TO_PANE_CONTRIBUTION.terminal`. Registering it here makes `TerminalPane` — and
 * therefore the Ghostty WASM adapter — reachable from the app entry, so the production build
 * emits the engine asset.
 */
export const terminalPaneContribution: PaneContribution = {
  id: "terminal",
  kind: "native",
  title: "Terminal",
  Icon: SquareTerminal,
  Render: ({ pane }) => <TerminalPane pane={pane} />,
};

export function registerTerminalPane(): void {
  registerPaneContribution(terminalPaneContribution);
}
