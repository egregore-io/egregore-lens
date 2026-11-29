import { useEffect, useRef, useState } from "react";
import type { ProjectActionItemsSource } from "@/ports/extensions/ProjectIntegrationPort";
import type { PersistedActionItem } from "@/ui/extensions/host";

const knownItemsBySource = new WeakMap<ProjectActionItemsSource, PersistedActionItem[]>();

function isSourceStale(source: ProjectActionItemsSource | undefined): boolean {
  return source?.readStatus?.()?.state === "stale";
}

function seedItems(source: ProjectActionItemsSource | undefined): PersistedActionItem[] {
  if (!source || isSourceStale(source)) return [];
  const snap = [...source.getSnapshot()];
  if (snap.length > 0) return snap;
  const known = knownItemsBySource.get(source);
  return known ? [...known] : [];
}

function seedLoadedSource(source: ProjectActionItemsSource | undefined): ProjectActionItemsSource | undefined {
  if (!source || isSourceStale(source) || !knownItemsBySource.has(source)) return undefined;
  return source;
}

/** Follow the bundled Action Board snapshot for Projects consumers. */
export function useProjectActionItems(actionItemsSource: ProjectActionItemsSource | undefined) {
  const [actions, setActions] = useState<PersistedActionItem[]>(() => seedItems(actionItemsSource));
  const [actionsUnavailable, setActionsUnavailable] = useState(() => !actionItemsSource);
  const [loadedActionSource, setLoadedActionSource] = useState<typeof actionItemsSource>(() =>
    seedLoadedSource(actionItemsSource),
  );
  const previousSource = useRef(actionItemsSource);
  if (previousSource.current !== actionItemsSource) {
    previousSource.current = actionItemsSource;
    setActions(seedItems(actionItemsSource));
    setLoadedActionSource(seedLoadedSource(actionItemsSource));
    setActionsUnavailable(!actionItemsSource);
  }
  useEffect(() => {
    if (!actionItemsSource) {
      setLoadedActionSource(undefined);
      setActions([]);
      setActionsUnavailable(true);
      return;
    }
    let cancelled = false;
    let settled = seedLoadedSource(actionItemsSource) === actionItemsSource;
    if (settled) {
      setActions(seedItems(actionItemsSource));
      setLoadedActionSource(actionItemsSource);
      setActionsUnavailable(false);
    }
    const syncSnapshot = (fromSubscription: boolean) => {
      if (cancelled) return;
      if (isSourceStale(actionItemsSource)) {
        knownItemsBySource.delete(actionItemsSource);
      }
      const next = [...actionItemsSource.getSnapshot()];
      if (settled) {
        if (fromSubscription || next.length > 0) {
          setActions(next);
          if (!isSourceStale(actionItemsSource)) knownItemsBySource.set(actionItemsSource, next);
        }
      } else {
        setActions(next);
      }
    };
    const unsubscribe = actionItemsSource.subscribe(() => syncSnapshot(true));
    syncSnapshot(false);
    void actionItemsSource.refresh().then(
      (items) => {
        if (!cancelled) {
          const next = [...items];
          settled = true;
          if (isSourceStale(actionItemsSource)) {
            knownItemsBySource.delete(actionItemsSource);
            setLoadedActionSource(undefined);
            setActionsUnavailable(true);
          } else {
            knownItemsBySource.set(actionItemsSource, next);
            setActions(next);
            setLoadedActionSource(actionItemsSource);
            setActionsUnavailable(false);
          }
        }
      },
      () => {
        if (!cancelled) {
          knownItemsBySource.delete(actionItemsSource);
          setLoadedActionSource(undefined);
          setActionsUnavailable(true);
        }
      },
    );
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [actionItemsSource]);
  return { actions, actionsUnavailable, loadedActionSource };
}
