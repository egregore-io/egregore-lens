import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
export const LOCAL_SHELL_CWD_FAILED_REASON = "Could not verify the project or session folder.";

export type OperatorShellCwd =
  | Readonly<{ status: "pending" }>
  | Readonly<{ status: "failed"; retry(): void }>
  | Readonly<{ status: "ready"; cwd: string | null; isCurrent(): boolean }>;

type ShellCwdVisit = Readonly<{
  projectId: string | null | undefined;
  runtime: ReturnType<typeof useLensRuntimeOptional>;
  generation: number;
  localSessionFolder: string | null;
  retryLocalSessionFolder?: () => void;
}>;

const PENDING = Object.freeze({ status: "pending" as const });
const HOME: LocalShellCwd = Object.freeze({ status: "ready", cwd: null });
type ShellCwdResult =
  | { status: "ready"; cwd: string | null }
  | { status: "failed"; needsSessionFolder?: true };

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
  const result = useShellCwdFor(layout, sourceProjectId, false);
  return useMemo<LocalShellCwd>(() => result.status === "pending" ? PENDING
    : result.status === "ready" && result.cwd ? { status: "ready", cwd: result.cwd }
    : HOME, [result]);
}

/** The operator's session Shell can use a proved project folder or the
 * exact local session folder. Undefined project scope means unproved,
 * whereas null proves the session is not assigned to a project. */
export function useOperatorShellCwd(
  layout: { state?: LayoutPort["state"] } | null,
  sourceProjectId?: string | null,
  localSessionFolder?: string,
  retryLocalSessionFolder?: () => void,
): OperatorShellCwd {
  return useShellCwdFor(layout, sourceProjectId, true, localSessionFolder, retryLocalSessionFolder);
}

function provedLocalFolder(path: unknown): string | null {
  return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") &&
    !/[\u0000-\u001f\u007f]/.test(path) ? path : null;
}

function useShellCwdFor(
  layout: { state?: LayoutPort["state"] } | null,
  sourceProjectId: string | null | undefined,
  requireProjectProof: boolean,
  localSessionFolder?: string,
  retryLocalSessionFolder?: () => void,
): OperatorShellCwd {
  const activeProjectId = useActiveShellProjectId(layout);
  const projectId = sourceProjectId === undefined && !requireProjectProof ? activeProjectId : sourceProjectId;
  const sessionFolder = provedLocalFolder(localSessionFolder);
  const runtime = useLensRuntimeOptional();
  // Bumped when the backend reports this project changed: the folder is read again, and the
  // shell's cwd is pending until that read settles (never a detached folder).
  const generationRef = useRef(0);
  const [, setGeneration] = useState(0);
  const refresh = useCallback(() => {
    setGeneration(++generationRef.current);
  }, []);
  const generation = generationRef.current;
  // The visit: one continuous stay on one project, with one runtime, at one refresh token. Any
  // change — switching A→B→A, a new runtime, a refresh — starts a NEW visit, and a folder read
  // settled for an earlier visit is never used (it may name a folder since detached).
  const visitRef = useRef<ShellCwdVisit | null>(null);
  const previous = visitRef.current;
  if (
    !previous ||
    previous.projectId !== projectId ||
    previous.runtime !== runtime ||
    previous.generation !== generation ||
    previous.localSessionFolder !== sessionFolder ||
    previous.retryLocalSessionFolder !== retryLocalSessionFolder
  ) {
    visitRef.current = { projectId, runtime, generation, localSessionFolder: sessionFolder, retryLocalSessionFolder };
  }
  const visit = visitRef.current!;
  const [resolved, setResolved] = useState<
    { visit: ShellCwdVisit; result: ShellCwdResult } | null
  >(null);
  const isCurrent = useCallback(() =>
    visitRef.current === visit && generationRef.current === visit.generation, [visit]);
  const retry = useCallback(() => { if (isCurrent()) refresh(); }, [isCurrent, refresh]);
  const retrySessionFolder = useCallback(() => {
    if (!isCurrent()) return;
    if (visit.retryLocalSessionFolder) visit.retryLocalSessionFolder();
    else refresh();
  }, [isCurrent, refresh, visit]);

  useEffect(() => {
    if (!projectId) return undefined;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      const id =
        detail && typeof detail === "object" ? (detail as { id?: unknown }).id : undefined;
      if (typeof id === "string" && id !== projectId) return;
      refresh();
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
  }, [projectId, refresh]);

  useEffect(() => {
    const { projectId: visitProjectId, runtime: visitRuntime } = visit;
    if (!visitProjectId || !visitRuntime) return undefined;
    let cancelled = false;
    const settle = (result: ShellCwdResult) => {
      if (cancelled || !isCurrent()) return;
      setResolved({ visit, result });
    };
    Promise.resolve()
      .then(() => visitRuntime.projects.get(visitProjectId))
      .then((detail) => {
        if (requireProjectProof && (detail?.project?.id !== visitProjectId ||
            !Array.isArray(detail?.resources))) {
          settle({ status: "failed" });
          return;
        }
        const resource = defaultCodingRepoResource(detail?.resources ?? []);
        const cwd = codingResourcePath(resource);
        if (requireProjectProof) {
          const provedCwd = resource
            ? resource.project_id === visitProjectId ? provedLocalFolder(cwd) : null
            : visit.localSessionFolder;
          settle(provedCwd ? { status: "ready", cwd: provedCwd }
            : resource ? { status: "failed" } : { status: "failed", needsSessionFolder: true });
          return;
        }
        settle({ status: "ready", cwd: cwd || null });
      })
      .catch(() => settle({ status: "failed" }));
    return () => {
      cancelled = true;
    };
  }, [isCurrent, requireProjectProof, visit]);

  return useMemo<OperatorShellCwd>(() => {
    if (!visit.projectId) {
      if (!requireProjectProof) return { status: "ready", cwd: null, isCurrent };
      return visit.projectId === null && visit.localSessionFolder
        ? { status: "ready", cwd: visit.localSessionFolder, isCurrent }
        : { status: "failed", retry: visit.projectId === null ? retrySessionFolder : retry };
    }
    if (!visit.runtime) return { status: "failed", retry };
    if (resolved?.visit !== visit) return PENDING;
    if (resolved.result.status === "failed") return {
      status: "failed",
      retry: resolved.result.needsSessionFolder ? retrySessionFolder : retry,
    };
    return { ...resolved.result, isCurrent };
  }, [isCurrent, requireProjectProof, resolved, retry, retrySessionFolder, visit]);
}
