import type { ReactNode } from "react";
import type { ToolCallChip } from "@/lib/types";

export type LensToolRendererInput = {
  call: ToolCallChip;
};

export type LensToolRenderer = (input: LensToolRendererInput) => ReactNode;

export type LensRenderRegistry = {
  renderToolCall(call: ToolCallChip): ReactNode;
};

export function createLensRenderRegistry(input: {
  toolRenderers?: Record<string, LensToolRenderer>;
} = {}): LensRenderRegistry {
  return {
    renderToolCall(call) {
      const renderer = input.toolRenderers?.[call.name] ?? defaultToolRenderer;
      return renderer({ call });
    },
  };
}

function defaultToolRenderer({ call }: LensToolRendererInput) {
  return (
    <div className="lens-copilot-tool" data-tool-status={call.status}>
      <span className="lens-copilot-tool__name">{call.name}</span>
      <span className="lens-copilot-tool__status">{call.status}</span>
    </div>
  );
}
