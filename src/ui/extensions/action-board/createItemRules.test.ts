import { expect, it } from "vitest";
import { EMPTY_DRAFT } from "./actionBoardModel";
import { mentionsUI, similarTitles, suggestSplit, titleProblem } from "./createItemRules";

it.each(["T-45: release", "Move /tmp/run", "Check src/ui/card.ts", "In review: cards", "x".repeat(81)])(
  "flags unsuitable title %s", title => expect(titleProblem(title)).toBeTruthy(),
);

it("compares only available titles, ignoring case, punctuation and Idea prefix", () => {
  const item = { ...EMPTY_DRAFT, id: "1", createdAt: 1, updatedAt: 1, title: "Idea: Add a voice button" };
  expect(similarTitles("Add a voice button!", [item])).toEqual([item]);
  expect(similarTitles("Add voice button", [item])).toEqual([item]);
  expect(similarTitles("Runtime fix", [item])).toEqual([]);
  expect(similarTitles("", [item])).toEqual([]);
});

it("rechecks screen words and recommends splitting large scopes without blocking submission", () => {
  expect(mentionsUI("Remove redundant icons")).toBe(true);
  expect(mentionsUI("Write logs")).toBe(false);
  expect(suggestSplit("Use two repos", "")).toBe(true);
  expect(suggestSplit("Single repo", Array(6).fill("A check").join("\n"))).toBe(true);
  expect(suggestSplit("Single repo", "Ready")).toBe(false);
});
