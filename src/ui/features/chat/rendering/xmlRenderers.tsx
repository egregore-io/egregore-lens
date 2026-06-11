import { useState } from "react";
import { ChevronRight, Eye, Minus } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import {
  Button,
  IconButton,
} from "@/ui/design/primitives";

const NATIVE_XML_VIRTUALIZE_STYLE = {
  contentVisibility: "auto" as const,
  containIntrinsicSize: "240px",
};

export function InternalThoughtTurn({
  collapseThoughtBodies = false,
  collapsedCount = 1,
  layoutWidth,
  notice,
  tagName = "internal_thoughts",
  title = "Overseer thought",
  thoughts,
}: {
  collapseThoughtBodies?: boolean;
  collapsedCount?: number;
  layoutWidth?: number;
  notice: string | null;
  tagName?: string;
  title?: string;
  thoughts: string[];
}) {
  const [minimized, setMinimized] = useState(!collapseThoughtBodies && collapsedCount > 1);
  const visibleThoughts = thoughts.length > 0 ? thoughts : ["Reviewed the worker context."];
  if (minimized) {
    return (
      <div
        className="lens-chat-turn lens-chat-turn-internal lens-render-turn"
        data-align="end"
      >
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="lens-render-pill"
          data-tone="amber"
          onClick={() => setMinimized(false)}
          title="Show overseer thought"
        >
          <Eye className="lens-render-icon-sm" />
          <span className="lens-render-pill-label">Overseer</span>
          <span className="lens-render-pill-hint">watched</span>
          <ChevronRight className="lens-render-icon-xs" />
        </Button>
      </div>
    );
  }

  return (
    <div
      className="lens-chat-turn lens-chat-turn-internal lens-render-turn"
      data-align="center"
    >
      <div className="lens-render-overseer-bubble">
        <div className="lens-render-overseer-head u-row u-gap-2">
          <div className="u-row u-flex-1 u-gap-2">
            <span className="lens-render-overseer-glyph">
              <Eye className="lens-render-icon-xs" />
            </span>
            <span>{title}</span>
          </div>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            className="lens-render-min-btn"
            data-tone="amber"
            onClick={() => setMinimized(true)}
            title="Minimize overseer thought"
          >
            <Minus className="lens-render-icon-sm" />
          </IconButton>
        </div>
        <div className="lens-render-overseer-body">
          {visibleThoughts.map((thought, index) => (
            <details
              key={`${index}:${thought.slice(0, 48)}`}
              className="lens-render-thought-fold"
              open
            >
              <summary className="lens-render-fold-summary">
                <ChevronRight className="lens-render-fold-chevron" />
                <span>{visibleThoughts.length > 1 ? `thought ${index + 1}` : "thought"}</span>
                <span className="lens-render-fold-meta">
                  {thought.length.toLocaleString()} chars
                </span>
              </summary>
              <div className="lens-render-thought-content">
                <div className="lens-render-tag lens-render-tag-open">
                  &lt;{tagName}&gt;
                </div>
                {collapseThoughtBodies ? (
                  <div style={NATIVE_XML_VIRTUALIZE_STYLE}>
                    <XmlishFoldedContent
                      content={thought}
                      layoutWidth={layoutWidth}
                      tone="amber"
                    />
                  </div>
                ) : (
                  <div
                    className="markdown-body u-min-w-0 lens-render-md"
                    style={NATIVE_XML_VIRTUALIZE_STYLE}
                  >
                    <AssistantMarkdown content={thought} layoutWidth={layoutWidth} />
                  </div>
                )}
                <div className="lens-render-tag lens-render-tag-close">
                  &lt;/{tagName}&gt;
                </div>
              </div>
            </details>
          ))}
        </div>
        {notice ? (
          <div className="lens-render-overseer-notice">{notice}</div>
        ) : null}
      </div>
    </div>
  );
}

export function InternalThoughtXmlTurn({
  content,
  layoutWidth,
}: {
  content: string;
  layoutWidth?: number;
}) {
  const parsed = parseInternalThought(content);
  if (!parsed) {
    return null;
  }
  return (
    <InternalThoughtTurn
      collapsedCount={parsed.collapsedCount}
      layoutWidth={layoutWidth}
      thoughts={parsed.thoughts}
      notice={parsed.notice}
    />
  );
}

interface XmlishSection {
  kind: "tag" | "text";
  label: string;
  attrs?: string;
  text: string;
}

export function XmlishFoldedContent({
  content,
  depth = 0,
  layoutWidth,
  tone,
}: {
  content: string;
  depth?: number;
  layoutWidth?: number;
  tone: "amber" | "sky";
}) {
  const sections = splitXmlishSections(content);
  if (sections.length === 0) {
    return (
      <div
        className="markdown-body u-min-w-0 lens-render-md"
        data-tone={tone}
        style={NATIVE_XML_VIRTUALIZE_STYLE}
      >
        <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
      </div>
    );
  }

  return (
    <div className="lens-render-xml-stack">
      {sections.map((section, index) =>
        section.kind === "text" ? (
          <div
            key={`text-${index}`}
            className="markdown-body u-min-w-0 lens-render-md"
            data-tone={tone}
            style={NATIVE_XML_VIRTUALIZE_STYLE}
          >
            <AssistantMarkdown content={section.text} layoutWidth={layoutWidth} />
          </div>
        ) : (
          <XmlishFoldedSection
            key={`${section.label}-${index}`}
            depth={depth}
            layoutWidth={layoutWidth}
            section={section}
            tone={tone}
          />
        ),
      )}
    </div>
  );
}

