// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { countPress, getLeftRail, PAGE, resetLeftRailForTests, restPair, setDrawerOpen, setPageInRail, setPages, setSection, setSignsOnly, takeOver, toggleFolded } from "./leftRailPreferences";
import { usesOf } from "./railPages";

const again = () => { resetLeftRailForTests(); return getLeftRail(); };
beforeEach(() => { localStorage.clear(); resetLeftRailForTests(); });

describe("what is kept", () => {
  it("starts with the five pages, the drawer shut, and nothing rearranged", () => {
    expect(getLeftRail()).toMatchObject({ drawerOpen: false, sections: {}, folded: [], pages: [PAGE.agents, PAGE.jobs, PAGE.board, PAGE.projects, PAGE.files] });
  });
  it("comes back after a new start, as it was left", () => {
    setDrawerOpen(true);
    setSignsOnly(true);
    setPages([PAGE.files, PAGE.board]);
    setSection("channels", false);
    toggleFolded("rest");
    countPress(PAGE.board);
    restPair("a", "b");
    const kept = again();
    expect(kept).toMatchObject({ drawerOpen: true, signsOnly: true, pages: [PAGE.files, PAGE.board], sections: { channels: false }, folded: ["rest"] });
    expect(usesOf(kept.opened, PAGE.board, Date.now())).toBe(1);
    expect(Object.keys(kept.rests)).toEqual(["a|b"]);
  });
  it("takes the window of a plugin in from its own page and lets it go again", () => {
    const before = getLeftRail().pages;
    setPageInRail("extension:lens.activity:changes", true);
    resetLeftRailForTests();
    expect(getLeftRail().pages).toEqual([...before, "extension:lens.activity:changes"]);
    setPageInRail("extension:lens.activity:changes", false);
    expect(getLeftRail().pages).toEqual(before);
  });

  it("starts anew from a broken or newer record", () => {
    localStorage.setItem("lens.left-rail.v1", JSON.stringify({ version: 2, pages: ["x"] }));
    expect(again().pages).toContain(PAGE.board);
    localStorage.setItem("lens.left-rail.v1", "{");
    expect(again().pages).toContain(PAGE.board);
  });
});

describe("what comes along from the rail before", () => {
  const dock = {
    tabs: { visible: ["workspace", "lens.projects", "lens.nexus", "lens.action-board", "plugins"], hidden: [] },
    sections: { visible: ["projects", "agents"], hidden: ["tickets", "channels"] },
  };
  it("takes the order of the bar, the pinned plugins and the chosen sections", () => {
    expect(takeOver(dock, ["extension:lens.nexus:nexus", "extension:maker.notes:notes"])).toEqual({
      pages: [PAGE.agents, PAGE.jobs, PAGE.projects, PAGE.board, PAGE.files, "extension:maker.notes:notes"],
      sections: { projects: true, pinned: true, rest: true, tickets: false },
    });
  });
  it("leaves out what was hidden in the bar, and leaves the old settings alone", () => {
    const old = JSON.stringify({ tabs: { visible: ["workspace"], hidden: ["lens.projects"] } });
    localStorage.setItem("lens.workspace-rail.v1", old);
    expect(again().pages).toEqual([PAGE.agents, PAGE.jobs, PAGE.board, PAGE.files]);
    setDrawerOpen(true);
    expect(localStorage.getItem("lens.workspace-rail.v1")).toBe(old);
  });
});
