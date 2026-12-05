// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import StreamdownMarkdown from "./StreamdownMarkdown";
import {
  exactLocalFileCandidates,
  linkifyBareLocalFilePaths,
  parseLocalFileLink,
  sanitizeTrailingPathPunctuation,
  splitTrailingPathPunctuation,
} from "./MarkdownPathLink";

vi.mock("@/stores/workbench/explorer", () => ({
  requestExplorerFileOpen: vi.fn(),
}));

vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: vi.fn(),
}));

vi.mock("@/runtime/implementations/tauriCommands", () => ({
  openExternalEditor: vi.fn(async () => ({
    command: ["xdg-open", "/home/developer/Projects/app/src/App.tsx"],
    ok: true,
    target: "/home/developer/Projects/app/src/App.tsx",
  })),
}));

afterEach(() => {
  resetReferenceDataForTests();
  cleanup();
  vi.clearAllMocks();
});

describe("StreamdownMarkdown local file links", () => {
  it("marks markdown links with Lens link classes for branded styling", () => {
    render(
      <StreamdownMarkdown
        content={
          "See [docs](https://example.com/docs) and [/home/developer/Projects/app/src/App.tsx:90:](/home/developer/Projects/app/src/App.tsx:90:)"
        }
      />,
    );

    const links = screen.getAllByRole("link");
    expect(links[0].className).toContain("lens-markdown-link");
    expect(links[0].className).not.toContain("lens-markdown-link-local");
    expect(links[1].className).toContain("lens-markdown-link");
    expect(links[1].className).toContain("lens-markdown-link-local");
  });

  it("preserves authored dot segments for the host file-preview check", () => {
    expect(parseLocalFileLink({ href: "file://localhost/home/u/repo/symlink/%2e%2e/example.ts#L4" })?.path)
      .toBe("/home/u/repo/symlink/../example.ts");
  });

  it("parses full path and file URL targets with line metadata", () => {
    expect(
      parseLocalFileLink({
        href: "/home/developer/Projects/app/src/App.tsx:90:",
        text: "",
      }),
    ).toEqual({
      column: undefined,
      line: 90,
      path: "/home/developer/Projects/app/src/App.tsx",
      raw: "/home/developer/Projects/app/src/App.tsx:90:",
    });

    expect(
      parseLocalFileLink({
        href: "file:///home/developer/Projects/app/src/App.tsx#L12C4",
        text: "",
      }),
    ).toEqual({
      column: 4,
      line: 12,
      path: "/home/developer/Projects/app/src/App.tsx",
      raw: "file:///home/developer/Projects/app/src/App.tsx#L12C4",
    });

    expect(
      parseLocalFileLink({
        href: "https://example.com/src/App.tsx:90",
        text: "https://example.com/src/App.tsx:90",
      }),
    ).toBeNull();
  });

  it("is a file chip whose peek names the file and line, opens in Files on click, and keeps the external editor when pinned", async () => {
    const { requestExplorerFileOpen } = await import(
      "@/stores/workbench/explorer"
    );
    const { requestPaneActivation } = await import("@/ui/workbench/routing");

    render(
      <StreamdownMarkdown
        content={
          "See [/home/developer/Projects/app/src/App.tsx:90:](/home/developer/Projects/app/src/App.tsx:90:)"
        }
      />,
    );

    const chip = screen.getByRole("link");
    expect(chip.classList.contains("lens-refchip--file")).toBe(true);
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    fireEvent.pointerMove(chip, { pointerType: "mouse" });

    const peek = await screen.findByRole("tooltip", {}, { timeout: 3000 });
    await waitFor(() => expect(peek.textContent).toContain("App.tsx"));
    expect(peek.textContent).toContain(":90");
    expect(peek.querySelector(".lens-peek-path")?.textContent).toBe("/home/developer/Projects/app/src/");

    fireEvent.click(chip);
    expect(requestPaneActivation).toHaveBeenCalledWith("files", { reveal: true, filesMode: "edit" });
    expect(requestExplorerFileOpen).toHaveBeenCalledWith(
      "/home/developer/Projects/app/src/App.tsx",
    );

    // The redesigned file peek's Open in app opens the exact spelled path.
    const open = within(peek).getByRole("button", { name: "Open in app" });
    fireEvent.click(open);
    expect(requestExplorerFileOpen).toHaveBeenCalledTimes(2);
    expect(requestExplorerFileOpen).toHaveBeenLastCalledWith(
      "/home/developer/Projects/app/src/App.tsx",
    );
  });

  it("formats bare absolute local paths into links that use the existing hover affordance", async () => {
    const { requestExplorerFileOpen } = await import(
      "@/stores/workbench/explorer"
    );
    const { requestPaneActivation } = await import("@/ui/workbench/routing");
    const path =
      "/home/developer/.config/superpowers/worktrees/egregore-nexus/dexter-durable-codex-resume-intent";

    render(<StreamdownMarkdown content={`Open ${path}`} />);

    const link = await screen.findByRole("link", { name: path });
    expect(link.className).toContain("lens-markdown-link-local");

    fireEvent.click(link);
    expect(requestPaneActivation).toHaveBeenCalledWith("files", { reveal: true, filesMode: "edit" });
    expect(requestExplorerFileOpen).toHaveBeenCalledWith(path);
  });

  it("does not rewrite local paths inside code spans", () => {
    const path =
      "/home/developer/.config/superpowers/worktrees/egregore-nexus/dexter-durable-codex-resume-intent";

    render(<StreamdownMarkdown content={`Keep \`${path}\` literal`} />);

    expect(screen.queryByRole("link", { name: path })).toBeNull();
    expect(screen.getByText(path)).toBeTruthy();
  });

  it("does not auto-link app-route shaped slash paths as files", () => {
    render(<StreamdownMarkdown content={"Route /admin/requests stays text"} />);

    expect(screen.queryByRole("link", { name: "/admin/requests" })).toBeNull();
    expect(screen.getByText(/\/admin\/requests/)).toBeTruthy();
  });
});

