import { describe, expect, it } from "vitest";
import {
  boardTitle,
  compareOther,
  comparePair,
  nextDirectionLetter,
  parseRunLink,
  resolveSelection,
  revisionOptionLabel,
  runLink,
  runRevision,
  selectBoard,
  selectRevision,
} from "./designRunModel";
import { sampleRun } from "./designRunTestRun";

describe("V2 labels", () => {
  it("names a direction's first board after the direction and later ones after the revision", () => {
    const titles = sampleRun.order.map((id) => boardTitle(sampleRun, runRevision(sampleRun, id)!));
    expect(titles).toEqual(["Horizon", "Obsidian", "Signals", "Agent cards", "Activity"]);
    const options = sampleRun.order.map((id) => revisionOptionLabel(sampleRun, runRevision(sampleRun, id)!));
    expect(options).toEqual(["A1 · Horizon", "B1 · Obsidian", "C1 · Typography", "C2 · Agent cards", "C3 · Activity"]);
  });
});

describe("selection rule", () => {
  const last = { revision: "c2", screen: "manager", state: "empty", viewport: "phone" };
  it("prefers an exact target, then the last selection, then the default", () => {
    expect(resolveSelection(sampleRun, { revision: "a1", screen: "home" }, last)).toMatchObject({
      source: "target", selection: { revision: "a1", screen: "home", state: "default", viewport: "phone" },
    });
    expect(resolveSelection(sampleRun, null, last)).toEqual({ selection: last, source: "last", missingTarget: null });
    expect(resolveSelection(sampleRun, null, { revision: "gone", screen: "x", state: "y", viewport: "z" }).source).toBe("default");
  });
  it("reports a missing exact target instead of silently changing the review target", () => {
    const result = resolveSelection(sampleRun, { revision: "c9" }, last);
    expect(result.missingTarget).toEqual({ revision: "c9" });
    expect(result.source).toBe("default");
    // A revision without the selected screen keeps the revision and moves to one of its boards.
    expect(resolveSelection(sampleRun, { revision: "c3", screen: "home" }, null).missingTarget).toEqual({ revision: "c3", screen: "home" });
  });
  it("keeps screen, state and viewport when switching revisions where the board exists", () => {
    const sel = { revision: "c2", screen: "manager", state: "empty", viewport: "phone" };
    expect(selectRevision(sampleRun, sel, "a1")).toEqual({ ...sel, revision: "a1" });
    expect(selectRevision(sampleRun, { ...sel, screen: "home", state: "default" }, "c3").screen).toBe("agents");
    expect(selectBoard(sampleRun, sel, { screen: "agents" })).toEqual({ ...sel, screen: "agents", state: "default" });
  });
});

describe("compare", () => {
  it("matches the board by screen, state and viewport and reports a missing counterpart", () => {
    const sel = { revision: "c3", screen: "manager", state: "empty", viewport: "phone" };
    expect(comparePair(sampleRun, sel, "c2").left.board?.state).toBe("empty");
    expect(comparePair(sampleRun, { ...sel, revision: "a1", screen: "home", state: "default" }, "c3").left.board).toBeNull();
  });
  it("never compares a revision with itself", () => {
    expect(compareOther(sampleRun, "c3", "c3")).toBe("c2");
    expect(compareOther(sampleRun, "a1", null)).toBe("b1");
  });
});

describe("run links", () => {
  it("parses and writes exact deep links", () => {
    const link = runLink("/w/nexus-mockups/design-run.json", { revision: "c3", screen: "manager", state: "empty", viewport: "phone", version: 2 });
    expect(link).toBe("/w/nexus-mockups/design-run.json#rev=c3&screen=manager&state=empty&viewport=phone&version=2");
    expect(parseRunLink(link)).toEqual({
      manifestPath: "/w/nexus-mockups/design-run.json",
      target: { revision: "c3", screen: "manager", state: "empty", viewport: "phone", version: 2 },
    });
    expect(parseRunLink("/w/nexus-mockups/index.html")).toBeNull();
  });
  it("gives a branch the next free letter", () => {
    expect(nextDirectionLetter(sampleRun)).toBe("D");
  });
});
