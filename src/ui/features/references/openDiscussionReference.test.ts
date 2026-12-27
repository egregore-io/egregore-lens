import { beforeEach, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import {
  createDefaultLayout, createIdFactory, floatSurface, focusFloatingSurface, maximizeSurface,
  openSurface as openLayoutSurface, updateSurfaceParams,
} from "@/ui/workbench/protocol/layoutReducer";
import type { SurfaceOpenInput } from "@/ui/workbench/protocol/tiling";
import { goToSource } from "./chips/referenceSource";

const { resolve, openTask, openFile, build, reselect } = vi.hoisted(() => ({
  openFile: vi.fn(),
  resolve: vi.fn(), openTask: vi.fn(), build: vi.fn(), reselect: vi.fn(),
}));
vi.mock("./chips/discussionReference", () => ({
  loadDiscussionReference: resolve,
  isCurrentDiscussion: () => true,
  discussionRuntime: () => null,
}));
vi.mock("@/plugin/taskDiscussionSideOpen", () => ({ openTaskDiscussionSide: openTask, requestDiscussionReselection: reselect }));
vi.mock("@/ui/workbench/routing/openChatFile", () => ({ openChatFileInRail: openFile }));
vi.mock("@/stores/extensions/extensionStore", () => ({ buildExtensionSurfaceOpenInputs: build }));

const openSurface = vi.fn();
const layout = { openSurface, state: { floating: [], maximized: null, surfaces: {} } } as unknown as LayoutPort;
const written = "TH-194";

beforeEach(() => {
  vi.resetAllMocks();
});

it("opens the ticket discussion with the exact thread bound to its side tab", async () => {
  resolve.mockResolvedValue({ ownerKind: "task", ownerRef: "T-355", threadRef: written });
  expect(await goToSource({ kind: "discussion", written }, { layout })).toBe(true);
  expect(resolve).toHaveBeenCalledWith(written, null, undefined, { fresh: true });
  expect(openTask).toHaveBeenCalledWith(layout, "lens.action-board", "action-board-task", {
    taskRef: "T-355", threadRef: written,
  });
});

it("opens the decision discussion surface with both durable aliases", async () => {
  resolve.mockResolvedValue({ ownerKind: "decision", ownerRef: "D-8", threadRef: written });
  const input = { surfaceId: "decision-tab", regionAffinity: "right" };
  build.mockReturnValue([input]);
  openSurface.mockReturnValue(input.surfaceId);
  expect(await goToSource({ kind: "discussion", written: "D-8/TH-194" }, { layout })).toBe(true);
  expect(build).toHaveBeenCalledWith({
    extensionId: "lens.action-board", surfaceId: "action-board-decision",
    params: { decisionRef: "D-8", threadRef: written },
  });
  expect(openSurface).toHaveBeenCalledWith(input);
});

it("opens a file's discussion beside the file, and nothing for a kind that nobody opens", async () => {
  resolve.mockResolvedValue({ ownerKind: "file", ownerRef: "/work/plan.md", threadRef: written });
  openFile.mockReturnValue(true);
  expect(await goToSource({ kind: "discussion", written }, { layout })).toBe(true);
  expect(openFile).toHaveBeenCalledWith("/work/plan.md", { commentThreadRef: written });
  resolve.mockResolvedValue({ ownerKind: "file_range", ownerRef: "plan.md", threadRef: written });
  expect(await goToSource({ kind: "discussion", written }, { layout })).toBe(false);
  expect(openTask).not.toHaveBeenCalled();
});

it("rechecks the owner on click and leaves the current view in place when the reference no longer resolves", async () => {
  resolve.mockResolvedValue(null);
  expect(await goToSource({ kind: "discussion", written }, { layout })).toBe(false);
  expect(resolve).toHaveBeenCalledWith(written, null, undefined, { fresh: true });
  expect(openTask).not.toHaveBeenCalled();
  expect(openSurface).not.toHaveBeenCalled();
});

it("does not retarget a rendered bare alias when a new lookup returns a different thread", async () => {
  const displayed = {
    ownerKind: "task" as const, ownerId: "ticket", ownerRef: "T-355", ownerTitle: "Fix",
    threadRef: written, threadId: "first", projectId: null, threadTitle: null,
  };
  resolve.mockResolvedValue({ ...displayed, threadId: "other" });
  expect(await goToSource({ kind: "discussion", written, expected: displayed }, { layout })).toBe(false);
  expect(openTask).not.toHaveBeenCalled();
});


it.each(["main", "right"] as const)("reveals both requested threads above a maximized %s chat", async (region) => {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const source = region === "main"
    ? { state, surfaceId: state.regions.main.activeSurfaceId! }
    : openLayoutSurface(state, { kind: "chat", regionAffinity: region, title: "Source" }, ids);
  state = maximizeSurface(source.state, source.surfaceId);
  const port = {
    get state() { return state; },
    openSurface(input: SurfaceOpenInput) {
      const opened = openLayoutSurface(state, input, ids);
      state = opened.state;
      return opened.surfaceId;
    },
    floatSurface(id: string) { state = floatSurface(state, id, ids); },
    maximizeSurface(id: string) { state = maximizeSurface(state, id); },
    focusFloatingSurface(id: string) { state = focusFloatingSurface(state, id); },
    updateSurfaceParams(id: string, params: Record<string, unknown>) { state = updateSurfaceParams(state, id, params); },
  } as LayoutPort;
  build.mockImplementation(({ params }) => [{
    kind: "extension", title: "Decision", surfaceId: "decision-tab", extensionId: "lens.action-board",
    extensionSurfaceId: "action-board-decision", regionAffinity: "right", regionClaim: "shared", params,
  }]);
  for (const threadRef of ["TH-3", "TH-4", "TH-4"]) {
    resolve.mockResolvedValue({ ownerKind: "decision", ownerRef: "D-1", threadRef });
    expect(await goToSource({ kind: "discussion", written: `D-1/${threadRef}` }, { layout: port })).toBe(true);
    expect(state.floating.map(overlay => overlay.ref.surfaceId)).toEqual(["decision-tab"]);
    expect(state.maximized?.surfaceId).toBe(source.surfaceId);
    expect(state.activeSurfaceId).toBe("decision-tab");
    expect(state.surfaces["decision-tab"].params).toEqual({ decisionRef: "D-1", threadRef });
  }
  expect(reselect).toHaveBeenCalledTimes(1);
  expect(reselect).toHaveBeenCalledWith(port, "decision-tab");
});

it.each([
  ["decision", "decision"], ["task", "task"], ["task", "decision"], ["decision", "task"],
])("a late %s click cannot replace a newer %s discussion", async (first, last) => {
  const target = (ownerKind: string, threadRef: string) => ({
    ownerKind, ownerRef: ownerKind === "task" ? "T-1" : "D-1", threadRef,
  });
  let finish!: (value: ReturnType<typeof target>) => void;
  resolve.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  resolve.mockResolvedValueOnce(target(last, "TH-4"));
  build.mockReturnValue([{ surfaceId: "decision-tab", regionAffinity: "right" }]);
  openSurface.mockReturnValue("decision-tab");

  const older = goToSource({ kind: "discussion", written: "TH-3" }, { layout });
  // Updating the layout store creates a fresh context value with the same command methods.
  const newer = goToSource({ kind: "discussion", written: "TH-4" }, { layout: { ...layout } });
  expect(await newer).toBe(true);
  finish(target(first, "TH-3"));
  expect(await older).toBe(false);
  expect(openTask).toHaveBeenCalledTimes(last === "task" ? 1 : 0);
  expect(openSurface).toHaveBeenCalledTimes(last === "decision" ? 1 : 0);
});

it("reactivates the composer when the same decision address is reopened in its tab", async () => {
  const params = { decisionRef: "D-1", threadRef: "TH-3" };
  const port = { ...layout, state: { ...layout.state, surfaces: { "decision-tab": { params } } } } as unknown as LayoutPort;
  resolve.mockResolvedValue({ ownerKind: "decision", ownerRef: "D-1", threadRef: "TH-3" });
  build.mockReturnValue([{ surfaceId: "decision-tab", regionAffinity: "right", params }]);
  openSurface.mockReturnValue("decision-tab");
  expect(await goToSource({ kind: "discussion", written: "D-1/TH-3" }, { layout: port })).toBe(true);
  expect(reselect).toHaveBeenCalledWith(port, "decision-tab");
});
