import { describe, expect, it } from "vitest";
import { parsePage } from "./parse";

const HINT = "put the Decision on its own line outside lists";

describe("parsePage Decision placement in lists", () => {
  it.each([
    '- <Decision id="D-109" />',
    '* <Decision id="D-109" />',
    '+ <Decision id="D-109" />',
    '1. <Decision id="D-109" />',
    '2) <Decision id="D-109" />',
    '- [ ] <Decision id="D-109" />',
    '  - <Decision id="D-109" />',
    '- Open question: <Decision id="D-109" />',
    '> - <Decision id="D-109" />',
  ])("flags %s as a decision-in-list error with the required fix hint", (line) => {
    const source = [
      "---",
      "title: Rollout plan",
      "plugins: [action-board]",
      "---",
      "",
      "## Open questions",
      "",
      line,
      "",
    ].join("\n");
    const { errors } = parsePage(source);
    expect(errors).toEqual([
      expect.objectContaining({
        code: "decision-in-list",
        range: { startLine: 8, endLine: 8 },
      }),
    ]);
    expect(errors[0]!.message).toContain(HINT);
  });

  it("flags tight and loose indented Decision continuations under a list item", () => {
    const tight = [
      "---",
      "title: Rollout plan",
      "plugins: [action-board]",
      "---",
      "",
      "- Pick rollout strategy",
      '  <Decision id="D-109" />',
    ].join("\n");
    const tightResult = parsePage(tight);
    expect(tightResult.errors).toEqual([
      expect.objectContaining({
        code: "decision-in-list",
        range: { startLine: 7, endLine: 7 },
      }),
    ]);
    expect(tightResult.errors[0]!.message).toContain(HINT);

    const loose = [
      "---",
      "title: Rollout plan",
      "plugins: [action-board]",
      "---",
      "",
      "- Pick rollout strategy",
      "",
      '  <Decision id="D-109" />',
    ].join("\n");
    const looseResult = parsePage(loose);
    expect(looseResult.errors).toEqual([
      expect.objectContaining({
        code: "decision-in-list",
        range: { startLine: 8, endLine: 8 },
      }),
    ]);
    expect(looseResult.errors[0]!.message).toContain(HINT);

    const afterIndentedFence = [
      "---",
      "title: Rollout plan",
      "plugins: [action-board]",
      "---",
      "",
      "- Example item",
      "  ```text",
      "unindented code inside indented fence",
      "  ```",
      '  <Decision id="D-109" />',
    ].join("\n");
    const fenceResult = parsePage(afterIndentedFence);
    expect(fenceResult.errors).toEqual([
      expect.objectContaining({
        code: "decision-in-list",
        range: { startLine: 10, endLine: 10 },
      }),
    ]);
  });

  it("allows standalone Decisions outside lists and Decisions inside code spans or fences", () => {
    const source = [
      "---",
      "title: Rollout plan",
      "plugins: [action-board]",
      "---",
      "",
      "## Open questions",
      "",
      '- Use `<Decision id="D-109" />` on its own line.',
      "- Example:",
      "  ```md",
      '  - <Decision id="D-109" />',
      "  ```",
      "",
      '<Decision id="D-109" />',
    ].join("\n");
    const { page, errors } = parsePage(source);
    expect(errors).toEqual([]);
    expect(page.nodes.some((n) => n.type === "component" && n.tag === "Decision" && n.props.id === "D-109")).toBe(true);
  });

  it("allows a standalone column-zero Decision right after a list", () => {
    const source = [
      "---",
      "title: Rollout plan",
      "plugins: [action-board]",
      "---",
      "",
      "- Item one",
      "- Item two",
      '<Decision id="D-109" />',
    ].join("\n");
    const { errors } = parsePage(source);
    expect(errors).toEqual([]);
  });
});
