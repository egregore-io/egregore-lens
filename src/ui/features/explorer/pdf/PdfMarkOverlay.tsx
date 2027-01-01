import { useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type RefObject } from "react";
import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { commentEntryView } from "@/ports/comments/commentEntries";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { ReviewMark } from "@/runtime/types/reviews";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { useDiscussionDraft } from "@/ui/features/comments/Discussion";
import { withMentionOwner } from "@/ui/features/comments/CommentMentions";
import { ReviewFloatingCardSlot } from "../review/ReviewFloatingCardSlot";
import { ReviewNoteCard } from "../review/ReviewNoteCard";
import { unsentReviewIds } from "../review/sendReviewSnapshot";
import { reviewEntryAuthor } from "../review/reviewAuthor";
import "../review/ReviewLayer.css";
import {
  buildReviewMentionControl,
  resolveReviewMentionTarget,
  REVIEW_MENTION_HINT,
} from "../review/reviewMentions";
import type { ReviewAnchor, ReviewNote } from "../review/reviewTypes";
import type { PdfPageItem } from "./pdfDocumentModel";
import { markMatchesPageItem, resolveMarkDisplayIndex } from "./pdfPageIdentity";
import type { PdfAiSendPhase } from "./PdfInlineAskPopover";

export interface PdfPageMarksLayerProps {
  /** 1-based displayed PDF page number. */
  pageNumber: number;
  /** Page item for unified source / non-source mark matching across edits. */
  pageItem?: PdfPageItem;
  marks: readonly ReviewMark[];
  activeMarkId: string | null;
  draftAnchor?: ReviewAnchor | null;
  onSelectMark: (markId: string) => void;
}

function stopSheetPointer(event: PointerEvent<HTMLElement> | MouseEvent<HTMLElement>): void {
  event.stopPropagation();
}

export function PdfPageMarksLayer({
  pageNumber,
  pageItem,
  marks,
  activeMarkId,
  draftAnchor = null,
  onSelectMark,
}: PdfPageMarksLayerProps) {
  const pageMarks = marks.filter((m) =>
    pageItem ? markMatchesPageItem(m, pageItem) : m.page === pageNumber,
  );
  const showDraft = Boolean(
    draftAnchor &&
      (pageItem ? markMatchesPageItem(draftAnchor, pageItem) : draftAnchor.page === pageNumber),
  );
  if (pageMarks.length === 0 && !showDraft) return null;

  return (
    <div className="pdf-marks-layer" aria-label={`Comment marks on page ${pageNumber}`}>
      {pageMarks.map((mark) => {
        const [x, y, width, height] = mark.rect;
        const isActive = mark.thread.id === activeMarkId;
        const isResolved = mark.thread.state === "closed";
        const isReady = mark.addressed_version !== null && !isResolved;
        return (
          <div
            key={mark.thread.id}
            className={`pdf-mark-group${isActive ? " is-active" : ""}${
              isResolved ? " is-resolved" : ""
            }${mark.working ? " is-working" : ""}${isReady ? " is-ready" : ""}`}
            data-state={!isResolved && !isReady && ((!mark.working && !mark.sent) || unsentReviewIds(mark.entries).length) ? "unsent" : undefined}
          >
            <div
              className="pdf-mark-rect"
              style={{
                left: `${x * 100}%`,
                top: `${y * 100}%`,
                width: `${Math.max(0.02, width) * 100}%`,
                height: `${Math.max(0.02, height) * 100}%`,
              }}
            />
            <button
              type="button"
              className="pdf-mark-pin"
              data-pdf-mark-pin={mark.thread.id}
              aria-label={`Comment thread ${mark.number}`}
              aria-pressed={isActive}
              title={`Comment thread #${mark.number}`}
              style={{
                left: `${x * 100}%`,
                top: `${y * 100}%`,
              }}
              onPointerDown={stopSheetPointer}
              onMouseDown={stopSheetPointer}
              onClick={(e) => {
                e.stopPropagation();
                onSelectMark(mark.thread.id);
              }}
            >
              {isReady || isResolved ? "✓" : mark.number}
            </button>
          </div>
        );
      })}

      {showDraft && draftAnchor ? (
        <div
          className="pdf-mark-rect is-draft"
          style={{
            left: `${draftAnchor.x * 100}%`,
            top: `${draftAnchor.y * 100}%`,
            width: `${Math.max(0.02, draftAnchor.width) * 100}%`,
            height: `${Math.max(0.02, draftAnchor.height) * 100}%`,
          }}
        />
      ) : null}
    </div>
  );
}

/** Resolve an explicit `@mention` in reply/note text against available targets. */
export function matchMentionedTarget(
  body: string,
  targets: readonly CommentDeliveryTarget[],
): CommentDeliveryTarget | null {
  return resolveReviewMentionTarget(body, targets);
}

