// @vitest-environment jsdom
// The comments beside a file as one column of cards: through the real panel
// and port, only the backend behind `window.lensElectron` is fake.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import * as domain from "@/runtime/implementations/tauriDomains";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { useFileReaderComments } from "./useFileReaderComments";

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => ({ state: { regions: { main: { activeSurfaceId: null } }, surfaces: {} } }),
}));
vi.mock("@/stores/session/sessions", () => ({
  useSessionStore: () => ({ sessionId: null, activeSessionMeta: null, toolCalls: [] }),
}));

const backend = createFakeActionItemsBackend();
beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
});
afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  delete window.lensElectron;
  vi.restoreAllMocks();
});

const file = (path: string) => ({ path, contents: "# Plan\n\nBoats leave at nine.\n\nBring a coat.\n", lines: 5, tokens: 3, size_bytes: 45, binary: false } as WorkspaceFileReadResult);
const blocks = [{ start: 3, end: 3, kind: "paragraph" as const }, { start: 5, end: 5, kind: "paragraph" as const }];
const opened = vi.fn();
function Reader({ path = "/repo/plan.md", keepOpen = true }: { path?: string; keepOpen?: boolean }) {
  const comments = useFileReaderComments({
    file: file(path), historical: false, refreshFile: async () => undefined,
    column: { keepOpen, openPaths: ["/repo/plan.md", "/repo/notes.md"], onOpenFile: opened },
  });
  const focus = comments.margin?.focus;
  return (
    <>
      <button type="button" onClick={comments.togglePanel}>Comments</button>
      <button type="button" onClick={() => {
        // The rendered text resolves a thread to its place.
        const mark = comments.margin?.marks.find(({ thread }) => focus?.kind === "thread" && thread.alias === focus.threadAlias);
        const at = blocks.find(({ start }) => start === mark?.thread.location?.startLine)!;
        comments.margin?.onFocus({ kind: "place", path, block: at, blocks, intent: "open", threadAlias: mark!.thread.alias,
          placement: { startLine: at.start, endLine: at.end, block: "paragraph", anchor: "" } });
      }}>Settle</button>
      <output>{comments.commentCount}</output>
      {comments.panel}
      {comments.waitingElsewhere}
    </>
  );
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
async function thread(path: string, line: number, anchor: string, ...bodies: string[]) {
  const made = await domain.openCommentThread({ kind: "file", v: 1, path, startLine: line, endLine: line, block: "paragraph", anchor });
  for (const body of bodies) await domain.appendComment(made.id, { kind: "note", body });
  return made;
}
const column = () => within(screen.getByRole("region", { name: "File comments" }));
const cards = () => within(column().getByRole("list", { name: "Comments on this file" })).getAllByRole("listitem")
  .filter((item) => item.classList.contains("file-comment-card"));

beforeEach(() => opened.mockReset());

it("shows every comment where it stands in the file, with its words, and says what is not sent", async () => {
  await thread("/repo/plan.md", 5, "Bring a coat.", "Or an umbrella?");
  const first = await thread("/repo/plan.md", 3, "Boats leave at nine.", "Which pier?", "The north one.");
  render(<Reader />);
  await screen.findByText("2", { selector: "output" });
  press("Comments");
  await column().findAllByText("Not sent yet");
  expect(cards().map((card) => card.textContent)).toEqual([
    expect.stringMatching(/^Boats leave at nine\..*The north one\.2 comments.*Not sent yet$/),
    expect.stringMatching(/^Bring a coat\..*Or an umbrella\?.*Not sent yet$/),
  ]);
  expect(column().queryByRole("textbox")).toBeNull();
  // The picked one opens in its place among the others.
  fireEvent.click(within(cards()[0]!).getByRole("button"));
  press("Settle");
  await within(cards()[0]!).findByRole("textbox", { name: `Comment on ${first.ref}` });
  expect(within(cards()[0]!).getByText("Which pier?")).toBeTruthy();
  expect(cards()).toHaveLength(2);
  expect(cards()[1]!.textContent).toMatch(/Or an umbrella/);
  fireEvent.click(column().getByRole("button", { name: "Close comments" }));
  expect(screen.queryByRole("region", { name: "File comments" })).toBeNull();
});

it("folds the resolved ones to one line, and opens one in its place there", async () => {
  const made = await thread("/repo/plan.md", 3, "Boats leave at nine.", "Which pier?");
  await thread("/repo/plan.md", 5, "Bring a coat.", "Or an umbrella?");
  render(<Reader />);
  await screen.findByText("2", { selector: "output" });
  press("Comments");
  expect(column().queryByRole("button", { name: /Resolved/ })).toBeNull();
  await act(async () => { await domain.closeCommentThread(made.id); });
  act(() => { window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT)); });
  const line = await column().findByRole("button", { name: "Resolved 1" });
  expect(line.getAttribute("aria-expanded")).toBe("false");
  expect(cards()).toHaveLength(1);
  fireEvent.click(line);
  fireEvent.click(column().getByRole("button", { name: /Which pier\?/ }));
  press("Settle");
  // The fold is still open around the conversation.
  fireEvent.click(await column().findByRole("button", { name: /Reopen/ }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  act(() => { window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT)); });
  await vi.waitFor(() => expect(cards()).toHaveLength(2));
  expect(column().queryByRole("button", { name: /Resolved/ })).toBeNull();
});

it("names the open files where a comment waits, and goes there", async () => {
  await thread("/repo/notes.md", 3, "x", "Not forgotten");
  render(<Reader />);
  press("Comments");
  fireEvent.click(await screen.findByRole("button", { name: "notes.md: 1 comment not sent yet" }));
  expect(opened).toHaveBeenCalledExactlyOnceWith("/repo/notes.md");
});

it.each([[true, 1], [false, 0]])("with room it stays open from file to file: %s", async (keepOpen, columns) => {
  const view = render(<Reader keepOpen={keepOpen} />);
  press("Comments");
  view.rerender(<Reader keepOpen={keepOpen} path="/repo/notes.md" />);
  expect(screen.queryAllByRole("region", { name: "File comments" })).toHaveLength(columns);
});
