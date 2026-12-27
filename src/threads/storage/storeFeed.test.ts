// @vitest-environment node
// What is asked once, what is asked again, over the stand-in store.
import { afterEach, expect, it, vi } from "vitest";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import { fileIdentities, watchFirst } from "@/files/identity";
import { storeFeed } from "./storeFeed";
import type { LensReadRequest } from "./transport";

let live = true;
afterEach(() => { live = false; });
const question = (subject = "files"): LensReadRequest => ({ subject, table: "comment_threads", limit: 1 });
const write = (subject: string, value: number, expectedRevision: number) => ({ subject, mutationId: crypto.randomUUID(), expectedRevision, operation: "test",
  visibility: "shared" as const, operations: [{ op: "insert" as const, table: "ref_counters", row: { name: "n" + value, value } }] });

async function world({ connected = true } = {}) {
  live = true;
  const nexus = guardedStore();
  const other = nexus.client("other");
  const { store, follow } = storeFeed(nexus.client("own"), () => live);
  if (connected) {
    follow().catch(() => {});
    await vi.waitFor(() => expect(nexus.calls.filter(({ method }) => method === "changes")).toHaveLength(2));
  }
  const asked = () => nexus.calls.filter(({ caller, method }) => caller === "own" && method === "read").length;
  return { nexus, other, store, asked };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 20));

it("asks the same question of one moment once, also without the feed, and then keeps nothing", async () => {
  const { store, asked } = await world({ connected: false });
  await Promise.all([store.read(question()), store.read(question()), store.read(question("other"))]);
  expect(asked()).toBe(2);
  await store.read(question());
  expect(asked()).toBe(3);
});

it("keeps an answer while the feed is connected and nothing changed", async () => {
  const { store, asked } = await world();
  await store.read(question());
  await store.read(question());
  expect(asked()).toBe(1);
});

it("asks anew after an own write and after a change by somebody else", async () => {
  const { store, other, asked } = await world();
  await store.read(question());
  await store.batch(write("a", 1, 0));
  await store.read(question());
  expect(asked()).toBe(2);
  await settled();
  await store.read(question());
  await other.batch(write("b", 2, 0));
  await settled();
  const before = asked();
  await store.read(question());
  expect(asked()).toBe(before + 1);
});

it("never hands on an answer that was asked for before a write", async () => {
  const { nexus, store, asked } = await world();
  let answer = () => {};
  nexus.next("read", { after: () => new Promise<void>(resolve => { answer = resolve; }) });
  const early = store.read(question("a"));
  await vi.waitFor(() => expect(asked()).toBe(1));
  await store.batch(write("a", 1, 0));
  const late = store.read(question("a"));
  answer();
  expect((await early).revision).toBe(0);
  expect((await late).revision).toBe(1);
  expect((await store.read(question("a"))).revision).toBe(1);
});

it.each([["another start of Nexus", "restart"], ["a gap in the changes", "forget"]] as const)("asks anew after %s", async (_what, happens) => {
  const { nexus, other, store, asked } = await world();
  await store.read(question());
  if (happens === "forget") { nexus.next("changes", { before: async () => { await other.batch(write("a", 1, 0)); await other.batch(write("a", 2, 1)); await other.batch(write("a", 3, 2)); nexus.forget(); } }); await other.batch(write("b", 4, 0)); }
  else nexus.restart();
  await settled();
  const before = asked();
  await store.read(question());
  expect(asked()).toBe(before + 1);
});

it("keeps nothing once the feed is lost", async () => {
  const { nexus, store, other, asked } = await world();
  await store.read(question());
  nexus.next("changes", { before: () => { throw new Error("gone"); } });
  await other.batch(write("a", 1, 0));
  await settled();
  await store.read(question());
  await store.read(question());
  expect(asked()).toBe(3);
});

it("tells a change only to those who wait for its subject, over one request at Nexus", async () => {
  const { nexus, store, other } = await world();
  const { seq, bootEpoch } = await store.read(question("a"));
  await store.read(question("b"));
  const told = vi.fn();
  void store.changes({ subject: "a", afterSeq: seq, expectedBootEpoch: bootEpoch, waitMs: 5000 }).then(page => told("a", page.events.length));
  void store.changes({ subject: "b", afterSeq: seq, expectedBootEpoch: bootEpoch, waitMs: 5000 }).then(page => told("b", page.events.length));
  await other.batch(write("a", 1, 0));
  await settled();
  expect(told.mock.calls).toEqual([["a", 1]]);
  expect(nexus.calls.filter(({ method, params }) => method === "changes" && params.subject)).toEqual([]);
});

/** The feed's answer waits until it is let go. Everything else is answered at once. */
async function slowFeed() {
  live = true;
  const nexus = guardedStore();
  const own = nexus.client("own");
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { store, follow } = storeFeed({ ...own, async changes(request, signal) {
    const page = await own.changes(request, signal);
    if (request.waitMs) await held;
    return page;
  } }, () => live);
  follow().catch(() => {});
  await vi.waitFor(() => expect(nexus.calls.filter(({ method }) => method === "changes")).toHaveLength(2));
  return { nexus, store, release, other: nexus.client("other") };
}

it("shows a file's first comment by somebody else once, also when the feed tells of it late", async () => {
  const { store, other, release } = await slowFeed();
  const file = { projectId: null, path: "/work/notes.md" };
  const told = vi.fn();
  expect(await fileIdentities(store).lookup(file)).toBeNull();
  const id = "file_" + "a".repeat(32);
  await other.batch({ subject: "file:" + id, mutationId: crypto.randomUUID(), expectedRevision: 0, operation: "comments.thread_open", visibility: "shared",
    operations: [{ op: "insert", table: "file_identities", row: { file_id: id, project_id: null, path: file.path, location: file.path, revision: 1 } }] });
  const stop = watchFirst(store, file, told);
  await settled();
  release();
  await settled();
  expect(told).toHaveBeenCalledTimes(1);
  stop();
});

it("keeps no answer that is older than any other answer", async () => {
  const { store, other, release } = await slowFeed();
  expect((await store.read(question("a"))).seq).toBe(0);
  await other.batch(write("b", 1, 0));
  expect((await store.read(question("b"))).seq).toBe(1);
  expect((await store.read(question("a"))).seq).toBe(1);
  release();
});
