// T-968 (Bravo's hold on c5a8592e): the parsed bare-path pass spends the block's
// link limit in document order. References before a path are found first;
// only then is the limit checked, so a path over it stays its text.
import { describe, expect, it } from "vitest";
import "./ReferenceLink";
import { referenceMark, remarkReferences } from "./references";

type Node = { type: string; value?: string; url?: string; title?: string | null; children?: Node[] };

function run(text: string, limit: number): Node[] {
  const tree: Node = { type: "root", children: [{ type: "paragraph", children: [{ type: "strong", children: [{ type: "text", value: text }] }] }] };
  remarkReferences({ limit, barePaths: true })(tree as never);
  return tree.children![0]!.children![0]!.children!;
}

/** Links by kind and text; adjacent text nodes read as one. */
const outline = (nodes: Node[]) =>
  nodes.reduce<string[]>((out, node) => {
    if (node.type === "link") return [...out, `link:${referenceMark(node.title)}:${node.children?.[0]?.value}`];
    const last = out.at(-1);
    return last?.startsWith("text:") ? [...out.slice(0, -1), `${last}${node.value}`] : [...out, `text:${node.value}`];
  }, []);

describe("parsed bare paths and the block's link limit", () => {
  const text = "T-1 then /home/developer/a.md, then T-2";

  it("a ticket before the path spends the last slot first: the path stays text, in order", () => {
    expect(outline(run(text, 1))).toEqual([
      "link:ticket:T-1",
      "text: then /home/developer/a.md, then T-2",
    ]);
  });

  it("with room, the order is ticket, path (its comma carried outside the chip), then text past the limit", () => {
    const nodes = run(text, 2);
    expect(outline(nodes)).toEqual([
      "link:ticket:T-1",
      "text: then ",
      "link:path:/home/developer/a.md",
      "text: then T-2",
    ]);
    const path = nodes.find((node) => node.type === "link" && referenceMark(node.title) === "path") as
      Node & { data?: { hProperties?: Record<string, string> } };
    expect(path.data?.hProperties?.["data-lens-generated-punct"]).toMatch(/:,$/);
  });

  it("with room for all three, every reference links in document order", () => {
    const nodes = outline(run(text, 3));
    expect(nodes.filter((entry) => entry.startsWith("link:"))).toEqual([
      "link:ticket:T-1",
      "link:path:/home/developer/a.md",
      "link:ticket:T-2",
    ]);
  });
});
