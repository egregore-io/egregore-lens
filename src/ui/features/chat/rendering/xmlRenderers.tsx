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
      <div className="lens-chat-turn lens-chat-turn-internal flex w-full min-w-0 justify-end">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="inline-flex h-8 max-w-full items-center gap-2 rounded-full border border-amber-400/25 bg-amber-400/5 px-3 text-xs text-amber-100 shadow-sm transition hover:border-amber-300/60"
          onClick={() => setMinimized(false)}
          title="Show overseer thought"
        >
          <Eye className="size-3.5 shrink-0" />
          <span className="font-medium">Overseer</span>
          <span className="text-muted-foreground">watched</span>
          <ChevronRight className="size-3 shrink-0" />
        </Button>
      </div>
    );
  }

  return (
    <div className="lens-chat-turn lens-chat-turn-internal group flex w-full min-w-0 justify-center">
      <div className="max-w-[min(76%,46rem)] rounded-2xl border border-amber-400/25 bg-amber-400/10 px-4 py-3 text-sm leading-6 text-amber-50 shadow-[0_0_24px_rgba(245,158,11,0.10)]">
        <div className="mb-1 flex items-center gap-2 text-xs font-semibold text-amber-200">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-amber-400/30 bg-amber-400/10">
              <Eye className="size-3" />
            </span>
            <span>{title}</span>
          </div>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-amber-400/10 hover:text-amber-100"
            onClick={() => setMinimized(true)}
            title="Minimize overseer thought"
          >
            <Minus className="size-3.5" />
          </IconButton>
        </div>
        <div className="mt-3 space-y-3">
          {visibleThoughts.map((thought, index) => (
            <details
              key={`${index}:${thought.slice(0, 48)}`}
              className="group overflow-hidden rounded-xl border border-amber-400/15 bg-background/35"
              open
            >
              <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-[11px] font-medium uppercase tracking-wide text-amber-200/75">
                <ChevronRight className="size-3 shrink-0 transition-transform group-open:rotate-90" />
                <span>{visibleThoughts.length > 1 ? `thought ${index + 1}` : "thought"}</span>
                <span className="ml-auto font-mono text-[10px] normal-case tracking-normal text-muted-foreground">
                  {thought.length.toLocaleString()} chars
                </span>
              </summary>
              <div className="border-t border-amber-400/15 px-3 py-2">
                <div className="mb-1 font-mono text-[11px] text-amber-200/65">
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
                    className="markdown-body min-w-0 text-foreground/90"
                    style={NATIVE_XML_VIRTUALIZE_STYLE}
                  >
                    <AssistantMarkdown content={thought} layoutWidth={layoutWidth} />
                  </div>
                )}
                <div className="mt-1 font-mono text-[11px] text-amber-200/65">
                  &lt;/{tagName}&gt;
                </div>
              </div>
            </details>
          ))}
        </div>
        {notice ? (
          <div className="mt-3 rounded-md border border-amber-400/20 bg-background/40 px-3 py-2 text-xs leading-5 text-muted-foreground">
            {notice}
          </div>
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
        className={tone === "sky" ? "markdown-body min-w-0 text-sky-50/95" : "markdown-body min-w-0 text-foreground/90"}
        style={NATIVE_XML_VIRTUALIZE_STYLE}
      >
        <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {sections.map((section, index) =>
        section.kind === "text" ? (
          <div
            key={`text-${index}`}
            className={tone === "sky" ? "markdown-body min-w-0 text-sky-50/95" : "markdown-body min-w-0 text-foreground/90"}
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
  const isSky = tone === "sky";
  const borderClass = isSky ? "border-sky-400/20 bg-sky-400/[0.04]" : "border-amber-400/20 bg-amber-400/[0.04]";
  const textClass = isSky ? "text-sky-100" : "text-amber-100";
  const mutedClass = isSky ? "text-sky-100/55" : "text-amber-100/55";
  const children = open && depth < 5 ? splitXmlishSections(section.text) : [];
  const hasChildren = children.length > 0;

  return (
    <details
      className={`group/xml overflow-hidden rounded-md border ${borderClass}`}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-2 py-1.5">
        <ChevronRight className={`size-3 shrink-0 transition-transform group-open/xml:rotate-90 ${mutedClass}`} />
        <span className={`font-mono text-[11px] font-medium ${textClass}`}>
          &lt;{section.label}&gt;
        </span>
        {section.attrs ? (
          <span className={`min-w-0 truncate font-mono text-[10px] ${mutedClass}`}>
            {section.attrs.trim()}
          </span>
        ) : null}
        <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">
          {section.text.length.toLocaleString()} chars
        </span>
      </summary>
      {open ? (
        <div
          className={`space-y-1.5 border-t px-2 py-2 ${isSky ? "border-sky-400/15" : "border-amber-400/15"}`}
          style={NATIVE_XML_VIRTUALIZE_STYLE}
        >
          {hasChildren ? (
            <XmlishFoldedContent
              content={section.text}
              depth={depth + 1}
              layoutWidth={layoutWidth}
              tone={tone}
            />
          ) : (
            <div
              className={isSky ? "markdown-body min-w-0 text-sky-50/95" : "markdown-body min-w-0 text-foreground/90"}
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
