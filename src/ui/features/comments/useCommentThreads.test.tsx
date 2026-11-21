// @vitest-environment jsdom
// Ownership of every comment operation (C40): an operation belongs to the
// port and subject that started it, from its first call to its last
// continuation; a busy flag covers the whole operation; coalesced refreshes
// keep the strongest requirement asked for. Ported from the owner's review
// probes, plus the same class of case elsewhere in the hook.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CommentEntryView,
  CommentSubjectInput,
  CommentThreadView,
  CommentsChange,
  CommentsPort,
} from "@/ports/comments/CommentsPort";
import { CommentThreads } from "./CommentThreads";
import { useCommentThreads } from "./useCommentThreads";

const subjectA: CommentSubjectInput = { kind: "task", taskId: "a" };
const subjectB: CommentSubjectInput = { kind: "task", taskId: "b" };
const thread: CommentThreadView = {
  id: "t1",
  alias: "TH-1",
  state: "open",
  title: null,
  subjectAlias: "T-1",
  entryCount: 0,
  createdAt: 1,
  closedAt: null,
};
const entry: CommentEntryView = {
  id: "e1",
  alias: "TH-1#1",
  number: 1,
  threadId: "t1",
  author: { kind: "user", label: "User" },
  provenance: "local",
  body: "body",
  createdAt: 1,
  delivery: [],
};
const page = { threads: [{ thread, entries: [], olderEntries: null }], olderThreads: null };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makePort() {
  let listener: (change: CommentsChange) => void = () => undefined;
  const port = {
    subjectKey: (subject: CommentSubjectInput) => (subject.kind === "task" ? subject.taskId : subject.path),
    listThreads: vi.fn(async () => page),
    listEntries: vi.fn(),
    openThread: vi.fn(async () => thread),
    appendComment: vi.fn(async () => entry),
    closeThread: vi.fn(async () => ({ ...thread, state: "closed" as const, closedAt: 2 })),
    reopenThread: vi.fn(async () => thread),
    listRecipients: vi.fn(async () => []),
    addRecipient: vi.fn(),
    removeRecipient: vi.fn(),
    subscribe: vi.fn((callback: (change: CommentsChange) => void) => {
      listener = callback;
      return () => undefined;
    }),
  } as unknown as CommentsPort;
  return {
    port,
    emit: (change: string) =>
      listener({ subjectKind: "task", subjectKey: "a", threadId: "t1", change }),
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useCommentThreads: an operation stays with its owner", () => {
  it("finishes a new thread's first comment on the original port after an ownership change", async () => {
    const a = makePort();
    const b = makePort();
    const opened = deferred<CommentThreadView>();
    vi.mocked(a.port.openThread).mockReturnValue(opened.promise);
    const hook = renderHook(({ port, subject }) => useCommentThreads(port, subject), {
      initialProps: { port: a.port, subject: subjectA },
    });
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    let pending!: ReturnType<typeof hook.result.current.startThread>;
    act(() => {
      pending = hook.result.current.startThread("original body");
    });
    hook.rerender({ port: b.port, subject: subjectB });
    let outcome: Awaited<typeof pending> | undefined;
    await act(async () => {
      opened.resolve(thread);
      outcome = await pending;
    });
    expect(b.port.appendComment).not.toHaveBeenCalled();
    expect(b.port.openThread).not.toHaveBeenCalled();
    expect(a.port.appendComment).toHaveBeenCalledWith("t1", "original body");
    // The outcome is reported to the caller that owns the draft.
    expect(outcome).toMatchObject({ ok: true, threadId: "t1" });
  });

  it("finishes an append to an existing thread on the original port after an ownership change", async () => {
    const a = makePort();
    const b = makePort();
    const appended = deferred<CommentEntryView>();
    vi.mocked(a.port.appendComment).mockReturnValue(appended.promise);
    const hook = renderHook(({ port, subject }) => useCommentThreads(port, subject), {
      initialProps: { port: a.port, subject: subjectA },
    });
    await waitFor(() => expect(hook.result.current.state.threads).toHaveLength(1));
    let pending!: ReturnType<typeof hook.result.current.appendTo>;
    act(() => {
      pending = hook.result.current.appendTo("t1", "kept on A");
    });
    hook.rerender({ port: b.port, subject: subjectB });
    await waitFor(() => expect(b.port.listThreads).toHaveBeenCalledTimes(1));
    const bReads = vi.mocked(b.port.listThreads).mock.calls.length;
    await act(async () => {
      appended.resolve(entry);
      await pending;
    });
    expect(a.port.appendComment).toHaveBeenCalledWith("t1", "kept on A");
    expect(b.port.appendComment).not.toHaveBeenCalled();
    // The retired owner's follow-up refresh never reaches the replacement.
    expect(vi.mocked(b.port.listThreads).mock.calls.length).toBe(bReads);
  });

  it("finishes a close on the original port and never refreshes through the replacement", async () => {
    const a = makePort();
    const b = makePort();
    const closed = deferred<CommentThreadView>();
    vi.mocked(a.port.closeThread).mockReturnValue(closed.promise);
    const hook = renderHook(({ port, subject }) => useCommentThreads(port, subject), {
      initialProps: { port: a.port, subject: subjectA },
    });
    await waitFor(() => expect(hook.result.current.state.threads).toHaveLength(1));
    let pending!: Promise<boolean>;
    act(() => {
      pending = hook.result.current.closeThread("t1");
    });
    hook.rerender({ port: b.port, subject: subjectB });
    await waitFor(() => expect(b.port.listThreads).toHaveBeenCalledTimes(1));
    await act(async () => {
      closed.resolve({ ...thread, state: "closed", closedAt: 2 });
      await pending;
    });
    expect(b.port.closeThread).not.toHaveBeenCalled();
    expect(b.port.listThreads).toHaveBeenCalledTimes(1);
    expect(vi.mocked(b.port.listThreads).mock.calls[0][0]).toEqual(subjectB);
  });
});

