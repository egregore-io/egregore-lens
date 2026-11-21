// @vitest-environment jsdom
// Action Board tracks through the REAL path: the store's track cache and
// writers, the real `actionItems` track bindings, the AG-UI decoder and the
// global bridge. The fake is the backend behind `window.lensElectron`, which
// mirrors action_tracks.py (per-project order, atomic reorder, delete clears
// the track's tasks) and emits `action_items_changed` `{kind: "track"}`.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import {
  createActionBoardTrack,
  deleteActionBoardTrack,
  readActionBoardItems,
  readActionBoardTracks,
  readActionBoardTracksStatus,
  refreshActionBoardItems,
  refreshActionBoardTracks,
  reorderActionBoardTracks,
  subscribeActionBoardItems,
  updateActionBoardTrack,
  useActionBoardTracks,
} from "@/ui/extensions/action-board/actionBoardStore";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
} from "./__tests__/fakeActionItemsBackend";

const backend = createFakeActionItemsBackend();
const source = domainActionItemsRuntime();

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function TrackNames({ projectId }: { projectId: string }) {
  const { tracks } = useActionBoardTracks();
  return (
    <ul aria-label={`tracks of ${projectId}`}>
      {tracks
        .filter((track) => track.project_id === projectId)
        .sort((a, b) => a.position - b.position)
        .map((track) => (
          <li key={track.id}>{`${track.name}:${track.state}`}</li>
        ))}
    </ul>
  );
}

function names(projectId: string) {
  return Array.from(
    screen.getByRole("list", { name: `tracks of ${projectId}` }).querySelectorAll("li"),
  ).map((node) => node.textContent);
}

function ItemsSubscriber() {
  const [, setCount] = useState(0);
  useEffect(() => subscribeActionBoardItems(() => setCount((count) => count + 1)), []);
  return null;
}

function item(id: string, patch: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    title: id,
    egregoreProjectId: "p1",
    project: "Project One",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
    metadata: {},
  } as PersistedActionItem;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime() }));
});

