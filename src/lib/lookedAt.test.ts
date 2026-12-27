import { describe, expect, it } from "vitest";
import { keepLookedAt, withLookedAt, withoutLookedAt } from "./lookedAt";

const at = { words: "this file", link: "/work/a (new).png" };
const FILES = "Attachments:\n- plan.png: /work/plan.png\n  thumbnail: /work/plan.jpg";

describe("what the person looks at", () => {
  it("goes along and is not shown", () => {
    expect(withLookedAt("Higher", at)).toBe("Higher\n\n(I am looking at this file: /work/a (new).png)");
    expect(withLookedAt("Higher", null)).toBe("Higher");
    for (const words of ["Higher", "Higher\n\nand wider", ""]) expect(withoutLookedAt(withLookedAt(words, at))).toBe(words);
  });
  it("is not shown before attachments either, which stay", () => {
    expect(withoutLookedAt(`${withLookedAt("Higher", at)}\n\n${FILES}`)).toBe(`Higher\n\n${FILES}`);
  });
  it("leaves the same words in the middle of a message alone", () => {
    const text = "One\n\n(I am looking at this file: /a)\n\nTwo";
    expect(withoutLookedAt(text)).toBe(text);
  });
  it("stays with a message whose words are changed", () => {
    expect(keepLookedAt(withLookedAt("Higher", at), "Lower")).toBe(withLookedAt("Lower", at));
    expect(keepLookedAt("Higher", "Lower")).toBe("Lower");
  });
});
