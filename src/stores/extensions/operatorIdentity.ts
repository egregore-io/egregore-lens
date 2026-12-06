import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { ProjectOperatorIdentity, ProjectOperatorSource } from "@/ports";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
} from "./extensionHost";

/**
 * Subscribe to the signed-in human operator identity exposed by any registered
 * project integration (`ProjectIntegrationContribution.operator`). Returns
 * `null` when no operator identity is available.
 */
export function useOperatorIdentity(): ProjectOperatorIdentity | null {
  const revision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  const sources = useMemo<readonly ProjectOperatorSource[]>(
    () =>
      listRegisteredProjectIntegrations().flatMap(({ integration }) =>
        integration.operator ? [integration.operator] : [],
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [revision],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribes: Array<() => void> = [];
      for (const source of sources) {
        try {
          const unsub = source.subscribe(listener);
          if (typeof unsub === "function") unsubscribes.push(unsub);
        } catch {
          // A failing provider subscription stays isolated.
        }
      }
      return () => {
        for (const unsub of unsubscribes) {
          try {
            unsub();
          } catch {
            // A failing provider cleanup never breaks host consumers.
          }
        }
      };
    },
    [sources],
  );
  const cachedRef = useRef<ProjectOperatorIdentity | null>(null);
  const getSnapshot = useCallback((): ProjectOperatorIdentity | null => {
    let found: string | null = null;
    for (const source of sources) {
      try {
        const snap = source.getSnapshot();
        const name = typeof snap?.name === "string" ? snap.name.trim() : "";
        if (name) {
          found = name;
          break;
        }
      } catch {
        // A failing provider snapshot stays isolated.
      }
    }
    if (!found) {
      cachedRef.current = null;
      return null;
    }
    if (cachedRef.current && cachedRef.current.name === found) {
      return cachedRef.current;
    }
    cachedRef.current = Object.freeze({ name: found });
    return cachedRef.current;
  }, [sources]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
