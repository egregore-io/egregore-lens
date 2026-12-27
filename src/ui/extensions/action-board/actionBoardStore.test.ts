import { beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import {
  __actionBoardStoreTest,
  createActionBoardItem,
  hideActionBoardDetail,
  readActionBoardItems,
  refreshActionBoardItems,
  subscribeActionBoardItems,
  subscribeActionBoardTracks,
  subscribeDashboardDecisions,
  updateActionBoardItem,
} from "./actionBoardStore";

const hostMocks = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  storageListeners: new Map<string, Set<() => void>>(),
  readTextSpy: vi.fn(),
  writeTextSpy: vi.fn(),
  listActionItems: vi.fn(),
  changesSince: vi.fn(),
  refreshActionColumns: vi.fn(),
  createActionItem: vi.fn(),
  updateActionItem: vi.fn(),
  deleteActionItem: vi.fn(),
  door: null as { changesSince?: ReturnType<typeof vi.fn>; listTracks?: ReturnType<typeof vi.fn>; listDecisions?: ReturnType<typeof vi.fn> } | null,
  defaultDoor: {} as { changesSince?: ReturnType<typeof vi.fn> },
}));

const routingMocks = vi.hoisted(() => ({
  requestPaneActivation: vi.fn(),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/extensions/host")>();
  const storageKey = (namespace: string, key: string) =>
    `lens:extension:${namespace}:${key}`;
  return {
    ...actual,
    listActionItems: hostMocks.listActionItems,
    currentActionItemsDoor: () => hostMocks.door ?? hostMocks.defaultDoor,
    currentActionItemsVisit: () => 1,
    refreshActionColumns: hostMocks.refreshActionColumns,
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
        const fullKey = storageKey(namespace, key);
        hostMocks.writeTextSpy(fullKey, value);
        hostMocks.storage.set(fullKey, value);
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
  hostMocks.writeTextSpy.mockReset();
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
        egregoreProjectId: "p1",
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
        metadata: { waiting_on: "reviewer", ticketType: "issue" },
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

  it("keeps legacy rows together when one has no project", async () => {
    const key = storageKey("items:v1");
    const rows = JSON.stringify([
      { id: "linked", title: "Linked", egregoreProjectId: "p1" },
      { id: "unlinked", title: "Unlinked" },
    ]);
    hostMocks.storage.set(key, rows);
    hostMocks.listActionItems.mockResolvedValue({ items: [] });

    await __actionBoardStoreTest.loadPersistedItems();

    expect(hostMocks.createActionItem).not.toHaveBeenCalled();
    expect(hostMocks.storage.get(key)).toBe(rows);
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

describe("Action Board item cache read memoization", () => {
  // A pane reads this as a React snapshot: a new object on every read is an endless update.
  it("hands out one and the same empty list until the desktop cache has loaded", async () => {
    vi.stubGlobal("indexedDB", { open: () => ({}) });
    vi.resetModules();
    try {
      const starting = await import("./actionBoardStore");
      const first = starting.readActionBoardItems();
      expect(first).toEqual([]);
      expect(starting.readActionBoardItems()).toBe(first);
    } finally {
      vi.unstubAllGlobals();
    }
  });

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

  it("skips redundant cache writeText calls when loaded backend items are unchanged", async () => {
    const cacheKey = storageKey("items:cache:v2");
    hostMocks.storage.set(storageKey("items:v1:migrated-to-sqlite"), "true");
    const item = {
      id: "t-stable",
      title: "Stable item",
      description: "",
      status: "todo",
      priority: "medium",
      assignee: { type: "user", id: "host" },
      metadata: {},
      createdAt: 1000,
      updatedAt: 1000,
    };
    hostMocks.listActionItems.mockResolvedValue({ items: [item] });

    await __actionBoardStoreTest.loadPersistedItems();
    const writesAfterFirst = hostMocks.writeTextSpy.mock.calls.filter(([k]) => k === cacheKey).length;
    expect(writesAfterFirst).toBe(1);

    await __actionBoardStoreTest.loadPersistedItems();
    const writesAfterSecond = hostMocks.writeTextSpy.mock.calls.filter(([k]) => k === cacheKey).length;
    expect(writesAfterSecond).toBe(1);
  });

  it("applies compact changesSince deltas without calling listActionItems again, and falls back on fullReload", async () => {
    const door = { changesSince: vi.fn() };
    hostMocks.door = door;
    const itemA = {
      id: "delta-a",
      title: "Alpha",
      status: "todo" as const,
      priority: "medium" as const,
      assignee: null,
      metadata: {},
      createdAt: 1000,
      updatedAt: 1000,
    };
    const itemB = {
      id: "delta-b",
      title: "Beta",
      status: "todo" as const,
      priority: "medium" as const,
      assignee: null,
      metadata: {},
      createdAt: 1000,
      updatedAt: 1000,
    };
    hostMocks.listActionItems.mockResolvedValueOnce({ items: [itemA, itemB], headSeq: 10 });

    await refreshActionBoardItems({ full: true });
    expect(hostMocks.listActionItems).toHaveBeenCalledTimes(1);
    expect(readActionBoardItems().map((it) => it.id).sort()).toEqual(["delta-a", "delta-b"]);

    door.changesSince.mockResolvedValueOnce({
      headSeq: 12,
      fullReload: false,
      items: [{ ...itemB, title: "Beta updated", updatedAt: 2000 }],
      deletedItemIds: ["delta-a"],
      tracks: [],
      deletedTrackIds: [],
      columnScopes: [],
      decisions: [],
      deletedDecisionIds: [],
      updatedItemIds: [],
      associatedItemIds: [],
      tombstones: [],
    });

    await refreshActionBoardItems();
    expect(door.changesSince).toHaveBeenCalledWith(10);
    expect(hostMocks.listActionItems).toHaveBeenCalledTimes(1);
    expect(readActionBoardItems().map((it) => [it.id, it.title])).toEqual([
      ["delta-b", "Beta updated"],
    ]);

    // When backend signals fullReload, seamlessly fall back to listActionItems.
    door.changesSince.mockResolvedValueOnce({
      headSeq: 20,
      fullReload: true,
      items: [],
      deletedItemIds: [],
      tracks: [],
      deletedTrackIds: [],
      columnScopes: [],
      decisions: [],
      deletedDecisionIds: [],
      updatedItemIds: [],
      associatedItemIds: [],
      tombstones: [],
    });
    hostMocks.listActionItems.mockResolvedValueOnce({ items: [itemA], headSeq: 20 });

    await refreshActionBoardItems();
    expect(door.changesSince).toHaveBeenCalledWith(12);
    expect(hostMocks.listActionItems).toHaveBeenCalledTimes(2);
    expect(readActionBoardItems().map((it) => it.id)).toEqual(["delta-a"]);
    hostMocks.door = null;
  });

  it("refreshes Action Board items on in-app association change events (link_added)", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const door = { changesSince: vi.fn() };
    hostMocks.door = door;

    const item = {
      id: "assoc-1",
      title: "Blocked ticket",
      status: "todo" as const,
      priority: "medium" as const,
      assignee: null,
      metadata: {},
      blocked: false,
      blockedByRefs: [] as string[],
      createdAt: 1000,
      updatedAt: 1000,
    };
    hostMocks.listActionItems.mockResolvedValueOnce({ items: [item], headSeq: 30 });

    const unsubscribe = subscribeActionBoardItems(() => {});
    try {
      await refreshActionBoardItems({ full: true });
      expect(readActionBoardItems()[0].blocked).toBe(false);

      door.changesSince.mockResolvedValueOnce({
        headSeq: 31,
        fullReload: false,
        items: [{ ...item, blocked: true, blockedByRefs: ["T-99"], updatedAt: 2000 }],
        deletedItemIds: [],
        tracks: [],
        deletedTrackIds: [],
        columnScopes: [],
        decisions: [],
        deletedDecisionIds: [],
        updatedItemIds: [],
        associatedItemIds: ["assoc-1"],
        tombstones: [],
      });

      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { kind: "association", change: "link_added", itemId: "assoc-1", targetItemId: "assoc-2", linkId: "lnk_1" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(door.changesSince).toHaveBeenCalledWith(30);
      expect(readActionBoardItems()[0].blocked).toBe(true);
      expect(readActionBoardItems()[0].blockedByRefs).toEqual(["T-99"]);

      // Pure decision events do not trigger redundant item refreshes.
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { kind: "decision", change: "answered", id: "dec-1" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(door.changesSince).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      hostMocks.door = null;
    }
  });

  it("applies add_update dedupe reply even after target ticket was already written in this session", async () => {
    const existing = {
      id: "existing-1",
      ref: "T-10",
      title: "Fix mobile reconnect loop",
      description: "Initial",
      status: "todo" as const,
      priority: "medium" as const,
      assignee: null,
      metadata: {},
      createdAt: 1000,
      updatedAt: 1000,
      updateCount: 0,
    };
    const owner = {
      list: vi.fn().mockResolvedValue({ items: [existing], headSeq: 1 }),
      create: vi.fn(),
      createWithLinks: vi.fn().mockResolvedValue({
        ...existing,
        updatedAt: 3000,
        updateCount: 1,
      }),
      update: vi.fn().mockResolvedValue({
        ...existing,
        description: "Edited once",
        updatedAt: 2000,
      }),
      delete: vi.fn(),
    };
    hostMocks.door = owner as unknown as { changesSince?: ReturnType<typeof vi.fn> };
    hostMocks.listActionItems.mockResolvedValue({ items: [existing], headSeq: 1 });

    const unsubscribe = subscribeActionBoardItems(() => {});
    try {
      await refreshActionBoardItems({ full: true });
      // First write advances writesApplied("existing-1") to 1.
      await updateActionBoardItem("existing-1", { description: "Edited once" });
      expect(readActionBoardItems().find((it) => it.id === "existing-1")?.updatedAt).toBe(2000);

      // Now a duplicate create resolves via add_update onto existing-1 (with a brand new temp draft id).
      const draft = { ...existing, id: "temp-draft-99", title: "New symptom" };
      await createActionBoardItem(
        draft as never,
        owner as never,
        undefined,
        [],
        { action: "add_update", target_item_id: "existing-1", reason: "Same root cause" },
      );
      const cached = readActionBoardItems().find((it) => it.id === "existing-1");
      expect(cached?.updatedAt).toBe(3000);
      expect(cached?.updateCount).toBe(1);
    } finally {
      unsubscribe();
      hostMocks.door = null;
    }
  });

  it("ignores jira:true and untyped non-item events, scopes refreshes strictly by kind, and coalesces mid-flight bursts", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const item = {
      id: "ticket-1",
      title: "Ticket 1",
      description: "Body",
      status: "in_progress" as const,
      priority: "medium" as const,
      assignee: null,
      metadata: {},
      createdAt: 1000,
      updatedAt: 1000,
    };
    const listTracks = vi.fn().mockResolvedValue({ tracks: [] });
    const listDecisions = vi.fn().mockResolvedValue({
      decisions: [],
      counts: { open: 0, decided: 0, withdrawn: 0 },
      has_more: false,
      next_cursor: null,
    });
    const changesSince = vi.fn().mockResolvedValue({
      headSeq: 41,
      fullReload: false,
      items: [{ ...item, status: "done", updatedAt: 2000 }],
      deletedItemIds: [],
      tracks: [],
      deletedTrackIds: [],
      columnScopes: [],
      decisions: [],
      deletedDecisionIds: [],
      updatedItemIds: [],
      associatedItemIds: [],
      tombstones: [],
    });
    hostMocks.door = { changesSince, listTracks, listDecisions };
    hostMocks.listActionItems.mockResolvedValue({ items: [item], headSeq: 40 });
    hostMocks.refreshActionColumns.mockReset();

    const unsubItems = subscribeActionBoardItems(() => {});
    const unsubTracks = subscribeActionBoardTracks({ listTracks } as never, () => {});
    const decisionOwner = { projectId: "p1", readFirstPage: listDecisions } as never;
    const unsubDecisions = subscribeDashboardDecisions(decisionOwner, () => {});
    try {
      await refreshActionBoardItems({ full: true });
      await new Promise((r) => setTimeout(r, 15));
      changesSince.mockClear();
      listTracks.mockClear();
      listDecisions.mockClear();
      hostMocks.refreshActionColumns.mockClear();
      hostMocks.listActionItems.mockClear();

      // 1. Jira connection-status / no-op poll events must trigger ZERO refreshes across all 4 slices.
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { jira: true, projectId: "133b", connectionId: "conn-1" },
        }),
      );
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { kind: "jira", projectId: "133b" },
        }),
      );
      // Untyped opaque object without item signals must also trigger ZERO refreshes.
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { unrelated: true } }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(changesSince).not.toHaveBeenCalled();
      expect(hostMocks.listActionItems).not.toHaveBeenCalled();
      expect(listTracks).not.toHaveBeenCalled();
      expect(listDecisions).not.toHaveBeenCalled();
      expect(hostMocks.refreshActionColumns).not.toHaveBeenCalled();

      // 2. Untyped item payload ({ id, updated }) refreshes ONLY items (never tracks/decisions/columns).
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { id: "ticket-1", updated: true },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(changesSince).toHaveBeenCalledTimes(1);
      expect(listTracks).not.toHaveBeenCalled();
      expect(listDecisions).not.toHaveBeenCalled();
      expect(hostMocks.refreshActionColumns).not.toHaveBeenCalled();

      // 3. Kind-scoped events refresh ONLY their named slice.
      changesSince.mockClear();
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "column" } }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(hostMocks.refreshActionColumns).toHaveBeenCalledTimes(1);
      expect(changesSince).not.toHaveBeenCalled();
      expect(listTracks).not.toHaveBeenCalled();
      expect(listDecisions).not.toHaveBeenCalled();

      hostMocks.refreshActionColumns.mockClear();
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "track" } }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(listTracks).toHaveBeenCalledTimes(1);
      expect(changesSince).not.toHaveBeenCalled();
      expect(hostMocks.refreshActionColumns).not.toHaveBeenCalled();
      expect(listDecisions).not.toHaveBeenCalled();

      // 3b. Column delete/kind-change and track delete events that mutate tickets
      // (movedTaskCount / rewrittenTaskCount / clearedTaskCount > 0) DO refresh items
      // alongside their own slice, while count === 0 leaves items untouched.
      changesSince.mockClear();
      listTracks.mockClear();
      hostMocks.refreshActionColumns.mockClear();
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { kind: "column", change: "deleted", movedTaskCount: 0 },
        }),
      );
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { kind: "track", change: "deleted", clearedTaskCount: 0 },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(changesSince).not.toHaveBeenCalled();
      expect(hostMocks.refreshActionColumns).toHaveBeenCalledTimes(1);
      expect(listTracks).toHaveBeenCalledTimes(1);

      changesSince.mockClear();
      hostMocks.refreshActionColumns.mockClear();
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { kind: "column", change: "deleted", movedTaskCount: 3 },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(hostMocks.refreshActionColumns).toHaveBeenCalledTimes(1);
      expect(changesSince).toHaveBeenCalledTimes(1);

      changesSince.mockClear();
      hostMocks.refreshActionColumns.mockClear();
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { kind: "column", change: "updated", rewrittenTaskCount: 2 },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(hostMocks.refreshActionColumns).toHaveBeenCalledTimes(1);
      expect(changesSince).toHaveBeenCalledTimes(1);

      changesSince.mockClear();
      listTracks.mockClear();
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { kind: "track", change: "deleted", clearedTaskCount: 4 },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(listTracks).toHaveBeenCalledTimes(1);
      expect(changesSince).toHaveBeenCalledTimes(1);

      // 4. Coalescing mid-flight burst: 5 item events arriving while a refresh is running produce
      // at most ONE follow-up changesSince read (2 total: in-flight + 1 coalesced follow-up).
      let releaseFirst!: () => void;
      changesSince.mockReset();
      changesSince
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseFirst = () =>
                resolve({
                  headSeq: 42,
                  fullReload: false,
                  items: [{ ...item, status: "done", updatedAt: 2500 }],
                  deletedItemIds: [],
                  tracks: [],
                  deletedTrackIds: [],
                  columnScopes: [],
                  decisions: [],
                  deletedDecisionIds: [],
                  updatedItemIds: [],
                  associatedItemIds: [],
                  tombstones: [],
                });
            }),
        )
        .mockResolvedValue({
          headSeq: 43,
          fullReload: false,
          items: [{ ...item, status: "done", updatedAt: 3000 }],
          deletedItemIds: [],
          tracks: [],
          deletedTrackIds: [],
          columnScopes: [],
          decisions: [],
          deletedDecisionIds: [],
          updatedItemIds: [],
          associatedItemIds: [],
          tombstones: [],
        });

      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "item", id: "ticket-1" } }),
      );
      for (let i = 0; i < 5; i += 1) {
        target.dispatchEvent(
          new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "item", id: "ticket-1" } }),
        );
      }
      releaseFirst();
      await new Promise((r) => setTimeout(r, 20));
      expect(changesSince).toHaveBeenCalledTimes(2);

      // 5. Explicit resync refreshes all active slices.
      hostMocks.listActionItems.mockClear();
      listTracks.mockClear();
      listDecisions.mockClear();
      hostMocks.refreshActionColumns.mockClear();
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { resync: true, reason: "reset" } }),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(hostMocks.listActionItems).toHaveBeenCalledTimes(1);
      expect(listTracks).toHaveBeenCalledTimes(1);
      expect(listDecisions).toHaveBeenCalledTimes(1);
      expect(hostMocks.refreshActionColumns).toHaveBeenCalledTimes(1);
    } finally {
      unsubItems();
      unsubTracks();
      unsubDecisions();
      hostMocks.door = null;
    }
  });

  it("patches single-item bus events in place with zero changesSince/listActionItems RPCs and preserves unchanged item refs", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const itemA = {
      id: "ticket-a",
      ref: "T-101",
      title: "Alpha",
      status: "todo" as const,
      priority: "medium" as const,
      assignee: { id: "tester", name: "tester", kind: "agent" as const },
      createdAt: 1000,
      updatedAt: 1500,
    };
    const itemB = {
      id: "ticket-b",
      ref: "T-102",
      title: "Beta",
      status: "todo" as const,
      priority: "low" as const,
      assignee: { id: "", name: "", kind: "none" as const },
      createdAt: 900,
      updatedAt: 1200,
    };
    hostMocks.listActionItems.mockResolvedValue({ items: [itemA, itemB], headSeq: 100 });
    const changesSince = vi.fn();
    hostMocks.door = { changesSince };
    const unsub = subscribeActionBoardItems(() => {});
    try {
      await refreshActionBoardItems({ full: true });
      hostMocks.listActionItems.mockClear();
      changesSince.mockClear();
      const before = readActionBoardItems();
      const beforeB = before.find((r) => r.id === "ticket-b");
      expect(beforeB).toBeDefined();

      // Paired board.changed + item.status_changed with full hydrated item payload:
      // 0 RPCs, item-a patched in place, item-b keeps exact same object identity.
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { eventType: "board.changed", laneSeq: 101, kind: "item", id: "ticket-a", updated: true },
        }),
      );
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: {
            eventType: "item.status_changed",
            laneSeq: 102,
            itemId: "ticket-a",
            item: { ...itemA, status: "done", updatedAt: 2500 },
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 30));

      expect(changesSince).not.toHaveBeenCalled();
      expect(hostMocks.listActionItems).not.toHaveBeenCalled();
      const afterPatch = readActionBoardItems();
      expect(afterPatch.find((r) => r.id === "ticket-a")?.status).toBe("done");
      expect(afterPatch.find((r) => r.id === "ticket-b")).toBe(beforeB);

      // In-place delete via item.deleted: 0 RPCs.
      target.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { eventType: "item.deleted", laneSeq: 103, itemId: "ticket-b" },
        }),
      );
      await new Promise((r) => setTimeout(r, 25));
      expect(changesSince).not.toHaveBeenCalled();
      expect(hostMocks.listActionItems).not.toHaveBeenCalled();
      expect(readActionBoardItems().map((r) => r.id)).toEqual(["ticket-a"]);
    } finally {
      unsub();
      hostMocks.door = null;
    }
  });
});

