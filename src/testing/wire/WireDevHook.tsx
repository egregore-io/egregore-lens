import { useEffect } from "react";
import {
  listBundledExtensions,
  listExtensionRailContributions,
  listExtensionSurfaces,
} from "@/stores/extensions/extensionStore";
import {
  useNavigation,
  type Navigation,
} from "@/stores/workbench/navigation/NavigationProvider";
import { listPaneContributions } from "@/ui/workbench/protocol/paneContributions";
import { listWorkbenchViews } from "@/ui/workbench/protocol/views";
import { getWireSnapshot, isWireMode, type WireSnapshot } from "./snapshot";

export type LensWireHook = {
  navigation: Navigation;
  listWorkbenchViews: typeof listWorkbenchViews;
  listPaneContributions: typeof listPaneContributions;
  listBundledExtensions: typeof listBundledExtensions;
  listExtensionSurfaces: typeof listExtensionSurfaces;
  listExtensionRailContributions: typeof listExtensionRailContributions;
  snapshot: WireSnapshot | null;
};

declare global {
  interface Window {
    __lensWire?: LensWireHook;
    __wireSnapshot?: WireSnapshot;
  }
}

export function WireDevHook() {
  const navigation = useNavigation();

  useEffect(() => {
    if (!isWireMode()) return;
    const hook: LensWireHook = {
      navigation,
      listWorkbenchViews,
      listPaneContributions,
      listBundledExtensions,
      listExtensionSurfaces,
      listExtensionRailContributions,
      snapshot: getWireSnapshot(),
    };
    window.__lensWire = hook;
    return () => {
      if (window.__lensWire === hook) delete window.__lensWire;
    };
  }, [navigation]);

  return null;
}
