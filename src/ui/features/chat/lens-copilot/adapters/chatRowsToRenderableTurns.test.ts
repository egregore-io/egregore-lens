import { describe, expect, it } from "vitest";
import { chatRowsToRenderableTurns } from "./chatRowsToRenderableTurns";

describe("chatRowsToRenderableTurns", () => {
  it("groups a message followed by a tool group into one turn", () => {
    const turns = chatRowsToRenderableTurns({
      bootError: null,
      inFlight: false,
      ready: true,
      rows: [
        { id: "m1", kind: "message", role: "assistant", content: "Using shell", timestamp: 1 },
        {
          id: "tg1",
          kind: "tool_call_group",
          calls: [
            { id: "tc1", kind: "tool_call", name: "shell", params: {}, status: "done", timestamp: 2 },
          ],
        },
      ],
    });

    expect(turns).toHaveLength(1);
    expect(turns[0]?.kind).toBe("turn");
    if (turns[0]?.kind !== "turn") throw new Error("expected turn");
    expect(turns[0].items.map((item) => item.kind)).toEqual(["message", "tool-call-group"]);
  });

  it("attaches a thinking row after a user prompt while running before live output appears", () => {
    const turns = chatRowsToRenderableTurns({
      bootError: null,
      inFlight: true,
      ready: true,
      rows: [
        { id: "u1", kind: "message", role: "user", content: "Status?", timestamp: 1 },
      ],
    });

    expect(turns).toHaveLength(1);
    expect(turns[0]?.kind).toBe("turn");
    if (turns[0]?.kind !== "turn") throw new Error("expected turn");
    expect(turns[0].items.map((item) => item.kind)).toEqual(["message", "thinking"]);
  });

  it("does not emit an orphaned thinking row on an empty stream", () => {
    const turns = chatRowsToRenderableTurns({
      bootError: null,
      inFlight: true,
      ready: true,
      rows: [],
    });

    expect(turns).toHaveLength(0);
  });
});
