import type { CSSProperties } from "react";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import type { AssistantMarkdownComponents } from "@/ui/features/chat/rendering/xmlRenderers";
import { LensMessageView } from "./LensMessageView";
import { LensSuggestionView } from "./LensSuggestionView";
import "../styles/lens-copilot.css";

export type LensChatViewProps = {
  viewModel: LensChatViewModel;
  bottomOcclusionPx?: number;
  className?: string;
  topOcclusionPx?: number;
  assistantMarkdownComponents?: AssistantMarkdownComponents;
  assistantMarkdownTransform?: (content: string) => string;
};

export function LensChatView({
  assistantMarkdownComponents,
  assistantMarkdownTransform,
  bottomOcclusionPx = 0,
  className,
  topOcclusionPx = 0,
  viewModel,
}: LensChatViewProps) {
  const style = {
    "--lens-copilot-bottom-occlusion": `${Math.max(0, Math.ceil(bottomOcclusionPx))}px`,
    "--lens-copilot-top-occlusion": `${Math.max(0, Math.ceil(topOcclusionPx))}px`,
  } as CSSProperties;
  return (
    <section
      className={["lens-copilot", className].filter(Boolean).join(" ")}
      data-lens-copilot
      data-chat-id={viewModel.chatId}
      style={style}
    >
      <LensMessageView
        assistantMarkdownComponents={assistantMarkdownComponents}
        assistantMarkdownTransform={assistantMarkdownTransform}
        bottomOcclusionPx={bottomOcclusionPx}
        topOcclusionPx={topOcclusionPx}
        viewModel={viewModel}
      />
      <LensSuggestionView viewModel={viewModel} />
    </section>
  );
}
