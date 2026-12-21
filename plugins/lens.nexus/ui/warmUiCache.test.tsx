// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerRoleAgentDriver,
  resetRoleAgentDriverForTest,
  type RoleAgentDriver,
} from "@/stores/roles";
import type { NexusMember } from "./model";
import type { NexusUi } from "./runtime";
import { useAgentGrants } from "./components/agentShared";
import { invalidateAgentGrantsCache, WARM_UI_CACHE_TTL_MS } from "./warmUiCache";

afterEach(() => {
  cleanup();
  resetRoleAgentDriverForTest();
});

function makeMember(agentId = "a_runner"): NexusMember {
  return {
    agentId,
    name: "runner",
    sessionId: "s_runner",
    agent: "agy",
    presence: "online",
  } as NexusMember;
}

describe("warmUiCache / useAgentGrants invalidation", () => {
  it("clears all runtimeCwd variants on agent write, reacts to sourceEpoch, honors push invalidation, and revalidates after TTL", async () => {
    let sourceEpoch = "epoch-1";
    const storeListeners = new Set<() => void>();
    const ui = {
      ctx: { fail: vi.fn() },
      store: {
        getSnapshot: () => ({ sourceEpoch }),
        subscribe: (fn: () => void) => {
          storeListeners.add(fn);
          return () => storeListeners.delete(fn);
        },
      },
    } as unknown as NexusUi;

    let readCount = 0;
    const driver = {
      readAgentConfig: vi.fn(async () => {
        readCount += 1;
        return {
          harness: "agy",
          scopes: [],
          effective: { skills: [], mcpServers: [] },
          revision: readCount,
        } as never;
      }),
      listAgentLibrary: vi.fn(async () => ({
        skills: [],
        mcpServers: [],
      }) as never),
      setAgentConfigScope: vi.fn(async () => ({ ok: true }) as never),
    } as unknown as RoleAgentDriver;

    const unregister = registerRoleAgentDriver(driver);
    try {
      let latestWrite: ReturnType<typeof useAgentGrants>["write"] | null = null;
      function Probe({ cwd }: { cwd: string }) {
        const grants = useAgentGrants(ui, makeMember("a_runner"), cwd);
        latestWrite = grants.write;
        return (
          <div data-testid="rev">
            {(grants.config as { revision?: number } | null)?.revision ?? "none"}
          </div>
        );
      }

      // 1. Mount with cwd A -> reads once and caches.
      const viewA = render(<Probe cwd="/repo-a" />);
      await waitFor(() => expect(viewA.getByTestId("rev").textContent).toBe("1"));
      expect(driver.readAgentConfig).toHaveBeenCalledTimes(1);
      viewA.unmount();

      // 2. Mount with cwd B -> separate cache entry (reads #2), then write on agent:a_runner.
      const viewB = render(<Probe cwd="/repo-b" />);
      await waitFor(() => expect(viewB.getByTestId("rev").textContent).toBe("2"));
      expect(driver.readAgentConfig).toHaveBeenCalledTimes(2);

      await act(async () => {
        latestWrite?.({ scope: "agent:a_runner", harness: "agy", skills: [] } as never);
      });
      await waitFor(() => expect(viewB.getByTestId("rev").textContent).toBe("3"));
      viewB.unmount();

      // 3. Returning to cwd A must NOT see stale rev=1 because write() cleared ALL cwd variants for a_runner!
      const viewA2 = render(<Probe cwd="/repo-a" />);
      await waitFor(() => expect(viewA2.getByTestId("rev").textContent).toBe("4"));

      // 4. Reactive sourceEpoch change invalidates and re-reads while mounted.
      act(() => {
        sourceEpoch = "epoch-2";
        for (const fn of storeListeners) fn();
      });
      await waitFor(() => expect(viewA2.getByTestId("rev").textContent).toBe("5"));

      // 5. Gateway push invalidation re-reads while mounted.
      act(() => {
        invalidateAgentGrantsCache(ui);
      });
      await waitFor(() => expect(viewA2.getByTestId("rev").textContent).toBe("6"));
      viewA2.unmount();

      // 6. After WARM_UI_CACHE_TTL_MS expires, remount paints cached rev=6 and revalidates to rev=7.
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + WARM_UI_CACHE_TTL_MS + 100);
      try {
        const viewA3 = render(<Probe cwd="/repo-a" />);
        await waitFor(() => expect(viewA3.getByTestId("rev").textContent).toBe("7"));
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      unregister();
    }
  });
});
