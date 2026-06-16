import type { ToolCallChip } from "@/lib/types";
import { createLensRenderRegistry, type LensRenderRegistry } from "../registry/LensRenderRegistry";

export type LensToolCallsViewProps = {
  calls: ToolCallChip[];
  registry?: LensRenderRegistry;
};

export function LensToolCallsView({
  calls,
  registry = createLensRenderRegistry(),
}: LensToolCallsViewProps) {
  if (calls.length === 0) return null;
  return (
    <div className="lens-copilot__tools">
      {calls.map((call) => (
        <div key={call.id} className="lens-copilot__tool">
          {registry.renderToolCall(call)}
        </div>
      ))}
    </div>
  );
}
