// @vitest-environment jsdom
// Nothing written in a file's comments is lost: through the real panel and
// port, only the backend behind `window.lensElectron` is fake.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import * as domain from "@/runtime/implementations/tauriDomains";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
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

const file = (path: string) => ({ path, contents: "# Plan\n\nBoats leave at nine.\n", lines: 3, tokens: 3, size_bytes: 29, binary: false } as WorkspaceFileReadResult);
const words = { start: 3, end: 3, kind: "paragraph" as const };
function Reader({ path, threadAlias }: { path: string; threadAlias?: string }) {
  const comments = useFileReaderComments({ file: file(path), historical: false, refreshFile: async () => undefined });
  return (
    <>
      <button type="button" onClick={() => comments.margin?.onFocus({
        kind: "place", path, block: words, blocks: [words], intent: "create",
        placement: { startLine: 3, endLine: 3, block: "paragraph", anchor: "Boats leave at nine.", quote: "at nine" },
      })}>Comment on the words</button>
      <button type="button" onClick={() => comments.margin?.onFocus({
        kind: "place", path, block: words, blocks: [words], intent: "open", threadAlias,
        placement: { startLine: 3, endLine: 3, block: "paragraph", anchor: "Boats leave at nine." },
      })}>Open the thread</button>
      <button type="button" onClick={comments.togglePanel}>Comments</button>
      <button type="button" onClick={comments.close}>Close</button>
      <output>{comments.commentCount}</output>
      <output aria-label="Asked for">{comments.margin?.focus?.kind === "thread" ? comments.margin.focus.threadAlias : ""}</output>
      {comments.panel}
    </>
  );
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const field = () => screen.findByPlaceholderText<HTMLTextAreaElement>("Write a comment");

it("keeps a half written comment when the comments close, another file opens and the pane goes away", async () => {
  const view = render(<Reader path="/repo/plan.md" />);
  press("Comment on the words");
  fireEvent.change(await field(), { target: { value: "From the pier or" } });
  press("Close");
  expect(screen.queryByPlaceholderText("Write a comment")).toBeNull();
  press("Comments");
  press(/From the pier or.*Not saved yet/);
  expect((await field()).value).toBe("From the pier or");

  view.rerender(<Reader path="/repo/other.md" />);
  press("Comments");
  expect(screen.queryByText("From the pier or")).toBeNull();
  view.unmount();
  render(<Reader path="/repo/plan.md" />);
  press("Comments");
  press(/From the pier or.*Not saved yet/);
  fireEvent.change(await field(), { target: { value: "" } });
  press("Close");
  press("Comments");
  expect(screen.queryByText("Not saved yet")).toBeNull();
});

it("keeps a half written reply with its comment", async () => {
  const thread = await domain.openCommentThread({ kind: "file", v: 1, path: "/repo/plan.md", startLine: 3, endLine: 3, block: "paragraph", anchor: "Boats leave at nine." });
  await domain.appendComment(thread.id, { kind: "note", body: "Which pier?" });
  render(<Reader path="/repo/plan.md" threadAlias={thread.ref} />);
  await screen.findByText("1", { selector: "output" });
  press("Open the thread");
  fireEvent.change(await screen.findByRole("textbox"), { target: { value: "The north one, I" } });
  press("Close");
  press("Comment on the words");
  press(/The north one, I.*Not saved yet/);
  expect(screen.getByRole("status", { name: "Asked for" }).textContent).toBe(thread.ref);
  press("Open the thread");
  await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("The north one, I"));
});
