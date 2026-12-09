// @vitest-environment jsdom
// The reader's Markdown blocks carry the source lines they came from, so a
// comment can be placed on (and later found at) those lines.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime, LensRuntimeProvider } from "@/runtime";
import { SourceMappedMarkdown, markdownSourceSpans } from "./SourceMappedMarkdown";

const { requestExplorerFileOpenMock, requestPaneActivationMock, requestBrowserUrlOpenMock } = vi.hoisted(() => ({
  requestExplorerFileOpenMock: vi.fn(),
  requestPaneActivationMock: vi.fn(),
  requestBrowserUrlOpenMock: vi.fn(),
}));

vi.mock("@/stores/workbench/explorer", async () => {
  const actual = await vi.importActual<typeof import("@/stores/workbench/explorer")>("@/stores/workbench/explorer");
  return {
    ...actual,
    requestExplorerFileOpen: requestExplorerFileOpenMock,
  };
});

vi.mock("@/ui/workbench/routing", async () => {
  const actual = await vi.importActual<typeof import("@/ui/workbench/routing")>("@/ui/workbench/routing");
  return {
    ...actual,
    requestPaneActivation: requestPaneActivationMock,
  };
});

vi.mock("@/stores/workbench/browser", async () => {
  const actual = await vi.importActual<typeof import("@/stores/workbench/browser")>("@/stores/workbench/browser");
  return {
    ...actual,
    requestBrowserUrlOpen: requestBrowserUrlOpenMock,
  };
});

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

afterEach(() => {
  cleanup();
  requestExplorerFileOpenMock.mockReset();
  requestPaneActivationMock.mockReset();
  requestBrowserUrlOpenMock.mockReset();
  installLensRuntime(null as unknown as Parameters<typeof installLensRuntime>[0]);
});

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

  it("opens local relative/absolute/anchored links in Lens, scrolls #headings, opens web links externally, and keeps dangerous schemes blocked", async () => {
    const openDefaultApplication = vi.fn(async () => ({
      ok: true,
      target: "https://example.com/docs",
      command: ["shell.openExternal", "https://example.com/docs"],
    }));
    const runtime = {
      workspace: { openDefaultApplication },
    } as unknown as Parameters<typeof LensRuntimeProvider>[0]["runtime"];

    const doc = [
      "# Overview",
      "",
      "## Contents",
      "",
      "- [Abs](/repo/docs/project-workflow/tickets.md)",
      "- [AbsAnchor](/repo/docs/project-workflow/tickets.md#status)",
      "- [RelDot](./tickets.md)",
      "- [RelParent](../other.md)",
      "- [RelBare](sub/note.md)",
      "- [RelAnchor](./tickets.md#status)",
      "- [RelSpace](../dir/a%20b.md)",
      "- [FileUrl](file:///repo/docs/project-workflow/tickets.md#status)",
      "- [SameDoc](#contents)",
      "- [Web](https://example.com/docs)",
      "- [BadJS](javascript:alert(1))",
      "- [BadData](data:text/html,hi)",
    ].join("\n");

    const { container } = render(
      <LensRuntimeProvider runtime={runtime}>
        <div className="markdown-file-preview">
          <SourceMappedMarkdown
            markdown={doc}
            documentPath="/repo/docs/project-workflow/index.md"
          />
        </div>
      </LensRuntimeProvider>,
    );

    await waitFor(() => expect(screen.getByRole("link", { name: "Abs" })).toBeTruthy());

    const expectedLocalPaths: Array<[string, string]> = [
      ["Abs", "/repo/docs/project-workflow/tickets.md"],
      ["AbsAnchor", "/repo/docs/project-workflow/tickets.md"],
      ["RelDot", "/repo/docs/project-workflow/tickets.md"],
      ["RelParent", "/repo/docs/other.md"],
      ["RelBare", "/repo/docs/project-workflow/sub/note.md"],
      ["RelAnchor", "/repo/docs/project-workflow/tickets.md"],
      ["RelSpace", "/repo/docs/dir/a b.md"],
      ["FileUrl", "/repo/docs/project-workflow/tickets.md"],
    ];

    for (const [label, expectedPath] of expectedLocalPaths) {
      requestExplorerFileOpenMock.mockReset();
      const link = screen.getByRole("link", { name: label });
      expect(link.className).toContain("lens-markdown-link-local");
      const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
      link.dispatchEvent(clickEvent);
      expect(clickEvent.defaultPrevented).toBe(true);
      expect(requestExplorerFileOpenMock).toHaveBeenCalledExactlyOnceWith(expectedPath);
    }

    // Middle-click on local file link must also preventDefault and open in Lens
    requestExplorerFileOpenMock.mockReset();
    const relDotLink = screen.getByRole("link", { name: "RelDot" });
    const middleClick = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    relDotLink.dispatchEvent(middleClick);
    expect(middleClick.defaultPrevented).toBe(true);
    expect(requestExplorerFileOpenMock).toHaveBeenCalledExactlyOnceWith(
      "/repo/docs/project-workflow/tickets.md",
    );

    // Same-document #contents must NOT have target="_blank", must preventDefault, and must scroll heading into view
    const sameDocLink = screen.getByRole("link", { name: "SameDoc" });
    expect(sameDocLink.getAttribute("target")).toBeNull();
    const contentsHeading = screen.getByRole("heading", { name: "Contents" });
    const scrollIntoView = vi.fn();
    contentsHeading.scrollIntoView = scrollIntoView;
    const sameDocClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    sameDocLink.dispatchEvent(sameDocClick);
    expect(sameDocClick.defaultPrevented).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // Web link in rendered Markdown file opens in OS default browser, not in-app browser
    const webLink = screen.getByRole("link", { name: "Web" });
    const webClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    webLink.dispatchEvent(webClick);
    expect(webClick.defaultPrevented).toBe(true);
    expect(openDefaultApplication).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
    expect(requestBrowserUrlOpenMock).not.toHaveBeenCalled();

    // Dangerous schemes remain blocked; valid relative links never become [blocked]
    expect(screen.queryByRole("link", { name: "BadJS" })).toBeNull();
    expect(screen.queryByRole("link", { name: "BadData" })).toBeNull();
    expect(container.textContent).toContain("BadJS [blocked]");
    expect(container.textContent).toContain("BadData [blocked]");
    expect(container.textContent).not.toContain("RelBare [blocked]");
  });
});
