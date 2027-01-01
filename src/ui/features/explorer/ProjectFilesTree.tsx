import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Folder, FolderGit2 } from "lucide-react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { FileTreeNode } from "@/lib/types";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import { Button } from "@/ui/design/primitives";
import { ContextMenu, ContextMenuContent, ContextMenuItem, OpenMenuItems, ContextMenuTrigger } from "@/ui/design/primitives/overlays";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { fileOpenActions } from "./fileOpenActions";
import { FileRowPeek } from "./FileRowPeek";
import { readProjectDetailCached, readProjectsListCached } from "@/stores/projects/projectReadCache";
import { FileKindIcon } from "./list/FileKindIcon";
import { FileRow, FolderRow } from "./list/FileRow";
import { FileNameField } from "./list/FileNameField";
import { baseName, useFileRow } from "./list/fileListContext";
import { isLinkedWorkspace } from "./list/linkedFolders";
import { insideOf, isAbsoluteLocalPath, isInside, trimFolder } from "@/files/paths";
import { useFolderRevision } from "./list/folderChanges";
import "./ProjectFilesTree.css";

type ReadState<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "error" };

const MAX_BRANCH_CACHE_ENTRIES = 256;
const branchCacheByOwner = new WeakMap<object, Map<string, unknown>>();

function readBranchCache<T>(owner: object | undefined, key: string | undefined): { hit: true; value: T } | { hit: false } {
  if (!owner || !key) return { hit: false };
  const map = branchCacheByOwner.get(owner);
  if (!map || !map.has(key)) return { hit: false };
  return { hit: true, value: map.get(key) as T };
}

function writeBranchCache<T>(owner: object | undefined, key: string | undefined, value: T): void {
  if (!owner || !key) return;
  let map = branchCacheByOwner.get(owner);
  if (!map) {
    map = new Map();
    branchCacheByOwner.set(owner, map);
  }
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_BRANCH_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** A collapsed branch unmounts its reader. When an owner-scoped SWR cache hit
 * exists, paint the cached branch immediately on frame 1 while refreshing in
 * the background; a stale response from a different reader/key can never leak. */
function useBranchRead<T>(
  read: () => Promise<T>,
  revision = 0,
  cacheOwner?: object,
  cacheKey?: string,
) {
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
        writeBranchCache(cacheOwner, cacheKey, value);
        if (live) setSettled({ read, revision, attempt, result: { status: "ready", value } });
      } catch {
        if (live) setSettled({ read, revision, attempt, result: { status: "error" } });
      }
    });
    return () => { live = false; };
  }, [attempt, cacheKey, cacheOwner, read, revision]);
  const exact = settled?.read === read && settled.revision === revision && settled.attempt === attempt;
  let state: ReadState<T>;
  if (exact) {
    state = settled.result;
  } else if (settled?.read === read && settled.attempt === attempt && settled.result.status === "ready") {
    // Background refresh on `revision` bump: keep the last ready list visible.
    state = settled.result;
  } else {
    const cached = readBranchCache<T>(cacheOwner, cacheKey);
    state = cached.hit ? { status: "ready", value: cached.value } : { status: "loading" };
  }
  return { state, retry: () => setAttempt((previous) => previous + 1) };
}

type OpenFile = (path: string) => void;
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
    Boolean(reveal.openSelf && trimFolder(reveal.path) === trimFolder(folder));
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

/** How deep a row stands in the Files list. */
const Depth = createContext(0);

const TreeNavigation = createContext<ProjectFilesTreeNavigation & { directOpenOnTap?: boolean }>({});

/** True when `path` sits strictly below the folder `folder`. */
export function isBelowFolder(path: string, folder: string): boolean {
  return isInside(path, folder);
}

