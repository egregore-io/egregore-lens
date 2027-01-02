import { Check, MessageSquare } from "lucide-react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { Children, createContext, isValidElement, useContext, useMemo, useState, type ReactNode } from "react";
import type { AssistantMarkdownComponents } from "@/ui/extensions/host";
import { CommitText } from "./ProjectCommits";

type Discuss = (quote: string, draft: string) => void;
const Lists = createContext<{
  checks: Set<string>;
  discuss?: Discuss;
  hasDraft: boolean;
  block: string;
} | null>(null);

const Session = createContext<{
  selections: Record<string, string>;
  set: (id: string, value: string) => void;
} | null>(null);

type TextNode = { type: string; value?: string; children?: TextNode[] };
function plain(node: TextNode): string {
  return node.value ?? node.children?.map(plain).join("") ?? "";
}

// A raw inline tag can become an empty element in the rendered tree.
// Match its surrounding text without changing the original markup.
function checkKey(text: string) {
  return text.replace(/<\/?[a-z][a-z0-9-]*>/gi, "").replace(/\s+/g, " ").trim();
}

// Only simple ordered lists explicitly introduced as checks qualify.
// A linked task, a GFM checkbox or a nested procedure keeps its renderer.
function checksFor(markdown: string) {
  const checks = new Set<string>();
  if (!/check it yourself|verification steps|acceptance checks/i.test(markdown)) return checks;
  const { children } = fromMarkdown(markdown);
  children.forEach((node, index) => {
    if (!index || node.type !== "list" || !node.ordered) return;
    const label = children[index - 1];
    if (label.type !== "heading" && label.type !== "paragraph") return;
    if (!/^(check it yourself|verification steps|acceptance checks)\b/i.test(plain(label))) return;
    for (const item of node.children) {
      if (item.children.length !== 1 || item.children[0].type !== "paragraph") continue;
      const text = plain(item);
      if (text && !/^\[[ xX]\]/.test(text)) checks.add(checkKey(text));
    }
  });
  return checks;
}

export function ReaderSession({ children }: { children: ReactNode }) {
  const [selections, update] = useState<Record<string, string>>({});
  function set(id: string, value: string) {
    update(previous => ({ ...previous, [id]: value }));
  }
  return <Session.Provider value={{ selections, set }}>{children}</Session.Provider>;
}

export function ReaderLists({ block, markdown, discuss, hasDraft, children }: {
  block: string; markdown: string; discuss?: Discuss; hasDraft: boolean; children: ReactNode;
}) {
  const checks = useMemo(() => checksFor(markdown), [markdown]);
  return <Lists.Provider value={{ block, checks, discuss, hasDraft }}>{children}</Lists.Provider>;
}

// Only recognize a complete question, consecutive plain-text options and
// optional recommendation. Leave richer markup to its original components.
function taggedText(node: ReactNode, tag: string) {
  return isValidElement<{ node?: { tagName: string }; children?: ReactNode }>(node)
    && (node.type === tag || node.props.node?.tagName === tag)
    && typeof node.props.children === "string" ? node.props.children : "";
}

function proposal(children: ReactNode) {
  const [first, body, last, ...extra] = Children.toArray(children);
  const question = taggedText(first, "strong");
  const recommendation = taggedText(last, "em");
  if (!question.endsWith("?") || typeof body !== "string" || extra.length
    || (last && !/^recommended\b/i.test(recommendation))) return null;
  const choices = body.trim().split(/\s+(?=[A-Z]:\s)/);
  if (choices.length < 2 || choices.some((choice, i) =>
    choice[0] !== String.fromCharCode(65 + i) || !/^.:\s+\S/.test(choice))) return null;
  return { question, recommendation, choices };
}

export const ReaderListItem: NonNullable<AssistantMarkdownComponents>["li"] = function ReaderListItem({ node, children, ...props }) {
  const lists = useContext(Lists);
  const session = useContext(Session);
  const text = node && lists?.checks.size ? plain(node) : "";
  const id = [lists?.block, node?.position?.start.offset, text].join(":");
  if (session && lists && text && lists.checks.has(checkKey(text))) {
    return <li {...props} className="nr-check" data-checked={session.selections[id] ? "" : undefined}>
      <input aria-label={text} title="Check for this reading session" type="checkbox"
        checked={!!session.selections[id]} onChange={e => session.set(id, e.currentTarget.checked ? "yes" : "")} />
      <span><CommitText>{children}</CommitText></span>
    </li>;
  }
  // A numbered directory label already has a marker. Preserve the original
  // text for selection and keep links, nested lists and code in the body.
  const [lead, ...rest] = Children.toArray(children);
  const entry = taggedText(lead, "strong").match(/^(\d{2,3}\s+·\s+)(.+)$/);
  if (entry) {
    return <li data-streamdown="list-item" {...props} className="nr-entry">
      <strong><span className="nr-entry-id">{entry[1]}</span>{entry[2]}</strong><CommitText>{rest}</CommitText>
    </li>;
  }
  const item = lists?.discuss && proposal(children);
  if (!item || !lists || !session) return <li data-streamdown="list-item" {...props}><CommitText>{children}</CommitText></li>;
  const { question, recommendation, choices } = item;
  const key = id + question;
  const selected = session.selections[key];
  return <li {...props} className="nr-question">
    <strong>{question}</strong>
    {recommendation && <small>{recommendation}</small>}
    <div role="group" aria-label={question}>
      {choices.map(choice => <button type="button" key={choice} aria-pressed={selected === choice}
        onClick={() => session.set(key, selected === choice ? "" : choice)}>
        <span>{choice[0]}</span><span>{choice.slice(2).trim()}</span>
        {choice === selected && <Check size={16} aria-hidden />}
      </button>)}
    </div>
    <footer>
      <button type="button" onClick={() => lists.discuss?.(question, "")}>
        <MessageSquare size={16} />{lists.hasDraft ? "Resume draft" : "Comment"}
      </button>
      <button type="button" disabled={!selected || lists.hasDraft}
        onClick={() => lists.discuss?.(question, selected)}>Add to review</button>
    </footer>
  </li>;
};
