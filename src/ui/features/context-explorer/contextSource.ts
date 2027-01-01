import { egregoreChatEnabled } from "@/lib/buildFeatures";

export type ContextSource = "analytics" | "egregore";

export const CONTEXT_EXPLORER_SOURCE_KEY = "lens.contextExplorer.source";

/** A stored old source is ignored while the switch is off; Analytics is the fallback. */
export function resolveContextExplorerSource(stored: string | null | undefined): ContextSource {
  return egregoreChatEnabled && stored === "egregore" ? "egregore" : "analytics";
}
