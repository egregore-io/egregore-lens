import { PageComing } from "@/ui/design/patterns/layout";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  GitMerge,
  Maximize2,
  MessageSquare,
  Minimize2,
  PanelLeft,
  X,
} from "lucide-react";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import {
  currentWindowId,
  isPopoutWindowId,
  osWindowsAvailable,
} from "@/stores/workbench/windows/osWindows";
import { useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { useSideInRail, WindowList, WindowSide } from "@/ui/workbench/wholeScreen";
import { useShownHere } from "@/ui/workbench/frame/shownHere";
import { popOutTab } from "@/ui/workbench/windows/tabTransfer";
import {
  useChangeDetailTarget,
  type ChangeDetail,
  type ChangeFileMeta,
  type ChangesStore,
  type FileDiff,
} from "./changesStore";
import { FileDiffBox, type DiffLayout, type SelectedCodeRange } from "./ChangeCodeView";
import {
  buildDiffLinePlacement,
  resolveChangeFilePath,
  type PlacedCodeThread,
} from "./changeCodeAnchors";
import { ChangeCommentsPanel, type ChangeCommentFocus } from "./ChangeCommentsPanel";
import {
  createDiffInstanceId,
  notifyDiffFileChanged,
  orderedFilesByDir,
  registerDiffViewer,
  toggleFileViewed,
  useViewedFiles,
  type DiffFileTarget,
} from "./changeDiffBridge";
import { ChangeFilesTree } from "./ChangeFilesTree";
import { useChangeCodeComments } from "./useChangeCodeComments";

export type ChangeDiffViewProps = Readonly<{
  store: ChangesStore;
  projectId: string;
  repoId: string;
  oid?: string | null;
  branch?: string | null;
  filePath: string;
  changeKey?: string | null;
  /** Optional already-loaded detail when embedded inside ChangeDetailView standalone fallback. */
  detail?: ChangeDetail | null;
  /** True when embedded inline beside ChangeDetailView without a workbench right-rail tab host. */
  standalone?: boolean;
  wide?: boolean;
  onToggleWide?: () => void;
  onFileChange?: (nextPath: string, nextTitle: string) => void;
  onClose?: () => void;
  commentsPort?: CommentsPort | null;
  commentDelivery?: CommentDelivery | null;
}>;

/** So far above and below what is seen the diffs are read ahead. */
const READ_AHEAD_PX = 900;
/** The name of a file stays at the top, this high at most. */
const STUCK_NAME_PX = 48;
/** The height a file will roughly take, so that the page hardly moves when its diff comes in. */
const roughHeight = ({ additions, deletions, binary }: ChangeFileMeta) =>
  binary ? 60 : Math.min(2400, 60 + ((additions ?? 0) + (deletions ?? 0)) * 22);

const DIFF_RAIL_HEADER: SurfaceHeaderDeclaration = { preferredRailShare: 0.5 };

type NotesAt = "right" | "below";
const NOTES_AT_KEY = "lens.changes.notesAt";
/** The comments stand beside the diff where there is room, unless the person moved them below. */
function readNotesAt(): NotesAt {
  try {
    return window.localStorage.getItem(NOTES_AT_KEY) === "below" ? "below" : "right";
  } catch {
    return "right";
  }
}

function fileBaseName(path: string): string {
  return path.split("/").at(-1) || path;
}

export function ChangeDiffView({
  store,
  projectId,
  repoId,
  oid = null,
  branch = null,
  filePath: initialFilePath,
  changeKey: initialChangeKey = null,
  detail: providedDetail = null,
  standalone = false,
  wide = false,
  onToggleWide,
  onFileChange,
  onClose,
  commentsPort: providedCommentsPort,
  commentDelivery: providedCommentDelivery,
}: ChangeDiffViewProps) {
  const [activePath, setActivePath] = useState(initialFilePath);
  const [layoutMode, setLayoutMode] = useState<DiffLayout>("unified");
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [commentFocus, setCommentFocus] = useState<ChangeCommentFocus | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const sideInRail = useSideInRail();
  const [notesAt, setNotesAt] = useState(readNotesAt);

  useSurfaceHeader(standalone ? null : DIFF_RAIL_HEADER);

  const instanceIdRef = useRef<string | null>(null);
  if (!instanceIdRef.current) {
    instanceIdRef.current = createDiffInstanceId();
  }
  const instanceId = instanceIdRef.current;

  useEffect(() => {
    if (initialFilePath && initialFilePath !== activePath && initialFilePath !== toldRef.current) {
      heldRef.current = initialFilePath;
      setUnfolded(initialFilePath);
      setActivePath(initialFilePath);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialFilePath]);

  const target = useMemo(
    () => (providedDetail ? null : branch ? { branch } : oid ? { oid } : null),
    [providedDetail, branch, oid],
  );
  const detailQuery = useChangeDetailTarget(store, projectId, repoId, target);
  const detail = providedDetail ?? detailQuery.detail;
  const effectiveChangeKey =
    detail?.changeKey ||
    initialChangeKey ||
    (branch ? `${repoId}:branch:${branch}` : oid ? `${repoId}:merge:${oid}` : "");

  const layoutPort = useLayoutPortOptional();
  const windowId = currentWindowId();
  const isPopout = isPopoutWindowId(windowId);

  const ownSurfaceId = useMemo(() => {
    if (standalone || !layoutPort) return null;
    const surfaces = Object.values(layoutPort.state.surfaces);
    const hit = surfaces.find(
      (s) =>
        s.kind === "extension" &&
        s.extensionId === "lens.activity" &&
        s.extensionSurfaceId === "change-diff",
    );
    return hit?.id ?? null;
  }, [standalone, layoutPort]);

  const isMaximized = Boolean(ownSurfaceId && layoutPort?.state.maximized?.surfaceId === ownSurfaceId);
  const effectiveWide = standalone ? wide : isMaximized;
  const canPopOutNow = Boolean(!standalone && !isPopout && ownSurfaceId && layoutPort && osWindowsAvailable());

  const viewedPaths = useViewedFiles(effectiveChangeKey);
  const orderedFiles = useMemo(() => orderedFilesByDir(detail?.files ?? []), [detail?.files]);
  const activeMeta = useMemo(
    () => orderedFiles.find((f) => f.path === activePath) ?? null,
    [orderedFiles, activePath],
  );
  const activeIndex = useMemo(
    () => orderedFiles.findIndex((f) => f.path === activePath),
    [orderedFiles, activePath],
  );
  /** All files under each other. One the change does not list (yet) stands alone. */
  const shownFiles = useMemo<readonly ChangeFileMeta[]>(() => {
    if (!activePath || orderedFiles.some((f) => f.path === activePath)) return orderedFiles;
    return [{
      path: activePath,
      name: fileBaseName(activePath),
      directory: activePath.includes("/") ? activePath.slice(0, activePath.lastIndexOf("/")) : "",
      oldPath: null,
      additions: null,
      deletions: null,
      binary: false,
      isTest: false,
    }];
  }, [orderedFiles, activePath]);

  const bodyRef = useRef<HTMLDivElement>(null);
  // A chosen file stays at the top, also while the diffs around it come in, until the person scrolls.
  const heldRef = useRef<string | null>(initialFilePath);
  // What this view itself told its tab comes back as a prop, and is no new choice.
  const toldRef = useRef<string | null>(null);
  // A viewed file is folded, unless it was just chosen.
  const [unfolded, setUnfolded] = useState<string | null>(initialFilePath);
  const [holdTick, setHoldTick] = useState(0);

  const selectFile = useCallback(
    (nextPath: string) => {
      if (!nextPath) return;
      heldRef.current = nextPath;
      setUnfolded(nextPath);
      setHoldTick((n) => n + 1);
      setActivePath(nextPath);
      setDrawerOpen(false);
      setCommentFocus(null);
      notifyDiffFileChanged(instanceId, effectiveChangeKey, nextPath);
      toldRef.current = nextPath;
      onFileChange?.(nextPath, fileBaseName(nextPath));
    },
    [instanceId, effectiveChangeKey, onFileChange],
  );

  const onSelectFileRef = useRef(selectFile);
  onSelectFileRef.current = selectFile;

  // Register this diff viewer with the cross-window bridge so pressing a file in the
  // left rail updates this tab/window in place and never opens a second one.
  useEffect(() => {
    if (!effectiveChangeKey) return;
    return registerDiffViewer({
      instanceId,
      changeKey: effectiveChangeKey,
      windowId,
      isPopout,
      filePath: activePath,
      onSelectFile: (incoming: DiffFileTarget) => {
        if (incoming.filePath) {
          onSelectFileRef.current(incoming.filePath);
        }
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instanceId, effectiveChangeKey, windowId, isPopout]);

  useEffect(() => {
    if (effectiveChangeKey && activePath) {
      notifyDiffFileChanged(instanceId, effectiveChangeKey, activePath);
    }
  }, [instanceId, effectiveChangeKey, activePath]);

  // The diffs, read as they come near. Keyed by baseOid and headOid so new commits or moved bases never show stale code.
  const baseOid = detail ? (detail.baseOid ?? null) : undefined;
  const headOid = detail?.headOid ?? oid ?? null;
  const readKey = `${projectId}|${repoId}|${oid ?? ""}|${branch ?? ""}|${baseOid === undefined ? "" : (baseOid ?? "root")}|${headOid ?? ""}`;
  const [read, setRead] = useState<Readonly<{ key: string; files: ReadonlyMap<string, FileDiff>; errors: ReadonlyMap<string, string> }>>(
    { key: "", files: new Map(), errors: new Map() },
  );
  const filesByPath = useMemo<ReadonlyMap<string, FileDiff>>(() => (read.key === readKey ? read.files : new Map()), [read, readKey]);
  const askedRef = useRef<{ key: string; paths: Set<string> }>({ key: "", paths: new Set() });
  const readFile = useCallback(
    (meta: ChangeFileMeta) => {
      if (!projectId || !repoId || !meta.path) return;
      if (askedRef.current.key !== readKey) askedRef.current = { key: readKey, paths: new Set() };
      const asked = askedRef.current;
      if (asked.paths.has(meta.path)) return;
      asked.paths.add(meta.path);
      const put = (file: FileDiff | null, error: string | null) => {
        if (askedRef.current !== asked) return;
        setRead((was) => {
          const files = new Map(was.key === readKey ? was.files : []);
          const errors = new Map(was.key === readKey ? was.errors : []);
          if (file) files.set(meta.path, file);
          if (error) errors.set(meta.path, error);
          else errors.delete(meta.path);
          return { key: readKey, files, errors };
        });
      };
      if (meta.binary) {
        const { path, name, directory, isTest } = meta;
        put({ path, name, directory, isTest, binary: true, hunks: [], movedLines: 0, truncated: false }, null);
        return;
      }
      store
        .readDiff(projectId, repoId, {
          ...(oid ? { oid } : {}),
          ...(branch ? { branch } : {}),
          ...(baseOid !== undefined ? { baseOid } : {}),
          ...(headOid ? { headOid } : {}),
          path: meta.path,
        })
        .then((res) => put(res.files.find((f) => f.path === meta.path) ?? res.files[0] ?? null, null))
        .catch((err: unknown) => {
          asked.paths.delete(meta.path);
          put(null, err instanceof Error ? err.message : "Could not read diff.");
        });
    },
    [store, projectId, repoId, oid, branch, baseOid, headOid, readKey],
  );

  useEffect(() => {
    const active = shownFiles.find((f) => f.path === activePath);
    if (active) readFile(active);
  }, [shownFiles, activePath, readFile]);
  useEffect(() => {
    const body = bodyRef.current;
    if (!body || typeof IntersectionObserver === "undefined") return;
    const metas = new Map(shownFiles.map((f) => [f.path, f]));
    const near = new IntersectionObserver((entries) => {
      for (const { isIntersecting, target: box } of entries) {
        const meta = isIntersecting ? metas.get((box as HTMLElement).dataset.diffFile ?? "") : undefined;
        if (!meta) continue;
        near.unobserve(box);
        readFile(meta);
      }
    }, { root: body, rootMargin: `${READ_AHEAD_PX}px 0px` });
    for (const box of body.querySelectorAll("[data-diff-file]")) near.observe(box);
    return () => near.disconnect();
  }, [shownFiles, readFile]);

  // The chosen file at the top.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const held = heldRef.current;
    if (!body || !held) return;
    const box = [...body.querySelectorAll<HTMLElement>("[data-diff-file]")].find((el) => el.dataset.diffFile === held);
    if (box) body.scrollTop += box.getBoundingClientRect().top - body.getBoundingClientRect().top;
  }, [shownFiles, filesByPath, holdTick, activePath, layoutMode]);

  // While the person scrolls, the file at the top is the active one, here and in the list at the left.
  const letGo = useCallback(() => {
    heldRef.current = null;
  }, []);
  const handleScroll = useCallback(() => {
    const body = bodyRef.current;
    if (!body || heldRef.current) return;
    const boxes = [...body.querySelectorAll<HTMLElement>("[data-diff-file]")];
    const top = body.getBoundingClientRect().top + STUCK_NAME_PX;
    const atEnd = body.scrollTop > 0 && body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
    const current = atEnd ? boxes.at(-1) : boxes.filter((el) => el.getBoundingClientRect().top <= top).at(-1) ?? boxes[0];
    if (current?.dataset.diffFile) setActivePath(current.dataset.diffFile);
  }, []);
  // The tab takes the name of the file once the scrolling has come to rest.
  const restRef = useRef(() => {});
  restRef.current = () => {
    if (heldRef.current || activePath === initialFilePath) return;
    toldRef.current = activePath;
    onFileChange?.(activePath, fileBaseName(activePath));
  };
  useEffect(() => {
    const body = bodyRef.current;
    const rest = () => restRef.current();
    body?.addEventListener("scrollend", rest);
    return () => body?.removeEventListener("scrollend", rest);
  }, []);

  const commentTarget = useMemo(() => {
    if (!detail || !shownFiles.length) return null;
    return {
      repoPath: detail.repoPath,
      files: shownFiles,
      oid: detail.oid,
      headOid: detail.headOid,
      branchTipOid: detail.branchTipOid,
      branch: detail.branch,
      commitOids: detail.commitOids,
      startedAt: detail.startedAt,
      beganAt: detail.beganAt,
    };
  }, [detail, shownFiles]);

  const runtimeCommentsPort = useRuntimeCommentsPort();
  const commentsPort = providedCommentsPort === undefined ? runtimeCommentsPort : providedCommentsPort;
  const primaryMakerId = detail?.agents?.[0]?.id ?? null;
  const runtimeDelivery = useProjectCommentDelivery({
    projectId: providedCommentDelivery === undefined ? projectId : null,
    assigneeId: primaryMakerId,
  });
  const commentDelivery =
    providedCommentDelivery === undefined ? runtimeDelivery : providedCommentDelivery;

  const codeComments = useChangeCodeComments(
    commentsPort,
    projectId,
    commentTarget,
    filesByPath,
  );
  const canCommentCode = Boolean(commentsPort && detail?.repoPath);

  const selectedRange = useMemo<SelectedCodeRange | null>(() => {
    if (!commentsOpen || !commentFocus) return null;
    if (commentFocus.kind === "new") {
      return {
        relPath: commentFocus.relPath,
        startLine: commentFocus.placement.startLine,
        endLine: commentFocus.placement.endLine,
      };
    }
    return {
      relPath: commentFocus.relPath,
      startLine: commentFocus.line,
      endLine: commentFocus.endLine,
    };
  }, [commentsOpen, commentFocus]);

  // The marked line stays where it is on the screen while the comments take their room.
  const markedRef = useRef<{ row: HTMLElement; top: number } | null>(null);
  const holdLine = useCallback((path: string, line: number) => {
    const box = [...(bodyRef.current?.querySelectorAll<HTMLElement>("[data-diff-file]") ?? [])].find((el) => el.dataset.diffFile === path);
    const row = box?.querySelector<HTMLElement>(`[data-line-number="${line}"]`);
    markedRef.current = row ? { row, top: row.getBoundingClientRect().top } : null;
  }, []);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const marked = markedRef.current;
    markedRef.current = null;
    if (!body || !marked) return;
    body.scrollTop += marked.row.getBoundingClientRect().top - marked.top;
    const under = marked.row.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom;
    if (under > 0) body.scrollTop += under + 24;
  }, [commentsOpen, notesAt]);
  /** Without a line that was just marked, the first one that is seen keeps its place. */
  const holdView = useCallback(() => {
    const body = bodyRef.current;
    if (!body) return;
    const from = body.getBoundingClientRect().top + STUCK_NAME_PX;
    const row = [...body.querySelectorAll<HTMLElement>("[data-line-number]")].find((el) => el.getBoundingClientRect().top >= from);
    markedRef.current = row ? { row, top: row.getBoundingClientRect().top } : null;
  }, []);
  const closeComments = useCallback(() => {
    holdView();
    setCommentsOpen(false);
    setCommentFocus(null);
  }, [holdView]);
  const moveNotes = useCallback(() => {
    const to: NotesAt = notesAt === "right" ? "below" : "right";
    if (commentFocus?.kind === "new") holdLine(commentFocus.relPath, commentFocus.placement.endLine);
    else holdView();
    setNotesAt(to);
    try {
      window.localStorage.setItem(NOTES_AT_KEY, to);
    } catch {
      // It then holds for this view alone.
    }
  }, [notesAt, commentFocus, holdLine, holdView]);

  const handleStartLineComment = useCallback(
    (file: FileDiff, startLine: number, endLine: number) => {
      if (!detail?.repoPath) return;
      const absPath = resolveChangeFilePath(detail.repoPath, file.path);
      if (!absPath) return;
      const revision = detail.headOid
        ? { commit: detail.headOid, ...(detail.branch ? { branch: detail.branch } : {}) }
        : undefined;
      const { placement, refusal } = buildDiffLinePlacement(file, startLine, endLine, revision);
      setCommentFocus({
        kind: "new",
        relPath: file.path,
        absPath,
        placement: placement ?? {
          startLine: Math.min(startLine, endLine),
          endLine: Math.max(startLine, endLine),
          block: "code",
          anchor: "",
          ...(revision ? { revision } : {}),
        },
        refusal,
        token: {},
      });
      if (!commentsOpen) holdLine(file.path, endLine);
      setCommentsOpen(true);
    },
    [detail?.repoPath, detail?.headOid, detail?.branch, commentsOpen, holdLine],
  );

  const handleSelectThread = useCallback((item: PlacedCodeThread) => {
    setCommentFocus({
      kind: "thread",
      relPath: item.relPath,
      absPath: item.absPath,
      threadAlias: item.thread.alias,
      placementNote: item.note,
      line: item.line,
      endLine: item.endLine,
      quote: item.quote,
      token: {},
    });
    setCommentsOpen(true);
  }, []);

  const handleThreadStarted = useCallback(
    (relPath: string, threadAlias: string) => {
      codeComments.refreshFile(relPath);
      setCommentFocus((prev) =>
        prev && prev.relPath === relPath && prev.kind === "new"
          ? {
              kind: "thread",
              relPath: prev.relPath,
              absPath: prev.absPath,
              threadAlias,
              placementNote: null,
              line: prev.placement.startLine,
              endLine: prev.placement.endLine,
              quote: prev.placement.anchor,
              token: {},
            }
          : prev,
      );
    },
    [codeComments],
  );

  const handleToggleWide = useCallback(() => {
    if (standalone) {
      onToggleWide?.();
      return;
    }
    if (!layoutPort || !ownSurfaceId) return;
    if (isMaximized) layoutPort.restoreMaximizedSurface();
    else layoutPort.maximizeSurface(ownSurfaceId);
  }, [standalone, onToggleWide, layoutPort, ownSurfaceId, isMaximized]);

  const handlePopOut = useCallback(() => {
    if (!layoutPort || !ownSurfaceId) return;
    if (isMaximized) layoutPort.restoreMaximizedSurface();
    void popOutTab(layoutPort, ownSurfaceId);
  }, [layoutPort, ownSurfaceId, isMaximized]);

  useShownHere(standalone || !detail ? null : {
    words: "this diff",
    text: `${activePath} in "${detail.title}", ${detail.branch ? `branch ${detail.branch} at ` : "commit "}${detail.shortOid}`,
    agent: detail.agents[0]?.id || detail.agents[0]?.name,
  });
  const toggleViewed = useCallback(
    (path: string) => {
      setUnfolded(null);
      toggleFileViewed(effectiveChangeKey, path);
    },
    [effectiveChangeKey],
  );
  const isViewed = viewedPaths.has(activePath);
  const prevFile = activeIndex > 0 ? orderedFiles[activeIndex - 1] : null;
  const nextFile =
    activeIndex >= 0 && activeIndex < orderedFiles.length - 1
      ? orderedFiles[activeIndex + 1]
      : null;

  const displayName = activeMeta?.name ?? fileBaseName(activePath);
  const totals = useMemo(() => orderedFiles.reduce(
    (sum, file) => ({ additions: sum.additions + (file.additions ?? 0), deletions: sum.deletions + (file.deletions ?? 0) }),
    { additions: 0, deletions: 0 },
  ), [orderedFiles]);

  return (
    <section
      className={`chg-dfp${commentsOpen ? " has-comments" : ""}${isPopout ? " is-popout" : ""}`}
      aria-label="Diff"
      data-change-key={effectiveChangeKey}
      data-diff-path={activePath}
    >
      {standalone ? (
        <header className="chg-rrt">
          <button
            type="button"
            className="chg-ic chg-fb0"
            aria-label="Changed files"
            title="Changed files"
            onClick={() => setDrawerOpen((was) => !was)}
          >
            <PanelLeft className="chg-ico" aria-hidden="true" />
          </button>
          <span className="chg-rrt-tab">
            <GitMerge className="chg-ico" aria-hidden="true" />
            <b title={activePath}>{displayName}</b>
            {onClose ? (
              <button
                type="button"
                className="chg-rrt-x"
                aria-label="Close the diff"
                title="Close the diff"
                onClick={onClose}
              >
                <X className="chg-ico" aria-hidden="true" />
              </button>
            ) : null}
          </span>
          {onToggleWide ? (
            <button
              type="button"
              className="chg-ic chg-rrt-wide"
              aria-pressed={effectiveWide}
              aria-label={effectiveWide ? "Back beside the change" : "Wider"}
              title={effectiveWide ? "Back beside the change" : "Wider"}
              onClick={handleToggleWide}
            >
              {effectiveWide ? (
                <Minimize2 className="chg-ico" aria-hidden="true" />
              ) : (
                <Maximize2 className="chg-ico" aria-hidden="true" />
              )}
            </button>
          ) : null}
        </header>
      ) : null}

      <div className="chg-dfh">
        {!standalone && !sideInRail && orderedFiles.length > 0 ? (
          <button
            type="button"
            className={`chg-ic chg-df-files${isPopout ? " is-always" : ""}`}
            aria-label="Changed files"
            title="Changed files"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen((was) => !was)}
          >
            <PanelLeft className="chg-ico" aria-hidden="true" />
          </button>
        ) : null}
        <small className="chg-dfh-dir">
          {orderedFiles.length ? `${orderedFiles.length} ${orderedFiles.length === 1 ? "file" : "files"}` : displayName}
        </small>
        {totals.additions > 0 || totals.deletions > 0 ? (
          <span className="chg-pmx">
            {totals.additions > 0 ? <b>+{totals.additions}</b> : null}
            {totals.deletions > 0 ? <u>−{totals.deletions}</u> : null}
          </span>
        ) : null}
        <div className="chg-seg" role="group" aria-label="Diff view">
          <button
            type="button"
            aria-pressed={layoutMode === "unified"}
            onClick={() => setLayoutMode("unified")}
          >
            Unified
          </button>
          <button
            type="button"
            aria-pressed={layoutMode === "split"}
            onClick={() => setLayoutMode("split")}
          >
            Split
          </button>
        </div>
        {commentsPort ? (
          <button
            type="button"
            className={`chg-ic chg-df-cb${commentsOpen ? " is-on" : ""}`}
            aria-pressed={commentsOpen}
            aria-label={
              codeComments.openChangeCount > 0
                ? `Comments on this change, ${codeComments.openChangeCount}`
                : "Comments on this change"
            }
            title="Comments"
            onClick={() => {
              if (commentsOpen) return closeComments();
              holdView();
              setCommentsOpen(true);
            }}
          >
            <MessageSquare className="chg-ico" aria-hidden="true" />
            {codeComments.openChangeCount > 0 ? <span>{codeComments.openChangeCount}</span> : null}
          </button>
        ) : null}
        {!standalone && !isPopout && ownSurfaceId ? (
          <button
            type="button"
            className="chg-ic chg-df-wide"
            aria-pressed={effectiveWide}
            aria-label={effectiveWide ? "Back beside the change" : "Wider"}
            title={effectiveWide ? "Back beside the change" : "Wider"}
            onClick={handleToggleWide}
          >
            {effectiveWide ? (
              <Minimize2 className="chg-ico" aria-hidden="true" />
            ) : (
              <Maximize2 className="chg-ico" aria-hidden="true" />
            )}
          </button>
        ) : null}
        {canPopOutNow ? (
          <button
            type="button"
            className="chg-ic chg-df-pop"
            aria-label="Open diff in a separate window"
            title="Open in a separate window"
            onClick={handlePopOut}
          >
            <ArrowUpRight className="chg-ico" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="chg-dfm">
        <div className="chg-dfm-in" data-notes={notesAt}>
          <div
            className="chg-dfb"
            ref={bodyRef}
            onScroll={handleScroll}
            onWheel={letGo}
            onTouchMove={letGo}
            onPointerDown={letGo}
            onKeyDown={letGo}
          >
            {shownFiles.map((meta) => {
              const loaded = filesByPath.get(meta.path);
              const error = read.key === readKey ? read.errors.get(meta.path) : undefined;
              return (
                <div key={meta.path} data-diff-file={meta.path} style={loaded || error ? undefined : { minHeight: roughHeight(meta) }}>
                  {loaded ? (
                    <FileDiffBox
                      file={loaded}
                      boxId={meta.path}
                      folded={viewedPaths.has(meta.path) && unfolded !== meta.path}
                      onToggleFold={toggleViewed}
                      layout={layoutMode}
                      additions={meta.additions}
                      deletions={meta.deletions}
                      comments={codeComments.byRelPath.get(meta.path) ?? null}
                      selectedRange={selectedRange}
                      canComment={canCommentCode}
                      onStartLineComment={handleStartLineComment}
                      onSelectThread={handleSelectThread}
                    />
                  ) : (
                    <section className="chg-fb" data-file-path={meta.path}>
                      <header>
                        <b title={meta.path}>{meta.name}</b>
                        {meta.directory ? <span className="chg-fb-dir" title={meta.path}><bdi>{meta.directory}</bdi></span> : null}
                      </header>
                      {error ? (
                        <div className="chg-fb-empty" role="alert">
                          <span>{error}</span>{" "}
                          <button type="button" className="chg-btn chg-btn-sm" onClick={() => readFile(meta)}>
                            Try again
                          </button>
                        </div>
                      ) : meta.path === activePath ? (
                        <div className="chg-fb-empty"><PageComing shape="code" label="Reading diff…" /></div>
                      ) : null}
                    </section>
                  )}
                </div>
              );
            })}
            {!shownFiles.length ? (
              <div className="chg-fb-empty">Select a changed file to inspect its diff.</div>
            ) : null}
            {detail?.filesTruncated ? <p className="chg-fb-empty">Not all changed files are shown.</p> : null}
          </div>

          {commentsOpen && commentsPort ? (
            <WindowSide id="comments" label="Comments" badge={codeComments.openChangeCount || null} className="chg-dfm-in" asked={commentFocus}>
              <div className="chg-df-panel">
                <ChangeCommentsPanel
                  projectId={projectId}
                  commentsPort={commentsPort}
                  delivery={commentDelivery}
                  changeThreads={codeComments.changeThreads}
                  otherThreads={codeComments.otherThreads}
                  focus={commentFocus}
                  error={codeComments.error}
                  onSelectThread={handleSelectThread}
                  onClearFocus={() => setCommentFocus(null)}
                  onClose={closeComments}
                  onThreadStarted={handleThreadStarted}
                  dock={sideInRail ? undefined : { at: notesAt, onMove: moveNotes }}
                />
              </div>
            </WindowSide>
          ) : null}
        </div>
      </div>

      <footer className="chg-dff">
        <button
          type="button"
          className="chg-fold"
          aria-pressed={isViewed}
          aria-label="Viewed"
          title={isViewed ? "Viewed" : "Mark as viewed"}
          onClick={() => toggleViewed(activePath)}
        >
          {isViewed ? <Check className="chg-ico" aria-hidden="true" /> : null}
        </button>
        <span>Viewed</span>
        {orderedFiles.length > 0 && activeIndex >= 0 ? (
          <small>
            {activeIndex + 1} of {orderedFiles.length}
          </small>
        ) : (
          <small />
        )}
        <button
          type="button"
          className="chg-ic"
          disabled={!prevFile}
          aria-label="Previous file"
          title="Previous file"
          onClick={() => prevFile && selectFile(prevFile.path)}
        >
          <ArrowLeft className="chg-ico" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="chg-ic"
          disabled={!nextFile}
          aria-label="Next file"
          title="Next file"
          onClick={() => nextFile && selectFile(nextFile.path)}
        >
          <ArrowRight className="chg-ico" aria-hidden="true" />
        </button>
      </footer>

      {sideInRail && orderedFiles.length > 0 ? (
        <WindowList kind="files" label="Files">
          <ChangeFilesTree files={orderedFiles} activePath={activePath} viewedPaths={viewedPaths} onSelectFile={selectFile} />
        </WindowList>
      ) : null}
      {drawerOpen && !sideInRail && orderedFiles.length > 0 ? (
        <div
          className="chg-drawer-wrap"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setDrawerOpen(false);
          }}
        >
          <div className="chg-drawer-sheet">
            <ChangeFilesTree
              files={orderedFiles}
              activePath={activePath}
              viewedPaths={viewedPaths}
              onSelectFile={selectFile}
              onBack={() => setDrawerOpen(false)}
              backLabel="Close changed files"
            />
          </div>
        </div>
      ) : null}
    </section>
  );
}
