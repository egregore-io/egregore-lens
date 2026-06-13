import type {
  SurfaceActions,
  SurfaceAssociation,
  SurfaceCapabilities,
  SurfaceContract,
  SurfaceTenancyContract,
} from "./types";
import type { PaneParams } from "../protocol/panes";
import type { RegionId, SurfaceKind } from "../protocol/tiling";

export type BuildSurfaceTenancyInput = Partial<SurfaceTenancyContract>;

export type BuildSurfaceContractInput = {
  identity: {
    surfaceId: string;
    kind: SurfaceKind;
    extensionId?: string;
    extensionSurfaceId?: string;
    sessionId?: string;
  };
  title: string;
  active: boolean;
  params?: PaneParams;
  chrome: SurfaceContract["chrome"];
  associations?: SurfaceAssociation[];
  /** Defaults to a shared, non-companion surface when omitted. */
  tenancy?: BuildSurfaceTenancyInput;
  chat?: SurfaceContract["chat"];
  capabilities: SurfaceCapabilities;
  actions: SurfaceActions;
  bus: SurfaceContract["bus"];
  storage: SurfaceContract["storage"];
};

export function buildSurfaceContract(
  input: BuildSurfaceContractInput,
): SurfaceContract {
  return {
    identity: input.identity,
    title: input.title,
    active: input.active,
    params: input.params ?? {},
    chrome: input.chrome,
    associations: input.associations ?? [],
    tenancy: buildSurfaceTenancy(input.chrome.regionId, input.tenancy),
    ...(input.chat !== undefined ? { chat: input.chat } : {}),
    capabilities: input.capabilities,
    actions: input.actions,
    bus: input.bus,
    storage: input.storage,
  };
}

export function buildSurfaceTenancy(
  regionId: RegionId,
  tenancy: BuildSurfaceTenancyInput = {},
): SurfaceTenancyContract {
  return {
    regionAffinity: tenancy.regionAffinity ?? regionId,
    closePolicy: tenancy.closePolicy ?? "close-leaf",
    regionClaim: tenancy.regionClaim ?? "shared",
    ...(tenancy.companionOf !== undefined
      ? { companionOf: tenancy.companionOf }
      : {}),
  };
}

export function surfaceChrome(
  regionId: RegionId,
  frame: SurfaceContract["chrome"]["frame"],
  header: SurfaceContract["chrome"]["header"],
): SurfaceContract["chrome"] {
  return {
    frame,
    header,
    regionId,
    safeAreaClassName: header.safeAreaClassName,
  };
}
