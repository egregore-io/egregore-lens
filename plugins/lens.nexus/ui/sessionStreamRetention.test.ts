import { describe, expect, it } from "vitest";
import {
  NexusSessionStreamStore,
  type NexusStreamRow,
  type NexusTranscriptPageMeta,
} from "./sessionStreamStore";

const old: NexusStreamRow = {
  occurrenceId: "old",
  id: "old",
  messageId: "native-old",
  when: 0,
  role: "agent",
  text: "previous committed answer",
  sourceSeq: 5,
};
const final: NexusStreamRow = {
  occurrenceId: "final",
  id: "final",
  messageId: "native-final",
  when: 100,
  role: "agent",
  text: "Already rendered, not yet recorded",
  sourceSeq: 10,
};
const meta: NexusTranscriptPageMeta = {
  canonicalRowIds: ["old"],
  hasBefore: false,
  hasAfter: false,
  beforeCursor: { rowId: "old" },
  afterCursor: { rowId: "old" },
  headRootId: "root",
  headRevision: 1,
};
const received = {
  session: "Checker",
  op: "upsert" as const,
  row: final,
  sourceEventId: "boot:10",
};
const settled = {
  session: "Checker",
  op: "settle" as const,
  rowId: "final",
  sourceEventId: "boot:11",
};

