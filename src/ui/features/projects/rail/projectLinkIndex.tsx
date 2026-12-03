// T-33: what each project links (its runtime links) and works in (its
// workspace sources), read for every project so the project bar can show
// "also in …" and an agent session can belong to more than one project
// (ruling 1). A native Lens agent session is linked with a C35 runtime link of
// kind `lens-session` through the trusted Projects path: the link never moves
// the session (its home project_id is untouched) and never copies it.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime";
import type { ProjectDetail, ProjectResource, ProjectRuntimeLink } from "@/runtime/types/projects";
import type { ProjectMeta, SessionMeta } from "@/ports";
import { toast } from "@/stores/toasts/toasts";
import { isWorkspaceResource } from "@/ui/extensions/projects-dashboard/projectWorkspaces";

export const LENS_SESSION_LINK_KIND = "lens-session";
/** The opaque source of a native session link: sessions of this Lens. */
export const LENS_SESSION_LINK_SOURCE = "lens";

type ProjectLinks = Readonly<{
  links: readonly ProjectRuntimeLink[];
  sources: readonly ProjectResource[];
}>;

export type ProjectLinkIndex = Readonly<{
  /** True once every listed project has been read at least once. */
  ready: boolean;
  /** The project's workspace sources (repos and folders, C44). */
  sourcesOf(projectId: string): readonly ProjectResource[];
  /** Native agent sessions linked to the project (not its own sessions). */
  sessionLinksOf(projectId: string): readonly ProjectRuntimeLink[];
  /** Is `sessionId` linked (not owned) to `projectId`? */
  isSessionLinked(projectId: string, sessionId: string): boolean;
  /**
   * Names of the OTHER projects holding the same link identity
   * (kind, source, target). For a session, its home project is listed too.
   */
  alsoIn(projectId: string, kind: string, source: string | null, targetId: string): readonly string[];
  linkSession(projectId: string, session: Pick<SessionMeta, "id" | "title" | "project_id">): Promise<boolean>;
  unlinkSession(projectId: string, sessionId: string): Promise<boolean>;
}>;

const EMPTY_LINKS: ProjectLinks = Object.freeze({ links: [], sources: [] });

function linksFromDetail(detail: ProjectDetail): ProjectLinks {
  return {
    links: detail.runtime_links ?? [],
    sources: (detail.resources ?? []).filter(isWorkspaceResource),
  };
}

function refreshTarget(event: Event): string | null {
  const detail = (event as CustomEvent<unknown>).detail;
  const id = detail && typeof detail === "object" ? (detail as { id?: unknown }).id : undefined;
  return typeof id === "string" ? id : null;
}

function sessionLabel(session: Pick<SessionMeta, "title">): string {
  return session.title?.trim() || "Untitled session";
}

/**
 * Reads every live project's detail (bounded: one read per project, again
 * for a project when the backend reports it changed). A failed read leaves
 * that project with no links, never a stale project's.
 */
