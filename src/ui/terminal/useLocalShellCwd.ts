import { useEffect, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { SessionMeta } from "@/runtime/types/sessions";
import { useSessionStore as useSessionSliceStore } from "@/stores/session/store/sessionStore";
import type { LayoutPort } from "@/ports";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import {
  codingResourcePath,
  defaultCodingRepoResource,
} from "@/ui/extensions/projects-dashboard/projectCodingModel";
import { activeProjectIdForRail } from "@/ui/features/projects/rail/projectRailScope";

/**
 * The active project, scoped the way the projects rail and the Files reader scope it: the
 * project of the main (else right) surface — a project surface or a Nexus lane carrying
 * `params.projectId` — or of the chat session shown there.
 */
export function useActiveShellProjectId(
  layout: { state?: LayoutPort["state"] } | null,
): string | null {
  const state = layout?.state;
  const mainId = state?.regions.main.activeSurfaceId ?? null;
  const rightId = state?.regions.right?.activeSurfaceId ?? null;
  const mainSurface = mainId ? state?.surfaces[mainId] ?? null : null;
  const rightSurface = rightId ? state?.surfaces[rightId] ?? null : null;
  return useSessionSliceStore((slices) => {
    const sessions: SessionMeta[] = [];
    for (const slice of Object.values(slices.sessions)) {
      if (slice?.meta) sessions.push(slice.meta);
    }
    const currentSessionId = slices.currentSessionId ?? null;
    return (
      activeProjectIdForRail({ currentSessionId, sessions, surface: mainSurface }) ??
      activeProjectIdForRail({ currentSessionId, sessions, surface: rightSurface })
    );
  });
}

/**
 * The folder the user's own Shell starts in: the active project's folder, picked by the same
 * rule Coding Mode uses (its primary repo, else its first linked repo or folder). `null` when
 * there is no project or it links no folder — the terminal host then starts in the home folder.
 */
export function useLocalShellCwd(): string | null {
  return useLocalShellCwdFor(useLayoutPortOptional());
}

/** Same as `useLocalShellCwd`, for a component that already holds the layout port. */
export function useLocalShellCwdFor(
  layout: { state?: LayoutPort["state"] } | null,
): string | null {
  const projectId = useActiveShellProjectId(layout);
  const runtime = useLensRuntimeOptional();
  const [resolved, setResolved] = useState<{ projectId: string; cwd: string | null } | null>(
    null,
  );

  useEffect(() => {
    if (!projectId || !runtime) return undefined;
    let cancelled = false;
    Promise.resolve()
      .then(() => runtime.projects.get(projectId))
      .then(
        (detail) => {
          if (cancelled) return;
          const resource = defaultCodingRepoResource(detail?.resources ?? []);
          const cwd = codingResourcePath(resource) || null;
          setResolved((prev) =>
            prev?.projectId === projectId && prev.cwd === cwd ? prev : { projectId, cwd },
          );
        },
        () => {
          if (cancelled) return;
          setResolved((prev) =>
            prev?.projectId === projectId && prev.cwd === null ? prev : { projectId, cwd: null },
          );
        },
      );
    return () => {
      cancelled = true;
    };
  }, [projectId, runtime]);

  return projectId && resolved?.projectId === projectId ? resolved.cwd : null;
}
