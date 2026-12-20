import { memo, useCallback, useMemo, useRef } from "react";
import type { ChatContract } from "@/ui/workbench/contracts";
import type { AssistantMarkdownComponents } from "@/ui/features/chat/rendering/xmlRenderers";
import { useChatComposerOwner } from "@/ui/features/chat/composer/composerRouting";
import {
  ChatImageGalleryContext,
  chatGalleryImagesFromRows,
} from "@/ui/features/chat/attachments/chatGalleryImages";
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

export const LensChatHistory = memo(function LensChatHistory({
  assistantMarkdownComponents,
  assistantMarkdownTransform,
  bottomOcclusionPx,
  className,
  contract,
  surfaceId,
  topOcclusionPx,
}: LensChatHistoryProps) {
  const composerInstanceId = useChatComposerOwner() ?? undefined;
  const viewModel = useMemo(
    () =>
      chatContractToViewModel(contract, {
        surfaceId,
        composerInstanceId,
      }),
    [contract, surfaceId, composerInstanceId],
  );
  // T-1619: a thumbnail steps through the whole conversation's images, read
  // from the rows at click time (long chats only mount the visible rows).
  const rowsRef = useRef(viewModel.rows);
  rowsRef.current = viewModel.rows;
  const conversationImages = useCallback(() => chatGalleryImagesFromRows(rowsRef.current), []);
  return (
    <ChatImageGalleryContext.Provider value={conversationImages}>
      <LensChatView
        assistantMarkdownComponents={assistantMarkdownComponents}
        assistantMarkdownTransform={assistantMarkdownTransform}
        bottomOcclusionPx={bottomOcclusionPx}
        className={className}
        topOcclusionPx={topOcclusionPx}
        viewModel={viewModel}
      />
    </ChatImageGalleryContext.Provider>
  );
});
