import { AssistantMarkdown } from "./xmlRenderers";

export function UnknownXmlTurn({
  content,
  layoutWidth,
}: {
  content: string;
  layoutWidth?: number;
}) {
  return (
    <div className="lens-chat-turn lens-chat-turn-unknown-xml group flex w-full min-w-0 justify-center">
      <div className="max-w-[min(76%,46rem)] rounded-xl border border-white/15 bg-white/[0.04] px-4 py-3 text-sm leading-6 text-foreground/85">
        <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
      </div>
    </div>
  );
}
