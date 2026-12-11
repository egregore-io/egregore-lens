// T-910 story 1: panes, tabs and one instance per thing, in the work area.
// Placement follows the approved main-v3 mock-up: the top pane holds the chat
// and takes the Files tab, tickets and pages; the Browser tab and terminals go
// into the bottom split, created if absent; nothing opens to the right.
import { describe, expect, it } from "vitest";
import {
  closeRegion,
  createDefaultLayout,
  createIdFactory,
  findOpenTab,
  findSurfaceRegion,
  floatSurface,
  focusSurface,
  moveTab,
  openSurface,
  openTab,
  replaceRegionSurface,
  restoreRegion,
  surfaceIdsInTree,
  type IdFactory,
} from "../layoutReducer";
import {
  bottomPaneLeaf,
  DEFAULT_PANE_TARGET,
  leafHoldingSurface,
  leafTabIds,
  mainPaneLeaf,
  treeLeaves,
} from "../paneTabs";
import type { SurfaceOpenInput, TileSplit, WorkbenchLayoutState } from "../tiling";
import { markNavDriven } from "../../contracts/conformanceGate";

function mk(): { state: WorkbenchLayoutState; ids: IdFactory } {
  const ids = createIdFactory();
  return { state: createDefaultLayout(ids), ids };
}

const nexusChat = (target: string): SurfaceOpenInput => ({
  kind: "extension",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-conversation",
  title: target,
  chatBinding: {
    resolverId: "lens.nexus.conversation",
    target: { mode: "session", gatewayUrl: "ws://gw", agentId: `a-${target}`, sessionId: `s-${target}` },
  },
});
const ticket = (taskRef: string): SurfaceOpenInput => ({
  kind: "extension",
  extensionId: "lens.action-board",
  extensionSurfaceId: "action-board-task",
  title: taskRef,
  params: { taskRef },
  chatBinding: { resolverId: "lens.comments.task-thread", target: { taskRef } },
});
const page = (contributionId: string): SurfaceOpenInput => ({
  kind: "page",
  title: contributionId,
  params: { contributionId },
});
const terminal = (endpointId: string): SurfaceOpenInput => ({
  kind: "terminal",
  title: endpointId,
  terminalBinding: { endpoint: { providerId: "lens.plugins.test.terminal", endpointId } },
});

function mainTree(state: WorkbenchLayoutState) {
  return state.regions.main.tree!;
}

