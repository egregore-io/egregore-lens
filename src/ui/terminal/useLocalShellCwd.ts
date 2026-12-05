import { useEffect, useMemo, useRef, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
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
 * Where the user's own Shell starts. `pending` while the active project's folder is being read
 * (openers must wait: opening now would pin a home shell, since there is one shell per folder);
 * `ready` with the folder, or with `null` — home — only when there is no project, the project
 * links no folder, or the read failed.
 */
export type LocalShellCwd =
  | Readonly<{ status: "pending" }>
  | Readonly<{ status: "ready"; cwd: string | null }>;

export const LOCAL_SHELL_CWD_PENDING_REASON = "Finding the project folder…";

type ShellCwdVisit = Readonly<{
  projectId: string | null;
  runtime: ReturnType<typeof useLensRuntimeOptional>;
  generation: number;
}>;

const PENDING: LocalShellCwd = Object.freeze({ status: "pending" });
const HOME: LocalShellCwd = Object.freeze({ status: "ready", cwd: null });

/**
 * The folder the user's own Shell starts in: the active project's folder, picked by the same
 * rule Coding Mode uses (its primary repo, else its first linked repo or folder). It is read
 * again whenever the backend reports that project changed (a folder linked or detached).
 */
export function useLocalShellCwd(): LocalShellCwd {
  return useLocalShellCwdFor(useLayoutPortOptional());
}

/** A source-scoped caller can supply its own project or an explicit null for
 * a projectless session. Only omitted scope follows the active layout. */
export function useLocalShellCwdFor(
  layout: { state?: LayoutPort["state"] } | null,
  sourceProjectId?: string | null,
): LocalShellCwd {
  const activeProjectId = useActiveShellProjectId(layout);
  const projectId = sourceProjectId === undefined ? activeProjectId : sourceProjectId;
  const runtime = useLensRuntimeOptional();
  // Bumped when the backend reports this project changed: the folder is read again, and the
  // shell's cwd is pending until that read settles (never a detached folder).
  const [generation, setGeneration] = useState(0);
  // The visit: one continuous stay on one project, with one runtime, at one refresh token. Any
  // change — switching A→B→A, a new runtime, a refresh — starts a NEW visit, and a folder read
  // settled for an earlier visit is never used (it may name a folder since detached).
  const visitRef = useRef<ShellCwdVisit | null>(null);
  const previous = visitRef.current;
  if (
    !previous ||
    previous.projectId !== projectId ||
    previous.runtime !== runtime ||
    previous.generation !== generation
  ) {
    visitRef.current = { projectId, runtime, generation };
  }
  const visit = visitRef.current!;
  const [resolved, setResolved] = useState<
    { visit: ShellCwdVisit; cwd: string | null } | null
  >(null);

  useEffect(() => {
    if (!projectId) return undefined;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      const id =
        detail && typeof detail === "object" ? (detail as { id?: unknown }).id : undefined;
      if (typeof id === "string" && id !== projectId) return;
      setGeneration((value) => value + 1);
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
  }, [projectId]);

  useEffect(() => {
    const { projectId: visitProjectId, runtime: visitRuntime } = visit;
    if (!visitProjectId || !visitRuntime) return undefined;
    let cancelled = false;
    const settle = (cwd: string | null) => {
      if (cancelled) return;
      setResolved({ visit, cwd });
    };
    Promise.resolve()
      .then(() => visitRuntime.projects.get(visitProjectId))
      .then(
        (detail) => {
          const resource = defaultCodingRepoResource(detail?.resources ?? []);
          settle(codingResourcePath(resource) || null);
        },
        () => settle(null),
      );
    return () => {
      cancelled = true;
    };
  }, [visit]);

  return useMemo<LocalShellCwd>(() => {
    if (!visit.projectId) return HOME;
    // No runtime to read the project with: nothing will ever settle, so use home.
    if (!visit.runtime) return HOME;
    if (resolved?.visit !== visit) return PENDING;
    return resolved.cwd ? { status: "ready", cwd: resolved.cwd } : HOME;
  }, [resolved, visit]);
}
