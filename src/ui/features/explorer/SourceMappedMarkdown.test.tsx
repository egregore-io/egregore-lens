// @vitest-environment jsdom
// The reader's Markdown blocks carry the source lines they came from, so a
// comment can be placed on (and later found at) those lines.
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SourceMappedMarkdown, markdownSourceSpans } from "./SourceMappedMarkdown";

const DOC = [
  "# Release plan",
  "",
  "A paragraph that mentions /tmp/notes.md and",
  "wraps onto a second line.",
  "",
  "| Step | Owner |",
  "| ---- | ----- |",
  "| Build | Alpha |",
  "",
  "![Sketch](./sketch.png)",
  "",
  "```sh",
  "npm test",
  "```",
  "",
  "- one",
  "- two",
  "",
  "> quoted",
  "",
].join("\n");

const EXPECTED = [
  ["1", "1", "heading"],
  ["3", "4", "paragraph"],
  ["6", "8", "table"],
  ["10", "10", "image"],
  ["12", "14", "code"],
  ["16", "17", "list"],
  ["19", "19", "blockquote"],
];

afterEach(cleanup);

describe("source-mapped Markdown", () => {
  it("maps every section to its 1-based source lines and kind", () => {
    const spans = markdownSourceSpans(DOC).filter((span) => span !== null);
    expect(spans.map((span) => [String(span.start), String(span.end), span.kind])).toEqual(EXPECTED);
  });

  it("marks the rendered blocks with those lines", async () => {
    const { container } = render(<SourceMappedMarkdown markdown={DOC} />);
    await waitFor(() => expect(container.querySelectorAll("[data-source-start]").length).toBe(EXPECTED.length));
    const marked = [...container.querySelectorAll("[data-source-start]")].map((element) => [
      element.getAttribute("data-source-start"),
      element.getAttribute("data-source-end"),
      element.getAttribute("data-block-kind"),
    ]);
    expect(marked).toEqual(EXPECTED);
    expect(container.querySelector('[data-source-start="6"] table')).not.toBeNull();
  });
});
