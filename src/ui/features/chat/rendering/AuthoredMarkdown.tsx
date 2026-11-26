import { lazy, Suspense } from "react";
import type { AssistantMarkdownComponents } from "./StreamdownMarkdown";

const StreamdownMarkdown = lazy(() => import("./StreamdownMarkdown"));

const components: AssistantMarkdownComponents = {
  img({ alt }) {
    return alt ? <span className="lens-task-text-image">{alt}</span> : null;
  },
};

/** Completed board and discussion text shares the chat renderer and its reference scope. */
export function AuthoredMarkdown({ content, allowBreakTags = false, relativeLinksAsText = false }: { content: string; allowBreakTags?: boolean; relativeLinksAsText?: boolean }) {
  return (
    <Suspense fallback={content}>
      <StreamdownMarkdown
        content={content}
        components={components}
        htmlAsText={allowBreakTags ? "allow-br" : true}
        relativeLinksAsText={relativeLinksAsText}
        mode="static"
        parseIncompleteMarkdown={false}
      />
    </Suspense>
  );
}
