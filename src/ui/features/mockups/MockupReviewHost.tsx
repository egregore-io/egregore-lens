import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MessageSquarePlus, MousePointer2 } from "lucide-react";
import { useLensRuntimeOptional } from "@/runtime";
import type { ReviewFile, ReviewMark, ReviewVersion as StoredVersion } from "@/runtime/types/reviews";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useOperatorIdentity } from "@/stores/extensions/operatorIdentity";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import type { CommentMentionControl, MentionCandidate } from "@/ui/features/comments/CommentMentions";
import { targetsInPickerOrder } from "@/ui/features/comments/CommentThreadParts";
import { fileCommentProjectId, useActiveProjectId } from "@/ui/features/explorer/useFileReaderComments";
import { reviewEntryAuthor } from "@/ui/features/explorer/review/reviewAuthor";
import { ReviewLayer } from "@/ui/features/explorer/review/ReviewLayer";
import type { ReviewNote } from "@/ui/features/explorer/review/reviewTypes";
import { MockupCanvas } from "./MockupCanvas";
import { MockupCompareView, type ComparePane } from "./MockupCompareView";
import type { MockupHeaderState, MockupHeaderVersionOption } from "./mockupHeader";
import { countChangedTextRuns, useSiblingMockupVersions } from "./mockupVersions";

// T-332 (C47 N1): review a mock-up with the file review's own store and layer. Notes, replies,
// resolve, keep, delete and text edits go through comments.review exactly as Files does; only the
// canvas differs (the live mock-up, served by Lens). Sending waits for the shared batch path
// (T-1035, C47 N2), so the rail says notes are saved but not sent.

export const MOCKUP_SEND_PENDING = "Sending isn't available here yet. Notes are saved.";

const MIN_ZOOM = 0.6;
const MAX_ZOOM = 1.6;
const ZOOM_STEP = 0.2;

export type MockupReviewHostProps = Readonly<{
  path: string;
  name: string;
  inSurfaceFrame?: boolean;
  onHeaderChange?: (state: MockupHeaderState | null) => void;
  onSelectPath?: (path: string) => void;
}>;

type Served =
  | { status: "loading" }
  | { status: "ready"; hash: string; url: string; partition: string }
  | { status: "error"; hash: string; message: string };

/** The text of a stored version: comments.review hands content back as a data URL. */
export function htmlFromDataUrl(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma < 0) throw new Error("This version has no readable HTML.");
  const meta = dataUrl.slice(5, comma);
  const body = dataUrl.slice(comma + 1);
  if (!/;base64$/i.test(meta)) return decodeURIComponent(body);
  const binary = atob(body);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function mockupNoteView(
  mark: ReviewMark,
  original: StoredVersion | undefined,
  shown: StoredVersion,
  operatorName?: string | null,
): ReviewNote {
  const [x, y, width, height] = mark.rect;
  const changed =
    original?.source_hash !== shown.source_hash ||
    (mark.key != null && original?.texts[mark.key] !== shown.texts[mark.key]);
  const addressed = mark.addressed_version !== null && mark.addressed_version <= shown.number;
  return {
    id: mark.thread.id,
    number: mark.number,
    version: mark.version,
    anchor: { page: mark.page, x, y, width, height, key: mark.key ?? undefined, quote: mark.quote ?? undefined },
    entries: mark.entries.map((e) => ({
      ...reviewEntryAuthor(e.author, operatorName),
      body: e.body,
      time: formatRelativeTime(e.created_at),
    })),
    resolved: mark.thread.state === "closed",
    state: addressed ? "ready" : mark.working ? "working" : mark.sent ? "sent" : "unsent",
    addressedVersion: mark.addressed_version ?? undefined,
    outdated: changed && !addressed && (mark.kept_version ?? 0) < shown.number,
    agent: mark.agent ?? undefined,
    sendable: false,
  };
}

