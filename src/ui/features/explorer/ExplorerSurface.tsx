import { useOnScreen } from "@/ui/design/utils/useOnScreen";
import { useWholeScreenActive, WindowList, WindowSide } from "@/ui/workbench/wholeScreen";
import {
  useWholeScreenLeftHosted,
  useWholeScreenRightControls,
  useWholeScreenRightHosted,
} from "@/ui/workbench/wholeScreen";
import { routeFileOpen } from "@/ui/workbench/routing/routeFileOpen";
import { useFilesScroll } from "./useFilesScroll";
import {
  lazy, Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { FolderOpen, Upload } from "lucide-react";
import {
  useExplorerSurfaceState,
  useFileVersionRecovery,
} from "@/stores/workbench/explorer";
import { toast } from "@/stores/toasts";
import { usePreviewPlacement } from "@/stores/workbench/explorer/previewPlacement";
import { useContextScopeSnapshot, useLayoutPortOptional } from "@/stores/workbench/layout";
import { scaffoldAssociationsFromSurfaceAssociations } from "@/ui/workbench/contracts/scaffoldAssociations";
import { ResizeHandle } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePage } from "@/lib/phoneHistory";
import { useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { PhoneFilesHead } from "./PhoneFilesHead";
import { usePhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { setPanelDragActive } from "@/ui/workbench/routing";
import {
  useLensRuntime,
  type LensArtifactsRuntime,
  type LocalhostTrackerEntry,
} from "@/runtime";
import { FileTreePane } from "./FileTreePane";
import { isWorkspaceResource } from "@/ui/extensions/projects-dashboard/projectWorkspaces";
import { ProjectFilesTree, type ProjectFilesTreeRequest } from "./ProjectFilesTree";
import { FileViewer, type FileViewerLeaveGuard, type FilesRailControls } from "./FileViewer";
import { FileVersionRail } from "./FileVersionRail";
import { FilesList, UploadButton } from "./list/FilesList";
import { humanErrorMessage } from "@/lib/humanErrors";
import { announceFolderChange } from "./list/folderChanges";
import { folderOf, type FileRowActions, type Naming, type OpenFiles } from "./list/fileListContext";
import { fileNameOf, folderOf as parentFolder, isAbsolutePath, isHomePath, isInside, placeKey, trimFolder } from "@/files/paths";
import { forgetFile, rememberFile } from "./list/recentFiles";
import { foldersOfProjects } from "./list/useFileSearch";
import { useListPane, type PaneListHandle } from "@/ui/workbench/listPane/useListPane";
import {
  useActiveProjectId,
  useFileReaderComments,
  type RequestedFileThreadFocus,
} from "./useFileReaderComments";
import { contentTypeFor } from "./browserTabs";
import {
  FILES_SCAFFOLD_KEY,
  FILES_SURFACE_TITLE,
  readWorkspaceFilesMode,
  workspaceFilesTitle,
  type WorkspaceFilesMode,
} from "@/ui/features/files/filesSurface";
import { readFilesSurfaceState, sameSteps, visitedAs, visitedBeside } from "@/ui/features/files/filesSurfaceState";
import type { PaneWalk } from "@/ui/workbench/listPane/PaneWalk";
import "./ExplorerSurface.css";
import type { FileTreeNode } from "@/lib/types";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";

const FileReviewHost = lazy(() => import("./review/FileReviewHost").then(module => ({ default: module.FileReviewHost })));

const TREE_MIN_WIDTH_PX = 180;
const TREE_DEFAULT_WIDTH_PX = 272;
const FILE_VIEWER_MIN_WIDTH_PX = 240;
const COMMENTS_DEFAULT_WIDTH = "clamp(15rem, 40%, 24rem)";

const FILES_TAB = { id: "files", label: "Files", Icon: FolderOpen, order: 0 };
const PHONE_EDGE = { phoneEdge: true } as const;

export function ExplorerSurface({
  contract,
  pane,
  updatePaneParams,
}: Partial<PaneContributionRenderProps>) {
  const runtime = useLensRuntime();
  const phone = usePhoneLayout();
  const mode = readWorkspaceFilesMode(pane);
  const canChangeFace = Boolean(pane && updatePaneParams);
  const [editorBusy, setEditorBusy] = useState(false);
  const desktop = canChangeFace && !phone;
  const listRef = useRef<PaneListHandle>(null);
  let browsing = phone && mode === "browse" && !editorBusy;
  const nextFaceFocus = useRef<WorkspaceFilesMode | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const filesSurfaceSnapshot = contract?.instanceState
    ? readFilesSurfaceState(contract.instanceState)
    : null;
  // The folder All files is in: the strip's path and what Up leaves.
  const [localTreeFolder, setLocalTreeFolder] = useState<string | null>(
    () => filesSurfaceSnapshot?.selectedFolder ?? null,
  );
  const treeFolder = filesSurfaceSnapshot
    ? filesSurfaceSnapshot.selectedFolder
    : localTreeFolder;
  const setTreeFolder = (
    next: string | null | ((prev: string | null) => string | null),
  ) => {
    if (contract?.instanceState) {
      const current = readFilesSurfaceState(contract.instanceState).selectedFolder;
      const resolved = typeof next === "function" ? next(current) : next;
      if (resolved !== current) {
        contract.instanceState.patch({ selectedFolder: resolved });
      }
      return;
    }
    setLocalTreeFolder(next);
  };
  const persistedExpandedFolders = filesSurfaceSnapshot?.expandedFolders ?? [];
  const persistedCollapsedFolders = filesSurfaceSnapshot?.collapsedFolders ?? [];
  const handleToggleExpandedFolder = (id: string, open: boolean) => {
    if (!contract?.instanceState) return;
    const current = readFilesSurfaceState(contract.instanceState).expandedFolders;
    const has = current.includes(id);
    if (open === has) return;
    const next = open ? [...current, id] : current.filter((item) => item !== id);
    contract.instanceState.patch({ expandedFolders: next });
  };
  const handleCollapsedFoldersChange = (nextCollapsed: string[]) => {
    if (!contract?.instanceState) return;
    contract.instanceState.patch({ collapsedFolders: nextCollapsed });
  };
  const [treeReveal, setTreeReveal] = useState<ProjectFilesTreeRequest | null>(null);
  const [treeCollapse, setTreeCollapse] = useState<ProjectFilesTreeRequest | null>(null);
  const linkedRoots = useRef(new Set<string>());

  const changeFace = (nextMode: WorkspaceFilesMode, moveFocus = false) => {
    if (nextMode === mode || !pane || !updatePaneParams) return;
    if (moveFocus) nextFaceFocus.current = nextMode;
    updatePaneParams(pane.id, { filesMode: nextMode }, { title: workspaceFilesTitle(nextMode) });
  };

  const paneAssociations = useMemo(
    () => scaffoldAssociationsFromSurfaceAssociations(pane?.associations),
    [pane?.associations],
  );
  const surfaceId = pane?.surfaceId ?? pane?.id ?? contract?.identity?.surfaceId ?? null;
  const layout = useLayoutPortOptional();
  const contextScopeSnapshot = useContextScopeSnapshot();
  const previewPlacement = usePreviewPlacement(surfaceId);
  const leaveGuardRef = useRef<FileViewerLeaveGuard | null>(null);
  const leaveList = useRef<() => void>(() => {});
  const [requestedThreadFocus, setRequestedThreadFocus] =
    useState<RequestedFileThreadFocus | null>(null);
  const [requestedLineFocus, setRequestedLineFocus] =
    useState<{ path: string; line: number; nonce: number } | null>(null);
  const explorer = useExplorerSurfaceState({
    associations:
      contract?.capabilities.scaffold.available === true
        ? contract.capabilities.scaffold.associations
        : paneAssociations.length > 0
          ? paneAssociations
          : null,
    contextScopeBinding: pane?.contextScopeBinding,
    contextScopeSnapshot,
    instanceState: contract?.instanceState,
    onExternalFileOpen: (path, run, options) => {
      leaveList.current();
      changeFace("edit");
      const finish = () => {
        if (options?.commentThreadRef) {
          setRequestedThreadFocus({
            path,
            threadAlias: options.commentThreadRef,
            nonce: options.nonce ?? Date.now(),
          });
        }
        if (options?.line) {
          setRequestedLineFocus({
            path,
            line: options.line,
            nonce: options.nonce ?? Date.now(),
          });
        }
        run();
      };
      if (leaveGuardRef.current && !options?.alreadyOpen) {
        const name = fileNameOf(path);
        leaveGuardRef.current({ targetLabel: name, targetPath: path, run: finish });
        return;
      }
      finish();
    },
    preferredScaffoldKey: FILES_SCAFFOLD_KEY,
    surfaceId,
  });
  const { removeFileFromContext, openPaths, readingPaths } = explorer;
  if (phone && canChangeFace && !editorBusy && openPaths.length === 0 && !explorer.newFileTabActive &&
      !explorer.fileLoading && !explorer.activePath) {
    browsing = true;
  }
  useLayoutEffect(() => {
    setTreeReveal(null);
    setTreeCollapse(null);
  }, [explorer.activePath, explorer.fileVisit]);
  const [browserVisited, setBrowserVisited] = useState(browsing);
  // Transfer focus only for explicit face changes within this pane.
  useLayoutEffect(() => {
    if (browsing) setBrowserVisited(true);
    if (nextFaceFocus.current !== (browsing ? "browse" : "edit")) return;
    nextFaceFocus.current = null;
    const target = browsing
      ? bodyRef.current?.querySelector<HTMLElement>(".files-rail-all-files")
      : bodyRef.current;
    target?.focus();
  }, [browsing]);
  const syncedPaths = explorer.syncedPaths;
  const versions = useFileVersionRecovery({
    sessionId: explorer.sessionId,
    activePath: explorer.activePath,
    refreshCurrentFile: explorer.refreshFile,
    closeDeletedFile: explorer.closeOpenFile,
  });
  useFilesScroll(bodyRef, contract?.instanceState, !versions.preview && !explorer.fileLoading ? explorer.activeFile?.path ?? null : null, browsing);
  const [treeWidthPx, setTreeWidthPx] = useState(TREE_DEFAULT_WIDTH_PX);
  // The comment panel sits in its own right-side seat alongside the left tree (B-179 / B-202).
  const [commentsWidthPx, setCommentsWidthPx] = useState<number | null>(null);
  const { ref: seen, onScreen } = useOnScreen();
  const [localhostEntries, setLocalhostEntries] = useState<LocalhostTrackerEntry[]>([]);
  const filesLeftHosted = useWholeScreenLeftHosted("files");
  const commentsRightHosted = useWholeScreenRightHosted("comments");
  const wholeScreenRight = useWholeScreenRightControls();
  const legacyTreeOpen = !canChangeFace && !filesLeftHosted && explorer.treeOpen;
  // With nothing open and little room, the list is the page itself.
  const listPane = useListPane({
    name: "files",
    tab: FILES_TAB,
    root: bodyRef,
    list: listRef,
    enabled: desktop,
    active: pane?.active !== false,
    nothingOpen: !explorer.activePath,
  });
  const comments = useFileReaderComments({
    file: explorer.activeFile,
    historical: Boolean(versions.preview),
    refreshFile: explorer.refreshFile,
    onScreen,
    requestedThreadFocus,
    alwaysOpenOverview:
      commentsRightHosted &&
      wholeScreenRight.open &&
      wholeScreenRight.activeTabId === "comments",
    onCloseHost: commentsRightHosted ? wholeScreenRight.close : undefined,
    column: desktop && canChangeFace ? {
      keepOpen: listPane.wide && !commentsRightHosted,
      openPaths,
      onOpenFile: (path) => openFromBrowser(path, path, () => explorer.selectOpenFileTab(path)),
    } : null,
  });
  const listShown = listPane.shown;
  leaveList.current = listPane.leave;
  const leftPaneOpen = legacyTreeOpen || Boolean(versions.panelPath);
  const showTree = () => listPane.show();
  const commentsPaneOpen = Boolean(comments.panel);
  const sidePaneOpen = leftPaneOpen || commentsPaneOpen;
  const openFromBrowser = (path: string, label: string, run: () => void) => {
    listPane.leave();
    changeFace("edit", true);
    setTreeFolder(parentFolder(path));
    if (leaveGuardRef.current) {
      leaveGuardRef.current({ targetLabel: label, targetPath: path, run });
      return;
    }
    run();
  };
  const isShowingFile = (path: string) =>
    explorer.activePath === path && explorer.activeFile?.path === path &&
    !explorer.newFileTabActive && !explorer.fileError;
  // Only address tabs this pane still owns. Returning to a different tab
  // uses the normal leave guard; never reopen a closed file from disk.
  const drawer = usePhoneFilesDrawer();
  const visiblePhone = phone && drawer !== surfaceId && pane?.active && canChangeFace &&
    (!layout || layout.state.activeSurfaceId === surfaceId);
  const activeTab = browsing ? "" : explorer.activePath;
  usePhonePage(`files:${surfaceId}`, visiblePhone ? activeTab : null, (path) => {
    if (editorBusy) return;
    if (!path) changeFace("browse", true);
    else if (isShowingFile(path)) changeFace("edit", true);
    else if (openPaths.includes(path)) {
      openFromBrowser(path, path, () => explorer.selectOpenFileTab(path));
    }
  });
  const openTreeFile = (node: FileTreeNode) => {
    if ((browsing || listShown) && isShowingFile(node.path)) {
      changeFace("edit", true);
      return;
    }
    openFromBrowser(node.path, node.name || node.path, () => {
      void openFileWithProjectRoot({
        path: node.path,
        openFile: () => explorer.openFile(node),
        projectRoot: projectRootForPath(node.path),
        registerArtifactRoot: runtime.artifacts.registerArtifactRoot,
      });
    });
  };
  const openDefaultPath = runtime.info.kind === "remote" ? undefined : (path: string) =>
    runtime.workspace.openDefaultApplication(path).then(() => undefined);
  const openPath = (path: string) => {
    void openFileWithProjectRoot({
      path,
      openFile: () => explorer.selectOpenFile(path),
      projectRoot: projectRootForPath(path),
      registerArtifactRoot: runtime.artifacts.registerArtifactRoot,
    });
  };
  const walkAsked = useRef(0);
  const walkTo = async (side: "back" | "forward") => {
    if (!contract) return;
    const mine = ++walkAsked.current;
    const { instanceState } = contract;
    const from = readFilesSurfaceState(instanceState);
    const gone = new Set<string>();
    const stands = async (path: string) => openPaths.includes(path) ||
      (!gone.has(path) && await runtime.workspace.readTree(path, { maxDepth: 0, maxItems: 1 }).then(({ root }) => Boolean(root), () => false));
    let to: string | null = null;
    for (const step of visitedBeside(from, side)) {
      const path = from.visited[step]!;
      if (await stands(path)) {
        to = path;
        break;
      }
      gone.add(path);
    }
    const now = readFilesSurfaceState(instanceState);
    if (mine !== walkAsked.current || !sameSteps(now, from)) return;
    if (gone.size) instanceState.patch(visitedAs(from, (path) => (gone.has(path) ? null : path)));
    if (!to) return;
    const path = to;
    openFromBrowser(path, fileNameOf(path), () => {
      const steps = readFilesSurfaceState(instanceState);
      const at = visitedBeside(steps, side).find((step) => steps.visited[step] === path);
      if (at !== undefined) instanceState.patch({ visitedAt: at });
      openPath(path);
    });
  };
  const walk: PaneWalk = {
    back: filesSurfaceSnapshot && visitedBeside(filesSurfaceSnapshot, "back").length ? () => void walkTo("back") : null,
    forward: filesSurfaceSnapshot && visitedBeside(filesSurfaceSnapshot, "forward").length ? () => void walkTo("forward") : null,
  };
  const routeTreeSelection = (path: string, open: () => boolean | void) => {
    listPane.leave();
    return routeFileOpen(path, open);
  };
  const openProjectFile = (path: string) => routeTreeSelection(path, () => {
    if (isShowingFile(path)) {
      changeFace("edit", true);
      return true;
    }
    openFromBrowser(path, path.split(/[\\/]/).pop() || path, () => openPath(path));
    return true;
  });
  const openFileVersions = async (path: string) => {
    if (versions.panelPath === path) {
      versions.closeVersions();
      return;
    }
    if (explorer.activePath !== path) await explorer.selectOpenFile(path);
    if (await versions.openVersions(path) && !canChangeFace) explorer.setTreeOpen(false);
  };
  const projectRootForPath = (path: string) =>
    artifactRootForPath(path, {
      contractRoot:
        contract?.capabilities.workspace?.available === true
          ? contract.capabilities.workspace.rootPath
          : null,
      treeRoot: explorer.tree?.path,
    });
  const activeProjectId = useActiveProjectId();
  const projectFolder = async () => {
    if (!activeProjectId) return null;
    const project = await runtime.projects.get(activeProjectId);
    const folders = project.project.id === activeProjectId
      ? project.resources.filter((resource) =>
        resource.project_id === activeProjectId && isWorkspaceResource(resource) && Boolean(resource.path))
      : [];
    return folders.length === 1 ? folders[0]?.path ?? null : null;
  };
  const createFileScope = useRef({ activeProjectId, runtime });
  createFileScope.current = { activeProjectId, runtime };
  const createLocalFile = runtime.windows?.createLocalFile;
  const createFile = createLocalFile ? async () => {
    const selected = explorer.activeFile?.path;
    const lastSeparator = selected?.startsWith("/")
      ? selected.lastIndexOf("/")
      : selected ? Math.max(selected.lastIndexOf("/"), selected.lastIndexOf("\\")) : -1;
    let directory = selected && lastSeparator >= 0 ? selected.slice(0, lastSeparator + 1) : undefined;
    if (!directory && activeProjectId) {
      try {
        const folder = await projectFolder();
        if (createFileScope.current.runtime !== runtime ||
            createFileScope.current.activeProjectId !== activeProjectId) {
          return { status: "cancelled" } as const;
        }
        directory = folder ?? undefined;
      } catch {
        if (createFileScope.current.runtime !== runtime ||
            createFileScope.current.activeProjectId !== activeProjectId) {
          return { status: "cancelled" } as const;
        }
        // The native dialog still lets the operator choose any destination.
      }
    }
    return createLocalFile(directory);
  } : undefined;
  const activeProjectRoot = explorer.activeFile
    ? projectRootForPath(explorer.activeFile.path)
    : null;

  useEffect(() => {
    const activeFilePath = explorer.activeFile?.path;
    if (!activeFilePath || !activeProjectRoot) return;
    const regOptions = artifactRegistrationOptionsFor(activeFilePath);
    if (!regOptions) return;
    void runtime.artifacts
      .registerArtifactRoot("project", activeProjectRoot, regOptions.options)
      .catch(() => {
        // Non-Electron hosts do not expose the artifact server bridge.
      });
  }, [activeProjectRoot, explorer.activeFile?.path, runtime.artifacts]);

  useEffect(() => {
    if (!onScreen) return;
    let cancelled = false;
    const refresh = () => {
      void runtime.artifacts.listLocalhost().then((entries) => {
        if (!cancelled) setLocalhostEntries(entries);
      });
    };
    refresh();
    const stop = runtime.artifacts.onLocalhostChange?.(refresh);
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [onScreen, runtime.artifacts]);

  useEffect(() => {
    if (
      versions.panelPath &&
      explorer.activePath &&
      versions.panelPath !== explorer.activePath
    ) {
      versions.closeVersions();
    }
  }, [explorer.activePath, versions.closeVersions, versions.panelPath]);

  const onTreeFolderChange = ({ path, open, linkedRoot }: {
    path: string; open: boolean; linkedRoot: boolean;
  }) => {
    if (linkedRoot) linkedRoots.current.add(path);
    if (open) {
      setTreeFolder(path);
      return;
    }
    setTreeFolder((current) =>
      current && (current === path || current.startsWith(`${path}/`))
        ? linkedRoot ? null : parentFolder(path)
        : current,
    );
  };
  const goUp = () => {
    if (!browsing) {
      const path = explorer.activePath;
      if (!path) return;
      setTreeFolder(parentFolder(path));
      setTreeCollapse(null);
      setTreeReveal({ path, nonce: Date.now() });
      if (desktop) return showTree();
      changeFace("browse", true);
      return;
    }
    if (!treeFolder) return;
    setTreeCollapse({ path: treeFolder, nonce: Date.now() });
    setTreeFolder(linkedRoots.current.has(treeFolder) ? null : parentFolder(treeFolder));
  };
  // The last asked path wins, however long an earlier one takes to answer.
  const goingTo = useRef(0);
  const [lookIn, setLookIn] = useState<{ path: string; nonce: number } | null>(null);
  const standsInList = async (folder: string) => {
    const linked = await foldersOfProjects(runtime).catch(() => []);
    return [...linked, explorer.tree?.path ?? explorer.workingDir].some((root) =>
      root && (placeKey(trimFolder(root)) === placeKey(trimFolder(folder)) || isInside(folder, root)));
  };
  const submitFolderPath = async (path: string) => {
    const mine = ++goingTo.current;
    const root = await runtime.workspace.readTree(path, { maxDepth: 0, maxItems: 1 }).then((read) => read.root, () => null);
    // Only the computer the files are on knows where its home folder is.
    const place = isHomePath(path) && root?.path ? root.path : path;
    const listed = !root?.is_dir || !desktop || await standsInList(place);
    if (mine !== goingTo.current) return;
    if (!root?.is_dir) return void openProjectFile(place);
    if (listed) {
      setTreeFolder(place);
      setTreeCollapse(null);
      setTreeReveal({ path: place, nonce: Date.now(), openSelf: true });
    } else setLookIn({ path: place, nonce: mine });
    if (desktop) showTree();
  };
  // Names typed in the list: a new file in a folder, or another name for one.
  const [naming, setNaming] = useState<Naming | null>(null);
  const createNamed = runtime.workspace?.createFile;
  const renameNamed = runtime.workspace?.renameFile;
  const startNew = async (elsewhere?: () => void, folder?: string) => {
    if (!createNamed) return elsewhere?.();
    const shownFolder = explorer.activePath ? folderOf(explorer.activePath) : null;
    const target = folder ?? shownFolder ?? treeFolder ?? await projectFolder().catch(() => null) ?? explorer.workingDir ??
      // Nothing says where: the desktop's own dialog asks, if there is one.
      (elsewhere ? null : explorer.tree?.path);
    if (!target) return elsewhere?.();
    const stands = [...bodyRef.current?.querySelectorAll<HTMLElement>("[data-folder-path]") ?? []]
      .some((row) => row.dataset.folderPath === target && row.getAttribute("aria-expanded") === "true" &&
        // A search hides the folders, and a field in them with it.
        !row.closest("[hidden]"));
    if (folder && !stands) {
      setTreeCollapse(null);
      setTreeReveal({ path: folder, nonce: Date.now(), openSelf: true });
    }
    setNaming({ kind: "new", folder: target, place: stands || folder ? "folder" : "top" });
    if (!listShown) showTree();
  };
  const rowActions = (files: OpenFiles): FileRowActions => ({
    unsaved: files.unsaved,
    inAgentFiles: syncedPaths,
    beingRead: readingPaths,
    naming,
    cancelNaming: () => setNaming(null),
    commitName: async (name) => {
      if (!naming) return null;
      try {
        const result = naming.kind === "new"
          ? await createNamed?.(naming.folder, name)
          : await renameNamed?.(naming.path, name);
        if (!result) return null;
        if (result.status !== "created" && result.status !== "renamed") {
          return result.message ?? "This name could not be used.";
        }
        setNaming(null);
        // A linked folder can be an alias of the place the file is in.
        for (const folder of new Set([folderOf(result.path), naming.kind === "new" ? naming.folder : folderOf(naming.path)])) {
          announceFolderChange(folder);
        }
        if (naming.kind === "new") {
          files.openCreated(result.path);
        } else if (result.path !== naming.path) {
          if (result.comments_stayed) {
            toast({ kind: "error", message: `Renamed to ${name}. Its comments could not follow and stay with the old name.` });
          }
          forgetFile(naming.path, result.path);
          await explorer.renameOpenFile(naming.path, result.path);
        }
        return null;
      } catch (error) {
        return humanErrorMessage(error, "This name could not be used.");
      }
    },
    leftBehind: async (path) => {
      const [records, page] = await Promise.all([
        runtime.workspace?.readFileRecords?.(path).catch(() => undefined),
        versions.loadVersions(path).catch(() => null),
      ]);
      if (!records) return "Its comments and earlier versions, if any, stay with the old name.";
      const kept = records.earlier_versions || Boolean(page?.available && page.items.length);
      if (records.earlier_versions === null && !kept && !records.comments) {
        return "Its earlier versions, if any, stay with the old name.";
      }
      return leftBehindSentence(records.comments, kept);
    },
    rename: renameNamed
      ? (path, place) => files.release(path, "rename", () => setNaming({ kind: "rename", path, place }))
      : undefined,
    createIn: createNamed ? (folder) => void startNew(undefined, folder) : undefined,
    openElsewhere: openDefaultPath ? (path) => void openDefaultPath(path) : undefined,
    leaveAgentFiles: (path) => void removeFileFromContext(path),
    hasVersions: versions.hasVersions,
    prepareVersions: (path) => void versions.loadVersions(path),
    showVersions: (path) => openFromBrowser(path, path, () => void openFileVersions(path)),
  });
  const shownPath = !explorer.fileLoading && !explorer.fileError ? explorer.activeFile?.path ?? null : null;
  useEffect(() => {
    if (shownPath) rememberFile(shownPath);
  }, [shownPath, explorer.fileVisit]);
  const treeNavigation = {
    reveal: treeReveal,
    collapse: treeCollapse,
    openPaths,
    expandedIds: persistedExpandedFolders,
    onToggleExpanded: handleToggleExpandedFolder,
    onFolderChange: onTreeFolderChange,
  };

  // On a computer the open files lead the list, so it stays where it was scrolled to.
  const followVisit = browsing ? explorer.fileVisit : undefined;
  const workspaceTree = (
    <FileTreePane
      tree={explorer.tree}
      projectId={activeProjectId}
      loading={explorer.treeLoading}
      error={explorer.treeError}
      activePath={explorer.activePath}
      followVisit={followVisit}
      directOpenOnTap={phone}
      initialCollapsed={persistedCollapsedFolders}
      onCollapsedChange={handleCollapsedFoldersChange}
      onOpenFile={node => routeTreeSelection(node.path, () => openTreeFile(node))}
      onOpenDefault={openDefaultPath}
      syncedPaths={syncedPaths}
      readingPaths={readingPaths}
      onRemoveFromContext={removeFileFromContext}
      hasFileVersions={versions.hasVersions}
      onPrefetchFileVersions={(path) => void versions.loadVersions(path)}
      onOpenFileVersions={(path) => openFromBrowser(path, path, () => void openFileVersions(path))}
    />
  );

  // Layouts saved before files-v5a may still call this pane "Editor".
  const paneTitle = pane?.title;
  const paneId = pane?.id;
  useEffect(() => {
    if (!paneId || !updatePaneParams || paneTitle === FILES_SURFACE_TITLE) return;
    updatePaneParams(paneId, { filesMode: mode }, { title: FILES_SURFACE_TITLE });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, paneTitle]);

  const pickFilePath = runtime.info.kind === "remote" ? runtime.windows?.pickFilePath : undefined;
  const upload = useFileUpload(
    pickFilePath, openProjectFile, JSON.stringify([surfaceId, activeProjectId, explorer.fileVisit, browsing, listPane.place]),
  );
  const uploadButton = pickFilePath
    ? <UploadButton pending={upload.pending} failed={upload.failed} onUpload={() => void upload.start()} /> : null;
  // On the phone the list of files is a page; in the drawer it stands below the head of that.
  const phonePage = browsing && phone && drawer !== surfaceId;
  const allFilesPane = canChangeFace && !desktop && (browsing || browserVisited) ? (
    <div className="explorer-browser-scroll" data-phone-scroll={phonePage ? "" : undefined}>
      {phonePage && <PhoneFilesHead openPaths={openPaths} goTo={submitFolderPath}
        openFile={(path) => openFromBrowser(path, path, () => explorer.selectOpenFileTab(path))} upload={pickFilePath && (() => void upload.start())} />}
      {phonePage && upload.failed ? <p role="alert" className="lens-phone-page lens-phone-none">Upload failed. Choose a file up to 20 MiB and try again.</p> : null}
      {browsing && !phonePage && pickFilePath ? (
        <div className="files-upload">
          <Button type="button" variant="ghost" onClick={() => void upload.start()} disabled={upload.pending}>
            <Upload size={16} aria-hidden="true" />
            {upload.pending ? "Uploading…" : "Upload file"}
          </Button>
          {upload.failed ? <span role="alert">Upload failed. Choose a file up to 20 MiB and try again.</span> : null}
        </div>
      ) : null}
      <ProjectFilesTree
        onOpenFile={openProjectFile}
        activePath={explorer.activePath}
        followVisit={followVisit}
        directOpenOnTap={phone}
        navigation={treeNavigation}
      />
      {explorer.tree || explorer.treeError || explorer.workingDir ? (
        <section className="explorer-browser-workspace" aria-label="Working folder">
          <h2>Working folder</h2>
          {workspaceTree}
        </section>
      ) : null}
    </div>
  ) : null;
  const treeRoot = explorer.tree?.path ?? explorer.workingDir ?? null;
  const filesList = (
    <FilesList
      handle={listRef}
      actionsFor={rowActions}
      workingFolder={treeRoot}
      onOpenPath={openProjectFile}
      onGoTo={submitFolderPath}
      lookIn={lookIn}
      onNew={createNamed || createFile ? (elsewhere) => void startNew(elsewhere) : undefined}
      upload={uploadButton}
      projects={
        <ProjectFilesTree
          onOpenFile={openProjectFile}
          activePath={explorer.activePath}
          navigation={treeNavigation}
          workingFolder={{ path: treeRoot, home: !explorer.workingDir, error: explorer.treeError }}
        />
      }
    />
  );
  const filesRail: FilesRailControls | undefined = canChangeFace ? {
    browsing,
    allFilesPane,
    onShowAllFiles: () => {
      if (desktop) return listPane.toggle();
      if (!browsing) changeFace("browse", true);
    },
    onUp: goUp,
    upDisabled: browsing ? !treeFolder : !explorer.activePath,
    upLabel: browsing ? "Up one folder" : "Show this file in All files",
    folderPath: treeFolder,
    onSubmitFolderPath: submitFolderPath,
    bar: desktop ? {
      pane: listPane,
      list: filesList,
      onFind: () => listPane.show("find"),
      onNew: createNamed || createFile ? (elsewhere) => void startNew(elsewhere) : undefined,
      onRename: renameNamed ? (path) => {
        setNaming({ kind: "rename", path, place: "open" });
        if (!listShown) showTree();
      } : undefined,
      onOpenPath: openProjectFile,
      walk,
      upload: uploadButton,
    } : undefined,
  } : undefined;

  const large = useWholeScreenActive();
  useSurfaceHeader(phonePage ? PHONE_EDGE : null);

  return (
    <section ref={seen} className="explorer-surface" data-files-mode={browsing ? "browse" : "edit"} data-phone-page={phonePage || undefined}>
      {/* While it is large the list of the pane itself is that tab. */}
      {large ? null : <WindowList kind="files" label="Files">
        <div className="explorer-surface"><div className="explorer-browser-scroll">
          <ProjectFilesTree onOpenFile={openProjectFile} activePath={explorer.activePath}
            directOpenOnTap={phone} navigation={treeNavigation} />
          {explorer.tree ? workspaceTree : null}
        </div></div>
      </WindowList>}
      <div
        ref={bodyRef}
        className="explorer-body"
        aria-label="Files"
        role="region"
        tabIndex={-1}
        data-file-tree-open={sidePaneOpen ? "true" : "false"}
        data-left-pane-open={leftPaneOpen ? "true" : "false"}
        data-comments-pane-open={commentsPaneOpen ? "true" : "false"}
        style={
          {
            "--explorer-tree-width": `${treeWidthPx}px`,
            "--explorer-comments-width":
              commentsWidthPx === null ? COMMENTS_DEFAULT_WIDTH : `${commentsWidthPx}px`,
          } as CSSProperties
        }
      >
        <FileViewer
          file={explorer.activeFile}
          projectRoot={activeProjectRoot}
          projectId={activeProjectId}
          surfaceId={surfaceId}
          sessionId={explorer.sessionId}
          cwd={explorer.workingDir ?? activeProjectRoot}
          renderReview={(file, kind, renderTools) => (
            <Suspense fallback={<div data-lens-opening-pending="" role="status" aria-label="Opening file review" />}>
              <FileReviewHost
                key={file.path}
                path={file.path}
                kind={kind}
                renderTools={renderTools}
                projectRoot={activeProjectRoot}
                standaloneAgent={comments.standaloneAgent}
                projectFileOwner={comments.projectFileOwner}
                requestedThreadFocus={requestedThreadFocus}
              />
            </Suspense>
          )}
          openPaths={openPaths}
          activePath={explorer.activePath}
          loading={explorer.fileLoading || versions.previewLoading}
          error={explorer.fileError}
          newFileTabActive={explorer.newFileTabActive}
          treeOpen={legacyTreeOpen || listShown}
          visible={!browsing}
          onScreen={onScreen}
          filesRail={filesRail}
          onBrowsingBlockedChange={setEditorBusy}
          sidePaneOpen={sidePaneOpen}
          versionHistoryOpen={Boolean(versions.panelPath)}
          syncedPaths={syncedPaths}
          readingPaths={readingPaths}
          localhostEntries={localhostEntries}
          onRemoveFromContext={removeFileFromContext}
          canEditFile={explorer.canEditFile}
          fileEditWriter={explorer.fileEditWriter}
          fileVisit={explorer.fileVisit}
          fileEditOwner={explorer.editOwner}
          onOpenFileEdit={explorer.openFileEdit}
          onOpenWorkspaceFileEdit={explorer.openWorkspaceFileEdit}
          onPrepareBinaryFileEdit={explorer.prepareBinaryFileEdit}
          onSaveFile={explorer.saveFile}
          onBeginBinaryFileEdit={explorer.beginBinaryFileEdit}
          onSaveBinaryFileEdit={explorer.saveBinaryFileEdit}
          onDiscardBinaryFileEdit={explorer.discardBinaryFileEdit}
          onBinaryFileSaved={explorer.refreshFile}
          previewPlacement={previewPlacement.mode}
          activeChatSide={previewPlacement.activeChatSide}
          resolvedPreviewSide={previewPlacement.resolvedSide}
          livePreviewPlacement={previewPlacement.livePlacement}
          onSelectPreviewPlacement={phone ? undefined : previewPlacement.selectPlacement}
          onRefreshCleanPreview={explorer.refreshCleanPreview}
          leaveGuardRef={leaveGuardRef}
          fileComments={comments.margin}
          requestedThreadFocus={requestedThreadFocus}
          requestedLineFocus={requestedLineFocus}
          ownerControl={comments.ownerControl}
          ownerPickerOpen={comments.ownerPickerOpen}
          standaloneAgent={comments.standaloneAgent}
          ownershipBar={comments.ownershipBar}
          treeResizeHandle={
            leftPaneOpen ? (
              <ResizeHandle
                aria-label="Resize directory tree"
                className="explorer-tree-resize-handle"
                onPointerDown={(event) =>
                  startSidePaneResize({
                    event,
                    side: "left",
                    cssVar: "--explorer-tree-width",
                    getBodyElement: () => bodyRef.current,
                    getContainerWidth: () =>
                      bodyRef.current?.getBoundingClientRect().width ??
                      window.innerWidth,
                    initialWidthPx: treeWidthPx,
                    setWidthPx: setTreeWidthPx,
                  })
                }
                role="separator"
                tabIndex={0}
              />
            ) : null
          }
          treePane={
            versions.panelPath ? (
              <WindowSide id="versions" label="Versions">
                <FileVersionRail
                  path={versions.panelPath}
                  catalog={versions.catalog}
                  selectedRecordId={versions.preview?.item.ref.record_id}
                  loading={versions.isLoadingPath(versions.panelPath)}
                  error={versions.error}
                  onClose={versions.closeVersions}
                  onSelect={(item) => void versions.selectVersion(item)}
                  onLoadOlder={() => void versions.loadOlder()}
                />
              </WindowSide>
            ) : legacyTreeOpen ? workspaceTree : null
          }
          commentsResizeHandle={
            commentsPaneOpen && !commentsRightHosted ? (
              <ResizeHandle
                aria-label="Resize comments rail"
                className="explorer-comments-resize-handle"
                onPointerDown={(event) =>
                  startSidePaneResize({
                    event,
                    side: "right",
                    cssVar: "--explorer-comments-width",
                    getBodyElement: () => bodyRef.current,
                    getContainerWidth: () =>
                      bodyRef.current?.getBoundingClientRect().width ??
                      window.innerWidth,
                    initialWidthPx:
                      commentsWidthPx ??
                      bodyRef.current
                        ?.querySelector(".lens-file-comment-panel")
                        ?.getBoundingClientRect().width ??
                      300,
                    setWidthPx: setCommentsWidthPx,
                  })
                }
                role="separator"
                tabIndex={0}
              />
            ) : null
          }
          commentsPane={comments.panel}
          commentsFoot={comments.waitingElsewhere}
          commentsOpen={commentsPaneOpen}
          commentCount={comments.commentCount}
          onToggleComments={comments.canTogglePanel ? comments.togglePanel : undefined}
          onToggleTree={() => {
            if (desktop) return showTree();
            if (versions.panelPath) {
              versions.closeVersions();
              explorer.setTreeOpen(true);
            } else {
              explorer.toggleTree();
            }
          }}
          onSelectFile={(path) => {
            listPane.leave();
            // A file sub-tab is highlighted: the body shows that file.
            changeFace("edit", true);
            explorer.selectOpenFileTab(path);
          }}
          onCloseFile={explorer.closeOpenFile}
          onNewTab={() => {
            listPane.leave();
            changeFace("edit", true);
            explorer.startNewFileTab();
          }}
          onOpenPath={path => routeFileOpen(path, () => {
            listPane.leave();
            changeFace("edit");
            openPath(path);
          })}
          onChooseFile={runtime.windows?.pickFilePath}
          onCreateFile={createFile}
          onOpenDefault={openDefaultPath}
          versionPreview={versions.preview}
          versionCompare={versions.compare}
          versionRestoreConfirmation={versions.restoreConfirmation}
          versionRestorePending={versions.restorePending}
          onBackToCurrentVersion={versions.backToCurrent}
          onToggleVersionCompare={() => versions.setCompare(!versions.compare)}
          onBeginVersionRestore={() => versions.setRestoreConfirmation(true)}
          onCancelVersionRestore={() => versions.setRestoreConfirmation(false)}
          onConfirmVersionRestore={() => void versions.restoreSelected()}
          hasFileVersions={versions.hasVersions}
          onPrefetchFileVersions={(path) => void versions.loadVersions(path)}
          onOpenFileVersions={(path) => void openFileVersions(path)}
        />
      </div>
    </section>
  );
}

export const FilesSurface = ExplorerSurface;

/** One chooser at a time. It belongs to the visit it was opened in: a file chosen
 * after the pane went on to another one opens nothing. */
function useFileUpload(
  pick: (() => Promise<string | null | undefined>) | undefined,
  onOpen: (path: string) => void,
  visit: string,
) {
  const [state, setState] = useState<{ visit: string; pending: boolean; failed: boolean } | null>(null);
  const here = useRef<string | null>(null);
  useLayoutEffect(() => {
    here.current = visit;
    return () => { here.current = null; };
  }, [visit]);
  const start = async () => {
    if (!pick) return;
    setState({ visit, pending: true, failed: false });
    const path = await pick().catch(() => undefined);
    if (here.current !== visit) return;
    const taken = isAbsolutePath(path);
    setState({ visit, pending: false, failed: path !== null && !taken });
    if (taken) onOpen(path!);
  };
  const current = state?.visit === visit ? state : null;
  return { start, pending: current?.pending ?? false, failed: current?.failed ?? false };
}

function leftBehindSentence(comments: number, versions: boolean): string | null {
  const parts = [
    ...(comments ? [comments === 1 ? "comment" : `${comments} comments`] : []),
    ...(versions ? ["earlier versions"] : []),
  ];
  if (!parts.length) return null;
  return `Its ${parts.join(" and ")} ${comments === 1 && !versions ? "stays" : "stay"} with the old name.`;
}

async function openFileWithProjectRoot({
  openFile,
  path,
  projectRoot,
  registerArtifactRoot,
}: {
  path: string;
  openFile: () => void | Promise<void>;
  projectRoot: string | null;
  registerArtifactRoot: LensArtifactsRuntime["registerArtifactRoot"];
}) {
  const regOptions = artifactRegistrationOptionsFor(path);
  if (projectRoot && regOptions) {
    try {
      await registerArtifactRoot("project", projectRoot, regOptions.options);
    } catch {
      // Non-Electron hosts do not expose the artifact server bridge.
    }
  }
  await openFile();
}

function artifactRegistrationOptionsFor(
  path: string,
): { options?: { mode: "images" } } | null {
  const route = contentTypeFor(path);
  if (typeof route === "string") return null;
  if (route.fileType === "html") return { options: { mode: "images" } };
  if (route.fileType === "pdf") return {};
  return null;
}

const FORBIDDEN_ARTIFACT_ROOTS = new Set([
  "/",
  "/etc",
  "/var",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/proc",
  "/sys",
  "/dev",
  "/root",
  "/tmp",
  "/home",
  "/Users",
]);

function isForbiddenArtifactRoot(root: string): boolean {
  const normalized = normalizePath(root);
  return !normalized || FORBIDDEN_ARTIFACT_ROOTS.has(normalized);
}

function artifactRootForPath(
  filePath: string,
  roots: { contractRoot?: string | null; treeRoot?: string | null },
): string | null {
  const route = contentTypeFor(filePath);
  if (typeof route === "string") return null;
  if (route.fileType === "html") {
    return htmlArtifactRootFor(filePath, roots.contractRoot);
  }
  if (route.fileType === "pdf") {
    return projectArtifactRootFor(filePath, roots);
  }
  return null;
}

function htmlArtifactRootFor(
  filePath: string,
  contractRoot?: string | null,
): string | null {
  if (contractRoot && isPathInsideRoot(contractRoot, filePath)) {
    return isForbiddenArtifactRoot(contractRoot) ? null : contractRoot;
  }
  const dir = dirnamePath(filePath);
  if (!dir || isForbiddenArtifactRoot(dir)) return null;
  return dir;
}

function dirnamePath(filePath: string): string | null {
  const normalized = normalizePath(filePath);
  const slash = normalized.lastIndexOf("/");
  if (slash <= 0) return null;
  return normalized.slice(0, slash);
}

function projectArtifactRootFor(
  filePath: string,
  roots: { contractRoot?: string | null; treeRoot?: string | null },
): string | null {
  for (const root of [roots.contractRoot, roots.treeRoot]) {
    if (root && isPathInsideRoot(root, filePath) && !isForbiddenArtifactRoot(root)) return root;
  }
  return null;
}

function isPathInsideRoot(root: string, filePath: string): boolean {
  const normalizedRoot = normalizePath(root);
  const normalizedFile = normalizePath(filePath);
  if (!normalizedRoot || !normalizedFile) return false;
  if (normalizedRoot === "/") return normalizedFile.startsWith("/");
  return (
    normalizedFile === normalizedRoot ||
    normalizedFile.startsWith(`${normalizedRoot}/`)
  );
}

function normalizePath(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  const isAbsolute = normalized.startsWith("/");
  const segments = normalized.split("/");
  const resolved: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== "..") {
        resolved.pop();
      } else if (!isAbsolute) {
        resolved.push("..");
      }
      continue;
    }
    resolved.push(segment);
  }
  const joined = resolved.join("/");
  return isAbsolute ? `/${joined}` : joined;
}

