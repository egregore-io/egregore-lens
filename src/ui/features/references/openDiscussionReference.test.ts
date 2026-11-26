import { beforeEach, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { goToSource } from "./chips/referenceSource";

const { resolve, openTask, build } = vi.hoisted(() => ({
  resolve: vi.fn(), openTask: vi.fn(), build: vi.fn(),
}));
vi.mock("./chips/discussionReference", () => ({ loadDiscussionReference: resolve, isCurrentDiscussion: () => true }));
vi.mock("@/plugin/taskDiscussionSideOpen", () => ({ openTaskDiscussionSide: openTask }));
vi.mock("@/stores/extensions/extensionStore", () => ({ buildExtensionSurfaceOpenInputs: build }));

const openSurface = vi.fn();
const layout = { openSurface } as unknown as LayoutPort;
const written = "TH-194";

beforeEach(() => {
  vi.resetAllMocks();
});

it("opens the ticket discussion with the exact thread bound to its side tab", async () => {
  resolve.mockResolvedValue({ ownerKind: "task", ownerRef: "T-355", threadRef: written });
  expect(await goToSource({ kind: "discussion", written }, { layout })).toBe(true);
  expect(resolve).toHaveBeenCalledWith(written);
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

it("rechecks the owner on click and leaves the current view in place when the reference no longer resolves", async () => {
  resolve.mockResolvedValue(null);
  expect(await goToSource({ kind: "discussion", written }, { layout })).toBe(false);
  expect(resolve).toHaveBeenCalledWith(written);
  expect(openTask).not.toHaveBeenCalled();
  expect(openSurface).not.toHaveBeenCalled();
});

it("does not retarget a rendered bare alias when a new lookup returns a different thread", async () => {
  const displayed = {
    ownerKind: "task" as const, ownerId: "ticket", ownerRef: "T-355", ownerTitle: "Fix",
    threadRef: written, threadId: "first", projectId: null, threadTitle: null, entryCount: 1,
  };
  resolve.mockResolvedValue({ ...displayed, threadId: "other" });
  expect(await goToSource({ kind: "discussion", written, expected: displayed }, { layout })).toBe(false);
  expect(openTask).not.toHaveBeenCalled();
});
