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
  /** The files this pane has shown, oldest first. */
  visited: readonly string[];
  /** Which of them the pane stands on. */
  visitedAt: number;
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
    visited: [],
    visitedAt: -1,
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
  const visited = Array.isArray(value.visited)
    ? value.visited.filter((path): path is string => typeof path === "string" && path !== "")
    : [];
  return {
    openPaths: readStringArray(value.openPaths),
    activePath: typeof value.activePath === "string" ? value.activePath : null,
    newTabOpen: value.newTabOpen === true,
    treeOpen: value.treeOpen === true,
    expandedFolders: readStringArray(value.expandedFolders),
    collapsedFolders: readStringArray(value.collapsedFolders),
    selectedFolder: typeof value.selectedFolder === "string" ? value.selectedFolder : null,
    visited,
    visitedAt: typeof value.visitedAt === "number"
      ? Math.max(-1, Math.min(Math.trunc(value.visitedAt), visited.length - 1))
      : visited.length - 1,
  };
}

const VISITED_MOST = 50;
type Visited = Pick<FilesSurfaceState, "visited" | "visitedAt">;

/** Showing `path` is a step, unless the pane stands on it already. A step drops what lay ahead. */
export function visitedWith({ visited, visitedAt, activePath }: Visited & { activePath: string | null }, path: string): Visited {
  if (visited[visitedAt] === path) return { visited, visitedAt };
  const behind = visited.slice(0, visitedAt + 1);
  // A pane from before it kept its steps shows a file it has no step for.
  if (activePath && activePath !== path && behind.at(-1) !== activePath) behind.push(activePath);
  const next = [...behind, path].slice(-VISITED_MOST);
  return { visited: next, visitedAt: next.length - 1 };
}

/** The steps with every path read anew by `as`; one that is gone is null. */
export function visitedAs({ visited, visitedAt }: Visited, as: (path: string) => string | null): Visited {
  const next: string[] = [];
  let at = -1;
  visited.forEach((was, index) => {
    const path = as(was);
    if (path && next.at(-1) !== path) next.push(path);
    if (index <= visitedAt) at = next.length - 1;
  });
  return { visited: next, visitedAt: at };
}

/** Nothing was opened in between. */
export const sameSteps = (one: FilesSurfaceState, other: FilesSurfaceState) =>
  one.activePath === other.activePath && one.visitedAt === other.visitedAt && one.visited.join("\n") === other.visited.join("\n");

/** The steps on one side of the shown file, nearest first. */
export function visitedBeside(
  { visited, visitedAt, activePath }: Visited & { activePath: string | null }, side: "back" | "forward",
): number[] {
  const steps = visited.map((_, index) => index);
  if (side === "forward") return steps.slice(visitedAt + 1);
  // With no file shown, the last one shown is one step back.
  return steps.slice(0, visited[visitedAt] === activePath ? Math.max(0, visitedAt) : visitedAt + 1).reverse();
}
