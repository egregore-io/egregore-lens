import { ChevronRight } from "lucide-react";
import {
  AssistantMarkdown,
  InternalThoughtTurn,
  XmlishFoldedContent,
  decodeXmlEntities,
  parseIntrospectiveThought,
} from "./xmlRenderers";

export function WorkerContextCopyTurn({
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
      <div className="max-w-[min(760px,82%)] rounded-xl border border-white/25 bg-white/[0.075] px-4 py-3 text-foreground/88 shadow-[0_0_36px_rgba(229,231,235,0.13)]">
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

export function OverseerIngressTurn({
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

export function OverseerIngressXmlTurn({
  content,
  layoutWidth,
}: {
  content: string;
  layoutWidth?: number;
}) {
  return (
    <OverseerIngressTurn
      layoutWidth={layoutWidth}
      thoughts={[decodeXmlEntities(content.trim())]}
    />
  );
}

export function PeerThoughtXmlTurn({
  content,
  layoutWidth,
}: {
  content: string;
  layoutWidth?: number;
}) {
  const parsed = parseIntrospectiveThought(content);
  if (!parsed) {
    return null;
  }
  return (
    <InternalThoughtTurn
      collapsedCount={parsed.collapsedCount}
      collapseThoughtBodies
      layoutWidth={layoutWidth}
      thoughts={parsed.thoughts}
      notice={parsed.notice}
      title="Overseer thought"
      tagName="introspective-thoughts"
    />
  );
}
