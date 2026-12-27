import { describe, expect, it, vi } from "vitest";
import { childAddress } from "../entryAddress";
import { entriesList, watchEntries } from "./entries";
import { parseStoredMetadata, validateMetadata } from "./metadata";
import type { LensReadResult, LensRow, LensStoreTransport } from "./transport";

const subject = "comments:ticket-1";
const thread = { id: "thread-7", ref: "TH-7" };
const identity = { project_id: "team", kind: "agent", source: "local", target_id: "writer" };
const mention = { label: "Writer", recipient: identity };
const metadata = { v: 1, mentions: [mention] };
function entry(number: number) {
  return {
    id: "e" + number, thread_id: thread.id, address: childAddress(thread.ref, number), number, kind: "note", author_type: "user", author_id: "u", author_label: "User",
    source: "local_user", relay_provider_id: null, relay_message_id: null, body: "Text " + number, created_at: 10.125,
    metadata_json: null, reply_to_entry_id: null, reply_capability_id: null,
  };
}
function snapshot(id: string) {
  return {
    id, entry_id: "e1", ...identity, origin: "thread", thread_recipient_id: "r" + id, label: null, link_id: null,
    mention_ordinal: null, target_id: id, agent_id: "a", session_id: "s", admitted_at: 11.125,
  };
}
function receipt(id: string, number: number, state: string) {
  const accepted = state === "accepted_by_bus";
  return {
    id: id + number, entry_recipient_id: id, number, state, provider_id: accepted ? "bus" : null,
    message_id: accepted ? "m" : null, detail: "Detail", recorded_at: 12.125,
  };
}

function fixture(rows: Record<string, LensRow[]>, overrides: Record<string, Partial<LensReadResult>> = {}) {
  const read = vi.fn<LensStoreTransport["read"]>(async request => {
    expect(request.subject).toBe(subject);
    return {
      rows: rows[request.table] ?? [], truncated: false, revision: 3, seq: 6, bootEpoch: "boot", elapsedMs: 1,
      ...overrides[request.table],
    };
  });
  const store: LensStoreTransport = { read, batch: vi.fn(), changes: vi.fn(), receipt: vi.fn() };
  return { read, store };
}

