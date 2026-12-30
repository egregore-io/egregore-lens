import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveStreamClient } from "./liveStreamClient";
import type { EmittedPatchBatch } from "./liveStreamReducer";

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  posted: Array<{ msg: unknown; transfer?: Transferable[] }> = [];
  terminated = false;

  postMessage(msg: unknown, transfer?: Transferable[]): void {
    this.posted.push({ msg, transfer });
  }
  terminate(): void {
    this.terminated = true;
  }
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

describe("LiveStreamClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("delivers rail and chat patches only to matching subscribers and sends frame_ack after paint", () => {
    const workers: FakeWorker[] = [];
    const frames: Array<() => void> = [];
    const client = new LiveStreamClient({
      createWorker: () => {
        const w = new FakeWorker();
        workers.push(w);
        return w as unknown as Worker;
      },
      scheduleFrame: (cb) => {
        frames.push(cb);
        return frames.length;
      },
      cancelFrame: () => {},
    });

    const railA = vi.fn();
    const railB = vi.fn();
    const chatA = vi.fn();
    client.subscribeRail("lane-a", railA);
    client.subscribeRail("lane-b", railB);
    client.subscribeChat("lane-a", chatA);
    client.start();
    client.setVisibleLanes(["lane-a"], 100);

    const batch: EmittedPatchBatch = {
      seq: 7,
      hasMore: false,
      rail: [
        { agentId: "a", laneKey: "lane-a", working: true, waiting: false, turnFailed: false, unread: 0, currentStep: null },
      ],
      chats: [
        { laneKey: "lane-a", rev: 1, upserts: [], removedIds: [], turnActive: true, turnFailed: false },
        { laneKey: "lane-b", rev: 1, upserts: [], removedIds: [], turnActive: false, turnFailed: false },
      ],
    };
    workers[0]!.emit({ type: "patch", batch });

    expect(railA).toHaveBeenCalledTimes(1);
    expect(railB).not.toHaveBeenCalled();
    expect(chatA).toHaveBeenCalledTimes(1);
    expect(client.getRailSummary("lane-a")?.working).toBe(true);

    // Ack is sent only after the scheduled animation frame fires.
    expect(workers[0]!.posted.some((p) => (p.msg as { type?: string }).type === "frame_ack")).toBe(false);
    frames.shift()!();
    expect(workers[0]!.posted.at(-1)?.msg).toEqual({ type: "frame_ack", seq: 7 });

    client.dispose();
    expect(workers[0]!.terminated).toBe(true);
  });

  it("silently restarts an unresponsive worker when heartbeats stop arriving, replays visible lanes, and requests a fresh port", () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const workers: FakeWorker[] = [];
    const restarts: number[] = [];
    const portNeeded: number[] = [];
    const errors: unknown[] = [];
    const readErrors: unknown[] = [];
    const frames: Array<() => void> = [];
    const client = new LiveStreamClient({
      createWorker: () => {
        const w = new FakeWorker();
        workers.push(w);
        return w as unknown as Worker;
      },
      scheduleFrame: (cb) => {
        frames.push(cb);
        return frames.length;
      },
      cancelFrame: () => {},
      heartbeatIntervalMs: 1_000,
      heartbeatTimeoutMs: 2_500,
      now: () => nowMs,
      onRestart: (n) => restarts.push(n),
      onPortNeeded: (n) => portNeeded.push(n),
      onListenerError: (err) => errors.push(err),
    });

    client.subscribeChat("lane-a", () => {
      throw new Error("boom");
    });
    client.subscribeReadError((err) => readErrors.push(err));
    client.start();
    client.setVisibleLanes(["lane-a"]);

    // A throwing subscriber must not break frame_ack scheduling.
    workers[0]!.emit({
      type: "patch",
      batch: {
        seq: 1,
        hasMore: false,
        rail: [],
        chats: [{ laneKey: "lane-a", rev: 1, upserts: [], removedIds: [], turnActive: false, turnFailed: false }],
      },
    });
    expect(errors).toHaveLength(1);
    frames.shift()!();
    expect(workers[0]!.posted.at(-1)?.msg).toEqual({ type: "frame_ack", seq: 1 });

    // Read errors from worker surface cleanly to subscribers.
    workers[0]!.emit({ type: "read-error", laneKey: "lane-a", cmd: "nexus.observe_tail", error: "offline" });
    expect(readErrors).toEqual([{ laneKey: "lane-a", cmd: "nexus.observe_tail", error: "offline" }]);

    nowMs = 1_000;
    vi.advanceTimersByTime(1_000);
    expect(workers).toHaveLength(1);
    workers[0]!.emit({ type: "heartbeat-ack", nonce: 1 });

    // Worker hangs: no more heartbeat-ack replies arrive.
    nowMs = 4_000;
    vi.advanceTimersByTime(1_000);
    expect(restarts).toEqual([1]);
    expect(portNeeded).toEqual([1]);
    expect(workers[0]!.terminated).toBe(true);
    expect(workers).toHaveLength(2);
    expect(workers[1]!.posted[0]?.msg).toEqual({ type: "reset", clientEpoch: 1 });
    expect(workers[1]!.posted[1]?.msg).toEqual({
      type: "set_visible",
      lanes: ["lane-a"],
      laneEpochs: { "lane-a": 1 },
    });

    // Attaching a fresh port delivers it straight into the restarted worker.
    const freshPort = { close: vi.fn() } as unknown as MessagePort;
    client.attachPort(freshPort);
    expect(workers[1]!.posted[2]).toEqual({ msg: { type: "attach-port" }, transfer: [freshPort] });

    client.dispose();
  });

  it("reports a throwing worker.terminate() once while still spawning a replacement worker and requesting a fresh port", () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const workers: FakeWorker[] = [];
    const errors: unknown[] = [];
    const portNeeded: number[] = [];
    const client = new LiveStreamClient({
      createWorker: () => {
        const w = new FakeWorker();
        if (workers.length === 0) {
          w.terminate = () => {
            w.terminated = true;
            throw new Error("terminate failed");
          };
        }
        workers.push(w);
        return w as unknown as Worker;
      },
      scheduleFrame: () => 1,
      cancelFrame: () => {},
      heartbeatIntervalMs: 1_000,
      heartbeatTimeoutMs: 2_500,
      now: () => nowMs,
      onPortNeeded: (n) => portNeeded.push(n),
      onListenerError: (err) => errors.push(err),
    });

    client.start();
    nowMs = 4_000;
    vi.advanceTimersByTime(1_000);

    expect(workers[0]!.terminated).toBe(true);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("terminate failed");
    expect(workers).toHaveLength(2);
    expect(portNeeded).toEqual([1]);

    client.dispose();
  });
});
