// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommentEntryView, CommentsChange, CommentsPort, CommentSubjectInput, CommentThreadPageView } from "@/ports/comments/CommentsPort";
import { PeekDiscussion } from "./PeekDiscussion";
import { ReferencePeek } from "./ReferencePeek";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { addressingPort, kitDelivery, linkedAgent, nexusSend, rosterAgent } from "@/ui/features/explorer/review/reviewSendTestKit";

vi.mock("@/stores/extensions/commentDelivery", () => ({ useProjectCommentDelivery: vi.fn(() => null) }));

const ports = vi.hoisted(() => ({ current: null as CommentsPort | null }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => ports.current }));
vi.mock("./ReferencePeek", async original => {
  const real = await original<typeof import("./ReferencePeek")>();
  return { ...real, usePeekDiscussion() {
    const inside = real.useInsidePeek();
    const host = real.usePeekDiscussion();
    const [discussionOpen, setDiscussionOpen] = React.useState(false);
    return inside ? host : { discussionOpen, setDiscussionOpen };
  }};
});
vi.mock("./peekCards", () => ({
  default: () => <PeekDiscussion subject={subject} alias="T-42" renderFooter={toggle =>
    <footer className="lens-peek-foot">{toggle}</footer>} />,
}));

function entry(id: number, threadId = "t-a"): CommentEntryView {
  return { id: String(id), threadId, alias: "TH-1#" + id, number: id, author: { kind: "user", label: "You" }, provenance: "local",
    body: "Line " + id, createdAt: Date.now(), delivery: [] };
}
function thread(id: string, n: number, state: "open" | "closed" = "open"): CommentThreadPageView {
  return { thread: { id, alias: "TH-" + n, title: null, subjectAlias: "T-42", entryCount: 3, createdAt: 0, closedAt: null, state },
    entries: [entry(1, id), entry(2, id), entry(3, id)], olderEntries: null };
}
const subject = { kind: "task", taskId: "real-task", alias: "T-42" } satisfies CommentSubjectInput;
const decision = { kind: "decision", decisionId: "real-decision", alias: "D-9", projectId: "p-5" } satisfies CommentSubjectInput;
let pages: CommentThreadPageView[];
const listeners = new Set<(change: CommentsChange) => void>();
const api = {
  subjectKey: (s: CommentSubjectInput) => s.kind === "task" ? s.taskId : s.kind === "decision" ? s.decisionId : s.kind === "element" ? s.elementId : s.path,
  listTaskSummaries: vi.fn(), listDecisionSummaries: vi.fn(), listThreads: vi.fn(), openThread: vi.fn(),
  appendComment: vi.fn(), listRecipients: vi.fn(), subscribe: (listener: (change: CommentsChange) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};
function peek(s: Extract<CommentSubjectInput, { kind: "task" | "decision" }> = subject) {
  return render(<PeekDiscussion subject={s} alias={s.kind === "decision" ? "D-9" : "T-42"} renderFooter={btn => <footer>{btn}</footer>} />);
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useProjectCommentDelivery).mockReturnValue(null);
  pages = [thread("t-a", 1)];
  api.listThreads.mockImplementation(async () => ({ threads: pages, olderThreads: null, subjectClosed: null }));
  api.listTaskSummaries.mockImplementation(async () => [{ taskId: "real-task", count: pages.reduce((sum,p) => sum + p.thread.entryCount, 0) }]);
  api.listDecisionSummaries.mockResolvedValue([]);
  api.listRecipients.mockResolvedValue([]);
  ports.current = api as unknown as CommentsPort;
});
afterEach(cleanup);
it.each([
  [subject, { kind: "task", taskId: "real-task" }], [decision, { kind: "decision", decisionId: "real-decision" }],
])("watches its own subject for the count: %o", (s, watched) => {
  const subscribe = vi.spyOn(api, "subscribe");
  peek(s);
  expect(subscribe).toHaveBeenCalledWith(expect.any(Function), watched);
  subscribe.mockRestore();
});
it.each([subject, decision])("uses the $kind recipient rule for a leading mention", async s => {
  const owner = linkedAgent("owner", "ray", "a_ray", "p-5");
  const { send } = nexusSend({ bot: "Busy" });
  const receipts = addressingPort();
  ports.current = { ...api, ...receipts } as unknown as CommentsPort;
  vi.mocked(useProjectCommentDelivery).mockReturnValue(kitDelivery([owner], {
    owner, send, rosterTargets: [rosterAgent("a_bot", "bot")],
  }));
  if (s.kind === "decision") {
    pages = [];
    api.openThread.mockImplementation(async () => {
      pages = [thread("new", 1)];
      return pages[0].thread;
    });
  }
  api.appendComment.mockImplementation(async (id: string, body: string) => {
    const saved = { ...entry(4, id), body };
    pages = [{ ...pages[0], entries: [...pages[0].entries, saved] }];
    return saved;
  });
  const panel = () => <PeekDiscussion subject={s} alias={s.alias} taskOwner={{ projectId: "p-5", assigneeId: "a_ray" }}
    renderFooter={btn => <footer>{btn}</footer>} />;
  const view = render(panel());
  fireEvent.click(await screen.findByRole("button", { name: /Discussion,/ }));
  const input = await screen.findByRole("textbox");
  expect(useProjectCommentDelivery).toHaveBeenCalledWith(s.kind === "task"
    ? { projectId: "p-5", assigneeId: "a_ray" } : { projectId: "p-5" });
  fireEvent.change(input, { target: { value: "@bo" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect((input as HTMLInputElement).value).toBe("@bot ");
  fireEvent.change(input, { target: { value: "@bot check" } });
  const includesOwner = s.kind === "decision";
  expect(input.parentElement!.querySelectorAll(".lens-comments-mention-chip")).toHaveLength(includesOwner ? 2 : 1);
  vi.mocked(useProjectCommentDelivery).mockReturnValue(kitDelivery([owner], {
    owner, send, rosterTargets: [rosterAgent("a_new_bot", "bot")],
  }));
  view.rerender(panel());
  fireEvent.click(screen.getByRole("button", { name: includesOwner ? "Send to ray, bot" : "Send to bot" }));
  expect(await screen.findByText(/Not sent to @bot: Busy/)).toBeTruthy();
  expect(Boolean(screen.queryByText(/Sent to @ray/))).toBe(includesOwner);
  expect(api.appendComment).toHaveBeenCalledWith(s.kind === "task" ? "t-a" : "new", includesOwner ? "@ray @bot check" : "@bot check");
  expect(send.mock.calls.map(([target]) => target.label)).toEqual(includesOwner ? ["ray", "bot"] : ["bot"]);
  expect(send.mock.calls.at(-1)![0].direct?.agentId).toBe("a_new_bot");
  expect(receipts.recordReceipt).toHaveBeenCalledTimes(includesOwner ? 2 : 1);
});
it("lazily reads the two newest entries and posts once to the displayed thread", async () => {
  let finish!: (value: CommentEntryView) => void;
  api.appendComment.mockImplementation(() => new Promise<CommentEntryView>(resolve => { finish = resolve; }));
  peek();
  const toggle = await screen.findByRole("button", { name: "Discussion, 3 comments" });
  expect(api.listThreads).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  const input = await screen.findByRole("textbox", { name: "Reply or ask on T-42" });
  expect(api.listThreads).toHaveBeenCalledWith(subject, expect.objectContaining({entryLimit: 2}));
  expect(screen.queryByText("Line 1")).toBeNull();
  expect(screen.getByText("Line 2")).toBeTruthy();
  fireEvent.change(input, { target: { value: "Check this?" } });
  const press = () => fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  press(); press();
  expect(api.appendComment).toHaveBeenCalledTimes(1);
  expect(api.appendComment).toHaveBeenCalledWith("t-a", "Check this?");
  const saved = { ...entry(4), body: "Check this?" };
  pages = [{ ...pages[0], entries: [...pages[0].entries, saved], thread: { ...pages[0].thread, entryCount: 4 } }];
  await act(async () => { finish(saved); });
  expect(await screen.findByText("Posted")).toBeTruthy();
  expect(screen.getByText("Check this?")).toBeTruthy();
});
it("queries the exact decision and creates its first thread only on Post", async () => {
  pages = [];
  api.openThread.mockImplementation(async () => {
    pages = [{ ...thread("new", 2), entries: [], thread: { ...thread("new", 2).thread, entryCount: 0 } }];
    return pages[0].thread;
  });
  api.appendComment.mockResolvedValue({ ...entry(1, "new"), body: "My note" });
  peek(decision);
  fireEvent.click(await screen.findByRole("button", { name: "Discussion, 0 comments" }));
  const input = await screen.findByRole("textbox", { name: "Reply or ask on D-9" });
  expect(api.openThread).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "My note" } });
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(api.appendComment).toHaveBeenCalledWith("new", "My note"));
  expect(api.openThread.mock.calls[0][0]).toEqual(decision);
});
it("requires a thread choice for multiple discussions and cannot post on a closed one", async () => {
  pages = [thread("open", 2), thread("closed", 1, "closed")];
  peek();
  fireEvent.click(await screen.findByRole("button", { name: "Discussion, 6 comments" }));
  const picker = await screen.findByRole("combobox", { name: "Discussion thread" });
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.change(picker, { target: { value: "closed" } });
  expect(screen.getByText("Discussion closed")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.change(picker, { target: { value: "open" } });
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "Preserve me" } });
  api.appendComment.mockRejectedValueOnce(new Error("offline"));
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect((input as HTMLInputElement).value).toBe("Preserve me");
  expect(api.appendComment).toHaveBeenCalledWith("open", "Preserve me");
});

