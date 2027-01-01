import { afterEach, describe, expect, it, vi } from "vitest";
import { deserializeLayout, serializeLayout } from "@/stores/workbench/layout";
import {
  createDefaultLayout,
  createIdFactory,
  getWorkbenchView,
  replaceRegionSurface,
  type WorkbenchSlots,
  viewCompositionForView,
} from "@/ui/workbench/protocol";
import {
  deactivationFallbackForComposition,
  deactivationPlanForComposition,
  leftPaneContributionIdsForRestoreSnapshot,
  viewMainSurfacePresent,
} from "./viewActivation";
import "@/ui/workbench/views/register";
import {
  newlyCreatedSurfaceIds,
  assertAugmentSurfaceAdditive,
  applyAugmentActivation,
  applyAugmentDeactivation,
  activateAugmentView,
  deactivateAugmentView,
  type AugmentLayout,
} from "./viewActivation";
import type { WorkbenchViewComposition } from "@/ui/workbench/contracts/types";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import type { ViewSlotLocks } from "@/stores/workbench/layout";
import { defaultExit } from "@/ui/workbench/contracts/regionExit";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";

function comp(overrides: Partial<WorkbenchViewComposition> = {}): WorkbenchViewComposition {
  return {
    id: "aug",
    title: "Augment",
    regions: {},
    rails: {},
    surfaces: [
      { surfaceId: "files", kind: "extension", regionAffinity: "right", title: "Files" },
      { surfaceId: "notes", kind: "extension", regionAffinity: "right", title: "Notes" },
    ],
    focusSurfaceId: null,
    exit: defaultExit({ claimKind: "takeover-view", viewId: "aug" }),
    mode: "augment",
    ...overrides,
  };
}

// A fake layout that returns scripted ids from openSurface and records closes.
// `exclusiveRegions` lists regions whose tree should report as holding an
// exclusive surface (drives the additivity skip path).
function fakeLayout(opts: {
  existing: string[];
  open: (input: unknown) => string;
  exclusiveRegions?: readonly string[];
}): AugmentLayout & { closed: string[]; focused: string[]; opened: string[] } {
  const closed: string[] = [];
  const focused: string[] = [];
  const opened: string[] = [];
  // Seed an exclusive surface into each flagged region's tree so the real
  // regionHoldsExclusiveSurface(surfaces, tree) returns true for it.
  const surfaces: Record<string, { id: string; regionClaim?: string }> =
    Object.fromEntries(opts.existing.map((id) => [id, { id }]));
  const regions: Record<string, { tree: unknown }> = {
    main: { tree: null }, right: { tree: null }, bottom: { tree: null }, left: { tree: null },
  };
  for (const r of opts.exclusiveRegions ?? []) {
    const exId = `excl-${r}`;
    surfaces[exId] = { id: exId, regionClaim: "exclusive" };
    // A real TileLeaf (tiling.ts:96-101): `{ id, type:"leaf", surfaceId }`. leaves()
    // returns it and leafSurfaceIds() yields [exId], so the exported
    // regionHoldsExclusiveSurface finds the exclusive holder and returns true.
    regions[r] = { tree: { id: `leaf-${r}`, type: "leaf" as const, surfaceId: exId } };
  }
  return {
    state: { surfaces, regions } as unknown as AugmentLayout["state"],
    openSurface: (input) => { const id = opts.open(input); opened.push(id); return id; },
    closeSurface: (id) => { closed.push(id); },
    focusSurface: (id) => { focused.push(id); },
    restoreSurfaceSnapshot: () => undefined,
    closed, focused, opened,
  };
}

describe("newlyCreatedSurfaceIds", () => {
  it("returns only ids absent from the before-set, de-duplicated", () => {
    const before = new Set(["a", "b"]);
    expect(newlyCreatedSurfaceIds(before, ["a", "c", "c", "d"])).toEqual(["c", "d"]);
  });
  it("returns empty when every returned id pre-existed", () => {
    expect(newlyCreatedSurfaceIds(new Set(["a"]), ["a", "a"])).toEqual([]);
  });
});

