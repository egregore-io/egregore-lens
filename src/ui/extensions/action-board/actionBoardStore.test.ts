import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __actionBoardStoreTest,
  hideActionBoardDetail,
  readActionBoardItems,
  subscribeActionBoardItems,
} from "./actionBoardStore";

const hostMocks = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  storageListeners: new Map<string, Set<() => void>>(),
  readTextSpy: vi.fn(),
  listActionItems: vi.fn(),
  createActionItem: vi.fn(),
  updateActionItem: vi.fn(),
  deleteActionItem: vi.fn(),
}));

const routingMocks = vi.hoisted(() => ({
  requestPaneActivation: vi.fn(),
}));

vi.mock("@/ui/extensions/host", () => {
  const storageKey = (namespace: string, key: string) =>
    `lens:extension:${namespace}:${key}`;
  return {
    listActionItems: hostMocks.listActionItems,
    currentActionItemsVisit: () => 1,
    createActionItem: hostMocks.createActionItem,
    updateActionItem: hostMocks.updateActionItem,
    deleteActionItem: hostMocks.deleteActionItem,
    useOpenExtensionSurface: () => () => null,
    createExtensionStorage: (namespace: string) => ({
      readJson<T>(key: string, fallback: T): T {
        const raw = hostMocks.storage.get(storageKey(namespace, key));
        if (!raw) return fallback;
        try {
          return JSON.parse(raw) as T;
        } catch {
          return fallback;
        }
      },
      readText(key: string): string | null {
        hostMocks.readTextSpy(storageKey(namespace, key));
        return hostMocks.storage.get(storageKey(namespace, key)) ?? null;
      },
      remove(key: string): void {
        hostMocks.storage.delete(storageKey(namespace, key));
      },
      subscribe(key: string, listener: () => void): () => void {
        const fullKey = storageKey(namespace, key);
        let listeners = hostMocks.storageListeners.get(fullKey);
        if (!listeners) {
          listeners = new Set();
          hostMocks.storageListeners.set(fullKey, listeners);
        }
        listeners.add(listener);
        return () => {
          listeners?.delete(listener);
        };
      },
      writeJson(key: string, value: unknown): void {
        const fullKey = storageKey(namespace, key);
        hostMocks.storage.set(fullKey, JSON.stringify(value));
        hostMocks.storageListeners.get(fullKey)?.forEach((fn) => fn());
      },
      writeText(key: string, value: string): void {
        hostMocks.storage.set(storageKey(namespace, key), value);
      },
    }),
  };
});

vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: routingMocks.requestPaneActivation,
}));

const storageKey = (key: string) => `lens:extension:action-board:${key}`;

beforeEach(() => {
  hostMocks.storage.clear();
  hostMocks.storageListeners.clear();
  hostMocks.readTextSpy.mockReset();
  hostMocks.listActionItems.mockReset();
  hostMocks.createActionItem.mockReset();
  hostMocks.updateActionItem.mockReset();
  hostMocks.deleteActionItem.mockReset();
  routingMocks.requestPaneActivation.mockReset();
  vi.stubGlobal("window", {});
});

