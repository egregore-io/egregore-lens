import { describe, expect, it } from "vitest";
import { NexusSessionStreamStore, SESSION_STREAM_ROW_LIMIT } from "./sessionStreamStore";
import gap from "../tests/fixtures/recording_gap.json";

const row = { id: "new", role: "agent", when: 1, text: "actual reply" };
const page = {
  hasBefore: true, beforeCursor: { rowId: "new" },
  headRootId: "root-A", headRevision: 2,
};

describe("committed recording gap visibility", () => {
  it("does not treat an uncommitted live annotation as durable gap evidence", () => {
    const store = new NexusSessionStreamStore();
    store.seed("A", [{ ...row, recordingGap: gap }], false);
    expect(store.hasRecordingGap("A")).toBe(false);
  });

  it("retains a saved gap across matching live overlays and isolates lanes", () => {
    const store = new NexusSessionStreamStore();
    const saved = { ...row, recordingGap: gap };
    store.seed("A", [saved], false, 0, page);
    expect(store.hasRecordingGap("A")).toBe(true);
    store.seed("A", [{ ...row, text: "newer live overlay", sourceSeq: 10 }], true);
    expect(store.hasRecordingGap("A")).toBe(true);
    expect(store.hasRecordingGap("B")).toBe(false);
    store.seed("A", [], false, store.getSnapshot("A").revision,
      { ...page, canonicalRowIds: [], canonicalContent: [], headRootId: "root-B" }, true);
    expect(store.hasRecordingGap("A")).toBe(false);
  });

  it.each([
    null, {}, { ...gap, schema: "future" }, { ...gap, reason: "unknown" },
    { ...gap, previous_boot: "boot-B" }, { ...gap, first_observed_cursor: "" },
  ])("does not advertise a malformed historical-gap fact: %j", (recordingGap) => {
    const store = new NexusSessionStreamStore();
    store.seed("A", [{ ...row, recordingGap }], false, 0, page);
    expect(store.hasRecordingGap("A")).toBe(false);
  });

  it.each(["prependPage", "appendPage"] as const)("reads committed gap evidence from %s", (method) => {
    const store = new NexusSessionStreamStore();
    store.seed("A", [], false, 0, page);
    expect(store[method]("A", [{ ...row, recordingGap: gap }], page)).toBe(true);
    expect(store.hasRecordingGap("A")).toBe(true);
    store.seed("A", [], false, store.getSnapshot("A").revision,
      { ...page, canonicalRowIds: [], canonicalContent: [] }, true);
    expect(store.hasRecordingGap("A")).toBe(false);
  });

  it("prunes historical-gap evidence when its saved row leaves the bounded window", () => {
    const store = new NexusSessionStreamStore();
    store.seed("A", [{ ...row, recordingGap: gap }], false, 0, page);
    store.appendPage("A", Array.from({ length: SESSION_STREAM_ROW_LIMIT }, (_, i) =>
      ({ ...row, id: `later-${i}` })), { ...page, headRevision: 3 });
    expect(store.getSnapshot("A").rows.has("new")).toBe(false);
    expect(store.hasRecordingGap("A")).toBe(false);
  });

  it("identifies the committed fact independently of row, root, revision and live overlays", () => {
    const store = new NexusSessionStreamStore();
    store.seed("A", [{ ...row, recordingGap: gap }], false, 0, page);
    const keys = store.recordingGapIdentities("A");
    expect(keys).toHaveLength(1);
    store.seed("A", [{ ...row, text: "live", recordingGap: { ...gap, new_boot: "boot-C" } }], true);
    expect(store.recordingGapIdentities("A")).toEqual(keys);
    store.seed("A", [{ ...row, id: "different-projection", recordingGap: gap }], false,
      store.getSnapshot("A").revision, { ...page, headRootId: "new-root", headRevision: 100 }, true);
    expect(store.recordingGapIdentities("A")).toEqual(keys);
    expect(store.recordingGapIdentities("B")).toEqual([]);
  });

  it.each([
    { ...gap, new_boot: "boot-C" },
    { ...gap, first_observed_cursor: "different-cursor" },
    { ...gap, previous_receipt: { ...gap.previous_receipt, batch_id: "other-batch" } },
    { ...gap, previous_receipt: { ...gap.previous_receipt, version: { ...gap.previous_receipt.version, file_identity: "d".repeat(64) } } },
  ])("keeps distinct gap identities separate", (otherGap) => {
    const store = new NexusSessionStreamStore();
    store.seed("A", [{ ...row, recordingGap: gap }, { ...row, id: "other", recordingGap: otherGap }], false, 0, page);
    expect(new Set(store.recordingGapIdentities("A")).size).toBe(2);
  });

  it.each([null, {}, { ...gap.previous_receipt, version: null }])(
    "does not create acknowledgment identity without a predecessor: %j", (previous_receipt) => {
      const store = new NexusSessionStreamStore();
      store.seed("A", [{ ...row, recordingGap: { ...gap, previous_receipt } }], false, 0, page);
      expect(store.recordingGapIdentities("A")).toEqual([]);
    },
  );
});