describe("assertAugmentSurfaceAdditive", () => {
  it("throws on a locked augment surface seed", () => {
    expect(() =>
      assertAugmentSurfaceAdditive({
        surfaceId: "x", kind: "extension", regionAffinity: "right", closePolicy: "locked", title: "X",
      }),
    ).toThrow(/locked/i);
  });
  it("throws on a region-exclusive augment surface seed", () => {
    expect(() =>
      assertAugmentSurfaceAdditive({
        surfaceId: "x", kind: "extension", regionAffinity: "right", regionClaim: "exclusive", title: "X",
      }),
    ).toThrow(/exclusive|additive/i);
  });
  it("accepts an additive, closeable seed", () => {
    expect(() =>
      assertAugmentSurfaceAdditive({
        surfaceId: "x", kind: "extension", regionAffinity: "right", title: "X",
      }),
    ).not.toThrow();
  });
});

describe("augment activation/deactivation lifecycle", () => {
  // The augmentActivationRecord in viewActivation.ts is module-level. Tests that
  // activate but don't deactivate must clear the record so later tests start fresh.
  afterEach(() => {
    const noop: AugmentLayout = {
      state: { surfaces: {}, regions: {} } as unknown as AugmentLayout["state"],
      openSurface: () => "",
      closeSurface: () => undefined,
      focusSurface: () => undefined,
      restoreSurfaceSnapshot: () => undefined,
    };
    applyAugmentDeactivation(noop, "aug");
  });

  it("records ONLY newly-created surfaces and closes exactly those on deactivate", () => {
    // "files" dedupes onto an existing surface; "notes" is new.
    const ids: Record<string, string> = { files: "existing-files", notes: "new-notes" };
    let i = 0;
    const order = ["files", "notes"];
    const layout = fakeLayout({
      existing: ["existing-files"],
      open: () => ids[order[i++]],
    });
    applyAugmentActivation(layout, "aug", comp());
    applyAugmentDeactivation(layout, "aug");
    // existing-files was reused → never recorded → never closed.
    expect(layout.closed).toEqual(["new-notes"]);
  });

  it("deactivation with no record is a safe no-op", () => {
    const layout = fakeLayout({ existing: [], open: () => "whatever" });
    applyAugmentDeactivation(layout, "never-activated");
    expect(layout.closed).toEqual([]);
  });

  it("activation throws (and opens nothing) when a seed is locked", () => {
    const layout = fakeLayout({ existing: [], open: () => "x" });
    const locked = comp({
      surfaces: [{ surfaceId: "x", kind: "extension", regionAffinity: "right", closePolicy: "locked", title: "X" } as never],
    });
    expect(() => applyAugmentActivation(layout, "aug", locked)).toThrow(/locked/i);
  });

  it("skips a seed whose target region already holds an exclusive surface (no clobber)", () => {
    // The "right" region holds an exclusive surface; the augment seed targets "right".
    const layout = fakeLayout({ existing: [], open: () => "new", exclusiveRegions: ["right"] });
    applyAugmentActivation(layout, "aug", comp({
      surfaces: [{ surfaceId: "s", kind: "extension", regionAffinity: "right", title: "S" } as never],
    }));
    expect(layout.opened).toEqual([]); // nothing opened → exclusive holder preserved
    applyAugmentDeactivation(layout, "aug");
    expect(layout.closed).toEqual([]); // nothing recorded → nothing closed
  });

  it("focuses the RETURNED id for the focus seed, not the seed id", () => {
    // openSurface returns a different id than the seed's surfaceId (dedupe/mint).
    const layout = fakeLayout({ existing: [], open: () => "actual-id" });
    applyAugmentActivation(layout, "aug", comp({
      surfaces: [{ surfaceId: "seed-id", kind: "extension", regionAffinity: "right", title: "S" } as never],
      focusSurfaceId: "seed-id",
    }));
    expect(layout.focused).toEqual(["actual-id"]);
  });

  it("re-activation of an already-active view is a no-op (no overwrite, no async close/reopen race)", () => {
    let n = 0;
    const layout = fakeLayout({ existing: [], open: () => `s${++n}` });
    const c = comp({ surfaces: [{ surfaceId: "a", kind: "extension", regionAffinity: "right", title: "A" } as never] });
    applyAugmentActivation(layout, "aug", c);
    applyAugmentActivation(layout, "aug", c); // already active → no-op
    expect(layout.opened).toEqual(["s1"]); // opened once, NOT re-opened
    expect(layout.closed).toEqual([]); // no close-then-reopen
  });

  it("deactivateAugmentView restores prior slot locks AND closes recorded surfaces", () => {
    const layout = fakeLayout({ existing: [], open: () => "s1" });
    const setSlotLocks = vi.fn();
    // Activate with empty prior locks (no takeover up).
    applyAugmentActivation(layout, "aug", comp({
      surfaces: [{ surfaceId: "a", kind: "extension", regionAffinity: "right", title: "A" } as never],
    }), /* priorLocks= */ {});
    deactivateAugmentView({ layout, setSlotLocks, getSlotLocks: () => ({}) }, "aug");
    // Restores prior locks (empty set in this case).
    expect(setSlotLocks).toHaveBeenCalledWith({});
    expect(layout.closed).toContain("s1");
  });
});

