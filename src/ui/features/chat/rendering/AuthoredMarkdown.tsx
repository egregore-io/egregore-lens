import { lazy, Suspense } from "react";
import type { AssistantMarkdownComponents } from "./StreamdownMarkdown";

const StreamdownMarkdown = lazy(() => import("./StreamdownMarkdown"));

const components: AssistantMarkdownComponents = {
  img({ alt }) {
    return alt ? <span className="lens-task-text-image">{alt}</span> : null;
  },
};

/** Completed board and discussion text shares the chat renderer and its reference scope. */
export function AuthoredMarkdown({ content, allowBreakTags = false }: { content: string; allowBreakTags?: boolean }) {
  return (
    <Suspense fallback={content}>
      <StreamdownMarkdown
        content={content}
        components={components}
        htmlAsText={allowBreakTags ? "allow-br" : true}
        mode="static"
        parseIncompleteMarkdown={false}
      />
    </Suspense>
  );
}