describe("moving tickets back to planning columns and guarded detail saves", () => {
  it("routes moves from non-planning statuses to todo or backlog through owner.update instead of movePlanning", async () => {
    const inProgress = {
      id: "ticket-active",
      title: "Active work",
      status: "in_progress" as const,
      priority: "medium" as const,
      egregoreProjectId: "p1",
      assignee: { id: "", name: "", kind: "none" as const },
      createdAt: 1000,
      updatedAt: 2000,
    };
    const inReview = {
      id: "ticket-review",
      title: "Reviewed work",
      status: "review" as const,
      priority: "medium" as const,
      egregoreProjectId: "p1",
      assignee: { id: "", name: "", kind: "none" as const },
      createdAt: 1000,
      updatedAt: 2000,
    };
    const backlogItem = {
      id: "ticket-planning",
      title: "Planned work",
      status: "backlog" as const,
      priority: "medium" as const,
      egregoreProjectId: "p1",
      assignee: { id: "", name: "", kind: "none" as const },
      createdAt: 1000,
      updatedAt: 2000,
    };
    hostMocks.listActionItems.mockResolvedValue({ items: [inProgress, inReview, backlogItem], headSeq: 10 });
    const movePlanning = vi.fn(async (id: string, target: "backlog" | "todo") => ({
      ...backlogItem,
      id,
      status: target,
      updatedAt: 3000,
    }));
    const update = vi.fn(async (id: string, patch: Record<string, unknown>, _options?: unknown) => ({
      ...(id === "ticket-review" ? inReview : inProgress),
      ...patch,
      id,
      updatedAt: 3000,
    }));
    hostMocks.door = {
      movePlanning,
      update,
    } as unknown as typeof hostMocks.door;
    try {
      await refreshActionBoardItems({ full: true });
      await updateActionBoardItem("ticket-active", { status: "todo" });
      expect(movePlanning).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith("ticket-active", { status: "todo" });

      update.mockClear();
      await updateActionBoardItem("ticket-review", { status: "backlog" });
      expect(movePlanning).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith("ticket-review", { status: "backlog" });

      // Planning-to-planning moves still use movePlanning and preserve caller project/version fences.
      await updateActionBoardItem("ticket-planning", { status: "todo" }, undefined, {
        expectedProjectId: "p-caller",
        expectedUpdatedAt: 1999,
      });
      expect(movePlanning).toHaveBeenCalledTimes(1);
      expect(movePlanning).toHaveBeenCalledWith("ticket-planning", "todo", {
        expectedProjectId: "p-caller",
        expectedUpdatedAt: 1999,
      });
    } finally {
      hostMocks.door = null;
    }
  });

  it("saveActionBoardItem passes expectedUpdatedAt/expectedProjectId and only edited fields when supplied", async () => {
    const existing = {
      id: "ticket-edit",
      title: "Original title",
      description: "Old description",
      status: "todo" as const,
      priority: "medium" as const,
      labels: ["alpha"],
      egregoreProjectId: "p1",
      assignee: { id: "a1", type: "profile" as const },
      metadata: { custom: "keep" },
      createdAt: 1000,
      updatedAt: 4000,
    };
    hostMocks.listActionItems.mockResolvedValue({ items: [existing], headSeq: 12 });
    const update = vi.fn(async (id: string, patch: Record<string, unknown>, _options?: unknown) => ({
      ...existing,
      ...patch,
      id,
      updatedAt: 5000,
    }));
    hostMocks.door = { update } as unknown as typeof hostMocks.door;
    const { saveActionBoardItem } = await import("./actionBoardStore");
    try {
      await refreshActionBoardItems({ full: true });
      const current = readActionBoardItems().find((row) => row.id === "ticket-edit")!;
      await saveActionBoardItem(
        { ...current, description: "Updated description" },
        undefined,
        {
          editedFields: new Set(["description"]),
          expectedUpdatedAt: 4000,
          expectedProjectId: "p1",
        },
      );
      expect(update).toHaveBeenCalledTimes(1);
      const [calledId, calledPatch, calledOpts] = update.mock.calls[0]!;
      expect(calledId).toBe("ticket-edit");
      expect(calledPatch).toEqual({ description: "Updated description" });
      expect(calledOpts).toEqual({ expectedUpdatedAt: 4000, expectedProjectId: "p1" });
    } finally {
      hostMocks.door = null;
    }
  });
});
