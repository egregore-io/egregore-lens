export const PLUGIN_STORAGE_PREFIX = "lens.plugin";

export function pluginStorageLocalStorageKey(
  pluginId: string,
  key: string,
): string {
  return `${PLUGIN_STORAGE_PREFIX}:${pluginId}:${key}`;
}
