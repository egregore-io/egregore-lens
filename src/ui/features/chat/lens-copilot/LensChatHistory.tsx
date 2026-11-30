import type { ChatContract } from "@/ui/workbench/contracts";
import type { AssistantMarkdownComponents } from "@/ui/features/chat/rendering/xmlRenderers";
import { useChatComposerOwner } from "@/ui/features/chat/composer/composerRouting";
import { chatContractToViewModel } from "./adapters/chatContractAdapter";
import { LensChatView } from "./components/LensChatView";

export type LensChatHistoryProps = {
  contract: ChatContract;
  surfaceId?: string;
  bottomOcclusionPx?: number;
  className?: string;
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
  surfaceId,
  topOcclusionPx,
}: LensChatHistoryProps) {
  const composerInstanceId = useChatComposerOwner() ?? undefined;
  const viewModel = chatContractToViewModel(contract, {
    surfaceId,
    composerInstanceId,
  });
  return (
    <LensChatView
      assistantMarkdownComponents={assistantMarkdownComponents}
      assistantMarkdownTransform={assistantMarkdownTransform}
      bottomOcclusionPx={bottomOcclusionPx}
      className={className}
      topOcclusionPx={topOcclusionPx}
      viewModel={viewModel}
    />
  );
}
