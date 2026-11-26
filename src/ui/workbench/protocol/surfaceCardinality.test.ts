import { afterEach, describe, expect, it } from "vitest";
import type { ComponentType } from "react";
import type { ExtensionMeta, RegisteredExtension } from "@/ports";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import { markNavDriven } from "../contracts/conformanceGate";
import {
  convertSurface,
  createDefaultLayout,
  createIdFactory,
  dockFloatingSurface,
  floatSurface,
  focusFloatingSurface,
  restoreRegion,
  moveSurface,
  openSurface,
  replaceRegionSurface,
  splitSurface,
  surfaceIdsInTree,
} from "./layoutReducer";
import { registerPaneContribution } from "./paneContributions";
import type { RegionId, SurfaceOpenInput } from "./tiling";
import {
  assertLayoutCardinality,
  ownedSurfaceIds,
} from "./surfaceCardinality";

const Icon: ComponentType<{ className?: string }> = () => null;
const NATIVE_CONTRIBUTION_ID = "c31-cardinal-native";

registerPaneContribution({
  id: NATIVE_CONTRIBUTION_ID,
  kind: "native",
  title: "Cardinal native",
  cardinality: 1,
  Render: () => null,
});

const registered: RegisteredExtension[] = [];
afterEach(async () => {
  while (registered.length > 0) await registered.pop()?.dispose();
});

function nativeInput(regionId: RegionId): SurfaceOpenInput {
  return {
    kind: "page",
    params: { contributionId: NATIVE_CONTRIBUTION_ID },
    regionAffinity: regionId,
    title: "Cardinal native",
    ...(regionId === "main" ? { navProvenance: markNavDriven("to") } : {}),
  };
}

function registerCardinalExtension(): ExtensionMeta {
  const meta: ExtensionMeta = {
    id: "lens.c31.cardinality",
    name: "C31 cardinality",
    description: "Cardinality fixture",
    status: "installed",
    Icon,
  };
  registered.push(
    registerBundledExtension(
      meta,
      (host) => {
        host.surfaces.register({
          id: "cardinal",
          label: "Cardinal extension",
          description: "Cardinality fixture",
          preferredChrome: "inspector",
          preferredSlot: "right",
          cardinality: 1,
          Render: () => null,
        });
      },
      { source: "manifest" },
    ),
  );
  return meta;
}

function extensionInput(
  extensionId: string,
  regionId: RegionId,
): SurfaceOpenInput {
  return {
    extensionId,
    extensionSurfaceId: "cardinal",
    kind: "extension",
    params: {},
    regionAffinity: regionId,
    title: "Cardinal extension",
    ...(regionId === "main" ? { navProvenance: markNavDriven("to") } : {}),
  };
}

