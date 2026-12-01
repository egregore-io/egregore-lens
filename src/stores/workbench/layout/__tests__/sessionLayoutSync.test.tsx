// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionUiHydration } from "@/lib/sessionEvents";
import { installLensRuntime } from "@/runtime";
import { useSessionStore as useSessionSliceStore } from "@/stores/session/store/sessionStore";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import {
  resetPreviewPlacementForTest,
  setPreviewPlacement,
} from "@/stores/workbench/explorer/previewPlacement";
import { LayoutStoreProvider, setActiveViewSlotLocks, useLayoutPort } from "..";
import { serializeLayout, TILING_LAYOUT_STORAGE_KEY } from "../persistence";
import { createDefaultLayout, createIdFactory } from "@/ui/workbench/protocol";

const getUiHydration = vi.fn<(sessionId: string) => Promise<SessionUiHydration>>();
const upsertUiState = vi.fn();
const runtime = { sessions: { getUiHydration, upsertUiState } };

vi.mock("@/runtime", async (importActual) => {
  const actual = await importActual<typeof import("@/runtime")>();
  return {
    ...actual,
    useLensRuntime: () => runtime,
    useLensRuntimeOptional: () => runtime,
  };
});

function makeHydration(
  sessionId: string,
  layout: Record<string, unknown>,
): SessionUiHydration {
  return {
    state: {
      session_id: sessionId,
      version: 1,
      updated_at_ms: Date.now(),
      active_surface: "chat",
      maximized_surface: null,
      layout,
      counters: {},
      selection: {},
      payload: {},
    },
    surfaces: {},
    rows: {},
  };
}

let latestLayout!: ReturnType<typeof useLayoutPort>;

function LayoutProbe() {
  const layout = useLayoutPort();
  latestLayout = layout;
  return (
    <div>
      <div data-testid="bottom-mode">{layout.state.regions.bottom.mode}</div>
      <div data-testid="left-mode">{layout.state.regions.left.mode}</div>
      <div data-testid="right-mode">{layout.state.regions.right.mode}</div>
    </div>
  );
}

function mountLayout(props: { ephemeral?: boolean } = {}) {
  return render(
    <WorkbenchEngineProvider>
      <LayoutStoreProvider ephemeral={props.ephemeral}>
        <LayoutProbe />
      </LayoutStoreProvider>
    </WorkbenchEngineProvider>,
  );
}

