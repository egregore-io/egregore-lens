import { describe, expect, it } from "vitest";
import type { NexusConversationRow } from "./chatContract";
import {
  compareConversationOrderKeys,
  conversationOrderKey,
  helperPartitionOf,
  orderConversationRows,
  orderStreamRowsMap,
} from "./conversationOrder";
import {
  reconcileCachedConversationRows,
  sanitizeRowForLocalCache,
} from "./chatCacheProjection";
import { NexusUi } from "./runtime";
import type { NexusStreamRow } from "./sessionStreamStore";

const row = (partial: Partial<NexusConversationRow> & { key: string; body: string }): NexusConversationRow => ({
  author: partial.mine ? "person" : "worker",
  authorKind: partial.mine ? "human" : "agent",
  sessionId: "s_1",
  mine: false,
  when: 1_000,
  ...partial,
});

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const perm of permutations(rest)) {
      out.push([items[i]!, ...perm]);
    }
  }
  return out;
}

describe("single monotonic conversation order", () => {
  it("keeps legacy recorded rows before numbered rows and unconfirmed/local/error rows after them", () => {
    const legacy1 = row({
      key: "legacy-1",
      body: "legacy-1",
      rowSource: "pact",
      stepNumber: null,
      when: 9_999,
    });
    const legacy2 = row({
      key: "legacy-2",
      body: "legacy-2",
      rowSource: "cache",
      stepNumber: null,
      when: 500,
    });
    const stepA = row({
      key: "step-a",
      body: "step-1000000000-a",
      rowSource: "live",
      stepNumber: 1_000_000_000,
      stepId: "st_a",
    });
    const stepB = row({
      key: "step-b",
      body: "step-1000000000-b",
      rowSource: "pact",
      stepNumber: 1_000_000_000,
      stepId: "st_b",
    });
    const stepLater = row({
      key: "step-2",
      body: "step-1000000002",
      rowSource: "pact",
      stepNumber: 1_000_000_002,
      stepId: "st_2",
    });
    const unconfirmed = row({
      key: "unconfirmed",
      body: "just typed",
      mine: true,
      rowSource: "cache",
      outgoingStatus: "sending",
      stepNumber: null,
      when: 1,
    });
    const localNote = row({
      key: "local-note",
      body: "local note",
      rowSource: "pact",
      systemLine: true,
      stepNumber: null,
    });
    const localError = row({
      key: "local-error",
      body: "local error",
      rowSource: "live",
      isApiErrorMessage: true,
      turnFailed: true,
      stepNumber: null,
    });

    const ordered = orderConversationRows([
      localError,
      stepLater,
      unconfirmed,
      legacy1,
      stepB,
      localNote,
      legacy2,
      stepA,
    ]);

    expect(ordered.map((r) => r.key)).toEqual([
      "legacy-1",
      "legacy-2",
      "step-a",
      "step-b",
      "step-2",
      "local-error",
      "unconfirmed",
      "local-note",
    ]);
  });

  it("is strictly transitive and band/step permutation-invariant in a half-old, half-new chat", () => {
    const items = [
      row({ key: "old", body: "old", rowSource: "pact", stepNumber: null }),
      row({ key: "s1", body: "s1", rowSource: "pact", stepNumber: 1_000_000_001, stepId: "st_1" }),
      row({ key: "s2", body: "s2", rowSource: "live", stepNumber: 1_000_000_002, stepId: "st_2" }),
      row({ key: "draft", body: "draft", mine: true, outgoingStatus: "unconfirmed", rowSource: "live" }),
      row({ key: "err", body: "err", turnFailed: true, rowSource: "live" }),
    ];

    const keys = items.map((item, idx) => conversationOrderKey(item, idx));
    for (let i = 0; i < keys.length; i += 1) {
      for (let j = 0; j < keys.length; j += 1) {
        const ij = compareConversationOrderKeys(keys[i]!, keys[j]!);
        const ji = compareConversationOrderKeys(keys[j]!, keys[i]!);
        expect(ij === 0 ? 0 : Math.sign(ij)).toBe(ji === 0 ? 0 : -Math.sign(ji));
        for (let k = 0; k < keys.length; k += 1) {
          const jk = compareConversationOrderKeys(keys[j]!, keys[k]!);
          const ik = compareConversationOrderKeys(keys[i]!, keys[k]!);
          if (ij < 0 && jk < 0) expect(ik).toBeLessThan(0);
          if (ij > 0 && jk > 0) expect(ik).toBeGreaterThan(0);
        }
      }
    }

    for (const perm of permutations(items)) {
      const sorted = orderConversationRows(perm);
      expect(sorted[0]!.key).toBe("old");
      expect(sorted[1]!.key).toBe("s1");
      expect(sorted[2]!.key).toBe("s2");
      expect(new Set([sorted[3]!.key, sorted[4]!.key])).toEqual(new Set(["draft", "err"]));
    }
  });

  it("partitions helper streams separately so helper step 1_000_000_000 never collides with main", () => {
    const mainLate = row({
      key: "m-2",
      body: "main 2",
      helperId: null,
      stepNumber: 1_000_000_002,
      stepId: "m2",
    });
    const helperLate = row({
      key: "h-1",
      body: "helper 1",
      helperId: "helper_a",
      parentTurnId: "t_parent",
      stepNumber: 1_000_000_001,
      stepId: "h1",
    });
    const mainBase = row({
      key: "m-0",
      body: "main 0",
      helperId: "",
      stepNumber: 1_000_000_000,
      stepId: "m0",
    });
    const helperBase = row({
      key: "h-0",
      body: "helper 0",
      helperId: "helper_a",
      parentTurnId: "t_parent",
      stepNumber: 1_000_000_000,
      stepId: "h0",
    });

    expect(helperPartitionOf(mainBase)).toBe("");
    expect(helperPartitionOf(helperBase)).toBe("helper_a");

    const ordered = orderConversationRows([mainLate, helperLate, mainBase, helperBase]);
    expect(ordered.map((r) => r.key)).toEqual(["m-0", "h-0", "m-2", "h-1"]);
  });

  it("orders legacy band-0 rows via orderLegacyRows and keeps earlier recorded rows before later live rows even with stale outgoingStatus", () => {
    const earlierQuestionTime = Date.parse("2026-12-29T02:20:00Z");
    const earlierAnswerTime = Date.parse("2026-12-29T02:22:00Z");
    const liveAnswerTime = Date.parse("2026-12-29T04:12:00Z");

    const earlierRecorded = row({
      key: "recorded-question",
      body: "Earlier question",
      mine: true,
      rowSource: "pact",
      outgoingStatus: "sent",
      when: earlierQuestionTime,
      order: { kind: "pact", fileIdentity: "f1", revision: 10, ordinal: 0 },
    });
    const laterRecorded = row({
      key: "recorded-answer",
      body: "Earlier answer",
      rowSource: "pact",
      when: earlierAnswerTime,
      order: { kind: "pact", fileIdentity: "f1", revision: 11, ordinal: 0 },
    });
    const liveAnswer = row({
      key: "live-answer",
      body: "Running answer",
      rowSource: "live",
      stepNumber: 1_000_000_001,
      stepId: "st_live_1",
      when: liveAnswerTime,
    });
    const lateRecordedArrival = row({
      key: "recorded-middle",
      body: "Recorded between earlier question and answer",
      rowSource: "pact",
      when: earlierQuestionTime + 60_000,
      order: { kind: "transcript", index: 1, tsMs: earlierQuestionTime + 60_000 },
    });

    const ordered = orderConversationRows([
      laterRecorded,
      liveAnswer,
      earlierRecorded,
      lateRecordedArrival,
    ]);
    expect(ordered.map((r) => r.key)).toEqual([
      "recorded-question",
      "recorded-middle",
      "recorded-answer",
      "live-answer",
    ]);
    // Every rendered row has non-empty content and rising timestamps.
    for (let i = 0; i < ordered.length; i += 1) {
      expect(ordered[i]!.body.length).toBeGreaterThan(0);
      if (i > 0) expect(ordered[i]!.when).toBeGreaterThanOrEqual(ordered[i - 1]!.when);
    }
  });

  it("orders NexusSessionStreamStore rows identically using stepNumber, stepId, and helperId", () => {
    const map = new Map<string, NexusStreamRow>([
      [
        "live-2",
        { id: "live-2", role: "agent", when: 200, text: "two", source: "live", stepNumber: 1_000_000_002, stepId: "st_2" },
      ],
      [
        "local-err",
        { id: "local-err", role: "agent", when: 1, text: "boom", source: "live", turnFailed: true },
      ],
      [
        "old-saved",
        { id: "old-saved", role: "agent", when: 9_999, text: "old", source: "pact" },
      ],
      [
        "live-1",
        { id: "live-1", role: "agent", when: 100, text: "one", source: "live", stepNumber: 1_000_000_001, stepId: "st_1" },
      ],
    ]);

    const sorted = orderStreamRowsMap(map);
    expect([...sorted.keys()]).toEqual(["old-saved", "live-1", "live-2", "local-err"]);
  });

  it("places a step-numbered reply after a saved lower step without relying on timestamps", () => {
    const rows = [
      row({ key: "late-reply", body: "reply 21", rowSource: "live", stepNumber: 1_000_000_021, stepId: "st_21", when: 1 }),
      row({ key: "old-saved", body: "old 1", rowSource: "pact", stepNumber: null, when: 999_999 }),
      row({ key: "early-step", body: "step 10", rowSource: "pact", stepNumber: 1_000_000_010, stepId: "st_10", when: 500_000 }),
    ];
    expect(orderConversationRows(rows).map((r) => r.body)).toEqual(["old 1", "step 10", "reply 21"]);
  });

  it("preserves helper partition, stepId, and bridgePieceSeq through cache projection and detects metadata-only changes", () => {
    const mainLate = row({
      key: "m-2",
      body: "main 1000000002",
      stepNumber: 1_000_000_002,
      stepId: "st_m2",
      order: { kind: "step", step: 1_000_000_002, bridgeSeq: 2 },
    });
    const helperEarly = row({
      key: "h-0",
      body: "helper 1000000000",
      helperId: "helper_a",
      bridgeHelperId: "helper_a",
      parentTurnId: "t_parent",
      stepNumber: 1_000_000_000,
      stepId: "st_h0",
      bridgeStepId: "st_h0",
      bridgePieceSeq: 3,
      order: { kind: "step", step: 1_000_000_000, bridgeSeq: 3 },
    });

    const cachedMain = sanitizeRowForLocalCache(mainLate);
    const cachedHelper = sanitizeRowForLocalCache(helperEarly);
    expect(cachedMain).not.toBeNull();
    expect(cachedHelper).not.toBeNull();
    expect(cachedHelper).toMatchObject({
      helperId: "helper_a",
      bridgeHelperId: "helper_a",
      parentTurnId: "t_parent",
      stepNumber: 1_000_000_000,
      stepId: "st_h0",
      bridgeStepId: "st_h0",
      bridgePieceSeq: 3,
    });
    // Helper partition metadata keeps main step 1_000_000_002 and helper step 1_000_000_000
    // in their separate partition slots (if helperId were dropped, m-2 followed by h-0 swaps).
    expect(orderConversationRows([cachedMain!, cachedHelper!]).map((r) => r.key)).toEqual([
      "m-2",
      "h-0",
    ]);
    expect(orderConversationRows([cachedHelper!, cachedMain!]).map((r) => r.key)).toEqual([
      "h-0",
      "m-2",
    ]);

    // Metadata-only correction on helperId/stepId/bridgePieceSeq must replace cached row identity
    const updatedHelper: typeof helperEarly = { ...cachedHelper!, bridgeStepId: "st_h0_rev2", bridgePieceSeq: 4 };
    const reconciled = reconcileCachedConversationRows([cachedHelper!], [updatedHelper]);
    expect(reconciled[0]).not.toBe(cachedHelper);
    expect(reconciled[0]).toMatchObject({ bridgeStepId: "st_h0_rev2", bridgePieceSeq: 4 });
  });

  it("streamRowsMatchExactly treats stepNumber, stepId, helperId, and parentTurnId changes as unequal", () => {
    const match = (
      NexusUi.prototype as unknown as {
        streamRowsMatchExactly: (
          current: ReadonlyMap<string, NexusStreamRow>,
          incoming: readonly NexusStreamRow[],
        ) => boolean;
      }
    ).streamRowsMatchExactly;
    const base: NexusStreamRow = {
      id: "r1",
      role: "agent",
      when: 100,
      text: "hello",
      source: "live",
      stepNumber: 1_000_000_001,
      stepId: "st_1",
      helperId: "helper_a",
      parentTurnId: "t_1",
    };
    const current = new Map([["r1", base]]);
    expect(match(current, [{ ...base }])).toBe(true);
    expect(match(current, [{ ...base, stepNumber: 1_000_000_002 }])).toBe(false);
    expect(match(current, [{ ...base, stepId: "st_2" }])).toBe(false);
    expect(match(current, [{ ...base, helperId: "helper_b" }])).toBe(false);
    expect(match(current, [{ ...base, parentTurnId: "t_2" }])).toBe(false);
  });
});
