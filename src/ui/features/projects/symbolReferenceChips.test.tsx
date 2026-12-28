// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { ProjectSymbolMatch } from "@/runtime/types/projects";
import { localizeMarkdownFileUrls } from "@/ui/features/chat/rendering/localFileLink";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
import PeekCard from "@/ui/features/references/chips/peekCards";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import CodeMirrorViewer from "@/ui/features/editor/CodeMirrorViewer";
import {
  formatSymbolLink,
  parseSymbolHref,
  parseSymbolLink,
  parseSymbolShorthand,
  parseSymbolUri,
  symbolRefHref,
} from "./symbolUri";

const explorerOpenMock = vi.hoisted(() => ({
  requestExplorerFileOpen: vi.fn(),
  requestPaneActivation: vi.fn(() => "files-main"),
}));

vi.mock("@/stores/workbench/explorer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/workbench/explorer")>()),
  requestExplorerFileOpen: explorerOpenMock.requestExplorerFileOpen,
}));

vi.mock("@/ui/workbench/routing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/workbench/routing")>()),
  requestPaneActivation: explorerOpenMock.requestPaneActivation,
}));

const PROJECT_ID = "00000000000000000000000000000002";
const SYMBOL_URI = `lens://project/${PROJECT_ID}/symbol/openFileInApp`;
const REPO_SYMBOL_URI = `lens://project/${PROJECT_ID}/symbol/egregore-lens/openFileInApp`;
const PATH_SYMBOL_URI = `lens://project/${PROJECT_ID}/symbol/src/ui/referenceSource.ts#openFileInApp`;

function makeMatch(patch: Partial<ProjectSymbolMatch> = {}): ProjectSymbolMatch {
  return {
    query: "openFileInApp",
    name: "openFileInApp",
    kind: "function",
    repo: "egregore-lens",
    resource_id: "res_lens",
    path: "/workspace/egregore-lens/src/ui/referenceSource.ts",
    relative_path: "src/ui/referenceSource.ts",
    line: 88,
    signature: "export function openFileInApp(path: string, layout?: ..., line?: number): void {",
    ...patch,
  };
}

