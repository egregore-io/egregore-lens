import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Folder, FolderGit2 } from "lucide-react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { FileTreeNode } from "@/lib/types";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import { Button } from "@/ui/design/primitives";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/ui/design/primitives/overlays";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { FileRowPeek } from "./FileRowPeek";
import { isWorkspaceResource } from "@/ui/extensions/projects-dashboard/projectWorkspaces";
import type { ProjectResource } from "@/runtime/types/projects";
import "./ProjectFilesTree.css";

type ReadState<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "error" };

/** A collapsed branch unmounts its reader. A refresh cannot expose an old
 * response, even during the render before its replacement effect commits. */
function useBranchRead<T>(read: () => Promise<T>, revision = 0) {
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{
    read: () => Promise<T>; revision: number; attempt: number; result: ReadState<T>;
  } | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.resolve().then(async () => {
      if (!live) return;
      try {
        const value = await read();
        if (live) setSettled({ read, revision, attempt, result: { status: "ready", value } });
      } catch {
        if (live) setSettled({ read, revision, attempt, result: { status: "error" } });
      }
    });
    return () => { live = false; };
  }, [attempt, read, revision]);
  const state: ReadState<T> = settled?.read === read && settled.revision === revision && settled.attempt === attempt
    ? settled.result
    : { status: "loading" };
  return { state, retry: () => setAttempt((previous) => previous + 1) };
}

type OpenFile = (path: string) => void;
type Workspace = ProjectResource & { path: string };
type Runtime = Pick<LensRuntimeContract, "projects" | "workspace">;

interface ProjectFilesTreeProps {
  onOpenFile: OpenFile;
  activePath?: string | null;
}

/** A one-shot request for the tree: reveal opens every folder above `path`;
 * collapse closes the folder at `path`. A new nonce repeats the request. */
export type ProjectFilesTreeRequest = Readonly<{ path: string; nonce: number; openSelf?: boolean }>;

function revealOpens(reveal: ProjectFilesTreeRequest | null | undefined, folder: string): boolean {
  if (!reveal) return false;
  return isBelowFolder(reveal.path, folder) ||
    Boolean(reveal.openSelf && withoutTrailingSlash(reveal.path) === withoutTrailingSlash(folder));
}

export interface ProjectFilesTreeNavigation {
  reveal?: ProjectFilesTreeRequest | null;
  collapse?: ProjectFilesTreeRequest | null;
  /** Open files carry a dot in the tree (files-v5a). */
  openPaths?: readonly string[];
  /** Expanded project ids & folder paths restored across remounts and restarts. */
  expandedIds?: readonly string[];
  /** Called when a project or folder branch is expanded or collapsed. */
  onToggleExpanded?: (id: string, open: boolean) => void;
  /** A folder was opened (by the operator or a reveal) or closed. */
  onFolderChange?: (change: { path: string; open: boolean; linkedRoot: boolean }) => void;
}

const TreeNavigation = createContext<ProjectFilesTreeNavigation & { directOpenOnTap?: boolean }>({});

/** True when `path` sits strictly below the folder `folder`. */
export function isBelowFolder(path: string, folder: string): boolean {
  const base = withoutTrailingSlash(folder);
  return path.startsWith(base === "/" ? "/" : `${base}/`) && path !== base;
}

export function ProjectFilesTree({
  onOpenFile,
  activePath,
  navigation,
  followVisit,
  directOpenOnTap,
}: ProjectFilesTreeProps & {
  navigation?: ProjectFilesTreeNavigation;
  followVisit?: number;
  directOpenOnTap?: boolean;
}) {
  // Leave disclosure state alone between visits, including after a manual collapse.
  const follow = useMemo(() => activePath && followVisit !== undefined
    ? { path: activePath, nonce: followVisit } : null, [activePath, followVisit]);
  return (
    <TreeNavigation.Provider value={{ ...navigation, reveal: navigation?.reveal ?? follow, directOpenOnTap }}>
      <ProjectFilesTreeRoot onOpenFile={onOpenFile} activePath={activePath} />
    </TreeNavigation.Provider>
  );
}