describe("the default placement table (main-v3)", () => {
  // T-910 railfix (Owner, 2026-12-10; replaces "puts chat, files, tickets, pages and plugin
  // views in the top pane; terminals and the browser in the bottom split; nothing right"):
  // the window's static Files and Browser tabs default to the right rail.
  it("puts chat, tickets, pages and plugin views in the top pane; terminals in the bottom split; Files and the Browser in the right rail; nothing to the right pane", () => {
    expect(DEFAULT_PANE_TARGET).toEqual({
      chat: "main",
      file: "rail",
      ticket: "main",
      page: "main",
      plugin: "main",
      terminal: "bottom",
      browser: "rail",
      other: "current",
    });
    expect(Object.values(DEFAULT_PANE_TARGET)).not.toContain("right");
  });

  it("railfix: an untargeted Files or Browser open lands in the right rail, never in the work area", () => {
    let { state, ids } = mk();
    const mainBefore = mainTree(state);
    const files = openTab(state, { kind: "files", title: "Editor" }, ids);
    state = files.state;
    const browser = openTab(state, { kind: "browser", title: "Browser" }, ids);
    state = browser.state;
    expect(mainTree(state)).toEqual(mainBefore);
    const rail = surfaceIdsInTree(state.regions.right.tree);
    expect(rail).toEqual(expect.arrayContaining([files.surfaceId, browser.surfaceId]));
    expect(state.regions.right.mode).toBe("open");
    // A second open is the same tab (one instance per thing), still in the rail.
    const again = openTab(state, { kind: "files", title: "Editor" }, ids);
    expect(again.jumped).toBe(true);
    expect(again.surfaceId).toBe(files.surfaceId);
    expect(Object.values(again.state.surfaces).filter((surface) => surface.kind === "files")).toHaveLength(1);
  });

  // T-910 r2 (Owner: "by default tabs don't show on main"): a chat, a ticket
  // and a page each replace main's one thing (was: each added a tab to the
  // chat's pane); the replaced thing leaves the layout. The Files tab, a
  // window's static tab, joins as a tab and stays.
  it("opens a chat, a ticket and a page in main, each replacing main's one thing; the Files tab joins and stays", () => {
    let { state, ids } = mk();
    const rootChat = state.regions.main.activeSurfaceId!;
    const chat = openTab(state, nexusChat("timber"), ids);
    state = chat.state;
    expect(leafTabIds(treeLeaves(mainTree(state))[0]!)).toEqual([chat.surfaceId]);
    expect(state.surfaces[rootChat]).toBeUndefined();
    // T-910 railfix: Files defaults to the rail; brought into main by name (as "Open as
    // tab in main" does), it joins as a tab and stays (was: the default open).
    const files = openTab(state, { kind: "files", title: "Editor" }, ids, { target: "main" });
    state = files.state;
    const task = openTab(state, ticket("T-1010"), ids);
    state = task.state;
    const board = openTab(state, page("action_board"), ids);
    state = board.state;

    const tree = mainTree(state);
    expect(tree.type).toBe("leaf");
    // The page took the place of the ticket, which had taken the chat's; the
    // Files tab, deliberately beside them, stays.
    expect(leafTabIds(treeLeaves(tree)[0]!)).toEqual([board.surfaceId, files.surfaceId]);
    expect(state.surfaces[chat.surfaceId]).toBeUndefined();
    expect(state.surfaces[task.surfaceId]).toBeUndefined();
    expect(state.regions.main.activeSurfaceId).toBe(board.surfaceId);
    expect(state.activeRegionId).toBe("main");
  });

  it("a named pane tabs in deliberately: main keeps both, and the new tab is marked", () => {
    let { state, ids } = mk();
    const chat = openTab(state, nexusChat("timber"), ids);
    state = chat.state;
    const files = openTab(state, { kind: "files", title: "Editor" }, ids, { target: "current" });
    state = files.state;
    expect(leafTabIds(treeLeaves(mainTree(state))[0]!)).toEqual([chat.surfaceId, files.surfaceId]);
    expect(state.surfaces[files.surfaceId]?.tabbedIn).toBe(true);
  });

  it("opens the Browser tab in a new bottom split that spans the whole work area, and the next terminal joins it", () => {
    let { state, ids } = mk();
    state = openTab(state, nexusChat("timber"), ids, { target: "right" }).state;
    const before = mainTree(state);
    expect(before.type).toBe("split");

    // T-910 railfix: the Browser defaults to the rail; named to the bottom split it
    // makes the same work-area-wide split (was: the default open).
    const browser = openTab(state, { kind: "browser", title: "Browser" }, ids, { target: "bottom" });
    state = browser.state;
    const root = mainTree(state) as TileSplit;
    expect(root.type).toBe("split");
    expect(root.direction).toBe("column");
    // The old tree (chat panes, side by side) is the top half, whole.
    expect(root.children[0]).toEqual(before);
    expect(bottomPaneLeaf(root)?.surfaceId).toBe(browser.surfaceId);

    const shell = openTab(state, terminal("main-shell"), ids);
    state = shell.state;
    const bottom = bottomPaneLeaf(mainTree(state))!;
    expect(leafTabIds(bottom)).toEqual([browser.surfaceId, shell.surfaceId]);
  });

  it("a chat opened from the bottom split still goes to the top (main) pane", () => {
    let { state, ids } = mk();
    const shell = openTab(state, terminal("timber-shell"), ids);
    state = focusSurface(shell.state, shell.surfaceId);
    const chat = openTab(state, nexusChat("bravo"), ids);
    state = chat.state;
    expect(leafHoldingSurface(mainTree(state), chat.surfaceId)?.id).toBe(mainPaneLeaf(state)?.id);
    expect(bottomPaneLeaf(mainTree(state))?.surfaceId).toBe(shell.surfaceId);
  });

  it("an opener may still name a target: right splits beside the current pane", () => {
    let { state, ids } = mk();
    const opened = openTab(state, page("agents"), ids, { target: "right" });
    state = opened.state;
    const root = mainTree(state) as TileSplit;
    expect(root.direction).toBe("row");
    expect(root.children[1]).toMatchObject({ type: "leaf", surfaceId: opened.surfaceId });
  });
});

