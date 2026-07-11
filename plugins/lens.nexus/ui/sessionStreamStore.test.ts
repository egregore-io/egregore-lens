import { describe, expect, it } from "vitest";
import {
  NexusSessionStreamStore,
  SESSION_STREAM_ROW_LIMIT,
} from "./sessionStreamStore";

const partialRow = {
  id: "m1",
  messageId: "m1",
  streamEventId: "10",
  sourceSeq: "10",
  role: "agent",
  from: "otto",
  when: 1,
  text: "Hello ",
};

describe("NexusSessionStreamStore", () => {
  it("folds a replay batch with one React notification", () => {
    const store = new NexusSessionStreamStore();
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    store.applyBatch([
      { session: "otto", op: "upsert", row: partialRow },
      {
        session: "otto",
        op: "append_text",
        rowId: "m1",
        delta: "world",
        sourceEventId: "event-11",
        sourceSeq: "11",
      },
      {
        session: "otto",
        op: "settle",
        rowId: "m1",
        sourceEventId: "event-12",
        sourceSeq: "12",
      },
    ]);

    expect(notifications).toBe(1);
    expect([...store.getSnapshot("otto").rows.values()]).toEqual([
      expect.objectContaining({ text: "Hello world" }),
    ]);
  });

  it("dedupes replayed deltas by source event identity", () => {
    const store = new NexusSessionStreamStore();
    store.apply({ session: "otto", op: "upsert", row: partialRow });
    const delta = {
      session: "otto",
      op: "append_text" as const,
      rowId: "m1",
      delta: "world",
      sourceEventId: "event-11",
      sourceSeq: "11",
    };

    store.apply(delta);
    store.apply(delta);

    expect([...store.getSnapshot("otto").rows.values()]).toEqual([
      expect.objectContaining({ messageId: "m1", text: "Hello world" }),
    ]);
  });

  it("redraws a partial row from a settled reconnect snapshot without duplication", () => {
    const store = new NexusSessionStreamStore();
    store.seed("otto", [partialRow], false);

    // Socket drops with only "Hello " visible. The reconnect bootstrap is
    // authoritative and replaces that row by the same stable message id.
    store.seed(
      "otto",
      [{ ...partialRow, sourceSeq: "12", text: "Hello world" }],
      false,
      store.getSnapshot("otto").revision,
    );

    const rows = [...store.getSnapshot("otto").rows.values()];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({ messageId: "m1", text: "Hello world" }),
    );
  });

  it("does not let a bootstrap snapshot rewind a row pushed while it was loading", () => {
    const store = new NexusSessionStreamStore();
    const startRevision = store.getSnapshot("otto").revision;
    store.apply({
      session: "otto",
      op: "upsert",
      row: { ...partialRow, text: "new live text" },
      sourceEventId: "live-11",
      sourceSeq: "10",
    });

    store.seed("otto", [{ ...partialRow, text: "stale" }], false, startRevision);

    expect([...store.getSnapshot("otto").rows.values()]).toEqual([
      expect.objectContaining({ text: "new live text" }),
    ]);
  });

  it("lets a provably newer settled bootstrap replace a partial live row", () => {
    const store = new NexusSessionStreamStore();
    const startRevision = store.getSnapshot("otto").revision;
    store.apply({
      session: "otto",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "10", text: "partial" },
      sourceEventId: "live-10",
      sourceSeq: "10",
    });

    store.seed(
      "otto",
      [{ ...partialRow, sourceSeq: "12", text: "settled answer" }],
      false,
      startRevision,
    );

    expect([...store.getSnapshot("otto").rows.values()]).toEqual([
      expect.objectContaining({ text: "settled answer", sourceSeq: "12" }),
    ]);
  });

  it("uses row sourceSeq when an upsert omits top-level sourceSeq", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "otto",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "12", text: "newer" },
    });
    store.apply({
      session: "otto",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "10", text: "stale" },
      sourceEventId: "stale-upsert",
    });

    expect([...store.getSnapshot("otto").rows.values()]).toEqual([
      expect.objectContaining({ text: "newer", sourceSeq: "12" }),
    ]);
  });

  it("uses an authoritative settled upsert to replace an incomplete row", () => {
    const store = new NexusSessionStreamStore();
    store.apply({ session: "otto", op: "upsert", row: partialRow });
    store.apply({
      session: "otto",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "12", text: "Hello world" },
      sourceEventId: "event-end",
      sourceSeq: "12",
    });

    expect([...store.getSnapshot("otto").rows.values()]).toEqual([
      expect.objectContaining({ messageId: "m1", text: "Hello world" }),
    ]);
  });

  it("bounds correlated input results for long-lived sessions", () => {
    const store = new NexusSessionStreamStore();
    for (let index = 0; index < 140; index += 1) {
      store.apply({
        session: "otto",
        op: "input_ack",
        clientMessageId: `client-${index}`,
      });
    }

    const results = store.getSnapshot("otto").inputResults;
    expect(results.size).toBe(128);
    expect(results.has("client-0")).toBe(false);
    expect(results.has("client-139")).toBe(true);
  });

  it("removes a regenerated semantic replay row by stable id", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "otto",
      op: "upsert",
      row: { ...partialRow, messageId: "replayed", id: "replayed" },
    });
    store.apply({ session: "otto", op: "remove", rowId: "replayed" });

    expect(store.getSnapshot("otto").rows.has("replayed")).toBe(false);
    expect(store.getSnapshot("otto").rowRevisions.has("replayed")).toBe(false);
  });

  it("bounds disposable rows and their revisions while preserving open rows", () => {
    const store = new NexusSessionStreamStore();
    for (let index = 0; index < SESSION_STREAM_ROW_LIMIT; index += 1) {
      store.apply({
        session: "otto",
        op: "upsert",
        row: {
          ...partialRow,
          id: `m${index}`,
          messageId: `m${index}`,
          when: index,
          text: `settled-${index}`,
        },
      });
    }
    store.apply({
      session: "otto",
      op: "upsert",
      row: {
        ...partialRow,
        id: "open-row",
        messageId: "open-row",
        when: SESSION_STREAM_ROW_LIMIT,
        text: "",
      },
    });
    for (let index = 0; index < 20; index += 1) {
      store.apply({
        session: "otto",
        op: "upsert",
        row: {
          ...partialRow,
          id: `new-${index}`,
          messageId: `new-${index}`,
          when: SESSION_STREAM_ROW_LIMIT + index + 1,
          text: `new-${index}`,
        },
      });
    }

    const snapshot = store.getSnapshot("otto");
    expect(snapshot.rows.size).toBe(SESSION_STREAM_ROW_LIMIT);
    expect(snapshot.rowRevisions.size).toBe(SESSION_STREAM_ROW_LIMIT);
    expect(snapshot.rows.has("open-row")).toBe(true);
    expect(snapshot.openRowIds.has("open-row")).toBe(true);
    expect(snapshot.rows.has("m0")).toBe(false);
    expect(snapshot.rows.has("new-19")).toBe(true);
  });
});
