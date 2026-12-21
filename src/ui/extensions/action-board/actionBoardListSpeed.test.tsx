// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { KANBAN_COLUMN_PAGE_SIZE, KanbanBoard } from "./ActionBoardViews";
import {
  MAX_LOCAL_CACHE_CHARS,
  readActionBoardItems,
  readActionBoardReadStatus,
  refreshActionBoardItems,
  subscribeActionBoardItems,
} from "./actionBoardStore";

const h = vi.hoisted(() => {
  const storage = new Map<string, string>();
  const listeners = new Map<string, Set<() => void>>();
  let maxStoredChars = Number.POSITIVE_INFINITY;
  const list = vi.fn();
  const changesSince = vi.fn();
  let visit = 1;
  const owner = {
    list,
    changesSince,
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
  return {
    storage,
    listeners,
    get maxStoredChars() {
      return maxStoredChars;
    },
    set maxStoredChars(next: number) {
      maxStoredChars = next;
    },
    list,
    changesSince,
    owner,
    get visit() {
      return visit;
    },
    bumpVisit() {
      visit += 1;
    },
    emitKey(key: string) {
      for (const fn of [...(listeners.get(key) ?? [])]) fn();
    },
  };
});

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...actual,
    createExtensionStorage: () => ({
      phoneScoped: false,
      readText: (key: string) => h.storage.get(key) ?? null,
      writeText: (key: string, raw: string) => {
        if (raw.length > h.maxStoredChars) {
          throw new DOMException("QuotaExceededError", "QuotaExceededError");
        }
        h.storage.set(key, raw);
        h.emitKey(key);
      },
      readJson: <T,>(key: string, fallback: T): T => {
        const raw = h.storage.get(key);
        if (!raw) return fallback;
        try {
          return JSON.parse(raw) as T;
        } catch {
          return fallback;
        }
      },
      writeJson: (key: string, value: unknown) => {
        const raw = JSON.stringify(value);
        if (raw.length > h.maxStoredChars) {
          throw new DOMException("QuotaExceededError", "QuotaExceededError");
        }
        h.storage.set(key, raw);
        h.emitKey(key);
      },
      remove: (key: string) => {
        h.storage.delete(key);
        h.emitKey(key);
      },
      subscribe: (key: string, fn: () => void) => {
        let set = h.listeners.get(key);
        if (!set) {
          set = new Set();
          h.listeners.set(key, set);
        }
        set.add(fn);
        return () => {
          set?.delete(fn);
        };
      },
    }),
    currentActionItemsDoor: () => h.owner,
    currentActionItemsVisit: () => h.visit,
    listActionItems: h.list,
  };
});

