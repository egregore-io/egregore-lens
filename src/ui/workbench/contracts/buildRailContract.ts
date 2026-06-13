import type {
  RailActions,
  RailCapabilities,
  RailCompositionMode,
  RailContract,
  WorkbenchHeaderChrome,
} from "./types";
import type { RegionId } from "../protocol/tiling";

export type BuildRailContractInput = {
  id: RegionId;
  label: string;
  composition: RailCompositionMode;
  header: WorkbenchHeaderChrome;
  actions?: RailActions;
  capabilities: RailCapabilities;
};

export function buildRailContract(input: BuildRailContractInput): RailContract {
  return {
    id: input.id,
    label: input.label,
    composition: input.composition,
    chrome: {
      header: input.header,
      controls: controlsForRailComposition(input.composition),
      safeAreaClassName: input.header.safeAreaClassName,
    },
    actions: input.actions ?? {},
    capabilities: input.capabilities,
  };
}

export function controlsForRailComposition(
  composition: RailCompositionMode,
): RailContract["chrome"]["controls"] {
  if (composition.kind === "tabs") return "tabs";
  if (composition.kind === "tiles") return "tile-frame";
  return "none";
}
