// @vitest-environment jsdom
//
// T-969: the send queue is SESSION state. These controls drive the production
// turn actions and the production navigation (loadSessionAction / newChat,
// with their real local reset and background hydration) over one session
// queue store, the way SessionRuntimeProvider wires them, against a backend
// fake that behaves like the real one: a session runs one turn at a time and
// refuses a second send while running; hydration reports the session's
// running state at the moment it resolves.
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { backend, deferred, mount } from "./__tests__/sessionQueuePane";
import type { InjectMessageResult } from "@/runtime/implementations/tauriCommands";

/** The runtime's acknowledgement of an inject. */
const INJECTED: InjectMessageResult = { queued: true, in_flight: true, priority: "now" };
import { DraftQueueRefusedError, QueueHeldError } from "./useSessionTurnActions";

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the send queue is the session's, not the pane visit's", () => {
  it("returning to a running A: A's queue is intact, nothing drains before A's running state is hydrated, then each row goes to A exactly once; B's queue stays B's", async () => {
    const api = backend();
    const h = mount(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    await h.send("q2");
    expect(h.sentTo("sess-a")).toEqual(["a1"]);
    expect(h.ids(h.pane().pending)).toEqual(["q1", "q2"]);

    // Leave A while its turn runs; B gets its own turn and its own queue.
    await h.open("sess-b");
    expect(h.pane().pending).toEqual([]);
    await h.send("b1");
    await h.send("bq1");
    expect(h.ids(h.pane().pending)).toEqual(["bq1"]);
    expect(h.ids(h.queueOf("sess-a"))).toEqual(["q1", "q2"]);

    // Return to A while A still runs, with A's running-state hydrate held.
    const firstHydrate = deferred<void>();
    api.hydrateGates.set("sess-a", firstHydrate);
    await h.open("sess-a");
    await h.settle(2000);
    // Intact, still plainly queued, and nothing sent on the reset idle flags.
    expect(h.ids(h.pane().pending)).toEqual(["q1", "q2"]);
    expect(h.pane().pending.every((row) => (row.state ?? "queued") === "queued")).toBe(true);
    expect(h.sentTo("sess-a")).toEqual(["a1"]);

    // Leave A again (still running, still unhydrated) and come back.
    await h.open("sess-b");
    expect(h.ids(h.pane().pending)).toEqual(["bq1"]);
    expect(h.ids(h.queueOf("sess-a"))).toEqual(["q1", "q2"]);
    const secondHydrate = deferred<void>();
    api.hydrateGates.set("sess-a", secondHydrate);
    await h.open("sess-a");
    await act(async () => {
      firstHydrate.resolve();
      secondHydrate.resolve();
    });
    await h.settle(2000);
    // Hydrated: A is running, so still nothing drains.
    expect(h.sentTo("sess-a")).toEqual(["a1"]);
    expect(h.ids(h.pane().pending)).toEqual(["q1", "q2"]);

    // A goes idle: its own drain sends each row once, in order, to A.
    await h.finish("sess-a");
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1"]);
    expect(h.ids(h.pane().pending)).toEqual(["q2"]);
    await h.finish("sess-a");
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1", "q2"]);
    await h.finish("sess-a");
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1", "q2"]);
    expect(h.pane().pending).toEqual([]);
    expect(api.runtime.chat.sendMessage).toHaveBeenCalledTimes(4);

    // B never sent or showed A's rows; B's own queue is intact.
    expect(h.sentTo("sess-b")).toEqual(["b1"]);
    expect(h.ids(h.queueOf("sess-b"))).toEqual(["bq1"]);
  });

  it("a held (failed) row and the rows behind it survive leaving A twice and are never re-sent on their own", async () => {
    const api = backend();
    const h = mount(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    await h.send("q2");
    // A's drain of q1 is refused by the backend.
    api.refuseNext.count = 1;
    await h.finish("sess-a");
    expect(h.sentTo("sess-a")).toEqual(["a1"]);
    const held = () => h.queueOf("sess-a").map((row) => [row.content, row.state ?? "queued"]);
    expect(held()).toEqual([["q1", "failed"], ["q2", "queued"]]);

    for (let visit = 0; visit < 2; visit += 1) {
      await h.open("sess-b");
      expect(h.pane().pending).toEqual([]);
      expect(held()).toEqual([["q1", "failed"], ["q2", "queued"]]);
      await h.open("sess-a");
      await h.settle(2000);
      expect(held()).toEqual([["q1", "failed"], ["q2", "queued"]]);
      expect(h.ids(h.pane().pending)).toEqual(["q1", "q2"]);
    }
    expect(h.sentTo("sess-a")).toEqual(["a1"]);
    expect(h.sentTo("sess-b")).toEqual([]);
  });

  it("a drain of A that fails while the pane shows B settles in A's queue; nothing appears in B's queue or pane", async () => {
    const api = backend();
    const h = mount(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    await h.send("q2");
    const gate = deferred<void>();
    api.sendGates.push(gate);
    await h.finish("sess-a");
    // q1 is claimed by A's drain, still in A's queue while its send is pending.
    expect(h.queueOf("sess-a").map((row) => [row.content, row.state ?? "queued"])).toEqual([
      ["q1", "claimed"],
      ["q2", "queued"],
    ]);
    await h.open("sess-b");
    h.pane().r.setBootError.mockClear();
    await act(async () => {
      gate.reject(new Error("drain refused"));
    });
    await h.settle(400);
    expect(h.pane().pending).toEqual([]);
    expect(h.queueOf("sess-b")).toEqual([]);
    expect(h.pane().r.setBootError).not.toHaveBeenCalled();
    const a = h.queueOf("sess-a");
    expect(a.map((row) => [row.content, row.state ?? "queued"])).toEqual([
      ["q1", "failed"],
      ["q2", "queued"],
    ]);
    expect(a[0]!.error).toContain("drain refused");
    // Back on idle A: the held row is not retried as if unsent, and q2 does
    // not jump it.
    await h.open("sess-a");
    await h.settle(2000);
    expect(h.ids(h.pane().pending)).toEqual(["q1", "q2"]);
    expect(h.sentTo("sess-a")).toEqual(["a1"]);
    expect(h.sentTo("sess-b")).toEqual([]);
  });

  it("a follow-up sent while a draft's first send is still creating its session is refused back to the sender, never queued under the draft", async () => {
    const api = backend();
    const h = mount(api);
    const create = deferred<void>();
    api.createGates.push(create);
    await h.send("first");
    const outcome = await h.submit("second");
    expect(outcome).toBeInstanceOf(DraftQueueRefusedError);
    expect(h.pane().pending).toEqual([]);
    expect(h.pane().r.store.keys()).toEqual([]);
    // The user leaves; the first send's creation then fails without minting.
    await act(async () => {
      h.pane().nav.newChat();
    });
    await act(async () => {
      create.reject(new Error("create failed"));
    });
    await h.settle();
    expect(h.pane().r.store.keys()).toEqual([]);
    expect(api.sends).toEqual([]);
  });
});

describe("every async path re-checks its queue row right before each RPC and before settling", () => {
  /** A on a running turn with q1, q2 (and more) queued behind it. */
  async function runningAWith(api: ReturnType<typeof backend>, rows: string[]) {
    const h = mount(api);
    await h.open("sess-a");
    await h.send("a1");
    for (const row of rows) await h.send(row);
    return h;
  }
  const rowsOf = (h: ReturnType<typeof mount>, key: string) =>
    h.queueOf(key).map((row) => [row.content, row.state ?? "queued"]);

  it("send-now batch: q1's inject is held, the user removes q2 meanwhile; q2 is never injected", async () => {
    const api = backend();
    const h = await runningAWith(api, ["q1", "q2", "q3"]);
    const held = deferred<InjectMessageResult>();
    api.runtime.chat.injectMessage.mockImplementationOnce(() => held.promise);
    let flush!: Promise<void>;
    await act(async () => {
      flush = h.pane().turn.sendQueuedNow();
    });
    // Only q1 is in flight; q2 and q3 are still plainly queued (removable).
    expect(rowsOf(h, "sess-a")).toEqual([["q1", "claimed"], ["q2", "queued"], ["q3", "queued"]]);
    act(() => {
      h.pane().turn.removeQueued(h.queueOf("sess-a")[1]!.id);
    });
    await act(async () => {
      held.resolve(INJECTED);
      await flush;
    });
    const injected = api.runtime.chat.injectMessage.mock.calls.map((call) => call[0]);
    expect(injected).toEqual(["q1", "q3"]);
    expect(api.runtime.chat.injectMessage.mock.calls.every((call) => call[2] === "sess-a")).toBe(true);
    expect(h.queueOf("sess-a")).toEqual([]);
  });

  it("send-now batch: q2 changed while q1's inject is held is not sent as the row the user chose", async () => {
    const api = backend();
    const h = await runningAWith(api, ["q1", "q2"]);
    const held = deferred<InjectMessageResult>();
    api.runtime.chat.injectMessage.mockImplementationOnce(() => held.promise);
    let flush!: Promise<void>;
    await act(async () => {
      flush = h.pane().turn.sendQueuedNow();
    });
    // The client queue offers no edit; this replaces q2 in the store as an
    // edit would.
    act(() => {
      h.pane().r.store.update("sess-a", (prev) =>
        prev.map((row) => (row.content === "q2" ? { ...row, content: "q2 edited" } : row)),
      );
    });
    await act(async () => {
      held.resolve(INJECTED);
      await flush;
    });
    const injected = api.runtime.chat.injectMessage.mock.calls.map((call) => call[0]);
    expect(injected).toEqual(["q1"]);
    expect(rowsOf(h, "sess-a")).toEqual([["q2 edited", "queued"]]);
  });

  it("send-now: a refused row is a barrier to every later flush (no-id and by id); only explicit Retry recovers it", async () => {
    const api = backend();
    const h = await runningAWith(api, ["q1", "q2"]);
    // The backend's typed refusal, across the transport.
    api.injectNext.push("refuse");
    await act(async () => {
      await h.pane().turn.sendQueuedNow();
    });
    expect(rowsOf(h, "sess-a")).toEqual([["q1", "failed"], ["q2", "queued"]]);
    // The general flush stops at the held head: q2 is not sent past it.
    let flushError: unknown = null;
    await act(async () => {
      await h.pane().turn.sendQueuedNow().catch((error: unknown) => (flushError = error));
    });
    expect(flushError).toBeInstanceOf(QueueHeldError);
    await act(async () => {
      await h.pane().turn.sendQueuedNow([h.queueOf("sess-a")[1]!.id]).catch(() => undefined);
    });
    expect(api.runtime.chat.injectMessage).toHaveBeenCalledTimes(1);
    // Explicit retry puts it back in order; A's own drain sends it once idle.
    act(() => {
      h.pane().turn.retryQueued(h.queueOf("sess-a")[0]!.id);
    });
    expect(rowsOf(h, "sess-a")).toEqual([["q1", "queued"], ["q2", "queued"]]);
    await h.finish("sess-a");
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1"]);
  });

  it("drain: a claimed row removed before its send RPC is withdrawn: nothing sent, no error, nothing settled", async () => {
    const api = backend();
    const h = await runningAWith(api, ["q1"]);
    // A pending branch holds the drained dispatch between claim and RPC.
    const branch = deferred<void>();
    (h.pane().r.shared.pendingBranchesRef as { current: Map<string, Promise<void>> }).current.set(
      "sess-a",
      branch.promise,
    );
    await h.finish("sess-a");
    expect(rowsOf(h, "sess-a")).toEqual([["q1", "claimed"]]);
    act(() => {
      h.pane().turn.removeQueued(h.queueOf("sess-a")[0]!.id);
    });
    h.pane().r.setBootError.mockClear();
    await act(async () => {
      branch.resolve();
    });
    await h.settle(400);
    expect(h.sentTo("sess-a")).toEqual(["a1"]);
    expect(h.queueOf("sess-a")).toEqual([]);
    expect(h.pane().r.setBootError).not.toHaveBeenCalled();
  });

  it("send-now batch: an image row removed while q1's inject is held is skipped, not refused for; the text row behind it is sent", async () => {
    const api = backend();
    const h = await runningAWith(api, ["q1"]);
    const image = { path: "/tmp/shot.png", media_kind: "image" as const, mime_type: "image/png" };
    await act(async () => {
      void h.pane().turn.send("look", undefined, [image]).catch(() => undefined);
    });
    await h.send("q3");
    const held = deferred<InjectMessageResult>();
    api.runtime.chat.injectMessage.mockImplementationOnce(() => held.promise);
    let flush!: Promise<void>;
    let flushError: unknown = null;
    await act(async () => {
      flush = h.pane().turn.sendQueuedNow().catch((error: unknown) => {
        flushError = error;
      });
    });
    act(() => {
      h.pane().turn.removeQueued(h.queueOf("sess-a")[1]!.id);
    });
    await act(async () => {
      held.resolve(INJECTED);
      await flush;
    });
    expect(flushError).toBeNull();
    const injected = api.runtime.chat.injectMessage.mock.calls.map((call) => call[0]);
    expect(injected).toEqual(["q1", "q3"]);
    expect(h.queueOf("sess-a")).toEqual([]);
  });
});