// ---------------------------------------------------------------------------
// Bug 1: augment over an already-open extension surface must restore the
// pre-augment surface fields on deactivation (not leave them permanently mutated).
// ---------------------------------------------------------------------------
describe("Bug 1 — augment dedup restores mutated surface fields on deactivation", () => {
  afterEach(() => {
    // Reset module-level augmentActivationRecord between tests.
    const noop: AugmentLayout = {
      state: { surfaces: {}, regions: {} } as unknown as AugmentLayout["state"],
      openSurface: () => "",
      closeSurface: () => undefined,
      focusSurface: () => undefined,
      restoreSurfaceSnapshot: () => undefined,
    };
    applyAugmentDeactivation(noop, "aug");
  });

  it("restores the original title when augment dedupes onto a pre-existing surface", () => {
    // Pre-existing surface "ext-1" has title "Original Title".
    const originalSurface: SurfaceInstance = {
      id: "ext-1",
      kind: "extension",
      title: "Original Title",
      closePolicy: "close-leaf",
      regionAffinity: "right",
      extensionId: "my-ext",
      extensionSurfaceId: "panel",
    };
    const restoredSnapshots = new Map<string, SurfaceInstance>();
    const layout: AugmentLayout & { closed: string[] } = {
      state: {
        surfaces: { "ext-1": originalSurface },
        regions: { main: { tree: null }, right: { tree: null }, bottom: { tree: null }, left: { tree: null } },
      } as unknown as AugmentLayout["state"],
      // openSurface dedupes: returns the existing id "ext-1" (but refreshes its title to "New Title").
      openSurface: () => "ext-1",
      closeSurface: vi.fn(),
      focusSurface: vi.fn(),
      restoreSurfaceSnapshot: (id, snapshot) => { restoredSnapshots.set(id, snapshot); },
      closed: [],
    };

    applyAugmentActivation(layout, "aug", comp({
      surfaces: [{
        surfaceId: "panel",
        kind: "extension",
        regionAffinity: "right",
        title: "New Title",
        extensionId: "my-ext",
        extensionSurfaceId: "panel",
      } as never],
    }));

    // "ext-1" pre-existed → was NOT newly created → not in newlyCreatedIds → not closed.
    applyAugmentDeactivation(layout, "aug");

    // The original surface snapshot must have been restored.
    expect(restoredSnapshots.has("ext-1")).toBe(true);
    expect(restoredSnapshots.get("ext-1")).toEqual(originalSurface);
  });

  it("does NOT call restoreSurfaceSnapshot for newly-created surfaces (they are just closed)", () => {
    const restoredSnapshots = new Map<string, SurfaceInstance>();
    const layout: AugmentLayout & { closed: string[] } = {
      state: {
        surfaces: {},
        regions: { main: { tree: null }, right: { tree: null }, bottom: { tree: null }, left: { tree: null } },
      } as unknown as AugmentLayout["state"],
      openSurface: () => "brand-new",
      closeSurface: (id) => { (layout as { closed: string[] }).closed.push(id); },
      focusSurface: vi.fn(),
      restoreSurfaceSnapshot: (id, snapshot) => { restoredSnapshots.set(id, snapshot); },
      closed: [],
    };

    applyAugmentActivation(layout, "aug", comp({
      surfaces: [{ surfaceId: "brand-new", kind: "extension", regionAffinity: "right", title: "X" } as never],
    }));
    applyAugmentDeactivation(layout, "aug");

    // Newly created → closed, NOT restored.
    expect(layout.closed).toContain("brand-new");
    expect(restoredSnapshots.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Bug 2: augment slot-lock handling must be restorative, not destructive.
// An augment that activates while a takeover holds locks L must restore L
// (not clear to {}) when the augment deactivates.
// ---------------------------------------------------------------------------
describe("Bug 2 — augment lock handling is restorative (captures + restores pre-augment locks)", () => {
  it("restores the takeover's slot locks after augment activates then deactivates", () => {
    const takeoverLocks: ViewSlotLocks = { right: { mode: "locked-closed" }, bottom: { mode: "locked-closed" } };
    let currentLocks: ViewSlotLocks = takeoverLocks;

    const setSlotLocks = vi.fn((locks: ViewSlotLocks) => { currentLocks = locks; });
    const getSlotLocks = vi.fn((): ViewSlotLocks => currentLocks);
    const layout = fakeLayout({ existing: [], open: () => "aug-surface" });

    const view = { id: "aug-view", title: "Augment" } as never;
    const composition = comp({
      surfaces: [{ surfaceId: "aug-surface", kind: "extension", regionAffinity: "right", title: "A" } as never],
    });

    // Activate augment while takeover holds takeoverLocks.
    activateAugmentView({ layout, setSlotLocks, applyRegionPolicies: vi.fn(), getSlotLocks }, "aug-view", view, composition);

    // Deactivate augment — must restore takeoverLocks, not call clearSlotLocks to {}.
    deactivateAugmentView({ layout, getSlotLocks: vi.fn(), setSlotLocks }, "aug-view");

    // The LAST call to setSlotLocks must be with the captured takeover locks.
    const allCalls = setSlotLocks.mock.calls;
    const lastCall = allCalls[allCalls.length - 1];
    expect(lastCall[0]).toEqual(takeoverLocks);
  });

  it("sets locks to {} on augment deactivation when no prior locks existed", () => {
    let currentLocks: ViewSlotLocks = {};
    const setSlotLocks = vi.fn((locks: ViewSlotLocks) => { currentLocks = locks; });
    const getSlotLocks = vi.fn((): ViewSlotLocks => currentLocks);
    const layout = fakeLayout({ existing: [], open: () => "aug-s" });

    const view = { id: "aug-v", title: "Augment" } as never;
    const composition = comp({
      surfaces: [{ surfaceId: "aug-s", kind: "extension", regionAffinity: "right", title: "A" } as never],
    });

    activateAugmentView({ layout, setSlotLocks, applyRegionPolicies: vi.fn(), getSlotLocks }, "aug-v", view, composition);
    deactivateAugmentView({ layout, getSlotLocks: vi.fn(), setSlotLocks }, "aug-v");

    const allCalls = setSlotLocks.mock.calls;
    const lastCall = allCalls[allCalls.length - 1];
    expect(lastCall[0]).toEqual({});
  });

  it("augment with no slot policy of its own does not replace pre-existing takeover locks during activation", () => {
    const takeoverLocks: ViewSlotLocks = { left: { mode: "locked-closed" } };
    let currentLocks: ViewSlotLocks = takeoverLocks;
    const setSlotLocks = vi.fn((locks: ViewSlotLocks) => { currentLocks = locks; });
    const getSlotLocks = vi.fn((): ViewSlotLocks => currentLocks);
    const layout = fakeLayout({ existing: [], open: () => "s" });

    // A view with no slot policies (viewSlotPoliciesForComposition returns {}).
    const view = { id: "v", title: "V", slotPolicies: undefined } as never;
    const composition = comp({
      surfaces: [{ surfaceId: "s", kind: "extension", regionAffinity: "right", title: "A" } as never],
    });

    activateAugmentView({ layout, setSlotLocks, applyRegionPolicies: vi.fn(), getSlotLocks }, "v", view, composition);

    // During activation, the augment's (empty) slot policy should NOT clobber takeoverLocks.
    // The takeover's locks should still be in effect.
    expect(currentLocks).toEqual(takeoverLocks);
  });
});

describe("view activation composition helpers", () => {
  it("detects active main surfaces from composition seed identity", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);
    const ids = createIdFactory();
    const defaultLayout = createDefaultLayout(ids);
    const codingLayout = replaceRegionSurface(
      defaultLayout,
      "main",
      {
        kind: "extension",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
        navProvenance: markNavDriven("to"),
        surfaceId: "extension:lens.projects:project-coding:main",
        title: "Coding Mode",
      },
      ids,
    ).state;

    expect(viewMainSurfacePresent(composition, defaultLayout)).toBe(false);
    expect(viewMainSurfacePresent(composition, codingLayout)).toBe(true);
    const restored = deserializeLayout(serializeLayout(codingLayout));
    expect(restored).toBeTruthy();
    expect(viewMainSurfacePresent(composition, restored!)).toBe(true);
  });

  it("falls back by replacing main and closing every claimed optional region", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);

    const fallback = deactivationFallbackForComposition(composition);

    expect(fallback.mainSurface).toMatchObject({
      kind: "chat",
      closePolicy: "locked",
      regionAffinity: "main",
    });
    expect([...fallback.closeRegions].sort()).toEqual(["bottom", "right"]);
    expect(fallback.restoreRails).toEqual(["left"]);
  });

  it("prefers a valid restore snapshot and falls back only when it is unusable", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);
    const ids = createIdFactory();
    const layout = createDefaultLayout(ids);

    const restored = deactivationPlanForComposition(
      composition,
      serializeLayout(layout),
    );
    expect(restored.restoredLayout?.schemaVersion).toBe(2);
    expect(restored.fallback).toBeNull();

    const corrupt = deactivationPlanForComposition(composition, "{nope");
    expect(corrupt.restoredLayout).toBeNull();
    expect(corrupt.fallback?.mainSurface).toMatchObject({
      kind: "chat",
      closePolicy: "locked",
    });
  });

  it("does not capture takeover-owned left panes as the previous workspace", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);
    const slots: Pick<WorkbenchSlots, "left"> = {
      left: [
        {
          active: false,
          chrome: "rail",
          componentId: "extension:lens.projects:project-coding-files",
          id: "extension:lens.projects:project-coding-files:left",
          kind: "extension",
          slot: "left",
          title: "Files",
        },
        {
          active: false,
          chrome: "rail",
          componentId: "projects",
          id: "pane-projects",
          kind: "projects",
          slot: "left",
          title: "Projects",
        },
      ],
    };

    expect(leftPaneContributionIdsForRestoreSnapshot(slots, composition)).toEqual([
      "projects",
    ]);
  });
});