describe("one instance per thing", () => {
  it("opening an open chat focuses its tab where it lives (another pane) and reports a jump, with no second tab", () => {
    let { state, ids } = mk();
    const architect = openTab(state, nexusChat("timber"), ids, { target: "right" });
    state = openTab(architect.state, nexusChat("bravo"), ids).state;
    const surfacesBefore = Object.keys(state.surfaces).length;

    const again = openTab(state, nexusChat("timber"), ids);
    expect(again.jumped).toBe(true);
    expect(again.surfaceId).toBe(architect.surfaceId);
    expect(Object.keys(again.state.surfaces)).toHaveLength(surfacesBefore);
    expect(again.state.activeSurfaceId).toBe(architect.surfaceId);
    expect(leafHoldingSurface(mainTree(again.state), architect.surfaceId)?.id).toBe(
      leafHoldingSurface(mainTree(state), architect.surfaceId)?.id,
    );
  });

  it("the window has one Files tab and one Browser tab: opening either again focuses it", () => {
    let { state, ids } = mk();
    const files = openTab(state, { kind: "files", title: "Editor" }, ids);
    const browser = openTab(files.state, { kind: "browser", title: "Browser" }, ids);
    state = focusSurface(browser.state, state.regions.main.activeSurfaceId!);
    const filesAgain = openTab(state, { kind: "files", title: "Editor", params: { filesMode: "edit" } }, ids);
    expect(filesAgain).toMatchObject({ jumped: true, surfaceId: files.surfaceId });
    const browserAgain = openTab(filesAgain.state, { kind: "browser", title: "Browser" }, ids);
    expect(browserAgain).toMatchObject({ jumped: true, surfaceId: browser.surfaceId });
    const kinds = Object.values(browserAgain.state.surfaces).map((s) => s.kind);
    expect(kinds.filter((k) => k === "files")).toHaveLength(1);
    expect(kinds.filter((k) => k === "browser")).toHaveLength(1);
  });

  it("finds the open thing in the right rail and in a float, and focuses it there", () => {
    let { state, ids } = mk();
    state = restoreRegion(state, "right", ids);
    const railTicket = openSurface(state, { ...ticket("T-7"), placement: "tab", regionAffinity: "right" }, ids);
    state = railTicket.state;
    const jump = openTab(state, ticket("T-7"), ids);
    expect(jump).toMatchObject({ jumped: true, surfaceId: railTicket.surfaceId });
    expect(findSurfaceRegion(jump.state, railTicket.surfaceId)).toBe("right");
    expect(jump.state.regions.right.activeSurfaceId).toBe(railTicket.surfaceId);

    const chat = openTab(jump.state, nexusChat("plank"), ids);
    const floated = floatSurface(chat.state, chat.surfaceId, ids);
    const again = openTab(floated, nexusChat("plank"), ids);
    expect(again).toMatchObject({ jumped: true, surfaceId: chat.surfaceId });
    expect(again.state.floating.map((overlay) => overlay.ref.surfaceId)).toContain(chat.surfaceId);
  });

  it("refreshes the caller context when a direct Files open floats the parked instance", () => {
    const { state, ids } = mk();
    const firstScope = { mode: "fixed", target: { kind: "egregore.session", id: "session-1" } } as const;
    const nextScope = { mode: "fixed", target: { kind: "egregore.session", id: "session-2" } } as const;
    const files = openTab(state, {
      kind: "files", title: "Files", contextScopeBinding: firstScope, params: { filesMode: "browse" },
    }, ids);
    const parked = closeRegion(files.state, "right");
    const result = openTab(parked, {
      kind: "files", title: "Editor", contextScopeBinding: nextScope, params: { filesMode: "edit" },
    }, ids, { rightRailLockedClosed: true });
    expect(result.surfaceId).toBe(files.surfaceId);
    expect(result.state.regions.right.mode).toBe("closed");
    expect(result.state.floating.map(({ ref }) => ref.surfaceId)).toContain(files.surfaceId);
    expect(result.state.surfaces[files.surfaceId]).toMatchObject({
      title: "Editor", contextScopeBinding: nextScope, params: { filesMode: "edit" },
    });
  });

  it("a jump refreshes the per-open bindings like any open (C8): the opener owns the context it passes", () => {
    let { state, ids } = mk();
    const scope = { mode: "fixed", target: { kind: "egregore.session", id: "session-1" } } as const;
    const browser = openTab(state, { kind: "browser", title: "Browser", contextScopeBinding: scope }, ids);
    state = browser.state;
    const again = openTab(state, { kind: "browser", title: "Browser" }, ids);
    expect(again).toMatchObject({ jumped: true, surfaceId: browser.surfaceId });
    expect(again.state.surfaces[browser.surfaceId]?.contextScopeBinding).toBeUndefined();
  });
});

