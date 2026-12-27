// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { InlineSubjectDiscussion } from "./PeekDiscussion";
import { PeekReplyProvider } from "./peekReplyDraft";
const ports = vi.hoisted(() => ({ current: null as CommentsPort | null }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => ports.current }));
const api = { subjectKey: (s: CommentSubjectInput) => s.kind === "task" ? s.taskId : s.kind === "decision" ? s.decisionId : s.kind === "element" ? s.elementId : s.path,
  listTaskSummaries: vi.fn(), listDecisionSummaries: vi.fn(), listThreads: vi.fn(), openThread: vi.fn(), appendComment: vi.fn(),
  listRecipients: vi.fn(), subscribe: () => () => {} };
const task = { kind: "task", taskId: "ticket", alias: "T-1" } as const;
const decision = { kind: "decision", decisionId: "decision", alias: "D-5", projectId: "project" } as const;
beforeEach(() => { vi.clearAllMocks(); ports.current = api as unknown as CommentsPort;
  api.listTaskSummaries.mockResolvedValue([{ taskId: "ticket", count: 2 }]); api.listDecisionSummaries.mockResolvedValue([]);
  api.listThreads.mockResolvedValue({ threads: [], olderThreads: null, subjectClosed: null }); api.listRecipients.mockResolvedValue([]);
});
afterEach(cleanup);
it.each([task, decision])("opens the exact $kind without creating a thread or recording an answer", async subject => {
  render(<InlineSubjectDiscussion subject={subject} alias={subject.alias} />);
  fireEvent.click(await screen.findByRole("button", { name: /Discussion/ }));
  const input = await screen.findByRole("textbox", { name: "Reply or ask on " + subject.alias });
  expect(api.listThreads).toHaveBeenCalledWith(subject, expect.objectContaining({ entryLimit: 2 }));
  expect(api.openThread).not.toHaveBeenCalled(); expect(api.appendComment).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /Discussion/ }));
});
it("keeps a draft through a row collapse but fences a changed runtime", async () => {
  function Row({ open }: { open: boolean }) { return <PeekReplyProvider>{open && <InlineSubjectDiscussion subject={task} alias="T-1" />}</PeekReplyProvider>; }
  const view = render(<Row open />);
  fireEvent.click(await screen.findByRole("button", { name: "Discussion, 2 comments" }));
  fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Keep this" } });
  view.rerender(<Row open={false} />); view.rerender(<Row open />);
  fireEvent.click(await screen.findByRole("button", { name: /Discussion/ }));
  await waitFor(() => expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Keep this"));
  ports.current = { ...api } as unknown as CommentsPort;
  view.rerender(<Row open />);
  fireEvent.click(await screen.findByRole("button", { name: /Discussion/ }));
  await waitFor(() => expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe(""));
});

it("offers a follow-up on a decided discussion while keeping manually closed threads read-only", async () => {
  const thread = {id:"closed",alias:"TH-9",state:"closed",closedReason:"decision decided",subjectAlias:"D-5",entryCount:0,createdAt:0,closedAt:1};
  api.listThreads.mockResolvedValue({threads:[{thread,entries:[],olderEntries:null}],olderThreads:null,subjectClosed:null});
  render(<InlineSubjectDiscussion subject={decision} alias="D-5" />);
  fireEvent.click(await screen.findByRole("button", {name:/Discussion/}));
  expect(await screen.findByRole("textbox",{name:"Reply or ask on D-5"})).toBeTruthy();
});