describe("comments.entries_list", () => {
  it("requests the newest entries below the cursor, returning the page in chronological order", async () => {
    const { store, read } = fixture({ comment_entries: [{ ...entry(4), address: "TH-7:003:001" }, entry(3)] }, { comment_entries: { truncated: true } });
    const page = await entriesList(store, subject, thread, { before: 5, limit: 2 });
    expect(read.mock.calls[0][0]).toMatchObject({
      subject, table: "comment_entries", filter: [
        { col: "thread_id", op: "eq", value: thread.id }, { col: "number", op: "lt", value: 5 },
      ], orderBy: [{ col: "number", dir: "desc" }], limit: 2,
    });
    expect(page.thread_id).toBe(thread.id);
    expect(page.before).toBe(3);
    expect(page.entries.map(row => row.ref)).toEqual(["TH-7#3", "TH-7#4"]);
    expect(page.entries[1].address).toBe("TH-7:003:001");
    expect(page.entries[0]).toEqual({
      id: "e3", thread_id: thread.id, number: 3, ref: "TH-7#3", address: "TH-7:003", kind: "note", source: "local_user",
      author: { type: "user", id: "u", label: "User" }, relay: null, body: "Text 3", created_at: 10125,
      metadata: { v: 1, mentions: [] }, reply_to_entry_id: null, reply_capability_id: null, recipients: [],
    });
    expect(read.mock.calls[1][0].filter).toEqual([{ col: "entry_id", op: "in", value: ["e3", "e4"] }]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(store.batch).not.toHaveBeenCalled();
  });

  it.each([null, undefined, "", "TH-7", "TH-7:000", "TH-8:001", "T-1/TH-7:001"])(
    "rejects a missing, malformed or foreign stored address %s", async address => {
      const { store, read } = fixture({ comment_entries: [{ ...entry(1), address }] });
      await expect(entriesList(store, subject, thread)).rejects.toMatchObject({ kind: "invalid_response" });
      expect(read).toHaveBeenCalledOnce();
    });

  it("keeps admission order, hides superseded rows unless ever accepted and shows only the latest evidence", async () => {
    const { store, read } = fixture({
      comment_entries: [{ ...entry(1), metadata_json: JSON.stringify(metadata) }],
      comment_entry_recipients: [
        { ...snapshot("writer"), origin: "mention", mention_ordinal: 1, thread_recipient_id: null, link_id: "link", label: "Writer" },
        snapshot("hidden"), snapshot("late"), snapshot("pending"),
      ],
      comment_superseded_snapshots: [{ entry_recipient_id: "hidden" }, { entry_recipient_id: "late" }],
      comment_entry_receipts: [
        receipt("writer", 1, "failed"), receipt("writer", 2, "accepted_by_bus"), receipt("hidden", 1, "unknown"),
        receipt("late", 1, "failed"), receipt("late", 2, "accepted_by_bus"), receipt("late", 3, "unknown"),
      ],
    });
    const page = await entriesList(store, subject, thread);
    expect(page.before).toBeNull();
    expect(read.mock.calls[1][0].orderBy?.map(order => order.col)).toEqual(["admitted_at", "insertion_order"]);
    const item = page.entries[0];
    expect(item.metadata).toEqual(metadata);
    expect(item.recipients.map(row => row.id)).toEqual(["writer", "late", "pending"]);
    expect(item.recipients[0]).toEqual({
      id: "writer", origin: "mention", thread_recipient_id: null, mention_ordinal: 1, link_id: "link", label: "Writer",
      recipient: identity, agent_id: "a", session_id: "s", admitted_at: 11125,
      delivery: { id: "writer2", entry_recipient_id: "writer", state: "accepted_by_bus", provider_id: "bus",
        message_id: "m", detail: "Detail", recorded_at: 12125 },
    });
    expect(item.recipients[1].delivery?.state).toBe("unknown");
    expect(item.recipients[2].delivery).toBeNull();
  });

  it("distinguishes direct script replies, provider messages and local reply capabilities", async () => {
    const reply = { kind: "reply", author_type: "agent", source: "relay", relay_provider_id: "lens.thread-script" };
    const { store } = fixture({ comment_entries: [
      { ...entry(3), ...reply, relay_message_id: "e3" },
      { ...entry(2), ...reply, relay_message_id: "different" },
      { ...entry(1), kind: "reply", source: "local_reply_door", author_type: "agent", reply_to_entry_id: "original", reply_capability_id: "cap" },
    ] });
    const { entries } = await entriesList(store, subject, thread);
    expect(entries[0]).toMatchObject({ source: "local_reply_door", reply_to_entry_id: "original", reply_capability_id: "cap" });
    expect(entries[1]).toMatchObject({ source: "relay", relay: { provider_id: "lens.thread-script", message_id: "different" } });
    expect(entries[2]).toMatchObject({ source: "local_script", relay: null });
  });

  it("rejects bad page arguments before reading and stops immediately on an empty page", async () => {
    const { store, read } = fixture({});
    for (const options of [{ before: 0 }, { limit: 201 }, { limit: 0 }, { limit: 1.5 }]) {
      await expect(entriesList(store, subject, thread, options)).rejects.toThrow();
    }
    expect(read).not.toHaveBeenCalled();
    expect(await entriesList(store, subject, thread)).toEqual({ thread_id: thread.id, before: null, entries: [] });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0].limit).toBe(50);
  });

  it.each([
    ["comment_entry_recipients", { bootEpoch: "other" }], ["comment_entry_receipts", { revision: 4 }],
    ["comment_superseded_snapshots", { bootEpoch: "new" }], ["comment_entry_receipts", { truncated: true }],
  ] as const)("refuses partial or mixed snapshots at %s", async (table, override) => {
    const { store } = fixture({ comment_entries: [entry(1)], comment_entry_recipients: [snapshot("a")] }, { [table]: override });
    await expect(entriesList(store, subject, thread)).rejects.toThrow();
  });

  it("continues bounded delivery pages and splits recipient filters at the storage limit", async () => {
    const { store, read } = fixture({});
    const response = (rows: LensRow[], truncated = false): LensReadResult =>
      ({ rows, truncated, bootEpoch: "boot", seq: 7, revision: 4, elapsedMs: 1 });
    read.mockImplementation(async request => {
      if (request.table === "comment_entries") return response([entry(1)]);
      if (request.table === "comment_entry_recipients") return response(Array.from({ length: 257 }, (_, n) => snapshot("r" + n)));
      const ids = request.filter?.[0].value as string[];
      expect(ids.length).toBeLessThanOrEqual(256);
      if (request.table === "comment_superseded_snapshots" || request.table === "comment_entry_attachments") return response([]);
      if (ids.includes("r0")) {
        if (request.offset === 0) return response(Array.from({ length: 2000 }, (_, n) => receipt("r0", n + 1, "failed")), true);
        expect(request.offset).toBe(2000);
        return response([receipt("r0", 2001, "accepted_by_bus")]);
      }
      return response([receipt("r256", 1, "not_sent")]);
    });
    const { entries } = await entriesList(store, subject, thread);
    expect(entries[0].recipients[0].delivery?.state).toBe("accepted_by_bus");
    expect(entries[0].recipients[256].delivery?.state).toBe("not_sent");
  });

  it("refuses a row outside the requested thread or incomplete bus evidence", async () => {
    for (const bad of [{ ...entry(1), thread_id: "other" }, { ...entry(1), body: undefined }]) {
      await expect(entriesList(fixture({ comment_entries: [bad] }).store, subject, thread)).rejects.toThrow();
    }
    const { store } = fixture({
      comment_entries: [entry(1)], comment_entry_recipients: [snapshot("a")],
      comment_entry_receipts: [{ ...receipt("a", 1, "accepted_by_bus"), message_id: null }],
    });
    await expect(entriesList(store, subject, thread)).rejects.toThrow();
  });
});

