import type {
  RegionChromeContract,
  WorkbenchChromeContract,
  WorkbenchHeaderChrome,
  WorkbenchRegionChrome,
} from "./types";
import type { RegionId } from "../protocol/tiling";

export type BuildChromeContractInput = {
  header?: Partial<WorkbenchHeaderChrome>;
  regions?: Partial<Record<RegionId, Partial<WorkbenchRegionChrome>>>;
};

const DEFAULT_HEADER: WorkbenchHeaderChrome = {
  mode: "overlay",
  insetBlockStart: "var(--lens-header-height, 48px)",
  safeAreaClassName: "lens-header-offset",
};

export function buildChromeContract(
  input: BuildChromeContractInput = {},
): WorkbenchChromeContract {
  const header = { ...DEFAULT_HEADER, ...input.header };
  return {
    header,
    regions: buildRegionChromeMap(input.regions ?? {}, header),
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
  const resolvedHeader = header ?? DEFAULT_HEADER;
  return {
    controls,
    ...(inlineSize !== undefined ? { inlineSize } : {}),
    safeAreaClassName:
      safeAreaClassName ?? resolvedHeader.safeAreaClassName,
    styleVars: styleVars ?? {},
  };
}

function buildRegionChromeMap(
  regions: Partial<Record<RegionId, Partial<WorkbenchRegionChrome>>>,
  header: WorkbenchHeaderChrome,
): Partial<Record<RegionId, WorkbenchRegionChrome>> {
  const entries = Object.entries(regions).map(([regionId, chrome]) => [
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
