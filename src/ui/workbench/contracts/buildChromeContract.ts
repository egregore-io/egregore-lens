import type {
  RegionChromeContract,
  WorkbenchChromeContract,
  WorkbenchHeaderChrome,
  WorkbenchRegionChrome,
} from "./types";
import type {
  RegionId,
  RegionLayout,
  WorkbenchLayoutState,
} from "../protocol/tiling";
import { TILING_REGION_IDS } from "../protocol/tiling";

export type BuildChromeContractInput = {
  header?: Partial<WorkbenchHeaderChrome>;
  layout?: Pick<WorkbenchLayoutState, "regions">;
  regions?: Partial<Record<RegionId, Partial<WorkbenchRegionChrome>>>;
};

export const LENS_HEADER_HEIGHT_VAR = "--lens-header-height";
export const LENS_HEADER_OFFSET_CLASS = "lens-header-offset";
export const LENS_REGION_HEADER_OFFSET_CLASS = "lens-region-header-offset";
export const LENS_CONTRACT_HEADER_INSET_VAR =
  "--lens-contract-header-inset-block-start";
export const LENS_CONTRACT_REGION_INLINE_SIZE_VAR =
  "--lens-contract-region-inline-size";

const HEADER_INSET_FALLBACK = "var(--lens-header-height, 48px)";

export const DEFAULT_HEADER_CHROME: WorkbenchHeaderChrome = {
  mode: "overlay",
  insetBlockStart: HEADER_INSET_FALLBACK,
  safeAreaClassName: LENS_HEADER_OFFSET_CLASS,
};

export function buildChromeContract(
  input: BuildChromeContractInput = {},
): WorkbenchChromeContract {
  const header = { ...DEFAULT_HEADER_CHROME, ...input.header };
  const regions = input.layout
    ? buildLayoutRegionChromeMap(input.layout.regions, header)
    : {};
  return {
    header,
    regions: buildRegionChromeMap(regions, input.regions ?? {}, header),
  };
}

export function buildRegionChromeContract({
  controls = "none",
  header,
  inlineSize,
  safeAreaClassName,
  styleVars,
}: {
  controls?: RegionChromeContract["controls"];
  header?: WorkbenchHeaderChrome;
  inlineSize?: string;
  safeAreaClassName?: string;
  styleVars?: Record<string, string>;
} = {}): RegionChromeContract {
  const resolvedHeader = header ?? DEFAULT_HEADER_CHROME;
  const resolvedStyleVars = {
    [LENS_CONTRACT_HEADER_INSET_VAR]: resolvedHeader.insetBlockStart,
    ...(inlineSize !== undefined
      ? { [LENS_CONTRACT_REGION_INLINE_SIZE_VAR]: inlineSize }
      : {}),
    ...(styleVars ?? {}),
  };
  return {
    controls,
    ...(inlineSize !== undefined ? { inlineSize } : {}),
    safeAreaClassName:
      safeAreaClassName ?? headerOffsetClassName(resolvedHeader),
    styleVars: resolvedStyleVars,
  };
}

export function regionChromeForWorkbenchChrome(
  chrome: WorkbenchChromeContract,
  regionId: RegionId,
  controls: RegionChromeContract["controls"] = "none",
): RegionChromeContract {
  const region = chrome.regions[regionId];
  return buildRegionChromeContract({
    controls,
    header: chrome.header,
    inlineSize: region?.inlineSize,
    safeAreaClassName: region?.safeAreaClassName,
    styleVars: region?.styleVars,
  });
}

export function headerOffsetClassName(
  header: WorkbenchHeaderChrome = DEFAULT_HEADER_CHROME,
): string {
  return header.mode === "overlay" ? header.safeAreaClassName : "";
}

export function regionHeaderOffsetClassName(
  regionId: RegionId,
  header: WorkbenchHeaderChrome = DEFAULT_HEADER_CHROME,
): string {
  if (header.mode !== "overlay") return "";
  if (regionId === "left") return header.safeAreaClassName;
  if (regionId === "right") return LENS_REGION_HEADER_OFFSET_CLASS;
  return "";
}

export function appHeaderStyleVars(
  chrome: WorkbenchChromeContract,
): Record<string, string> {
  const leftInlineSize = chrome.regions.left?.inlineSize;
  const headerRailWidth =
    leftInlineSize && leftInlineSize !== "var(--lens-header-rail-closed-width)"
      ? `max(var(--lens-header-rail-closed-width), ${leftInlineSize})`
      : "var(--lens-header-rail-closed-width)";
  return {
    "--lens-header-rail-width": headerRailWidth,
    "--lens-header-side-width":
      chrome.regions.right?.inlineSize ??
      "var(--lens-header-side-closed-width)",
    [LENS_CONTRACT_HEADER_INSET_VAR]: chrome.header.insetBlockStart,
  };
}

function buildRegionChromeMap(
  base: Partial<Record<RegionId, Partial<WorkbenchRegionChrome>>>,
  overrides: Partial<Record<RegionId, Partial<WorkbenchRegionChrome>>>,
  header: WorkbenchHeaderChrome,
): Partial<Record<RegionId, WorkbenchRegionChrome>> {
  const merged: Partial<Record<RegionId, Partial<WorkbenchRegionChrome>>> = {
    ...base,
  };
  for (const regionId of TILING_REGION_IDS) {
    if (!overrides[regionId]) continue;
    merged[regionId] = {
      ...(merged[regionId] ?? {}),
      ...overrides[regionId],
      styleVars: {
        ...(merged[regionId]?.styleVars ?? {}),
        ...(overrides[regionId]?.styleVars ?? {}),
      },
    };
  }
  const entries = Object.entries(merged).map(([regionId, chrome]) => [
    regionId,
    buildRegionChromeContract({
      header,
      inlineSize: chrome.inlineSize,
      safeAreaClassName: chrome.safeAreaClassName,
      styleVars: chrome.styleVars,
    }),
  ]);
  return Object.fromEntries(entries) as Partial<
    Record<RegionId, WorkbenchRegionChrome>
  >;
}

function buildLayoutRegionChromeMap(
  regions: Record<RegionId, RegionLayout>,
  header: WorkbenchHeaderChrome,
): Partial<Record<RegionId, WorkbenchRegionChrome>> {
  const entries = TILING_REGION_IDS.map((regionId) => {
    const inlineSize = regionInlineSize(regionId, regions[regionId]);
    return [
      regionId,
      buildRegionChromeContract({
        header,
        inlineSize,
        safeAreaClassName: regionHeaderOffsetClassName(regionId, header),
        styleVars: regionStyleVars(regionId, inlineSize),
      }),
    ];
  });
  return Object.fromEntries(entries) as Partial<
    Record<RegionId, WorkbenchRegionChrome>
  >;
}

function regionInlineSize(
  regionId: RegionId,
  region: RegionLayout,
): string | undefined {
  if (regionId === "left") {
    return region.mode === "open"
      ? "var(--rail-panel-width-px, var(--lens-workbench-left-width, 18vw))"
      : "var(--lens-header-rail-closed-width)";
  }
  if (regionId === "right") {
    return region.mode === "open" && region.tree
      ? "var(--side-panel-width-px, 0px)"
      : "var(--lens-header-side-closed-width)";
  }
  return undefined;
}

function regionStyleVars(
  regionId: RegionId,
  inlineSize: string | undefined,
): Record<string, string> {
  if (!inlineSize) return {};
  if (regionId === "left") {
    return { "--lens-contract-rail-inline-size": inlineSize };
  }
  if (regionId === "right") {
    return { "--lens-contract-side-inline-size": inlineSize };
  }
  return {};
}
