import { describe, expect, it } from "vitest";
import { chatRowsToRenderableTurns } from "./chatRowsToRenderableTurns";

describe("chatRowsToRenderableTurns", () => {
  it("groups a message followed by a tool group into one turn", () => {
    const turns = chatRowsToRenderableTurns({
      bootError: null,
      inFlight: false,
      ready: true,
      readonlyBranchView: null,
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

  it("adds a thinking row while running before live output appears", () => {
    const turns = chatRowsToRenderableTurns({
      bootError: null,
      inFlight: true,
      ready: true,
      readonlyBranchView: null,
      rows: [],
    });

    expect(turns).toHaveLength(1);
    expect(turns[0]?.kind).toBe("turn");
    if (turns[0]?.kind !== "turn") throw new Error("expected turn");
    expect(turns[0].items[0]?.kind).toBe("thinking");
  });
});
