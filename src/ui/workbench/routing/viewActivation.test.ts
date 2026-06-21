import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeLayout } from "@/stores/workbench/layout";
import {
  createDefaultLayout,
  createIdFactory,
  getWorkbenchView,
  replaceRegionSurface,
  viewCompositionForView,
} from "@/ui/workbench/protocol";
import {
  deactivationFallbackForComposition,
  deactivationPlanForComposition,
  viewMainSurfacePresent,
} from "./viewActivation";
import "@/ui/workbench/views/register";
import {
  newlyCreatedSurfaceIds,
  assertAugmentSurfaceAdditive,
  applyAugmentActivation,
  applyAugmentDeactivation,
  deactivateAugmentView,
  type AugmentLayout,
} from "./viewActivation";
import type { WorkbenchViewComposition } from "@/ui/workbench/contracts/types";
import { defaultExit } from "@/ui/workbench/contracts/regionExit";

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
      } as never),
    ).toThrow(/locked/i);
  });
  it("throws on a region-exclusive augment surface seed", () => {
    expect(() =>
      assertAugmentSurfaceAdditive({
        surfaceId: "x", kind: "extension", regionAffinity: "right", regionClaim: "exclusive", title: "X",
      } as never),
    ).toThrow(/exclusive|additive/i);
  });
  it("accepts an additive, closeable seed", () => {
    expect(() =>
      assertAugmentSurfaceAdditive({
        surfaceId: "x", kind: "extension", regionAffinity: "right", title: "X",
      } as never),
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

  it("deactivateAugmentView clears slot locks AND closes recorded surfaces", () => {
    const layout = fakeLayout({ existing: [], open: () => "s1" });
    const clearSlotLocks = vi.fn();
    applyAugmentActivation(layout, "aug", comp({
      surfaces: [{ surfaceId: "a", kind: "extension", regionAffinity: "right", title: "A" } as never],
    }));
    deactivateAugmentView({ layout, clearSlotLocks }, "aug");
    expect(clearSlotLocks).toHaveBeenCalledOnce();
    expect(layout.closed).toContain("s1");
  });
});

describe("view activation composition helpers", () => {
  it("detects active main surfaces from composition seed identity", () => {
    const view = getWorkbenchView("settings");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);
    const ids = createIdFactory();
    const defaultLayout = createDefaultLayout(ids);
    const settingsLayout = replaceRegionSurface(
      defaultLayout,
      "main",
      {
        kind: "settings",
        surfaceId: "settings",
        title: "Settings",
      },
      ids,
    ).state;

    expect(viewMainSurfacePresent(composition, defaultLayout)).toBe(false);
    expect(viewMainSurfacePresent(composition, settingsLayout)).toBe(true);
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
    const view = getWorkbenchView("settings");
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
});
