import type { Element, ElementContent, Root } from "hast";
import { describe, expect, it } from "vitest";
import { rehypeHighlights } from "./rehypeHighlights";

const words = (value: string): ElementContent => ({ type: "text", value });
const make = (tagName: string, ...children: ElementContent[]): Element => ({ type: "element", tagName, properties: {}, children });
const show = (part: Root | ElementContent): string =>
  part.type === "text" ? part.value : part.type === "element" ? `<${part.tagName}>${part.children.map(show).join("")}</${part.tagName}>`
    : part.type === "root" ? part.children.map((child) => show(child as ElementContent)).join("") : "";
const run = (element: Element) => {
  const tree: Root = { type: "root", children: [element] };
  rehypeHighlights()(tree);
  return show(tree);
};

describe("highlighted words", () => {
  it("are marked, also around bold ones and more than once", () => {
    expect(run(make("p", words("a ==b c== d ==e==")))).toBe("<p>a <mark>b c</mark> d <mark>e</mark></p>");
    expect(run(make("p", words("=="), make("strong", words("b")), words(" c== d")))).toBe("<p><mark><strong>b</strong> c</mark> d</p>");
  });

  it("are not found in code, in comparisons or in a mark that is not closed", () => {
    for (const text of ["a == b == c", "==open", "a===b===c"]) expect(run(make("p", words(text)))).toBe(`<p>${text}</p>`);
    expect(run(make("p", make("code", words("==a=="))))).toBe("<p><code>==a==</code></p>");
  });
});