describe("Markdown links to local files from any harness", () => {
  const FILE = "/home/developer/.local/state/nexus/nightly-merge/gateway/src/server/api/router.ts";

  // agy writes file URLs with a #L fragment; Codex and Claude write absolute
  // paths with :line (or a #L fragment). All open the file like a bare path.
  it.each([
    ["agy: file URL with #L line", `[\`router.ts\`](file://${FILE}#L190)`, 190],
    ["file URL without a line", `[router.ts](file://${FILE})`, undefined],
    ["file URL with :line", `[router.ts](file://${FILE}:190)`, 190],
    ["file URL with a #L range", `[router.ts](file://${FILE}#L190-L200)`, 190],
    ["file URL on localhost", `[router.ts](file://localhost${FILE}#L190)`, 190],
    ["file URL in the angle form", `[router.ts](<file://${FILE}#L190>)`, 190],
    ["Codex: absolute path with :line", `[router.ts](${FILE}:190)`, 190],
    ["Claude: absolute path with #L", `[router.ts](${FILE}#L190)`, 190],
    ["absolute path", `[router.ts](${FILE})`, undefined],
  ])("%s renders as a Lens path link and opens the file", async (_form, content, line) => {
    const { requestExplorerFileOpen } = await import("@/stores/workbench/explorer");
    const { requestPaneActivation } = await import("@/ui/workbench/routing");
    const view = render(<StreamdownMarkdown content={`See ${content}.`} />);
    expect(view.container.textContent).not.toContain("[blocked]");
    const link = screen.getByRole("link", { name: "router.ts" });
    expect(link.className).toContain("lens-markdown-link-local");
    const parsed = parseLocalFileLink({ href: link.getAttribute("href") ?? "" });
    expect(parsed?.path).toBe(FILE);
    expect(parsed?.line).toBe(line);
    fireEvent.click(link);
    expect(requestPaneActivation).toHaveBeenCalledWith("files", { reveal: true, filesMode: "edit" });
    expect(requestExplorerFileOpen).toHaveBeenCalledWith(FILE);
  });

  it("decodes a percent-encoded file URL, keeping spaces in the path", async () => {
    const { requestExplorerFileOpen } = await import("@/stores/workbench/explorer");
    render(<StreamdownMarkdown content="[notes](file:///home/developer/My%20Docs/notes.md#L3)" />);
    fireEvent.click(screen.getByRole("link", { name: "notes" }));
    expect(requestExplorerFileOpen).toHaveBeenCalledWith("/home/developer/My Docs/notes.md");
  });

  it.each([
    ["javascript:", "[x](javascript:alert(1))"],
    ["data:", "[x](data:text/html,hi)"],
    ["an unknown scheme", `[x](cci:7://file://${FILE})`],
    ["a file URL on another host", `[x](file://fileserver${FILE})`],
  ])("still blocks %s", (_kind, content) => {
    const view = render(<StreamdownMarkdown content={content} />);
    expect(view.container.querySelector("a")).toBeNull();
    expect(view.container.textContent).toContain("[blocked]");
  });

  it("leaves a file URL inside a code span as code", () => {
    const view = render(<StreamdownMarkdown content={`Literal \`[x](file://${FILE})\` here`} />);
    expect(view.container.querySelector("a")).toBeNull();
    expect(view.container.textContent).toContain(`[x](file://${FILE})`);
  });
});

