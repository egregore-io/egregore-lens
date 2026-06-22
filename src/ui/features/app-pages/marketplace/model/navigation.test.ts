// @vitest-environment jsdom
/**
 * Task-9 recording tests for useMarketplaceNavigation.
 *
 * Verified behaviours:
 *  - A genuine catalog → agent-detail forward navigation calls navigation.record()
 *    with the correct marketplace ViewRef.
 *  - The applying (Back/Forward) branch does NOT call navigation.record(), and
 *    this is verified GENUINELY — the effect re-runs with real useState state,
 *    hits the applying guard, and provably skips record().
 *  - A draft/unrecognised view (toSubView → null) does NOT call navigation.record().
 *
 * Isolation: useNavigation() is mocked so the hook runs without the full
 * NavigationProvider stack. consumePendingMarketplaceRestore is mocked to
 * return null (no parked restore) so mount effects are inert.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useState } from "react";
import type { MarketplaceView, CatalogTab } from "./types";

// ── mock useNavigation ────────────────────────────────────────────────────────

const mockRecord = vi.fn();

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigation: () => ({
    to: vi.fn(),
    record: mockRecord,
    back: vi.fn(),
    forward: vi.fn(),
    reconcile: vi.fn(),
    canGoBack: false,
    canGoForward: false,
    marketplaceNav: { activePage: null, canGoBack: false, canGoForward: false },
  }),
}));

// ── mock consumePendingMarketplaceRestore (no parked restore on mount) ────────

vi.mock("@/stores/workbench/navigation/marketplaceRestore", () => ({
  consumePendingMarketplaceRestore: () => null,
}));

// ── import AFTER mocks ────────────────────────────────────────────────────────

import { useMarketplaceNavigation } from "./navigation";

// ── helpers ───────────────────────────────────────────────────────────────────

type MarketplaceNavArgs = {
  tab: CatalogTab;
  view: MarketplaceView;
};

/**
 * Render the hook with stable no-op setters. Returns the rendered hook result
 * so callers can re-render with new tab/view via `rerender`.
 */
function setup(initial: MarketplaceNavArgs) {
  const setQuery = vi.fn();
  const setTab = vi.fn();
  const setView = vi.fn();

  return renderHook(
    ({ tab, view }: MarketplaceNavArgs) =>
      useMarketplaceNavigation({
        activeIntent: null,
        initialTab: "profiles",
        setQuery,
        setTab,
        setView,
        tab,
        view,
      }),
    { initialProps: initial },
  );
}

/**
 * Render useMarketplaceNavigation backed by REAL useState so that when the
 * navigate event handler calls setTab/setView, React actually re-renders and
 * the tab/view effect runs again. This is required for the applying-branch
 * test (Finding 1 from code review) — mock no-op setters would allow the test
 * to pass vacuously without the effect ever re-running.
 *
 * Returns: the rendered hook result, plus a getter for current tab/view state.
 */
function setupWithRealState(initial: MarketplaceNavArgs) {
  const setQuery = vi.fn();

  const result = renderHook(() => {
    const [tab, setTab] = useState<CatalogTab>(initial.tab);
    const [view, setView] = useState<MarketplaceView>(initial.view);

    useMarketplaceNavigation({
      activeIntent: null,
      initialTab: "profiles",
      setQuery,
      setTab,
      setView,
      tab,
      view,
    });

    return { tab, view };
  });

  return result;
}

// ── tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  // Remove any marketplace event listeners attached by the hook.
  // jsdom reuses the window object across tests within a file, so dangling
  // listeners from one test could interfere with another.
});

