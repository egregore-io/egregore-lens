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

export function useSessionArtifacts(
  sessionId: string | null | undefined,
  options?: {
    /** Any value whose CHANGE should trigger a refetch (e.g. the nexus
     * roster's activity line) — turn-refresh events for the session id
     * always refetch regardless. */
    refresh?: unknown;
    /** Source override: plugins whose recordings live outside the kernel
     * sessions root (C23 spaces) supply their own fetch — the tray, search,
     * and open behavior stay shared. */
    fetch?: SessionArtifactsFetch;
  },
): EgregoreBriefArtifacts | null {
  const runtime = useLensRuntimeOptional();
  const refresh = options?.refresh;
  const fetchOverride = options?.fetch;
  const [artifactGroups, setArtifactGroups] = useState<{
    groups: readonly SessionArtifactGroup[];
    total: number;
  } | null>(null);
  useEffect(() => {
    if (!sessionId || (!runtime && !fetchOverride)) {
      setArtifactGroups(null);
      return;
    }
    let cancelled = false;
    const fetchArtifacts = () => {
      const source = fetchOverride
        ? fetchOverride()
        : runtime!.scaffolds.listSessionArtifacts(sessionId);
      source
        .then((result) => {
          if (!cancelled) {
            if (!Array.isArray(result?.groups)) {
              setArtifactGroups(null);
              return;
            }
            setArtifactGroups({
              groups: result.groups,
              total:
                typeof result.total === "number"
                  ? result.total
                  : result.groups.length,
            });
          }
        })
        .catch(() => {
          if (!cancelled) setArtifactGroups(null);
        });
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
  }, [runtime, sessionId, refresh, fetchOverride]);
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
        const result = fetchOverride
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
