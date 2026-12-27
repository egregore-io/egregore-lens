/**
 * Core Lens modules: always present, bundled with Lens, never listed
 * as optional plugins in the Plugin Store, and never user-disableable.
 *
 * Nexus runs as Lens's event transport and is shipped/supervised with the Lens
 * release rather than installed from the plugin store. The chat registers what
 * its composer shows the same way a plugin would.
 */

export const CORE_MODULE_IDS: ReadonlySet<string> = new Set(["lens.nexus", "lens.chat"]);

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
