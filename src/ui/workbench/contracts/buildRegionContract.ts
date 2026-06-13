import { buildRegionChromeContract } from "./buildChromeContract";
import type {
  Capability,
  RegionActions,
  RegionContract,
  RegionDefaultTenantContract,
  RegionTenancyContract,
} from "./types";
import type { RegionId, RegionLayout } from "../protocol/tiling";

export type BuildRegionContractInput = {
  id: RegionId;
  layout: RegionLayout;
  chrome?: RegionContract["chrome"];
  tenancy?: BuildRegionTenancyInput;
  actions?: Partial<RegionActions>;
  capabilities?: Partial<RegionContract["capabilities"]>;
};

export type BuildRegionTenancyInput = Partial<
  Omit<RegionTenancyContract, "defaultTenant">
> & {
  defaultTenant?: RegionDefaultTenantContract;
};

const noDefaultTenant: RegionDefaultTenantContract = {
  kind: "none",
  reason: "region has no default tenant",
};

const noopActions: RegionActions = {
  open() {},
  close() {},
  collapse() {},
  restore() {},
  resize() {},
};

const unavailable: Capability = { available: false };

export function buildRegionContract(
  input: BuildRegionContractInput,
): RegionContract {
  return {
    id: input.id,
    layout: input.layout,
    chrome: input.chrome ?? buildRegionChromeContract(),
    tenancy: buildRegionTenancy(input.layout, input.tenancy),
    actions: { ...noopActions, ...input.actions },
    capabilities: {
      close: input.capabilities?.close ?? unavailable,
      collapse: input.capabilities?.collapse ?? unavailable,
      resize: input.capabilities?.resize ?? unavailable,
      tile: input.capabilities?.tile ?? unavailable,
    },
  };
}

export function buildRegionTenancy(
  layout: RegionLayout,
  tenancy: BuildRegionTenancyInput = {},
): RegionTenancyContract {
  return {
    activeSurfaceId: tenancy.activeSurfaceId ?? layout.activeSurfaceId,
    tenants: tenancy.tenants ?? [],
    claimedBy: tenancy.claimedBy ?? null,
    defaultTenant: tenancy.defaultTenant ?? noDefaultTenant,
  };
}
