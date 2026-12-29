import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveStreamClient } from "./liveStreamClient";

type PostedMsg = Record<string, unknown>;

async function loadWorkerHarness() {
  vi.resetModules();
  const postedToUi: PostedMsg[] = [];
  let onMessage: ((event: MessageEvent) => void) | null = null;
  const g = globalThis as unknown as {
    window?: unknown;
    document?: unknown;
    postMessage?: (message: unknown) => void;
    addEventListener?: (type: string, listener: (event: MessageEvent) => void) => void;
  };
  const origWindow = g.window;
  const origDocument = g.document;
  const origPost = g.postMessage;
  const origAdd = g.addEventListener;
  delete g.window;
  delete g.document;
  g.postMessage = (message: unknown) => {
    postedToUi.push(message as PostedMsg);
  };
  g.addEventListener = (type: string, listener: (event: MessageEvent) => void) => {
    if (type === "message") onMessage = listener;
  };
  await import("./liveStream.worker");

  const makePort = () => {
    const sent: PostedMsg[] = [];
    const port = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      sent,
      closed: false,
      start: vi.fn(),
      close() {
        this.closed = true;
      },
      postMessage(msg: unknown) {
        sent.push(msg as PostedMsg);
      },
      reply(data: unknown) {
        this.onmessage?.({ data } as MessageEvent);
      },
    };
    return port;
  };

  return {
    postedToUi,
    sendUi(msg: unknown, ports: unknown[] = []) {
      onMessage?.({ data: msg, ports } as unknown as MessageEvent);
    },
    makePort,
    restore() {
      if (origWindow === undefined) delete g.window;
      else g.window = origWindow;
      if (origDocument === undefined) delete g.document;
      else g.document = origDocument;
      if (origPost === undefined) delete g.postMessage;
      else g.postMessage = origPost;
      if (origAdd === undefined) delete g.addEventListener;
      else g.addEventListener = origAdd;
    },
  };
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("liveStream.worker port reads and error suppression", () => {
  let restore: (() => void) | null = null;
  afterEach(() => {
    restore?.();
    restore = null;
  });

  it("queues reads issued before attach-port, flushes live open-lane reads, and skips closed lanes", async () => {
    const h = await loadWorkerHarness();
    restore = h.restore;

    h.sendUi({ type: "set_visible", lanes: ["open", "closing"] });
    h.sendUi({ type: "read", laneKey: "open", agentId: "a1", cmd: "nexus.chat_cache_read", args: {} });
    h.sendUi({ type: "read", laneKey: "closing", agentId: "a2", cmd: "nexus.observe_tail", args: {} });
    // Close second lane before port attaches.
    h.sendUi({ type: "set_visible", lanes: ["open"] });

    const port = h.makePort();
    h.sendUi({ type: "attach-port" }, [port]);
    expect(port.sent).toHaveLength(1);
    expect(port.sent[0]).toMatchObject({ type: "invoke", cmd: "nexus.chat_cache_read" });

    port.reply({
      type: "invoke-reply",
      id: port.sent[0]!.id,
      ok: true,
      value: { messages: [{ key: "c1", body: "cached row", mine: false, when: 1 }], has_before: true },
    });
    await flushMicrotasks();

    const patch = h.postedToUi.find((m) => m.type === "patch") as
      | { batch: { chats: Array<{ laneKey: string; hasBefore?: boolean; upserts: Array<{ text: string }> }> } }
      | undefined;
    expect(patch?.batch.chats[0]).toMatchObject({
      laneKey: "open",
      hasBefore: true,
    });
    expect(patch?.batch.chats[0]?.upserts[0]?.text).toBe("cached row");
    expect(h.postedToUi.some((m) => m.type === "read-error")).toBe(false);
  });

  it("suppresses stream_port_replaced and closed-lane read errors while forwarding active open-lane read errors", async () => {
    const h = await loadWorkerHarness();
    restore = h.restore;

    const port1 = h.makePort();
    h.sendUi({ type: "attach-port" }, [port1]);
    h.sendUi({ type: "set_visible", lanes: ["lane-1", "lane-2"] });

    h.sendUi({ type: "read", laneKey: "lane-1", agentId: "a1", cmd: "nexus.observe_tail", args: {} });
    // Replace port -> in-flight read on port1 is cancelled silently.
    const port2 = h.makePort();
    h.sendUi({ type: "attach-port" }, [port2]);
    await flushMicrotasks();
    expect(port1.closed).toBe(true);
    expect(h.postedToUi.some((m) => m.type === "read-error")).toBe(false);

    // Error for a lane closed while its read is in flight is suppressed.
    h.sendUi({ type: "read", laneKey: "lane-2", agentId: "a2", cmd: "nexus.observe_tail", args: {} });
    const closedInvokeId = port2.sent[0]!.id;
    h.sendUi({ type: "set_visible", lanes: ["lane-1"] });
    port2.reply({ type: "invoke-reply", id: closedInvokeId, ok: false, error: "boom-closed" });
    await flushMicrotasks();
    expect(h.postedToUi.some((m) => m.type === "read-error")).toBe(false);

    // Error for a live open lane reaches the UI.
    h.sendUi({ type: "read", laneKey: "lane-1", agentId: "a1", cmd: "nexus.session_transcript", args: {} });
    const openInvokeId = port2.sent[1]!.id;
    port2.reply({ type: "invoke-reply", id: openInvokeId, ok: false, error: "offline" });
    await flushMicrotasks();
    expect(h.postedToUi.find((m) => m.type === "read-error")).toMatchObject({
      type: "read-error",
      laneKey: "lane-1",
      cmd: "nexus.session_transcript",
      error: "Error: offline",
    });
  });

  it("drops queued pre-port reads across reset and authority changes", async () => {
    const h = await loadWorkerHarness();
    restore = h.restore;

    h.sendUi({ type: "set_visible", lanes: ["lane-r"] });
    h.sendUi({ type: "read", laneKey: "lane-r", agentId: "a1", cmd: "nexus.chat_cache_read", args: {} });
    h.sendUi({ type: "reset", clientEpoch: 1 });
    h.sendUi({ type: "set_visible", lanes: ["lane-r"] });

    const port = h.makePort();
    h.sendUi({ type: "attach-port" }, [port]);
    await flushMicrotasks();
    expect(port.sent).toHaveLength(0);
    expect(h.postedToUi.some((m) => m.type === "read-error")).toBe(false);
  });

  it("stamps client/authority/lane epochs on read-error and client drops stale errors across reopen, hide, and reset", async () => {
    const h = await loadWorkerHarness();
    restore = h.restore;

    const port = h.makePort();
    h.sendUi({ type: "attach-port" }, [port]);
    h.sendUi({ type: "reset", clientEpoch: 2 });
    h.sendUi({ type: "set_visible", lanes: ["lane-e"], laneEpochs: { "lane-e": 3 } });
    h.sendUi({ type: "read", laneKey: "lane-e", agentId: "a1", cmd: "nexus.observe_tail", args: {} });
    port.reply({ type: "invoke-reply", id: port.sent[0]!.id, ok: false, error: "timed-out" });
    await flushMicrotasks();
    expect(h.postedToUi.find((m) => m.type === "read-error")).toMatchObject({
      type: "read-error",
      laneKey: "lane-e",
      cmd: "nexus.observe_tail",
      clientEpoch: 2,
      authorityEpoch: 1,
      laneEpoch: 3,
      error: "Error: timed-out",
    });

    // Now verify client-side epoch and visibility gating on delayed read-error deliveries.
    const fakeWorker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as ((event: ErrorEvent) => void) | null,
      postMessage: vi.fn(),
      terminate: vi.fn(),
      emit(data: unknown) {
        this.onmessage?.({ data } as MessageEvent);
      },
    };
    const seen: Array<{ laneKey: string; cmd: string; error: string }> = [];
    const client = new LiveStreamClient({
      createWorker: () => fakeWorker as unknown as Worker,
      scheduleFrame: (cb) => {
        cb();
        return 1;
      },
      cancelFrame: () => {},
    });
    client.subscribeReadError((err) => seen.push(err));
    client.start();
    client.setVisibleLanes(["lane-e"], 50); // laneEpoch = 1

    const staleReopenError = {
      type: "read-error",
      laneKey: "lane-e",
      cmd: "nexus.observe_tail",
      error: "old-opening",
      clientEpoch: 0,
      authorityEpoch: 0,
      laneEpoch: 1,
    };

    // Hide then reopen -> laneEpoch becomes 3; delayed epoch 1 error must be dropped.
    client.setVisibleLanes([], 50);
    fakeWorker.emit(staleReopenError);
    client.setVisibleLanes(["lane-e"], 50);
    fakeWorker.emit(staleReopenError);
    expect(seen).toHaveLength(0);

    // Reset bumps clientEpoch to 1; delayed clientEpoch 0 error must be dropped.
    client.reset();
    fakeWorker.emit({
      ...staleReopenError,
      laneEpoch: 3,
      error: "pre-reset",
    });
    expect(seen).toHaveLength(0);

    // Current error matching clientEpoch, authorityEpoch, laneEpoch, and visibility delivers.
    fakeWorker.emit({
      type: "read-error",
      laneKey: "lane-e",
      cmd: "nexus.session_transcript",
      error: "current-failure",
      clientEpoch: 1,
      authorityEpoch: 0,
      laneEpoch: 3,
    });
    expect(seen).toEqual([
      { laneKey: "lane-e", cmd: "nexus.session_transcript", error: "current-failure" },
    ]);

    client.dispose();
  });
});
