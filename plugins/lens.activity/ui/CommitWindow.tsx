import { PageComing } from "@/ui/design/patterns/layout";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ColumnMotion } from "@/ui/design/motion/ColumnMotion";
import { ArrowLeft, Check, ChevronRight, Copy, GitMerge, PanelRightOpen, X } from "lucide-react";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { bindModalEscapeDismissal, isTopModalLayer } from "@/ui/workbench/overlays/escapeCoordinator";
import { FileDiffBox, type SelectedCodeRange } from "./ChangeCodeView";
import { ChangeCommentsPanel, type ChangeCommentFocus } from "./ChangeCommentsPanel";
import {
  buildDiffLinePlacement,
  resolveChangeFilePath,
  type PlacedCodeThread,
} from "./changeCodeAnchors";
import { MakerFaces, makerNames, ticketTone } from "./changesParts";
import type {
  ChangesStore,
  CommitPartOf,
  CommitWindowDetail,
  FileDiff,
} from "./changesStore";
import { useChangeCodeComments, type CodeCommentsTarget } from "./useChangeCodeComments";
import { ago } from "./words";

export type CommitWindowEntry = Readonly<{
  oid: string;
  prefix?: string;
  subject?: string;
  repo?: string;
  resource_id?: string;
}>;

export type CommitWindowProps = Readonly<{
  store: ChangesStore;
  projectId: string;
  target: { sha: string; repo?: string | null; projectId?: string | null };
  commits?: readonly CommitWindowEntry[];
  overlayId?: string;
  close: (options?: { restoreFocus?: boolean }) => void;
  open?: ((target: string, from?: Element | null) => boolean) | null;
  onOpenChange: (projectId: string, partOf: CommitPartOf) => void;
  /** Opens the commit as a diff that stays, in the rail at the right. */
  onOpenDiff?: (commit: CommitWindowDetail) => void;
  commentsPort?: CommentsPort | null;
  commentDelivery?: CommentDelivery | null;
}>;