function markToReviewAnchor(mark: ReviewMark, displayPageNumber?: number | null): ReviewAnchor {
  const [x, y, width, height] = mark.rect;
  return {
    page: displayPageNumber ?? mark.page,
    x,
    y,
    width,
    height,
    ...(mark.key ? { key: mark.key } : {}),
    ...(mark.quote ? { quote: mark.quote } : {}),
  };
}

export interface PdfMarkFloatingCardProps {
  stageRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  positionKey: string;
  pageCount: number;
  pages?: readonly PdfPageItem[];
  displayWidth: number;
  zoom: number;
  sheetDimensions?: { width: number; height: number };
  jumpSeq?: number;
  activeMark: ReviewMark | null;
  draftAnchor: ReviewAnchor | null;
  /** The picture of the area the new note is about. It goes with the note unless the person takes it out. */
  picture: ReturnType<typeof usePictureInDraft>;
  /** In the list of comments, not beside its mark. */
  inline?: boolean;
  onDock?: () => void;
  nextMarkNumber?: number;
  /** The file: a note that is being written stays with it. */
  path: string;
  minimized: boolean;
  onMinimize: () => void;
  onRestore: () => void;
  onClose: () => void;
  targets: readonly CommentDeliveryTarget[];
  selectedLinkId: string;
  ownerSaving?: boolean;
  sendPhase?: PdfAiSendPhase;
  sendError?: string | null;
  busy?: boolean;
  /** slice 1: Save stores the note or reply and never sends it; the Send island sends. */
  onCreateMark: (
    anchor: ReviewAnchor,
    body: string,
    files: readonly AttachmentRef[],
  ) => Promise<void> | void;
  onReplyMark: (
    mark: ReviewMark,
    body: string,
    files: readonly AttachmentRef[],
  ) => Promise<void> | void;
  onResolveMark: (mark: ReviewMark, resolved: boolean) => Promise<void> | void;
  onDeleteMark: (mark: ReviewMark) => Promise<void> | void;
  /** Sends what waits on the note, and then resolves it if all was taken. */
  onSendAndResolve?: (mark: ReviewMark) => Promise<void> | void;
  sendBlocked?: string;
}

const DEFAULT_PDF_SHEET_SIZE = { width: 680, height: 880 };
const pdfPageSelector = (page: number) => `[data-pdf-page-number="${page}"]`;

/** The mark as the note card has it. */
export function noteOf(mark: ReviewMark, displayPageNumber?: number | null): ReviewNote {
  return {
    id: mark.thread.id,
    number: mark.number,
    projectId: mark.thread.project_id ?? null,
    version: mark.version,
    anchor: markToReviewAnchor(mark, displayPageNumber),
    entries: mark.entries.map((entry) => ({
      ...reviewEntryAuthor(entry.author),
      body: entry.body,
      time: formatRelativeTime(entry.created_at),
      comment: commentEntryView(entry),
    })),
    resolved: mark.thread.state === "closed",
    closedAt: mark.thread.closed_at,
    unsent: unsentReviewIds(mark.entries),
    state: mark.addressed_version !== null ? "ready" : mark.working ? "working" : mark.sent ? "sent" : "unsent",
    ...(mark.addressed_version !== null ? { addressedVersion: mark.addressed_version } : {}),
  };
}

/** Puts the picture of an area into the note being written, and takes it out again when the note is about something else. */
export function usePictureInDraft(picture: Promise<File | null> | null, path: string) {
  const port = useRuntimeCommentsPort();
  const store = port?.attachments;
  const { setFiles } = useDiscussionDraft(port, `new|${path}`);
  const [missing, setMissing] = useState(false);
  const adding = useRef<Promise<AttachmentRef | null> | null>(null);
  const shown = useRef(false);
  const saved = useRef(false);
  useEffect(() => {
    setMissing(false);
    if (!picture) return;
    let live = true;
    let added: AttachmentRef | null = null;
    shown.current = saved.current = false;
    adding.current = picture.then((file) => {
      if (!live) return null;
      added = file && store ? store.add(file) : null;
      if (!added) setMissing(true);
      else setFiles((now) => [...now, added!]);
      shown.current = true;
      return added;
    });
    return () => {
      live = false;
      adding.current = null;
      if (!added) return;
      const { id } = added;
      setFiles((now) => now.filter((file) => file.id !== id));
      if (!saved.current) store?.remove(id);
    };
  }, [picture, setFiles, store]);
  return {
    missing,
    /** What is saved: also a picture that was still being drawn at the click. */
    with: async (files: readonly AttachmentRef[]) => {
      const late = adding.current && !shown.current ? await adding.current : null;
      saved.current = true;
      return late ? [...files, late] : files;
    },
  };
}

