// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentsChange, TaskDiscussionSummary } from "@/ports/comments/CommentsPort";
import { TaskDiscussionMark, TaskDiscussionSummaries } from "./index";
import { markTaskDiscussionSeen } from "./taskDiscussionSeen";

const port = vi.hoisted(() => ({
  listTaskSummaries: vi.fn(),
  subscribe: vi.fn(),
}));

vi.mock("@/ports/comments/runtimeCommentsPort", () => ({
  useRuntimeCommentsPort: () => port,
}));

const tasks = [{ id: "discussed" }, { id: "quiet" }];
const agentReply: TaskDiscussionSummary = {
  taskId: "discussed", count: 3, state: "open",
  latest: { id: "reply", createdAt: 7, preview: "Ready for review", author: { kind: "agent", label: "Trisha", id: "trisha" } },
};

function BoardMarks({ rows = tasks }: { rows?: { id: string }[] }) {
  return <TaskDiscussionSummaries tasks={rows}>
    {rows.map(({ id }) => <TaskDiscussionMark key={id} taskId={id} />)}
  </TaskDiscussionSummaries>;
}

let change: (event: CommentsChange) => void;
const changed = (id: string) => change({ threadId: null, subjectKind: "task", subjectKey: id, change: "appended" });

beforeEach(() => {
  port.listTaskSummaries.mockResolvedValue([agentReply]);
  port.subscribe.mockImplementation((listener) => {
    change = listener;
    return () => {};
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe("task discussion marks", () => {
  it("makes a closed discussion quiet immediately on refresh, including an unseen agent reply", async () => {
    render(<BoardMarks />);
    const mark = await screen.findByTitle("Ready for review");
    expect(mark.dataset.turn).toBe("you");
    port.listTaskSummaries.mockResolvedValue([{ ...agentReply, state: "closed" }]);
    act(() => changed("discussed"));
    await waitFor(() => expect(mark.dataset.turn).toBe("closed"));
    expect(mark.dataset.unread).toBe("false");
    expect(mark.getAttribute("aria-label")).toContain("Closed comment thread");
    expect(mark.getAttribute("aria-label")).not.toMatch(/waiting on you|new discussion/i);
    expect(mark.querySelector('[data-avatar="identicon"]')).toBeTruthy();
  });

  it("keeps historical evidence quiet when a legacy read cannot establish the current state", async () => {
    port.listTaskSummaries.mockResolvedValue([{ ...agentReply, state: "unknown" }]);
    render(<BoardMarks />);
    const mark = await screen.findByTitle("Ready for review");
    expect(mark.dataset.turn).toBe("unknown");
    expect(mark.dataset.unread).toBe("false");
    expect(mark.getAttribute("aria-label")).toContain("Last from Trisha");
    expect(mark.getAttribute("aria-label")).not.toMatch(/waiting on you|closed|new discussion/i);
  });

  it("uses the explicit project row's speaker and keeps user messages quiet", () => {
    render(<TaskDiscussionMark taskId="discussed" summary={{
      ...agentReply, latest: { ...agentReply.latest!, author: { kind: "user", label: "User" } },
    }} />);
    const mark = screen.getByRole("img", { name: /Last from you/ });
    expect(mark.dataset.turn).toBe("agent");
    expect(mark.dataset.unread).toBe("false");
  });
  it("reads one batch, shows only tasks with threads and uses the last agent's avatar, preview and turn", async () => {
    render(<BoardMarks />);
    const mark = await screen.findByTitle("Ready for review");
    expect(port.listTaskSummaries.mock.calls).toEqual([[["discussed", "quiet"]]]);
    expect(screen.getAllByRole("img")).toEqual([mark]);
    expect(mark.textContent).toBe("3");
    expect(mark.getAttribute("aria-label")).toContain("3 messages");
    expect(mark.dataset.turn).toBe("you");
    expect(mark.dataset.unread).toBe("true");
    expect(mark.querySelector('[data-avatar="identicon"] svg')).toBeTruthy();
    expect(mark.querySelector(".lucide-message-circle")).toBeTruthy();
  });

  it("remembers the displayed replies, shows a new user entry quietly and ignores unrelated changes", async () => {
    const view = render(<BoardMarks />);
    await screen.findByTitle("Ready for review");
    act(() => markTaskDiscussionSeen("discussed", ["reply", "another-thread-preview"]));
    expect(screen.getByTitle("Ready for review").dataset.unread).toBe("false");
    expect(window.localStorage.length).toBe(1);
    view.unmount();
    render(<BoardMarks />);
    expect((await screen.findByTitle("Ready for review")).dataset.unread).toBe("false");
    act(() => changed("unrelated"));
    expect(port.listTaskSummaries).toHaveBeenCalledTimes(2);
    port.listTaskSummaries.mockResolvedValue([{
      ...agentReply, count: 4, latest: { id: "followup", createdAt: 7, preview: "Approved", author: { kind: "user", label: "User" } },
    }]);
    act(() => changed("discussed"));
    const mark = await screen.findByTitle("Approved");
    expect(mark.dataset.turn).toBe("agent");
    expect(mark.dataset.unread).toBe("true");
    expect(mark.querySelector('[data-avatar="user"]')).toBeTruthy();
  });

  it("degrades to session memory if storage access is denied and keeps unrecognised authors neutral", async () => {
    const failed = () => { throw new DOMException("Denied", "SecurityError"); };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(failed);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(failed);
    port.listTaskSummaries.mockResolvedValue([{
      ...agentReply, taskId: "private", latest: { ...agentReply.latest!, author: { kind: "unrecognised", label: "" } },
    }]);
    render(<BoardMarks rows={[{ id: "private" }]} />);
    const mark = await screen.findByTitle("Ready for review");
    expect(mark.dataset.turn).toBe("unknown");
    expect(mark.dataset.unread).toBe("true");
    act(() => markTaskDiscussionSeen("private", ["reply"]));
    expect(mark.dataset.unread).toBe("false");
  });

  it.each(["getItem", "setItem"] as const)("remembers a visit if only storage.%s fails", async (operation) => {
    vi.spyOn(Storage.prototype, operation).mockImplementation(() => { throw new Error("Denied"); });
    const taskId = `storage-${operation}`;
    port.listTaskSummaries.mockResolvedValue([{ ...agentReply, taskId }]);
    render(<BoardMarks rows={[{ id: taskId }]} />);
    const mark = await screen.findByTitle("Ready for review");
    expect(mark.dataset.unread).toBe("true");
    act(() => markTaskDiscussionSeen(taskId, ["reply"]));
    expect(mark.dataset.unread).toBe("false");
  });

  it("refreshes the changed task alone, removes its missing thread and keeps other task marks", async () => {
    port.listTaskSummaries.mockResolvedValue([agentReply, { taskId: "quiet", count: 0, latest: null }]);
    render(<BoardMarks />);
    await screen.findByTitle("Ready for review");
    port.listTaskSummaries.mockResolvedValue([]);
    act(() => changed("discussed"));
    await waitFor(() => expect(screen.queryByTitle("Ready for review")).toBeNull());
    expect(port.listTaskSummaries).toHaveBeenLastCalledWith(["discussed"]);
    expect(screen.getByRole("img", { name: "0 messages" })).toBeTruthy();
  });

  it("shows a zero-count thread without a speaker or unread accent", async () => {
    port.listTaskSummaries.mockResolvedValue([{ taskId: "quiet", count: 0, latest: null }]);
    render(<BoardMarks />);
    const mark = await screen.findByRole("img", { name: "0 messages" });
    expect(mark.textContent).toBe("0");
    expect(mark.dataset.unread).toBe("false");
    expect(mark.querySelector("[data-avatar]")).toBeNull();
  });

  it("keeps the summary readable if the runtime event subscription is unavailable", async () => {
    port.subscribe.mockImplementationOnce(() => { throw new Error("No events"); });
    const view = render(<BoardMarks />);
    expect((await screen.findByTitle("Ready for review")).textContent).toBe("3");
    expect(() => view.unmount()).not.toThrow();
  });

  it("keeps a failed unsubscribe local and ignores events after unmount", async () => {
    port.subscribe.mockImplementationOnce((listener) => {
      change = listener;
      return () => { throw new Error("Disconnected"); };
    });
    const view = render(<BoardMarks />);
    await screen.findByTitle("Ready for review");
    expect(() => view.unmount()).not.toThrow();
    act(() => changed("discussed"));
    expect(port.listTaskSummaries).toHaveBeenCalledOnce();
  });

  it("drops a late read from the previous set of tasks", async () => {
    let finish!: (summary: TaskDiscussionSummary[]) => void;
    port.listTaskSummaries.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(<BoardMarks />);
    port.listTaskSummaries.mockResolvedValue([{ taskId: "other", count: 0, latest: null }]);
    view.rerender(<BoardMarks rows={[{ id: "other" }]} />);
    await screen.findByRole("img", { name: "0 messages" });
    await act(async () => finish([agentReply]));
    await waitFor(() => expect(screen.getByRole("img").textContent).toBe("0"));
  });
});