function exactDateTitle(ms: number): string {
  if (!ms) return "";
  return new Date(ms).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function shortShaOf(oid: string): string {
  return oid.slice(0, 8);
}

export function CommitWindow({
  store,
  projectId,
  target,
  commits,
  overlayId,
  close,
  open,
  onOpenChange,
  onOpenDiff,
  commentsPort: providedCommentsPort,
  commentDelivery: providedCommentDelivery,
}: CommitWindowProps) {
  const runtimeCommentsPort = useRuntimeCommentsPort();
  const commentsPort = providedCommentsPort === undefined ? runtimeCommentsPort : providedCommentsPort;
  const runtimeCommentDelivery = useProjectCommentDelivery({
    projectId: providedCommentDelivery === undefined ? projectId : null,
  });
  const commentDelivery =
    providedCommentDelivery === undefined ? runtimeCommentDelivery : providedCommentDelivery;
  const multiList = commits && commits.length > 1 ? commits : null;
  const [selectedCommit, setSelectedCommit] = useState<CommitWindowEntry | null>(() => {
    if (multiList) return null;
    if (commits && commits.length === 1) return commits[0]!;
    return { oid: target.sha, ...(target.repo ? { repo: target.repo } : {}) };
  });

  const activeOid = selectedCommit?.oid ?? null;
  const activeRepoId = selectedCommit?.resource_id ?? null;
  const activeRepoLabel = selectedCommit?.repo ?? target.repo ?? null;

  const [detail, setDetail] = useState<CommitWindowDetail | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "missing" | "error">(() =>
    activeOid ? "loading" : "idle",
  );
  const [errorText, setErrorText] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  const [extraDiffs, setExtraDiffs] = useState<ReadonlyMap<string, FileDiff>>(() => new Map());
  const [loadingPath, setLoadingPath] = useState<string | null>(null);
  const [foldedPaths, setFoldedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [activeNavPath, setActiveNavPath] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Shared Lens CommentThreads column beside the code.
  const [commentsOpen, setCommentsOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [commentFocus, setCommentFocus] = useState<ChangeCommentFocus | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const filesScrollRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Escape closes comments column first, else returns to multi-commit list or closes modal.
  useEffect(() => {
    return bindModalEscapeDismissal(() => {
      if (overlayId && !isTopModalLayer(overlayId)) return false;
      if (commentsOpen || commentFocus) {
        setCommentsOpen(false);
        setCommentFocus(null);
        return true;
      }
      if (multiList && selectedCommit) {
        setSelectedCommit(null);
        return true;
      }
      close();
      return true;
    });
  }, [overlayId, commentsOpen, commentFocus, multiList, selectedCommit, close]);

  useEffect(() => {
    if (!activeOid) {
      setDetail(null);
      setStatus("idle");
      setErrorText(null);
      return;
    }
    if (!projectId) {
      setDetail(null);
      setStatus("missing");
      setErrorText(null);
      return;
    }
    let alive = true;
    setStatus("loading");
    setErrorText(null);
    setDetail(null);
    setExtraDiffs(new Map());
    setCommentsOpen(false);
    setCommentFocus(null);

    void store
      .readCommitDetail(projectId, activeOid, {
        repoId: activeRepoId,
        repo: activeRepoLabel,
      })
      .then((loaded) => {
        if (!alive) return;
        setDetail(loaded);
        setStatus("ready");
        // Several files: tests start folded; a single-file commit stays open even if it is a test.
        const initialFolded = new Set<string>();
        if (loaded.files.length > 1) {
          for (const f of loaded.files) {
            if (f.isTest) initialFolded.add(f.path);
          }
        }
        setFoldedPaths(initialFolded);
        setActiveNavPath(loaded.files[0]?.path ?? null);
      })
      .catch((err) => {
        if (!alive) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found|unavailable|unknown commit/i.test(msg)) {
          setStatus("missing");
          setErrorText(msg);
        } else {
          setStatus("error");
          setErrorText(msg || "Could not load changes from the linked repository.");
        }
      });
    return () => {
      alive = false;
    };
  }, [store, projectId, activeOid, activeRepoId, activeRepoLabel, retryTick]);

  const filesByPath = useMemo(() => {
    const map = new Map<string, FileDiff>();
    for (const d of detail?.diffs ?? []) map.set(d.path, d);
    for (const [k, v] of extraDiffs) map.set(k, v);
    return map;
  }, [detail?.diffs, extraDiffs]);

  const commentTarget = useMemo<CodeCommentsTarget | null>(() => {
    if (!detail) return null;
    return {
      repoPath: detail.repoPath,
      files: detail.files,
      oid: detail.oid,
      headOid: detail.oid,
      branchTipOid: detail.oid,
      branch: detail.partOf?.branch ?? null,
      commitOids: [detail.oid],
      startedAt: detail.committedAt,
      beganAt: detail.committedAt,
    };
  }, [detail]);

  const codeComments = useChangeCodeComments(commentsPort, projectId, commentTarget, filesByPath);

  const toggleFold = useCallback((path: string) => {
    setFoldedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const loadFileDiff = useCallback(
    async (path: string) => {
      if (!detail || filesByPath.has(path) || loadingPath === path) return;
      setLoadingPath(path);
      try {
        const res = await store.readDiff(projectId, detail.repoId, {
          oid: detail.oid,
          path,
        });
        const found = res.files[0];
        if (found) {
          setExtraDiffs((prev) => {
            const next = new Map(prev);
            next.set(found.path, found);
            return next;
          });
        }
      } finally {
        setLoadingPath((cur) => (cur === path ? null : cur));
      }
    },
    [detail, filesByPath, loadingPath, projectId, store],
  );

  const jumpToFile = useCallback(
    (path: string) => {
      setActiveNavPath(path);
      setFoldedPaths((prev) => {
        if (!prev.has(path)) return prev;
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
      if (!filesByPath.has(path)) {
        void loadFileDiff(path);
      }
      const container = filesScrollRef.current;
      if (!container) return;
      const escaped =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(path)
          : path.replace(/"/g, '\\"');
      const targetEl = container.querySelector<HTMLElement>(`[data-file-path="${escaped}"]`);
      if (targetEl) targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    [filesByPath, loadFileDiff],
  );

  const handleCopySha = useCallback(() => {
    const full = detail?.oid ?? activeOid ?? target.sha;
    if (!full) return;
    void navigator.clipboard?.writeText(full).catch(() => {});
    setCopied(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1400);
  }, [detail?.oid, activeOid, target.sha]);

  const handleStartLineComment = useCallback(
    (file: FileDiff, startLine: number, endLine: number) => {
      if (!detail || !commentsPort) return;
      const absPath = resolveChangeFilePath(detail.repoPath, file.path);
      if (!absPath) return;
      const revision = {
        commit: detail.oid,
        ...(detail.partOf?.branch ? { branch: detail.partOf.branch } : {}),
      };
      const { placement, refusal } = buildDiffLinePlacement(file, startLine, endLine, revision);
      if (!placement) return;
      setCommentFocus({
        kind: "new",
        relPath: file.path,
        absPath,
        placement,
        refusal,
        token: {},
      });
      setCommentsOpen(true);
    },
    [detail, commentsPort],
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
      const absPath = resolveChangeFilePath(detail?.repoPath, relPath);
      const startLine = commentFocus?.kind === "new" ? commentFocus.placement.startLine : 1;
      const endLine = commentFocus?.kind === "new" ? commentFocus.placement.endLine : 1;
      const quote = commentFocus?.kind === "new" ? commentFocus.placement.anchor : "";
      if (absPath) {
        setCommentFocus({
          kind: "thread",
          relPath,
          absPath,
          threadAlias,
          placementNote: null,
          line: startLine,
          endLine,
          quote,
          token: {},
        });
      }
      codeComments.refreshFile(relPath);
    },
    [detail?.repoPath, commentFocus, codeComments],
  );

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

  const maxFileChanges = useMemo(() => {
    let max = 1;
    for (const f of detail?.files ?? []) {
      const sum = (f.additions ?? 0) + (f.deletions ?? 0);
      if (sum > max) max = sum;
    }
    return max;
  }, [detail?.files]);

  const isMultiFile = (detail?.files.length ?? 0) > 1;
  const showCommentsColumn = Boolean(commentsOpen && commentsPort && detail);
  const dialogLabel =
    multiList && !selectedCommit
      ? `${multiList.length} referenced commits`
      : detail?.title || `Commit ${shortShaOf(activeOid ?? target.sha)}`;

  return (
    <div
      ref={dialogRef}
      className={`cwin${isMultiFile ? " is-many" : ""}${showCommentsColumn ? " is-withp" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={dialogLabel}
      tabIndex={-1}
    >
      {multiList && !selectedCommit ? (
        <>
          <header className="cwin-top">
            <div className="cwin-top-main">
              <h1>{multiList.length} referenced commits</h1>
            </div>
            <button
              type="button"
              className="cwin-x"
              aria-label="Close"
              title="Close (Esc)"
              onClick={() => close()}
            >
              <X className="cwin-ico" aria-hidden="true" />
            </button>
          </header>
          <div className="cwin-picker" role="list" aria-label="Commits">
            {multiList.map((entry) => (
              <button
                key={entry.oid}
                type="button"
                className="cwin-picker-row"
                onClick={() => setSelectedCommit(entry)}
              >
                <span className="cwin-picker-subj">{entry.subject || shortShaOf(entry.oid)}</span>
                <code className="cwin-picker-sha">{entry.prefix || shortShaOf(entry.oid)}</code>
                <ChevronRight className="cwin-ico-sm" aria-hidden="true" />
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          <header className="cwin-top">
            <div className="cwin-top-main">
              {multiList ? (
                <button
                  type="button"
                  className="cwin-back"
                  onClick={() => setSelectedCommit(null)}
                >
                  <ArrowLeft className="cwin-ico-xs" aria-hidden="true" />
                  <span>All {multiList.length} commits</span>
                </button>
              ) : null}
              <h1>
                {detail?.title ??
                  selectedCommit?.subject ??
                  `Commit ${shortShaOf(activeOid ?? target.sha)}`}
              </h1>
              {detail ? (
                <div className="cwin-meta">
                  {detail.agents.length > 0 ? (
                    <span className="cwin-maker">
                      <MakerFaces agents={detail.agents} makers={detail.makers} max={2} />
                      <span className="cwin-who">{makerNames(detail.makers)}</span>
                    </span>
                  ) : null}
                  {detail.committedAt ? (
                    <span title={exactDateTitle(detail.committedAt)}>{ago(detail.committedAt)}</span>
                  ) : null}
                  {detail.tickets.map((tk) => (
                    <button
                      key={tk.ref}
                      type="button"
                      className="cwin-tk"
                      title={`Open ${tk.ref}${tk.title ? `: ${tk.title}` : ""}`}
                      onClick={(event) => {
                        if (open) {
                          close({ restoreFocus: false });
                          open(tk.ref, event.currentTarget);
                        }
                      }}
                    >
                      <i className="cwin-ring" data-tone={ticketTone(tk.status)} aria-hidden="true" />
                      <span>{tk.ref}</span>
                    </button>
                  ))}
                  <button
                    type="button"
                    className="cwin-sha"
                    data-full={detail.oid}
                    title={copied ? "Copied full commit number" : "Copy the full number"}
                    aria-label={copied ? "Copied" : `Copy full commit number ${detail.shortOid}`}
                    onClick={handleCopySha}
                  >
                    <span>{copied ? "Copied" : detail.shortOid}</span>
                    {copied ? (
                      <Check className="cwin-ico-xs" aria-hidden="true" />
                    ) : (
                      <Copy className="cwin-ico-xs" aria-hidden="true" />
                    )}
                  </button>
                </div>
              ) : null}
            </div>
            {detail && detail.files.length > 0 && onOpenDiff ? (
              <button
                type="button"
                className="cwin-x"
                aria-label="Open diff"
                title="Open diff"
                onClick={() => {
                  close({ restoreFocus: false });
                  onOpenDiff(detail);
                }}
              >
                <PanelRightOpen className="cwin-ico" aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              className="cwin-x"
              aria-label="Close"
              title="Close (Esc)"
              onClick={() => close()}
            >
              <X className="cwin-ico" aria-hidden="true" />
            </button>
          </header>

          {detail?.partOf ? (
            <button
              type="button"
              className="cwin-part"
              onClick={() => {
                close({ restoreFocus: false });
                onOpenChange(detail.projectId, detail.partOf!);
              }}
            >
              <GitMerge className="cwin-ico" aria-hidden="true" />
              <span>
                Part of <b>{detail.partOf.title}</b>
              </span>
              {detail.partOf.inYourLens !== null ? (
                <em>{detail.partOf.inYourLens ? "Released" : "Not released yet"}</em>
              ) : null}
              <ChevronRight className="cwin-ico-sm" aria-hidden="true" />
            </button>
          ) : null}

          <div ref={bodyRef} className={`cwin-body${showCommentsColumn ? " is-withp" : ""}`}>
            {status === "loading" ? (
              <div className="cwin-state"><PageComing shape="code" label="Reading changes…" /></div>
            ) : status === "missing" ? (
              <div className="cwin-state">
                {!projectId ? (
                  <p>
                    No project context for commit {shortShaOf(activeOid ?? target.sha)}. Use a
                    project commit link to open it anywhere.
                  </p>
                ) : (
                  <p>
                    Commit {shortShaOf(activeOid ?? target.sha)} was not found in this project&apos;s
                    linked repositories.
                  </p>
                )}
              </div>
            ) : status === "error" ? (
              <div className="cwin-state" role="alert">
                <p>{errorText || "Could not load changes from the linked repository."}</p>
                <button
                  type="button"
                  className="cwin-retry"
                  onClick={() => setRetryTick((n) => n + 1)}
                >
                  Retry
                </button>
              </div>
            ) : detail ? (
              <>
                {isMultiFile ? (
                  <nav className="cwin-nav" aria-label="Changed files">
                    <div className="cwin-sum">
                      <span>{detail.files.length} files</span>
                      {detail.additions > 0 || detail.deletions > 0 ? (
                        <span className="cwin-cnt">
                          {detail.additions > 0 ? <b className="cwin-add">+{detail.additions}</b> : null}
                          {detail.additions > 0 && detail.deletions > 0 ? " " : null}
                          {detail.deletions > 0 ? <b className="cwin-del">−{detail.deletions}</b> : null}
                        </span>
                      ) : null}
                    </div>
                    {detail.files.map((file) => {
                      const adds = file.additions ?? 0;
                      const dels = file.deletions ?? 0;
                      const addPct = Math.round((adds / maxFileChanges) * 100);
                      const delPct = Math.round((dels / maxFileChanges) * 100);
                      const isOn = activeNavPath === file.path;
                      return (
                        <button
                          key={file.path}
                          type="button"
                          className={isOn ? "is-on" : undefined}
                          title={file.path}
                          onClick={() => jumpToFile(file.path)}
                        >
                          <b>{file.name}</b>
                          <span className="cwin-bar" aria-hidden="true">
                            {adds > 0 ? (
                              <i style={{ width: `${Math.max(addPct, 3)}%` }} />
                            ) : null}
                            {dels > 0 ? (
                              <i className="is-del" style={{ width: `${Math.max(delPct, 3)}%` }} />
                            ) : null}
                          </span>
                        </button>
                      );
                    })}
                  </nav>
                ) : null}

                <div className="cwin-files" ref={filesScrollRef}>
                  {detail.files.length === 0 ? (
                    <div className="cwin-state">No file changes in this commit.</div>
                  ) : (
                    detail.files.map((meta) => {
                      const loaded = filesByPath.get(meta.path);
                      const folded = foldedPaths.has(meta.path);
                      if (loaded) {
                        return (
                          <FileDiffBox
                            key={meta.path}
                            file={loaded}
                            boxId={meta.path}
                            folded={folded}
                            onToggleFold={toggleFold}
                            headerStyle="toggle"
                            additions={meta.additions}
                            deletions={meta.deletions}
                            comments={codeComments.byRelPath.get(meta.path) ?? null}
                            selectedRange={selectedRange}
                            canComment={Boolean(commentsPort && detail.repoPath)}
                            onStartLineComment={handleStartLineComment}
                            onSelectThread={handleSelectThread}
                          />
                        );
                      }
                      const isBusy = loadingPath === meta.path;
                      return (
                        <section key={meta.path} className="chg-fb is-toggle" data-file-path={meta.path}>
                          <header>
                            <b title={meta.path}>{meta.name}</b>
                            {meta.directory ? (
                              <span className="chg-fb-dir" title={meta.path}>
                                <bdi>{meta.directory}</bdi>
                              </span>
                            ) : null}
                            <span className="chg-fb-end">
                              {meta.binary ? (
                                <small>binary</small>
                              ) : (meta.additions ?? 0) > 0 || (meta.deletions ?? 0) > 0 ? (
                                <span className="chg-fb-cnt">
                                  {(meta.additions ?? 0) > 0 ? <b className="chg-add">+{meta.additions}</b> : null}
                                  {(meta.additions ?? 0) > 0 && (meta.deletions ?? 0) > 0 ? " " : null}
                                  {(meta.deletions ?? 0) > 0 ? <b className="chg-del">−{meta.deletions}</b> : null}
                                </span>
                              ) : null}
                              <button
                                type="button"
                                className="cwin-load"
                                disabled={isBusy}
                                onClick={() => void loadFileDiff(meta.path)}
                              >
                                {isBusy ? "Loading…" : "Load"}
                              </button>
                            </span>
                          </header>
                        </section>
                      );
                    })
                  )}
                  {detail.filesTruncated ? (
                    <div className="cwin-cut-note" role="status">
                      Showing the first {detail.files.length} files of this commit.
                    </div>
                  ) : null}
                </div>

                {showCommentsColumn ? (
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
                    onClose={() => {
                      setCommentsOpen(false);
                      setCommentFocus(null);
                    }}
                    onThreadStarted={handleThreadStarted}
                  />
                ) : null}
              </>
            ) : null}
            <ColumnMotion within={bodyRef} column=".chg-panel" open={showCommentsColumn} />
          </div>
        </>
      )}
    </div>
  );
}
