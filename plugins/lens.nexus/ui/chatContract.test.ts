import { describe, expect, it } from "vitest";
import { buildNexusChatContract } from "./chatContract";
import { NEXUS_CHANNEL_MESSAGE_KIND } from "./channelMessage";
import { NEXUS_CHANNEL_INTRO_KIND } from "./channelIntro";

const ROWS = [
  {
    key: "1",
    author: "harbor",
    authorKind: "agent",
    sessionId: "s_harbor",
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
      operatorName: "Operator",
      rows: ROWS,
      inFlight: false,
      onSubmit: async () => {},
    });

    expect(contract.core.identity.presentation).toBe("thread");
    // rows[0] is the channel intro (#39); real messages start at [1]
    expect(contract.core.transcript.rows[1]).toMatchObject({
      kind: "message",
      renderKind: NEXUS_CHANNEL_MESSAGE_KIND,
    });
  });

  it("author metadata carries the RAW harness for avatar rendering", () => {
    const contract = buildNexusChatContract({
      mode: "thread",
      target: "core-leads",
      operatorName: "Operator",
      rows: [
        { ...ROWS[0], authorKind: "claude" },
        {
          key: "2",
          author: "Operator",
          authorKind: "human",
          sessionId: null,
          mine: true,
          when: 2000,
          body: "ok",
        },
      ],
      inFlight: false,
      onSubmit: async () => {},
    });

    const [, agentRow, humanRow] = contract.core.transcript.rows; // [0] = intro
    expect(agentRow).toMatchObject({
      kind: "message",
      metadata: { author: { kind: "agent", harness: "claude" } },
    });
    expect(humanRow).toMatchObject({
      kind: "message",
      metadata: { author: { kind: "human", harness: "human" } },
    });
  });

  it("thread mode opens with the channel intro row (plugin render kind)", () => {
    const contract = buildNexusChatContract({
      mode: "thread",
      target: "core-leads",
      operatorName: "Operator",
      rows: ROWS,
      inFlight: false,
      onSubmit: async () => {},
    });

    const [intro, first] = contract.core.transcript.rows;
    expect(intro).toMatchObject({
      kind: "message",
      renderKind: NEXUS_CHANNEL_INTRO_KIND,
      metadata: { channel: "core-leads", source: "nexus" },
    });
    // the intro sorts strictly before the first real message
    if (intro?.kind === "message" && first?.kind === "message") {
      expect(intro.timestamp).toBeLessThan(first.timestamp);
    }
    expect(first).toMatchObject({ renderKind: NEXUS_CHANNEL_MESSAGE_KIND });
  });

  it("empty thread still gets the intro row", () => {
    const contract = buildNexusChatContract({
      mode: "thread",
      target: "fresh",
      operatorName: "Operator",
      rows: [],
      inFlight: false,
      onSubmit: async () => {},
    });
    expect(contract.core.transcript.rows).toHaveLength(1);
    expect(contract.core.transcript.rows[0]).toMatchObject({
      renderKind: NEXUS_CHANNEL_INTRO_KIND,
    });
  });

  it("session mode leaves rows on the core conversation path", () => {
    const contract = buildNexusChatContract({
      mode: "session",
      target: "harbor",
      operatorName: "Operator",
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
