import type { CSSProperties, ReactNode } from "react";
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
  revealFromSkeleton?: boolean;
  exitingFallback?: ReactNode;
  /** The panel shows how this chat stood before, over rows that are still being built. */
  underStill?: boolean;
  assistantMarkdownComponents?: AssistantMarkdownComponents;
  assistantMarkdownTransform?: (content: string) => string;
};

export function LensChatView({
  assistantMarkdownComponents,
  assistantMarkdownTransform,
  bottomOcclusionPx = 0,
  className,
  exitingFallback,
  revealFromSkeleton = false,
  topOcclusionPx = 0,
  underStill = false,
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
      data-covered={underStill || (exitingFallback != null && !revealFromSkeleton) ? "" : undefined}
      data-chat-id={viewModel.chatId}
      data-transcript-reveal={revealFromSkeleton ? "true" : undefined}
      style={style}
    >
      <LensMessageView
        revealingTranscript={underStill || exitingFallback != null || revealFromSkeleton}
        underStill={underStill}
        assistantMarkdownComponents={assistantMarkdownComponents}
        assistantMarkdownTransform={assistantMarkdownTransform}
        bottomOcclusionPx={bottomOcclusionPx}
        topOcclusionPx={topOcclusionPx}
        viewModel={viewModel}
      />
      {exitingFallback ?? null}
      <LensSuggestionView viewModel={viewModel} />
    </section>
  );
}
