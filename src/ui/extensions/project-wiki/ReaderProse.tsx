import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { Children, isValidElement, type ReactNode } from "react";
import { History, Layers, MessageSquare, NotebookText } from "lucide-react";
import type { AssistantMarkdownComponents } from "@/ui/extensions/host";
import { CommitText, hasCommitReference } from "./ProjectCommits";

// In quoted examples, a placeholder like "Updated <time>" is literal.
// Only escape the opening bracket of a bare inline tag in prose. Code
// samples, links, paired markup and component blocks retain their syntax.
export function literalPlaceholders(markdown: string) {
  if (!/<[a-z][\w-]*>["”]/i.test(markdown)) return markdown;
  const offsets: number[] = [];
  function visit(node: Nodes) {
    if (node.type === "html") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const match = node.value.match(/^<([a-z][\w-]*)>$/i);
      if (!match || start == null || end == null || !/["”]/.test(markdown[end] ?? "")) return;
      if (!/["“][^"”\n]*$/.test(markdown.slice(0, start)) || markdown.includes("</" + match[1] + ">")) return;
      offsets.push(start);
    } else if ("children" in node && node.type !== "link" && node.type !== "linkReference") {
      node.children.forEach(visit);
    }
  }
  visit(fromMarkdown(markdown));
  for (const start of offsets.reverse()) markdown = markdown.slice(0, start) + "\\" + markdown.slice(start);
  return markdown;
}

// Leave links, emphasis, inline code and embedded components intact. Split only
// between complete sentences in plain text, retaining the original whitespace.
// Only a terminal reference list may move below a chapter. No prose is
// rewritten. Preserve the source block's original range and comment identity.
export function sourcePreamble(markdown: string) {
  if (markdown.length > 32000) return null;
  const tree = fromMarkdown(markdown);
  const list = tree.children[tree.children.length - 1];
  if (list?.type !== "list" || list.ordered || tree.children.slice(0, -1).some(item => item.type !== "paragraph")) return null;
  const item = list.children[list.children.length - 1];
  const start = item?.position?.start.offset;
  if (start === undefined || !start) return null;
  const history = markdown.slice(start);
  const countIds = (text: string) =>
    (text.match(/\b[a-f0-9]{7,40}\b/gi) ?? []).filter(id => /[a-f]/i.test(id)).length;
  if (countIds(history) < 3 || !history.includes(";")) return null;
  // In a parenthesized change log, the surrounding list item still
  // belongs to Sources. Leave it there with the complete original wording.
  const log = history.match(/\((?=[a-f0-9]{7,40}\b)([^()]+)\)/i);
  if (log && countIds(log[1]) >= 3)
    return { history: log[1], material: markdown };
  return { history, material: markdown.slice(0, start) };
}

const sentences = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "sentence" }) : null;

function textOf(node: ReactNode): string {
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return Array.isArray(node) ? node.map(textOf).join("") : typeof node === "string" ? node : "";
}

export function readingGroups(children: ReactNode): ReactNode[][] {
  const parts = Children.toArray(children);
  const text = textOf(parts);
  if (!sentences || text.length < 370 || text.length > 24000) return [parts];
  const stops = new Set<number>();
  let last = 0;
  for (const { index } of sentences.segment(text)) {
    if (index - last >= 110 && text.length - index >= 72) {
      stops.add(index);
      last = index;
    }
  }
  const groups: ReactNode[][] = [[]];
  let offset = 0;
  for (const child of parts) {
    const length = textOf(child).length;
    if (stops.has(offset)) groups.push([]);
    if (typeof child !== "string") groups[groups.length - 1].push(child);
    else {
      let from = 0;
      for (let i = 1; i < child.length; i++) {
        if (!stops.has(offset + i)) continue;
        groups[groups.length - 1].push(child.slice(from, i));
        groups.push([]);
        from = i;
      }
      groups[groups.length - 1].push(child.slice(from));
    }
    offset += length;
  }
  if (groups.length > 3 && textOf(groups.slice(-2)).length <= 260) {
    const tail = groups.pop()!;
    groups[groups.length - 1].push(...tail);
  }
  return groups;
}

// Highlight only an existing short sentence or clause. Never invent a
// summary or splice a link, code span, or emphasized phrase.
function pointText(group: ReactNode[]) {
  const [first, ...rest] = group;
  if (typeof first !== "string") return group;
  const clause = first.match(/^(.{12,68}?[.,;:!?])(?=\s)/);
  return clause ? <><strong>{clause[1]}</strong>{first.slice(clause[1].length)}{rest}</> : group;
}

function iconFor(text: string) {
  if (/\b(history|revision|commit|git|diff)\b/i.test(text)) return History;
  if (/\b(review|comment|answer|decision)s?\b/i.test(text) && !/\btemplates?\b/i.test(text)) return MessageSquare;
  if (/\b(template|section|component|page)s?\b/i.test(text)) return Layers;
  return NotebookText;
}

export const readerProse: AssistantMarkdownComponents = {
  p({ children, node: _node, ...rest }) {
    if (hasCommitReference(children)) return <p {...rest}><CommitText>{children}</CommitText></p>;
    const groups = readingGroups(children);
    if (groups.length < 2) return <p {...rest}>{children}</p>;
    return <p {...rest} data-reader-groups="">
      {groups.map((group, i) => {
        if (!i) return <span className="nr-lead" key={i}>{group}</span>;
        const Icon = iconFor(textOf(group));
        return <span className="nr-point" key={i}>
          <span aria-hidden className="nr-mark"><Icon size={16} /></span>
          <span>{pointText(group)}</span>
        </span>;
      })}
    </p>;
  },
  h2({ children, node: _node, ...rest }) {
    const parts = Children.toArray(children);
    const match = typeof parts[0] === "string" && parts[0].match(/^(\d+(?:\.\d+)*[.)]?)\s+/);
    return <h2 {...rest}>{match
      ? <><span className="nr-number">{match[1]}</span>{match.input?.slice(match[1].length)}{parts.slice(1)}</>
      : children}</h2>;
  },
};