/** Serve one version (from memory when `html` is returned, or from disk when `undefined`); release its token when it changes. */
function useServedVersion(
  path: string,
  hash: string | undefined,
  load: () => Promise<string | undefined>,
): Served | null {
  const [served, setServed] = useState<Served | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (!hash) {
      setServed(null);
      return;
    }
    const bridge = window.lensElectron;
    if (!bridge?.mockupOpen) {
      setServed({ status: "error", hash, message: "Mock-ups open in the Lens desktop app." });
      return;
    }
    let live = true;
    let token: string | null = null;
    setServed({ status: "loading" });
    loadRef
      .current()
      .then((html) => {
        if (!live) return undefined;
        return bridge.mockupOpen!(html === undefined ? { filePath: path } : { filePath: path, html });
      })
      .then(
        (result) => {
          if (!result) return;
          if (live) {
            token = result.token;
            setServed({ status: "ready", hash, url: result.url, partition: result.partition });
          } else void bridge.mockupClose?.(result.token);
        },
        (error: unknown) => {
          if (live) setServed({ status: "error", hash, message: error instanceof Error ? error.message : String(error) });
        },
      );
    return () => {
      live = false;
      if (token) void bridge.mockupClose?.(token);
    };
  }, [path, hash]);
  return served;
}

type CompareTarget =
  | { kind: "stored"; path: string; version: number; hash: string }
  | { kind: "sibling"; path: string; hash: string };

async function loadCompareTarget(
  target: CompareTarget | null,
  api: NonNullable<ReturnType<typeof useLensRuntimeOptional>>["comments"]["review"] | undefined,
): Promise<string | undefined> {
  if (!target || target.kind === "sibling") return undefined;
  if (!api) throw new Error("File review is unavailable in this window.");
  return htmlFromDataUrl((await api.content(target.path, target.version)).data_url);
}

function servedToPaneFields(
  servedState: Served | null,
  expectedHash: string,
): Pick<ComparePane, "status" | "url" | "partition" | "errorMessage"> {
  if (servedState?.status === "ready" && servedState.hash === expectedHash) {
    return { status: "ready", url: servedState.url, partition: servedState.partition };
  }
  if (servedState?.status === "error" && servedState.hash === expectedHash) {
    return { status: "error", url: null, partition: null, errorMessage: servedState.message };
  }
  return { status: "loading", url: null, partition: null };
}

export function MockupReviewHost(props: MockupReviewHostProps) {
  return <MockupReviewVisit key={props.path} {...props} />;
}

