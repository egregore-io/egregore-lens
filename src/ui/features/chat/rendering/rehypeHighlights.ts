import type { Element, ElementContent, Root } from "hast";
import { visit } from "unist-util-visit";

type Mark = { child: number; at: number; opens: boolean; closes: boolean };

/**
 * `==words==` as a highlight. Works on finished text only, after everything
 * that decides what may be shown, and never inside code. The marks stand
 * against the words, as those of bold text do.
 */
export function rehypeHighlights() {
  return (tree: Root) => visit(tree, "element", (node) => {
    if (node.tagName === "code" || node.tagName === "pre") return "skip";
    if (node.tagName !== "mark") node.children = highlighted(node.children);
    return undefined;
  });
}

function highlighted(children: ElementContent[]): ElementContent[] {
  const marks: Mark[] = [];
  children.forEach((part, child) => {
    if (part.type !== "text") return;
    for (const found of part.value.matchAll(/(?<!=)==(?!=)/g)) {
      const before = part.value[found.index - 1] ?? (child > 0 ? "x" : " ");
      const after = part.value[found.index + 2] ?? (child < children.length - 1 ? "x" : " ");
      marks.push({ child, at: found.index, opens: !/\s/.test(after), closes: !/\s/.test(before) });
    }
  });
  const close = marks.findIndex((mark, i) => i > 0 && mark.closes && marks[i - 1]!.opens);
  if (close < 0) return children;
  const from = marks[close - 1]!;
  const to = marks[close]!;
  const cut = (child: number, start: number, end?: number): ElementContent[] => {
    const part = children[child]!;
    const value = part.type === "text" ? part.value.slice(start, end) : "";
    return value ? [{ type: "text", value }] : [];
  };
  const inside = from.child === to.child
    ? cut(from.child, from.at + 2, to.at)
    : [...cut(from.child, from.at + 2), ...children.slice(from.child + 1, to.child), ...cut(to.child, 0, to.at)];
  const mark: Element = { type: "element", tagName: "mark", properties: {}, children: inside };
  const rest = [...cut(to.child, to.at + 2), ...children.slice(to.child + 1)];
  return [...children.slice(0, from.child), ...cut(from.child, 0, from.at), mark, ...highlighted(rest)];
}
