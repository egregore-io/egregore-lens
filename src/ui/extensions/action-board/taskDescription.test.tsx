// @vitest-environment jsdom
// A task's description on the open card: a safe subset of Markdown (labels in
// bold, lists, paragraphs, code, short headings, quotes, links) with every
// reference still a link; raw HTML shown as text, no image loaded; a
// description with no Markdown looks as before (a paragraph per authored
// line). The folded preview on a closed card is clean text.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TaskDescription } from "./ActionBoardTaskOpen";
import { authoredLineBreaks, descriptionPreviewText } from "./taskDescriptionText";


afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

const FOUR_PART = [
  "**Now:** Fix built and passed review (9850cfe7). Owner installs next.",
  "",
  "**Left:**",
  "- Gateway package passes prism's check, see T-185",
  "- confirm on /home/developer/.local/share/nexus/acp-runtime/20261125-fault2-pathsec-r9",
  "",
  "**What it is:** The check matches `/api/v1//<route>` as written; \"the router drops empty parts\".",
  "",
  "**Evidence:**",
  "- 9850cfe7: the fix",
].join("\n");

async function draw(text: string) {
  const view = render(<TaskDescription text={text} />);
  const root = view.container.querySelector<HTMLElement>(".lens-task-text")!;
  // The renderer arrives as its own chunk: wait for the parsed text, not the source.
  await waitFor(() => expect(root.querySelector("[data-streamdown], p")).not.toBeNull());
  await act(async () => undefined);
  return root;
}

describe("the task description", () => {
  it("draws the four-part shape: bold labels, a real list, a paragraph and code", async () => {
    const root = await draw(FOUR_PART);
    expect([...root.querySelectorAll("strong")].map((node) => node.textContent))
      .toEqual(["Now:", "Left:", "What it is:", "Evidence:"]);
    const lists = root.querySelectorAll("ul");
    expect(lists).toHaveLength(2);
    expect([...lists[0].querySelectorAll(":scope > li")].map((li) => li.textContent?.trim()))
      .toEqual([
        "Gateway package passes prism's check, see T-185",
        "confirm on /home/developer/.local/share/nexus/acp-runtime/20261125-fault2-pathsec-r9",
      ]);
    expect([...root.querySelectorAll("code")].map((node) => node.textContent)).toContain("/api/v1//<route>");
    const paragraph = [...root.querySelectorAll("p")].find((p) => p.textContent?.startsWith("What it is:"));
    expect(paragraph?.textContent).toContain("\"the router drops empty parts\"");
    expect(root.textContent).not.toMatch(/\*\*/);
  });

  it("keeps a ticket and a path inside a list item as links", async () => {
    const root = await draw(FOUR_PART);
    const items = root.querySelectorAll("ul")[0].querySelectorAll("li");
    await waitFor(() => expect(items[0].querySelector("button.lens-ref-link[data-kind='ticket']")?.textContent).toBe("T-185"));
    const path = items[1].querySelector("a[href^='/home/']");
    expect(path?.textContent).toBe("/home/developer/.local/share/nexus/acp-runtime/20261125-fault2-pathsec-r9");
  });

  it("shows relative evidence paths as plain text in prose, inline code and authored links", async () => {
    const root = await draw([
      "Evidence: images/1.png and `images/2.png`",
      "[images/3.png](./images/3.png) and [images/4.png](images/4.png)",
      "[details][evidence]",
      "",
      "[evidence]: ../notes/details.md",
    ].join("\n"));
    expect(root.querySelector("a, .lens-refchip")).toBeNull();
    expect(Array.from(root.querySelectorAll("p"), (p) => p.textContent)).toEqual([
      "Evidence: images/1.png and images/2.png", "images/3.png and images/4.png", "details",
    ]);
    expect(root.querySelector("code")?.textContent).toBe("images/2.png");
  });

  it("shows raw HTML and a script tag as text, and loads no image", async () => {
    const root = await draw("Plain <b>bold</b> here.\n<script>window.__ran = 1</script>\n![chart](https://example.org/x.png)");
    expect(root.querySelector("b, script, img, iframe")).toBeNull();
    expect(root.textContent).toContain("<b>bold</b>");
    expect(root.textContent).toContain("<script>window.__ran = 1</script>");
    expect((window as unknown as { __ran?: number }).__ran).toBeUndefined();
    expect(root.textContent).toContain("chart");
  });

  it("draws short headings, a quote, emphasis and an ordered list with one nested level", async () => {
    const root = await draw("## Plan\n> as Owner said\n1. first *step*\n   - inner\n2. second\n[spec](https://example.org/spec)");
    expect(root.querySelector("h2")?.textContent).toBe("Plan");
    expect(root.querySelector("blockquote")?.textContent).toContain("as Owner said");
    expect(root.querySelector("em")?.textContent).toBe("step");
    expect(root.querySelectorAll("ol > li")).toHaveLength(2);
    expect(root.querySelector("ol li ul li")?.textContent).toBe("inner");
    expect(root.querySelector("a[href='https://example.org/spec']")?.textContent).toBe("spec");
  });

  it("leaves a description with no Markdown as it was: one paragraph per authored line", async () => {
    const root = await draw("Hard rule: Nexus is a broker.\nDesign: specs/design.md\n\nThird line, after a gap.");
    expect([...root.querySelectorAll("p")].map((p) => p.textContent))
      .toEqual(["Hard rule: Nexus is a broker.", "Design: specs/design.md", "Third line, after a gap."]);
  });
});

describe("authored line breaks", () => {
  it("parts lines into paragraphs but keeps lists, quotes, tables and code together", () => {
    expect(authoredLineBreaks("a\nb")).toBe("a\n\nb");
    expect(authoredLineBreaks("**Left:**\n- one\n- two\n  more of two\nafter")).toBe("**Left:**\n- one\n- two\n  more of two\n\nafter");
    expect(authoredLineBreaks("> one\n> two")).toBe("> one\n> two");
    expect(authoredLineBreaks("| a |\n| - |\n| b |")).toBe("| a |\n| - |\n| b |");
    expect(authoredLineBreaks("```\nx\ny\n```\nz")).toBe("```\nx\ny\n```\n\nz");
  });
});

describe("the folded preview", () => {
  it("is clean text: no asterisks, list dashes, backticks or heading marks", () => {
    const text = descriptionPreviewText(`# Title\n${FOUR_PART}\n> quoted`);
    expect(text).not.toMatch(/[*`#]|(^|\s)[->] /);
    expect(text.startsWith("Title Now: Fix built")).toBe(true);
    expect(text).toContain("Left: Gateway package passes prism's check, see T-185 confirm on /home/");
    expect(text).toContain("/api/v1//<route>");
  });

  it("keeps a plain description as written, lines joined", () => {
    expect(descriptionPreviewText("Check the buffer\nbefore closing.")).toBe("Check the buffer before closing.");
  });
});
