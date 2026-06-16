import type { ToolCallChip } from "@/lib/types";
import { ToolCallGroupRow } from "@/ui/features/chat/rows/ToolCallGroupRow";

export type LensToolCallsViewProps = {
  calls: ToolCallChip[];
};

export function LensToolCallsView({ calls }: LensToolCallsViewProps) {
  if (calls.length === 0) return null;
  return (
    <ToolCallGroupRow
      calls={calls}
      open
      openCalls={new Set(calls.map((call) => call.id))}
      rawCalls={new Set()}
      onOpenChange={() => {}}
      onCallOpenChange={() => {}}
      onCallRawChange={() => {}}
    />
  );
}
