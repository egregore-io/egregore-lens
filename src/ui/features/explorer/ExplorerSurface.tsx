import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useExplorerSurfaceState } from "@/stores/workbench/explorer";
import { useContextScopeSnapshot } from "@/stores/workbench/layout";
import { scaffoldAssociationsFromSurfaceAssociations } from "@/ui/workbench/contracts/scaffoldAssociations";
import { ResizeHandle } from "@/ui/design/patterns";
import { setPanelDragActive } from "@/ui/workbench/routing";
import {
  listLocalhost,
  registerArtifactRoot,
  type LocalhostTrackerEntry,
} from "@/runtime/transports/electronArtifactServer";
import { browserTabFromSource, type BrowserTab } from "@/ui/features/explorer/browserTabs";
import { FileTreePane } from "./FileTreePane";
import { FileViewer } from "./FileViewer";
import { contentTypeFor } from "./browserTabs";
import { PAGES_SCAFFOLD_KEY } from "@/ui/features/pages/pagesSurface";
import "./ExplorerSurface.css";
import type { FileTreeNode } from "@/lib/types";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";

const TREE_MIN_WIDTH_PX = 180;
const TREE_DEFAULT_WIDTH_PX = 220;
const FILE_VIEWER_MIN_WIDTH_PX = 240;

export function ExplorerSurface({
  contract,
  pane,
}: Partial<PaneContributionRenderProps>) {
  const paneAssociations = useMemo(
    () => scaffoldAssociationsFromSurfaceAssociations(pane?.associations),
    [pane?.associations],
  );
  const contextScopeSnapshot = useContextScopeSnapshot();
  const explorer = useExplorerSurfaceState({
    associations:
      contract?.capabilities.scaffold.available === true
        ? contract.capabilities.scaffold.associations
        : paneAssociations.length > 0
          ? paneAssociations
          : null,
    contextScopeBinding: pane?.contextScopeBinding,
    contextScopeSnapshot,
    preferredScaffoldKey: PAGES_SCAFFOLD_KEY,
  });
  const { syncFileToContext, removeFileFromContext, openFiles, readingPaths } = explorer;
  const syncedPaths = explorer.syncedPaths;
  const [treeWidthPx, setTreeWidthPx] = useState(TREE_DEFAULT_WIDTH_PX);
  const [treeOpen, setTreeOpen] = useState(false);
  const [localhostEntries, setLocalhostEntries] = useState<LocalhostTrackerEntry[]>([]);
  const [webTabs, setWebTabs] = useState<BrowserTab[]>([]);
  const [activeWebTabId, setActiveWebTabId] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const openTreeFile = (node: FileTreeNode) => {
    setActiveWebTabId(null);
    void openFileWithProjectRoot({
      path: node.path,
      openFile: () => explorer.openFile(node),
      projectRoot: projectRootForPath(node.path),
    });
  };
  const openPath = (path: string) => {
    setActiveWebTabId(null);
    void openFileWithProjectRoot({
      path,
      openFile: () => explorer.selectOpenFile(path),
      projectRoot: projectRootForPath(path),
    });
  };
  const openAddress = (address: string) => {
    const normalizedUrl = normalizeUrl(address);
    if (normalizedUrl) {
      const tab = browserTabFromSource(normalizedUrl);
      setWebTabs((current) =>
        current.some((existing) => existing.id === tab.id) ? current : [...current, tab],
      );
      setActiveWebTabId(tab.id);
      return;
    }
    openPath(address);
  };
  const projectRootForPath = (path: string) =>
    projectArtifactRootFor(path, {
      contractRoot:
        contract?.capabilities.workspace?.available === true
          ? contract.capabilities.workspace.rootPath
          : null,
      treeRoot: explorer.tree?.path,
    });

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const refresh = () => {
      void listLocalhost().then((entries) => {
        if (!cancelled) setLocalhostEntries(entries);
      });
    };
    refresh();
    timer = window.setInterval(refresh, 5000);
    return () => {
      cancelled = true;
      if (timer) window.clearInterval(timer);
    };
  }, []);

  return (
    <section className="explorer-surface">
      <div
        ref={bodyRef}
        className="explorer-body"
        data-file-tree-open={treeOpen ? "true" : "false"}
        style={
          { "--explorer-tree-width": `${treeWidthPx}px` } as CSSProperties
        }
      >
        <FileViewer
          file={explorer.activeFile}
          openFiles={openFiles}
          activePath={explorer.activePath}
          loading={explorer.fileLoading}
          error={explorer.fileError}
          treeOpen={treeOpen}
          syncedPaths={syncedPaths}
          readingPaths={readingPaths}
          localhostEntries={localhostEntries}
          webTabs={webTabs}
          activeWebTabId={activeWebTabId}
          onSelectWebTab={setActiveWebTabId}
          onSyncFile={syncFileToContext}
          onRemoveFromContext={removeFileFromContext}
          treeResizeHandle={
            treeOpen ? (
              <ResizeHandle
                aria-label="Resize directory tree"
                className="explorer-tree-resize-handle"
                onPointerDown={(event) =>
                  startTreeResize({
                    event,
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
            treeOpen ? (
              <FileTreePane
                tree={explorer.tree}
                loading={explorer.treeLoading}
                error={explorer.treeError}
                activePath={explorer.activePath}
                onOpenFile={openTreeFile}
                syncedPaths={syncedPaths}
                readingPaths={readingPaths}
                onSyncFile={syncFileToContext}
                onRemoveFromContext={removeFileFromContext}
              />
            ) : null
          }
          onToggleTree={() => setTreeOpen((open) => !open)}
          onSelectFile={(path) => {
            setActiveWebTabId(null);
            explorer.selectOpenFile(path);
          }}
          onCloseFile={explorer.closeOpenFile}
          onOpenAddress={openAddress}
        />
      </div>
    </section>
  );
}

export const PagesSurface = ExplorerSurface;

async function openFileWithProjectRoot({
  openFile,
  path,
  projectRoot,
}: {
  path: string;
  openFile: () => void | Promise<void>;
  projectRoot: string | null;
}) {
  if (projectRoot && shouldRegisterArtifactRoot(path)) {
    await registerArtifactRoot("project", projectRoot);
  }
  await openFile();
}

function shouldRegisterArtifactRoot(path: string): boolean {
  const route = contentTypeFor(path);
  return typeof route !== "string" && route.fileType === "pdf";
}

function projectArtifactRootFor(
  filePath: string,
  roots: { contractRoot?: string | null; treeRoot?: string | null },
): string | null {
  for (const root of [roots.contractRoot, roots.treeRoot]) {
    if (root && isPathInsideRoot(root, filePath)) return root;
  }
  return null;
}

function isPathInsideRoot(root: string, filePath: string): boolean {
  const normalizedRoot = normalizePath(root);
  const normalizedFile = normalizePath(filePath);
  return (
    normalizedFile === normalizedRoot ||
    normalizedFile.startsWith(`${normalizedRoot}/`)
  );
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function normalizeUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}

function startTreeResize({
  event,
  getBodyElement,
  getContainerWidth,
  initialWidthPx,
  setWidthPx,
}: {
  event: ReactPointerEvent<HTMLElement>;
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
    const delta = startClientX - clientX;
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
      "--explorer-tree-width",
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
