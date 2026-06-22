// Handler-effects test for the augment activation branch.
// The spec prescribes the jsdom per-file environment pragma for localStorage
// access, but jsdom is not installed in this project. The project convention
// is to mock window.localStorage on globalThis (see windowSlice.test.ts:169-196).
// This file follows the same convention so no new dependencies are needed.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { activateAugmentView, type AugmentLayout } from "./viewActivation";
import type { WorkbenchViewComposition } from "@/ui/workbench/contracts/types";
import { defaultExit } from "@/ui/workbench/contracts/regionExit";

const RESTORE_KEY = "lens.view-restore.v1"; // the takeover snapshot key

function comp(): WorkbenchViewComposition {
  return {
    id: "aug", title: "Augment", regions: {}, rails: {},
    surfaces: [{ surfaceId: "s1", kind: "extension", regionAffinity: "right", title: "S1" }],
    focusSurfaceId: null,
    exit: defaultExit({ claimKind: "takeover-view", viewId: "aug" }),
    mode: "augment",
  } as WorkbenchViewComposition;
}

function fakeLayout(): AugmentLayout & { opened: string[] } {
  const opened: string[] = [];
  return {
    // `regions` is required: applyAugmentActivation reads
    // state.regions[seed.regionAffinity] (effective-tree exclusivity check) BEFORE
    // opening. Empty trees → no exclusive holder → seeds open normally.
    state: {
      surfaces: {},
      regions: {
        main: { tree: null }, right: { tree: null },
        bottom: { tree: null }, left: { tree: null },
      },
    } as unknown as AugmentLayout["state"],
    openSurface: () => { const id = `s${opened.length + 1}`; opened.push(id); return id; },
    closeSurface: vi.fn(),
    focusSurface: vi.fn(),
    restoreSurfaceSnapshot: vi.fn(),
    opened,
  };
}

// Set up a mock window.localStorage so viewActivation's writeRestoreSnapshot
// targets the same store we assert against — matching project convention.
const mockStore = new Map<string, string>();
const mockLocalStorage = {
  getItem: (k: string) => mockStore.get(k) ?? null,
  setItem: (k: string, v: string) => { mockStore.set(k, v); },
  removeItem: (k: string) => { mockStore.delete(k); },
};

const globalRef = globalThis as { window?: unknown };

describe("activateAugmentView — handler effects", () => {
  beforeEach(() => {
    mockStore.clear();
    globalRef.window = { localStorage: mockLocalStorage };
  });
  afterEach(() => {
    globalRef.window = undefined;
  });

  it("sets slot locks (when policy is non-empty), opens surfaces, and writes NO restore snapshot", () => {
    const setSlotLocks = vi.fn();
    const applyRegionPoliciesLocal = vi.fn();
    const layout = fakeLayout();
    // Give the view a slot policy so activateAugmentView actually calls setSlotLocks.
    const view = { id: "aug", title: "Augment", slots: { right: { mode: "locked-closed" } } } as never;
    // Use a composition with an explicit region mode so viewSlotPoliciesForComposition returns a non-empty set.
    const composition: WorkbenchViewComposition = {
      ...comp(),
      regions: { right: { mode: "closed" } as never },
    };

    activateAugmentView({ layout, setSlotLocks, applyRegionPolicies: applyRegionPoliciesLocal, getSlotLocks: () => ({}) }, "aug", view, composition);

    expect(setSlotLocks).toHaveBeenCalledOnce();
    expect(applyRegionPoliciesLocal).toHaveBeenCalledOnce();
    expect(layout.opened.length).toBeGreaterThan(0);
    // The crux: augment must not persist a takeover restore snapshot.
    expect(mockLocalStorage.getItem(RESTORE_KEY)).toBeNull();
  });
});