describe("Nexus settled live retention", () => {
  it("requires the same channel before saved content confirms a live row", () => {
    const store = new NexusSessionStreamStore();
    const thought = { ...final, channel: "reasoning" as const };
    store.seed("Checker", [final], false, 0, { ...meta, canonicalRowIds: ["final"] }, true);
    store.apply({ ...received, row: thought });
    store.apply(settled);
    store.seed("Checker", [old], false, store.getSnapshot("Checker").revision, meta, true);
    expect(store.getSnapshot("Checker").rows.get("final")?.channel).toBe("reasoning");
    store.appendPage("Checker", [thought], { ...meta, canonicalRowIds: ["final"] });
    store.seed("Checker", [old], false, store.getSnapshot("Checker").revision, meta, true);
    expect(store.getSnapshot("Checker").rows.has("final")).toBe(false);
  });
  it("requires saved tool result content, not just the tool's canonical slot", () => {
    const store = new NexusSessionStreamStore();
    const running: NexusStreamRow = {
      ...final,
      text: "",
      tool: {
        id: "tool",
        name: "read",
        status: "running",
        args: "{}",
        result: "",
      },
    };
    const complete = {
      ...running,
      sourceSeq: 11,
      tool: { ...running.tool!, status: "done", result: "full result" },
    };
    store.seed(
      "Checker",
      [running],
      false,
      0,
      { ...meta, canonicalRowIds: ["final"] },
      true,
    );
    store.apply({ ...received, row: complete });
    store.apply(settled);
    store.seed(
      "Checker",
      [old],
      false,
      store.getSnapshot("Checker").revision,
      meta,
      true,
    );
    expect(store.getSnapshot("Checker").rows.get("final")?.tool).toEqual(
      complete.tool,
    );
    store.appendPage("Checker", [complete], {
      ...meta,
      canonicalRowIds: ["final"],
    });
    store.seed(
      "Checker",
      [old],
      false,
      store.getSnapshot("Checker").revision,
      meta,
      true,
    );
    expect(store.getSnapshot("Checker").rows.has("final")).toBe(false);
  });

  it.each(["discard", "remove"])(
    "forgets saved-content evidence after explicit %s",
    (operation) => {
      const store = new NexusSessionStreamStore();
      store.seed(
        "Checker",
        [final],
        false,
        0,
        { ...meta, canonicalRowIds: ["final"] },
        true,
      );
      if (operation === "discard") store.discard("Checker");
      else store.apply({ session: "Checker", op: "remove", rowId: "final" });
      expect(store.getSnapshot("Checker").rows.has("final")).toBe(false);
      store.apply(received);
      store.apply(settled);
      store.seed(
        "Checker",
        [old],
        false,
        store.getSnapshot("Checker").revision,
        meta,
        true,
      );
      expect(store.getSnapshot("Checker").rows.get("final")?.text).toBe(final.text);
    },
  );

  it.each(["before-live", "after-live"])(
    "does not mistake a canonical partial for a committed final (%s)",
    (arrival) => {
      const store = new NexusSessionStreamStore();
      const partial = {
        ...final,
        text: "Already rendered",
        sourceSeq: 8,
        when: 0,
      };
      const partialPage = { ...meta, canonicalRowIds: ["old", "final"] };
      store.seed("Checker", [old], false, 0, meta, true);
      if (arrival === "before-live")
        store.appendPage("Checker", [partial], partialPage);
      store.apply(received);
      store.apply(settled);
      if (arrival === "after-live")
        store.appendPage("Checker", [partial], partialPage);
      expect([...store.getSnapshot("Checker").rows.keys()]).toEqual([
        "old",
        "final",
      ]);
      expect(store.getSnapshot("Checker").rows.get("final")?.text).toBe(final.text);
      store.seed(
        "Checker",
        [old],
        false,
        store.getSnapshot("Checker").revision,
        meta,
        true,
      );
      expect(store.getSnapshot("Checker").rows.get("final")?.text).toBe(final.text);
    },
  );

  it.each([false, true])(
    "keeps a settled live reply when a latest page lags (initial page=%s)",
    (hasPage) => {
      const store = new NexusSessionStreamStore();
      if (hasPage) store.seed("Checker", [old], false, 0, meta, true);
      store.apply(received);
      store.apply(settled);
      const startRevision = store.getSnapshot("Checker").revision;
      expect(store.getSnapshot("Checker").rows.get("final")?.text).toBe(final.text);
      expect(store.getSnapshot("Checker").openRowIds.size).toBe(0);
      store.seed("Checker", [old], false, startRevision, meta, true);
      expect(store.getSnapshot("Checker").rows.get("final")?.text).toBe(final.text);
      // Exact replay is already deduped, so refresh must not rely on it to
      // resurrect a row it unnecessarily removed.
      store.apply(received);
      store.apply(settled);
      expect([...store.getSnapshot("Checker").rows.keys()]).toEqual([
        "old",
        "final",
      ]);
    },
  );

  it("retains a settled observed tool while replacing previously canonical window rows", () => {
    const store = new NexusSessionStreamStore();
    store.seed("Checker", [old], false, 0, meta, true);
    const tool: NexusStreamRow = {
      ...final,
      role: "tool",
      text: "",
      tool: {
        id: "native-tool",
        name: "read",
        status: "done",
        args: "{}",
        result: "result",
      },
    };
    store.apply({ ...received, row: tool });
    store.apply(settled);
    store.seed(
      "Checker",
      [],
      false,
      store.getSnapshot("Checker").revision,
      { ...meta, canonicalRowIds: [], beforeCursor: null, afterCursor: null },
      true,
    );
    expect([...store.getSnapshot("Checker").rows.keys()]).toEqual(["final"]);
    expect(store.getSnapshot("Checker").rows.get("final")?.tool?.result).toBe(
      "result",
    );
  });

  it("reconciles the retained reply once PACT confirms its occurrence", () => {
    const store = new NexusSessionStreamStore();
    store.seed("Checker", [old], false, 0, meta, true);
    store.apply(received);
    store.apply(settled);
    store.seed(
      "Checker",
      [old],
      false,
      store.getSnapshot("Checker").revision,
      meta,
      true,
    );
    const committed = { ...final, when: 0, sourceSeq: 11 };
    store.appendPage("Checker", [committed], {
      ...meta,
      canonicalRowIds: ["final"],
      afterCursor: { rowId: "final" },
      headRevision: 2,
    });
    expect([...store.getSnapshot("Checker").rows.values()]).toEqual([
      old,
      committed,
    ]);
    // Only now is a successful latest page allowed to evict it as part of
    // replacing the bounded canonical window.
    store.seed(
      "Checker",
      [old],
      false,
      store.getSnapshot("Checker").revision,
      meta,
      true,
    );
    expect([...store.getSnapshot("Checker").rows.keys()]).toEqual(["old"]);
  });

  it("does not carry settled live rows to a replaced root or another lane", () => {
    const store = new NexusSessionStreamStore();
    store.seed("Checker", [old], false, 0, meta, true);
    store.apply(received);
    store.apply(settled);
    store.seed(
      "Checker",
      [old],
      false,
      store.getSnapshot("Checker").revision,
      { ...meta, headRootId: "new-root" },
      true,
    );
    expect([...store.getSnapshot("Checker").rows.keys()]).toEqual(["old"]);
    expect(store.getSnapshot("Auditor").rows.size).toBe(0);
  });
});
