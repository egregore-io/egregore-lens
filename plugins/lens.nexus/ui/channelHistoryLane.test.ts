// T-200: a channel's history is kept and brought up to date, never reloaded
// whole while it is open. These tests drive the lane through a fake backend.
import { describe, expect, it, vi } from "vitest";
import {
  ChannelHistoryLane,
  ChannelLanes,
  type ChannelEntry,
  type ChannelLaneIo,
} from "./channelHistoryLane";

const A = "http://127.0.0.1:7777";
const B = "http://127.0.0.1:8888";

function msg(id: string, when: number, body = id): ChannelEntry {
  return { messageId: id, from: "triage", when, summary: null, body };
}

type SyncCall = { name: string; gateway: string; anchor: { messageId: string; when: number } | null; verify: boolean };

function fakeIo(options: {
  kept?: ChannelEntry[];
  answers?: Array<(call: SyncCall) => { mode: "append" | "replace"; entries: ChannelEntry[]; gatewayUrl?: string }>;
  hold?: boolean;
} = {}) {
  const syncCalls: SyncCall[] = [];
  const held: Array<() => void> = [];
  let revision = 0;
  const io: ChannelLaneIo = {
    cached: vi.fn(async () => options.kept ?? []),
    sync: vi.fn(async (name, gateway, anchor, verify) => {
      const call = { name, gateway, anchor, verify };
      syncCalls.push(call);
      const answers = options.answers ?? [];
      const answer = answers[Math.min(syncCalls.length - 1, answers.length - 1)];
      const result = answer ? answer(call) : { mode: "append" as const, entries: [] };
      if (options.hold) await new Promise<void>((resolve) => held.push(resolve));
      return { gatewayUrl: gateway, ...result };
    }),
    before: vi.fn(async (_name, gateway) => ({ gatewayUrl: gateway, entries: [msg("m_0", 500)], hasBefore: false })),
    revision: () => revision,
    entryKey: (entry) => `message:${entry.messageId}`,
  };
  return {
    io,
    syncCalls,
    held,
    bump: () => {
      revision += 1;
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ChannelHistoryLane", () => {
  it("shows Lens's kept copy before the Gateway answers (a restart keeps the copy)", async () => {
    const fake = fakeIo({ kept: [msg("m_1", 1000), msg("m_2", 2000)], hold: true });
    const lane = new ChannelHistoryLane(A, "Nexus", fake.io);
    const opening = lane.open();
    await flush();
    expect(lane.getSnapshot().state).toBe("kept");
    expect(lane.getSnapshot().entries.map((e) => e.messageId)).toEqual(["m_1", "m_2"]);
    // The sync asks only for what is newer than the newest kept message.
    expect(fake.syncCalls[0]).toMatchObject({ anchor: { messageId: "m_2", when: 2000 }, verify: false });
    // Then the kept copy is verified once (a newest-window read).
    fake.held.shift()!();
    await flush();
    expect(fake.syncCalls[1]).toMatchObject({ verify: true });
    fake.held.shift()!();
    await opening;
  });

  it("appends newer messages and keeps every existing entry object", async () => {
    const fake = fakeIo({
      answers: [
        () => ({ mode: "replace", entries: [msg("m_1", 1000), msg("m_2", 2000)] }),
        () => ({ mode: "append", entries: [msg("m_3", 3000)] }),
      ],
    });
    const lane = new ChannelHistoryLane(A, "Nexus", fake.io);
    await lane.open();
    const before = lane.getSnapshot().entries;
    fake.bump();
    await lane.sync();
    const after = lane.getSnapshot().entries;
    expect(after.map((e) => e.messageId)).toEqual(["m_1", "m_2", "m_3"]);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(fake.syncCalls[1]).toMatchObject({ anchor: { messageId: "m_2", when: 2000 }, verify: false });
  });

  it("never reads the whole window again while open: every later read is incremental", async () => {
    const fake = fakeIo({
      kept: [msg("m_1", 1000)],
      answers: [() => ({ mode: "append", entries: [] })],
    });
    const lane = new ChannelHistoryLane(A, "Nexus", fake.io);
    await lane.open();
    await flush();
    for (let i = 0; i < 10; i += 1) {
      fake.bump();
      await lane.sync();
    }
    const whole = fake.syncCalls.filter((call) => call.anchor === null || call.verify);
    // One verify of the kept copy per run, nothing else whole.
    expect(whole).toHaveLength(1);
    expect(whole[0]!.verify).toBe(true);
    expect(fake.syncCalls.filter((call) => call.anchor !== null && !call.verify)).toHaveLength(11);
  });

  it("keeps one request in flight and joins duplicate asks from the same tick", async () => {
    const fake = fakeIo({
      answers: [() => ({ mode: "replace", entries: [msg("m_1", 1000)] })],
      hold: true,
    });
    const lane = new ChannelHistoryLane(A, "Nexus", fake.io);
    const first = lane.sync();
    const second = lane.sync();
    const third = lane.sync();
    await flush();
    expect(fake.syncCalls).toHaveLength(1);
    // A push during the flight asks once more after it, not once per push.
    fake.bump();
    void lane.sync();
    fake.bump();
    void lane.sync();
    await flush();
    expect(fake.syncCalls).toHaveLength(1);
    fake.held.shift()!();
    await flush();
    expect(fake.syncCalls).toHaveLength(2);
    fake.held.shift()!();
    await Promise.all([first, second, third]);
    expect(fake.syncCalls).toHaveLength(2);
  });

  it("reconciles a message edited or removed upstream, reusing unchanged entries", async () => {
    const fake = fakeIo({
      answers: [
        () => ({ mode: "replace", entries: [msg("m_1", 1000, "one"), msg("m_2", 2000), msg("m_3", 3000)] }),
        () => ({ mode: "replace", entries: [msg("m_1", 1000, "one (edited)"), msg("m_3", 3000)] }),
      ],
    });
    const lane = new ChannelHistoryLane(A, "Nexus", fake.io);
    await lane.open();
    const before = lane.getSnapshot().entries;
    fake.bump();
    await lane.sync();
    const after = lane.getSnapshot().entries;
    expect(after.map((e) => [e.messageId, e.body])).toEqual([
      ["m_1", "one (edited)"],
      ["m_3", "m_3"],
    ]);
    expect(after[1]).toBe(before[2]);
  });

  it("drops an answer from another Gateway", async () => {
    const fake = fakeIo({
      answers: [() => ({ mode: "replace", entries: [msg("m_b", 1000)], gatewayUrl: B })],
    });
    const lane = new ChannelHistoryLane(A, "Nexus", fake.io);
    await expect(lane.open()).rejects.toThrow(/Gateway/);
    expect(lane.getSnapshot().entries).toEqual([]);
  });

  it("loads one older page before the oldest message, on scroll", async () => {
    const fake = fakeIo({
      answers: [() => ({ mode: "replace", entries: [msg("m_1", 1000)] })],
    });
    const lane = new ChannelHistoryLane(A, "Nexus", fake.io, { windowSize: 1 });
    await lane.open();
    expect(lane.getSnapshot().hasBefore).toBe(true);
    await lane.loadBefore();
    expect(fake.io.before).toHaveBeenCalledWith("Nexus", A, { messageId: "m_1", when: 1000 });
    expect(lane.getSnapshot().entries.map((e) => e.messageId)).toEqual(["m_0", "m_1"]);
    expect(lane.getSnapshot().hasBefore).toBe(false);
  });
});

describe("ChannelLanes", () => {
  it("limits restore reads across overlapping reconnects and skips evicted lanes", async () => {
    const fake = fakeIo({ hold: true });
    const lanes = new ChannelLanes(fake.io);
    for (const name of ["old", "next", "recent", "active"]) lanes.lane(A, name);
    lanes.syncAll();
    lanes.syncAll();
    expect(fake.syncCalls.map(c => c.name)).toEqual(["active", "recent"]);
    fake.held.shift()!();
    await flush();
    expect(fake.syncCalls.map(c => c.name)).toEqual(["active", "recent", "next"]);
    lanes.clear();
    for (const release of fake.held) release();
    await flush();
    expect(fake.syncCalls).toHaveLength(3);
  });

  it("keeps each Gateway's channel apart and switches without a read", async () => {
    const fake = fakeIo({
      answers: [(call) => ({ mode: "replace", entries: [msg(call.gateway === A ? "m_a" : "m_b", 1000)] })],
    });
    const lanes = new ChannelLanes(fake.io);
    await lanes.lane(A, "Nexus").open();
    await lanes.lane(B, "Nexus").open();
    expect(lanes.peek(A, "Nexus")?.entries.map((e) => e.messageId)).toEqual(["m_a"]);
    expect(lanes.peek(B, "Nexus")?.entries.map((e) => e.messageId)).toEqual(["m_b"]);
    const calls = fake.syncCalls.length;
    // Switching back to a channel already held shows it with no request.
    expect(lanes.peek(A, "Nexus")?.state).toBe("live");
    expect(fake.syncCalls.length).toBe(calls);
    lanes.clear();
    expect(lanes.peek(A, "Nexus")).toBeNull();
  });
});
