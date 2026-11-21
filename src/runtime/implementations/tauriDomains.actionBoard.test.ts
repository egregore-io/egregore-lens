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
  appendActionItemThreadEntry,
  closeActionItemThread,
  createActionItem,
  createActionTrack,
  deleteActionItem,
  deleteActionTrack,
  listActionItemThreadEntries,
  listActionItemThreads,
  listActionTracks,
  openActionItemThread,
  reopenActionItemThread,
  reorderActionTracks,
  updateActionItem,
  updateActionTrack,
  type ActionItemThreadEntry,
  type ActionTrack,
  type PersistedActionItem,
} from "./tauriDomains";

const track: ActionTrack = {
  id: "track-1",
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

const entry: ActionItemThreadEntry = {
  id: "entry-1",
  thread_id: "thread-1",
  number: 1,
  kind: "ask",
  author: { type: "user", id: "user", label: "User" },
  source: "local_user",
  relay: null,
  body: "Please review",
  created_at: 1,
  delivery: {
    id: "receipt-1",
    entry_id: "entry-1",
    state: "accepted_by_bus",
    target: { agentId: "paul" },
    provider_id: "lens.nexus",
    message_id: "m-1",
    detail: "",
    recorded_at: 2,
  },
};

describe("action board runtime domain: comment threads", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("sends thread commands with exact snake_case arguments", async () => {
    await listActionItemThreads("item-1");
    await listActionItemThreads("item-1", { entry_limit: 5, thread_limit: 2, threads_before: 4 });
    await listActionItemThreadEntries("thread-1");
    await listActionItemThreadEntries("thread-1", { before: 5, limit: 10 });
    await openActionItemThread("item-1");
    await openActionItemThread("item-1", "Release checklist");
    await appendActionItemThreadEntry("thread-1", { kind: "note", body: "Line one\nline two" });
    await appendActionItemThreadEntry("thread-1", {
      kind: "ask",
      body: "Can you check?",
      author: { id: "earl", label: "Earl" },
    });
    await closeActionItemThread("thread-1");
    await reopenActionItemThread("thread-1");

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.action_item_threads_list", { task_id: "item-1" }],
      [
        "projects.action_item_threads_list",
        { task_id: "item-1", entry_limit: 5, thread_limit: 2, threads_before: 4 },
      ],
      ["projects.action_item_thread_entries_list", { thread_id: "thread-1" }],
      ["projects.action_item_thread_entries_list", { thread_id: "thread-1", before: 5, limit: 10 }],
      ["projects.action_item_thread_open", { task_id: "item-1" }],
      ["projects.action_item_thread_open", { task_id: "item-1", title: "Release checklist" }],
      [
        "projects.action_item_thread_append",
        { thread_id: "thread-1", kind: "note", body: "Line one\nline two" },
      ],
      [
        "projects.action_item_thread_append",
        {
          thread_id: "thread-1",
          kind: "ask",
          body: "Can you check?",
          author: { id: "earl", label: "Earl" },
        },
      ],
      ["projects.action_item_thread_close", { thread_id: "thread-1" }],
      ["projects.action_item_thread_reopen", { thread_id: "thread-1" }],
    ]);
  });

  it("normalises thread and entry list results", async () => {
    const page = { thread: { id: "thread-1" }, entries: [entry], entries_before: null };
    vi.mocked(invokeBackend).mockResolvedValueOnce({
      task_id: "item-1",
      threads: [page],
      threads_before: 3,
    });
    await expect(listActionItemThreads("item-1")).resolves.toStrictEqual({
      task_id: "item-1",
      threads: [page],
      threads_before: 3,
    });

    vi.mocked(invokeBackend).mockResolvedValueOnce({});
    await expect(listActionItemThreads("item-1")).resolves.toStrictEqual({
      task_id: "item-1",
      threads: [],
      threads_before: null,
    });

    vi.mocked(invokeBackend).mockResolvedValueOnce({ thread_id: "thread-1", entries: [entry], before: 2 });
    await expect(listActionItemThreadEntries("thread-1")).resolves.toStrictEqual({
      thread_id: "thread-1",
      entries: [entry],
      before: 2,
    });

    vi.mocked(invokeBackend).mockResolvedValueOnce(null);
    await expect(listActionItemThreadEntries("thread-1")).resolves.toStrictEqual({
      thread_id: "thread-1",
      entries: [],
      before: null,
    });
  });

  it("only asks to delete threads with an item when told to", async () => {
    await deleteActionItem("item-1");
    await deleteActionItem("item-1", { delete_threads: true });

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.action_item_delete", { id: "item-1" }],
      ["projects.action_item_delete", { id: "item-1", delete_threads: true }],
    ]);
  });

  it("routes the runtime contract's thread methods to the thread wires", async () => {
    const runtime = createTauriPythonRuntime();

    await runtime.actionItems.listThreads("item-1");
    await runtime.actionItems.listThreadEntries("thread-1");
    await runtime.actionItems.openThread("item-1");
    await runtime.actionItems.appendThreadEntry("thread-1", { kind: "system", body: "Closed" });
    await runtime.actionItems.closeThread("thread-1");
    await runtime.actionItems.reopenThread("thread-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.action_item_threads_list",
      "projects.action_item_thread_entries_list",
      "projects.action_item_thread_open",
      "projects.action_item_thread_append",
      "projects.action_item_thread_close",
      "projects.action_item_thread_reopen",
    ]);
  });
});