describe("surface cardinality", () => {
  it("focuses the existing cardinal surface in one region", () => {
    const ids = createIdFactory();
    const first = openSurface(
      createDefaultLayout(ids),
      nativeInput("right"),
      ids,
    );
    const second = openSurface(first.state, nativeInput("right"), ids);

    expect(second.surfaceId).toBe(first.surfaceId);
    expect(
      surfaceIdsInTree(second.state.regions.right.tree).filter(
        (id) => second.state.surfaces[id]?.cardinality === 1,
      ),
    ).toEqual([first.surfaceId]);
  });

  it("allows one independent instance in each region", () => {
    const ids = createIdFactory();
    const right = openSurface(
      createDefaultLayout(ids),
      nativeInput("right"),
      ids,
    );
    const main = openSurface(right.state, nativeInput("main"), ids);

    expect(main.surfaceId).not.toBe(right.surfaceId);
  });

  it("focuses an existing cardinal occupant instead of splitting a duplicate", () => {
    const ids = createIdFactory();
    const first = openSurface(
      createDefaultLayout(ids),
      nativeInput("right"),
      ids,
    );
    const result = splitSurface(
      first.state,
      first.surfaceId,
      "row",
      { ...nativeInput("right"), surfaceId: "native-split-duplicate" },
      ids,
    );

    expect(result.surfaceId).toBe(first.surfaceId);
    expect(result.state.surfaces["native-split-duplicate"]).toBeUndefined();
  });

  it("focuses an existing cardinal occupant instead of replacing it", () => {
    const ids = createIdFactory();
    const first = openSurface(
      createDefaultLayout(ids),
      nativeInput("right"),
      ids,
    );
    const result = replaceRegionSurface(
      first.state,
      "right",
      { ...nativeInput("right"), surfaceId: "native-replacement-duplicate" },
      ids,
    );

    expect(result.surfaceId).toBe(first.surfaceId);
    expect(result.state.surfaces[first.surfaceId]).toBeDefined();
    expect(result.state.surfaces["native-replacement-duplicate"]).toBeUndefined();
  });

  it("converts through registered extension cardinality instead of kind branches", () => {
    const extension = registerCardinalExtension();
    const ids = createIdFactory();
    const first = openSurface(
      createDefaultLayout(ids),
      extensionInput(extension.id, "right"),
      ids,
    );
    const picker = openSurface(
      first.state,
      {
        kind: "picker",
        placement: "tab",
        regionAffinity: "right",
        title: "New pane",
      },
      ids,
    );
    const result = convertSurface(
      picker.state,
      picker.surfaceId,
      extensionInput(extension.id, "right"),
      ids,
    );

    expect(result.surfaceId).toBe(first.surfaceId);
    expect(result.state.surfaces[picker.surfaceId]).toBeUndefined();
    expect(
      surfaceIdsInTree(result.state.regions.right.tree).filter(
        (id) => result.state.surfaces[id]?.extensionSurfaceId === "cardinal",
      ),
    ).toEqual([first.surfaceId]);
  });

  it("rejects a move before changing either region", () => {
    const ids = createIdFactory();
    const right = openSurface(
      createDefaultLayout(ids),
      nativeInput("right"),
      ids,
    );
    const main = openSurface(right.state, nativeInput("main"), ids);
    const before = structuredClone(main.state);

    expect(() =>
      moveSurface(main.state, main.surfaceId, "right", ids),
    ).toThrow(/surface cardinality/i);
    expect(main.state).toEqual(before);
  });

  it("rejects docking before consuming the floating overlay", () => {
    const extension = registerCardinalExtension();
    const ids = createIdFactory();
    const right = openSurface(
      createDefaultLayout(ids),
      extensionInput(extension.id, "right"),
      ids,
    );
    const main = openSurface(
      right.state,
      extensionInput(extension.id, "main"),
      ids,
    );
    const floated = floatSurface(main.state, main.surfaceId, ids);
    const overlayId = floated.floating[0]?.id;
    expect(overlayId).toBeTruthy();
    const before = structuredClone(floated);

    expect(() =>
      dockFloatingSurface(floated, overlayId!, "right", ids),
    ).toThrow(/surface cardinality/i);
    expect(floated).toEqual(before);
  });

  it("focuses a floating cardinal instance without restoring a tiled copy", () => {
    const extension = registerCardinalExtension();
    const ids = createIdFactory();
    const opened = openSurface(
      createDefaultLayout(ids),
      extensionInput(extension.id, "right"),
      ids,
    );
    const floated = floatSurface(opened.state, opened.surfaceId, ids);
    const reopened = openSurface(
      floated,
      extensionInput(extension.id, "right"),
      ids,
    );

    expect(reopened.surfaceId).toBe(opened.surfaceId);
    expect(reopened.state.floating).toHaveLength(1);
    expect(
      surfaceIdsInTree(reopened.state.regions.right.tree),
    ).not.toContain(opened.surfaceId);
  });

  it("reserves a floating singleton's origin even when siblings keep the region open", () => {
    const ids = createIdFactory();
    const right = openSurface(createDefaultLayout(ids), nativeInput("right"), ids);
    const sibling = openSurface(right.state, { kind: "events", regionAffinity: "right", placement: "tab" }, ids);
    const floated = floatSurface(sibling.state, right.surfaceId, ids);
    const reopened = openSurface(floated, nativeInput("right"), ids);
    expect(reopened.surfaceId).toBe(right.surfaceId);
    expect(reopened.state.activeSurfaceId).toBe(right.surfaceId);
    expect(surfaceIdsInTree(reopened.state.regions.right.tree)).not.toContain(right.surfaceId);
    const main = openSurface(reopened.state, nativeInput("main"), ids);
    expect(() => moveSurface(main.state, main.surfaceId, "right", ids)).toThrow(/cardinality/i);
    const returned = dockFloatingSurface(main.state, floated.floating[0]!.id, "right", ids);
    expect(surfaceIdsInTree(returned.regions.right.tree)).toContain(right.surfaceId);
    expect(returned.floating).toHaveLength(0);
  });

  it("reopening a vacated rail does not tile a duplicate of the floating pane", () => {
    const ids = createIdFactory();
    const right = openSurface(createDefaultLayout(ids), nativeInput("right"), ids);
    const floated = floatSurface(right.state, right.surfaceId, ids);
    const reopened = restoreRegion(floated, "right", ids);
    expect(reopened.floating.map((overlay) => overlay.ref.surfaceId)).toContain(right.surfaceId);
    expect(surfaceIdsInTree(reopened.regions.right.tree)).not.toContain(right.surfaceId);
  });

  it("moving a sole singleton releases its former region for an independent open", () => {
    const ids = createIdFactory();
    const right = openSurface(createDefaultLayout(ids), nativeInput("right"), ids);
    const moved = moveSurface(right.state, right.surfaceId, "main", ids);
    const reopened = openSurface(moved, nativeInput("right"), ids);
    expect(reopened.surfaceId).not.toBe(right.surfaceId);
    expect(surfaceIdsInTree(reopened.state.regions.main.tree)).toContain(right.surfaceId);
    expect(surfaceIdsInTree(reopened.state.regions.right.tree)).not.toContain(right.surfaceId);
  });

  it.each([false, true])("returns an older singleton without stranding its conflicting occupant (full=%s)", (full) => {
    const ids = createIdFactory();
    const right = openSurface(createDefaultLayout(ids), nativeInput("right"), ids);
    const sibling = openSurface(right.state, { kind: "events", regionAffinity: "right", placement: "tab" }, ids);
    const floated = floatSurface(sibling.state, right.surfaceId, ids);
    // Older layouts allowed a replacement singleton after the original floated.
    const replaced = openSurface({ ...floated, floating: [] }, nativeInput("right"), ids);
    let legacy = { ...replaced.state, floating: floated.floating };
    if (full) {
      legacy = openSurface(legacy, nativeInput("main"), ids).state;
      legacy = openSurface(legacy, nativeInput("bottom"), ids).state;
    }
    const result = dockFloatingSurface(legacy, floated.floating[0]!.id, "right", ids);
    expect(result.regions.right.activeSurfaceId).toBe(right.surfaceId);
    expect(surfaceIdsInTree(result.regions.right.tree)).toContain(sibling.surfaceId);
    expect(result.surfaces[replaced.surfaceId]).toBeDefined();
    expect(assertLayoutCardinality(result)).toBe(result);
    if (full) {
      const extra = result.floating[0]!;
      expect(extra.ref.surfaceId).toBe(replaced.surfaceId);
      const focused = focusFloatingSurface(result, extra.id);
      const closed = dockFloatingSurface(focused, extra.id, "right", ids);
      expect(closed.activeSurfaceId).toBe(right.surfaceId);
      expect(closed.floating).toHaveLength(0);
      expect(closed.surfaces[right.surfaceId]).toBeDefined();
    } else {
      expect(result.floating).toHaveLength(0);
      expect(surfaceIdsInTree(result.regions.main.tree)).toContain(replaced.surfaceId);
    }
  });

  it("rejects a restored snapshot with duplicate cardinal ownership", () => {
    const ids = createIdFactory();
    const opened = openSurface(
      createDefaultLayout(ids),
      nativeInput("right"),
      ids,
    ).state;
    const originalId = opened.regions.right.activeSurfaceId;
    expect(originalId).toBeTruthy();
    const duplicateId = "restored-cardinal-duplicate";
    const duplicate = {
      ...opened.surfaces[originalId!],
      id: duplicateId,
    };
    const broken = {
      ...opened,
      surfaces: { ...opened.surfaces, [duplicateId]: duplicate },
      regions: {
        ...opened.regions,
        right: {
          ...opened.regions.right,
          previousTree: {
            id: "restored-cardinal-previous",
            type: "leaf" as const,
            surfaceId: duplicateId,
          },
        },
      },
    };

    expect(ownedSurfaceIds(broken, "right").sort()).toEqual(
      [originalId!, duplicateId].sort(),
    );
    expect(() => assertLayoutCardinality(broken)).toThrow(
      /surface cardinality/i,
    );
  });
});
