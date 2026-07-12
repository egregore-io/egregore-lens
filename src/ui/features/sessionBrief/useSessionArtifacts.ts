// Shared artifact feed for session-brief fillers (Drill down tray).
//
// ONE fetch path for every lane — egregore sessions and nexus agent
// recordings alike read `listSessionArtifacts` over the committed PACT
// projection; artifacts land in the brief tray, never as transcript cards
// (spec ruling #5). Opens ride the SAME explorer gesture tool-call rows use.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { SessionArtifactGroup } from "@/runtime/implementations/tauriCommands";
import { RUNTIME_TURN_REFRESH_EVENT } from "@/stores/session/sessions/runtime/turnStatusEvents";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import type { EgregoreBriefArtifacts } from "./egregoreBrief";

export type SessionArtifactsFetch = (
  query?: string,
) => Promise<{ groups: readonly SessionArtifactGroup[]; total: number }>;

type ArtifactProjection = {
  groups: readonly SessionArtifactGroup[];
  total: number;
};

type CachedArtifactProjection = {
  owner: object;
  sessionId: string;
  projection: ArtifactProjection;
};

// UI cache only: canonical truth remains the PACT projection. Keeping the
// last successful bounded result prevents lane remounts, reconnects, or a
// transient reader failure from blanking the tray before the next fact event.
const artifactProjectionCaches = new WeakMap<
  object,
  Map<string, ArtifactProjection>
>();
const artifactProjectionLoads = new WeakMap<
  object,
  Map<string, Promise<ArtifactProjection>>
>();

function cacheFor(owner: object): Map<string, ArtifactProjection> {
  let cache = artifactProjectionCaches.get(owner);
  if (!cache) {
    cache = new Map();
    artifactProjectionCaches.set(owner, cache);
  }
  return cache;
}

function loadProjection(
  owner: object,
  key: string,
  load: () => Promise<ArtifactProjection>,
): Promise<ArtifactProjection> {
  let loads = artifactProjectionLoads.get(owner);
  if (!loads) {
    loads = new Map();
    artifactProjectionLoads.set(owner, loads);
  }
  const active = loads.get(key);
  if (active) return active;
  const pending = load().finally(() => {
    if (loads?.get(key) === pending) loads.delete(key);
  });
  loads.set(key, pending);
  return pending;
}

export function useSessionArtifacts(
  sessionId: string | null | undefined,
  options?: {
    /** Any value whose CHANGE should trigger a refetch (for example, a
     * canonical PACT commit generation) — turn-refresh events for the
     * session id always refetch regardless. */
    refresh?: unknown;
    /** Source override: plugins whose recordings live outside the kernel
     * sessions root (C23 spaces) supply their own fetch — the tray, search,
     * and open behavior stay shared. */
    fetch?: SessionArtifactsFetch;
    /** Stable source identity for retaining a projection across remounts. */
    cacheScope?: object;
  },
): EgregoreBriefArtifacts | null {
  const runtime = useLensRuntimeOptional();
  const refresh = options?.refresh;
  const fetchOverride = options?.fetch;
  const cacheScope = options?.cacheScope ?? runtime ?? null;
  const [cachedProjection, setCachedProjection] =
    useState<CachedArtifactProjection | null>(() => {
      if (!sessionId || !cacheScope) return null;
      const projection = cacheFor(cacheScope).get(sessionId);
      return projection
        ? { owner: cacheScope, sessionId, projection }
        : null;
    });
  const artifactGroups =
    sessionId && cacheScope &&
    cachedProjection?.owner === cacheScope &&
    cachedProjection.sessionId === sessionId
      ? cachedProjection.projection
      : sessionId && cacheScope
        ? (cacheFor(cacheScope).get(sessionId) ?? null)
        : null;
  useEffect(() => {
    if (!sessionId || !cacheScope || (!runtime && !fetchOverride)) {
      setCachedProjection(null);
      return;
    }
    let cancelled = false;
    const retained = cacheFor(cacheScope).get(sessionId);
    setCachedProjection(
      retained
        ? { owner: cacheScope, sessionId, projection: retained }
        : null,
    );
    const fetchArtifacts = () => {
      const source = loadProjection(
        cacheScope,
        `${sessionId}\u0000${String(refresh ?? "initial")}`,
        () =>
          fetchOverride
            ? fetchOverride()
            : runtime!.scaffolds.listSessionArtifacts(sessionId),
      );
      source
        .then((result) => {
          if (!cancelled) {
            if (!Array.isArray(result?.groups)) {
              return;
            }
            const projection = {
              groups: result.groups,
              total:
                typeof result.total === "number"
                  ? result.total
                  : result.groups.length,
            } satisfies ArtifactProjection;
            cacheFor(cacheScope).set(sessionId, projection);
            setCachedProjection({
              owner: cacheScope,
              sessionId,
              projection,
            });
          }
        })
        // Keep the last canonical projection on transient reader/reconnect
        // failures. The next commit/turn event retries and atomically swaps it.
        .catch(() => undefined);
    };
    fetchArtifacts();
    const onTurnRefresh = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        { sessionId?: unknown } | undefined;
      if (detail?.sessionId === sessionId) fetchArtifacts();
    };
    window.addEventListener(RUNTIME_TURN_REFRESH_EVENT, onTurnRefresh);
    return () => {
      cancelled = true;
      window.removeEventListener(RUNTIME_TURN_REFRESH_EVENT, onTurnRefresh);
    };
  }, [cacheScope, runtime, sessionId, refresh, fetchOverride]);
  const openArtifact = useCallback((path: string) => {
    requestPaneActivation(FILES_SURFACE_ID);
    requestExplorerFileOpen(path);
  }, []);
  return useMemo<EgregoreBriefArtifacts | null>(() => {
    if (!sessionId || (!runtime && !fetchOverride) || !artifactGroups)
      return null;
    return {
      groups: artifactGroups.groups,
      total: artifactGroups.total,
      open: openArtifact,
      search: async (query: string) => {
        const retainedCount = artifactGroups.groups.reduce(
          (count, group) => count + group.artifacts.length,
          0,
        );
        const normalizedQuery = query.trim().toLowerCase();
        const result =
          retainedCount >= artifactGroups.total
            ? {
                total: artifactGroups.total,
                groups: artifactGroups.groups.map((group) => ({
                  ...group,
                  artifacts: group.artifacts.filter(
                    (artifact) =>
                      artifact.name.toLowerCase().includes(normalizedQuery) ||
                      artifact.path.toLowerCase().includes(normalizedQuery),
                  ),
                })),
              }
            : fetchOverride
              ? await fetchOverride(query)
              : await runtime!.scaffolds.listSessionArtifacts(sessionId, {
                  query,
                });
        if (!Array.isArray(result?.groups)) return [];
        const groups = result.groups as readonly SessionArtifactGroup[];
        return groups.flatMap((group) =>
          group.artifacts.map((artifact) => ({
            id: artifact.id,
            name: artifact.name,
            kind: artifact.kind,
            recency:
              group.id === "latest"
                ? ("latest" as const)
                : ("earlier" as const),
            ...(artifact.created_at_ms != null
              ? { createdAt: artifact.created_at_ms }
              : {}),
            ...(artifact.turn != null ? { turn: artifact.turn } : {}),
            ...(artifact.sub ? { sub: artifact.sub } : {}),
            actions: {
              primary: "open" as const,
              revealPath: artifact.path,
              open: () => openArtifact(artifact.path),
            },
          })),
        );
      },
    };
  }, [artifactGroups, fetchOverride, openArtifact, runtime, sessionId]);
}
