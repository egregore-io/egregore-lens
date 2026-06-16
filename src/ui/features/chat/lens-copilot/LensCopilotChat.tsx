import type { ChatContract } from "@/ui/workbench/contracts";
import { chatContractToViewModel } from "./adapters/chatContractAdapter";
import { LensChatView } from "./components/LensChatView";

export type LensCopilotChatProps = {
  contract: ChatContract;
  surfaceId?: string;
  bottomOcclusionPx?: number;
  className?: string;
  showComposer?: boolean;
  topOcclusionPx?: number;
};

export function LensCopilotChat({
  bottomOcclusionPx,
  className,
  contract,
  showComposer = true,
  surfaceId,
  topOcclusionPx,
}: LensCopilotChatProps) {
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
