import { Puzzle } from "lucide-react";
import { getRegisteredExtension } from "@/stores/extensions";
import { Button } from "@/ui/design/primitives";
import type { InteropDecision, InteropDecisionState, PluginInteropCatalogEntry, PluginInteropDependency } from "@/plugin/interopTypes";

export function PluginMark({ pluginId }: { pluginId: string }) {
  const Icon = getRegisteredExtension(pluginId)?.Icon ?? Puzzle;
  return <span aria-hidden="true" className="lens-plugin-access-mark"><Icon className="lens-plugin-access-mark-glyph" /></span>;
}

export function matchesDependency(provider: PluginInteropCatalogEntry, dependency: PluginInteropDependency): boolean {
  return dependency.pluginId !== undefined
    ? dependency.pluginId === provider.pluginId
    : provider.exports.some((entry) => entry.contractId === dependency.contractId && entry.majorVersion === dependency.majorVersion);
}

const stateLabels: Record<InteropDecisionState | "unavailable", string> = {
  pending: "Pending", allow: "Allowed", deny: "Denied", revoke: "Revoked",
  unavailable: "Access unavailable",
};

export function AccessControls({ state, label, disabled = false, allowDisabled = false, onDecision }: {
  state: InteropDecisionState | "unavailable" | null;
  label: string;
  disabled?: boolean;
  allowDisabled?: boolean;
  onDecision: (decision: InteropDecision) => void;
}) {
  return <div className="lens-plugin-access-controls">
    <span className="lens-plugin-access-state" aria-live="polite">{state === null ? "Loading access…" : stateLabels[state]}</span>
    {(["allow", "deny", "revoke"] as const).map((decision) => {
      const title = decision === "allow" ? "Allow" : decision === "deny" ? "Deny" : "Revoke";
      return <Button key={decision} size="sm" variant="outline" aria-label={`${title} ${label}`}
        disabled={disabled || state === null || state === "unavailable" || state === decision || (decision === "allow" && allowDisabled)}
        onClick={() => onDecision(decision)}>{title}</Button>;
    })}
  </div>;
}

/** Host pages are bounded; reject repeated cursors rather than looping forever. */
export async function readInteropPages<T>(fetchPage: (options: { cursor?: string }) => Promise<{ items: T[]; nextCursor: string | null }>): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 256; page += 1) {
    const result = await fetchPage(cursor ? { cursor } : {});
    items.push(...result.items);
    if (!result.nextCursor) return items;
    if (seen.has(result.nextCursor)) throw new Error("Repeated plugin metadata cursor");
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new Error("Plugin metadata page limit exceeded");
}
