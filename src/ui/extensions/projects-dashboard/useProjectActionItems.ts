import { useEffect, useRef, useState } from "react";
import type { ProjectActionItemsSource } from "@/ports/extensions/ProjectIntegrationPort";
import type { PersistedActionItem } from "@/ui/extensions/host";

type KnownItems = {
  items: PersistedActionItem[];
  snapshotAuthoritative: boolean;
};

const knownItemsBySource = new WeakMap<ProjectActionItemsSource, KnownItems>();

function isSourceStale(source: ProjectActionItemsSource | undefined): boolean {
  return source?.readStatus?.()?.state === "stale";
}

function seedItems(source: ProjectActionItemsSource | undefined): PersistedActionItem[] {
  if (!source || isSourceStale(source)) return [];
  const snap = [...source.getSnapshot()];
  const known = knownItemsBySource.get(source);
  if (!known) return snap;
  if (known.snapshotAuthoritative) return snap;
  return snap.length > 0 ? snap : [...known.items];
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
      const stale = isSourceStale(actionItemsSource);
      const next = [...actionItemsSource.getSnapshot()];
      if (stale) {
        knownItemsBySource.delete(actionItemsSource);
        settled = false;
        setActions(next);
        setLoadedActionSource(undefined);
        setActionsUnavailable(true);
        return;
      }
      if (fromSubscription) {
        settled = true;
        knownItemsBySource.set(actionItemsSource, { items: next, snapshotAuthoritative: true });
        setActions(next);
        setLoadedActionSource(actionItemsSource);
        setActionsUnavailable(false);
        return;
      }
      if (settled) {
        const known = knownItemsBySource.get(actionItemsSource);
        if (known?.snapshotAuthoritative || next.length > 0) {
          setActions(next);
          knownItemsBySource.set(actionItemsSource, {
            items: next,
            snapshotAuthoritative: Boolean(known?.snapshotAuthoritative || next.length > 0),
          });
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
          if (isSourceStale(actionItemsSource)) {
            settled = false;
            knownItemsBySource.delete(actionItemsSource);
            setLoadedActionSource(undefined);
            setActionsUnavailable(true);
          } else {
            settled = true;
            knownItemsBySource.set(actionItemsSource, {
              items: next,
              snapshotAuthoritative: next.length === 0 || actionItemsSource.getSnapshot().length > 0,
            });
            setActions(next);
            setLoadedActionSource(actionItemsSource);
            setActionsUnavailable(false);
          }
        }
      },
      () => {
        if (!cancelled) {
          settled = false;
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
