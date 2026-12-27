// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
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
import { normalizeActionItem } from "./actionBoardModel";
import { useWholeTicket } from "@/ui/extensions/host";
import { WorkspaceTickets } from "./WorkspaceTickets";

const f = vi.hoisted(() => {
  document.documentElement.setAttribute("data-lens-mobile", "");
  return {
    values: new Map<string, string>(), resets: new Set<() => void>(),
    list: vi.fn(), create: vi.fn(), update: vi.fn(), owner: { update: vi.fn(), get: vi.fn(), listAssigned: vi.fn(), changesSince: undefined as undefined | ReturnType<typeof vi.fn> },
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
  f.owner.changesSince = undefined;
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

it.each(["empty", "failed"])("waits for the initial %s board read before revealing", async outcome => {
  let finish!: () => void;
  f.list.mockReturnValueOnce(new Promise((resolve, reject) => {
    finish = () => outcome === "empty" ? resolve({ items: [] }) : reject(new Error("offline"));
  }));
  const { result } = renderHook(() => usePersistentActionItems());
  expect(result.current[2]).toBe(true);
  await act(async () => finish());
  await waitFor(() => expect(result.current[2]).toBe(false));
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

it("never writes the text that a lean list left out", async () => {
  f.list.mockResolvedValue({ items: [{ ...row("listed"), status: "todo", lean: true }] });
  f.update.mockResolvedValue(undefined);
  const { result } = renderHook(() => usePersistentActionItems());
  await waitFor(() => expect(result.current[0][0]?.lean).toBe(true));
  await act(async () => result.current[1](items => [{ ...items[0], priority: "high" }]));
  await waitFor(() => expect(f.update).toHaveBeenCalled());
  const [, written] = f.update.mock.calls[0]!;
  expect(written).toMatchObject({ priority: "high" });
  expect(written).not.toHaveProperty("description");
  expect(written).not.toHaveProperty("lean");
});

it("takes no text of the phone's own shortened copy for the ticket's text", () => {
  f.resets.forEach(fn => fn());
  f.values.set(key, JSON.stringify([{ ...row("warm"), description: "Only the beginn" }]));
  expect(readActionBoardItems()[0]?.lean).toBe(true);
});

it("asks what changed since, not for the whole board, when the line comes back", async () => {
  f.list.mockResolvedValue({ items: [row("one")], headSeq: 5 });
  await refreshActionBoardItems({ full: true });
  f.list.mockClear();
  f.owner.changesSince = vi.fn().mockResolvedValue({ headSeq: 6, fullReload: false, items: [row("two")], deletedItemIds: [] });
  const stop = subscribeActionBoardItems(() => {});
  try {
    window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { resync: true } }));
    await waitFor(() => expect(readActionBoardItems()[0]?.title).toBe("two"));
    expect(f.owner.changesSince).toHaveBeenCalledWith(5);
    expect(f.list).not.toHaveBeenCalled();
    // The computer's board began anew: its counter is behind the phone's.
    f.owner.changesSince.mockResolvedValue({ headSeq: 2, fullReload: false, items: [], deletedItemIds: [] });
    f.list.mockResolvedValue({ items: [row("another board")], headSeq: 2 });
    window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { resync: true } }));
    await waitFor(() => expect(readActionBoardItems()[0]?.title).toBe("another board"));
    // The line breaks while it asks: no whole list, and afterwards it asks from the same place.
    f.list.mockClear();
    f.owner.changesSince.mockRejectedValueOnce(new Error("Lens disconnected."))
      .mockResolvedValue({ headSeq: 3, fullReload: false, items: [row("after the break")], deletedItemIds: [] });
    window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { resync: true } }));
    await waitFor(() => expect(readActionBoardItemReadWitness()).toBeNull());
    window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "update", itemId: "t1" } }));
    await waitFor(() => expect(readActionBoardItems()[0]?.title).toBe("after the break"));
    expect(f.owner.changesSince).toHaveBeenLastCalledWith(2);
    expect(readActionBoardItemReadWitness()).not.toBeNull();
    expect(f.list).not.toHaveBeenCalled();
  } finally { stop(); }
});

