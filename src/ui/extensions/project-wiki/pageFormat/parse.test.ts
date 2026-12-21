import { describe, expect, it } from "vitest";
import { parsePage } from "./parse";
import type { PageComponentNode } from "./types";

const CLOSE_BRIEF = `---
template: close-brief
author: triage
plugins: [action-board, nexus]
---

# Close brief · Lens r8h.3

<BottomLine />

<TicketClose id="T-603" allowNote>
  <MessagePM />
</TicketClose>
<TicketClose id="T-613" allowNote><MessagePM /></TicketClose>

<Decision id="D-112" />
`;

describe("parsePage", () => {
  it("reads the frontmatter, title and component tags with their lines", () => {
    const { page, errors } = parsePage(CLOSE_BRIEF);
    expect(errors).toEqual([]);
    expect(page.frontmatter).toMatchObject({
      template: "close-brief",
      author: "triage",
      plugins: ["action-board", "nexus"],
    });
    expect(page.frontmatter.raw.plugins).toEqual(["action-board", "nexus"]);
    expect(page.bodyStartLine).toBe(6);
    expect(page.title).toBe("Close brief · Lens r8h.3");
    expect(page.nodes.map((node) => (node.type === "component" ? node.tag : "md"))).toEqual([
      "md",
      "BottomLine",
      "TicketClose",
      "TicketClose",
      "Decision",
    ]);
    const [title, bottom, first, second, decision] = page.nodes as [
      { markdown: string; range: unknown },
      PageComponentNode,
      PageComponentNode,
      PageComponentNode,
      PageComponentNode,
    ];
    expect(title).toEqual({ type: "markdown", markdown: "# Close brief · Lens r8h.3", range: { startLine: 7, endLine: 7 } });
    expect(bottom).toMatchObject({ selfClosing: true, props: {}, range: { startLine: 9, endLine: 9 } });
    expect(first).toMatchObject({
      props: { id: "T-603", allowNote: "true" },
      selfClosing: false,
      range: { startLine: 11, endLine: 13 },
    });
    expect(first.children).toEqual([
      { type: "component", tag: "MessagePM", props: {}, children: [], range: { startLine: 12, endLine: 12 }, selfClosing: true },
    ]);
    expect(second.range).toEqual({ startLine: 14, endLine: 14 });
    expect(second.children).toHaveLength(1);
    expect(decision).toMatchObject({ props: { id: "D-112" }, range: { startLine: 16, endLine: 16 } });
  });

  it("keeps plain Markdown verbatim and reads a page with no header", () => {
    const { page, errors } = parsePage("Follows T-24 and `/home/operator/src/app.ts`; see TR-3 later.");
    expect(errors).toEqual([]);
    expect(page.frontmatter.plugins).toEqual([]);
    expect(page.bodyStartLine).toBe(1);
    expect(page.nodes).toEqual([
      {
        type: "markdown",
        markdown: "Follows T-24 and `/home/operator/src/app.ts`; see TR-3 later.",
        range: { startLine: 1, endLine: 1 },
      },
    ]);
  });

  it("leaves tags in code fences, lower-case HTML and mid-line tags as Markdown", () => {
    const source = [
      "Intro <Decision id=\"D-1\" /> inline.",
      "<div>html</div>",
      "```md",
      "<TicketClose id=\"T-1\" />",
      "```",
      "<Decision id=\"D-2\" />",
    ].join("\n");
    const { page, errors } = parsePage(source);
    expect(errors).toEqual([]);
    expect(page.nodes).toHaveLength(2);
    expect(page.nodes[0]).toMatchObject({ type: "markdown", range: { startLine: 1, endLine: 5 } });
    expect(page.nodes[1]).toMatchObject({ type: "component", tag: "Decision", props: { id: "D-2" }, range: { startLine: 6, endLine: 6 } });
  });

  it("reads every prop form, multi-line tags and Markdown children (dedented)", () => {
    const source = [
      "<Callout",
      "  tone='warn' count={3} label=plain",
      "  quoted={\"x y\"} on>",
      "    **Mind** the gap.",
      "</Callout>",
      "after",
    ].join("\n");
    const { page, errors } = parsePage(source);
    expect(errors).toEqual([]);
    const callout = page.nodes[0] as PageComponentNode;
    expect(callout.props).toEqual({ tone: "warn", count: "3", label: "plain", quoted: "x y", on: "true" });
    expect(callout.range).toEqual({ startLine: 1, endLine: 5 });
    expect(callout.children).toEqual([{ type: "markdown", markdown: "**Mind** the gap.", range: { startLine: 4, endLine: 4 } }]);
    expect(page.nodes[1]).toEqual({ type: "markdown", markdown: "after", range: { startLine: 6, endLine: 6 } });
  });

  it("reports an unclosed tag and still returns the page", () => {
    const { page, errors } = parsePage("<TicketClose id=\"T-1\">\n  note\n\nlast line");
    expect(errors.map((error) => error.code)).toEqual(["tag-unclosed"]);
    expect(errors[0].range).toEqual({ startLine: 1, endLine: 1 });
    expect(page.nodes).toHaveLength(1);
    expect(page.nodes[0]).toMatchObject({ tag: "TicketClose", range: { startLine: 1, endLine: 4 } });
  });

  it("closes an inner tag left open when its parent closes", () => {
    const { page, errors } = parsePage("<Outer>\n<Inner>\ntext\n</Outer>");
    expect(errors.map((error) => error.code)).toEqual(["tag-unclosed"]);
    const outer = page.nodes[0] as PageComponentNode;
    expect(outer.range).toEqual({ startLine: 1, endLine: 4 });
    expect((outer.children[0] as PageComponentNode).tag).toBe("Inner");
  });

  it("reports a stray closing tag and keeps it as text", () => {
    const { page, errors } = parsePage("</Decision>\nhello");
    expect(errors).toEqual([
      expect.objectContaining({ code: "tag-mismatched", range: { startLine: 1, endLine: 1 } }),
    ]);
    expect(page.nodes).toEqual([{ type: "markdown", markdown: "</Decision>\nhello", range: { startLine: 1, endLine: 2 } }]);
  });

  it("reports bad props and an unclosed header, never throwing", () => {
    const bad = parsePage("<Decision id=\"D-1 />\n");
    expect(bad.errors.map((error) => error.code)).toEqual(["tag-unclosed"]);
    expect(bad.page.nodes[0]).toMatchObject({ type: "markdown" });

    const dup = parsePage("<Decision id=\"a\" id=\"b\" />");
    expect(dup.errors.map((error) => error.code)).toEqual(["tag-invalid-props"]);
    expect((dup.page.nodes[0] as PageComponentNode).props).toEqual({ id: "b" });

    const header = parsePage("---\nplugins: [nexus]\n# body\n");
    expect(header.errors.map((error) => error.code)).toEqual(["frontmatter-unclosed"]);
    expect(header.page.frontmatter.plugins).toEqual([]);
    expect(header.page.bodyStartLine).toBe(1);

    expect(() => parsePage(undefined as never)).not.toThrow();
  });

  it("reads header lists, comments, aliases and invalid lines the way the backend does", () => {
    const { page, errors } = parsePage(
      "---\n# a comment\nPlugins:\n  - nexus\n  - action-board\nreport-range: 2026-12-01T08:00 / 2026-12-02T08:00\nsection: specs\nrange: \"a / b\"\nnot a key\n---\nbody",
    );
    expect(page.frontmatter.plugins).toEqual(["nexus", "action-board"]);
    expect(page.frontmatter.section).toBe("specs");
    expect(page.frontmatter.range).toBe("a / b");
    expect(page.frontmatter.raw.report_range).toBe("2026-12-01T08:00 / 2026-12-02T08:00");
    expect(errors).toEqual([expect.objectContaining({ code: "frontmatter-invalid", range: { startLine: 9, endLine: 9 } })]);
    expect(page.bodyStartLine).toBe(11);
    expect(page.nodes[0].range).toEqual({ startLine: 11, endLine: 11 });
  });

  it("reads Windows line endings with the same lines", () => {
    const { page } = parsePage("---\r\nplugins: nexus\r\n---\r\n<Decision id=\"D-1\" />\r\n");
    expect(page.frontmatter.plugins).toEqual(["nexus"]);
    expect(page.nodes[0].range).toEqual({ startLine: 4, endLine: 4 });
  });

  it("flags title-invalid and heading-invalid writing-standard violations", () => {
    const bad = parsePage(
      "---\ntitle: T-1419 — Writing & Standards\n---\n\n## Details for `docs.py`\n\n```md\n## Ignored `code` in fence\n```\n",
    );
    expect(bad.errors.map((error) => error.code)).toEqual(["title-invalid", "heading-invalid"]);
    expect(bad.errors[0].range).toEqual({ startLine: 2, endLine: 2 });
    expect(bad.errors[1].range).toEqual({ startLine: 5, endLine: 5 });

    const clean = parsePage(
      "---\ntitle: Nerve Center writing standards\n---\n\n## Details for saving pages\n\nBody text.\n",
    );
    expect(clean.errors).toEqual([]);
  });
});
