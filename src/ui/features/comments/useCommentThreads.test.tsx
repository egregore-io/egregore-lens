// @vitest-environment jsdom
// Ownership of every comment operation (C40): an operation belongs to the
// port and subject that started it, from its first call to its last
// continuation; a busy flag covers the whole operation; coalesced refreshes
// keep the strongest requirement asked for. Ported from the owner's review
// probes, plus the same class of case elsewhere in the hook.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useToasts } from "@/stores/toasts";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommentsPortError,
  type CommentEntryView,
  type CommentRecipientView,
  type CommentSubjectInput,
  type CommentThreadView,
  type CommentsChange,
  type CommentsPort,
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
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makePort() {
  let listener: (change: CommentsChange) => void = () => undefined;
  const port = {
    subjectKey: (subject: CommentSubjectInput) =>
      subject.kind === "task" ? subject.taskId : subject.kind === "decision" ? subject.decisionId
        : subject.kind === "element" ? subject.elementId : subject.path,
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
  it("retries a lost first-save answer with one request ID, never opening or appending separately", async () => {
    const { port } = makePort();
    const saved = { thread: { ...thread, entryCount: 1 }, entry };
    const open = vi.fn<NonNullable<CommentsPort["openWithEntry"]>>().mockRejectedValueOnce(new Error("stale revision"))
      .mockResolvedValue(saved);
    port.openWithEntry = open;
    vi.mocked(port.listThreads).mockResolvedValueOnce({ threads: [], olderThreads: null })
      .mockResolvedValue({ threads: [{ thread: saved.thread, entries: [entry], olderEntries: null }], olderThreads: null });
    const hook = renderHook(() => useCommentThreads(port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    await act(async () => {
      expect(await hook.result.current.startThread(entry.body)).toMatchObject({ ok: false, threadId: null });
    });
    expect(hook.result.current.state.threads).toHaveLength(0);
    const firstId = open.mock.calls[0]![2];
    expect(firstId).toMatch(/^[0-9a-f]{32}$/);
    await act(async () => {
      expect(await hook.result.current.startThread(entry.body)).toEqual({ ok: true, threadId: thread.id, alias: thread.alias, entry });
    });
    expect(open).toHaveBeenNthCalledWith(2, subjectA, entry.body, firstId);
    expect(hook.result.current.state.threads[0]?.entries).toEqual([entry]);
    expect(port.openThread).not.toHaveBeenCalled();
    expect(port.appendComment).not.toHaveBeenCalled();
    await act(async () => { await hook.result.current.startThread(entry.body); });
    expect(open.mock.calls[2]![2]).not.toBe(firstId);
  });

  it("reuses a standalone reply ID only until its text or parent changes or the save succeeds", async () => {
    const { port } = makePort();
    port.openWithEntry = vi.fn();
    const append = vi.mocked(port.appendComment);
    append.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    const hook = renderHook(() => useCommentThreads(port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    await act(async () => {
      for (const address of ["TH-1:001", "TH-1:001", "TH-1:002", "TH-1:002"]) {
        await hook.result.current.appendTo(thread.id, "same reply", undefined, { address });
      }
    });
    const ids = append.mock.calls.map(call => call[3]);
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[1]);
    expect(ids[3]).not.toBe(ids[2]);
  });

  it("uses a new request ID after editing a failed first save", async () => {
    const { port } = makePort();
    const open = vi.fn<NonNullable<CommentsPort["openWithEntry"]>>().mockRejectedValue(new Error("offline"));
    port.openWithEntry = open;
    const hook = renderHook(() => useCommentThreads(port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    await act(async () => {
      await hook.result.current.startThread("one");
      await hook.result.current.startThread("edited");
    });
    expect(open.mock.calls[1]![2]).not.toBe(open.mock.calls[0]![2]);
  });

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
    fireEvent.click(await screen.findByRole("button", { name: "New comment thread" }));
    fireEvent.change(screen.getByRole("textbox", { name: "First comment of a new comment thread" }), {
      target: { value: "body" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new comment thread" }));
    await waitFor(() => expect(a.port.appendComment).toHaveBeenCalledTimes(1));
    const send = screen.getByRole("button", { name: "Send first comment of a new comment thread" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "First comment of a new comment thread" }), {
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
    // Adapted: "appended" now re-reads repliers (suggestions) too; an ordinary change is "closed".
    act(() => a.emit("closed"));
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

const REFUSED = "comment store unavailable: unknown comment schema; foreign keys must be off";

function refused() {
  return new CommentsPortError("store_unavailable", REFUSED);
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

type Hook = { result: { current: ReturnType<typeof useCommentThreads> } };

function expectLatched(hook: Hook) {
  expect(hook.result.current.state.storeUnavailable).toEqual({ reason: REFUSED });
}

describe("useCommentThreads: a refused store latches its owner", () => {
  it("latches from a read and makes retained callbacks write and page nothing, with no polling", async () => {
    const a = makePort();
    vi.mocked(a.port.listThreads).mockResolvedValue({
      threads: [{ thread, entries: [], olderEntries: 3 }],
      olderThreads: 5,
    });
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.threads).toHaveLength(1));
    const retained = hook.result.current;
    vi.mocked(a.port.listThreads).mockRejectedValueOnce(refused());
    act(() => a.emit("appended"));
    await waitFor(() => expectLatched(hook));
    const reads = vi.mocked(a.port.listThreads).mock.calls.length;

    let results: unknown[] = [];
    await act(async () => {
      results = await Promise.all([
        retained.appendTo("t1", "late"),
        retained.startThread("new"),
        retained.closeThread("t1"),
        retained.reopenThread("t1"),
        hook.result.current.appendTo("t1", "current"),
      ]);
      await retained.loadOlderThreads();
      await retained.loadOlderEntries("t1");
    });
    expect(results[0]).toMatchObject({ ok: false, threadId: "t1" });
    expect(results[1]).toMatchObject({ ok: false, threadId: null });
    expect(results.slice(2, 4)).toEqual([false, false]);
    for (const verb of ["appendComment", "openThread", "closeThread", "reopenThread", "addRecipient", "removeRecipient", "listEntries"] as const) {
      expect(vi.mocked(a.port[verb])).not.toHaveBeenCalled();
    }
    await settle();
    await settle();
    // Nothing polls or retries: no read without an event.
    expect(vi.mocked(a.port.listThreads).mock.calls.length).toBe(reads);
    expectLatched(hook);
    expect(hook.result.current.state.threads).toHaveLength(1);
  });

  it("latches from a recipient read, a write and an older page too", async () => {
    for (const operation of ["recipients", "append", "older"] as const) {
      const a = makePort();
      vi.mocked(a.port.listThreads).mockResolvedValue({
        threads: [{ thread, entries: [], olderEntries: null }],
        olderThreads: operation === "older" ? 5 : null,
      });
      if (operation === "recipients") vi.mocked(a.port.listRecipients).mockRejectedValueOnce(refused());
      const hook = renderHook(() => useCommentThreads(a.port, subjectA));
      await waitFor(() => expect(hook.result.current.state.threads).toHaveLength(1));
      if (operation === "append") {
        vi.mocked(a.port.appendComment).mockRejectedValueOnce(refused());
        await act(async () => {
          const result = await hook.result.current.appendTo("t1", "body");
          // The dispatched write keeps its actual result.
          expect(result).toMatchObject({ ok: false, error: { detail: REFUSED } });
        });
      }
      if (operation === "older") {
        vi.mocked(a.port.listThreads).mockRejectedValueOnce(refused());
        await act(async () => {
          await hook.result.current.loadOlderThreads();
        });
      }
      await waitFor(() => expectLatched(hook));
      expect(a.port.appendComment).toHaveBeenCalledTimes(operation === "append" ? 1 : 0);
      hook.unmount();
    }
  });

  it("does not send the first comment when the refusal arrives between the open and the append", async () => {
    const a = makePort();
    const opened = deferred<CommentThreadView>();
    vi.mocked(a.port.openThread).mockReturnValueOnce(opened.promise);
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    let pending!: ReturnType<typeof hook.result.current.startThread>;
    act(() => {
      pending = hook.result.current.startThread("first comment");
    });
    expect(hook.result.current.state.openingThread).toBe(true);
    vi.mocked(a.port.listThreads).mockRejectedValueOnce(refused());
    act(() => a.emit("appended"));
    await waitFor(() => expectLatched(hook));

    let outcome: Awaited<typeof pending> | undefined;
    await act(async () => {
      opened.resolve({ ...thread, id: "t2", alias: "TH-2" });
      outcome = await pending;
    });
    expect(a.port.appendComment).not.toHaveBeenCalled();
    // The thread is the open's actual result; the first comment is not saved.
    expect(outcome).toMatchObject({ ok: false, threadId: "t2" });
    expect(hook.result.current.state.threads.map((entry) => entry.thread.id)).toContain("t2");
    expect(hook.result.current.state.openingThread).toBe(false);
    expectLatched(hook);
  });

  it("is not cleared by a success from a read that started before the refusal, only by a fresh one", async () => {
    const a = makePort();
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.threads).toHaveLength(1));
    const stale = deferred<typeof page>();
    vi.mocked(a.port.listThreads).mockReturnValueOnce(stale.promise);
    act(() => a.emit("appended"));
    vi.mocked(a.port.appendComment).mockRejectedValueOnce(refused());
    await act(async () => {
      await hook.result.current.appendTo("t1", "refused");
    });
    expectLatched(hook);
    await act(async () => {
      stale.resolve(page);
      await stale.promise;
    });
    await settle();
    expectLatched(hook);
    expect(a.port.appendComment).toHaveBeenCalledTimes(1);

    // A refresh that starts after the refusal and succeeds clears it.
    act(() => a.emit("appended"));
    await waitFor(() => expect(hook.result.current.state.storeUnavailable).toBeNull());
    await act(async () => {
      await hook.result.current.appendTo("t1", "back");
    });
    expect(a.port.appendComment).toHaveBeenLastCalledWith("t1", "back");
  });

  it("is not cleared by a retired owner's success, for another subject or the same one", async () => {
    const a = makePort();
    const b = makePort();
    const hook = renderHook(({ port, subject }) => useCommentThreads(port, subject), {
      initialProps: { port: a.port, subject: subjectA },
    });
    await waitFor(() => expect(hook.result.current.state.threads).toHaveLength(1));
    // The first owner of A has a read out when the panel moves away.
    const lateA = deferred<typeof page>();
    vi.mocked(a.port.listThreads).mockReturnValueOnce(lateA.promise);
    act(() => a.emit("appended"));
    // Owner B's first read is out too.
    const lateB = deferred<typeof page>();
    vi.mocked(b.port.listThreads).mockReturnValueOnce(lateB.promise);
    hook.rerender({ port: b.port, subject: subjectB });
    // Back on A: a new owner whose first read is refused.
    vi.mocked(a.port.listThreads).mockRejectedValueOnce(refused());
    hook.rerender({ port: a.port, subject: subjectA });
    await waitFor(() => expectLatched(hook));
    await act(async () => {
      lateA.resolve(page);
      lateB.resolve(page);
      await Promise.all([lateA.promise, lateB.promise]);
    });
    await settle();
    expectLatched(hook);
  });

  it("is not cleared by an older page's success", async () => {
    const a = makePort();
    vi.mocked(a.port.listThreads).mockResolvedValue({
      threads: [{ thread, entries: [entry], olderEntries: 1 }],
      olderThreads: 5,
    });
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.olderThreads).toBe(5));
    const olderThreads = deferred<typeof page>();
    const olderEntries = deferred<{ threadId: string; entries: CommentEntryView[]; olderEntries: null }>();
    vi.mocked(a.port.listThreads).mockReturnValueOnce(olderThreads.promise);
    vi.mocked(a.port.listEntries).mockReturnValueOnce(olderEntries.promise);
    let pending!: Promise<unknown>;
    act(() => {
      pending = Promise.all([
        hook.result.current.loadOlderThreads(),
        hook.result.current.loadOlderEntries("t1"),
      ]);
    });
    vi.mocked(a.port.listThreads).mockRejectedValueOnce(refused());
    act(() => a.emit("appended"));
    await waitFor(() => expectLatched(hook));
    await act(async () => {
      olderThreads.resolve({
        threads: [{ thread: { ...thread, id: "t0", alias: "TH-0" }, entries: [], olderEntries: null }],
        olderThreads: null,
      });
      olderEntries.resolve({ threadId: "t1", entries: [{ ...entry, id: "e0", number: 0 }], olderEntries: null });
      await pending;
    });
    await settle();
    expectLatched(hook);
  });
});

describe("useCommentThreads: the latch opens only with an adopted page, and stale refusals still count", () => {
  it("leaves both the published state and the dispatch latch closed after a malformed or unreadable recovery page", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const unreadable: unknown[] = [
      { threads: null, olderThreads: null },
      {
        olderThreads: null,
        get threads(): never {
          throw new Error("unreadable page");
        },
      },
      { threads: [{ thread: null, entries: [], olderEntries: null }], olderThreads: null },
    ];
    for (const bad of unreadable) {
      const a = makePort();
      const hook = renderHook(() => useCommentThreads(a.port, subjectA));
      await waitFor(() => expect(hook.result.current.state.threads).toHaveLength(1));
      vi.mocked(a.port.listThreads).mockRejectedValueOnce(refused());
      act(() => a.emit("appended"));
      await waitFor(() => expectLatched(hook));

      // A fresh read after the refusal answers, but its page cannot be adopted.
      vi.mocked(a.port.listThreads).mockResolvedValueOnce(bad as typeof page);
      act(() => a.emit("appended"));
      await waitFor(() =>
        expect(hook.result.current.state.loadError?.message).toBe("Comments could not be read."),
      );
      expectLatched(hook);
      await act(async () => {
        await hook.result.current.appendTo("t1", "must not dispatch");
        await hook.result.current.startThread("must not open");
        await hook.result.current.closeThread("t1");
      });
      expect(a.port.appendComment).not.toHaveBeenCalled();
      expect(a.port.openThread).not.toHaveBeenCalled();
      expect(a.port.closeThread).not.toHaveBeenCalled();

      // Control: a readable fresh page opens both together.
      act(() => a.emit("appended"));
      await waitFor(() => expect(hook.result.current.state.storeUnavailable).toBeNull());
      expect(hook.result.current.state.loadError).toBeNull();
      await act(async () => {
        await hook.result.current.appendTo("t1", "now it may");
      });
      expect(a.port.appendComment).toHaveBeenCalledWith("t1", "now it may");
      hook.unmount();
    }
  });

  it("latches on a superseded recipient refusal, drops a superseded ordinary error, and recovers only on a read started after it", async () => {
    for (const lateError of ["ordinary", "refusal"] as const) {
      const a = makePort();
      const late = deferred<CommentRecipientView[]>();
      vi.mocked(a.port.listRecipients).mockReturnValueOnce(late.promise);
      const hook = renderHook(() => useCommentThreads(a.port, subjectA));
      await waitFor(() => expect(a.port.listRecipients).toHaveBeenCalledTimes(1));
      // A recipient change supersedes the first recipient read, and is served.
      act(() => a.emit("recipient_added"));
      await waitFor(() => expect(hook.result.current.state.threads[0]?.recipientsLoaded).toBe(true));
      // A list read that starts before the late answer is still out.
      const earlier = deferred<typeof page>();
      vi.mocked(a.port.listThreads).mockReturnValueOnce(earlier.promise);
      act(() => a.emit("appended"));
      await act(async () => {
        late.reject(lateError === "refusal" ? refused() : new CommentsPortError("failed", "database is locked"));
        await late.promise.catch(() => undefined);
      });
      // The superseded read's content is dropped either way.
      expect(hook.result.current.state.threads[0].recipientsError).toBeNull();
      if (lateError === "ordinary") {
        expect(hook.result.current.state.storeUnavailable).toBeNull();
        hook.unmount();
        continue;
      }
      // A refusal is evidence about the store, not stale content.
      expectLatched(hook);
      await act(async () => {
        await hook.result.current.appendTo("t1", "must not dispatch");
      });
      expect(a.port.appendComment).not.toHaveBeenCalled();
      // Neither the success already received nor a read already out satisfies recovery.
      await act(async () => {
        earlier.resolve(page);
        await earlier.promise;
      });
      await settle();
      expectLatched(hook);
      act(() => a.emit("appended"));
      await waitFor(() => expect(hook.result.current.state.storeUnavailable).toBeNull());
      hook.unmount();
    }
  });

  it("never latches the current owner on a refusal answered for an owner that is no longer current", async () => {
    for (const change of ["port", "subject"] as const) {
      const a = makePort();
      const b = makePort();
      const late = deferred<CommentRecipientView[]>();
      vi.mocked(a.port.listRecipients).mockReturnValueOnce(late.promise);
      const hook = renderHook(({ port, subject }) => useCommentThreads(port, subject), {
        initialProps: { port: a.port, subject: subjectA },
      });
      await waitFor(() => expect(a.port.listRecipients).toHaveBeenCalledTimes(1));
      const next = change === "port" ? { port: b.port, subject: subjectA } : { port: a.port, subject: subjectB };
      hook.rerender(next);
      await waitFor(() => expect(hook.result.current.state.threads[0]?.recipientsLoaded).toBe(true));
      await act(async () => {
        late.reject(refused());
        await late.promise.catch(() => undefined);
      });
      await settle();
      expect(hook.result.current.state.storeUnavailable).toBeNull();
      await act(async () => {
        await hook.result.current.appendTo("t1", "the new owner writes");
      });
      expect(next.port.appendComment).toHaveBeenCalledWith("t1", "the new owner writes");
      hook.unmount();
    }
  });

  it("latches on a superseded older-comments refusal and drops a superseded ordinary error", async () => {
    for (const lateError of ["ordinary", "refusal"] as const) {
      const a = makePort();
      vi.mocked(a.port.listThreads).mockResolvedValue({
        threads: [{ thread, entries: [entry], olderEntries: 1 }],
        olderThreads: null,
      });
      const hook = renderHook(() => useCommentThreads(a.port, subjectA));
      await waitFor(() => expect(hook.result.current.state.threads[0]?.olderEntries).toBe(1));
      const first = deferred<{ threadId: string; entries: CommentEntryView[]; olderEntries: null }>();
      vi.mocked(a.port.listEntries)
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ threadId: "t1", entries: [], olderEntries: null });
      act(() => {
        void hook.result.current.loadOlderEntries("t1");
      });
      // The thread leaves the list and comes back, so a second older read
      // supersedes the first.
      vi.mocked(a.port.listThreads).mockResolvedValueOnce({ threads: [], olderThreads: null });
      act(() => a.emit("appended"));
      await waitFor(() => expect(hook.result.current.state.threads).toHaveLength(0));
      act(() => a.emit("appended"));
      await waitFor(() => expect(hook.result.current.state.threads).toHaveLength(1));
      await act(async () => {
        await hook.result.current.loadOlderEntries("t1");
      });
      expect(a.port.listEntries).toHaveBeenCalledTimes(2);
      await act(async () => {
        first.reject(lateError === "refusal" ? refused() : new CommentsPortError("failed", "database is locked"));
        await first.promise.catch(() => undefined);
      });
      expect(hook.result.current.state.threads[0].error).toBeNull();
      if (lateError === "refusal") expectLatched(hook);
      else expect(hook.result.current.state.storeUnavailable).toBeNull();
      hook.unmount();
    }
  });

  it("pages past non-matching older thread pages when given a filter predicate and latches on refusal mid-loop", async () => {
    const a = makePort();
    const makeThread = (id: string, alias: string, state: "open" | "closed" = "closed") => ({
      ...thread,
      id,
      alias,
      state,
    });
    vi.mocked(a.port.listThreads)
      .mockResolvedValueOnce({ threads: [{ thread: makeThread("t3", "TH-3", "open"), entries: [], olderEntries: null }], olderThreads: 3 })
      .mockResolvedValueOnce({ threads: [{ thread: makeThread("t2", "TH-2"), entries: [], olderEntries: null }], olderThreads: 2 })
      .mockResolvedValueOnce({ threads: [{ thread: makeThread("t1", "TH-1"), entries: [], olderEntries: null }], olderThreads: null });
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.olderThreads).toBe(3));
    await act(async () => {
      await hook.result.current.loadOlderThreads((candidate) => candidate.id === "t1");
    });
    expect(hook.result.current.state.threads.map((item) => item.thread.id)).toEqual(["t3", "t2", "t1"]);
    expect(hook.result.current.state.olderThreads).toBeNull();
    expect(hook.result.current.state.loadingOlderThreads).toBe(false);
    hook.unmount();

    const b = makePort();
    vi.mocked(b.port.listThreads)
      .mockResolvedValueOnce({ threads: [{ thread: makeThread("t3", "TH-3", "open"), entries: [], olderEntries: null }], olderThreads: 3 })
      .mockResolvedValueOnce({ threads: [{ thread: makeThread("t2", "TH-2"), entries: [], olderEntries: null }], olderThreads: 2 })
      .mockRejectedValueOnce(refused());
    const second = renderHook(() => useCommentThreads(b.port, subjectA));
    await waitFor(() => expect(second.result.current.state.olderThreads).toBe(3));
    await act(async () => {
      await second.result.current.loadOlderThreads((candidate) => candidate.id === "t1");
    });
    expect(second.result.current.state.threads.map((item) => item.thread.id)).toEqual(["t3", "t2"]);
    expect(second.result.current.state.loadingOlderThreads).toBe(false);
    expectLatched(second);
    second.unmount();
  });

  it("review control: a filtered scan does not exhaust the bridge with hidden recipient reads", async () => {
    const { PendingInvokeRegistry } = createRequire(import.meta.url)("../../../../electron/pendingInvokes.cjs");
    const registry = new PendingInvokeRegistry({ maxPending: 96 });
    const a = makePort();
    const file: CommentSubjectInput = { kind: "file", path: "/repo/review.md" };
    const pendingIds: string[] = [];
    vi.mocked(a.port.listThreads).mockImplementation(async (_subject, options) => {
      const first = Math.min(111, (options?.olderThan ?? 112) - 1);
      const count = Math.min(first, options?.threadLimit ?? 10);
      const oldest = first - count + 1;
      return {
        threads: Array.from({ length: count }, (_, i) => {
          const n = first - i;
          return { thread: { ...thread, id: `t${n}`, alias: `TH-${n}` }, entries: [], olderEntries: null };
        }),
        olderThreads: oldest > 1 ? oldest : null,
      };
    });
    vi.mocked(a.port.listRecipients).mockImplementation(id => new Promise((resolve, reject) => {
      pendingIds.push(id);
      registry.register(id, "comments.recipients_list", resolve, reject);
    }));
    const hook = renderHook(() => useCommentThreads(a.port, file));
    try {
      await waitFor(() => expect(hook.result.current.state.threads).toHaveLength(10));
      while (pendingIds.length > 0) {
        await act(async () => pendingIds.splice(0).forEach(id => registry.resolve(id, [])));
      }
      await act(async () => {
        await hook.result.current.loadOlderThreads(candidate => candidate.id === "t1");
      });
      expect(hook.result.current.state.threads.at(-1)?.thread.id).toBe("t1");
      const boardWrite = new Promise((resolve, reject) => {
        if (registry.register("board", "action_items.update", resolve, reject)) registry.resolve("board", "ok");
      });
      await expect(boardWrite).resolves.toBe("ok");
      // The matched thread's recipient read completes cleanly.
      expect(pendingIds).toEqual(["t1"]);
      await act(async () => pendingIds.splice(0).forEach(id => registry.resolve(id, [])));
      expect(hook.result.current.state.threads.at(-1)?.recipientsLoaded).toBe(true);
    } finally {
      await act(async () => pendingIds.forEach(id => registry.resolve(id, [])));
      hook.unmount();
    }
  });

  it("retires an in-flight filtered scan when the active section filter switches without dropping loaded file threads", async () => {
    const a = makePort();
    const file: CommentSubjectInput = { kind: "file", path: "/repo/review.md" };
    const pageTwo = deferred<{ threads: Array<{ thread: typeof thread; entries: []; olderEntries: null }>; olderThreads: number | null }>();
    vi.mocked(a.port.listThreads)
      .mockResolvedValueOnce({ threads: [{ thread: { ...thread, id: "t3", alias: "TH-3" }, entries: [], olderEntries: null }], olderThreads: 3 })
      .mockResolvedValueOnce({ threads: [{ thread: { ...thread, id: "t1", alias: "TH-1" }, entries: [], olderEntries: null }], olderThreads: null })
      .mockReturnValueOnce(pageTwo.promise)
      .mockResolvedValue({ threads: [{ thread: { ...thread, id: "t1", alias: "TH-1" }, entries: [], olderEntries: null }], olderThreads: null });
    const filterA = (candidate: typeof thread) => candidate.id === "t1";
    const filterB = (candidate: typeof thread) => candidate.id === "t3";
    const hook = renderHook(
      ({ filter }: { filter: (candidate: typeof thread) => boolean }) => useCommentThreads(a.port, file, "panel", filter),
      { initialProps: { filter: filterA } },
    );
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    act(() => {
      void hook.result.current.loadOlderThreads(filterA);
    });
    expect(hook.result.current.state.loadingOlderThreads).toBe(true);
    hook.rerender({ filter: filterB });
    expect(hook.result.current.state.loadingOlderThreads).toBe(false);
    await act(async () => {
      pageTwo.resolve({ threads: [{ thread: { ...thread, id: "t2", alias: "TH-2" }, entries: [], olderEntries: null }], olderThreads: 2 });
    });
    // Retired scan answer is dropped and no further scan page is fetched for filterA; loaded file threads remain.
    expect(hook.result.current.state.threads.map((item) => item.thread.id)).toEqual(["t3"]);
    hook.unmount();
  });

  it("displays the returned first page while the older-only probe is pending", async () => {
    const a = makePort();
    const file: CommentSubjectInput = { kind: "file", path: "/repo/review.md" };
    const probe = deferred<Awaited<ReturnType<CommentsPort["listThreads"]>>>();
    vi.mocked(a.port.listThreads)
      .mockResolvedValueOnce({ ...page, olderThreads: 2 })
      .mockReturnValueOnce(probe.promise);
    const keep = () => true;
    const hook = renderHook(() => useCommentThreads(a.port, file, "panel", keep));
    try {
      await waitFor(() => expect(a.port.listThreads).toHaveBeenCalledTimes(2));
      expect(hook.result.current.state.phase).toBe("ready");
      expect(hook.result.current.state.threads.map(row => row.thread.id)).toEqual([thread.id]);
    } finally {
      await act(async () => probe.resolve({ threads: [], olderThreads: null }));
      hook.unmount();
    }
  });

  it("initial probe for section A cannot hide section B's pager", async () => {
    const a = makePort();
    const file: CommentSubjectInput = { kind: "file", path: "/repo/review.md" };
    const probe = deferred<Awaited<ReturnType<CommentsPort["listThreads"]>>>();
    const visible = { thread: { ...thread, id: "t3", alias: "TH-3" }, entries: [], olderEntries: null };
    const older = { threads: page.threads, olderThreads: null };
    vi.mocked(a.port.listThreads)
      .mockResolvedValueOnce({ threads: [visible], olderThreads: 3 })
      .mockReturnValueOnce(probe.promise)
      .mockResolvedValue(older);
    const aSection = (item: CommentThreadView) => item.id === "t3";
    const bSection = (item: CommentThreadView) => item.id === "t1";
    const hook = renderHook(({ filter }) => useCommentThreads(a.port, file, "panel", filter), {
      initialProps: { filter: aSection },
    });
    await waitFor(() => expect(a.port.listThreads).toHaveBeenCalledTimes(2));
    hook.rerender({ filter: bSection });
    await act(async () => probe.resolve(older));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    expect(hook.result.current.state.olderThreads).toBe(3);
    expect(hook.result.current.state.hasOlderMatch).not.toBe(false);
    hook.unmount();
  });

  it("re-enriches a visible thread whose recipients changed while another section was open", async () => {
    const a = makePort();
    const file: CommentSubjectInput = { kind: "file", path: "/repo/review.md" };
    vi.mocked(a.port.listThreads).mockResolvedValue({
      threads: [{ thread: { ...thread, id: "t2", alias: "TH-2" }, entries: [], olderEntries: null }, ...page.threads],
      olderThreads: null,
    });
    const aSection = (item: CommentThreadView) => item.id === "t1";
    const bSection = (item: CommentThreadView) => item.id === "t2";
    const hook = renderHook(({ filter }) => useCommentThreads(a.port, file, "panel", filter), {
      initialProps: { filter: aSection },
    });
    const reads = (id: string) => vi.mocked(a.port.listRecipients).mock.calls.filter(([threadId]) => threadId === id).length;
    const loaded = (id: string) => hook.result.current.state.threads.find(row => row.thread.id === id)?.recipientsLoaded;
    await waitFor(() => expect(loaded("t1")).toBe(true));
    hook.rerender({ filter: bSection });
    await waitFor(() => expect(loaded("t2")).toBe(true));
    const before = reads("t1");
    await act(async () => {
      const notify = vi.mocked(a.port.subscribe).mock.calls[0]![0];
      notify({ subjectKind: "file", subjectKey: file.path, threadId: "t1", change: "recipient_removed" });
    });
    hook.rerender({ filter: aSection });
    // Its recipient rows (display data) are read again once it is visible.
    await waitFor(() => expect(reads("t1")).toBeGreaterThan(before));
    hook.unmount();
  });

  it("adopts inline recipients and repliers without calling listRecipients, and falls back when membership moves mid-read", async () => {
    const a = makePort();
    const inlineRecipient = {
      id: "r1",
      label: "Bot",
      projectId: "p1",
      kind: "nexus-agent",
      source: "nexus",
      targetId: "a_bot",
      removed: false,
    };
    const inlineRemoved = {
      id: "r2",
      label: "Peer",
      projectId: "p1",
      kind: "nexus-agent",
      source: "nexus",
      targetId: "a_peer",
      removed: true,
    };
    const inlineReplier = { via: "relay" as const, authorId: "a_bot", label: "Bot", lastReplyAt: 123 };
    vi.mocked(a.port.listThreads).mockResolvedValueOnce({
      threads: [
        {
          thread,
          entries: [entry],
          olderEntries: null,
          recipients: [inlineRecipient, inlineRemoved],
          repliers: [inlineReplier],
        },
      ],
      olderThreads: null,
    });
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    const row = hook.result.current.state.threads[0]!;
    expect(row.recipientsLoaded).toBe(true);
    expect(row.recipients).toEqual([inlineRecipient]);
    expect(row.removedRecipients).toEqual([inlineRemoved]);
    expect(row.repliers).toEqual([inlineReplier]);
    expect(a.port.listRecipients).not.toHaveBeenCalled();
    hook.unmount();

    // If a membership event arrives while listThreads is in flight, inline recipients are not trusted.
    const b = makePort();
    const pendingList = deferred<Awaited<ReturnType<CommentsPort["listThreads"]>>>();
    vi.mocked(b.port.listThreads).mockReturnValueOnce(pendingList.promise);
    const second = renderHook(() => useCommentThreads(b.port, subjectA));
    await waitFor(() => expect(b.port.listThreads).toHaveBeenCalledTimes(1));
    act(() => {
      const notify = vi.mocked(b.port.subscribe).mock.calls[0]![0];
      notify({ subjectKind: "task", subjectKey: subjectA.taskId, threadId: thread.id, change: "recipient_added" });
    });
    await act(async () => {
      pendingList.resolve({
        threads: [{ thread, entries: [entry], olderEntries: null, recipients: [inlineRecipient], repliers: [] }],
        olderThreads: null,
      });
    });
    await waitFor(() => expect(b.port.listRecipients).toHaveBeenCalledWith(thread.id));
    second.unmount();
  });

  it("filtered loadOlderThreads uses 50-thread pages and clears loadingOlderThreads before pending probe resolves", async () => {
    const a = makePort();
    const file: CommentSubjectInput = { kind: "file", path: "/repo/review.md" };
    const probe = deferred<Awaited<ReturnType<CommentsPort["listThreads"]>>>();
    const filter = (candidate: CommentThreadView) => candidate.id === "t2";
    vi.mocked(a.port.listThreads)
      .mockResolvedValueOnce({ threads: [{ thread: { ...thread, id: "t3", alias: "TH-3" }, entries: [], olderEntries: null }], olderThreads: 3 })
      .mockResolvedValueOnce({ threads: [{ thread: { ...thread, id: "t2", alias: "TH-2" }, entries: [], olderEntries: null }], olderThreads: 2 })
      .mockResolvedValueOnce({ threads: [{ thread: { ...thread, id: "t2", alias: "TH-2" }, entries: [], olderEntries: null }], olderThreads: 2 })
      .mockReturnValueOnce(probe.promise);
    const hook = renderHook(() => useCommentThreads(a.port, file, "panel", filter));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    await waitFor(() => expect(a.port.listThreads).toHaveBeenCalledTimes(2));

    await act(async () => {
      await hook.result.current.loadOlderThreads(filter);
    });
    // Filtered older page requested threadLimit=50 and cleared loadingOlderThreads while probe is still pending.
    expect(vi.mocked(a.port.listThreads).mock.calls[2]?.[1]).toMatchObject({ threadLimit: 50, olderThan: 3 });
    expect(hook.result.current.state.loadingOlderThreads).toBe(false);
    expect(hook.result.current.state.threads.map((item) => item.thread.id)).toEqual(["t3", "t2"]);

    await act(async () => probe.resolve({ threads: [], olderThreads: null }));
    await waitFor(() => expect(hook.result.current.state.hasOlderMatch).toBe(false));
    hook.unmount();
  });
});

// Send saves the comment, then resolves who it goes to from the host's
// delivery AT THAT MOMENT (owner by exact id, then each @mention) and hands it to Nexus once
// per recipient. The outcomes stay on the comment; nothing is retried.
describe("useCommentThreads: Send resolves who it goes to at the click and sends once each", () => {
  const GATEWAY = "http://127.0.0.1:4100";
  function rosterAgent(name: string, agent: string, state: "online" | "unresolved" = "online") {
    const direct = { providerId: "lens.nexus", gatewayUrl: GATEWAY, agentId: agent, node: null };
    return {
      linkId: `direct:${agent}`,
      label: name,
      recipient: { projectId: "", kind: "direct-agent:lens.nexus", source: GATEWAY, targetId: JSON.stringify([agent, null]) },
      direct,
      unlinked: true,
      state,
    };
  }
  function deliveryOf(agents: ReturnType<typeof rosterAgent>[], ownerId: string | null, send: ReturnType<typeof vi.fn>) {
    const owner = agents.find((agent) => agent.direct.agentId === ownerId) ?? null;
    return {
      targets: [],
      rosterTargets: agents,
      ownerLinkId: owner?.linkId ?? null,
      ownerId,
      unavailableReason: null,
      send,
    } as unknown as import("@/ports/comments/CommentDeliveryPort").CommentDelivery;
  }
  function sendingPort() {
    const made = makePort();
    let snapshots = 0;
    const port = made.port as CommentsPort & Record<string, unknown>;
    port.addressEntry = vi.fn(async (entryId: string, recipients: readonly { recipient: import("@/ports/comments/CommentsPort").CommentRecipientInput; label: string }[]) => ({
      entryId,
      entryAlias: "TH-1#1",
      recipients: recipients.map((item) => ({
        snapshotId: `snap-${(snapshots += 1)}`,
        recipient: item.recipient,
        label: item.label,
        deliveryState: null,
        message: `envelope:${item.label}`,
      })),
    }));
    port.recordReceipt = vi.fn(async () => undefined);
    return made;
  }

  it.each(["missing", "empty", "terminal"])("withholds the send when addressing finishes after the ticket becomes %s", async state => {
    const { port } = sendingPort();
    const send = vi.fn();
    const host = deliveryOf([rosterAgent("bot", "a_bot")], null, send);
    const addressed = deferred<void>();
    const original = port.addressEntry!;
    let deleted = false;
    port.addressEntry = async (...args) => {
      const answer = await original(...args);
      await addressed.promise;
      return answer;
    };
    vi.mocked(port.listThreads).mockImplementation(async () => {
      if (!deleted) return page;
      if (state === "missing") throw new CommentsPortError("not_found", "Ticket not found");
      if (state === "terminal") return { ...page, subjectClosed: "Ticket done" };
      return { threads: [], olderThreads: null };
    });
    const hook = renderHook(() => useCommentThreads(port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    let sent!: Promise<unknown>;
    await act(async () => {
      await hook.result.current.appendTo("t1", "@bot look", {
        delivery: host, typed: "@bot look", onSent: outcomes => { sent = outcomes; },
      });
      expect(original).toHaveBeenCalledOnce();
      deleted = true;
      addressed.resolve();
      expect(await sent).toMatchObject([{ ok: false }]);
    });
    expect(send).not.toHaveBeenCalled();
    expect(port.recordReceipt).not.toHaveBeenCalled();
  });

  it("checks the ticket again after a held recipient answer before sending to the next agent", async () => {
    const { port } = sendingPort();
    let deleted = false;
    vi.mocked(port.listThreads).mockImplementation(async () => {
      if (deleted) throw new CommentsPortError("not_found", "Ticket not found");
      return page;
    });
    const first = deferred<{ status: "accepted"; providerId: string; messageId: string }>();
    const send = vi.fn(() => first.promise);
    const host = deliveryOf([rosterAgent("bot", "a_bot"), rosterAgent("next", "a_next")], null, send);
    const hook = renderHook(() => useCommentThreads(port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    let sent!: Promise<unknown>;
    await act(async () => {
      await hook.result.current.appendTo("t1", "@bot @next", {
        delivery: host, typed: "@bot @next", onSent: outcomes => { sent = outcomes; },
      });
    });
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    await act(async () => {
      deleted = true;
      first.resolve({ status: "accepted", providerId: "lens.nexus", messageId: "m" });
      expect(await sent).toMatchObject([{ ok: true }, { ok: false }]);
    });
    expect(send).toHaveBeenCalledOnce();
    expect(port.recordReceipt).toHaveBeenCalledOnce();
  });

  it("tells whom the button named that they got nothing when agents are gone at Send", async () => {
    const { port } = sendingPort();
    const hook = renderHook(() => useCommentThreads(port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    let sent!: Promise<unknown>;
    await act(async () => {
      await hook.result.current.appendTo("t1", "@bot look", { delivery: null, typed: "@bot look", shownTo: ["bot"], onSent: (outcomes) => { sent = outcomes; } });
      expect(await sent).toEqual([{ label: "bot", role: "mention", ok: false, error: "Not sent: agents cannot be reached right now." }]);
    });
  });

  it.each(["append", "start", "close"] as const)("says a failed %s also when its panel is gone, and nothing when it is still there", async (what) => {
    for (const gone of [false, true]) {
      const { port } = sendingPort();
      const answer = deferred<never>();
      if (what === "append") vi.mocked(port.appendComment).mockReturnValueOnce(answer.promise);
      if (what === "start") vi.mocked(port.openThread).mockReturnValueOnce(answer.promise);
      if (what === "close") vi.mocked(port.closeThread).mockReturnValueOnce(answer.promise);
      const hook = renderHook(() => useCommentThreads(port, { ...subjectA, alias: "T-7" } as typeof subjectA));
      await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
      const toasts = renderHook(() => useToasts());
      const before = toasts.result.current.length;
      let done!: Promise<unknown>;
      act(() => {
        const { appendTo, startThread, closeThread } = hook.result.current;
        done = what === "append" ? appendTo("t1", "Mine") : what === "start" ? startThread("Mine") : closeThread("t1");
      });
      if (gone) hook.unmount();
      await act(async () => {
        answer.reject(new CommentsPortError("failed", `No answer to ${what}.`));
        await done;
      });
      const said = toasts.result.current.slice(before).map((item) => item.message);
      expect(said).toEqual(!gone ? [] : [what === "close" ? "The discussion on T-7 could not be closed. No answer to close."
        : `Your comment on T-7 was not saved. The text is still there. No answer to ${what}.`]);
      cleanup();
    }
  });

  it("sends to the agent that was named at the press: another one of the same name does not get it, and a gone one gets nothing", async () => {
    const a = sendingPort();
    const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m" }));
    let current = deliveryOf([rosterAgent("bot", "a_bot_old")], null, send);
    const saved = deferred<CommentEntryView>();
    vi.mocked(a.port.appendComment).mockReturnValueOnce(saved.promise);
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    let outcomes!: Promise<unknown>;
    act(() => {
      void hook.result.current.appendTo("t1", "@bot look", {
        delivery: current,
        typed: "@bot look",
        onSent: (sent) => {
          outcomes = sent;
        },
      });
    });
    // While it is being saved another agent gets the same name.
    current = deliveryOf([rosterAgent("bot", "a_bot_new")], null, send);
    await act(async () => {
      saved.resolve(entry);
    });
    await act(async () => {
      await outcomes;
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0] as unknown[])[0]).toMatchObject({ direct: { agentId: "a_bot_old" } });
    expect(hook.result.current.state.threads[0]!.sendOutcomes.e1).toEqual([{ label: "bot", role: "mention", ok: true, error: null }]);

    // Reviewer gone by the next Send: nothing is sent, and it says so.
    current = deliveryOf([], null, send);
    let second!: Promise<unknown>;
    await act(async () => {
      await hook.result.current.appendTo("t1", "@bot again", {
        delivery: current,
        typed: "@bot again",
        onSent: (sent) => {
          second = sent;
        },
      });
      await second;
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await second).toEqual([{ label: "bot", role: "mention", ok: false, error: "@bot isn't a live agent." }]);
    hook.unmount();
  });

  it("keeps Nexus's error for that recipient, still sends the others, and never sends again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const a = sendingPort();
      const send = vi.fn(async (target: { label: string }) =>
        target.label === "bot"
          ? { status: "refused" as const, reason: "agent not found" }
          : { status: "accepted" as const, providerId: "lens.nexus", messageId: "m" });
      const delivery = deliveryOf([rosterAgent("triage", "a_triage"), rosterAgent("bot", "a_bot"), rosterAgent("analyst", "a_analyst")], "a_triage", send);
      const hook = renderHook(() => useCommentThreads(a.port, subjectA));
      await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
      let sent!: Promise<unknown>;
      await act(async () => {
        await hook.result.current.appendTo("t1", "@triage @bot @analyst @ghost", {
          delivery,
          typed: "see @bot @analyst @ghost",
          onSent: (outcomes) => {
            sent = outcomes;
          },
        });
        await sent;
      });
      expect(send.mock.calls.map(([target]) => (target as { label: string }).label)).toEqual(["triage", "bot", "analyst"]);
      expect(hook.result.current.state.threads[0]!.sendOutcomes.e1).toEqual([
        { label: "triage", role: "owner", ok: true, error: null },
        { label: "bot", role: "mention", ok: false, error: "agent not found" },
        { label: "analyst", role: "mention", ok: true, error: null },
        { label: "ghost", role: "mention", ok: false, error: "@ghost isn't a live agent." },
      ]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      hook.rerender();
      expect(send).toHaveBeenCalledTimes(3);
      expect(Object.keys(hook.result.current)).not.toEqual(expect.arrayContaining(["deliver", "resetDelivery", "retargetDelivery"]));
      hook.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an owner id that is not live gets nothing, even when a live agent has the owner's old name", async () => {
    const a = sendingPort();
    const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m" }));
    // The stored owner is a_manager_old; the live "manager" is another agent.
    const delivery = deliveryOf([rosterAgent("triage", "a_triage_new")], "a_triage_old", send);
    const hook = renderHook(() => useCommentThreads(a.port, subjectA));
    await waitFor(() => expect(hook.result.current.state.phase).toBe("ready"));
    let sent!: Promise<unknown>;
    await act(async () => {
      await hook.result.current.appendTo("t1", "please look", {
        delivery,
        typed: "please look",
        onSent: (outcomes) => {
          sent = outcomes;
        },
      });
      await sent;
    });
    expect(send).not.toHaveBeenCalled();
    expect(await sent).toEqual([
      { label: "Unknown agent", role: "owner", ok: false, error: "The owner Unknown agent isn't a live agent, so it was not sent to them.", title: "a_triage_old" },
    ]);
    hook.unmount();
  });
});
