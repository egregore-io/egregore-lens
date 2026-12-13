// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import {
  readActionBoardItemReadWitness,
  readActionBoardItems,
  readActionBoardTracks,
  refreshActionBoardItems,
  subscribeActionBoardItemReadWitness,
  subscribeActionBoardItems,
  updateActionBoardItem,
  usePersistentActionItems,
} from "./actionBoardStore";

const f = vi.hoisted(() => {
  document.documentElement.setAttribute("data-lens-mobile", "");
  return {
    values: new Map<string, string>(), resets: new Set<() => void>(),
    list: vi.fn(), create: vi.fn(), update: vi.fn(), owner: { update: vi.fn() },
  };
});
vi.mock("@/lib/phoneCache", () => ({
  phoneCacheActive: () => true,
  phoneStorage: {
    getItem: (key: string) => f.values.get(key) ?? null,
    setItem: (key: string, raw: string) => f.values.set(key, raw),
    removeItem: (key: string) => f.values.delete(key),
  },
  subscribePhoneCacheReset: (fn: () => void) => {
    f.resets.add(fn);
    return () => f.resets.delete(fn);
  },
}));
vi.mock("@/stores/extensions/extensionRuntime", async importOriginal => ({
  ...await importOriginal<typeof import("@/stores/extensions/extensionRuntime")>(),
  currentActionItemsDoor: () => f.owner, currentActionItemsVisit: () => 1,
  listActionItems: f.list, createActionItem: f.create, updateActionItem: f.update,
}));
const prefix = "lens:extension:action-board:";
const key = prefix + "items:cache:v2";
const row = (title: string) => ({ id: "t1", title, createdAt: 1, updatedAt: 2 });

afterEach(() => {
  cleanup();
  f.values.clear();
  localStorage.clear();
  vi.clearAllMocks();
});

it("hydrates from owner-only rows, revalidates on push and forgets the read witness on reset", async () => {
  f.values.set(key, JSON.stringify([row("warm")]));
  f.values.set(prefix + "tracks:cache:v1", JSON.stringify([{ id: "track", project_id: "p", name: "Track" }]));
  localStorage.setItem(key, JSON.stringify([row("wrong owner")]));
  localStorage.setItem(prefix + "items:v1", JSON.stringify([row("legacy")]));
  expect(readActionBoardItems()[0]?.title).toBe("warm");
  expect(readActionBoardTracks()[0]?.name).toBe("Track");
  expect(readActionBoardItemReadWitness()).toBeNull();
  f.list.mockResolvedValueOnce({ items: [] }).mockResolvedValue({ items: [row("live")] });
  expect(await refreshActionBoardItems()).toEqual([]);
  expect(f.create).not.toHaveBeenCalled();
  const stop = subscribeActionBoardItems(() => {});
  try {
    window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT));
    await waitFor(() => expect(readActionBoardItems()[0]?.title).toBe("live"));
    expect(f.values.get(key)).toContain("live");
    expect(localStorage.getItem(key)).toContain("wrong owner");
    expect(readActionBoardItemReadWitness()?.items[0]?.title).toBe("live");
    const changed = vi.fn(readActionBoardItemReadWitness);
    const unsubscribe = subscribeActionBoardItemReadWitness(changed);
    try {
      f.values.clear();
      f.resets.forEach(fn => fn());
      expect(readActionBoardItems()).toEqual([]);
      expect(readActionBoardItemReadWitness()).toBeNull();
      expect(changed).toHaveReturnedWith(null);
    } finally { unsubscribe(); }
  } finally { stop(); }
});

it("does not repopulate a reset phone cache from a pending save on the same runtime", async () => {
  const saved = row("old visit");
  f.owner.update.mockResolvedValueOnce(saved);
  const pending = updateActionBoardItem(saved.id, { title: saved.title });
  f.values.clear();
  f.resets.forEach(fn => fn());
  expect(await pending).toBe(saved);
  expect(f.values.has(key)).toBe(false);
});

it("keeps optimistic edits in the view only until an authoritative refresh", async () => {
  f.list.mockResolvedValue({ items: [row("confirmed")] });
  let resolve!: () => void;
  f.update.mockReturnValue(new Promise<void>(done => { resolve = done; }));
  const { result } = renderHook(() => usePersistentActionItems());
  await waitFor(() => expect(result.current[0][0]?.title).toBe("confirmed"));
  await act(async () => result.current[1](items => [{ ...items[0], title: "draft" }]));
  expect(result.current[0][0]?.title).toBe("draft");
  expect(f.values.get(key)).toContain("confirmed");
  expect(localStorage.getItem(key)).toBeNull();
  f.list.mockResolvedValue({ items: [row("saved")] });
  await act(async () => resolve());
  await waitFor(() => expect(result.current[0][0]?.title).toBe("saved"));
});
