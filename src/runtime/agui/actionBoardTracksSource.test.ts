// @vitest-environment jsdom
// The track cache belongs to the bound runtime source's generation (C37):
// a replaced source's late read, late failure or late write never publishes
// into the cache or status that the replacement's subscribers read. A late
// write still resolves with the backend's true outcome; nothing retries.
// Ported from the owner's review probes, plus late-failure and outcome cases.
import { beforeEach, expect, it, vi } from "vitest";
import {
  createActionBoardTrack,
  readActionBoardTracks,
  readActionBoardTracksStatus,
  refreshActionBoardTracks,
  subscribeActionBoardTracks,
  updateActionBoardTrack,
  type ActionTracksSource,
} from "@/ui/extensions/action-board/actionBoardStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const track = (name: string) => ({
  id: "t",
  ref: "TR-1",
  project_id: "p",
  name,
  state: "active" as const,
  position: 0,
  summary: "",
  created_at: 1,
  updated_at: 1,
});

function source(overrides: Partial<ActionTracksSource>): ActionTracksSource {
  return {
    listTracks: vi.fn(async () => ({ tracks: [] })),
    createTrack: vi.fn(),
    updateTrack: vi.fn(),
    reorderTracks: vi.fn(),
    deleteTrack: vi.fn(),
    ...overrides,
  } as unknown as ActionTracksSource;
}

beforeEach(() => window.localStorage.clear());

it("does not cache a held read from a replaced runtime source", async () => {
  const held = deferred<{ tracks: ReturnType<typeof track>[] }>();
  const old = source({ listTracks: vi.fn(() => held.promise) as never });
  const stopOld = subscribeActionBoardTracks(old, () => undefined);
  const read = refreshActionBoardTracks();
  stopOld();
  const replacement = source({ listTracks: vi.fn(async () => ({ tracks: [track("new")] })) as never });
  const observations: string[][] = [];
  const stopNew = subscribeActionBoardTracks(replacement, () => {
    observations.push(readActionBoardTracks().map((entry) => entry.name));
  });
  const newRead = refreshActionBoardTracks();
  held.resolve({ tracks: [track("old")] });
  await read;
  await newRead;
  try {
    expect(observations.some((rows) => rows.includes("old"))).toBe(false);
    expect(readActionBoardTracks().map((entry) => entry.name)).toEqual(["new"]);
  } finally {
    stopNew();
  }
});

it("does not publish a replaced source's late read failure as the replacement's status", async () => {
  const held = deferred<{ tracks: ReturnType<typeof track>[] }>();
  const old = source({ listTracks: vi.fn(() => held.promise) as never });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const stopOld = subscribeActionBoardTracks(old, () => undefined);
  const read = refreshActionBoardTracks();
  stopOld();
  const replacement = source({ listTracks: vi.fn(async () => ({ tracks: [track("new")] })) as never });
  const statuses: string[] = [];
  const stopNew = subscribeActionBoardTracks(replacement, () => {
    statuses.push(readActionBoardTracksStatus().state);
  });
  const newRead = refreshActionBoardTracks();
  held.reject(new Error("old runtime went away"));
  await read;
  await newRead;
  try {
    expect(statuses).not.toContain("stale");
    expect(readActionBoardTracksStatus()).toEqual({ state: "current" });
  } finally {
    stopNew();
  }
});

it("does not cache a held write from a replaced runtime source, and keeps its true outcome", async () => {
  const held = deferred<ReturnType<typeof track>>();
  const old = source({ createTrack: vi.fn(() => held.promise) as never });
  const stopOld = subscribeActionBoardTracks(old, () => undefined);
  const write = createActionBoardTrack(old, "p", { name: "old" });
  stopOld();
  const replacement = source({ listTracks: vi.fn(async () => ({ tracks: [track("new")] })) as never });
  const stopNew = subscribeActionBoardTracks(replacement, () => undefined);
  await refreshActionBoardTracks();
  held.resolve(track("old"));
  // The backend accepted the old write: that is its outcome, not a failure.
  await expect(write).resolves.toMatchObject({ name: "old" });
  await refreshActionBoardTracks();
  try {
    expect(readActionBoardTracks().map((entry) => entry.name)).toEqual(["new"]);
    expect(old.createTrack).toHaveBeenCalledTimes(1);
    expect(replacement.createTrack).not.toHaveBeenCalled();
  } finally {
    stopNew();
  }
});

it("never lets an older update's late answer replace a newer one for the same track", async () => {
  const answers: Array<(value: ReturnType<typeof track>) => void> = [];
  const current = source({
    listTracks: vi.fn(async () => ({ tracks: [track("start")] })) as never,
    updateTrack: vi.fn(() => new Promise((resolve) => answers.push(resolve))) as never,
  });
  const stop = subscribeActionBoardTracks(current, () => undefined);
  await refreshActionBoardTracks();
  const older = updateActionBoardTrack(current, "t", { name: "older" });
  const newer = updateActionBoardTrack(current, "t", { name: "newer" });
  answers[1](track("newer"));
  await newer;
  answers[0](track("older"));
  // The older write's outcome is still its own.
  await expect(older).resolves.toMatchObject({ name: "older" });
  try {
    expect(readActionBoardTracks().map((entry) => entry.name)).toEqual(["newer"]);
  } finally {
    stop();
  }
});
