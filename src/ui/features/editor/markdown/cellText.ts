import { cellMarkdown } from "./grammar";
import type { MarkdownDoors } from "./doors";
import { pictureElement } from "./picture";
import { FOLLOW_HINT, WORD_MARKS, readLink } from "./words";
import type { SyntaxNode } from "@lezer/common";

const TAGS: Readonly<Record<string, string>> = {
  StrongEmphasis: "strong", Emphasis: "em", Strikethrough: "del", Highlight: "mark", InlineCode: "code",
};
const MARKS = new Set(["EmphasisMark", "StrikethroughMark", "HighlightMark", "CodeMark"]);

/** The finished words of a cell. Everything goes in as text; no markup of the file is ever made real. */
export function cellContent(text: string, doors: MarkdownDoors, onSize: () => void): DocumentFragment {
  const content = document.createDocumentFragment();
  const slice = (from: number, to: number) => text.slice(from, to);
  const fill = (into: Node, node: SyntaxNode, from: number, to: number) => {
    let at = from;
    const words = (end: number) => {
      if (at < end) into.appendChild(document.createTextNode(text.slice(at, end)));
      at = Math.max(at, end);
    };
    for (let child = node.childAfter(from); child && child.from < to; child = child.nextSibling) {
      if (child.to <= at) continue;
      words(child.from);
      if (MARKS.has(child.name)) at = child.to;
      else if (WORD_MARKS[child.name]) {
        const element = document.createElement(TAGS[child.name]!);
        element.className = WORD_MARKS[child.name]!.look;
        fill(element, child, child.from, child.to);
        into.appendChild(element);
        at = child.to;
      } else if (child.name === "Escape") at = child.from + 1;
      else if (child.name === "Paragraph" || child.name === "Document") {
        fill(into, child, child.from, child.to);
        at = child.to;
      } else if (child.name === "Image" || child.name === "Link" || child.name === "Autolink") {
        const link = readLink(child, slice);
        if (!link) continue;
        if (child.name === "Image") {
          into.appendChild(pictureElement(link.href, slice(link.words.from, link.words.to), doors, onSize));
        } else into.appendChild(linkElement(link.href, (element) => {
          if (child!.name === "Autolink") element.textContent = link.href;
          else fill(element, child!, link.words.from, link.words.to);
        }));
        at = child.to;
      } else if (child.name === "URL") {
        const href = slice(child.from, child.to);
        into.appendChild(linkElement(href, (element) => { element.textContent = href; }));
        at = child.to;
      }
    }
    words(to);
  };
  fill(content, cellMarkdown.parser.parse(text).topNode, 0, text.length);
  return content;
}

function linkElement(href: string, fill: (element: HTMLElement) => void) {
  const element = document.createElement("span");
  element.className = "lens-md-link";
  element.dataset.mdHref = href;
  element.title = FOLLOW_HINT;
  fill(element);
  return element;
}
