// The one row classification (sessionDelivery) runs on every transcript
// change, over the whole lane (manager's held 18,000 rows): a row already
// classified, same key and same text, is not parsed again.
import { describe, expect, it, vi } from "vitest";

const parse = vi.hoisted(() => ({ calls: 0 }));
vi.mock("./harnessNoticeParser", async (importOriginal) => {
  const real = await importOriginal<typeof import("./harnessNoticeParser")>();
  return {
    ...real,
    parseHarnessNotice: (...args: Parameters<typeof real.parseHarnessNotice>) => {
      parse.calls += 1;
      return real.parseHarnessNotice(...args);
    },
  };
});

import {
  clearDeliveryCache,
  DELIVERY_CACHE_CAPACITY,
  deliveryCacheSize,
  evictDeliveryCacheForLane,
  inboxItemsFromRows,
  sessionDelivery,
} from "./laneInbox";
import type { NexusConversationRow } from "./chatContract";

const body = (id: string) => `<nexus-batch total="1"><nexus from="inspector" kind="agent" scope="dm" id="${id}">hi</nexus></nexus-batch>`;
const makeRow = (index: number, overrides: Partial<NexusConversationRow> = {}): NexusConversationRow => ({
  key: `k${index}`,
  author: "Principal One",
  authorKind: "human",
  sessionId: "s_active",
  mine: true,
  when: index,
  body: body(`m_${index}`),
  ...overrides,
});
const rows = (): NexusConversationRow[] => Array.from({ length: 300 }, (_, index) => makeRow(index));

describe("row classification is cached with bounded LRU and lane eviction", () => {
  it("rebuilt row objects with the same key and text are not parsed again", () => {
    clearDeliveryCache();
    parse.calls = 0;
    inboxItemsFromRows(rows());
    const first = parse.calls;
    expect(first).toBeGreaterThan(0);
    inboxItemsFromRows(rows());
    expect(parse.calls).toBe(first);
  });

  it("a row whose text changed is classified again", () => {
    clearDeliveryCache();
    const [row] = rows();
    expect(sessionDelivery({ ...row!, key: "changing", body: body("m_a") })!.items[0]!.id).toBe("m_a");
    expect(sessionDelivery({ ...row!, key: "changing", body: body("m_b") })!.items[0]!.id).toBe("m_b");
    expect(sessionDelivery({ ...row!, key: "changing", body: "plain words" })).toBeNull();
  });

  it("caps DELIVERY_CACHE at 500 with true LRU rotation so active chat rows stay hot while cold rows rotate out", () => {
    clearDeliveryCache();
    parse.calls = 0;
    expect(DELIVERY_CACHE_CAPACITY).toBe(500);

    // Seed 500 rows: 0..499
    for (let i = 0; i < 500; i += 1) {
      sessionDelivery(makeRow(i, { sessionId: i < 50 ? "s_hot" : "s_cold" }));
    }
    expect(deliveryCacheSize()).toBe(500);
    const afterSeed = parse.calls;

    // Touch hot rows 0..49 again -> promotes them to MRU
    for (let i = 0; i < 50; i += 1) {
      sessionDelivery(makeRow(i, { sessionId: "s_hot" }));
    }
    expect(parse.calls).toBe(afterSeed);

    // Insert 200 newer rows (500..699) -> must evict cold rows 50..249, NOT hot rows 0..49
    for (let i = 500; i < 700; i += 1) {
      sessionDelivery(makeRow(i, { sessionId: "s_new" }));
    }
    expect(deliveryCacheSize()).toBe(500);
    const afterRotate = parse.calls;

    // Hot rows 0..49 are STILL cached (zero re-parse)
    for (let i = 0; i < 50; i += 1) {
      sessionDelivery(makeRow(i, { sessionId: "s_hot" }));
    }
    expect(parse.calls).toBe(afterRotate);

    // Evicted cold row 50 transparently re-classifies when needed again
    const reclassified = sessionDelivery(makeRow(50, { sessionId: "s_cold" }));
    expect(reclassified?.items[0]?.id).toBe("m_50");
    expect(parse.calls).toBe(afterRotate + 1);
    expect(deliveryCacheSize()).toBe(500);
  });

  it("clears only the closed lane's entries on evictDeliveryCacheForLane", () => {
    clearDeliveryCache();
    for (let i = 0; i < 40; i += 1) {
      sessionDelivery(makeRow(i, { key: `laneA:${i}`, sessionId: "s_lane_a" }), "session", "lane-a");
      sessionDelivery(makeRow(i, { key: `laneB:${i}`, sessionId: "s_lane_b" }), "session", "lane-b");
    }
    expect(deliveryCacheSize()).toBe(80);
    const evicted = evictDeliveryCacheForLane(["lane-a", "s_lane_a"]);
    expect(evicted).toBe(40);
    expect(deliveryCacheSize()).toBe(40);

    // Lane B remains cached with zero re-parse
    const beforeB = parse.calls;
    for (let i = 0; i < 40; i += 1) {
      sessionDelivery(makeRow(i, { key: `laneB:${i}`, sessionId: "s_lane_b" }), "session", "lane-b");
    }
    expect(parse.calls).toBe(beforeB);
  });

  it("rotating past the 500-entry cap still deduplicates a late duplicate delivery to render once", () => {
    clearDeliveryCache();
    const original = makeRow(0, { key: "k_orig", body: body("cmsg_late_dup_1"), when: 1_000 });
    const filler: NexusConversationRow[] = [];
    for (let i = 1; i <= 650; i += 1) {
      filler.push(makeRow(i, { key: `k_fill_${i}`, body: body(`cmsg_fill_${i}`), when: 1_000 + i }));
    }
    // Late duplicate arrives under a different row key after >500 entries rotated k_orig out of LRU
    const lateDuplicate = makeRow(999, {
      key: "k_late_dup_copy",
      body: body("cmsg_late_dup_1"),
      when: 9_999,
    });

    const items = inboxItemsFromRows([original, ...filler, lateDuplicate]);
    expect(deliveryCacheSize()).toBe(500);
    const matching = items.filter((item) => item.id === "cmsg_late_dup_1");
    expect(matching).toHaveLength(1);
    expect(matching[0]!.rowKey).toBe("k_orig");
  });
});
