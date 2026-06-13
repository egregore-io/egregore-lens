import type {
  CompositionBusContract,
  CompositionCapabilities,
  CompositionStorageContract,
  RailContract,
  RegionContract,
  SurfaceContract,
  SurfaceContractRegistry,
  WindowCompositionContract,
  WorkbenchChromeContract,
} from "./types";
import type {
  RegionId,
  WorkbenchLayoutState,
} from "../protocol/tiling";

export type BuildWindowCompositionContractInput = {
  id: string;
  title: string;
  viewId?: string;
  layout: WorkbenchLayoutState;
  chrome: WorkbenchChromeContract;
  regions: Record<RegionId, RegionContract>;
  rails?: Partial<Record<RegionId, RailContract>>;
  surfaces?: SurfaceContract[];
  bus: CompositionBusContract;
  storage: CompositionStorageContract;
  capabilities: CompositionCapabilities;
};

export function buildWindowCompositionContract(
  input: BuildWindowCompositionContractInput,
): WindowCompositionContract {
  return {
    id: input.id,
    title: input.title,
    ...(input.viewId !== undefined ? { viewId: input.viewId } : {}),
    layout: input.layout,
    chrome: input.chrome,
    regions: input.regions,
    rails: input.rails ?? {},
    surfaces: surfaceRegistry(input.surfaces ?? []),
    bus: input.bus,
    storage: input.storage,
    capabilities: input.capabilities,
  };
}

export function surfaceRegistry(
  surfaces: SurfaceContract[],
): SurfaceContractRegistry {
  const byId = new Map(
    surfaces.map((surface) => [surface.identity.surfaceId, surface]),
  );
  return {
    get(surfaceId) {
      return byId.get(surfaceId) ?? null;
    },
    list() {
      return Array.from(byId.values());
    },
  };
}