describe("function and symbol reference chips", () => {
  beforeEach(() => {
    resetReferenceDataForTests();
    explorerOpenMock.requestExplorerFileOpen.mockReset();
    explorerOpenMock.requestPaneActivation.mockClear();
  });

  afterEach(() => {
    cleanup();
    resetReferenceDataForTests();
  });

  it("parses and formats canonical symbol URIs and shorthands while rejecting traversal", () => {
    const plain = parseSymbolUri(SYMBOL_URI);
    expect(plain).toEqual({ projectId: PROJECT_ID, name: "openFileInApp" });
    expect(formatSymbolLink(plain!)).toBe(SYMBOL_URI);
    expect(parseSymbolHref(symbolRefHref(plain!))).toEqual(plain);

    const byRepo = parseSymbolUri(REPO_SYMBOL_URI);
    expect(byRepo).toEqual({ projectId: PROJECT_ID, repo: "egregore-lens", name: "openFileInApp" });
    expect(formatSymbolLink(byRepo!)).toBe(REPO_SYMBOL_URI);

    const byPath = parseSymbolUri(PATH_SYMBOL_URI);
    expect(byPath).toEqual({
      projectId: PROJECT_ID,
      path: "src/ui/referenceSource.ts",
      name: "openFileInApp",
    });
    expect(formatSymbolLink(byPath!)).toBe(PATH_SYMBOL_URI);

    expect(parseSymbolShorthand("symbol:ProjectsService.resolve_symbols")).toEqual({
      name: "ProjectsService.resolve_symbols",
    });
    expect(parseSymbolShorthand("symbol:egregore-lens@openFileInApp")).toEqual({
      repo: "egregore-lens",
      name: "openFileInApp",
    });
    expect(parseSymbolLink("symbol:src/docs.py#_validate_page_text")).toEqual({
      path: "src/docs.py",
      name: "_validate_page_text",
    });

    // Reject traversal, invalid identifiers, query strings, and wrong kinds.
    expect(parseSymbolUri(`lens://project/${PROJECT_ID}/symbol/../secret.py#foo`)).toBeNull();
    expect(parseSymbolUri(`lens://project/${PROJECT_ID}/symbol/123bad`)).toBeNull();
    expect(parseSymbolUri(`lens://project/${PROJECT_ID}/symbol/openFileInApp?x=1`)).toBeNull();
    expect(parseSymbolUri(`lens://project/${PROJECT_ID}/plans/foo`)).toBeNull();
    expect(parseSymbolShorthand("symbol:../a.py#foo")).toBeNull();
    expect(parseSymbolShorthand("symbol:999bad")).toBeNull();
  });

  it("rewrites Markdown symbol links to sanitizer-safe #lens-ref:symbol hrefs", () => {
    const out = localizeMarkdownFileUrls(
      `Call [open helper](${PATH_SYMBOL_URI}) or [short](symbol:egregore-lens@openFileInApp).`,
    );
    expect(out).toContain(
      symbolRefHref({ projectId: PROJECT_ID, path: "src/ui/referenceSource.ts", name: "openFileInApp" }),
    );
    expect(out).toContain(symbolRefHref({ repo: "egregore-lens", name: "openFileInApp" }));
  });

  it("renders interactive symbol chips across Markdown and ReferenceText and opens definition at line in Files", async () => {
    const match = makeMatch();
    const resolveSymbols = vi.fn(async () => [match]);
    const base = createTestRuntime();
    const runtime = {
      ...base,
      projects: {
        ...base.projects,
        resolveSymbols,
      },
    };

    render(
      <LensRuntimeProvider runtime={runtime}>
        <div>
          <StreamdownMarkdown
            mode="static"
            content={`See [file opener](${PATH_SYMBOL_URI}) and bare ${SYMBOL_URI}.`}
          />
          <p data-testid="ref-text">
            <ReferenceText
              projectId={PROJECT_ID}
              text="Also symbol:egregore-lens@openFileInApp and `symbol:openFileInApp`."
            />
          </p>
        </div>
      </LensRuntimeProvider>,
    );

    const authored = await screen.findByText("file opener");
    const chip = authored.closest("a.lens-refchip--symbol") as HTMLAnchorElement | null;
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute("data-lens-symbol-link")).toBe(PATH_SYMBOL_URI);

    await waitFor(() => {
      expect(resolveSymbols).toHaveBeenCalledWith(PROJECT_ID, [
        { name: "openFileInApp", path: "src/ui/referenceSource.ts" },
      ]);
    });

    const refTextContainer = screen.getByTestId("ref-text");
    expect(refTextContainer.querySelectorAll("a.lens-refchip--symbol")).toHaveLength(2);

    // Clicking the chip opens the definition file at its exact line in Files.
    fireEvent.click(chip!);
    expect(explorerOpenMock.requestExplorerFileOpen).toHaveBeenCalledWith(
      "/workspace/egregore-lens/src/ui/referenceSource.ts",
      expect.objectContaining({ line: 88 }),
    );
  });

  it("a yes to showing one code name's file is not a yes to the next one's", async () => {
    const base = createTestRuntime();
    const read = vi.fn(async (path: string, _root: unknown, _bytes: number) => ({ path, contents: "one\ntwo", size_bytes: 8, automatic_preview: false }));
    const at = (name: string) => makeMatch({ name, path: `/workspace/${name}.ts`, relative_path: `${name}.ts`, line: 1 });
    const runtime = {
      ...base,
      workspace: { ...base.workspace, readFile: read as never },
      projects: { ...base.projects, resolveSymbols: vi.fn(async (_project: string, [asked]: readonly { name: string }[]) => [at(asked.name)]) as never },
    };
    const toggled = vi.fn();
    const card = (name: string) => (
      <LensRuntimeProvider runtime={runtime}>
        <PeekCard target={{ kind: "symbol", symbol: { name }, projectId: PROJECT_ID }} actions={{}} expanded onExpand={toggled} />
      </LensRuntimeProvider>
    );
    const view = render(card("alpha"));
    // The frame was open already, for something else: this file still waits for its own yes.
    const expand = await screen.findByRole("button", { name: "Expand" });
    fireEvent.click(expand);
    expect(toggled).not.toHaveBeenCalled();
    await screen.findByRole("button", { name: "Collapse" });
    view.rerender(card("bravo"));
    expect(await screen.findByRole("button", { name: "Expand" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Collapse" })).toBeNull();
  });

  it("marks unresolved symbols as missing and jumps CodeMirrorViewer to requested focusLine", async () => {
    const resolveSymbols = vi.fn(async () => []);
    const base = createTestRuntime();
    const runtime = {
      ...base,
      projects: {
        ...base.projects,
        resolveSymbols,
      },
    };

    const view = render(
      <LensRuntimeProvider runtime={runtime}>
        <ReferenceText projectId={PROJECT_ID} text="Missing symbol:doesNotExistHere." />
      </LensRuntimeProvider>,
    );

    await waitFor(() => {
      const chip = view.container.querySelector("a.lens-refchip--symbol");
      expect(chip?.getAttribute("data-chip-state")).toBe("missing");
    });

    cleanup();

    const onCursorChange = vi.fn();
    const cm = render(
      <CodeMirrorViewer
        path="/workspace/example.ts"
        contents={"line 1\nline 2\nexport function targetFn() {}\nline 4\n"}
        focusLine={{ line: 3, nonce: 1 }}
        onCursorChange={onCursorChange}
      />,
    );
    const editor = EditorView.findFromDOM(cm.container.querySelector<HTMLElement>(".cm-editor")!)!;
    const activeLine = editor.state.doc.lineAt(editor.state.selection.main.head).number;
    expect(activeLine).toBe(3);
  });
});
