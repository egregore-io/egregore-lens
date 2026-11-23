// @vitest-environment jsdom
// The panel beside the file: one block's threads through the shared
// CommentThreads (real port, real runtime bindings; only the backend behind
// `window.lensElectron` is fake), and a new comment placed on that block.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import * as domain from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { FileCommentPanel } from "./FileCommentPanel";
import type { FileCommentFocus } from "./fileComments";

const backend = createFakeActionItemsBackend();
const PATH = "/repo/docs/plan.md";
const BLOCKS = [
  { start: 1, end: 1, kind: "heading" as const },
  { start: 3, end: 3, kind: "paragraph" as const },
  { start: 5, end: 7, kind: "table" as const },
];

async function fileThread(startLine: number, endLine: number, body: string) {
  const thread = await domain.openCommentThread({
    kind: "file", v: 1, path: PATH, startLine, endLine, block: "paragraph", anchor: `line ${startLine}`,
  });
  await domain.appendComment(thread.id, { kind: "note", body });
  return thread;
}

function focusOn(block: (typeof BLOCKS)[number]): Extract<FileCommentFocus, { kind: "block" }> {
  return {
    kind: "block", path: PATH, block, blocks: BLOCKS,
    placement: { startLine: block.start, endLine: block.end, block: block.kind, anchor: "| A | B |" },
  };
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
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

describe("file comment panel", () => {
  it("shows only the block's threads and places a new one on the block's lines", async () => {
    await fileThread(3, 3, "About the paragraph");
    await fileThread(6, 6, "About the table");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    render(<FileCommentPanel focus={focusOn(BLOCKS[2])} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    expect(within(panel).getByText("L5–7")).toBeTruthy();
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(1));
    expect(within(panel).getByRole("article").textContent).toContain("About the table");
    expect(within(panel).queryByText("About the paragraph")).toBeNull();

    fireEvent.click(within(panel).getByRole("button", { name: "New comment thread" }));
    const composer = await within(panel).findByRole("textbox", { name: "First comment of a new comment thread" });
    fireEvent.change(composer, { target: { value: "Who owns Build?" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(2));
    const opened = backend.state.calls.filter((call) => call.command === "comments.thread_open").at(-1);
    expect(opened?.args.subject).toEqual({
      kind: "file", v: 1, path: PATH, startLine: 5, endLine: 7, block: "table", anchor: "| A | B |",
    });
  });

  it("starts with a composer when the block has no thread yet", async () => {
    await fileThread(3, 3, "About the paragraph");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    render(<FileCommentPanel focus={focusOn(BLOCKS[0])} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    expect(await screen.findByRole("textbox", { name: "Start a comment thread" })).toBeTruthy();
    expect(screen.queryAllByRole("article")).toEqual([]);
  });
});