it("keeps a failed first post on the thread that already opened", async () => {
  pages = [];
  const first = thread("created", 7);
  first.entries = [];
  first.thread.entryCount = 0;
  api.openThread.mockImplementation(async () => { pages = [first]; return first.thread; });
  api.appendComment.mockRejectedValueOnce(new Error("temporary failure"));
  peek();
  fireEvent.click(await screen.findByRole("button", { name: "Discussion, 0 comments" }));
  const input = await screen.findByRole("textbox") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "Try again" } });
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  await screen.findByRole("alert");
  expect(input.value).toBe("Try again");
  api.appendComment.mockResolvedValueOnce({ ...entry(1, "created"), body: "Try again" });
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(api.appendComment).toHaveBeenCalledTimes(2));
  expect(api.openThread).toHaveBeenCalledTimes(1);
  expect(api.appendComment.mock.calls[1]).toEqual(["created", "Try again"]);
});

it("shows closed subjects read-only even when no thread has been started", async () => {
  pages = [];
  api.listThreads.mockResolvedValue({ threads: [], olderThreads: null, subjectClosed: "D-9 is decided" });
  peek(decision);
  fireEvent.click(await screen.findByRole("button", { name: "Discussion, 0 comments" }));
  expect(await screen.findByText("D-9 is decided")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.openThread).not.toHaveBeenCalled();
});

