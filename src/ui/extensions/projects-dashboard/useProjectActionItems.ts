import { useEffect, useState } from "react";
import type { ProjectActionItemsSource } from "@/ports/extensions/ProjectIntegrationPort";
import type { PersistedActionItem } from "@/ui/extensions/host";

/** Follow the bundled Action Board snapshot for Projects consumers. */
export function useProjectActionItems(actionItemsSource: ProjectActionItemsSource | undefined) {
  const [actions, setActions] = useState<PersistedActionItem[]>([]);
  const [actionsUnavailable, setActionsUnavailable] = useState(false);
  const [loadedActionSource, setLoadedActionSource] = useState<typeof actionItemsSource>();
  useEffect(() => {
    if (!actionItemsSource) {
      setLoadedActionSource(undefined);
      setActions([]);
      setActionsUnavailable(true);
      return;
    }
    let cancelled = false;
    const syncSnapshot = () => {
      if (!cancelled) setActions([...actionItemsSource.getSnapshot()]);
    };
    const unsubscribe = actionItemsSource.subscribe(syncSnapshot);
    syncSnapshot();
    void actionItemsSource.refresh().then(
      (items) => {
        if (!cancelled) {
          setActions([...items]);
          setLoadedActionSource(actionItemsSource);
          setActionsUnavailable(false);
        }
      },
      () => {
        if (!cancelled) setActionsUnavailable(true);
      },
    );
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [actionItemsSource]);
  return { actions, actionsUnavailable, loadedActionSource };
}
