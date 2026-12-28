import { useEffect, useRef, useSyncExternalStore } from "react";
import { listRegisteredExtensions, registeredExtensionIsDisabled, registeredExtensionsRevision, subscribeRegisteredExtensions } from "@/stores/extensions/extensionHost";
import { setPluginsOff } from "@/runtime/implementations/tauriDomains";
import { beginRegistryLoading } from "@/ui/workbench/protocol";

/** Python runs the plugins' tools: it is told which plugins are switched off here, on start and on each change. */
export function useReportPluginsOff(enabled: boolean): void {
  const revision = useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const told = useRef<string | null>(null);
  const initialSynced = useRef(false);
  useEffect(() => {
    if (!enabled) return;
    const off = listRegisteredExtensions().map(({ id }) => id).filter(registeredExtensionIsDisabled).sort();
    if (told.current === off.join()) return;
    told.current = off.join();
    const release = initialSynced.current ? null : beginRegistryLoading();
    const finish = () => {
      if (!release) return;
      initialSynced.current = true;
      release();
    };
    // A Lens without this command keeps every tool.
    void setPluginsOff(off)
      .catch(() => { told.current = null; })
      .finally(finish);
    return finish;
  }, [enabled, revision]);
}
