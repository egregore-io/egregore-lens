// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatCodeBlock } from "./ChatCodeBlock";
import { ChatMarkdownTable } from "./ChatMarkdownTable";
import StreamdownMarkdown from "./StreamdownMarkdown";
import {
  resetLanguageCacheForTesting,
  syntaxLanguageForFence,
} from "@/ui/features/editor/core/language";

const toastMock = vi.fn();
vi.mock("@/stores/toasts", () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}));

const CODE = 'const a = "x";\n// two\nconst b = 3;';

describe("ChatCodeBlock (wire dcCodeBlock affordances)", () => {
  beforeEach(() => {
    toastMock.mockReset();
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });
  afterEach(cleanup);

  it("renders a numbered gutter for every line", () => {
    const { container } = render(
      <ChatCodeBlock className="language-ts">{CODE}</ChatCodeBlock>,
    );
    const linenos = container.querySelectorAll(".lens-chat-code-lineno");
    expect(linenos.length).toBe(3);
    expect([...linenos].map((n) => n.textContent)).toEqual(["1", "2", "3"]);
  });

  it("numbers plain blocks with no highlighter too", () => {
    const { container } = render(
      <ChatCodeBlock data-block="true">{"one\ntwo"}</ChatCodeBlock>,
    );
    expect(container.querySelectorAll(".lens-chat-code-lineno").length).toBe(2);
  });

  it("copies the raw code (no line numbers) via the header chip", async () => {
    render(<ChatCodeBlock className="language-ts">{CODE}</ChatCodeBlock>);
    fireEvent.click(screen.getByRole("button", { name: /copy/i }));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(CODE);
    });
    expect(screen.getByRole("button", { name: /copied/i })).toBeTruthy();
  });

  it("names the file the author wrote after the language", async () => {
    render(<StreamdownMarkdown mode="static" content={"```ts title=\"my notes.ts\"\nconst a = 1;\n```\n\n```tsx file=src/Reader.tsx\nconst b = 2;\n```"} />);
    expect(await screen.findByText("my notes.ts")).toBeTruthy();
    expect(await screen.findByText("src/Reader.tsx")).toBeTruthy();
  });

  it("keeps inline code (no block, no language) unwrapped", () => {
    const { container } = render(<ChatCodeBlock>{"x"}</ChatCodeBlock>);
    expect(container.querySelector(".lens-chat-code")).toBeNull();
    expect(container.querySelector("code")).toBeTruthy();
  });

  it("highlights bash code blocks using the shared editor shell grammar", async () => {
    resetLanguageCacheForTesting();
    const bashCode = [
      "# deploy script",
      'export MODE="prod"',
      'echo --verbose "$HOME" && true',
    ].join("\n");
    const { container } = render(
      <ChatCodeBlock className="language-bash">{bashCode}</ChatCodeBlock>,
    );

    await waitFor(() => {
      expect(container.querySelector(".tok-comment")).toBeTruthy();
    });

    const comment = container.querySelector(".tok-comment") as HTMLElement;
    const keyword = container.querySelector(".tok-keyword") as HTMLElement;
    const fn = container.querySelector(".tok-function") as HTMLElement;
    const flag = container.querySelector(".tok-attributeName") as HTMLElement;
    const str = container.querySelector(".tok-string") as HTMLElement;

    expect(comment.textContent).toBe("# deploy script");
    expect(comment.style.color).toBe("var(--lens-syntax-comment)");
    expect(keyword.textContent).toBe("export");
    expect(keyword.style.color).toBe("var(--lens-syntax-keyword)");
    expect(fn.textContent).toBe("echo");
    expect(fn.style.color).toBe("var(--lens-syntax-function)");
    expect(flag.textContent).toBe("--verbose");
    expect(flag.style.color).toBe("var(--lens-syntax-attr)");
    expect(str.style.color).toBe("var(--lens-syntax-string)");

    // Copy still yields exact raw source text.
    fireEvent.click(screen.getByRole("button", { name: /copy/i }));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(bashCode);
    });
  });

  it("highlights json, yaml, rust, and sql via the editor language registry", async () => {
    const samples: Array<{ cls: string; code: string; selector: string }> = [
      { cls: "language-json", code: '{"enabled": true, "count": 42}', selector: ".tok-propertyName" },
      { cls: "language-yaml", code: "name: lens\nactive: true", selector: ".tok-atom" },
      { cls: "language-rust", code: 'pub fn main() { let x = "hi"; }', selector: ".tok-keyword" },
      { cls: "language-sql", code: "SELECT id FROM tickets WHERE done = 1;", selector: ".tok-keyword" },
    ];

    for (const sample of samples) {
      const { container, unmount } = render(
        <ChatCodeBlock className={sample.cls}>{sample.code}</ChatCodeBlock>,
      );
      await waitFor(() => {
        expect(container.querySelector(sample.selector)).toBeTruthy();
      });
      unmount();
    }
  });

  it("leaves unknown languages and oversized blocks as plain text", () => {
    expect(syntaxLanguageForFence("unknownlang")).toBeNull();
    expect(syntaxLanguageForFence("sh")).toBe("shell");
    expect(syntaxLanguageForFence("rs")).toBe("rust");

    const { container: unknownContainer } = render(
      <ChatCodeBlock className="language-unknownlang">{"const a = 1;"}</ChatCodeBlock>,
    );
    expect(unknownContainer.querySelector("[class^='tok-']")).toBeNull();

    const oversized = "const a = 1;\n".repeat(10_500); // > 120_000 chars
    const { container: bigContainer } = render(
      <ChatCodeBlock className="language-ts">{oversized}</ChatCodeBlock>,
    );
    expect(bigContainer.querySelector("[class^='tok-']")).toBeNull();
  });

  it("disables code ligatures across Markdown and editor styles", () => {
    const repoRoot = resolve(process.cwd());
    const resetCss = readFileSync(resolve(repoRoot, "src/ui/design/foundations/reset.css"), "utf8");
    const markdownCss = readFileSync(
      resolve(repoRoot, "src/app/styles/markdown-and-transcript.css"),
      "utf8",
    );
    const editorTheme = readFileSync(resolve(repoRoot, "src/ui/features/editor/core/theme.ts"), "utf8");

    expect(resetCss).toContain("font-variant-ligatures: none;");
    expect(resetCss).toContain('font-feature-settings: "liga" 0, "calt" 0;');
    expect(markdownCss).toContain("font-variant-ligatures: none;");
    expect(editorTheme).toContain('fontVariantLigatures: "none"');
  });
});

