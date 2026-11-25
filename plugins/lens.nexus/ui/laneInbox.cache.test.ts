// The one row classification (sessionDelivery) runs on every transcript
// change, over the whole lane (triage's held 18,000 rows): a row already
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

import { inboxItemsFromRows, sessionDelivery } from "./laneInbox";
import type { NexusConversationRow } from "./chatContract";

const body = (id: string) => `<nexus-batch total="1"><nexus from="prism" kind="agent" scope="dm" id="${id}">hi</nexus></nexus-batch>`;
const rows = (): NexusConversationRow[] => Array.from({ length: 300 }, (_, index) => ({
  key: `k${index}`, author: "Operator", authorKind: "human", sessionId: null, mine: true, when: index, body: body(`m_${index}`),
}));

describe("row classification is cached", () => {
  it("rebuilt row objects with the same key and text are not parsed again", () => {
    inboxItemsFromRows(rows());
    const first = parse.calls;
    expect(first).toBeGreaterThan(0);
    inboxItemsFromRows(rows());
    expect(parse.calls).toBe(first);
  });

  it("a row whose text changed is classified again", () => {
    const [row] = rows();
    expect(sessionDelivery({ ...row!, key: "changing", body: body("m_a") })!.items[0]!.id).toBe("m_a");
    expect(sessionDelivery({ ...row!, key: "changing", body: body("m_b") })!.items[0]!.id).toBe("m_b");
    expect(sessionDelivery({ ...row!, key: "changing", body: "plain words" })).toBeNull();
  });
});
