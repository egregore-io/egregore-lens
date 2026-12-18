import { describe, expect, it } from "vitest";
import {
  NexusSessionStreamStore,
  SESSION_STREAM_ROW_LIMIT,
} from "./sessionStreamStore";

describe("Nexus transcript row memory bounds", () => {
  it("caps open-chat in-memory transcript rows so 10 open chats stay bounded", () => {
    expect(SESSION_STREAM_ROW_LIMIT).toBeLessThanOrEqual(800);
    expect(SESSION_STREAM_ROW_LIMIT).toBeGreaterThanOrEqual(200);

    const store = new NexusSessionStreamStore();
    for (let chatIdx = 0; chatIdx < 10; chatIdx += 1) {
      const lane = `lane-${chatIdx}`;
      const rows = Array.from({ length: SESSION_STREAM_ROW_LIMIT + 150 }, (_, rowIdx) => ({
        id: `${lane}-row-${rowIdx}`,
        role: "assistant" as const,
        text: `message ${rowIdx}`,
        when: rowIdx + 1,
      }));
      store.appendPage(lane, rows, {
        hasBefore: true,
        beforeCursor: { rowId: `${lane}-before` },
      });
      expect(store.getSnapshot(lane).rows.size).toBeLessThanOrEqual(SESSION_STREAM_ROW_LIMIT);
    }
  });
});
