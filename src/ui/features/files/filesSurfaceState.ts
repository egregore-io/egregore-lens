import type {
  SurfaceInstanceStateContract,
  SurfaceInstanceStateDefinition,
} from "@/ui/workbench/contracts";

export type FilesSurfaceState = {
  openPaths: readonly string[];
  activePath: string | null;
  newTabOpen: boolean;
  treeOpen: boolean;
  expandedFolders: readonly string[];
  collapsedFolders: readonly string[];
  selectedFolder: string | null;
};

export const filesSurfaceState: SurfaceInstanceStateDefinition = {
  create: () => ({
    openPaths: [],
    activePath: null,
    newTabOpen: false,
    treeOpen: false,
    expandedFolders: [],
    collapsedFolders: [],
    selectedFolder: null,
  }),
};

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function readFilesSurfaceState(
  contract: SurfaceInstanceStateContract,
): FilesSurfaceState {
  const value = contract.snapshot;
  return {
    openPaths: readStringArray(value.openPaths),
    activePath: typeof value.activePath === "string" ? value.activePath : null,
    newTabOpen: value.newTabOpen === true,
    treeOpen: value.treeOpen === true,
    expandedFolders: readStringArray(value.expandedFolders),
    collapsedFolders: readStringArray(value.collapsedFolders),
    selectedFolder: typeof value.selectedFolder === "string" ? value.selectedFolder : null,
  };
}
