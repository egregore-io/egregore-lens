import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => {
  const invokeBackend = vi.fn(async (command: string, args: Record<string, unknown>) => ({
    command,
    args,
  }));
  return {
    hasBackendBridge: vi.fn(() => true),
    hasElectronBridge: vi.fn(() => false),
    isTauriRuntime: vi.fn(() => false),
    invokeBackend,
    invokeBackendWithDevFallback: vi.fn(
      async (options: { command: string; args?: Record<string, unknown> }) =>
        invokeBackend(options.command, options.args ?? {}),
    ),
    withTimeout: vi.fn((promise: Promise<unknown>) => promise),
  };
});

import { invokeBackend } from "../transports/nativeBackend";
import { createTauriPythonRuntime } from "./tauriPythonRuntime";
import {
  createActionItem,
  createActionTrack,
  deleteActionTrack,
  listActionTracks,
  lookupRef,
  reorderActionTracks,
  updateActionItem,
  updateActionTrack,
  type ActionTrack,
  type PersistedActionItem,
} from "./tauriDomains";

const track: ActionTrack = {
  id: "track-1",
  ref: "TR-1",
  project_id: "project-1",
  name: "Daemon",
  summary: "",
  position: 0,
  state: "active",
  created_at: 1,
  updated_at: 1,
};

describe("action board runtime domain: tracks", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("sends track commands with exact snake_case arguments", async () => {
    await listActionTracks();
    await listActionTracks("project-1");
    await createActionTrack("project-1", { name: "Daemon" });
    await createActionTrack("project-1", { name: "SDK hooks", summary: "Kernel\nsplit" });
    await updateActionTrack("track-1", { name: "Renamed" });
    await updateActionTrack("track-1", { summary: "", state: "archived" });
    await reorderActionTracks("project-1", ["track-2", "track-1"]);
    await deleteActionTrack("track-1");

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.action_tracks_list", {}],
      ["projects.action_tracks_list", { project_id: "project-1" }],
      ["projects.action_track_create", { project_id: "project-1", name: "Daemon" }],
      [
        "projects.action_track_create",
        { project_id: "project-1", name: "SDK hooks", summary: "Kernel\nsplit" },
      ],
      ["projects.action_track_update", { id: "track-1", name: "Renamed" }],
      ["projects.action_track_update", { id: "track-1", summary: "", state: "archived" }],
      [
        "projects.action_tracks_reorder",
        { project_id: "project-1", track_ids: ["track-2", "track-1"] },
      ],
      ["projects.action_track_delete", { id: "track-1" }],
    ]);
  });

  it("normalises track list results to an array", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce({ tracks: [track] });
    await expect(listActionTracks("project-1")).resolves.toStrictEqual({ tracks: [track] });

    vi.mocked(invokeBackend).mockResolvedValueOnce({});
    await expect(listActionTracks("project-1")).resolves.toStrictEqual({ tracks: [] });

    vi.mocked(invokeBackend).mockResolvedValueOnce(null);
    await expect(reorderActionTracks("project-1", [])).resolves.toStrictEqual({ tracks: [] });
  });

  it("returns created, updated and deleted track records as given", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce(track);
    await expect(createActionTrack("project-1", { name: "Daemon" })).resolves.toBe(track);

    const receipt = { id: "track-1", project_id: "project-1", cleared_task_count: 2 };
    vi.mocked(invokeBackend).mockResolvedValueOnce(receipt);
    await expect(deleteActionTrack("track-1")).resolves.toBe(receipt);
  });

  it("carries a task's trackId through create and update unchanged", async () => {
    const item = {
      id: "item-1",
      title: "Ship",
      egregoreProjectId: "project-1",
      trackId: "track-1",
    } as PersistedActionItem;

    await createActionItem(item);
    await updateActionItem("item-1", { trackId: null });
    await updateActionItem("item-1", { egregoreProjectId: "project-2", trackId: "track-9" });

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.action_item_create", { item }],
      ["projects.action_item_update", { id: "item-1", patch: { trackId: null } }],
      [
        "projects.action_item_update",
        { id: "item-1", patch: { egregoreProjectId: "project-2", trackId: "track-9" } },
      ],
    ]);
  });

  it("routes the runtime contract's track methods to the track wires", async () => {
    const runtime = createTauriPythonRuntime();

    await runtime.actionItems.listTracks("project-1");
    await runtime.actionItems.createTrack("project-1", { name: "Daemon" });
    await runtime.actionItems.updateTrack("track-1", { state: "archived" });
    await runtime.actionItems.reorderTracks("project-1", ["track-1"]);
    await runtime.actionItems.deleteTrack("track-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.action_tracks_list",
      "projects.action_track_create",
      "projects.action_track_update",
      "projects.action_tracks_reorder",
      "projects.action_track_delete",
    ]);
  });
});

describe("display alias lookup", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("sends the alias exactly and returns the record", async () => {
    const found = { ref: "TR-1", kind: "track", task: null, track };
    vi.mocked(invokeBackend).mockResolvedValueOnce(found);

    await expect(lookupRef("TR-1")).resolves.toBe(found);
    await lookupRef(" T-12 ");

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.ref_lookup", { ref: "TR-1" }],
      ["projects.ref_lookup", { ref: " T-12 " }],
    ]);
  });

  it("routes the projects runtime lookupRef to the lookup wire", async () => {
    await createTauriPythonRuntime().projects.lookupRef("T-1");
    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual(["projects.ref_lookup"]);
  });
});
