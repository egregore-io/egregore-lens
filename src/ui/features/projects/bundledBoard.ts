import { useSyncExternalStore } from "react";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionIsDisabled,
  subscribeRegisteredExtensions,
} from "@/stores/extensions/extensionHost";

/** The host-only bundled Action Board contribution, never a plugin lookalike. */
export function readBundledBoardIntegration() {
  if (registeredExtensionIsDisabled("lens.action-board")) return undefined;
  return listRegisteredProjectIntegrations().find(({ extension, integration }) =>
    extension.id === "lens.action-board" &&
    integration.id === "action-board" &&
    integration.contract === "lens.project-action-board" &&
    integration.version === 1,
  )?.integration;
}

export function useBundledBoardIntegration() {
  return useSyncExternalStore(subscribeRegisteredExtensions, readBundledBoardIntegration, readBundledBoardIntegration);
}
