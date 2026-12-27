import { lazy, Suspense, useState } from "react";
import type { AssistantMarkdownComponents } from "./StreamdownMarkdown";

let loaded: (typeof import("./StreamdownMarkdown"))["default"] | null = null;
/** For a view that shows such text: once this is done, the text is there in its first picture. */
export const loadAuthoredMarkdown = async () => {
  const module = await import("./StreamdownMarkdown");
  loaded = module.default;
  return module;
};
const LaterMarkdown = lazy(loadAuthoredMarkdown);

const components: AssistantMarkdownComponents = {
  img({ alt }) {
    return alt ? <span className="lens-task-text-image">{alt}</span> : null;
  },
};

/** Completed board and discussion text shares the chat renderer and its reference scope. */
export function AuthoredMarkdown({ content, allowBreakTags = false, relativeLinksAsText = false, referencesAsText = false }: { content: string; allowBreakTags?: boolean; relativeLinksAsText?: boolean; referencesAsText?: boolean }) {
  const [StreamdownMarkdown] = useState(() => loaded ?? LaterMarkdown);
  return (
    <Suspense fallback={content}>
      <StreamdownMarkdown
        content={content}
        components={components}
        htmlAsText={allowBreakTags ? "allow-br" : true}
        relativeLinksAsText={relativeLinksAsText}
        referencesAsText={referencesAsText}
        mode="static"
        parseIncompleteMarkdown={false}
      />
    </Suspense>
  );
}
