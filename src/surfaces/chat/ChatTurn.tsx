import { memo, useState, type ReactNode } from "react";
import { Check, ChevronRight, Copy, Eye, Loader2, Minus, Pencil, Undo2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";

// User turns render as right-aligned filled bubbles; assistant turns
// render as plain markdown-shaped text on the left. Memoized so streamed
// tokens don't force every prior turn to re-render.
interface Props {
  role: string;
  content: string;
  auxiliarySurface?: string | null;
  layoutWidth?: number;
  // True for the live token-streamed assistant row. Used to suppress
  // turn actions while the text is still changing.
  streaming?: boolean;
  panelDragging?: boolean;
  rewindDisabled?: boolean;
  onBranch?: () => Promise<void>;
  onEdit?: () => Promise<void>;
  onUndo?: () => Promise<void>;
}

function ChatTurnImpl({
  role,
  content,
  auxiliarySurface,
  layoutWidth,
  streaming,
  panelDragging: _panelDragging,
  rewindDisabled = false,
  onBranch,
  onEdit,
  onUndo,
}: Props) {
  const branchAction = streaming ? undefined : onBranch;
  const editAction = streaming ? undefined : onEdit;
  const undoAction = streaming ? undefined : onUndo;
  if (auxiliarySurface === "subsumed_worker_context") {
    return (
      <SubsumedWorkerContextTurn
        role={role}
        content={content}
        layoutWidth={layoutWidth}
      />
    );
  }
  const internalThought = parseInternalThought(content);
  if (internalThought) {
    return (
      <InternalThoughtTurn
        collapsedCount={internalThought.collapsedCount}
        layoutWidth={layoutWidth}
        thoughts={internalThought.thoughts}
        notice={internalThought.notice}
      />
    );
  }
  const introspectiveThought = parseIntrospectiveThought(content);
  if (introspectiveThought) {
    if (role === "user") {
      return (
        <OverseerIngressTurn
          layoutWidth={layoutWidth}
          thoughts={[decodeXmlEntities(content.trim())]}
        />
      );
    }
    return (
      <InternalThoughtTurn
        collapsedCount={introspectiveThought.collapsedCount}
        collapseThoughtBodies
        layoutWidth={layoutWidth}
        thoughts={introspectiveThought.thoughts}
        notice={introspectiveThought.notice}
        title="Overseer thought"
        tagName="introspective-thoughts"
      />
    );
  }
  if (role === "user") {
    return (
      <UserBubble
        content={content}
        rewindDisabled={rewindDisabled}
        onCopy={() => copyTextToClipboard(content)}
        onEdit={editAction}
      />
    );
  }
  return (
    <div className="lens-chat-turn lens-chat-turn-assistant group flex w-full min-w-0 flex-col gap-1">
      <div className="lens-chat-assistant-bounds markdown-body w-full min-w-0 leading-relaxed">
	        {streaming ? (
	          <StreamingAssistantText content={content} />
	        ) : (
	          <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
	        )}
      </div>
      <TurnActionRow
        disabled={rewindDisabled}
        onCopy={() => copyTextToClipboard(content)}
        onBranch={branchAction}
        onUndo={undoAction}
      />
    </div>
  );
}

export const ChatTurn = memo(ChatTurnImpl);

function SubsumedWorkerContextTurn({
  content,
  layoutWidth,
  role,
}: {
  content: string;
  layoutWidth?: number;
  role: string;
}) {
  const isUser = role === "user";
  return (
    <div
      className={`lens-chat-turn flex w-full min-w-0 ${isUser ? "justify-end" : "justify-start"}`}
    >
      <div className="max-w-[min(760px,82%)] rounded-xl border border-white/14 bg-white/[0.055] px-4 py-3 text-foreground/88 shadow-[0_0_28px_rgba(255,255,255,0.045)]">
        <div className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
          <span>Worker context</span>
          <span className="rounded border border-white/10 bg-white/[0.06] px-1.5 py-0.5 tracking-normal">
            {role}
          </span>
        </div>
        <div className="markdown-body min-w-0 text-foreground/90">
          <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
        </div>
      </div>
    </div>
  );
}

function InternalThoughtTurn({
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
        <button
          type="button"
          className="inline-flex h-8 max-w-full items-center gap-2 rounded-full border border-amber-400/25 bg-amber-400/5 px-3 text-xs text-amber-100 shadow-sm transition hover:border-amber-300/60"
          onClick={() => setMinimized(false)}
          title="Show overseer thought"
        >
          <Eye className="size-3.5 shrink-0" />
          <span className="font-medium">Overseer</span>
          <span className="text-muted-foreground">watched</span>
          <ChevronRight className="size-3 shrink-0" />
        </button>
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
          <button
            type="button"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-amber-400/10 hover:text-amber-100"
            onClick={() => setMinimized(true)}
            title="Minimize overseer thought"
          >
            <Minus className="size-3.5" />
          </button>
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
                  <XmlishFoldedContent
                    content={thought}
                    layoutWidth={layoutWidth}
                    tone="amber"
                  />
                ) : (
                  <div className="markdown-body min-w-0 text-foreground/90">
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

function OverseerIngressTurn({
  layoutWidth,
  thoughts,
}: {
  layoutWidth?: number;
  thoughts: string[];
}) {
  const visibleThoughts = thoughts.length > 0 ? thoughts : ["<introspective-thoughts />"];
  return (
    <div className="lens-chat-turn lens-chat-turn-overseer-ingress flex w-full min-w-0 justify-end">
      <div className="max-w-[min(76%,46rem)] rounded-2xl border border-sky-400/35 bg-sky-400/10 px-4 py-3 text-sm leading-6 text-sky-50 shadow-[0_0_24px_rgba(56,189,248,0.12)]">
        <div className="mb-2 text-[11px] font-medium uppercase tracking-wide text-sky-200/75">
          User message into Overseer context
        </div>
        <div className="space-y-3">
          {visibleThoughts.map((thought, index) => (
            <details
              key={`${index}:${thought.slice(0, 48)}`}
              className="group overflow-hidden rounded-xl border border-sky-400/20 bg-background/25"
              open
            >
              <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-[11px] font-medium uppercase tracking-wide text-sky-200/75">
                <ChevronRight className="size-3 shrink-0 transition-transform group-open:rotate-90" />
                <span>
                  {visibleThoughts.length > 1
                    ? `Introspective thoughts ${index + 1}`
                    : "Introspective thoughts"}
                </span>
                <span className="ml-auto font-mono text-[10px] normal-case tracking-normal text-muted-foreground">
                  {thought.length.toLocaleString()} chars
                </span>
              </summary>
              <div className="border-t border-sky-400/15 px-3 py-2">
                <XmlishFoldedContent
                  content={thought}
                  layoutWidth={layoutWidth}
                  tone="sky"
                />
              </div>
            </details>
          ))}
        </div>
      </div>
    </div>
  );
}

interface XmlishSection {
  kind: "tag" | "text";
  label: string;
  attrs?: string;
  text: string;
}

function XmlishFoldedContent({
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
      <div className={tone === "sky" ? "markdown-body min-w-0 text-sky-50/95" : "markdown-body min-w-0 text-foreground/90"}>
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
        <div className={`space-y-1.5 border-t px-2 py-2 ${isSky ? "border-sky-400/15" : "border-amber-400/15"}`}>
          {hasChildren ? (
            <XmlishFoldedContent
              content={section.text}
              depth={depth + 1}
              layoutWidth={layoutWidth}
              tone={tone}
            />
          ) : (
            <div className={isSky ? "markdown-body min-w-0 text-sky-50/95" : "markdown-body min-w-0 text-foreground/90"}>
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

function parseInternalThought(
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

function parseIntrospectiveThought(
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

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'");
}

function ForkSigil({ className = "" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      xmlns="http://www.w3.org/2000/svg"
      fill="currentColor"
      viewBox="0 0 20 20"
    >
      <path d="M15.8 11.535c.367 0 .665.298.665.665v5a.665.665 0 0 1-.665.665h-5a.665.665 0 1 1 0-1.33h3.394l-3.565-3.564a.666.666 0 0 1 .942-.942l3.564 3.565V12.2c0-.367.298-.665.665-.665Zm0-9.4c.367 0 .665.298.665.665v5a.665.665 0 0 1-1.33 0V4.405l-5.128 5.128c-.323.324-.558.565-.842.74a2.668 2.668 0 0 1-.771.319c-.324.078-.662.073-1.12.073H1.93a.665.665 0 1 1 0-1.33h5.345c.52 0 .673-.005.809-.037.136-.033.266-.086.385-.16.12-.072.23-.177.598-.545l5.128-5.128H10.8a.665.665 0 0 1 0-1.33h5Z" />
    </svg>
  );
}

function StreamingAssistantText({ content }: { content: string }) {
  return (
    <div className="streaming-markdown min-w-0 whitespace-pre-wrap break-words">
      {content}
    </div>
  );
}

function AssistantMarkdown({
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

function UserBubble({
  content,
  rewindDisabled,
  onCopy,
  onEdit,
}: {
  content: string;
  rewindDisabled: boolean;
  onCopy?: () => Promise<void>;
  onEdit?: () => Promise<void>;
}) {
  return (
    <div className="lens-chat-turn lens-chat-turn-user group flex w-full min-w-0 flex-col items-end gap-1">
      <div className="lens-chat-user-bubble min-w-0 w-fit max-w-[min(85%,42rem)] rounded-2xl bg-secondary px-4 py-2 leading-relaxed whitespace-pre-wrap break-words">
        {content}
      </div>
      <div className="pr-2">
        <TurnActionRow
          disabled={rewindDisabled}
          onCopy={onCopy}
          onEdit={onEdit}
          align="end"
        />
      </div>
    </div>
  );
}

function TurnActionRow({
  align = "start",
  disabled,
  onBranch,
  onCopy,
  onEdit,
  onUndo,
}: {
  align?: "start" | "end";
  disabled: boolean;
  onBranch?: () => Promise<void>;
  onCopy?: () => Promise<void>;
  onEdit?: () => Promise<void>;
  onUndo?: () => Promise<void>;
}) {
  const [busyAction, setBusyAction] = useState<"undo" | "branch" | "edit" | null>(
    null,
  );
  const [copied, setCopied] = useState(false);
  if (!onBranch && !onCopy && !onEdit && !onUndo) return null;

  const run = async (
    action: "undo" | "branch" | "edit",
    fn?: () => Promise<void>,
  ) => {
    if (!fn || disabled || busyAction) return;
    setBusyAction(action);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };
  const copy = async () => {
    if (!onCopy) return;
    await onCopy();
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div
      className={`lens-chat-action-row flex items-center text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 ${
        align === "end" ? "justify-end" : "justify-start"
      }`}
    >
      {onUndo && (
        <TurnActionButton
          disabled={disabled || busyAction !== null}
          title={
            disabled
              ? "Stop the running turn before selecting an undo point"
              : "Select undo point"
          }
          onClick={() => run("undo", onUndo)}
        >
          {busyAction === "undo" ? (
            <Loader2 className="lens-chat-action-icon animate-spin" />
          ) : (
            <Undo2 className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {onEdit && (
        <TurnActionButton
          disabled={disabled || busyAction !== null}
          title={
            disabled
              ? "Stop the running turn before editing this message"
              : "Edit message in a new branch"
          }
          onClick={() => run("edit", onEdit)}
        >
          {busyAction === "edit" ? (
            <Loader2 className="lens-chat-action-icon animate-spin" />
          ) : (
            <Pencil className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {onBranch && (
        <TurnActionButton
          disabled={disabled || busyAction !== null}
          title={
            disabled
              ? "Stop the running turn before branching this conversation"
              : "Branch conversation from here"
          }
          onClick={() => run("branch", onBranch)}
        >
          {busyAction === "branch" ? (
            <Loader2 className="lens-chat-action-icon animate-spin" />
          ) : (
            <ForkSigil className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {onCopy && (
        <TurnActionButton
          disabled={false}
          title={copied ? "Copied message" : "Copy message"}
          onClick={() => {
            void copy();
          }}
        >
          {copied ? (
            <Check className="lens-chat-action-icon" />
          ) : (
            <Copy className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
    </div>
  );
}

function TurnActionButton({
  children,
  disabled,
  onClick,
  title,
}: {
  children: ReactNode;
  disabled: boolean;
  onClick: () => void;
  title: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="lens-chat-action-button flex items-center justify-center hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
      title={title}
      aria-label={title}
    >
      {children}
    </button>
  );
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}
