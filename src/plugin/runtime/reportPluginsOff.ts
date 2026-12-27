import { useEffect, useRef, useSyncExternalStore } from "react";
import { listRegisteredExtensions, registeredExtensionIsDisabled, registeredExtensionsRevision, subscribeRegisteredExtensions } from "@/stores/extensions/extensionHost";
import { setPluginsOff } from "@/runtime/implementations/tauriDomains";

/** Python runs the plugins' tools: it is told which plugins are switched off here, on start and on each change. */
export function useReportPluginsOff(enabled: boolean): void {
  const revision = useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const told = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const off = listRegisteredExtensions().map(({ id }) => id).filter(registeredExtensionIsDisabled).sort();
    if (told.current === off.join()) return;
    told.current = off.join();
    // A Lens without this command keeps every tool.
    void setPluginsOff(off).catch(() => { told.current = null; });
  }, [enabled, revision]);
}