describe("trailing punctuation, bracket wrappers, and balanced internal brackets", () => {
  it("splits trailing punctuation while preserving balanced internal brackets", () => {
    expect(splitTrailingPathPunctuation("/home/developer/Downloads/temp/x.md):")).toEqual([
      "/home/developer/Downloads/temp/x.md",
      "):",
    ]);
    expect(splitTrailingPathPunctuation("/home/developer/Downloads/temp/report(1).pdf):")).toEqual([
      "/home/developer/Downloads/temp/report(1).pdf",
      "):",
    ]);
    expect(splitTrailingPathPunctuation("/home/developer/Downloads/temp/dir(1))")).toEqual([
      "/home/developer/Downloads/temp/dir(1)",
      ")",
    ]);
    expect(splitTrailingPathPunctuation("/home/developer/Downloads/temp/x.md:42):")).toEqual([
      "/home/developer/Downloads/temp/x.md:42",
      "):",
    ]);
    expect(splitTrailingPathPunctuation("/home/developer/Downloads/temp/x.md#L12):")).toEqual([
      "/home/developer/Downloads/temp/x.md#L12",
      "):",
    ]);
    expect(splitTrailingPathPunctuation("/tmp/x[1].md]:")).toEqual(["/tmp/x[1].md", "]:"]);
  });

  it("computes exactLocalFileCandidates only for stripped trailing punctuation and never for :line or #L", () => {
    expect(
      exactLocalFileCandidates(
        "/home/developer/Downloads/temp/x.md",
        "/home/developer/Downloads/temp/x.md",
        "):",
      ),
    ).toEqual([
      "/home/developer/Downloads/temp/x.md):",
      "/home/developer/Downloads/temp/x.md)",
    ]);
    expect(exactLocalFileCandidates("/tmp/notes.md!", "/tmp/notes.md")).toEqual([]);
    expect(exactLocalFileCandidates("/tmp/notes.md", "/tmp/notes.md", "!")).toEqual(["/tmp/notes.md!"]);
    expect(exactLocalFileCandidates("/home/u/notes.md", "/home/u/notes.md", undefined, "!")).toEqual([
      "/home/u/notes.md!",
    ]);
    expect(exactLocalFileCandidates("/tmp/x.md", "/tmp/x.md", "/../secret")).toEqual([]);
    expect(sanitizeTrailingPathPunctuation("):")).toBe("):");
    expect(sanitizeTrailingPathPunctuation("/../secret")).toBeUndefined();
    expect(sanitizeTrailingPathPunctuation(".".repeat(17))).toBeUndefined();
    expect(exactLocalFileCandidates("/tmp/App.tsx:90:", "/tmp/App.tsx")).toEqual([]);
    expect(exactLocalFileCandidates("/tmp/x.md:42", "/tmp/x.md", "):")).toEqual([]);
    expect(exactLocalFileCandidates("/tmp/x.md#L12", "/tmp/x.md", "):")).toEqual([]);
    expect(exactLocalFileCandidates("/tmp/x.md", "/tmp/x.md")).toEqual([]);
  });

  it.each([
    ["Owner's real case", "(note, /home/developer/Downloads/temp/x.md):", "(note, ", "/home/developer/Downloads/temp/x.md", "):"],
    ["parens", "(/home/a/x.md)", "(", "/home/a/x.md", ")"],
    ["brackets", "[/home/a/x.md]", "[", "/home/a/x.md", "]"],
    ["braces", "{/home/a/x.md}", "{", "/home/a/x.md", "}"],
    ["angles", "</home/a/x.md>", "<", "/home/a/x.md", ">"],
    ["double quotes", '"/home/a/x.md"', '"', "/home/a/x.md", '"'],
    ["single quotes", "'/home/a/x.md'", "'", "/home/a/x.md", "'"],
    ["curly double quotes", "“/home/a/x.md”", "“", "/home/a/x.md", "”"],
    ["curly single quotes", "‘/home/a/x.md’", "‘", "/home/a/x.md", "’"],
    ["brackets with internal brackets and colon", "[/home/a/x[1].md]:", "[", "/home/a/x\\[1\\].md", "]:"],
    ["parens with internal parens and bang", "(/home/a/report(1).pdf)!", "(", "/home/a/report(1).pdf", ")!"],
  ])("linkifies %s with wrappers and punctuation outside the link", (_label, input, before, targetPath, after) => {
    const out = linkifyBareLocalFilePaths(input);
    expect(out.startsWith(before)).toBe(true);
    expect(out.endsWith(after)).toBe(true);
    expect(out).toContain(`[${targetPath}](`);
  });

  it.each([":", ",", ".", ";", "!", "?", "):", ").", "”", "’", '"', "'"])(
    "strips trailing %s from bare absolute paths while keeping explicit destinations literal",
    (punct) => {
      const path = "/home/a/x.md";
      const out = linkifyBareLocalFilePaths(`See ${path}${punct}`);
      expect(out).toBe(`See [${path}](${path})${punct}`);
      expect(splitTrailingPathPunctuation(`${path}${punct}`)).toEqual([path, punct]);
      expect(parseLocalFileLink({ href: `${path}${punct}` })?.path).toBe(`${path}${punct}`);
    },
  );

  it("protects authored Markdown links containing balanced or escaped parens in destinations", () => {
    const input = "See [doc](/home/a/report(1).pdf) and [escaped](/home/a/report\\(1\\).pdf).";
    expect(linkifyBareLocalFilePaths(input)).toBe(input);
  });

  it("renders Operator's exact case '(note, /home/operator/Downloads/temp/x.md):' as a ready chip with): outside", async () => {
    const { requestExplorerFileOpen } = await import("@/stores/workbench/explorer");
    const realPath = "/home/developer/Downloads/temp/x.md";
    const readFile = vi.fn(async (path: string) => {
      if (path === realPath) {
        return { path, automatic_preview: true, contents: "# x", lines: 1, tokens: 0, size_bytes: 3, binary: false };
      }
      throw new Error(`No file at ${path}`);
    });
    installLensRuntime(
      createTestRuntime({
        workspace: { readFile },
      } as never),
    );

    const view = render(
      <StreamdownMarkdown content="(note, /home/developer/Downloads/temp/x.md):" />,
    );

    const chip = await screen.findByRole("link", { name: realPath });
    await waitFor(() => expect(chip.getAttribute("data-chip-state")).toBe("ready"));
    expect(chip.getAttribute("aria-description")).toBeNull();
    expect(chip.hasAttribute("data-trailing-punct")).toBe(false);
    expect(chip.querySelector(".lens-refchip-tail")?.getAttribute("data-label")).toBe("/x.md");
    expect(view.container.textContent).toBe(`(note, ${realPath}):`);

    fireEvent.click(chip);
    expect(requestExplorerFileOpen).toHaveBeenCalledWith(realPath);
  });

  it("renders wrapped and balanced-bracket paths cleanly in mounted StreamdownMarkdown", async () => {
    const existing = new Set([
      "/home/a/report(1).pdf",
      "/home/a/x[1].md",
      "/home/a/dir(1)",
    ]);
    installLensRuntime(
      createTestRuntime({
        workspace: {
          readFile: async (path: string) => {
            if (existing.has(path)) {
              return { path, automatic_preview: true, contents: "", lines: 0, tokens: 0, size_bytes: 10, binary: false };
            }
            throw new Error(`No file at ${path}`);
          },
        },
      } as never),
    );

    const view = render(
      <StreamdownMarkdown content="Check (/home/a/report(1).pdf): and [/home/a/x[1].md]: and (/home/a/dir(1))." />,
    );
    for (const path of existing) {
      const link = await screen.findByRole("link", { name: path });
      await waitFor(() => expect(link.getAttribute("data-chip-state")).toBe("ready"));
    }
    expect(view.container.textContent).toBe(
      "Check (/home/a/report(1).pdf): and [/home/a/x[1].md]: and (/home/a/dir(1)).",
    );
  });
});