describe("ChatMarkdownTable (copyable transcript tables)", () => {
  beforeEach(() => {
    toastMock.mockReset();
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });
  afterEach(cleanup);

  it("serializes the rendered table back to markdown on copy", async () => {
    render(
      <ChatMarkdownTable>
        <thead>
          <tr>
            <th>Name</th>
            <th>Count</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>alpha</td>
            <td>1</td>
          </tr>
          <tr>
            <td>beta</td>
            <td>2</td>
          </tr>
        </tbody>
      </ChatMarkdownTable>,
    );
    fireEvent.click(screen.getByRole("button", { name: /copy/i }));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "| Name | Count |\n| --- | --- |\n| alpha | 1 |\n| beta | 2 |",
      );
    });
  });

  it("keeps the width a person gave a column when the message is drawn again", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 200 } as DOMRect);
    const table = (
      <ChatMarkdownTable>
        <thead><tr><th>Task</th><th>State</th></tr></thead>
        <tbody><tr><td>paint</td><td>open</td></tr></tbody>
      </ChatMarkdownTable>
    );
    const widths = () => [...document.querySelectorAll("col")].map((col) => col.style.width);
    const first = render(table);
    fireEvent.focus(screen.getByRole("button", { name: /copy/i }));
    fireEvent.keyDown(screen.getByRole("separator", { name: "Width of Task" }), { key: "ArrowRight" });
    expect(widths()).toEqual(["55%", "45%"]);
    first.unmount();

    render(table);
    expect(widths()).toEqual(["55%", "45%"]);
    fireEvent.focus(screen.getByRole("button", { name: /copy/i }));
    fireEvent.doubleClick(screen.getByRole("separator", { name: "Width of Task" }));
    expect(widths()).toEqual([]);
    vi.restoreAllMocks();
  });
});