function XmlishFoldedSection({
  depth,
  layoutWidth,
  section,
  tone,
}: {
  depth: number;
  layoutWidth?: number;
  section: XmlishSection;
  tone: "amber" | "sky";
}) {
  const [open, setOpen] = useState(depth === 0);
  const children = open && depth < 5 ? splitXmlishSections(section.text) : [];
  const hasChildren = children.length > 0;

  return (
    <details
      className="lens-render-xml-fold"
      data-tone={tone}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="lens-render-xml-summary">
        <ChevronRight className="lens-render-xml-chevron" />
        <span className="lens-render-xml-name">
          &lt;{section.label}&gt;
        </span>
        {section.attrs ? (
          <span className="u-min-w-0 u-truncate lens-render-xml-attrs">
            {section.attrs.trim()}
          </span>
        ) : null}
        <span className="u-shrink-0 lens-render-fold-meta">
          {section.text.length.toLocaleString()} chars
        </span>
      </summary>
      {open ? (
        <div className="lens-render-xml-body" style={NATIVE_XML_VIRTUALIZE_STYLE}>
          {hasChildren ? (
            <XmlishFoldedContent
              content={section.text}
              depth={depth + 1}
              layoutWidth={layoutWidth}
              tone={tone}
            />
          ) : (
            <div
              className="markdown-body u-min-w-0 lens-render-md"
              data-tone={tone}
              style={NATIVE_XML_VIRTUALIZE_STYLE}
            >
              <AssistantMarkdown content={section.text.trim()} layoutWidth={layoutWidth} />
            </div>
          )}
        </div>
      ) : null}
    </details>
  );
}

function splitXmlishSections(text: string): XmlishSection[] {
  const source = text.trim();
  if (!source) return [];
  const tagPattern = /<([A-Za-z][\w:-]*)(\s[^>]*)?>([\s\S]*?)<\/\1>/g;
  const sections: XmlishSection[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(source)) !== null) {
    const [raw, tag, attrs = "", body] = match;
    const before = source.slice(lastIndex, match.index).trim();
    if (before) {
      sections.push({ kind: "text", label: "text", text: before });
    }
    sections.push({
      kind: "tag",
      label: tag,
      attrs,
      text: body,
    });
    lastIndex = match.index + raw.length;
  }
  const after = source.slice(lastIndex).trim();
  if (after) {
    sections.push({ kind: "text", label: "text", text: after });
  }
  if (sections.length === 1 && sections[0]?.kind === "text") return [];
  return sections;
}

export function parseInternalThought(
  content: string,
): { thoughts: string[]; notice: string | null; collapsedCount: number } | null {
  if (!/<internal_thoughts?(?:\s[^>]*)?>/i.test(content)) {
    return null;
  }
  const thoughts = matchXmlBlocks(content, "internal_thought")
    .map((thought) => decodeXmlEntities(thought.trim()))
    .filter(Boolean);
  if (thoughts.length === 0) {
    const thought =
      matchXmlBlock(content, "internal_thoughts") ??
      matchXmlBlock(content, "internal_thought") ??
      "";
    if (!thought.trim()) return null;
    thoughts.push(decodeXmlEntities(thought.trim()));
  }
  return {
    thoughts,
    notice: decodeXmlEntities(matchXmlBlock(content, "notification")?.trim() ?? "") || null,
    collapsedCount: parseCollapsedThoughtCount(content),
  };
}

export function parseIntrospectiveThought(
  content: string,
): { thoughts: string[]; notice: string | null; collapsedCount: number } | null {
  if (!/<introspective-thoughts?(?:\s[^>]*)?>/i.test(content)) {
    return null;
  }
  const thoughts = matchXmlBlocks(content, "introspective-thought")
    .map((thought) => decodeXmlEntities(thought.trim()))
    .filter(Boolean);
  if (thoughts.length === 0) {
    const thought =
      matchXmlBlock(content, "introspective-thoughts") ??
      matchXmlBlock(content, "introspective-thought") ??
      "";
    if (!thought.trim()) return null;
    thoughts.push(decodeXmlEntities(thought.trim()));
  }
  return {
    thoughts,
    notice: decodeXmlEntities(matchXmlBlock(content, "notification")?.trim() ?? "") || null,
    collapsedCount: parseCollapsedThoughtCount(content),
  };
}

function parseCollapsedThoughtCount(content: string): number {
  const match =
    /<(?:internal|introspective)[_-]thoughts?(?:\s[^>]*)?\scollapsed_count=["']?(\d+)["']?/i.exec(
      content,
    );
  if (!match?.[1]) return 1;
  const count = Number(match[1]);
  return Number.isFinite(count) && count > 1 ? Math.trunc(count) : 1;
}

function matchXmlBlock(content: string, tag: string): string | null {
  const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  return pattern.exec(content)?.[1] ?? null;
}

function matchXmlBlocks(content: string, tag: string): string[] {
  const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "gi");
  return Array.from(content.matchAll(pattern), (match) => match[1] ?? "");
}

export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'");
}

export function AssistantMarkdown({
  content,
  layoutWidth: _layoutWidth,
}: {
  content: string;
  layoutWidth?: number;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[rehypeHighlight]}
    >
      {content}
    </ReactMarkdown>
  );
}
