import type { TerminalPaneBinding } from "@/ui/workbench/protocol/terminalBinding";
import type { TerminalProvider } from "@/ui/terminal/provider/terminalProviderRegistry";

export type TerminalPlanePlacement = Readonly<{
  title?: string;
  placement?: "tab" | "split";
}>;

/**
 * Plugin-facing terminal capability (Option A). A plugin with the `kernel:terminal` capability
 * registers a provider for its own namespace and opens a terminal pane bound to an opaque
 * endpoint. Core never enumerates provider ids and never reads endpoint contents.
 */
export type TerminalPlaneContract = {
  registerProvider(providerId: string, provider: TerminalProvider): () => void;
  open(binding: TerminalPaneBinding, placement?: TerminalPlanePlacement): void;
};