it("does not carry a thread draft across profiles with the same ticket alias", async () => {
  const rendered = peek();
  fireEvent.click(await screen.findByRole("button", { name: "Discussion, 3 comments" }));
  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: "First profile only" } });
  ports.current = { ...api } as unknown as CommentsPort;
  rendered.rerender(<PeekDiscussion subject={subject} alias="T-42" renderFooter={toggle => <footer>{toggle}</footer>} />);
  const next = await screen.findByRole("textbox") as HTMLInputElement;
  expect(next.value).toBe("");
  expect(api.appendComment).not.toHaveBeenCalled();
});

it("keeps a targeted draft readable if its thread disappears during editing", async () => {
  peek();
  fireEvent.click(await screen.findByRole("button", { name: "Discussion, 3 comments" }));
  const field = await screen.findByRole("textbox");
  fireEvent.change(field, { target: { value: "Only on TH-1" } });
  await act(async () => {
    pages = [];
    listeners.forEach(notify => notify({ threadId: "t-a", subjectKind: "task", subjectKey: "real-task", change: "changed" }));
  });
  const kept = screen.getByRole("textbox") as HTMLInputElement;
  expect(kept.value).toBe("Only on TH-1");
  expect(kept.readOnly).toBe(true);
  expect(screen.queryByRole("button", { name: "Post reply" })).toBeNull();
});

