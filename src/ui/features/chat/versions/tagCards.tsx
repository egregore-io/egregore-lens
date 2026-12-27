// How a tag in an agent's text is drawn. A tag that is registered has a look of its own;
// any other whole tag is drawn by its name, its attributes and its content. The text it
// came from can always be opened.
import { useMemo, useState, type ReactNode } from "react";
import { CodeXml, Info, Lightbulb, OctagonAlert, TriangleAlert } from "lucide-react";
import { AssistantMarkdown } from "../rendering/xmlRenderers";
import { splitTags, type TagPart, type TextPart } from "./tagText";

export type TagLook = { icon: typeof Info; title: string; detail?: string; tone?: "warning" | "error" | "quiet" };

const looks = new Map<string, (part: TagPart) => TagLook>();

/** Gives tags a look, by their names in lower case. */
export function registerChatTag(names: readonly string[], look: (part: TagPart) => TagLook): () => void {
  for (const name of names) looks.set(name, look);
  return () => { for (const name of names) if (looks.get(name) === look) looks.delete(name); };
}

const isKnown = (name: string) => looks.has(name);
const attribute = (part: TagPart, name: string) => part.attrs.find(([key]) => key.toLowerCase() === name)?.[1] ?? "";

registerChatTag(["notification"], (part) => {
  const level = attribute(part, "level").toLowerCase();
  const tone = /^(?:error|critical|danger)/.test(level) ? "error" : level.startsWith("warn") ? "warning" : undefined;
  return { icon: tone === "error" ? OctagonAlert : tone ? TriangleAlert : Info, title: attribute(part, "source") || "Notice", tone };
});
registerChatTag(["internal_thought", "internal_thoughts", "introspective-thought", "introspective-thoughts"], () => ({ icon: Lightbulb, title: "Thought", tone: "quiet" }));

function plainLook(part: TagPart): TagLook {
  return { icon: CodeXml, title: part.name, detail: part.attrs.map(([name, value]) => (value ? `${name} ${value}` : name)).join(", ") };
}

const MAX_DEPTH = 5;

function TagParts({ parts, depth, draw }: { parts: readonly TextPart[]; depth: number; draw: (text: string) => ReactNode }) {
  return <>{parts.map((part, index) => part.kind === "tag"
    ? <TagCard key={index} part={part} depth={depth} />
    : <div key={index} className="lens-chat-tag-text">{draw(part.text)}</div>)}</>;
}

const drawInside = (text: string) => (
  <div className="markdown-body u-min-w-0"><AssistantMarkdown content={text} unknownTagsAsText /></div>
);

function TagCard({ part, depth }: { part: TagPart; depth: number }) {
  const [raw, setRaw] = useState(false);
  const { icon: Icon, title, detail, tone } = (looks.get(part.name.toLowerCase()) ?? plainLook)(part);
  const inside = useMemo(() => (depth < MAX_DEPTH ? splitTags(part.body, isKnown) : [{ kind: "text" as const, text: part.body }]), [part.body, depth]);
  return (
    <section className="lens-chat-tag" data-tone={tone}>
      <header className="lens-chat-tag-head">
        <Icon aria-hidden className="lens-chat-tag-icon" />
        <b>{title}</b>
        {detail ? <span title={detail}>{detail}</span> : null}
        <button type="button" className="lens-chat-quiet-button" aria-pressed={raw} title={raw ? "Show it drawn" : "Show the text as it came"} onClick={() => setRaw(!raw)}>
          Raw
        </button>
      </header>
      {raw ? <pre className="lens-chat-raw">{part.source}</pre> : part.body.trim() ? <TagParts parts={inside} depth={depth + 1} draw={drawInside} /> : null}
    </section>
  );
}

function TaggedText({ text, draw }: { text: string; draw: (text: string) => ReactNode }) {
  const parts = useMemo(() => splitTags(text, isKnown), [text]);
  return parts.length === 1 && parts[0]!.kind === "text" ? <>{draw(text)}</> : <TagParts parts={parts} depth={0} draw={draw} />;
}

/** Draws an agent's text with its tags as cards. */
export function drawTaggedText(text: string, draw: (text: string) => ReactNode): ReactNode {
  return <TaggedText text={text} draw={draw} />;
}

export function InlineText({ text }: { text: string }) {
  return <TaggedText text={text} draw={drawInside} />;
}
