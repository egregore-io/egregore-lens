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