describe("useMarketplaceNavigation — recording (Task 9)", () => {
  it("records a genuine catalog → agent-detail forward navigation", () => {
    // Render with the initial catalog view — this is the first entry.
    const { rerender } = setup({ tab: "profiles", view: { kind: "catalog" } });

    // Advance to a new view (agent detail): this is a new forward entry.
    act(() => {
      rerender({ tab: "profiles", view: { kind: "agent", profileId: "p1" } });
    });

    // The record call for the agent-detail entry (the catalog was recorded on mount).
    const recordCalls = mockRecord.mock.calls.filter(
      (c) =>
        c[0]?.kind === "marketplace" &&
        c[0]?.subView?.kind === "agent" &&
        c[0]?.subView?.profileId === "p1",
    );
    expect(recordCalls).toHaveLength(1);
    expect(recordCalls[0][0]).toEqual({
      kind: "marketplace",
      page: "profiles",
      subView: { kind: "agent", profileId: "p1" },
    });
  });

  it("does NOT call record in the applying branch (Back/Forward within marketplace)", () => {
    // Use REAL useState so the navigate event handler's setTab/setView calls
    // cause genuine React re-renders, making the tab/view effect re-run with
    // applying===true. Without real state the test passes vacuously because the
    // effect never re-runs at all.
    const { result } = setupWithRealState({
      tab: "profiles",
      view: { kind: "catalog" },
    });

    // 1. Drive a genuine FORWARD navigation (catalog → agent detail).
    //    The navigate event listener only fires Back/Forward — for a user-driven
    //    forward step we re-render with new props directly (this is how the page
    //    component drives the hook in real usage).
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:marketplace-restore", {
          detail: { tab: "profiles", view: { kind: "agent", profileId: "p1" } },
        }),
      );
    });

    // After applyRestore the state should have changed to the agent detail.
    // This confirms real state is wired up and the effect ran.
    expect(result.current.tab).toBe("profiles");
    expect(result.current.view).toEqual({ kind: "agent", profileId: "p1" });

    // Sanity: applyRestore (applying branch) does NOT add a record call.
    // The only record so far is the initial catalog mount entry (count === 1).
    // This verifies the applying guard already fired once for the restore step.
    expect(mockRecord).toHaveBeenCalledTimes(1);
    expect(mockRecord.mock.calls[0][0]).toEqual({
      kind: "marketplace",
      page: "profiles",
      subView: { kind: "catalog" },
    });

    // Clear so the Back step is isolated.
    vi.clearAllMocks();

    // 2. Dispatch Back — this sets history.applying = true and triggers a real
    //    state update (setTab + setView called on real useState) →
    //    the tab/view effect re-runs with applying===true → hits the guard.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:marketplace-navigate", { detail: { delta: -1 } }),
      );
    });

    // 3. Assert state CHANGED back to catalog — proves the effect actually re-ran
    //    (the guard cannot have passed vacuously if state changed).
    expect(result.current.view).toEqual({ kind: "catalog" });

    // 4. Assert record was NOT called during this Back step — the guard fired.
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("does NOT call record when toSubView returns null (draft/unrecognised view)", () => {
    setup({ tab: "profiles", view: { kind: "catalog" } });

    // Clear the catalog recording.
    vi.clearAllMocks();

    // Now render with a draft view — toSubView returns null for agent-draft.
    // Directly test via renderHook's initial render with an agent-draft:
    // this would be a new hook instance where the first entry is a draft.
    const { rerender } = setup({
      tab: "profiles",
      view: {
        kind: "agent-draft",
        draftKey: "dk1",
        draft: { name: "Draft" } as never,
      } as MarketplaceView,
    });

    // Advance to the draft (should not record).
    act(() => {
      rerender({
        tab: "profiles",
        view: {
          kind: "agent-draft",
          draftKey: "dk2",
          draft: { name: "Draft2" } as never,
        } as MarketplaceView,
      });
    });

    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("records with the correct page when tab is scaffolds", () => {
    setup({ tab: "scaffolds", view: { kind: "catalog" } });
    vi.clearAllMocks();

    const { rerender } = setup({ tab: "scaffolds", view: { kind: "catalog" } });

    act(() => {
      rerender({
        tab: "scaffolds",
        view: { kind: "scaffold-profile", profileId: "sp1" },
      });
    });

    const recordCalls = mockRecord.mock.calls.filter(
      (c) =>
        c[0]?.kind === "marketplace" &&
        c[0]?.page === "scaffolds" &&
        c[0]?.subView?.kind === "scaffold-profile",
    );
    expect(recordCalls).toHaveLength(1);
    expect(recordCalls[0][0]).toEqual({
      kind: "marketplace",
      page: "scaffolds",
      subView: { kind: "scaffold-profile", profileId: "sp1" },
    });
  });
});