describe("LayoutStoreProvider session layout sync", () => {
  beforeEach(() => {
    window.localStorage.clear();
    setActiveViewSlotLocks({});
    resetPreviewPlacementForTest();
    useSessionSliceStore.setState({ currentSessionId: null, sessions: {} });
    getUiHydration.mockReset();
    upsertUiState.mockReset();
    upsertUiState.mockImplementation(async (sessionId: string, patch) => ({
      session_id: sessionId,
      version: 1,
      updated_at_ms: Date.now(),
      active_surface: "chat",
      maximized_surface: null,
      layout: patch.layout ?? {},
      counters: {},
      selection: {},
      payload: {},
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    setActiveViewSlotLocks({});
    resetPreviewPlacementForTest();
    useSessionSliceStore.setState({ currentSessionId: null, sessions: {} });
    cleanup();
    vi.restoreAllMocks();
  });

  it("mounts safely without SessionStoreProvider or full runtime methods", () => {
    installLensRuntime({} as never);
    useSessionSliceStore.setState({ currentSessionId: "session-minimal" });
    const prevHydration = runtime.sessions.getUiHydration;
    const prevUpsert = runtime.sessions.upsertUiState;
    (runtime as { sessions: Record<string, unknown> }).sessions = {};
    try {
      mountLayout();
      expect(screen.getByTestId("left-mode").textContent).toBe("open");
      expect(screen.getByTestId("right-mode").textContent).toBe("closed");
      expect(screen.getByTestId("bottom-mode").textContent).toBe("closed");
    } finally {
      (runtime as { sessions: Record<string, unknown> }).sessions = {
        getUiHydration: prevHydration,
        upsertUiState: prevUpsert,
      };
    }
  });

  it("hydrates bottom/left/right from sessionLayout, respects slot locks, and avoids persisting the hydrated snapshot", async () => {
    useSessionSliceStore.setState({ currentSessionId: "session-1" });
    setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
    getUiHydration.mockResolvedValue(
      makeHydration("session-1", {
        dockOpen: true,
        railOpen: false,
        sideOpen: true,
      }),
    );

    mountLayout();

    await waitFor(() => {
      expect(screen.getByTestId("bottom-mode").textContent).toBe("open");
      expect(screen.getByTestId("left-mode").textContent).toBe("closed");
    });
    // Locked-closed right slot must not be reopened by hydration.
    expect(screen.getByTestId("right-mode").textContent).toBe("closed");

    // Hydration itself must not trigger an immediate write-back.
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(upsertUiState).not.toHaveBeenCalled();
  });

  it("skips no-op commits when hydrated state already matches and still persists the first user toggle", async () => {
    useSessionSliceStore.setState({ currentSessionId: "session-noop" });
    // Default layout has left=open, right=closed, bottom=closed.
    getUiHydration.mockResolvedValue(
      makeHydration("session-noop", {
        dockOpen: false,
        railOpen: true,
        sideOpen: false,
      }),
    );

    mountLayout();
    await waitFor(() => {
      expect(getUiHydration).toHaveBeenCalledWith("session-noop");
    });

    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(upsertUiState).not.toHaveBeenCalled();

    act(() => {
      latestLayout.restoreRegion("bottom");
    });
    await waitFor(() => {
      expect(upsertUiState).toHaveBeenCalledWith("session-noop", {
        layout: {
          dockOpen: true,
          railOpen: true,
          sideOpen: false,
        },
      });
    });
  });

  it("debounces persistence by 140ms and cancels pending timer on unmount", async () => {
    useSessionSliceStore.setState({ currentSessionId: "session-debounce" });
    getUiHydration.mockResolvedValue(
      makeHydration("session-debounce", {
        dockOpen: false,
        railOpen: true,
        sideOpen: false,
      }),
    );

    const view = mountLayout();
    await waitFor(() => {
      expect(getUiHydration).toHaveBeenCalledWith("session-debounce");
    });
    // Flush microtasks so hydration effect finishes before enabling fake timers.
    await act(async () => {
      await Promise.resolve();
    });

    vi.useFakeTimers();

    act(() => {
      latestLayout.restoreRegion("bottom");
      latestLayout.restoreRegion("right");
    });

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(upsertUiState).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(upsertUiState).toHaveBeenCalledTimes(1);
    expect(upsertUiState).toHaveBeenCalledWith("session-debounce", {
      layout: {
        dockOpen: true,
        railOpen: true,
        sideOpen: true,
      },
    });

    // Pending timer on unmount must not fire.
    upsertUiState.mockClear();
    act(() => {
      latestLayout.closeRegion("bottom");
    });
    view.unmount();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(upsertUiState).not.toHaveBeenCalled();
  });

  it("skips hydration and persistence when ephemeral is true", async () => {
    useSessionSliceStore.setState({ currentSessionId: "session-ephemeral" });
    getUiHydration.mockResolvedValue(
      makeHydration("session-ephemeral", {
        dockOpen: true,
        railOpen: false,
        sideOpen: true,
      }),
    );

    mountLayout({ ephemeral: true });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(getUiHydration).not.toHaveBeenCalled();
    expect(screen.getByTestId("left-mode").textContent).toBe("open");
    expect(screen.getByTestId("bottom-mode").textContent).toBe("closed");

    act(() => {
      latestLayout.restoreRegion("bottom");
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(upsertUiState).not.toHaveBeenCalled();
  });

  it("cleans transient regions on session-to-draft while preserving T-653 pinned files and re-hydrates on next session", async () => {
    setPreviewPlacement("pinned");
    useSessionSliceStore.setState({ currentSessionId: "session-a" });
    getUiHydration.mockImplementation(async (id: string) => {
      if (id === "session-a") {
        return makeHydration(id, { dockOpen: true, railOpen: true, sideOpen: false });
      }
      return makeHydration(id, { dockOpen: true, railOpen: false, sideOpen: false });
    });

    mountLayout();
    await waitFor(() => {
      expect(screen.getByTestId("bottom-mode").textContent).toBe("open");
    });

    // Open pinned files in right region and a surface in bottom.
    act(() => {
      latestLayout.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        placement: "tab",
      });
    });
    expect(screen.getByTestId("right-mode").textContent).toBe("open");

    // Transition session -> draft: bottom closes and drops tree, pinned files in right stays open.
    act(() => {
      useSessionSliceStore.setState({ currentSessionId: null });
    });
    await waitFor(() => {
      expect(screen.getByTestId("bottom-mode").textContent).toBe("closed");
    });
    expect(screen.getByTestId("right-mode").textContent).toBe("open");
    expect(
      Object.values(latestLayout.state.surfaces).some((s) => s.kind === "files"),
    ).toBe(true);

    // Transition draft -> session-a again: must re-hydrate because restoredSessionRef was reset.
    act(() => {
      useSessionSliceStore.setState({ currentSessionId: "session-a" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("bottom-mode").textContent).toBe("open");
    });

    // Transition to session-b hydrates session-b's saved rail/dock state.
    act(() => {
      useSessionSliceStore.setState({ currentSessionId: "session-b" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("left-mode").textContent).toBe("closed");
      expect(screen.getByTestId("bottom-mode").textContent).toBe("open");
    });
  });

  it("clears stale orphan maximized surfaces on initial boot and restoreLayout", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const staleBoot = {
      ...base,
      maximized: {
        surfaceId: "missing-surface",
        regionId: "right" as const,
        restore: { tree: null, activeSurfaceId: null },
      },
    };
    window.localStorage.setItem(
      TILING_LAYOUT_STORAGE_KEY,
      serializeLayout(staleBoot),
    );

    mountLayout();
    expect(latestLayout.state.maximized).toBeNull();

    const staleRestore = {
      ...latestLayout.state,
      surfaces: {
        ...latestLayout.state.surfaces,
        "orphan-surface": {
          id: "orphan-surface",
          kind: "files" as const,
          title: "Files",
          closePolicy: "close-region-if-last" as const,
          regionAffinity: "right" as const,
        },
      },
      maximized: {
        surfaceId: "orphan-surface",
        regionId: "right" as const,
        restore: { tree: null, activeSurfaceId: "orphan-surface" },
      },
    };
    act(() => {
      latestLayout.restoreLayout(staleRestore);
    });
    expect(latestLayout.state.maximized).toBeNull();
    expect(latestLayout.state.surfaces["orphan-surface"]).toBeUndefined();
  });

  it("ignores stale upsertUiState completions from a previous session without breaking the active session", async () => {
    let resolveStaleUpsert!: (value: Record<string, unknown>) => void;
    const staleUpsertPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveStaleUpsert = resolve;
    });

    useSessionSliceStore.setState({ currentSessionId: "session-a" });
    getUiHydration.mockImplementation(async (id: string) =>
      makeHydration(id, { dockOpen: false, railOpen: true, sideOpen: false }),
    );
    upsertUiState.mockImplementation((sessionId: string) => {
      if (sessionId === "session-a") return staleUpsertPromise;
      return Promise.resolve({
        session_id: sessionId,
        version: 1,
        updated_at_ms: Date.now(),
        active_surface: "chat",
        maximized_surface: null,
        layout: { dockOpen: true, railOpen: true, sideOpen: false },
        counters: {},
        selection: {},
        payload: {},
      });
    });

    mountLayout();
    await waitFor(() => {
      expect(getUiHydration).toHaveBeenCalledWith("session-a");
    });

    // Trigger a debounced persist for session-a, then flush its 140ms timer so
    // upsertUiState("session-a") is in-flight.
    act(() => {
      latestLayout.restoreRegion("bottom");
    });
    await waitFor(() => {
      expect(upsertUiState).toHaveBeenCalledWith("session-a", {
        layout: { dockOpen: true, railOpen: true, sideOpen: false },
      });
    });

    // Switch to session-b and resolve its hydration BEFORE session-a's upsert settles.
    act(() => {
      useSessionSliceStore.setState({ currentSessionId: "session-b" });
    });
    await waitFor(() => {
      expect(getUiHydration).toHaveBeenCalledWith("session-b");
    });
    await waitFor(() => {
      expect(screen.getByTestId("bottom-mode").textContent).toBe("closed");
    });

    // Now resolve the stale session-a upsert; it must not overwrite session-b's state.
    await act(async () => {
      resolveStaleUpsert({
        session_id: "session-a",
        version: 1,
        updated_at_ms: Date.now(),
        active_surface: "chat",
        maximized_surface: null,
        layout: { dockOpen: true, railOpen: true, sideOpen: false },
        counters: {},
        selection: {},
        payload: {},
      });
      await staleUpsertPromise;
    });

    // A subsequent toggle in session-b must still persist to session-b.
    upsertUiState.mockClear();
    act(() => {
      latestLayout.restoreRegion("bottom");
    });
    await waitFor(() => {
      expect(upsertUiState).toHaveBeenCalledWith("session-b", {
        layout: { dockOpen: true, railOpen: true, sideOpen: false },
      });
    });
  });

  it("does not strand skipNextLayoutPersistRef when hydrating false over a collapsed region", async () => {
    useSessionSliceStore.setState({ currentSessionId: "session-collapsed" });
    getUiHydration.mockResolvedValue(
      makeHydration("session-collapsed", {
        dockOpen: false,
        railOpen: true,
        sideOpen: false,
      }),
    );

    mountLayout();
    // Collapse bottom before hydration finishes: bottom.mode === "collapsed" (open === false).
    act(() => {
      latestLayout.restoreRegion("bottom");
      latestLayout.collapseRegion("bottom");
    });
    expect(latestLayout.state.regions.bottom.mode).toBe("collapsed");

    await waitFor(() => {
      expect(getUiHydration).toHaveBeenCalledWith("session-collapsed");
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(upsertUiState).not.toHaveBeenCalled();

    // A real user toggle afterwards must still persist (not be swallowed).
    act(() => {
      latestLayout.restoreRegion("right");
    });
    await waitFor(() => {
      expect(upsertUiState).toHaveBeenCalledWith("session-collapsed", {
        layout: { dockOpen: false, railOpen: true, sideOpen: true },
      });
    });
  });
});
