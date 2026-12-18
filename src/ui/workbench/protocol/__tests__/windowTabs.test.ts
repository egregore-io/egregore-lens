// T-1806 (re-ported from T-910 story 4): each OS window has its own layout (the same model as main: panes are
// TileLeafs, their tabs tabSurfaceIds). A tab leaving for another window leaves this one
// entirely; a tab arriving keeps its surface id and lands like any open.
import { describe, expect, it } from "vitest";
import {
  adoptTab,
  bottomPaneLeaf,
  canTabLeaveWindow,
  createDefaultLayout,
  createIdFactory,
  createPopoutLayout,
  floatSurface,
  isPristineFiller,
  leafTabIds,
  mainPaneLeaf,
  openTab,
  releaseTab,
  surfaceIdsInTree,
  surfaceMatchesOpenInputInAnotherWindow,
  surfaceOpenInputFromInstance,
  windowTabIds,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { localShellOpenInput } from "@/ui/terminal/localShell";

const chat = (sessionId: string, title: string): SurfaceOpenInput => ({ kind: "chat", sessionId, title });

describe("tabs leave and arrive between OS windows", () => {
  it("a pop-out's first layout is the same model as main, with its left region closed", () => {
    const state = createPopoutLayout(createIdFactory());
    expect(state.schemaVersion).toBe(2);
    expect(state.regions.left.mode).toBe("closed");
    expect(state.regions.main.tree?.type).toBe("leaf");
    expect(windowTabIds(state)).toEqual([]);
    expect(isPristineFiller(state.surfaces[state.regions.main.activeSurfaceId!])).toBe(true);
  });

  it("releasing a tab removes it, its record and any kept tree; a closed rail does not keep it to restore", () => {
    const ids = createIdFactory();
    let state = openTab(createDefaultLayout(ids), chat("s-timber", "Timber"), ids).state;
    const architect = Object.values(state.surfaces).find((s) => s.sessionId === "s-timber")!;
    state = openTab(state, localShellOpenInput({ cwd: "/repo", title: "Shell /repo" }), ids).state;
    const shell = Object.values(state.surfaces).find((s) => s.kind === "terminal")!;
    expect(canTabLeaveWindow(state, architect.id)).toBe(true);
    const afterShell = releaseTab(state, shell.id, ids);
    expect(afterShell.surfaces[shell.id]).toBeUndefined();
    for (const region of Object.values(afterShell.regions)) {
      expect(surfaceIdsInTree(region.tree)).not.toContain(shell.id);
      expect(surfaceIdsInTree(region.previousTree ?? null)).not.toContain(shell.id);
    }
    const afterArchitect = releaseTab(afterShell, architect.id, ids);
    expect(afterArchitect.surfaces[architect.id]).toBeUndefined();
    // Main is never empty: its filler (or what was there) remains.
    expect(surfaceIdsInTree(afterArchitect.regions.main.tree).length).toBeGreaterThan(0);
  });

  it("the Brief, takeovers and locked tabs never leave their window", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const lane = base.regions.main.activeSurfaceId!;
    expect(base.surfaces[lane]!.closePolicy).toBe("locked");
    expect(canTabLeaveWindow(base, lane)).toBe(false);
    const brief = openTab(base, { kind: "chat", title: "Brief", presentation: "inspector", sessionId: "b" }, ids).state;
    const inspector = Object.values(brief.surfaces).find((s) => s.presentation === "inspector");
    if (inspector) expect(canTabLeaveWindow(brief, inspector.id)).toBe(false);
  });

  it("an arriving tab keeps its surface id and lands in its kind's default pane", () => {
    const ids = createIdFactory();
    const source = openTab(createDefaultLayout(ids), chat("s-timber", "Timber"), ids).state;
    const architect = Object.values(source.surfaces).find((s) => s.sessionId === "s-timber")!;
    const sourceShell = openTab(source, localShellOpenInput({ cwd: "/repo", title: "Shell /repo" }), ids).state;
    const shell = Object.values(sourceShell.surfaces).find((s) => s.kind === "terminal")!;

    let target = createPopoutLayout(ids);
    const chatArrival = adoptTab(target, { ...surfaceOpenInputFromInstance(architect), surfaceId: architect.id }, ids, {
      replaceFiller: true,
    });
    expect(chatArrival.surfaceId).toBe(architect.id);
    target = chatArrival.state;
    const shellArrival = adoptTab(target, { ...surfaceOpenInputFromInstance(shell), surfaceId: shell.id }, ids, {
      replaceFiller: true,
    });
    expect(shellArrival.surfaceId).toBe(shell.id);
    target = shellArrival.state;
    // The pop-out's own panes: chat on top (its filler gone), the Shell in the bottom split.
    expect(leafTabIds(mainPaneLeaf(target)!)).toEqual([architect.id]);
    expect(leafTabIds(bottomPaneLeaf(target.regions.main.tree)!)).toEqual([shell.id]);
    expect(windowTabIds(target)).toEqual([architect.id, shell.id]);
    expect(Object.values(target.surfaces).some(isPristineFiller)).toBe(false);
  });

  it("the main window keeps its blank chat when tabs come back to it", () => {
    const ids = createIdFactory();
    const main = createDefaultLayout(ids);
    const blank = main.regions.main.activeSurfaceId!;
    const back = adoptTab(main, { ...chat("s-timber", "Timber"), surfaceId: "surface-timber" }, ids);
    expect(back.state.surfaces[blank]).toBeDefined();
    expect(back.surfaceId).toBe("surface-timber");
  });

  it("across windows, only a tab with the same subject matches; per-window static tabs never do", () => {
    const ids = createIdFactory();
    let state = openTab(createDefaultLayout(ids), chat("s-timber", "Timber"), ids).state;
    state = openTab(state, localShellOpenInput({ cwd: "/repo", title: "Shell /repo" }), ids).state;
    state = openTab(state, { kind: "files", title: "Files" }, ids).state;
    state = openTab(state, { kind: "browser", title: "Browser" }, ids).state;
    const architect = Object.values(state.surfaces).find((s) => s.sessionId === "s-timber")!;
    const shell = Object.values(state.surfaces).find((s) => s.kind === "terminal")!;
    const files = Object.values(state.surfaces).find((s) => s.kind === "files")!;
    const browser = Object.values(state.surfaces).find((s) => s.kind === "browser")!;

    expect(surfaceMatchesOpenInputInAnotherWindow(architect, chat("s-timber", "Timber"))).toBe(true);
    expect(surfaceMatchesOpenInputInAnotherWindow(architect, chat("s-bravo", "Bravo"))).toBe(false);
    expect(
      surfaceMatchesOpenInputInAnotherWindow(shell, localShellOpenInput({ cwd: "/repo", title: "Shell /repo" })),
    ).toBe(true);
    expect(surfaceMatchesOpenInputInAnotherWindow(files, { kind: "files", title: "Files" })).toBe(false);
    expect(surfaceMatchesOpenInputInAnotherWindow(browser, { kind: "browser", title: "Browser" })).toBe(false);
    // A blank chat has no identity.
    expect(surfaceMatchesOpenInputInAnotherWindow(architect, { kind: "chat", title: "New conversation" })).toBe(false);
  });

  it("a tab coming back tabs in beside main's shown chat instead of replacing it", () => {
    const ids = createIdFactory();
    const main = openTab(createDefaultLayout(ids), chat("s-indigo", "Indigo"), ids).state;
    const observer = main.regions.main.activeSurfaceId!;
    const back = adoptTab(main, { ...chat("s-timber", "Timber"), surfaceId: "surface-timber" }, ids);
    expect(back.state.surfaces[observer]).toBeDefined();
    expect(leafTabIds(mainPaneLeaf(back.state)!)).toEqual(expect.arrayContaining([observer, "surface-timber"]));
  });

  it("a Files tab popped out alone takes the pop-out's main seat (not its rail)", () => {
    const ids = createIdFactory();
    const arrival = adoptTab(createPopoutLayout(ids), { kind: "files", title: "Files", surfaceId: "surface-files" }, ids, {
      replaceFiller: true,
    });
    expect(arrival.surfaceId).toBe("surface-files");
    expect(leafTabIds(mainPaneLeaf(arrival.state)!)).toEqual(["surface-files"]);
    expect(arrival.state.regions.right.tree).toBeNull();
    expect(Object.values(arrival.state.surfaces).some(isPristineFiller)).toBe(false);
    expect(windowTabIds(arrival.state)).toEqual(["surface-files"]);
  });

  it("an in-window float may leave for an OS window and counts as one of the window's tabs", () => {
    const ids = createIdFactory();
    const opened = openTab(createDefaultLayout(ids), chat("s-timber", "Timber"), ids, { asTab: true });
    const floated = floatSurface(opened.state, opened.surfaceId, ids);
    expect(canTabLeaveWindow(floated, opened.surfaceId)).toBe(true);
    expect(windowTabIds(floated)).toContain(opened.surfaceId);
    const released = releaseTab(floated, opened.surfaceId, ids);
    expect(released.floating).toEqual([]);
    expect(released.surfaces[opened.surfaceId]).toBeUndefined();
  });
});
