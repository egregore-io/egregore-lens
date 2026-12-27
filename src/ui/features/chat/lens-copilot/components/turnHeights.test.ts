import { describe, expect, it } from "vitest";
import type { CodexTurn } from "../../history/types";
import { expectedTurnHeight, rememberTurnHeight, turnHeights } from "./turnHeights";

const turn = (key: string, content: string) => ({ key, kind: "turn", items: [{ kind: "message", key, item: { id: key, role: "assistant", content } }] }) as unknown as CodexTurn;

describe("how high a turn is expected to be", () => {
  it("guesses from the whole text, and knows it once it was drawn", () => {
    const heights = turnHeights("a chat");
    const short = expectedTurnHeight(heights, turn("short", "Yes."), 720);
    const long = expectedTurnHeight(heights, turn("long", "One line of an answer.\n".repeat(200)), 720);
    expect(short).toBeLessThan(120);
    expect(long).toBeGreaterThan(4000);
    rememberTurnHeight(heights, "long", 5012);
    expect(expectedTurnHeight(turnHeights("a chat"), turn("long", "Something else"), 720)).toBe(5012);
    expect(expectedTurnHeight(turnHeights("another chat"), turn("long", "Yes."), 720)).toBe(short);
  });

  it("forgets nothing for a row that is hidden, and keeps a bounded number", () => {
    const heights = turnHeights("bounded");
    rememberTurnHeight(heights, "first", 80);
    rememberTurnHeight(heights, "first", 0);
    expect(heights.get("first")).toBe(80);
    for (let n = 0; n < 2100; n++) rememberTurnHeight(heights, `turn ${n}`, 50);
    expect(heights.size).toBe(2000);
    for (let n = 0; n < 30; n++) turnHeights(`chat ${n}`);
    expect(turnHeights("bounded").size).toBe(0);
  });
});