function makeLargeBoardItems(count: number): ActionItem[] {
  const longDesc = "D".repeat(3200);
  const items: ActionItem[] = [];
  for (let i = 0; i < count; i += 1) {
    const terminal = i >= 120;
    items.push({
      ...EMPTY_DRAFT,
      id: `item-${i}`,
      ref: `T-${1000 + i}`,
      title: `Ticket ${i}`,
      description: `${i}:${longDesc}`,
      status: terminal ? "done" : "todo",
      egregoreProjectId: "p1",
      createdAt: 1_700_000_000_000 + i,
      updatedAt: 1_700_000_000_000 + i,
      statusChangedAt: 1_700_000_000_000 + i,
      latestUpdate: {
        id: `u-${i}`,
        kind: "note",
        body: "U".repeat(260),
        author: "verifier",
        auto: false,
        createdAt: 1_700_000_000_000 + i,
      },
      boardLinks: [
        {
          id: `l-${i}`,
          fromId: `item-${i}`,
          kind: "documented_by",
          toType: "doc",
          toRef: `plans/plan-${i}.md`,
          toVersion: null,
          state: "active",
          origin: "manual",
          metadata: {},
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
  }
  return items;
}

describe("Action Board list speed", () => {
  beforeEach(() => {
    h.storage.clear();
    h.listeners.clear();
    h.maxStoredChars = Number.POSITIVE_INFINITY;
    h.list.mockReset();
    h.changesSince.mockReset();
    h.bumpVisit();
    __actionColumnsTest.reset();
    __actionColumnsTest.publish(builtInColumns("p1"));
    window.localStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    await act(async () => undefined);
  });

  it("compacts oversized boards for localStorage while keeping full items in RAM and preserving delta sync", async () => {
    // Enforce a realistic 2.2M-char browser quota (full 700-item JSON is >2.6M chars).
    h.maxStoredChars = 2_200_000;
    const bigBoard = makeLargeBoardItems(700);
    const fullJsonChars = JSON.stringify(bigBoard).length;
    expect(fullJsonChars).toBeGreaterThan(MAX_LOCAL_CACHE_CHARS);

    h.list.mockResolvedValueOnce({ items: bigBoard, headSeq: 42 });
    const stop = subscribeActionBoardItems(() => {});
    try {
      await refreshActionBoardItems({ full: true });
      expect(readActionBoardReadStatus()).toEqual({ state: "current" });

      const persisted = h.storage.get("items:cache:v2") ?? "";
      expect(persisted.length).toBeGreaterThan(0);
      expect(persisted.length).toBeLessThanOrEqual(MAX_LOCAL_CACHE_CHARS);

      // In-memory store retains full uncompacted description & boardLinks.
      const inMemory = readActionBoardItems();
      expect(inMemory).toHaveLength(700);
      expect(inMemory[0].description.length).toBe(bigBoard[0].description.length);
      expect(inMemory[0].boardLinks?.length).toBe(1);

      // Because localStorage succeeded, boardHeadSeq stayed live (42) so the next
      // refresh uses incremental changesSince(42) instead of a full list().
      const updatedItem = { ...bigBoard[0], title: "Delta updated title", updatedAt: bigBoard[0].updatedAt + 5000 };
      h.changesSince.mockResolvedValueOnce({
        fullReload: false,
        items: [updatedItem],
        deletedItemIds: [],
        headSeq: 43,
      });
      await refreshActionBoardItems();
      expect(h.changesSince).toHaveBeenCalledTimes(1);
      expect(h.changesSince).toHaveBeenCalledWith(42);
      expect(h.list).toHaveBeenCalledTimes(1);
      expect(readActionBoardItems().find((it) => it.id === "item-0")?.title).toBe("Delta updated title");

      // Cross-window storage event writing a compacted snapshot drops fullFingerprint
      // in memory; the next refresh must fall back to a full authoritative list()
      // rather than patching a delta onto compacted items and permanently losing
      // descriptions / boardLinks.
      const compactedFromOtherWindow = JSON.stringify([
        {
          id: "item-0",
          title: "Compacted from window 2",
          status: "todo",
          description: "0:DDD",
          createdAt: bigBoard[0].createdAt,
          updatedAt: bigBoard[0].updatedAt + 9000,
          statusChangedAt: bigBoard[0].statusChangedAt,
        },
      ]);
      h.storage.set("items:cache:v2", compactedFromOtherWindow);
      h.emitKey("items:cache:v2");
      expect(readActionBoardItems()).toHaveLength(1);
      expect(readActionBoardItems()[0].boardLinks).toBeUndefined();

      const restoredBoard = [
        { ...bigBoard[0], title: "Restored full title", updatedAt: bigBoard[0].updatedAt + 10_000 },
        ...bigBoard.slice(1),
      ];
      h.list.mockResolvedValueOnce({ items: restoredBoard, headSeq: 44 });
      await refreshActionBoardItems();
      expect(h.changesSince).toHaveBeenCalledTimes(1);
      expect(h.list).toHaveBeenCalledTimes(2);
      const restored = readActionBoardItems();
      expect(restored).toHaveLength(700);
      expect(restored[0].title).toBe("Restored full title");
      expect(restored[0].description.length).toBe(bigBoard[0].description.length);
      expect(restored[0].boardLinks?.length).toBe(1);
    } finally {
      stop();
    }
  });

  it("skips mounting cards in folded Kanban columns and progressively windows large open columns", () => {
    const todoItems: ActionItem[] = Array.from({ length: 150 }, (_, idx) => ({
      ...EMPTY_DRAFT,
      id: `todo-${idx}`,
      ref: `T-${idx + 1}`,
      title: `Todo card ${idx}`,
      status: "todo",
      egregoreProjectId: "p1",
      createdAt: 1000 + idx,
      updatedAt: 1000 + idx,
      statusChangedAt: 1000 + idx,
    }));
    const doneItems: ActionItem[] = Array.from({ length: 80 }, (_, idx) => ({
      ...EMPTY_DRAFT,
      id: `done-${idx}`,
      ref: `T-${500 + idx}`,
      title: `Done card ${idx}`,
      status: "done",
      egregoreProjectId: "p1",
      createdAt: 1000 + idx,
      updatedAt: 1000 + idx,
      statusChangedAt: 1000 + idx,
    }));

    const { container, rerender } = render(
      <KanbanBoard
        scope="p1"
        items={[...todoItems, ...doneItems]}
        selectedId={null}
        onMove={vi.fn()}
        onSelect={vi.fn()}
        onOpenDetail={vi.fn()}
      />,
    );

    // Done starts folded: 0 Done cards mounted, count still shows 80.
    expect(screen.queryByText("Done card 0")).toBeNull();
    // Open Todo column mounts only KANBAN_COLUMN_PAGE_SIZE cards initially.
    expect(container.querySelectorAll("article.lens-board-kanban-card")).toHaveLength(KANBAN_COLUMN_PAGE_SIZE);
    const showMore = screen.getByRole("button", {
      name: `Show more (${150 - KANBAN_COLUMN_PAGE_SIZE} remaining)`,
    });
    expect(showMore).toBeTruthy();

    // Clicking Show more loads the next page.
    fireEvent.click(showMore);
    expect(container.querySelectorAll("article.lens-board-kanban-card")).toHaveLength(
      Math.min(150, KANBAN_COLUMN_PAGE_SIZE * 2),
    );

    // Selecting an item beyond the current page auto-expands the column to reveal it.
    rerender(
      <KanbanBoard
        scope="p1"
        items={[...todoItems, ...doneItems]}
        selectedId="todo-145"
        onMove={vi.fn()}
        onSelect={vi.fn()}
        onOpenDetail={vi.fn()}
      />,
    );
    expect(screen.getByText("Todo card 145")).toBeTruthy();
  });
});
