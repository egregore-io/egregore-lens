// @vitest-environment jsdom
// Where the focus is after a comment is begun in the Files reader: the real
// margin beside the real panel, with only the backend behind the port fake.
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import * as domain from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { codeLineFocus } from "@/ui/features/comments/codeLineComments";
import { FileCommentMarks, FileCommentPanel, type FileCommentFocus } from "@/ui/features/comments/fileReader";
import { SourceMappedMarkdown } from "./SourceMappedMarkdown";

const PATH = "/repo/docs/plan.md";
const DOC = "# Plan\n\nFirst paragraph.\n\nSecond paragraph.";
const LINE = 30;
const backend = createFakeActionItemsBackend();

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  // jsdom has no layout: 30 px per source line.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect(this: Element) {
    const start = Number(this.getAttribute("data-source-start") ?? 1);
    const end = Number(this.getAttribute("data-source-end") ?? 0);
    const top = (start - 1) * LINE;
    const height = Math.max(0, end - start + 1) * LINE;
    return { top, height, bottom: top + height, left: 0, right: 600, width: 600, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  delete window.lensElectron;
  vi.restoreAllMocks();
});

function Reader({ doc, port }: { doc: string; port: ReturnType<typeof createRuntimeCommentsPort> }) {
  const [focus, setFocus] = useState<FileCommentFocus | null>(null);
  return (
    <>
      <input aria-label="Search files" />
      <button type="button" onClick={() => setFocus(codeLineFocus({ path: PATH, contents: doc, range: { start: 3, end: 3 }, marks: [] }))}>
        Comment on the source line
      </button>
      <FileCommentMarks path={PATH} contents={doc} marks={[]} focus={focus} onFocus={setFocus}>
        <SourceMappedMarkdown markdown={doc} />
      </FileCommentMarks>
      {focus?.kind === "place" ? (
        <FileCommentPanel focus={focus} contents={doc} marks={[]} port={port} onClose={() => setFocus(null)} onFocus={setFocus} />
      ) : null}
    </>
  );
}

const search = () => screen.getByRole("textbox", { name: "Search files" });
const box = (name = "Start a comment thread") => screen.getByRole("textbox", { name });

it("the add mark beside a paragraph puts the focus in the comment box, each time it is pressed", async () => {
  render(<Reader doc={DOC} port={createRuntimeCommentsPort(domainCommentsRuntime())} />);
  for (const line of ["L3", "L5", "L5"]) {
    search().focus();
    fireEvent.click(await screen.findByRole("button", { name: `Comment on this paragraph (${line})` }));
    await waitFor(() => expect(document.activeElement).toBe(box()));
  }
});

it("a change of the file under the open comment does not take the focus back", async () => {
  const port = createRuntimeCommentsPort(domainCommentsRuntime());
  const view = render(<Reader doc={DOC} port={port} />);
  fireEvent.click(await screen.findByRole("button", { name: "Comment on this paragraph (L3)" }));
  await waitFor(() => expect(document.activeElement).toBe(box()));
  search().focus();
  view.rerender(<Reader doc={`Intro.\n\n${DOC}`} port={port} />);
  await waitFor(() => expect(screen.getByRole("region", { name: "Comments on L5" })).toBeTruthy());
  expect(document.activeElement).toBe(search());
});

it("a comment on source lines gets the focus too, also beside a discussion that is there already", async () => {
  const thread = await domain.openCommentThread({
    kind: "file", v: 1, path: PATH, startLine: 3, endLine: 3, block: "code", anchor: "First paragraph.",
  });
  await domain.appendComment(thread.id, { kind: "note", body: "Already here" });
  render(<Reader doc={DOC} port={createRuntimeCommentsPort(domainCommentsRuntime())} />);
  search().focus();
  fireEvent.click(screen.getByRole("button", { name: "Comment on the source line" }));
  await waitFor(() => expect(document.activeElement).toBe(box("First comment of a new comment thread")));
});
