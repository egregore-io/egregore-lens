import type {
  NavigationContract,
  NavigationEntry,
} from "./types";

export type BuildNavigationContractInput = {
  entries?: NavigationEntry[];
  index?: number;
  record?(entry: NavigationEntry): void;
  navigate?(delta: -1 | 1): void;
};

export function buildNavigationContract(
  input: BuildNavigationContractInput = {},
): NavigationContract {
  const entries = input.entries ?? [];
  const index = input.index ?? (entries.length > 0 ? entries.length - 1 : -1);
  return {
    entries,
    index,
    canGoBack: index > 0,
    canGoForward: index >= 0 && index < entries.length - 1,
    record: input.record ?? (() => {}),
    navigate: input.navigate ?? (() => {}),
  };
}
