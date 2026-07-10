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

export function useSessionArtifacts(
  sessionId: string | null | undefined,
  options?: {
    /** Any value whose CHANGE should trigger a refetch (e.g. the nexus
     * roster's activity line) — turn-refresh events for the session id
     * always refetch regardless. */
    refresh?: unknown;
  },
): EgregoreBriefArtifacts | null {
  const runtime = useLensRuntimeOptional();
  const refresh = options?.refresh;
  const [artifactGroups, setArtifactGroups] = useState<{
    groups: readonly SessionArtifactGroup[];
    total: number;
  } | null>(null);
  useEffect(() => {
    if (!sessionId || !runtime) {
      setArtifactGroups(null);
      return;
    }
    let cancelled = false;
    const fetchArtifacts = () => {
      runtime.scaffolds
        .listSessionArtifacts(sessionId)
        .then((result) => {
          if (!cancelled) {
            setArtifactGroups({ groups: result.groups, total: result.total });
          }
        })
        .catch(() => {
          if (!cancelled) setArtifactGroups(null);
        });
    };
    fetchArtifacts();
    const onTurnRefresh = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | { sessionId?: unknown }
        | undefined;
      if (detail?.sessionId === sessionId) fetchArtifacts();
    };
    window.addEventListener(RUNTIME_TURN_REFRESH_EVENT, onTurnRefresh);
    return () => {
      cancelled = true;
      window.removeEventListener(RUNTIME_TURN_REFRESH_EVENT, onTurnRefresh);
    };
  }, [runtime, sessionId, refresh]);
  const openArtifact = useCallback((path: string) => {
    requestPaneActivation(FILES_SURFACE_ID);
    requestExplorerFileOpen(path);
  }, []);
  return useMemo<EgregoreBriefArtifacts | null>(() => {
    if (!sessionId || !runtime || !artifactGroups) return null;
    return {
      groups: artifactGroups.groups,
      total: artifactGroups.total,
      open: openArtifact,
      search: async (query: string) => {
        const result = await runtime.scaffolds.listSessionArtifacts(sessionId, {
          query,
        });
        return result.groups.flatMap((group) =>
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
  }, [artifactGroups, openArtifact, runtime, sessionId]);
}
