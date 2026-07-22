import type {
  SurfaceInstanceStateContract,
  SurfaceInstanceStateDefinition,
} from "@/ui/workbench/contracts";

export type FilesSurfaceState = {
  openPaths: readonly string[];
  activePath: string | null;
  newTabOpen: boolean;
  treeOpen: boolean;
};

export const filesSurfaceState: SurfaceInstanceStateDefinition = {
  create: () => ({
    openPaths: [],
    activePath: null,
    newTabOpen: false,
    treeOpen: false,
  }),
};

export function readFilesSurfaceState(
  contract: SurfaceInstanceStateContract,
): FilesSurfaceState {
  const value = contract.snapshot;
  return {
    openPaths: Array.isArray(value.openPaths)
      ? value.openPaths.filter(
          (item): item is string => typeof item === "string",
        )
      : [],
    activePath: typeof value.activePath === "string" ? value.activePath : null,
    newTabOpen: value.newTabOpen === true,
    treeOpen: value.treeOpen === true,
  };
}