function MockupReviewVisit({ path, name, inSurfaceFrame, onHeaderChange, onSelectPath }: MockupReviewHostProps) {
  const api = useLensRuntimeOptional()?.comments.review;
  const port = useRuntimeCommentsPort();
  const siblings = useSiblingMockupVersions(path);
  const [file, setFile] = useState<ReviewFile | null>(null);
  const [readError, setReadError] = useState("");
  const [chosenVersion, setChosenVersion] = useState<number | null>(null);
  const [editingVersion, setEditingVersion] = useState<number | null>(null);
  const [canvasMode, setCanvasMode] = useState<"look" | "note">("note");
  const [reviewTool, setReviewTool] = useState<"note" | "edit">("note");
  const [notesOpen, setNotesOpen] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [compareLeftId, setCompareLeftId] = useState<string | null>(null);
  const [compareRightId, setCompareRightId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [fitZoom, setFitZoom] = useState(true);
  const onHeaderChangeRef = useRef(onHeaderChange);
  onHeaderChangeRef.current = onHeaderChange;
  const onSelectPathRef = useRef(onSelectPath);
  onSelectPathRef.current = onSelectPath;
  const canvasModeRef = useRef(canvasMode);
  canvasModeRef.current = canvasMode;
  const reviewToolRef = useRef(reviewTool);
  reviewToolRef.current = reviewTool;
  const comparingRef = useRef(comparing);
  comparingRef.current = comparing;
  const exitCompare = useCallback(() => {
    setComparing(false);
    setCompareLeftId(null);
    setCompareRightId(null);
  }, []);
  const enterLook = useCallback(() => {
    if (comparingRef.current) exitCompare();
    setCanvasMode("look");
    setReviewTool("note");
  }, [exitCompare]);
  const enterNote = useCallback(() => {
    if (comparingRef.current) exitCompare();
    setCanvasMode("note");
    setReviewTool("note");
  }, [exitCompare]);
  const handleToolChange = (next: "note" | "edit") => {
    setCanvasMode("note");
    setReviewTool(next);
  };
  const onZoomOut = useCallback(() => {
    setFitZoom(false);
    setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - ZOOM_STEP) * 10) / 10));
  }, []);
  const onZoomIn = useCallback(() => {
    setFitZoom(false);
    setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + ZOOM_STEP) * 10) / 10));
  }, []);
  const onZoomReset = useCallback(() => {
    setFitZoom(false);
    setZoom(1);
  }, []);
  const onZoomFit = useCallback(() => {
    setFitZoom(true);
    setZoom(1);
  }, []);
  const handleZoomChange = useCallback((next: number) => {
    setFitZoom(false);
    setZoom(next);
  }, []);
  const onToggleNotes = useCallback(() => {
    if (comparingRef.current) {
      exitCompare();
      setNotesOpen(true);
      return;
    }
    setNotesOpen((open) => !open);
  }, [exitCompare]);
  const onToggleEditText = useCallback(() => {
    if (comparingRef.current) {
      exitCompare();
      setChosenVersion(null);
      setCanvasMode("note");
      setReviewTool("edit");
      return;
    }
    if (reviewToolRef.current === "edit" && canvasModeRef.current === "note") {
      setCanvasMode("note");
      setReviewTool("note");
    } else {
      setChosenVersion(null);
      setCanvasMode("note");
      setReviewTool("edit");
    }
  }, [exitCompare]);
  const onToggleCompare = useCallback(() => {
    if (comparingRef.current) {
      exitCompare();
      return;
    }
    setCanvasMode("note");
    setReviewTool("note");
    setNotesOpen(false);
    setComparing(true);
  }, [exitCompare]);
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (comparingRef.current) return;
    if (event.nativeEvent.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (
      target instanceof Element &&
      ((target instanceof HTMLElement && target.isContentEditable) ||
        Boolean(target.closest("input, textarea, select, [contenteditable=true], [contenteditable=plaintext-only]")))
    ) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "v") {
      event.preventDefault();
      event.stopPropagation();
      enterLook();
    } else if (key === "n") {
      enterNote();
    }
  };
  const generation = useRef(0);
  const reading = useRef(0);
  const canonical = useRef(path);
  const activeProject = useActiveProjectId();
  const project = fileCommentProjectId({
    fileProjectId: file?.project_id ?? null,
    activeProjectId: activeProject,
    settled: !!file,
  });
  const operator = useOperatorIdentity();
  const delivery = useProjectCommentDelivery({ projectId: project });
  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!delivery?.targets.length) return [];
    const pmId = delivery.projectManagerLinkId ?? null;
    return targetsInPickerOrder(delivery.targets, pmId).map((target) => ({
      key: target.linkId,
      label: target.label,
      seed: target.recipient.targetId,
      pm: target.linkId === pmId,
      projectId: target.recipient.projectId,
    }));
  }, [delivery]);
  const mentionControl = useMemo<CommentMentionControl | null>(() => {
    if (!mentionCandidates.length) return null;
    return {
      candidates: mentionCandidates,
      reachOf: () => ({
        notified: false,
        reason: "Not sent yet — mockup delivery lands next.",
      }),
      onPick: () => undefined,
      onRemove: () => undefined,
    };
  }, [mentionCandidates]);

  const publish = useCallback((next: ReviewFile) => {
    canonical.current = next.path;
    setFile(next);
    setReadError("");
  }, []);
  const refresh = useCallback(async () => {
    if (!api) return;
    const mine = ++generation.current;
    reading.current++;
    try {
      const next = await api.open(path);
      if (mine === generation.current) publish(next);
    } catch (error) {
      if (mine === generation.current) setReadError(error instanceof Error ? error.message : String(error));
    } finally {
      reading.current--;
    }
  }, [api, path, publish]);
  useEffect(() => {
    void refresh();
    const stop = port?.subscribe((event) => {
      if (event.subjectKind === null || (event.subjectKind === "file_mark" && event.subjectKey === canonical.current))
        void refresh();
    });
    // Edits to the file and replies from another Lens window arrive without a local event.
    const timer = window.setInterval(() => {
      if (!document.hidden && !reading.current) void refresh();
    }, 4500);
    return () => {
      generation.current++;
      stop?.();
      window.clearInterval(timer);
    };
  }, [port, refresh]);

  const latest = file?.versions.at(-1)?.number;
  const latestRef = useRef<number | undefined>(latest);
  latestRef.current = latest;
  const editingVersionRef = useRef<number | null>(editingVersion);
  editingVersionRef.current = editingVersion;
  const handleEditingVersion = useCallback(
    (next: number | null) => {
      setEditingVersion(next);
      if (next === null) setChosenVersion((prev) => (prev === latest ? null : prev));
    },
    [latest],
  );
  const selectVersion = useCallback((number: number) => {
    setReviewTool((current) => (current === "edit" ? "note" : current));
    setCompareLeftId(null);
    setCompareRightId(null);
    const currentLatest = latestRef.current;
    const currentEditing = editingVersionRef.current;
    setChosenVersion(
      number === currentLatest && (currentEditing === null || currentEditing === number) ? null : number,
    );
  }, []);
  const selected = chosenVersion ?? editingVersion ?? latest;
  const shown = file?.versions.find((v) => v.number === selected);
  const primaryHash = shown ? `${shown.number}:${shown.source_hash}` : undefined;
  const served = useServedVersion(path, primaryHash, async () => {
    if (!api || selected === undefined) throw new Error("File review is unavailable in this window.");
    return htmlFromDataUrl((await api.content(path, selected)).data_url);
  });

  const hasStoredVersions = (file?.versions.length ?? 0) > 1;
  const hasSiblingVersions = !hasStoredVersions && siblings.length > 1;
  const canCompare = hasStoredVersions || hasSiblingVersions;

  useEffect(() => {
    if (!canCompare) {
      setComparing(false);
      setCompareLeftId(null);
      setCompareRightId(null);
    }
  }, [canCompare]);

  const comparePair = useMemo(() => {
    if (hasStoredVersions && file && shown) {
      const versions = file.versions;
      const shownIdx = versions.findIndex((v) => v.number === shown.number);
      const isEarliest = shownIdx <= 0;
      const options = versions.map((v) => ({ id: String(v.number), label: `v${v.number}` }));
      const defaultLeft = isEarliest ? versions[0]! : versions[shownIdx - 1]!;
      const defaultRight = isEarliest ? versions[versions.length - 1]! : shown;
      const leftVer = (compareLeftId ? versions.find((v) => String(v.number) === compareLeftId) : undefined) ?? defaultLeft;
      const rightVer = (compareRightId ? versions.find((v) => String(v.number) === compareRightId) : undefined) ?? defaultRight;
      const leftTarget: CompareTarget | null =
        leftVer.number === shown.number
          ? null
          : { kind: "stored", path, version: leftVer.number, hash: `${leftVer.number}:${leftVer.source_hash}` };
      const rightTarget: CompareTarget | null =
        rightVer.number === shown.number
          ? null
          : { kind: "stored", path, version: rightVer.number, hash: `${rightVer.number}:${rightVer.source_hash}` };
      return {
        leftTarget,
        rightTarget,
        leftMeta: { label: `v${leftVer.number}`, caption: leftVer.author, selectedId: String(leftVer.number), onSelectId: (id: string) => setCompareLeftId(id) },
        rightMeta: { label: `v${rightVer.number}`, caption: rightVer.author, selectedId: String(rightVer.number), onSelectId: (id: string) => setCompareRightId(id) },
        options,
        changedCount: countChangedTextRuns(leftVer.texts, rightVer.texts),
      };
    }
    if (hasSiblingVersions) {
      const currentIdx = Math.max(0, siblings.findIndex((s) => s.isCurrent));
      const isEarliest = currentIdx === 0;
      const options = siblings.map((s) => ({ id: s.path, label: s.tag }));
      const defaultLeft = isEarliest ? siblings[0]! : siblings[currentIdx - 1]!;
      const defaultRight = isEarliest ? siblings[siblings.length - 1]! : siblings[currentIdx]!;
      const leftSibling = (compareLeftId ? siblings.find((s) => s.path === compareLeftId) : undefined) ?? defaultLeft;
      const rightSibling = (compareRightId ? siblings.find((s) => s.path === compareRightId) : undefined) ?? defaultRight;
      const leftTarget: CompareTarget | null =
        leftSibling.path === path ? null : { kind: "sibling", path: leftSibling.path, hash: `sibling:${leftSibling.path}` };
      const rightTarget: CompareTarget | null =
        rightSibling.path === path ? null : { kind: "sibling", path: rightSibling.path, hash: `sibling:${rightSibling.path}` };
      return {
        leftTarget,
        rightTarget,
        leftMeta: { label: leftSibling.tag, caption: leftSibling.label, selectedId: leftSibling.path, onSelectId: (id: string) => setCompareLeftId(id) },
        rightMeta: { label: rightSibling.tag, caption: rightSibling.label, selectedId: rightSibling.path, onSelectId: (id: string) => setCompareRightId(id) },
        options,
        changedCount: 0,
      };
    }
    return null;
  }, [hasStoredVersions, hasSiblingVersions, file, shown, siblings, path, compareLeftId, compareRightId]);

  const compareLeftTarget = comparePair?.leftTarget ?? null;
  const compareRightTarget = comparePair?.rightTarget ?? null;
  const compareLeftServed = useServedVersion(
    compareLeftTarget?.path ?? path,
    comparing && compareLeftTarget ? compareLeftTarget.hash : undefined,
    () => loadCompareTarget(compareLeftTarget, api),
  );
  const compareRightServed = useServedVersion(
    compareRightTarget?.path ?? path,
    comparing && compareRightTarget ? compareRightTarget.hash : undefined,
    () => loadCompareTarget(compareRightTarget, api),
  );

  const headerVersions = api && port && file ? file.versions : null;
  const headerVersion = headerVersions && shown ? shown.number : null;
  const currentSibling = hasSiblingVersions ? siblings.find((s) => s.isCurrent) : undefined;
  const versionLabel = headerVersion !== null ? (currentSibling?.tag ?? `v${headerVersion}`) : undefined;
  const sourceHash = shown?.source_hash;
  const versionOptions = useMemo<readonly MockupHeaderVersionOption[] | undefined>(() => {
    if (!hasSiblingVersions) return undefined;
    return siblings.map((sibling) => ({
      id: sibling.path,
      label: sibling.tag,
      selected: sibling.isCurrent,
      onSelect: () => onSelectPathRef.current?.(sibling.path),
    }));
  }, [hasSiblingVersions, siblings]);
  const openNotes = file ? file.marks.filter((m) => m.thread.state !== "closed").length : 0;
  const editingText = reviewTool === "edit" && canvasMode === "note";
  const comparePanes = useMemo(() => {
    if (!comparing || !comparePair) return null;
    const primaryFields = servedToPaneFields(served, primaryHash ?? "");
    const leftFields = comparePair.leftTarget
      ? servedToPaneFields(compareLeftServed, comparePair.leftTarget.hash)
      : primaryFields;
    const rightFields = comparePair.rightTarget
      ? servedToPaneFields(compareRightServed, comparePair.rightTarget.hash)
      : primaryFields;
    const left: ComparePane = {
      ...leftFields,
      ...comparePair.leftMeta,
      options: comparePair.options,
    };
    const right: ComparePane = {
      ...rightFields,
      ...comparePair.rightMeta,
      options: comparePair.options,
    };
    return { left, right, changedCount: comparePair.changedCount };
  }, [comparing, comparePair, served, primaryHash, compareLeftServed, compareRightServed]);

  useEffect(() => {
    const notify = onHeaderChangeRef.current;
    if (!notify) return;
    if (!headerVersions || headerVersion === null) {
      notify(null);
      return;
    }
    notify({
      versions: headerVersions,
      version: headerVersion,
      ...(versionLabel ? { versionLabel } : {}),
      ...(sourceHash ? { sourceHash } : {}),
      ...(versionOptions ? { versionOptions } : {}),
      openNotes,
      notesOpen: comparing ? false : notesOpen,
      editingText: comparing ? false : editingText,
      canvasMode,
      canCompare,
      comparing,
      zoom,
      fitZoom,
      onVersionChange: selectVersion,
      onSelectLook: enterLook,
      onSelectNote: enterNote,
      onToggleCompare,
      onToggleEditText,
      onToggleNotes,
      onZoomOut,
      onZoomIn,
      onZoomReset,
      onZoomFit,
    });
  }, [
    headerVersions,
    headerVersion,
    versionLabel,
    sourceHash,
    versionOptions,
    openNotes,
    notesOpen,
    editingText,
    canvasMode,
    canCompare,
    comparing,
    zoom,
    fitZoom,
    selectVersion,
    enterLook,
    enterNote,
    onToggleCompare,
    onToggleEditText,
    onToggleNotes,
    onZoomOut,
    onZoomIn,
    onZoomReset,
    onZoomFit,
  ]);

  useEffect(
    () => () => {
      onHeaderChangeRef.current?.(null);
    },
    [],
  );

  if (!api || !port)
    return (
      <p className="mockups-empty" role="alert">
        Notes on mock-ups are unavailable in this window.
      </p>
    );
  const retry = (
    <button className="review-retry" onClick={() => void refresh()} type="button">
      Retry
    </button>
  );
  if (!file || !shown)
    return (
      <div className="mockups-empty" role={readError ? "alert" : "status"}>
        {readError || "Opening mock-up…"} {readError && retry}
      </div>
    );
  const markFor = (id: string) => {
    const mark = file.marks.find((m) => m.thread.id === id);
    if (!mark) throw new Error("This note is no longer available.");
    return mark;
  };
  const saved = (next: ReviewFile) => {
    ++generation.current;
    publish(next);
  };
  const notes = file.marks.map((mark) =>
    mockupNoteView(
      mark,
      file.versions.find(
        (v) =>
          v.number === (mark.kept_version && mark.kept_version <= shown.number ? mark.kept_version : mark.version),
      ),
      shown,
      operator?.name,
    ),
  );
  const ready = served?.status === "ready" && served.hash === `${shown.number}:${shown.source_hash}` ? served : null;

  return (
    <div className="review-host mockups-review" onKeyDownCapture={handleKeyDown}>
      {readError && (
        <div className="review-error" role="alert">
          {readError} {retry}
        </div>
      )}
      {file.sidecar_error && (
        <div className="review-error" role="status">
          Saved in Lens · sidecar pending. {file.sidecar_error} {retry}
        </div>
      )}
      {comparePanes ? (
        <MockupCompareView
          changedCount={comparePanes.changedCount}
          left={comparePanes.left}
          onExit={exitCompare}
          right={comparePanes.right}
          zoom={zoom}
        />
      ) : (
        <ReviewLayer
        fileName={name}
        kind="html"
        versions={file.versions}
        version={shown.number}
        onVersionChange={selectVersion}
        onEditingVersion={handleEditingVersion}
        notes={notes}
        tool={reviewTool}
        onToolChange={handleToolChange}
        toolInactive={canvasMode === "look"}
        deliveryDisabledReason={MOCKUP_SEND_PENDING}
        hideToolbar={Boolean(inSurfaceFrame)}
        zoom={zoom}
        onZoomChange={handleZoomChange}
        notesLayout={inSurfaceFrame ? "floating" : "rail"}
        notesOpen={notesOpen}
        onNotesOpenChange={setNotesOpen}
        hideFloatingCardWhenNotesOpen={true}
        mentions={mentionControl}
        mentionHint="To send to an agent, type @"
        renderCanvas={(controls) =>
          ready ? (
            <MockupCanvas
              {...controls}
              path={path}
              name={name}
              url={ready.url}
              partition={ready.partition}
              texts={shown.texts}
              picking={canvasMode === "note"}
              overlay={
                inSurfaceFrame ? undefined : (
                  <div aria-label="Canvas tool" className="mockups-island mockups-tools-island" role="group">
                    <button
                      aria-pressed={canvasMode === "look"}
                      className="mockups-tool-button"
                      onClick={enterLook}
                      title="Look and interact with the mock-up (V)"
                      type="button"
                    >
                      <MousePointer2 aria-hidden size={14} />
                      Look
                    </button>
                    <button
                      aria-pressed={canvasMode === "note"}
                      className="mockups-tool-button"
                      onClick={enterNote}
                      title="Pick an element to add a note (N)"
                      type="button"
                    >
                      <MessageSquarePlus aria-hidden size={14} />
                      Note
                    </button>
                  </div>
                )
              }
            />
          ) : (
            <p className="mockups-empty" role={served?.status === "error" ? "alert" : "status"}>
              {served?.status === "error" ? served.message : "Opening mock-up…"}
            </p>
          )
        }
        onCreateNote={async (anchor, body) => {
          const next = await api.note({
            path,
            version: shown.number,
            page: anchor.page,
            rect: [anchor.x, anchor.y, anchor.width, anchor.height],
            key: anchor.key,
            quote: anchor.quote,
            body,
            ...(operator ? { author: { id: "user", label: operator.name } } : {}),
            project_id: project ?? undefined,
          });
          saved(next);
          if (!next.created_thread_id) throw new Error("Saved note has no discussion ID.");
          return next.created_thread_id;
        }}
        onReply={async (id, body) => {
          if (markFor(id).thread.state === "closed") await port.reopenThread(id);
          try {
            await port.appendComment(id, body);
          } finally {
            await refresh();
          }
        }}
        onResolve={async (id, resolved) => {
          await (resolved ? port.closeThread(id) : port.reopenThread(id));
          await refresh();
        }}
        onKeep={async (id) => saved(await api.keep(path, id, shown.number))}
        onDelete={async (id) => saved(await api.remove(path, id))}
        onSaveEdits={async (edits) => {
          saved(await api.edit({ path, version: shown.number, edits }));
          setChosenVersion(null);
        }}
        onSend={async () => {
          throw new Error(MOCKUP_SEND_PENDING);
        }}
        />
      )}
    </div>
  );
}
