import type { PluginInteropCatalogEntry, PluginInteropDependency } from "@/plugin/interopTypes";

export function matchesDependency(provider: PluginInteropCatalogEntry, dependency: PluginInteropDependency): boolean {
  return dependency.pluginId !== undefined
    ? dependency.pluginId === provider.pluginId
    : provider.exports.some((entry) => entry.contractId === dependency.contractId && entry.majorVersion === dependency.majorVersion);
}

/** Host pages are bounded; reject repeated cursors rather than looping forever. */
export async function readInteropPages<T>(fetchPage: (options: { cursor?: string }) => Promise<{ items: T[]; nextCursor: string | null }>): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 256; page += 1) {
    const result = await fetchPage(cursor ? { cursor } : {});
    items.push(...result.items);
    if (!result.nextCursor) return items;
    if (seen.has(result.nextCursor)) throw new Error("Repeated plugin metadata cursor");
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new Error("Plugin metadata page limit exceeded");
}
