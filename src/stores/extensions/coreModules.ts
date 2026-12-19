/**
 * Core Lens modules (T-1895): always present, bundled with Lens, never listed
 * as optional plugins in the Plugin Store, and never user-disableable.
 *
 * Nexus runs as Lens's event transport and is shipped/supervised with the Lens
 * release rather than installed from the plugin store.
 */

export const CORE_MODULE_IDS: ReadonlySet<string> = new Set(["lens.nexus"]);

export function isCoreModuleId(extensionId: string | null | undefined): boolean {
  return typeof extensionId === "string" && CORE_MODULE_IDS.has(extensionId);
}

export function isCoreModuleSettingsId(settingsId: string | null | undefined): boolean {
  if (typeof settingsId !== "string") return false;
  for (const id of CORE_MODULE_IDS) {
    if (settingsId === id || settingsId.startsWith(`plugin:${id}:`)) {
      return true;
    }
  }
  return false;
}