function ProjectFilesTreeRoot({ onOpenFile, activePath }: ProjectFilesTreeProps) {
  const runtime = useLensRuntimeOptional();
  const { reveal, expandedIds, onToggleExpanded } = useContext(TreeNavigation);
  const [revision, setRevision] = useState(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(expandedIds ?? []));
  // Persistence belongs to the latest committed host. A new callback or
  // expansion snapshot must not reissue a reveal or undo a user's toggle.
  const latest = useRef({ expanded, onToggleExpanded, reveal });
  useLayoutEffect(() => {
    latest.current = { expanded, onToggleExpanded, reveal };
  }, [expanded, onToggleExpanded, reveal]);
  const canBrowse = typeof runtime?.projects?.list === "function"
    && typeof runtime?.projects?.get === "function"
    && typeof runtime?.workspace?.readTree === "function";
  const list = canBrowse ? runtime?.projects?.list : undefined;
  const read = useCallback(async () => {
    if (!list) throw new Error("Projects unavailable");
    const result = await list();
    return result.projects;
  }, [list]);
  const { state, retry } = useBranchRead(read, revision);

  useEffect(() => {
    const refresh = () => setRevision((previous) => previous + 1);
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
  }, []);

  const projects = state.status === "ready" ? state.value : null;
  const get = runtime?.projects?.get;
  useEffect(() => {
    if (!reveal || !projects || !get) return;
    let live = true;
    // Open each project that links a folder above the revealed path. A
    // project's own folders open themselves from the same reveal request.
    for (const project of projects) {
      // A mounted ProjectFolders already follows the reveal via context.
      if (latest.current.expanded.has(project.id)) continue;
      void Promise.resolve().then(() => get(project.id)).then((detail) => {
        if (!live || latest.current.reveal !== reveal ||
            detail.project.id !== project.id || latest.current.expanded.has(project.id)) return;
        if ((detail.resources ?? []).some((resource) =>
          isLinkedWorkspace(resource, project.id) && revealOpens(reveal, resource.path))) {
          setExpanded((previous) => previous.has(project.id) ? previous : new Set(previous).add(project.id));
          latest.current.onToggleExpanded?.(project.id, true);
        }
      }).catch(() => { /* A failed lookup must not block a different project's reveal. */ });
    }
    return () => { live = false; };
  }, [get, projects, reveal]);

  const toggleProject = (id: string) => {
    const willOpen = !expanded.has(id);
    setExpanded((previous) => {
      const next = new Set(previous);
      if (willOpen) next.add(id);
      else next.delete(id);
      return next;
    });
    onToggleExpanded?.(id, willOpen);
  };

  return (
    <section className="editor-project-files" aria-label="Project files">
      <h2 className="editor-project-files-title">Projects</h2>
      {!canBrowse ? <TreeNotice>Project folders are unavailable.</TreeNotice> : null}
      {canBrowse && state.status === "loading" ? <TreeNotice pending>Loading projects…</TreeNotice> : null}
      {canBrowse && state.status === "error" ? <TreeNotice retry={retry}>Could not load projects.</TreeNotice> : null}
      {canBrowse && state.status === "ready" && state.value.length === 0 ? (
        <TreeNotice>No projects yet. Create a project and link a folder in Projects.</TreeNotice>
      ) : null}
      {canBrowse && runtime && state.status === "ready" && state.value.length > 0 ? (
        <ul className="editor-project-files-list">
          {state.value.map((project) => {
            const open = expanded.has(project.id);
            return (
              <li key={project.id}>
                <BranchButton name={project.name} open={open} onClick={() => toggleProject(project.id)} />
                {open ? (
                  <ProjectFolders runtime={runtime} projectId={project.id} activePath={activePath} onOpenFile={onOpenFile} />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function isLinkedWorkspace(resource: ProjectResource, projectId: string): resource is Workspace {
  return resource.project_id === projectId && isWorkspaceResource(resource)
    && typeof resource.path === "string" && isAbsoluteLocalPath(resource.path);
}

function isAbsoluteLocalPath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//") && !/[\u0000-\u001f\u007f]/.test(path)
    && !path.split("/").some((part) => part === "." || part === "..");
}

function withoutTrailingSlash(path: string): string {
  return path === "/" ? path : path.replace(/\/+$/, "");
}

function ProjectFolders({ runtime, projectId, activePath, onOpenFile }: ProjectFilesTreeProps & {
  runtime: Runtime; projectId: string;
}) {
  const get = runtime.projects.get;
  const read = useCallback(async () => {
    const detail = await get(projectId);
    if (detail.project.id !== projectId) throw new Error("Project changed");
    return (detail.resources ?? []).filter((resource) => isLinkedWorkspace(resource, projectId));
  }, [get, projectId]);
  const { state, retry } = useBranchRead(read);
  if (state.status === "loading") return <TreeNotice pending>Loading linked folders…</TreeNotice>;
  if (state.status === "error") return <TreeNotice retry={retry}>Could not load linked folders.</TreeNotice>;
  if (!state.value.length) return <TreeNotice>No linked folders. Link a folder in Projects first.</TreeNotice>;
  const readTree = runtime.workspace.readTree;
  return (
    <ul className="editor-project-files-list editor-project-files-children">
      {state.value.map((folder) => (
        <DirectoryBranch
          key={folder.id}
          projectId={projectId}
          readTree={readTree}
          path={folder.path}
          name={folder.label || folder.path.split("/").filter(Boolean).at(-1) || "/"}
          linkedRoot
          repository={folder.kind === "repo"}
          initiallyOpen={state.value.length === 1}
          activePath={activePath}
          onOpenFile={onOpenFile}
        />
      ))}
    </ul>
  );
}

type ReadTree = Runtime["workspace"]["readTree"];

function DirectoryBranch({
  path, name, projectId, readTree, linkedRoot = false, repository, initiallyOpen, activePath, onOpenFile,
}: ProjectFilesTreeProps & {
  path: string; name: string; projectId: string; readTree: ReadTree;
  linkedRoot?: boolean; repository?: boolean; initiallyOpen?: boolean;
}) {
  const { reveal, collapse, expandedIds, onToggleExpanded, onFolderChange } = useContext(TreeNavigation);
  const [open, setOpenState] = useState(
    Boolean(initiallyOpen) ||
      revealOpens(reveal, path) ||
      Boolean(expandedIds?.includes(path)),
  );
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onToggleExpanded?.(path, next);
    onFolderChange?.({ path, open: next, linkedRoot });
  };
  useEffect(() => {
    if (revealOpens(reveal, path)) {
      setOpenState(true);
      onToggleExpanded?.(path, true);
    }
    // Only a new request moves the branch; the operator's toggles stay put.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal]);
  useEffect(() => {
    if (collapse && withoutTrailingSlash(collapse.path) === withoutTrailingSlash(path)) {
      setOpenState(false);
      onToggleExpanded?.(path, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapse]);
  return (
    <li>
      <BranchButton name={name} open={open} repository={repository} onClick={() => setOpen(!open)} />
      {open ? (
        <DirectoryChildren
          key={path}
          projectId={projectId}
          path={path}
          readTree={readTree}
          linkedRoot={linkedRoot}
          activePath={activePath}
          onOpenFile={onOpenFile}
        />
      ) : null}
    </li>
  );
}

/**
 * Workspace tree results carry canonical paths. The linked root may itself
 * be a directory alias; it is the one explicit project resource we asked
 * the host to resolve. Every later request must stay on the exact listed
 * canonical directory and may only offer its own direct canonical children.
 */
function directoryEntries(root: FileTreeNode): { children: FileTreeNode[]; hasMoreEntries: boolean } {
  const directory = withoutTrailingSlash(root.path);
  const prefix = directory === "/" ? "/" : `${directory}/`;
  const children: FileTreeNode[] = [];
  const seenPaths = new Set<string>();
  let hasMoreEntries = Boolean(root.truncated);
  for (const node of root.children ?? []) {
    if (node.synthetic || node.overflow || node.node_type === "overflow") {
      hasMoreEntries = true;
      continue;
    }
    if (!node.name || node.name.includes("/") || !isAbsoluteLocalPath(node.path)
        || node.path !== `${prefix}${node.name}` || seenPaths.has(node.path)) continue;
    seenPaths.add(node.path);
    children.push(node);
  }
  return { children, hasMoreEntries };
}

function DirectoryChildren({ path, projectId, readTree, linkedRoot, activePath, onOpenFile }: ProjectFilesTreeProps & {
  path: string; projectId: string; readTree: ReadTree; linkedRoot: boolean;
}) {
  const phone = usePhoneLayout();
  const read = useCallback(async (): Promise<{ refusal: string } | { entries: ReturnType<typeof directoryEntries> }> => {
    const { path: resolved, root } = await readTree(path, { maxDepth: 1, maxItems: 110 });
    if (!root?.is_dir || !isAbsoluteLocalPath(root.path) || !isAbsoluteLocalPath(resolved)
        || withoutTrailingSlash(resolved) !== withoutTrailingSlash(root.path)) {
      return { refusal: "This linked path is no longer a folder." };
    }
    if (!linkedRoot && withoutTrailingSlash(resolved) !== withoutTrailingSlash(path)) {
      return { refusal: "This folder now points somewhere else." };
    }
    if (root.error) return { refusal: "You do not have access to list this folder." };
    return { entries: directoryEntries(root) };
  }, [linkedRoot, path, readTree]);
  const { state, retry } = useBranchRead(read);
  const { openPaths } = useContext(TreeNavigation);
  if (state.status === "loading") return <TreeNotice pending>Loading files…</TreeNotice>;
  if (state.status === "error") return <TreeNotice retry={retry}>Could not read this folder.</TreeNotice>;
  if ("refusal" in state.value) return <TreeNotice retry={retry}>{state.value.refusal}</TreeNotice>;
  const { children, hasMoreEntries } = state.value.entries;
  return (
    <>
      {children.length ? (
        <ul className="editor-project-files-list editor-project-files-children">
          {children.map((entry) => entry.is_dir ? (
            <DirectoryBranch
              key={entry.path}
              projectId={projectId}
              path={entry.path}
              name={entry.name}
              readTree={readTree}
              activePath={activePath}
              onOpenFile={onOpenFile}
            />
          ) : (
            <ProjectFile key={entry.path} entry={entry} projectId={projectId}
              phone={phone} activePath={activePath} onOpenFile={onOpenFile} open={openPaths?.includes(entry.path)} />
          ))}
        </ul>
      ) : !hasMoreEntries ? <TreeNotice>No files to show in this folder.</TreeNotice> : null}
      {hasMoreEntries ? <TreeNotice>Only some items are shown. Use Open file to find another file.</TreeNotice> : null}
    </>
  );
}

function ProjectFile({ entry, phone, projectId, activePath, onOpenFile, open }: ProjectFilesTreeProps & {
  entry: FileTreeNode; phone: boolean; projectId: string; open?: boolean;
}) {
  const { reveal, directOpenOnTap } = useContext(TreeNavigation);
  const rowRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (reveal?.path === entry.path && activePath === entry.path) {
      rowRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [activePath, entry.path, reveal]);
  const openFile = () => onOpenFile(entry.path);
  const button = (
    <button ref={rowRef} type="button" className="editor-project-files-row editor-project-files-file"
      aria-current={entry.path === activePath ? "true" : undefined} title={entry.name} onClick={openFile}>
      <FileText aria-hidden="true" />
      <span>{entry.name}</span>
      {open && <i className="editor-project-files-open-dot" aria-label="Open" title="Open in a tab" />}
    </button>
  );
  if (!phone) return <li>{button}</li>;
  const menu = (
    <ContextMenu>
      <ContextMenuTrigger asChild>{button}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={openFile}>Open</ContextMenuItem>
        <ContextMenuItem onSelect={() => void navigator.clipboard?.writeText(entry.path).catch(() => undefined)}>
          Copy path
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
  return <li>{directOpenOnTap ? menu : (
    <FileRowPeek path={entry.path} projectId={projectId} onOpen={openFile}>{menu}</FileRowPeek>
  )}</li>;
}

function BranchButton({ name, open, repository, onClick }: {
  name: string; open: boolean; repository?: boolean; onClick(): void;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  const Icon = repository ? FolderGit2 : Folder;
  return (
    <button type="button" className="editor-project-files-row" aria-expanded={open} title={name} onClick={onClick}>
      <Chevron aria-hidden="true" />
      <Icon aria-hidden="true" />
      <span>{name}</span>
    </button>
  );
}

function TreeNotice({ children, pending, retry }: {
  children: string; pending?: boolean; retry?(): void;
}) {
  return (
    <div className="editor-project-files-notice">
      <span role={pending ? "status" : undefined}>{children}</span>
      {retry ? <Button type="button" variant="ghost" size="xs" onClick={retry}>Retry</Button> : null}
    </div>
  );
}