function startSidePaneResize({
  event,
  side,
  cssVar,
  getBodyElement,
  getContainerWidth,
  initialWidthPx,
  setWidthPx,
}: {
  event: ReactPointerEvent<HTMLElement>;
  side: "left" | "right";
  cssVar: "--explorer-tree-width" | "--explorer-comments-width";
  getBodyElement: () => HTMLElement | null;
  getContainerWidth: () => number;
  initialWidthPx: number;
  setWidthPx: (widthPx: number) => void;
}) {
  if (event.button !== 0) return;
  event.preventDefault();
  const handle = event.currentTarget;
  const pointerId = event.pointerId;
  try {
    handle.setPointerCapture?.(pointerId);
  } catch {
    // Window listeners keep resize working if capture is unavailable.
  }

  const startClientX = event.clientX;
  let latestWidth = initialWidthPx;
  let pendingWidth: number | null = null;
  let rafId: number | null = null;
  let dragging = true;
  setPanelDragActive(true, "vertical");

  const widthForClient = (clientX: number) => {
    const delta = side === "left" ? clientX - startClientX : startClientX - clientX;
    const containerWidth = getContainerWidth();
    const maxWidth = Math.max(
      TREE_MIN_WIDTH_PX,
      containerWidth - FILE_VIEWER_MIN_WIDTH_PX,
    );
    return clamp(
      Math.round(initialWidthPx + delta),
      TREE_MIN_WIDTH_PX,
      maxWidth,
    );
  };

  const writeTreeWidth = (widthPx: number) => {
    getBodyElement()?.style.setProperty(
      cssVar,
      `${Math.round(widthPx)}px`,
    );
  };

  const flushPendingWidth = () => {
    if (pendingWidth == null) return;
    latestWidth = pendingWidth;
    writeTreeWidth(latestWidth);
    pendingWidth = null;
  };

  const scheduleWidth = (widthPx: number) => {
    pendingWidth = widthPx;
    if (rafId != null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      flushPendingWidth();
    });
  };

  const finish = (finishEvent?: PointerEvent | MouseEvent | FocusEvent) => {
    if (!dragging) return;
    dragging = false;
    if (rafId != null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (
      finishEvent &&
      "clientX" in finishEvent &&
      typeof finishEvent.clientX === "number"
    ) {
      latestWidth = widthForClient(finishEvent.clientX);
      writeTreeWidth(latestWidth);
    } else {
      flushPendingWidth();
    }
    setWidthPx(latestWidth);
    cleanup();
  };

  const handleMove = (moveEvent: PointerEvent) => {
    if (!dragging) return;
    if (moveEvent.buttons === 0) {
      finish(moveEvent);
      return;
    }
    latestWidth = widthForClient(moveEvent.clientX);
    scheduleWidth(latestWidth);
  };

  const cleanup = () => {
    setPanelDragActive(false, "vertical");
    try {
      if (handle.hasPointerCapture?.(pointerId)) {
        handle.releasePointerCapture(pointerId);
      }
    } catch {
      // Capture can already be gone.
    }
    handle.removeEventListener("lostpointercapture", handleLostPointerCapture);
    window.removeEventListener("pointermove", handleMove);
    window.removeEventListener("pointerup", handlePointerUp);
    window.removeEventListener("pointercancel", handlePointerCancel);
    window.removeEventListener("mouseup", handleMouseUp);
    window.removeEventListener("blur", handleBlur);
  };

  const handleLostPointerCapture = () => finish();
  const handlePointerUp = (pointerEvent: PointerEvent) => finish(pointerEvent);
  const handlePointerCancel = (pointerEvent: PointerEvent) =>
    finish(pointerEvent);
  const handleMouseUp = (mouseEvent: MouseEvent) => finish(mouseEvent);
  const handleBlur = (focusEvent: FocusEvent) => finish(focusEvent);

  handle.addEventListener("lostpointercapture", handleLostPointerCapture);
  window.addEventListener("pointermove", handleMove);
  window.addEventListener("pointerup", handlePointerUp, { once: true });
  window.addEventListener("pointercancel", handlePointerCancel, { once: true });
  window.addEventListener("mouseup", handleMouseUp, { once: true });
  window.addEventListener("blur", handleBlur, { once: true });
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}