// T-910 reuse: "the same thing" is the match every open already uses
// (surfaceMatchesOpenInput). These were the tabIdentity cases; the only rule
// story 1 adds to the matcher is that an app page is its contribution.
describe("findOpenTab (the existing open matcher)", () => {
  function withTab(input: SurfaceOpenInput) {
    const { state, ids } = mk();
    const opened = openTab(state, input, ids);
    return { state: opened.state, surfaceId: opened.surfaceId };
  }

  it("a chat is its binding", () => {
    const { state, surfaceId } = withTab(nexusChat("s-1"));
    expect(findOpenTab(state, nexusChat("s-1"))?.surface.id).toBe(surfaceId);
    expect(findOpenTab(state, nexusChat("s-2"))).toBeNull();
  });

  it("a native chat is its session, by id or egregore.session binding; a blank new chat matches nothing", () => {
    const { state, surfaceId } = withTab({ kind: "chat", title: "abc", sessionId: "abc" });
    expect(findOpenTab(state, { kind: "chat", sessionId: "abc" })?.surface.id).toBe(surfaceId);
    expect(
      findOpenTab(state, {
        kind: "chat",
        chatBinding: { resolverId: "egregore.session", target: { sessionId: "abc" } },
      })?.surface.id,
    ).toBe(surfaceId);
    expect(findOpenTab(state, { kind: "chat" })).toBeNull();
  });

  it("a ticket is its task, and its thread when named", () => {
    const { state, surfaceId } = withTab(ticket("T-1"));
    expect(findOpenTab(state, ticket("T-1"))?.surface.id).toBe(surfaceId);
    expect(findOpenTab(state, ticket("T-2"))).toBeNull();
    expect(
      findOpenTab(state, {
        ...ticket("T-1"),
        chatBinding: { resolverId: "lens.comments.task-thread", target: { taskRef: "T-1", threadRef: "TH-2" } },
      }),
    ).toBeNull();
  });

  it("Files and Browser are static: one of each per window, whatever their params", () => {
    const files = withTab({ kind: "files", title: "Editor", params: { filesMode: "browse" } });
    expect(findOpenTab(files.state, { kind: "files", params: { filesMode: "edit" } })?.surface.id).toBe(files.surfaceId);
    const browser = withTab({ kind: "browser", title: "Browser" });
    expect(findOpenTab(browser.state, { kind: "browser", params: { url: "https://a" } })?.surface.id).toBe(browser.surfaceId);
  });

  it("an app page is its contribution, plus the open's dedupe params", () => {
    const { state, surfaceId } = withTab({ ...page("agents"), params: { contributionId: "agents", tab: "a" } });
    expect(findOpenTab(state, page("agents"))?.surface.id).toBe(surfaceId);
    expect(findOpenTab(state, page("profiles"))).toBeNull();
    expect(
      findOpenTab(state, { ...page("agents"), params: { contributionId: "agents", tab: "b" }, dedupeParams: ["tab"] }),
    ).toBeNull();
  });

  it("a plugin view is its extension view plus the open's dedupe params", () => {
    const view = (doc: string): SurfaceOpenInput => ({
      kind: "extension", extensionId: "x", extensionSurfaceId: "y", title: doc, params: { doc }, dedupeParams: ["doc"],
    });
    const { state, surfaceId } = withTab(view("a"));
    expect(findOpenTab(state, view("a"))?.surface.id).toBe(surfaceId);
    expect(findOpenTab(state, view("b"))).toBeNull();
    expect(findOpenTab(state, { ...view("a"), extensionSurfaceId: "z" })).toBeNull();
  });

  it("a terminal is its endpoint", () => {
    const { state, surfaceId } = withTab(terminal("1"));
    expect(findOpenTab(state, terminal("1"))?.surface.id).toBe(surfaceId);
    expect(findOpenTab(state, terminal("2"))).toBeNull();
  });

  it("finds it in the rail, in a float (not for a history restore), and in a closed rail's kept tree", () => {
    let { state, ids } = mk();
    state = restoreRegion(state, "right", ids);
    const rail = openSurface(state, { ...nexusChat("s-9"), placement: "tab", regionAffinity: "right" }, ids);
    state = rail.state;
    expect(findOpenTab(state, nexusChat("s-9"))).toMatchObject({ placement: "tiled", regionId: "right" });

    const chat = openTab(state, nexusChat("s-3"), ids);
    const floated = floatSurface(chat.state, chat.surfaceId, ids);
    expect(findOpenTab(floated, nexusChat("s-3"))).toMatchObject({ placement: "floating" });
    expect(findOpenTab(floated, { ...nexusChat("s-3"), ignoreFloatingMatch: true })).toBeNull();
  });
});