export function ProjectFilesTree({
  onOpenFile,
  activePath,
  navigation,
  followVisit,
  directOpenOnTap,
  workingFolder,
}: ProjectFilesTreeProps & {
  navigation?: ProjectFilesTreeNavigation;
  followVisit?: number;
  directOpenOnTap?: boolean;
  /** After the projects: the folder this pane's agent works in, or the home folder without one. */
  workingFolder?: { path: string | null; home: boolean; error: string | null } | null;
}) {
  // Leave disclosure state alone between visits, including after a manual collapse.
  const follow = useMemo(() => activePath && followVisit !== undefined
    ? { path: activePath, nonce: followVisit } : null, [activePath, followVisit]);
  return (
    <TreeNavigation.Provider value={{ ...navigation, reveal: navigation?.reveal ?? follow, directOpenOnTap }}>
      <ProjectFilesTreeRoot onOpenFile={onOpenFile} activePath={activePath} />
      {workingFolder ? (
        <WorkingFolder {...workingFolder} onOpenFile={onOpenFile} activePath={activePath} />
      ) : null}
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
  const projectsSource = canBrowse ? runtime?.projects : undefined;
  const list = projectsSource?.list;
  const read = useCallback(async () => {
    if (!projectsSource || !list) throw new Error("Projects unavailable");
    const result = await readProjectsListCached(projectsSource);
    return result.projects;
  }, [list, projectsSource]);
  const { state, retry } = useBranchRead(read, revision, projectsSource, "projects:list");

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
                <BranchButton name={project.name} path={null} open={open} onClick={() => toggleProject(project.id)} />
                {open ? (
                  <Deeper><ProjectFolders
                    runtime={runtime}
                    projectId={project.id}
                    revision={revision}
                    activePath={activePath}
                    onOpenFile={onOpenFile}
                  /></Deeper>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function WorkingFolder({ path, home, error, activePath, onOpenFile }: ProjectFilesTreeProps & {
  path: string | null; home: boolean; error: string | null;
}) {
  const readTree = useLensRuntimeOptional()?.workspace?.readTree;
  if (!error && (!path || !readTree)) return null;
  const title = home ? "Home folder" : "Working folder";
  return (
    <section className="editor-project-files" aria-label={title}>
      <h2 className="editor-project-files-title">{title}</h2>
      {error ? <TreeNotice>{error}</TreeNotice> : null}
      {path && readTree ? (
        <ul className="editor-project-files-list">
          <DirectoryBranch
            key={path}
            projectId={null}
            readTree={readTree}
            path={path}
            name={baseName(path)}
            linkedRoot
            initiallyOpen={!home}
            activePath={activePath}
            onOpenFile={onOpenFile}
          />
        </ul>
      ) : null}
    </section>
  );
}

function ProjectFolders({ runtime, projectId, revision, activePath, onOpenFile }: ProjectFilesTreeProps & {
  runtime: Runtime; projectId: string; revision: number;
}) {
  const projectsSource = runtime.projects;
  const get = projectsSource.get;
  const read = useCallback(async () => {
    const detail = await readProjectDetailCached(projectsSource, projectId);
    if (detail.project.id !== projectId) throw new Error("Project changed");
    return (detail.resources ?? []).filter((resource) => isLinkedWorkspace(resource, projectId));
  }, [get, projectId, projectsSource]);
  const { state, retry } = useBranchRead(read, revision, projectsSource, `folders:${projectId}`);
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
          name={folder.label || baseName(folder.path)}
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
  path: string; name: string; projectId: string | null; readTree: ReadTree;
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
    if (collapse && trimFolder(collapse.path) === trimFolder(path)) {
      setOpenState(false);
      onToggleExpanded?.(path, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapse]);
  return (
    <li>
      <BranchButton name={name} path={path} open={open} repository={repository} onClick={() => setOpen(!open)} />
      {open ? (
        <Deeper><DirectoryChildren
          key={path}
          projectId={projectId}
          path={path}
          readTree={readTree}
          linkedRoot={linkedRoot}
          activePath={activePath}
          onOpenFile={onOpenFile}
        /></Deeper>
      ) : null}
    </li>
  );
}

function Deeper({ children }: { children: ReactNode }) {
  return <Depth.Provider value={useContext(Depth) + 1}>{children}</Depth.Provider>;
}

/**
 * Workspace tree results carry canonical paths. The linked root may itself
 * be a directory alias; it is the one explicit project resource we asked
 * the host to resolve. Every later request must stay on the exact listed
 * canonical directory and may only offer its own direct canonical children.
 */
function directoryEntries(root: FileTreeNode): { children: FileTreeNode[]; hasMoreEntries: boolean } {
  const prefix = insideOf(root.path);
  const separator = prefix.endsWith("\\") ? /[\\/]/ : /\//;
  const children: FileTreeNode[] = [];
  const seenPaths = new Set<string>();
  let hasMoreEntries = Boolean(root.truncated);
  for (const node of root.children ?? []) {
    if (node.synthetic || node.overflow || node.node_type === "overflow") {
      hasMoreEntries = true;
      continue;
    }
    if (!node.name || separator.test(node.name) || !isAbsoluteLocalPath(node.path)
        || node.path !== `${prefix}${node.name}` || seenPaths.has(node.path)) continue;
    seenPaths.add(node.path);
    children.push(node);
  }
  return { children, hasMoreEntries };
}

function DirectoryChildren({ path, projectId, readTree, linkedRoot, activePath, onOpenFile }: ProjectFilesTreeProps & {
  path: string; projectId: string | null; readTree: ReadTree; linkedRoot: boolean;
}) {
  const phone = usePhoneLayout();
  const read = useCallback(async (): Promise<{ refusal: string } | { entries: ReturnType<typeof directoryEntries> }> => {
    const { path: resolved, root } = await readTree(path, { maxDepth: 1, maxItems: 110 });
    if (!root?.is_dir || !isAbsoluteLocalPath(root.path) || !isAbsoluteLocalPath(resolved)
        || trimFolder(resolved) !== trimFolder(root.path)) {
      return { refusal: "This linked path is no longer a folder." };
    }
    if (!linkedRoot && trimFolder(resolved) !== trimFolder(path)) {
      return { refusal: "This folder now points somewhere else." };
    }
    if (root.error) return { refusal: "You do not have access to list this folder." };
    return { entries: directoryEntries(root) };
  }, [linkedRoot, path, readTree]);
  const { state, retry } = useBranchRead(read, useFolderRevision(path), readTree, `dir:${linkedRoot ? "root:" : ""}${path}`);
  const { openPaths } = useContext(TreeNavigation);
  const depth = useContext(Depth);
  const row = useFileRow();
  const naming = row?.naming;
  const namingHere = naming?.kind === "new" && naming.place === "folder" && naming.folder === path;
  if (state.status === "loading") return <TreeNotice pending>Loading files…</TreeNotice>;
  if (state.status === "error") return <TreeNotice retry={retry}>Could not read this folder.</TreeNotice>;
  if ("refusal" in state.value) return <TreeNotice retry={retry}>{state.value.refusal}</TreeNotice>;
  const { children, hasMoreEntries } = state.value.entries;
  return (
    <>
      {row && namingHere ? <FileNameField name="new file.md" fresh depth={depth} actions={row} /> : null}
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
  entry: FileTreeNode; phone: boolean; projectId: string | null; open?: boolean;
}) {
  const { reveal, directOpenOnTap } = useContext(TreeNavigation);
  const rowRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (reveal?.path === entry.path && activePath === entry.path) {
      rowRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [activePath, entry.path, reveal]);
  const depth = useContext(Depth);
  const inList = useFileRow() !== null;
  const openFile = () => onOpenFile(entry.path);
  if (inList) {
    return (
      <li>
        <FileRow path={entry.path} place="folder" depth={depth} current={entry.path === activePath}
          status={entry.vcs_status} rowRef={rowRef} onOpen={openFile} />
      </li>
    );
  }
  const actions = fileOpenActions(entry.path, openFile, phone);
  const button = (
    <button ref={rowRef} type="button" className="editor-project-files-row editor-project-files-file"
      aria-current={entry.path === activePath ? "true" : undefined} title={entry.name} {...actions.button}>
      <FileKindIcon path={entry.path} />
      <span>{entry.name}</span>
      {open && <i className="editor-project-files-open-dot" aria-label="Open" title="Open in a tab" />}
    </button>
  );
  const menu = (
    <ContextMenu>
      <ContextMenuTrigger asChild>{button}</ContextMenuTrigger>
      <ContextMenuContent>
        <OpenMenuItems {...actions.menu} />
        <ContextMenuItem onSelect={() => void navigator.clipboard?.writeText(entry.path).catch(() => undefined)}>
          Copy path
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
  return <li>{!phone || directOpenOnTap ? menu : (
    <FileRowPeek path={entry.path} projectId={projectId} onOpen={openFile}>{menu}</FileRowPeek>
  )}</li>;
}

function BranchButton({ name, path, open, repository, onClick }: {
  name: string; path: string | null; open: boolean; repository?: boolean; onClick(): void;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  const Icon = repository ? FolderGit2 : Folder;
  const depth = useContext(Depth);
  if (useFileRow()) {
    return (
      <FolderRow name={name} path={path} depth={depth} open={open} onToggle={onClick} />
    );
  }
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
  const depth = useContext(Depth);
  return (
    <div className="editor-project-files-notice" style={{ "--depth": depth } as CSSProperties}>
      <span role={pending ? "status" : undefined}>{children}</span>
      {retry ? <Button type="button" variant="ghost" size="xs" onClick={retry}>Retry</Button> : null}
    </div>
  );
}
