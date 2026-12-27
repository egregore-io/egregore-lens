import { beforeEach, expect, it, vi } from "vitest";
import { replicate, readReplica } from "./phoneReplica";
import { digestText } from "./phoneCache";

const saved = new Map<string, unknown>();
vi.mock("./phoneCache", async importOriginal => ({
  ...await importOriginal<typeof import("./phoneCache")>(),
  phoneCacheActive: () => true,
  phoneRead: async (key: string) => structuredClone(saved.get(key)),
  phoneWrite: async (key: string, value: unknown) => { saved.set(key, structuredClone(value)); },
}));
const snapshot = { rows: ["a", "b", "c"], count: 3 };
const revision = (v: unknown) => digestText(JSON.stringify(v));
const ok = (value: unknown) => ({ __lensInvokeResult: true as const, value });
beforeEach(() => saved.clear());

it("hydrates a model registry from a validated phone projection, not an unverified value", async () => {
  const value = { models: [{ name: "kokoro" }] };
  const command = "nexus.model_registry";
  await replicate(command, {}, async () => ({ ...ok(value), replica: { v: 1, revision: await revision(value) } }));
  expect(await readReplica(command)).toEqual(value);
  saved.set("base:" + JSON.stringify([command, {}]), { revision: "wrong", value });
  expect(await readReplica(command)).toBeUndefined();
});

it("reconstructs unchanged reads, sliding windows and appended rows", async () => {
  const base = await revision(snapshot);
  const after = { rows: ["b", "c", "d", "e"], count: 4 };
  await replicate("nexus.members", {}, async r => {
    expect(r).toEqual({ v: 1, base: null });
    return { ...ok(snapshot), replica: { v: 1, revision: base } };
  });
  expect(await replicate("nexus.members", {}, async r => {
    expect(r).toEqual({ v: 1, base });
    return { ...ok(null), replica: { v: 1, base, revision: base, ops: [] } };
  })).toEqual(ok(snapshot));
  expect(await replicate("nexus.members", {}, async () => ({
    ...ok(null), replica: { v: 1, base, revision: await revision(after),
      ops: [[["rows"], 0, 1, []], [["rows"], 2, 0, ["d", "e"]], [["count"], 4]] },
  }))).toEqual(ok(after));
  await replicate("nexus.members", { node: "other" }, async r => {
    expect(r?.base).toBeNull();
    return ok([]);
  });
});

it("repairs bad deltas once; does not negotiate or replay sends", async () => {
  const base = await revision(snapshot);
  await replicate("nexus.members", {}, async () => ({ ...ok(snapshot), replica: { v: 1, revision: base } }));
  const repair = vi.fn().mockResolvedValueOnce({ ...ok(null),
    replica: { v: 1, base, revision: base, ops: [[["count"], 7]] } }).mockResolvedValueOnce(ok(snapshot));
  expect(await replicate("nexus.members", {}, repair)).toEqual(ok(snapshot));
  expect(repair).toHaveBeenCalledTimes(2);
  expect(repair.mock.calls[1][0]?.base).toBeNull();
  const send = vi.fn().mockRejectedValue(new Error("disconnected"));
  await expect(replicate("nexus.prompt", {}, send)).rejects.toThrow("disconnected");
  expect(send.mock.calls).toEqual([[]]);
});

it("holds one live tail for each chat, whatever a mount asks with it", async () => {
  const tail = { events: ["a", "b"], live: true };
  const base = await revision(tail);
  await replicate("nexus.observe_tail", { name: "River", sessionId: "s", observerEpoch: 1 }, async () => ({ ...ok(tail), replica: { v: 1, revision: base } }));
  expect(await replicate("nexus.observe_tail", { sessionId: "s", name: "River", observerEpoch: 2, withSubmissions: true }, async r => {
    expect(r).toEqual({ v: 1, base });
    return { ...ok(null), replica: { v: 1, base, revision: base, ops: [] } };
  })).toEqual(ok(tail));
  await replicate("nexus.observe_tail", { name: "River", sessionId: "other" }, async r => {
    expect(r?.base).toBeNull();
    return ok(tail);
  });
});
