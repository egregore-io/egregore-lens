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

  it("marks each Markdown table row with its own source line, in a list or a quote too", async () => {
    const doc = [
      "| Step | Owner |", // 1: header row
      "| ---- | ----- |", // 2: delimiter, never a row
      "| Build | Alpha |", // 3
      "| Ship | Grace |", // 4
      "",
      "- Checklist",
      "",
      "  | Item | Done |", // 8
      "  | ---- | ---- |",
      "  | Docs | yes |", // 10
      "",
      "> | Quoted | Table |", // 12
      "> | ------ | ----- |",
      "> | a | b |", // 14
      "",
      "<table><tr><td>raw</td></tr></table>",
      "",
    ].join("\n");
    const { container } = render(<SourceMappedMarkdown markdown={doc} />);
    await waitFor(() => expect(container.querySelectorAll("table").length).toBe(4));
    const rows = [...container.querySelectorAll("[data-source-row]")];
    expect(rows.map((row) => [row.tagName, row.getAttribute("data-source-row")])).toEqual([
      ["TR", "1"], ["TR", "3"], ["TR", "4"], ["TR", "8"], ["TR", "10"], ["TR", "12"], ["TR", "14"],
    ]);
    // The header row is the table's first line; rows stay inside their block.
    expect(container.querySelector('[data-source-start="1"] thead [data-source-row="1"]')).not.toBeNull();
    expect(container.querySelector('[data-source-start="6"] [data-source-row="10"]')).not.toBeNull();
    // An HTML table's rows are not Markdown rows: no line of their own.
    expect(container.querySelectorAll("table")[3]!.querySelector("[data-source-row]")).toBeNull();
  });
});
