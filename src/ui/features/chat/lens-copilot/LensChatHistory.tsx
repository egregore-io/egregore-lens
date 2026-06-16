import type { ChatContract } from "@/ui/workbench/contracts";
import { chatContractToViewModel } from "./adapters/chatContractAdapter";
import { LensChatView } from "./components/LensChatView";

export type LensChatHistoryProps = {
  contract: ChatContract;
  surfaceId?: string;
  bottomOcclusionPx?: number;
  className?: string;
  showComposer?: boolean;
  topOcclusionPx?: number;
};

export function LensChatHistory({
  bottomOcclusionPx,
  className,
  contract,
  showComposer = true,
  surfaceId,
  topOcclusionPx,
}: LensChatHistoryProps) {
  const viewModel = chatContractToViewModel(contract, { surfaceId });
  return (
    <LensChatView
      bottomOcclusionPx={bottomOcclusionPx}
      className={className}
      showComposer={showComposer}
      topOcclusionPx={topOcclusionPx}
      viewModel={viewModel}
    />
  );
}
