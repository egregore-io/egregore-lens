// @vitest-environment jsdom
// Failure exits of the Action Board store, through the real path (fake
// backend behind lensElectron, decoder, bridge, host runtime functions,
// store). A failing localStorage write (QuotaExceededError) is the cache
// failing, not the backend: it must not leave the store believing a persist
// is still pending (every later refresh would be dropped until reload), must
// not skip the backend write, and must not turn a successful backend write
// into a rejected one. Ported from the review witness
// /tmp/bravo-action-cce140a-review/regression.test.tsx (test 3), inverted.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import {
  readActionBoardItems,
  readActionBoardItemReadWitness,
  refreshActionBoardItems,
  subscribeActionBoardItems,
  updateActionBoardItem,
  usePersistentActionItems,
} from "@/ui/extensions/action-board/actionBoardStore";
import { updateActionItem } from "@/ui/extensions/host";
import { getLensRuntime, installLensRuntime, lensRuntimeVisit } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
} from "./__tests__/fakeActionItemsBackend";

const backend = createFakeActionItemsBackend();

function action(id: string, patch: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    title: "Before",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
    metadata: {},
  } as PersistedActionItem;
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function quotaExceededOnce() {
  return vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("Quota exceeded", "QuotaExceededError");
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
    }),
  );
  backend.table.set("t2", action("t2"));
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  backend.state.hold = false;
  backend.releaseHeld();
  cleanup();
  await flush();
  vi.restoreAllMocks();
  delete window.lensElectron;
});

describe("Action Board store cache-write failures", () => {
  it("still persists a board edit whose cache write fails, and applies later refreshes", async () => {
    function Board() {
      const [items, setItems] = usePersistentActionItems();
      return (
        <div>
          <span aria-label="titles">{items.map((item) => item.title).join(",")}</span>
          <button
            type="button"
            onClick={() =>
              setItems((current) => current.map((item) => ({ ...item, title: "Local edit" })))
            }
          >
            edit
          </button>
        </div>
      );
    }
    render(
      <Bridge>
        <Board />
      </Bridge>,
    );
    await waitFor(() => expect(screen.getByLabelText("titles").textContent).toBe("Before"));
    await flush();

    const write = quotaExceededOnce();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "edit" }));
    });
    await flush();
    write.mockRestore();

    expect(backend.table.get("t2")?.title).toBe("Local edit");
    expect(warn).toHaveBeenCalled();

    // Storage has recovered; another writer's change must reach the cache.
    await act(async () => {
      await updateActionItem("t2", { title: "Backend current" });
    });
    await flush();
    await flush();
    expect(readActionBoardItems()[0]?.title).toBe("Backend current");
    expect(screen.getByLabelText("titles").textContent).toBe("Backend current");
  });

  it("resolves the store writer with the backend's item when caching it fails", async () => {
    function Subscriber() {
      const [items, setItems] = useState(readActionBoardItems);
      useEffect(() => subscribeActionBoardItems(() => setItems(readActionBoardItems())), []);
      return <span aria-label="statuses">{items.map((item) => item.status).join(",")}</span>;
    }
    render(
      <Bridge>
        <Subscriber />
      </Bridge>,
    );
    await act(async () => {
      await refreshActionBoardItems();
    });
    expect(screen.getByLabelText("statuses").textContent).toBe("todo");

    const write = quotaExceededOnce();
    let returned: PersistedActionItem | undefined;
    let failure: unknown;
    await act(async () => {
      try {
        returned = await updateActionBoardItem("t2", { status: "blocked" });
      } catch (error) {
        failure = error;
      }
    });
    write.mockRestore();

    expect(failure).toBeUndefined();
    expect(returned).toMatchObject(backend.table.get("t2")!);
    expect(returned?.status).toBe("blocked");
    expect(returned?.updateCount).toBe(1);

    await act(async () => {
      await refreshActionBoardItems();
    });
    await flush();
    expect(readActionBoardItems()[0]?.status).toBe("blocked");
    expect(screen.getByLabelText("statuses").textContent).toBe("blocked");
  });

  it("resolves a refresh whose cache write fails, and applies the next one", async () => {
    await refreshActionBoardItems();
    backend.table.set("t2", action("t2", { title: "Newer", updatedAt: 2 }));

    const write = quotaExceededOnce();
    await expect(refreshActionBoardItems()).resolves.toEqual(expect.any(Array));
    write.mockRestore();
    expect(readActionBoardItems()[0]?.title).toBe("Before");
    expect(readActionBoardItemReadWitness()).toBeNull();

    await refreshActionBoardItems();
    expect(readActionBoardItems()[0]?.title).toBe("Newer");
    expect(readActionBoardItemReadWitness()?.items[0]).toBe(readActionBoardItems()[0]);
  });
});

it("does not witness a held read after reinstalling the same runtime door", async () => {
  const runtime = getLensRuntime();
  await refreshActionBoardItems();
  expect(readActionBoardItemReadWitness()?.visit).toBe(lensRuntimeVisit());
  backend.state.hold = true;
  const oldRead = refreshActionBoardItems();
  await waitFor(() => expect(backend.state.held).toHaveLength(1));

  installLensRuntime(createTestRuntime());
  installLensRuntime(runtime); // Same door, new visit.
  expect(readActionBoardItemReadWitness()).toBeNull();
  backend.table.set("t2", action("t2", { title: "After reinstall" }));
  backend.releaseHeld(1);
  await waitFor(() => expect(backend.state.held).toHaveLength(1));
  expect(readActionBoardItemReadWitness()).toBeNull();

  backend.state.hold = false;
  backend.releaseHeld();
  await oldRead;
  const witness = readActionBoardItemReadWitness();
  expect(witness?.visit).toBe(lensRuntimeVisit());
  expect(witness?.items[0]?.title).toBe("After reinstall");
  expect(witness?.items[0]).toBe(readActionBoardItems()[0]);
});

describe("store writer: out-of-order results for one item", () => {
  it("never lets an older write's late result replace a newer one in the cache", async () => {
    const { readActionBoardItems, refreshActionBoardItems, updateActionBoardItem } = await import(
      "@/ui/extensions/action-board/actionBoardStore"
    );
    backend.table.set("t2", action("t2", { title: "Before" }));
    await refreshActionBoardItems();
    const original = window.lensElectron!.invoke;
    const held: Array<(value: unknown) => void> = [];
    window.lensElectron!.invoke = ((command: string, args: Record<string, unknown>) =>
      command === "projects.action_item_update"
        ? new Promise<unknown>((resolve) => held.push(resolve))
        : original(command, args)) as typeof original;
    const older = updateActionBoardItem("t2", { title: "Older" });
    const newer = updateActionBoardItem("t2", { title: "Newer" });
    await flush();
    held[1]({ ...backend.table.get("t2")!, title: "Newer", updatedAt: 3 });
    await newer;
    held[0]({ ...backend.table.get("t2")!, title: "Older", updatedAt: 2 });
    // The older write's outcome is still reported as it was.
    await expect(older).resolves.toMatchObject({ title: "Older" });
    expect(readActionBoardItems().find((item) => item.id === "t2")?.title).toBe("Newer");
    window.lensElectron!.invoke = original;
  });
});
