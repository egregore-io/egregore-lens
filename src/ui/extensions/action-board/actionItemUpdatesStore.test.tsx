// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { LensRuntimeProvider } from "@/runtime";
import type { LensRuntimeContract } from "@/runtime";
import type { ActionItemUpdate } from "@/runtime/types/projects";
import { useActionItemUpdates } from "./actionBoardStore";

function makeRuntime(listUpdates: ReturnType<typeof vi.fn>, addUpdate: ReturnType<typeof vi.fn>): LensRuntimeContract {
  return {
    actionItems: {
      listUpdates,
      addUpdate,
    },
  } as unknown as LensRuntimeContract;
}

describe("useActionItemUpdates", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads updates, refreshes on event/poll, and causes zero redraws when serialized payload is unchanged", async () => {
    const initial: ActionItemUpdate[] = [
      {
        id: "upd_1",
        itemId: "item-1",
        kind: "started",
        body: "Started work",
        findings: [],
        author: "navigator",
        source: "cli",
        auto: false,
        createdAt: 1000,
      },
    ];
    let current = initial;
    const listUpdates = vi.fn(async () => ({ updates: current.map((u) => ({ ...u })) }));
    const addUpdate = vi.fn(async () => {
      const added: ActionItemUpdate = {
        id: "upd_2",
        itemId: "item-1",
        kind: "sent_to_review",
        body: "Round 1 sent",
        findings: [],
        author: "user",
        source: "ui",
        auto: false,
        createdAt: 2000,
      };
      current = [added, ...current];
      return added;
    });

    let renders = 0;
    let latestState: ReturnType<typeof useActionItemUpdates> | null = null;
    function Probe({ itemId }: { itemId: string | null }) {
      renders += 1;
      latestState = useActionItemUpdates(itemId);
      return <div>{latestState.updates.map((u) => u.body).join("|")}</div>;
    }

    const runtime = makeRuntime(listUpdates, addUpdate);
    render(
      <LensRuntimeProvider runtime={runtime}>
        <Probe itemId="item-1" />
      </LensRuntimeProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latestState!.loading).toBe(false);
    expect(latestState!.updates).toHaveLength(1);
    expect(latestState!.updates[0].body).toBe("Started work");
    const rendersAfterInitial = renders;

    // Background safety polling is retired: advancing timers triggers zero unsolicited reads.
    const callsAfterInitial = listUpdates.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listUpdates.mock.calls.length).toBe(callsAfterInitial);
    expect(renders).toBe(rendersAfterInitial);

    // Focus refresh with identical data -> listUpdates called, ZERO extra React renders
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listUpdates.mock.calls.length).toBeGreaterThanOrEqual(callsAfterInitial + 1);
    expect(renders).toBe(rendersAfterInitial);

    // Refresh event when backend now has a new update -> updates & re-renders
    current = [
      {
        id: "upd_bus",
        itemId: "item-1",
        kind: "passed",
        body: "Passed review",
        findings: [],
        author: "peer",
        source: "bus",
        auto: false,
        createdAt: 3000,
      },
      ...current,
    ];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestState!.updates).toHaveLength(2);
    expect(latestState!.updates[0].body).toBe("Passed review");
    expect(renders).toBeGreaterThan(rendersAfterInitial);

    // addUpdate calls backend and refreshes list
    await act(async () => {
      await latestState!.addUpdate({ body: "Round 1 sent", kind: "sent_to_review" });
    });
    expect(addUpdate).toHaveBeenCalledWith({
      item_id: "item-1",
      body: "Round 1 sent",
      kind: "sent_to_review",
    });
    expect(latestState!.updates[0].id).toBe("upd_2");
  });
});