afterEach(async () => {
  backend.releaseHeldTracks();
  backend.releaseHeld();
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Action Board track store", () => {
  it("lists every project's tracks in order and follows another writer's change", async () => {
    backend.seedTrack({ project_id: "p1", name: "Design" });
    backend.seedTrack({ project_id: "p1", name: "Build" });
    backend.seedTrack({ project_id: "p2", name: "Elsewhere" });
    render(
      <Bridge>
        <TrackNames projectId="p1" />
        <TrackNames projectId="p2" />
      </Bridge>,
    );
    await waitFor(() => expect(names("p1")).toEqual(["Design:active", "Build:active"]));
    expect(names("p2")).toEqual(["Elsewhere:active"]);

    // Another surface writes straight to the backend; only its frame tells us.
    await act(async () => {
      await domain.createActionTrack("p1", { name: "Ship" });
    });
    await waitFor(() => expect(names("p1")).toEqual(["Design:active", "Build:active", "Ship:active"]));
    expect(backend.state.calls.filter((call) => call.command === "projects.action_tracks_list")[0].args).toEqual({});
  });

  it("creates, renames, summarises, archives and reorders through the store, cache first", async () => {
    render(<TrackNames projectId="p1" />);
    await flush();
    backend.state.holdTracks = true;

    let design = await createActionBoardTrack(source, "p1", { name: "Design" });
    const build = await createActionBoardTrack(source, "p1", { name: "Build", summary: "Make it" });
    await flush();
    expect(names("p1")).toEqual(["Design:active", "Build:active"]);

    design = await updateActionBoardTrack(source, design.id, { name: "Shape", summary: "Why and what" });
    await updateActionBoardTrack(source, build.id, { state: "archived" });
    await flush();
    expect(names("p1")).toEqual(["Shape:active", "Build:archived"]);
    expect(readActionBoardTracks().find((track) => track.id === design.id)?.summary).toBe("Why and what");

    await reorderActionBoardTracks(source, "p1", [build.id, design.id]);
    await flush();
    expect(names("p1")).toEqual(["Build:archived", "Shape:active"]);

    const wire = backend.state.calls
      .filter(
        (call) =>
          call.command.startsWith("projects.action_track") &&
          call.command !== "projects.action_tracks_list",
      )
      .map((call) => [call.command, call.args]);
    expect(wire).toEqual([
      ["projects.action_track_create", { project_id: "p1", name: "Design" }],
      ["projects.action_track_create", { project_id: "p1", name: "Build", summary: "Make it" }],
      ["projects.action_track_update", { id: design.id, name: "Shape", summary: "Why and what" }],
      ["projects.action_track_update", { id: build.id, state: "archived" }],
      ["projects.action_tracks_reorder", { project_id: "p1", track_ids: [build.id, design.id] }],
    ]);
  });

  it("rejects with the backend's refusal and leaves the cache as it was", async () => {
    const one = backend.seedTrack({ project_id: "p1", name: "One" });
    backend.seedTrack({ project_id: "p1", name: "Two" });
    render(<TrackNames projectId="p1" />);
    await waitFor(() => expect(names("p1")).toEqual(["One:active", "Two:active"]));

    await expect(reorderActionBoardTracks(source, "p1", [one.id])).rejects.toThrow(
      "track_ids must list every track of the project exactly once",
    );
    await expect(updateActionBoardTrack(source, one.id, { name: "   " })).rejects.toThrow(
      "track name cannot be empty",
    );
    expect(names("p1")).toEqual(["One:active", "Two:active"]);
  });

  it("deletes a track, reports the cleared count and leaves its tasks in the project without a track", async () => {
    const design = backend.seedTrack({ project_id: "p1", name: "Design" });
    const other = backend.seedTrack({ project_id: "p1", name: "Other" });
    backend.table.set("a1", item("a1", { trackId: design.id }));
    backend.table.set("a2", item("a2", { trackId: design.id }));
    backend.table.set("a3", item("a3", { trackId: other.id }));
    render(
      <Bridge>
        <ItemsSubscriber />
        <TrackNames projectId="p1" />
      </Bridge>,
    );
    await waitFor(() => expect(names("p1")).toEqual(["Design:active", "Other:active"]));
    await act(async () => {
      await refreshActionBoardItems();
    });

    let result: Awaited<ReturnType<typeof deleteActionBoardTrack>> | undefined;
    await act(async () => {
      result = await deleteActionBoardTrack(source, design.id);
    });
    expect(result).toEqual({ id: design.id, project_id: "p1", cleared_task_count: 2 });
    expect(names("p1")).toEqual(["Other:active"]);
    await waitFor(() =>
      expect(
        Object.fromEntries(readActionBoardItems().map((entry) => [entry.id, entry.trackId])),
      ).toEqual({ a1: null, a2: null, a3: other.id }),
    );
    expect(readActionBoardItems().every((entry) => entry.egregoreProjectId === "p1")).toBe(true);
  });

  it("drops a tracks read that was out while a local track write landed", async () => {
    const one = backend.seedTrack({ project_id: "p1", name: "One" });
    render(<TrackNames projectId="p1" />);
    await waitFor(() => expect(names("p1")).toEqual(["One:active"]));

    backend.state.holdTracks = true;
    const stale = refreshActionBoardTracks();
    await flush();
    expect(backend.state.heldTracks).toHaveLength(1);
    // The held read was served "One"; a local rename lands before it answers.
    await act(async () => {
      await updateActionBoardTrack(source, one.id, { name: "Renamed" });
    });
    backend.state.holdTracks = false;
    await act(async () => {
      backend.releaseHeldTracks();
      await stale;
    });
    await flush();
    expect(names("p1")).toEqual(["Renamed:active"]);
  });

  it("marks tracks stale when a read fails and current again after a good read", async () => {
    backend.seedTrack({ project_id: "p1", name: "One" });
    render(<TrackNames projectId="p1" />);
    await waitFor(() => expect(names("p1")).toEqual(["One:active"]));
    expect(readActionBoardTracksStatus()).toEqual({ state: "current" });

    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    backend.state.failTrackList = new Error("database is locked");
    await act(async () => {
      await refreshActionBoardTracks();
    });
    expect(readActionBoardTracksStatus()).toEqual({ state: "stale", error: "database is locked" });
    expect(names("p1")).toEqual(["One:active"]);

    backend.state.failTrackList = null;
    await act(async () => {
      await refreshActionBoardTracks();
    });
    expect(readActionBoardTracksStatus()).toEqual({ state: "current" });
  });

  it("shares the store's one window listener between items and tracks", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const active = () =>
      add.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length -
      remove.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length;
    const view = render(
      <StrictMode>
        <Bridge>
          <ItemsSubscriber />
          <TrackNames projectId="p1" />
          <TrackNames projectId="p2" />
        </Bridge>
      </StrictMode>,
    );
    await flush();
    expect(active()).toBe(1);
    view.unmount();
    expect(active()).toBe(0);
    const reads = backend.state.trackListCalls;
    window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "track" } }));
    await flush();
    expect(backend.state.trackListCalls).toBe(reads);
  });
});