export function useProjectLinkIndex(
  projects: readonly ProjectMeta[],
  sessions: readonly SessionMeta[] = [],
): ProjectLinkIndex {
  const runtime = useLensRuntimeOptional();
  const [byProject, setByProject] = useState<ReadonlyMap<string, ProjectLinks>>(() => new Map());
  const sequences = useRef(new Map<string, number>());
  const live = useMemo(
    () => projects.filter((project) => project.status !== "archived"),
    [projects],
  );
  const projectKey = live.map((project) => project.id).join("\u0000");
  const nameOf = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const sessionById = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);

  const apply = useCallback((projectId: string, detail: ProjectDetail | null) => {
    setByProject((previous) => {
      const next = new Map(previous);
      next.set(projectId, detail && detail.project?.id === projectId ? linksFromDetail(detail) : EMPTY_LINKS);
      return next;
    });
  }, []);

  const read = useCallback(
    (projectId: string) => {
      const sequence = (sequences.current.get(projectId) ?? 0) + 1;
      sequences.current.set(projectId, sequence);
      let pending: Promise<ProjectDetail>;
      try {
        if (!runtime) throw new Error("no Lens runtime");
        pending = runtime.projects.get(projectId);
      } catch {
        apply(projectId, null);
        return;
      }
      void Promise.resolve(pending).then(
        (detail) => {
          if (sequences.current.get(projectId) === sequence) apply(projectId, detail);
        },
        () => {
          if (sequences.current.get(projectId) === sequence) apply(projectId, null);
        },
      );
    },
    [apply, runtime],
  );

  useEffect(() => {
    const ids = projectKey ? projectKey.split("\u0000") : [];
    for (const id of ids) read(id);
    setByProject((previous) => {
      const keep = new Set(ids);
      if ([...previous.keys()].every((id) => keep.has(id))) return previous;
      return new Map([...previous].filter(([id]) => keep.has(id)));
    });
    const onChanged = (event: Event) => {
      const target = refreshTarget(event);
      if (target === null) ids.forEach(read);
      else if (ids.includes(target)) read(target);
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
  }, [projectKey, read]);

  const linkSession = useCallback<ProjectLinkIndex["linkSession"]>(
    async (projectId, session) => {
      if (session.project_id === projectId || !runtime) return false;
      try {
        const detail = await runtime.projects.addRuntimeLink(projectId, {
          kind: LENS_SESSION_LINK_KIND,
          source: LENS_SESSION_LINK_SOURCE,
          target_id: session.id,
          metadata: { label: sessionLabel(session) },
        });
        apply(projectId, detail);
        return true;
      } catch (error) {
        toast({ kind: "error", message: `Could not link “${sessionLabel(session)}”: ${String(error)}` });
        read(projectId);
        return false;
      }
    },
    [apply, read, runtime],
  );

  const unlinkSession = useCallback<ProjectLinkIndex["unlinkSession"]>(
    async (projectId, sessionId) => {
      const link = byProject
        .get(projectId)
        ?.links.find((row) => row.kind === LENS_SESSION_LINK_KIND && row.target_id === sessionId);
      if (!link || !runtime) return false;
      const session = sessionById.get(sessionId);
      const label = session ? sessionLabel(session) : String(link.metadata?.label ?? "Agent session");
      try {
        const detail = await runtime.projects.removeRuntimeLink(projectId, link.id);
        apply(projectId, detail);
      } catch (error) {
        toast({ kind: "error", message: `Could not unlink “${label}”: ${String(error)}` });
        read(projectId);
        return false;
      }
      // C-025: only the association goes; Undo links it again.
      toast({
        message: `Unlinked “${label}” from ${nameOf.get(projectId) ?? "the project"}. The agent session itself stays.`,
        actionLabel: "Undo",
        onAction: () => {
          void linkSession(projectId, { id: sessionId, title: label, project_id: session?.project_id ?? null });
        },
      });
      return true;
    },
    [apply, byProject, linkSession, nameOf, read, runtime, sessionById],
  );

  return useMemo<ProjectLinkIndex>(() => {
    const linksOf = (projectId: string) => byProject.get(projectId)?.links ?? [];
    return {
      ready: live.every((project) => byProject.has(project.id)),
      sourcesOf: (projectId) => byProject.get(projectId)?.sources ?? [],
      sessionLinksOf: (projectId) => linksOf(projectId).filter((link) => link.kind === LENS_SESSION_LINK_KIND),
      isSessionLinked: (projectId, sessionId) =>
        linksOf(projectId).some((link) => link.kind === LENS_SESSION_LINK_KIND && link.target_id === sessionId),
      alsoIn: (projectId, kind, source, targetId) => {
        const names: string[] = [];
        if (kind === LENS_SESSION_LINK_KIND) {
          const home = sessionById.get(targetId)?.project_id;
          if (home && home !== projectId && nameOf.has(home)) names.push(nameOf.get(home)!);
        }
        for (const project of live) {
          if (project.id === projectId) continue;
          const holds = linksOf(project.id).some(
            (link) => link.kind === kind && link.target_id === targetId && (source === null || link.source === source),
          );
          if (holds && !names.includes(project.name)) names.push(project.name);
        }
        return names;
      },
      linkSession,
      unlinkSession,
    };
  }, [byProject, linkSession, live, nameOf, sessionById, unlinkSession]);
}

// ---------------------------------------------------------------------------
// Shared with the session rows (Link to project) and the project bar.
// ---------------------------------------------------------------------------

export type SessionProjectLinks = Readonly<{
  index: ProjectLinkIndex;
  projects: readonly ProjectMeta[];
  /** The project the bar is scoped to, if any ("Link to this project"). */
  currentProjectId: string | null;
}>;

const SessionProjectLinksContext = createContext<SessionProjectLinks | null>(null);

export function SessionProjectLinksProvider({ value, children }: { value: SessionProjectLinks; children: ReactNode }) {
  return <SessionProjectLinksContext.Provider value={value}>{children}</SessionProjectLinksContext.Provider>;
}

export function useSessionProjectLinks(): SessionProjectLinks | null {
  return useContext(SessionProjectLinksContext);
}
