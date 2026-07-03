import { describe, expect, it } from "vitest";
import { buildNexusChatContract } from "./chatContract";
import { NEXUS_CHANNEL_MESSAGE_KIND } from "./channelMessage";

const ROWS = [
  {
    key: "1",
    author: "hugo",
    authorKind: "agent",
    sessionId: "s_hugo",
    mine: false,
    when: 1000,
    body: "deploying",
  },
] as const;

describe("buildNexusChatContract", () => {
  it("thread mode stamps the nexus-owned channel row kind", () => {
    const contract = buildNexusChatContract({
      mode: "thread",
      target: "core-leads",
      operatorName: "Earl Tan",
      rows: ROWS,
      inFlight: false,
      onSubmit: async () => {},
    });

    expect(contract.core.identity.presentation).toBe("thread");
    expect(contract.core.transcript.rows[0]).toMatchObject({
      kind: "message",
      renderKind: NEXUS_CHANNEL_MESSAGE_KIND,
    });
  });

  it("session mode leaves rows on the core conversation path", () => {
    const contract = buildNexusChatContract({
      mode: "session",
      target: "hugo",
      operatorName: "Earl Tan",
      rows: ROWS,
      inFlight: false,
      onSubmit: async () => {},
    });

    expect(contract.core.identity.presentation).toBe("conversation");
    const row = contract.core.transcript.rows[0];
    expect(row?.kind).toBe("message");
    if (row?.kind === "message") {
      expect(row.renderKind).toBeUndefined();
    }
  });
});