it("retains a reply across disclosure collapse and reopen", async () => {
  peek();
  const toggle = await screen.findByRole("button", { name: /Discussion, 3/ });
  fireEvent.click(toggle);
  fireEvent.change(await screen.findByRole("textbox"), {target: {value: "Keep my draft"}});
  fireEvent.click(toggle);
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(toggle);
  expect((await screen.findByRole("textbox") as HTMLInputElement).value).toBe("Keep my draft");
});

it("preserves an unaddressed draft until the writer chooses the newly opened thread", async () => {
  pages = [];
  peek();
  fireEvent.click(await screen.findByRole("button", {name: /Discussion, 0/}));
  fireEvent.change(await screen.findByRole("textbox"), {target: {value: "Ready for review?"}});
  await act(async () => {
    pages = [thread("new-from-peer", 2)];
    listeners.forEach(notify => notify({threadId: "new-from-peer", subjectKind: "task", subjectKey: "real-task", change: "opened"}));
  });
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Ready for review?");
  expect(screen.queryByRole("button", {name: "Post reply"})).toBeNull();
  fireEvent.change(screen.getByRole("combobox"), {target: {value: "new-from-peer"}});
  const editor = screen.getByRole("textbox") as HTMLInputElement;
  expect(editor.value).toBe("Ready for review?");
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(api.appendComment).toHaveBeenCalledWith("new-from-peer", "Ready for review?"));
});

function ticketChip() {
  render(<ReferencePeek label="T-42 preview" target={{kind:"ticket",alias:"T-42"}} actions={{}}>
    <button>T-42</button>
  </ReferencePeek>);
  return screen.getByRole("button", {name:"T-42"});
}

it("discards only the active thread draft on explicit Escape and returns focus in two steps", async () => {
  pages = [thread("one", 1), thread("two", 2)];
  const chip = ticketChip();
  fireEvent.pointerEnter(chip, {pointerType:"mouse"});
  const discuss = await screen.findByRole("button", {name:/Discussion, 6/});
  fireEvent.click(discuss);
  const picker = await screen.findByRole("combobox");
  fireEvent.change(picker, {target:{value:"one"}});
  fireEvent.change(screen.getByRole("textbox"), {target:{value:"Keep the first draft"}});
  fireEvent.change(picker, {target:{value:"two"}});
  const field = screen.getByRole("textbox");
  fireEvent.change(field, {target:{value:"Discard this draft"}});
  fireEvent.keyDown(field, {key:"Escape"});
  expect(document.activeElement).toBe(discuss);
  fireEvent.keyDown(discuss, {key:"Escape"});
  expect(document.activeElement).toBe(chip);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.pointerEnter(chip, {pointerType:"mouse"});
  fireEvent.click(await screen.findByRole("button", {name:/Discussion, 6/}));
  expect((await screen.findByRole<HTMLInputElement>("textbox")).value).toBe("");
  fireEvent.change(screen.getByRole("combobox"), {target:{value:"one"}});
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("Keep the first draft");
  expect(api.appendComment).not.toHaveBeenCalled();
});

it("keeps the retry draft when Escape collapses a reply still awaiting its receipt", async () => {
  let reject!: (reason: Error) => void;
  api.appendComment.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const chip = ticketChip();
  fireEvent.pointerEnter(chip, {pointerType:"mouse"});
  const discuss = await screen.findByRole("button", {name:/Discussion, 3/});
  fireEvent.click(discuss);
  const field = await screen.findByRole("textbox");
  fireEvent.change(field, {target:{value:"Already submitted"}});
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  fireEvent.keyDown(field, {key:"Escape"});
  fireEvent.click(discuss);
  fireEvent.change(await screen.findByRole("textbox"), {target:{value:"Something else"}});
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("Already submitted");
  await act(async () => reject(new Error("offline")));
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("Already submitted");
  expect(api.appendComment).toHaveBeenCalledTimes(1);
});