describe("replaceRegionSurface(main) in the work area (old: collapsed main to one leaf)", () => {
  // T-910 r2: a page opened through replaceRegionSurface("main") replaces
  // main's one thing (was: added a tab beside it). r2.1: in a tabbed main
  // that is the tab being shown; the set's other tabs stay, and the page
  // takes over the slot's deliberate mark.
  it("opens a page in place of main's shown tab, keeping the set's other tabs", () => {
    let { state, ids } = mk();
    const chat = openTab(state, nexusChat("timber"), ids);
    state = chat.state;
    const deliberate = openTab(state, nexusChat("bravo"), ids, { target: "current" });
    state = deliberate.state;
    const replaced = replaceRegionSurface(
      state,
      "main",
      { ...page("agents"), navProvenance: markNavDriven("to") },
      ids,
    );
    expect(replaced.state.surfaces[deliberate.surfaceId]).toBeUndefined();
    expect(leafTabIds(treeLeaves(mainTree(replaced.state))[0]!)).toEqual([chat.surfaceId, replaced.surfaceId]);
    expect(replaced.state.regions.main.activeSurfaceId).toBe(replaced.surfaceId);
    expect(replaced.state.surfaces[replaced.surfaceId]?.tabbedIn).toBe(true);
  });

  it("still lets a takeover (exclusive claim) replace the whole region", () => {
    let { state, ids } = mk();
    state = openTab(state, nexusChat("timber"), ids).state;
    const takeover = replaceRegionSurface(
      state,
      "main",
      {
        kind: "settings",
        regionClaim: "exclusive",
        navProvenance: markNavDriven("to"),
        exit: { kind: "close-surface", surfaceId: "settings-1" },
        surfaceId: "settings-1",
      },
      ids,
    );
    expect(mainTree(takeover.state)).toMatchObject({ type: "leaf", surfaceId: takeover.surfaceId });
  });

  it("keeps the navigation gate: an open into main with no navigation provenance fails", () => {
    const { state, ids } = mk();
    expect(() => replaceRegionSurface(state, "main", page("agents"), ids)).toThrow(/bypassed navigation/);
  });
});

