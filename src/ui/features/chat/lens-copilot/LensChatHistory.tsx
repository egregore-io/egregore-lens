import type { ChatContract } from "@/ui/workbench/contracts";
import type { AssistantMarkdownComponents } from "@/ui/features/chat/rendering/xmlRenderers";
import { chatContractToViewModel } from "./adapters/chatContractAdapter";
import { LensChatView } from "./components/LensChatView";

export type LensChatHistoryProps = {
  contract: ChatContract;
  surfaceId?: string;
  bottomOcclusionPx?: number;
  className?: string;
  showComposer?: boolean;
  topOcclusionPx?: number;
  assistantMarkdownComponents?: AssistantMarkdownComponents;
  assistantMarkdownTransform?: (content: string) => string;
};

export function LensChatHistory({
  assistantMarkdownComponents,
  assistantMarkdownTransform,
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
      assistantMarkdownComponents={assistantMarkdownComponents}
      assistantMarkdownTransform={assistantMarkdownTransform}
      bottomOcclusionPx={bottomOcclusionPx}
      className={className}
      showComposer={showComposer}
      topOcclusionPx={topOcclusionPx}
      viewModel={viewModel}
    />
  );
}