export function PdfMarkFloatingCard({
  stageRef,
  scrollRef,
  positionKey,
  pageCount,
  pages,
  displayWidth,
  zoom,
  sheetDimensions = DEFAULT_PDF_SHEET_SIZE,
  jumpSeq = 0,
  activeMark,
  draftAnchor,
  picture,
  inline = false,
  onDock,
  nextMarkNumber = 1,
  path,
  minimized,
  onMinimize,
  onRestore,
  onClose,
  targets,
  selectedLinkId,
  ownerSaving = false,
  sendPhase = "idle",
  sendError = null,
  busy = false,
  onCreateMark,
  onReplyMark,
  onResolveMark,
  onDeleteMark,
  onSendAndResolve,
  sendBlocked,
}: PdfMarkFloatingCardProps) {
  const owner = targets.find((target) => target.linkId === selectedLinkId) ?? null;
  const mentions = useMemo(
    () => withMentionOwner(buildReviewMentionControl(targets), owner?.label),
    [owner?.label, targets],
  );
  const resolvedMarkDisplayIdx = useMemo(() => {
    if (!activeMark) return null;
    if (pages) return resolveMarkDisplayIndex(activeMark, pages);
    return activeMark.page > 0 && activeMark.page <= pageCount ? activeMark.page - 1 : null;
  }, [activeMark, pages, pageCount]);
  const resolvedMarkDisplayPage =
    resolvedMarkDisplayIdx !== null ? resolvedMarkDisplayIdx + 1 : null;
  const note = useMemo(
    () => (activeMark ? noteOf(activeMark, resolvedMarkDisplayPage) : null),
    [activeMark, resolvedMarkDisplayPage],
  );
  if (!activeMark && !draftAnchor) return null;

  const resolvedDraftDisplayIdx =
    draftAnchor && pages
      ? resolveMarkDisplayIndex(draftAnchor, pages)
      : draftAnchor
        ? draftAnchor.page - 1
        : null;
  const anchor = draftAnchor
    ? {
        ...draftAnchor,
        page:
          resolvedDraftDisplayIdx !== null
            ? resolvedDraftDisplayIdx + 1
            : draftAnchor.page,
      }
    : activeMark
      ? markToReviewAnchor(activeMark, resolvedMarkDisplayPage)
      : null;
  const targetPage = draftAnchor
    ? resolvedDraftDisplayIdx !== null
      ? resolvedDraftDisplayIdx + 1
      : null
    : resolvedMarkDisplayPage;
  const detached = Boolean(
    !draftAnchor &&
      activeMark &&
      (pages
        ? resolvedMarkDisplayIdx === null
        : pageCount > 0 && activeMark.page > pageCount),
  );
  const activeCardKey = draftAnchor
    ? `draft:${draftAnchor.key ?? draftAnchor.page}:${draftAnchor.x}:${draftAnchor.y}`
    : activeMark!.thread.id;
  const number = activeMark?.number ?? nextMarkNumber;

  const card = (
    <div onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}>
      <ReviewNoteCard
        key={activeCardKey}
        note={draftAnchor ? null : note}
        number={number}
        ready={note?.state === "ready" && !note.resolved}
        workingAgent={activeMark?.working ? activeMark.agent || "the agent" : undefined}
        showPage
        busy={ownerSaving || busy || sendPhase === "saving" || sendPhase === "sending"}
        error={sendPhase === "error" ? sendError || "Could not send it." : sendError ?? (draftAnchor && picture.missing ? "The picture of this area could not be made. Its place and its words still go with the note." : null)}
        minimized={!inline && minimized}
        inline={inline}
        onDock={onDock}
        mentions={mentions}
        mentionHint={REVIEW_MENTION_HINT}
        draftPlace={path}
        onMinimize={onMinimize}
        onRestore={onRestore}
        onClose={onClose}
        onDelete={() => (activeMark ? void onDeleteMark(activeMark) : onClose())}
        onResolve={() => activeMark && void onResolveMark(activeMark, activeMark.thread.state !== "closed")}
        sendBlocked={sendBlocked}
        onSendAndResolve={activeMark && onSendAndResolve ? () => void onSendAndResolve(activeMark) : undefined}
        onSubmit={async (body, _options, files) => {
          try {
            if (draftAnchor) await onCreateMark(draftAnchor, body, await picture.with(files));
            else if (activeMark) await onReplyMark(activeMark, body, files);
            return true;
          } catch {
            // The words and the files stay in the box.
            return false;
          }
        }}
      />
    </div>
  );
  if (inline) return card;
  return (
    <ReviewFloatingCardSlot
      stageRef={stageRef}
      scrollRef={scrollRef}
      positionKey={positionKey}
      activeCardKey={activeCardKey}
      count={pageCount}
      displayWidth={displayWidth}
      zoom={zoom}
      minimized={minimized}
      detached={detached}
      targetPage={targetPage}
      missingPage={detached && activeMark ? activeMark.page : undefined}
      anchor={anchor}
      sheetDimensions={sheetDimensions}
      jumpSeq={jumpSeq}
      pageSelector={pdfPageSelector}
      card={card}
    />
  );
}