describe("Comment metadata", () => {
  it("normalizes legacy rows, trims labels, preserves locators and refuses duplicate or malformed mentions", () => {
    for (const raw of [null, "null", '{"v":1}']) expect(parseStoredMetadata(raw)).toEqual({ v: 1, mentions: [] });
    expect(validateMetadata({ v: 1, mentions: [{ ...mention, label: "  Writer  " }] })).toEqual(metadata);
    for (const extra of [mention, { ...mention, label: "Other" }, { ...mention, recipient: { ...identity, target_id: "other" } },
      { ...mention, extra: true }, { ...mention, label: "bad\nlabel" }, { ...mention, recipient: { ...identity, kind: "Invalid" } }]) {
      expect(() => validateMetadata({ v: 1, mentions: [mention, extra] })).toThrow();
    }
    for (const raw of [{ v: 2 }, { v: true }, { v: 1, extra: true }, { v: 1, mentions: Array(33).fill(mention) }]) {
      expect(() => validateMetadata(raw)).toThrow();
    }
    expect(() => validateMetadata({ v: 1, mentions: Array.from({ length: 32 }, (_, n) => ({
      recipient: { ...identity, source: "x".repeat(512), target_id: String(n) }, label: String(n),
    })) })).toThrow(/16384/);
  });
});

describe("live discussion entries", () => {
  it("resumes from the committed snapshot, skips unrelated traffic and reloads once per burst", async () => {
    const { store, read } = fixture({});
    const stop = new AbortController();
    const stream = watchEntries(store, subject, thread, stop.signal);
    expect((await stream.next()).value).toMatchObject({ revision: 3, page: { entries: [], before: null } });
    const changes = vi.mocked(store.changes);
    const idle = { gap: false, reason: null, events: [], currentRevision: 3, bootEpoch: "boot", nextSeq: 9, latestSeq: 9 };
    changes.mockResolvedValueOnce(idle).mockResolvedValueOnce({
      ...idle, nextSeq: 11, latestSeq: 11, currentRevision: 5,
      events: [10, 11].map(seq => ({ subject, seq, revision: seq - 6, committedAtMs: 100, mutationId: String(seq), operation: "comments.entry_append" })),
    });
    read.mockResolvedValue({ rows: [], truncated: false, revision: 5, seq: 11, bootEpoch: "boot", elapsedMs: 0 });
    expect((await stream.next()).value).toMatchObject({ revision: 5 });
    expect(changes.mock.calls.map(([r]) => r.afterSeq)).toEqual([6, 9]);
    expect(changes.mock.calls[0][0]).toMatchObject({ subject, expectedBootEpoch: "boot", waitMs: 5000 });
    expect(read).toHaveBeenCalledTimes(2);
    stop.abort();
    expect((await stream.next()).done).toBe(true);
  });

  it("reloads even at the same revision after a gap and drops late polls on unmount", async () => {
    const { store, read } = fixture({});
    const stop = new AbortController();
    const stream = watchEntries(store, subject, thread, stop.signal);
    await stream.next();
    const gap = { gap: true, reason: "boot_epoch_mismatch", events: [], currentRevision: 3, bootEpoch: "new", nextSeq: 18, latestSeq: 18 };
    vi.mocked(store.changes).mockResolvedValueOnce(gap).mockImplementationOnce(async request => {
      expect(request).toMatchObject({ afterSeq: 20, expectedBootEpoch: "new" });
      stop.abort();
      return gap;
    });
    read.mockResolvedValue({ rows: [], truncated: false, revision: 3, seq: 20, bootEpoch: "new", elapsedMs: 0 });
    expect((await stream.next()).done).toBe(false);
    expect((await stream.next()).done).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

it("hydrates only the addressed entry and refuses incomplete, foreign or mixed attachment rows", async () => {
  const image = { attachment_id: "photo", name: "view.png", type: "image/png", size: 123 };
  const row = { entry_id: "e1", number: 1, ...image };
  const rows = { comment_entries: [entry(2), entry(1)], comment_entry_attachments: [row] };
  const { entries } = await entriesList(fixture(rows).store, subject, thread);
  expect(entries[0].attachments).toMatchObject([image]);
  expect(entries[1].attachments).toBeUndefined();
  for (const patch of [{ number: 2 }, { entry_id: "e3" }, { attachment_id: "" }]) {
    const { store } = fixture({ ...rows, comment_entry_attachments: [{ ...row, ...patch }] });
    await expect(entriesList(store, subject, thread)).rejects.toMatchObject({ kind: "invalid_response" });
  }
  const stale = fixture(rows, { comment_entry_attachments: { revision: 4 } });
  await expect(entriesList(stale.store, subject, thread)).rejects.toMatchObject({ kind: "conflict" });
});
