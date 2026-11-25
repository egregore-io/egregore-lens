import { useMemo } from "react";
import { useOpenExtensionSurface } from "@/stores/extensions/extensionStore";
import type { AssistantMarkdownComponents } from "@/ui/features/chat/rendering/xmlRenderers";
import {
  markdownWithWikiLinks,
  normalizeWikiTarget,
} from "@/ui/extensions/project-wiki/projectWikiModel";

export type ConciergeWikiMarkdown = {
  assistantMarkdownComponents?: AssistantMarkdownComponents;
  assistantMarkdownTransform?: (content: string) => string;
};

export function useConciergeWikiMarkdown(
  projectId: string | null | undefined,
): ConciergeWikiMarkdown {
  const openExtensionSurface = useOpenExtensionSurface();
  return useMemo(() => {
    if (!projectId) return {};
    const components: AssistantMarkdownComponents = {
      a({ href, title, children }) {
        const target = wikiHrefTarget(href);
        if (!target) {
          // The author's own link, with its own title.
          return <a href={href} title={title}>{children}</a>;
        }
        return (
          <button
            className="lens-chat-wiki-link"
            type="button"
            title="Open document"
            onClick={() => {
              openExtensionSurface(
                "lens.projects",
                "project-wiki",
                { projectId, kind: "plans", slug: target },
                { chrome: "inspector", slot: "right", title: "Documents" },
              );
            }}
          >
            {children}
          </button>
        );
      },
    };
    return {
      assistantMarkdownComponents: components,
      assistantMarkdownTransform: markdownWithWikiLinks,
    };
  }, [openExtensionSurface, projectId]);
}

function wikiHrefTarget(href?: string): string {
  if (!href?.startsWith("lens-wiki:")) return "";
  return normalizeWikiTarget(decodeURIComponent(href.slice("lens-wiki:".length)));
}