describe("Action Board item persistence migration", () => {
  it("migrates legacy localStorage items into SQLite IPC and preserves a backup", async () => {
    const legacy = [
      {
        id: "legacy-1",
        title: "Migrate me",
        description: "Old localStorage row",
        status: "doing",
        priority: "high",
        assignee: "builder",
        metadata: { waiting_on: "reviewer" },
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];
    hostMocks.storage.set(storageKey("items:v1"), JSON.stringify(legacy));
    hostMocks.listActionItems.mockResolvedValue({ items: [] });
    hostMocks.createActionItem.mockImplementation(async (item) => item);

    const loaded = await __actionBoardStoreTest.loadPersistedItems();

    expect(hostMocks.createActionItem).toHaveBeenCalledTimes(1);
    expect(hostMocks.createActionItem).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "legacy-1",
        status: "in_progress",
        priority: "high",
        assignee: { type: "user", id: "builder" },
        metadata: { waiting_on: "reviewer" },
      }),
    );
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      id: "legacy-1",
      status: "in_progress",
      assignee: { type: "user", id: "builder" },
    });
    expect(hostMocks.storage.has(storageKey("items:v1"))).toBe(false);
    expect(hostMocks.storage.get(storageKey("items:v1:migrated-to-sqlite"))).toBe(
      "true",
    );
    expect(JSON.parse(hostMocks.storage.get(storageKey("items:v1.bak")) ?? "[]")).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "legacy-1" })]),
    );
    expect(JSON.parse(hostMocks.storage.get(storageKey("items:cache:v2")) ?? "[]")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "legacy-1",
          status: "in_progress",
        }),
      ]),
    );
  });

  it("does not rerun migration once the migrated flag is set", async () => {
    hostMocks.storage.set(
      storageKey("items:v1"),
      JSON.stringify([{ id: "legacy-2", title: "Already migrated" }]),
    );
    hostMocks.storage.set(storageKey("items:v1:migrated-to-sqlite"), "true");
    hostMocks.listActionItems.mockResolvedValue({ items: [] });

    const loaded = await __actionBoardStoreTest.loadPersistedItems();

    expect(loaded).toEqual([]);
    expect(hostMocks.createActionItem).not.toHaveBeenCalled();
    expect(hostMocks.storage.has(storageKey("items:v1"))).toBe(true);
  });
});

// The reveal path is the companion contract now: the detail surface declares
// companionOf + an exclusive claim on registration, and the layout reducer
// enforces both (see layoutReducer.test.ts).
describe("Action Board detail route", () => {
  it("hides the detail drawer by closing the detail surface", () => {
    const close = vi.fn();

    hideActionBoardDetail(close);

    expect(close).toHaveBeenCalledOnce();
    expect(routingMocks.requestPaneActivation).not.toHaveBeenCalled();
  });
});

describe("Action Board item cache read memoization (T-1154)", () => {
  it("serves readActionBoardItems from memory while subscribed and invalidates on cache change or unsubscribe", () => {
    const cacheKey = storageKey("items:cache:v2");
    hostMocks.storage.set(
      cacheKey,
      JSON.stringify([{ id: "t-1", title: "Alpha", status: "todo", createdAt: 1, updatedAt: 1 }]),
    );

    const listener = vi.fn();
    const unsub = subscribeActionBoardItems(listener);

    const first = readActionBoardItems();
    expect(first.map((item) => item.id)).toEqual(["t-1"]);
    const readsAfterHydrate = hostMocks.readTextSpy.mock.calls.filter(([k]) => k === cacheKey).length;
    expect(readsAfterHydrate).toBe(1);

    // Repeated reads while subscribed must not touch storage.readText again.
    for (let i = 0; i < 30; i += 1) {
      expect(readActionBoardItems()).toBe(first);
    }
    expect(hostMocks.readTextSpy.mock.calls.filter(([k]) => k === cacheKey)).toHaveLength(1);

    // Storage cache change event invalidates the memoized read.
    hostMocks.storage.set(
      cacheKey,
      JSON.stringify([{ id: "t-2", title: "Beta", status: "todo", createdAt: 2, updatedAt: 2 }]),
    );
    hostMocks.storageListeners.get(cacheKey)?.forEach((fn) => fn());
    expect(listener).toHaveBeenCalledTimes(1);
    expect(readActionBoardItems().map((item) => item.id)).toEqual(["t-2"]);
    expect(hostMocks.readTextSpy.mock.calls.filter(([k]) => k === cacheKey)).toHaveLength(2);

    // Unsubscribing to zero disables the in-memory gate so direct test writes are read fresh.
    unsub();
    hostMocks.storage.set(
      cacheKey,
      JSON.stringify([{ id: "t-3", title: "Gamma", status: "todo", createdAt: 3, updatedAt: 3 }]),
    );
    expect(readActionBoardItems().map((item) => item.id)).toEqual(["t-3"]);
  });
});
