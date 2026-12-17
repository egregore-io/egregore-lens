import { CompanionContent } from "@/ui/workbench/RailCompanion";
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
import { PanelLeftClose, Upload } from "lucide-react";
import {
  requestExplorerFileOpen,
  useExplorerSurfaceState,
  useFileVersionRecovery,
} from "@/stores/workbench/explorer";
import { usePreviewPlacement } from "@/stores/workbench/explorer/previewPlacement";
import { useContextScopeSnapshot, useLayoutPortOptional } from "@/stores/workbench/layout";
import { scaffoldAssociationsFromSurfaceAssociations } from "@/ui/workbench/contracts/scaffoldAssociations";
import { ResizeHandle } from "@/ui/design/patterns";
import { Button, IconButton } from "@/ui/design/primitives";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePage } from "@/lib/phoneHistory";
import { usePhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { requestPaneActivation, setPanelDragActive } from "@/ui/workbench/routing";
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
import {
  useActiveProjectId,
  useFileReaderComments,
  type RequestedFileThreadFocus,
} from "./useFileReaderComments";
import { contentTypeFor } from "./browserTabs";
import {
  FILES_SCAFFOLD_KEY,
  FILES_SURFACE_ID,
  FILES_SURFACE_TITLE,
  readWorkspaceFilesMode,
  workspaceFilesTitle,
  type WorkspaceFilesMode,
} from "@/ui/features/files/filesSurface";
import { readFilesSurfaceState } from "@/ui/features/files/filesSurfaceState";
import "./ExplorerSurface.css";
import type { FileTreeNode } from "@/lib/types";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";

const FileReviewHost = lazy(() => import("./review/FileReviewHost").then(module => ({ default: module.FileReviewHost })));

const TREE_MIN_WIDTH_PX = 180;
const TREE_DEFAULT_WIDTH_PX = 272;
const FILE_VIEWER_MIN_WIDTH_PX = 240;
const COMMENTS_DEFAULT_WIDTH = "clamp(15rem, 40%, 24rem)";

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
  const [drawerOpen, setDrawerOpen] = useState(false);
  const treeRef = useRef<HTMLElement>(null);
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
      setDrawerOpen(false);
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
        const name = path.split("/").filter(Boolean).pop() || path;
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
  const comments = useFileReaderComments({
    file: explorer.activeFile,
    historical: Boolean(versions.preview),
    refreshFile: explorer.refreshFile,
    requestedThreadFocus,
  });
  const [treeWidthPx, setTreeWidthPx] = useState(TREE_DEFAULT_WIDTH_PX);
  // The comment panel sits in its own right-side seat alongside the left tree (v27 B-179 / B-202).
  const [commentsWidthPx, setCommentsWidthPx] = useState<number | null>(null);
  const [localhostEntries, setLocalhostEntries] = useState<LocalhostTrackerEntry[]>([]);
  const legacyTreeOpen = !canChangeFace && explorer.treeOpen;
  const sideTreeOpen = desktop && !versions.panelPath && drawerOpen;
  const dismissTree = () => {
    setDrawerOpen(false);
    bodyRef.current?.querySelector<HTMLElement>(".files-rail-all-files")?.focus();
  };
  useLayoutEffect(() => {
    if (!desktop || versions.panelPath || pane?.active === false) setDrawerOpen(false);
  }, [desktop, versions.panelPath, pane?.active]);
  useLayoutEffect(() => {
    if (sideTreeOpen) treeRef.current?.focus();
  }, [sideTreeOpen]);
  const leftPaneOpen = legacyTreeOpen || Boolean(versions.panelPath);
  const showTree = () => {
    if (versions.panelPath) versions.closeVersions();
    setDrawerOpen(true);
    treeRef.current?.focus();
  };
  const commentsPaneOpen = Boolean(comments.panel);
  const sidePaneOpen = leftPaneOpen || commentsPaneOpen;
  const openFromBrowser = (path: string, label: string, run: () => void) => {
    setDrawerOpen(false);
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
    if ((browsing || sideTreeOpen) && isShowingFile(node.path)) {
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
  const openInRightRail = (path: string) => {
    const targetSurfaceId = requestPaneActivation(FILES_SURFACE_ID, {
      slot: "right",
      reveal: true,
      filesMode: "edit",
    });
    if (!targetSurfaceId) return;
    requestExplorerFileOpen(path, { targetSurfaceId });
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
  const routeTreeSelection = (path: string, open: () => boolean | void) => {
    if (sideTreeOpen) dismissTree();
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
        const project = await runtime.projects.get(activeProjectId);
        if (createFileScope.current.runtime !== runtime ||
            createFileScope.current.activeProjectId !== activeProjectId) {
          return { status: "cancelled" } as const;
        }
        const folders = project.project.id === activeProjectId
          ? project.resources.filter((resource) =>
            resource.project_id === activeProjectId && isWorkspaceResource(resource) && Boolean(resource.path))
          : [];
        if (folders.length === 1) directory = folders[0]?.path ?? undefined;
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
    let cancelled = false;
    let timer: number | undefined;
    const refresh = () => {
      void runtime.artifacts.listLocalhost().then((entries) => {
        if (!cancelled) setLocalhostEntries(entries);
      });
    };
    refresh();
    timer = window.setInterval(refresh, 5000);
    return () => {
      cancelled = true;
      if (timer) window.clearInterval(timer);
    };
  }, [runtime.artifacts]);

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
  const submitFolderPath = (path: string) => {
    void runtime.workspace.readTree(path, { maxDepth: 0, maxItems: 1 }).then(
      ({ root }) => {
        if (root?.is_dir) {
          setTreeFolder(path);
          setTreeCollapse(null);
          setTreeReveal({ path, nonce: Date.now(), openSelf: true });
          return;
        }
        openProjectFile(path);
      },
      () => openProjectFile(path),
    );
  };
  const treeNavigation = {
    reveal: treeReveal,
    collapse: treeCollapse,
    openPaths,
    expandedIds: persistedExpandedFolders,
    onToggleExpanded: handleToggleExpandedFolder,
    onFolderChange: onTreeFolderChange,
  };

  const followVisit = (sideTreeOpen || browsing) ? explorer.fileVisit : undefined;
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
      onOpenInRightRail={canChangeFace ? undefined : path => routeFileOpen(path, () => openInRightRail(path))}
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

  const allFilesPane = canChangeFace && (desktop || browsing || browserVisited) ? (
    <div className="explorer-browser-scroll">
      {(browsing || sideTreeOpen) && runtime.info.kind === "remote" && runtime.windows.pickFilePath ? (
        <FileUpload
          key={JSON.stringify([surfaceId, activeProjectId, explorer.fileVisit])}
          pick={runtime.windows.pickFilePath}
          onOpen={openProjectFile}
        />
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
  const sideTree = desktop ? (
    <div className="files-tree-drawer">
      <button type="button" className="files-tree-backdrop" tabIndex={-1}
        aria-label="Dismiss file tree" onClick={dismissTree} />
      <section ref={treeRef} tabIndex={-1} className="file-tree-pane files-side-tree" aria-label="File tree">
        <header className="files-side-tree-head">
          <span>Explorer</span>
          <IconButton aria-label="Hide file tree" onClick={dismissTree}
            title="Hide the tree" type="button" variant="ghost">
            <PanelLeftClose size={14} />
          </IconButton>
        </header>
        {allFilesPane}
      </section>
    </div>
  ) : null;
  const filesRail: FilesRailControls | undefined = canChangeFace ? {
    browsing,
    allFilesPane: desktop ? null : allFilesPane,
    onShowAllFiles: () => {
      if (desktop) return sideTreeOpen ? dismissTree() : showTree();
      if (!browsing) changeFace("browse", true);
    },
    onUp: goUp,
    upDisabled: browsing ? !treeFolder : !explorer.activePath,
    upLabel: browsing ? "Up one folder" : "Show this file in All files",
    folderPath: treeFolder,
    onSubmitFolderPath: submitFolderPath,
    treeDrawerOpen: desktop ? sideTreeOpen : undefined,
  } : undefined;

  return (
    <section className="explorer-surface" data-files-mode={browsing ? "browse" : "edit"}>
      <CompanionContent kind="files">
        <div className="explorer-surface"><div className="explorer-browser-scroll">
          <ProjectFilesTree onOpenFile={openProjectFile} activePath={explorer.activePath}
            directOpenOnTap={phone} navigation={treeNavigation} />
          {explorer.tree ? workspaceTree : null}
        </div></div>
      </CompanionContent>
      <div
        ref={bodyRef}
        onKeyDown={event => {
          if (!sideTreeOpen || event.key !== "Escape" || event.defaultPrevented) return;
          event.stopPropagation();
          dismissTree();
        }}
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
          renderReview={(file, kind) => (
            <Suspense fallback={<div role="status" aria-label="Opening file review" />}>
              <FileReviewHost
                key={file.path}
                path={file.path}
                kind={kind}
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
          treeOpen={legacyTreeOpen || sideTreeOpen}
          visible={!browsing}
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
            ) : legacyTreeOpen ? workspaceTree : sideTreeOpen ? sideTree : null
          }
          commentsResizeHandle={
            commentsPaneOpen ? (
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
            setDrawerOpen(false);
            // A file sub-tab is highlighted: the body shows that file.
            changeFace("edit", true);
            explorer.selectOpenFileTab(path);
          }}
          onCloseFile={explorer.closeOpenFile}
          onNewTab={() => {
            setDrawerOpen(false);
            changeFace("edit", true);
            explorer.startNewFileTab();
          }}
          onOpenPath={path => routeFileOpen(path, () => {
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

/** Scoped to this All files visit. Leaving the tree retires the chooser. */
function FileUpload({ pick, onOpen }: {
  pick: () => Promise<string | null | undefined>;
  onOpen: (path: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const here = useRef(false);
  useLayoutEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);
  const upload = async () => {
    setPending(true);
    setFailed(false);
    const path = await pick().catch(() => undefined);
    if (!here.current) return;
    setPending(false);
    if (path === null) return;
    if (path?.startsWith("/")) onOpen(path);
    else setFailed(true);
  };
  return (
    <div className="files-upload">
      <Button type="button" variant="ghost" onClick={upload} disabled={pending}>
        <Upload size={16} aria-hidden="true" />
        {pending ? "Uploading…" : "Upload file"}
      </Button>
      {failed ? <span role="alert">Upload failed. Choose a file up to 20 MiB and try again.</span> : null}
    </div>
  );
}

function parentFolder(path: string): string | null {
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  if (index < 0) return null;
  return index === 0 ? "/" : trimmed.slice(0, index);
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