it("shows a lean ticket as not loaded until the whole one is there, and asks again when the line is back", async () => {
  const lean = normalizeActionItem({ ...row("listed"), lean: true })!;
  f.owner.get.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ ...row("listed"), description: "All of it" });
  const { result } = renderHook(() => useWholeTicket(lean, normalizeActionItem));
  expect(result.current).toMatchObject({ state: "loading", ticket: null });
  await waitFor(() => expect(result.current.state).toBe("failed"));
  act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT)); });
  await waitFor(() => expect(result.current.ticket?.description).toBe("All of it"));
  expect(result.current.state).toBe("whole");
});

it("fills the Workspace section without the board", async () => {
  f.owner.listAssigned.mockResolvedValue({ items: [{ ...row("Mine"), owner: "human", status: "todo", lean: true }] });
  f.list.mockClear();
  render(<WorkspaceTickets />);
  expect(await screen.findByText("Mine")).toBeTruthy();
  expect(f.list).not.toHaveBeenCalled();
});

it("keeps the text and links it has when a lean row comes, and says when they may be old", async () => {
  const link = { id: "l", fromId: "t1", kind: "documented_by", toType: "doc", toRef: "plan.md", state: "active", createdAt: 1, updatedAt: 1, metadata: {} };
  f.resets.forEach(fn => fn());
  f.list.mockResolvedValueOnce({ items: [{ ...row("full"), description: "The text", boardLinks: [link] }], headSeq: 1 });
  await refreshActionBoardItems({ full: true });
  f.list.mockResolvedValueOnce({ items: [{ ...row("renamed"), lean: true }], headSeq: 2 });
  await refreshActionBoardItems({ full: true });
  expect(readActionBoardItems()[0]).toMatchObject({ title: "renamed", description: "The text", boardLinks: [link] });
  expect(readActionBoardItems()[0]?.lean).toBeUndefined();
  f.list.mockResolvedValueOnce({ items: [{ ...row("changed"), updatedAt: 3, lean: true }], headSeq: 3 });
  await refreshActionBoardItems({ full: true });
  expect(readActionBoardItems()[0]).toMatchObject({ title: "changed", description: "The text", lean: true });
  const stop = subscribeActionBoardItems(() => {});
  try {
    f.list.mockClear();
    window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "item", itemId: "t1", eventType: "item.updated",
      item: { ...row("pushed"), updatedAt: 4, description: "New text", boardLinks: [] } } }));
    await waitFor(() => expect(readActionBoardItems()[0]).toMatchObject({ title: "pushed", description: "New text", boardLinks: [] }));
    expect(readActionBoardItems()[0]?.lean).toBeUndefined();
    expect(f.list).not.toHaveBeenCalled();
  } finally { stop(); }
});

it("asks what it missed when the events begin late, and only while a view of the board is open", async () => {
  f.resets.forEach(fn => fn());
  f.list.mockResolvedValue({ items: [row("one")], headSeq: 7 });
  await refreshActionBoardItems();
  f.list.mockClear();
  f.owner.changesSince = vi.fn().mockResolvedValue({ headSeq: 8, fullReload: false, items: [row("missed")], deletedItemIds: [] });
  const late = () => window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { catchUp: true, reason: "delayed_subscribe" } }));
  late();
  expect(f.owner.changesSince).not.toHaveBeenCalled();
  const stop = subscribeActionBoardItems(() => {});
  try {
    late();
    await waitFor(() => expect(readActionBoardItems()[0]?.title).toBe("missed"));
    expect(f.owner.changesSince).toHaveBeenCalledWith(7);
    expect(f.list).not.toHaveBeenCalled();
  } finally { stop(); }
});