describe("useCommentThreads: busy covers the whole operation", () => {
  it("cannot start a second thread while the first thread's first comment is pending", async () => {
    const a = makePort();
    const appended = deferred<CommentEntryView>();
    vi.mocked(a.port.openThread)
      .mockResolvedValueOnce({ ...thread, id: "t2", alias: "TH-2" })
      .mockResolvedValueOnce({ ...thread, id: "t3", alias: "TH-3" });
    vi.mocked(a.port.appendComment).mockReturnValue(appended.promise);
    render(<CommentThreads port={a.port} subject={subjectA} />);
    fireEvent.click(await screen.findByRole("button", { name: "New thread" }));
    fireEvent.change(screen.getByRole("textbox", { name: "First comment of a new thread" }), {
      target: { value: "body" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new thread" }));
    await waitFor(() => expect(a.port.appendComment).toHaveBeenCalledTimes(1));
    const send = screen.getByRole("button", { name: "Send first comment of a new thread" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "First comment of a new thread" }), {
      key: "Enter",
      ctrlKey: true,
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      appended.resolve(entry);
    });
    expect(a.port.openThread).toHaveBeenCalledTimes(1);
    expect(a.port.appendComment).toHaveBeenCalledTimes(1);
  });

  it("refuses a second start of a thread through the hook while one is in progress", async () => {
    const a = makePort();
    const opened = deferred<CommentThreadView>();
    vi.mocked(a.port.openThread).mockReturnValueOnce(opened.promise);
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    let first!: ReturnType<typeof hook.result.current.startThread>;
    let second!: ReturnType<typeof hook.result.current.startThread>;
    act(() => {
      first = hook.result.current.startThread("one");
    });
    act(() => {
      second = hook.result.current.startThread("two");
    });
    await act(async () => {
      opened.resolve(thread);
      await first;
    });
    expect(await second).toMatchObject({ ok: false, threadId: null });
    expect(a.port.openThread).toHaveBeenCalledTimes(1);
    expect(a.port.appendComment).toHaveBeenCalledTimes(1);
    expect(a.port.appendComment).toHaveBeenCalledWith("t1", "one");
  });
});

describe("useCommentThreads: coalesced refreshes keep the strongest requirement", () => {
  it("re-reads recipients for a recipient change that arrived during an ordinary refresh", async () => {
    const a = makePort();
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.threads[0]?.recipientsLoaded).toBe(true));
    const read = deferred<typeof page>();
    vi.mocked(a.port.listThreads).mockReturnValueOnce(read.promise);
    act(() => a.emit("appended"));
    act(() => a.emit("recipient_added"));
    await act(async () => {
      read.resolve(page);
      await Promise.resolve();
    });
    await waitFor(() => expect(a.port.listThreads).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(a.port.listRecipients).toHaveBeenCalledTimes(2));
  });

  it("keeps a recipient requirement when the read that should have carried it is dropped", async () => {
    const a = makePort();
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.threads[0]?.recipientsLoaded).toBe(true));
    // A recipient change starts a read; it fails. The requirement must survive
    // to the next refresh (here, an ordinary one).
    vi.mocked(a.port.listThreads).mockRejectedValueOnce(new Error("busy"));
    act(() => a.emit("recipient_removed"));
    await waitFor(() => expect(hook.result.current.state.loadError).not.toBeNull());
    expect(a.port.listRecipients).toHaveBeenCalledTimes(1);
    act(() => a.emit("appended"));
    await waitFor(() => expect(a.port.listRecipients).toHaveBeenCalledTimes(2));
  });
});