describe("moveTab (drag a tab to a strip or a pane edge)", () => {
  it("reorders tabs inside one pane", () => {
    let { state, ids } = mk();
    const root = state.regions.main.activeSurfaceId!;
    // T-910 r2: tabs in main are tabbed in deliberately (a named pane).
    const a = openTab(state, page("a"), ids, { target: "current" });
    const b = openTab(a.state, page("b"), ids, { target: "current" });
    state = b.state;
    const leaf = treeLeaves(mainTree(state))[0]!;
    state = moveTab(state, b.surfaceId, { kind: "tab", leafId: leaf.id, index: 0 }, ids);
    expect(leafTabIds(treeLeaves(mainTree(state))[0]!)).toEqual([b.surfaceId, root, a.surfaceId]);
  });

  it("splits a pane when a tab is dropped on its edge, keeping the same surface (state moves with it)", () => {
    let { state, ids } = mk();
    // T-910 r2: tabbed in beside the root chat (a named pane), so it can be
    // split off its pane.
    const chat = openTab(state, nexusChat("timber"), ids, { target: "current" });
    state = chat.state;
    const surfaceBefore = state.surfaces[chat.surfaceId];
    const leaf = treeLeaves(mainTree(state))[0]!;
    state = moveTab(state, chat.surfaceId, { kind: "split", leafId: leaf.id, edge: "right" }, ids);
    const root = mainTree(state) as TileSplit;
    expect(root).toMatchObject({ type: "split", direction: "row" });
    expect(root.children[1]).toMatchObject({ type: "leaf", surfaceId: chat.surfaceId });
    expect(state.surfaces[chat.surfaceId]).toEqual(surfaceBefore);
    expect(state.activeSurfaceId).toBe(chat.surfaceId);
  });

  it("moves a tab to another pane's strip; an emptied pane closes", () => {
    let { state, ids } = mk();
    const side = openTab(state, page("agents"), ids, { target: "right" });
    state = side.state;
    const mainLeaf = mainPaneLeaf(state)!;
    state = moveTab(state, side.surfaceId, { kind: "tab", leafId: mainLeaf.id }, ids);
    expect(mainTree(state).type).toBe("leaf");
    expect(leafTabIds(treeLeaves(mainTree(state))[0]!)).toContain(side.surfaceId);
  });

  it("takes a tab out of the right rail into a pane", () => {
    let { state, ids } = mk();
    state = restoreRegion(state, "right", ids);
    const rail = openSurface(state, { ...ticket("T-9"), placement: "tab", regionAffinity: "right" }, ids);
    state = rail.state;
    const leaf = treeLeaves(mainTree(state))[0]!;
    state = moveTab(state, rail.surfaceId, { kind: "tab", leafId: leaf.id }, ids);
    expect(findSurfaceRegion(state, rail.surfaceId)).toBe("main");
    expect(state.surfaces[rail.surfaceId]?.regionAffinity).toBe("main");
  });

  it("refuses: splitting a pane by its only tab, moving the Brief (inspector), moving into a missing pane", () => {
    let { state, ids } = mk();
    const only = state.regions.main.activeSurfaceId!;
    const leaf = treeLeaves(mainTree(state))[0]!;
    expect(moveTab(state, only, { kind: "split", leafId: leaf.id, edge: "bottom" }, ids)).toBe(state);
    expect(moveTab(state, only, { kind: "tab", leafId: "no-such-leaf" }, ids)).toBe(state);

    state = restoreRegion(state, "right", ids);
    const brief = openSurface(
      state,
      { kind: "page", presentation: "inspector", regionAffinity: "right", placement: "tab", params: { contributionId: "session_brief" } },
      ids,
    );
    expect(moveTab(brief.state, brief.surfaceId, { kind: "tab", leafId: leaf.id }, ids)).toBe(brief.state);
  });
});
