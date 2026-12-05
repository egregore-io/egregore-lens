import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import {
  AlertCircle,
  ArrowUp,
  Check,
  GripVertical,
  Maximize2,
  Minimize2,
  RotateCcw,
  Send,
  Trash2,
  X,
} from "lucide-react";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { ReviewMark } from "@/runtime/types/reviews";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { isImeComposing, shouldSubmitComposerKey } from "@/ui/design/utils/composerKeys";
import { ReviewFloatingCardSlot } from "../review/ReviewFloatingCardSlot";
import { ReviewCardDragContext } from "../review/reviewCardDragContext";
import type { ReviewAnchor } from "../review/reviewTypes";
import type { PdfAiSendPhase } from "./PdfInlineAskPopover";

export interface PdfPageMarksLayerProps {
  /** 1-based PDF page number. */
  pageNumber: number;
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
  marks,
  activeMarkId,
  draftAnchor = null,
  onSelectMark,
}: PdfPageMarksLayerProps) {
  const pageMarks = marks.filter((m) => m.page === pageNumber);
  const showDraft = draftAnchor && draftAnchor.page === pageNumber;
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

      {showDraft ? (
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

/** Resolve an explicit `@mention` in reply text against available project targets. */
export function matchMentionedTarget(
  body: string,
  targets: readonly CommentDeliveryTarget[],
): CommentDeliveryTarget | null {
  if (!targets.length) return null;
  const matches = body.match(/@([A-Za-z0-9_.-]+)/g);
  if (!matches) return null;
  for (const raw of matches) {
    const token = raw.slice(1).toLowerCase();
    const exact = targets.find((t) => t.label.toLowerCase() === token);
    if (exact) return exact;
    const prefix = targets.find((t) => t.label.toLowerCase().startsWith(token));
    if (prefix) return prefix;
  }
  return null;
}

function markToReviewAnchor(mark: ReviewMark): ReviewAnchor {
  const [x, y, width, height] = mark.rect;
  return {
    page: mark.page,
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
  displayWidth: number;
  zoom: number;
  sheetDimensions?: { width: number; height: number };
  jumpSeq?: number;
  activeMark: ReviewMark | null;
  draftAnchor: ReviewAnchor | null;
  nextMarkNumber?: number;
  minimized: boolean;
  onMinimize: () => void;
  onRestore: () => void;
  onClose: () => void;
  targets: readonly CommentDeliveryTarget[];
  selectedLinkId: string;
  onSelectLinkId: (linkId: string) => void;
  fileOwnerMode?: boolean;
  storedRecipientMode?: boolean;
  recipientUnavailableReason?: string;
  ownerSaving?: boolean;
  dirty?: boolean;
  sendPhase?: PdfAiSendPhase;
  sendError?: string | null;
  busy?: boolean;
  onCreateMark: (
    anchor: ReviewAnchor,
    body: string,
    sendToTarget: CommentDeliveryTarget | null,
  ) => Promise<void> | void;
  onReplyMark: (
    mark: ReviewMark,
    body: string,
    sendToTarget: CommentDeliveryTarget | null,
  ) => Promise<void> | void;
  onResolveMark: (mark: ReviewMark, resolved: boolean) => Promise<void> | void;
  onDeleteMark: (mark: ReviewMark) => Promise<void> | void;
}

const DEFAULT_PDF_SHEET_SIZE = { width: 680, height: 880 };
const pdfPageSelector = (page: number) => `[data-pdf-page-number="${page}"]`;

function PdfBesideMarkCardBody({
  mark,
  draftAnchor,
  number,
  minimized,
  onMinimize,
  onRestore,
  onClose,
  targets,
  selectedLinkId,
  onSelectLinkId,
  fileOwnerMode,
  storedRecipientMode,
  recipientUnavailableReason,
  ownerSaving,
  dirty,
  sendPhase,
  sendError,
  busy,
  onCreateMark,
  onReplyMark,
  onResolveMark,
  onDeleteMark,
}: {
  mark: ReviewMark | null;
  draftAnchor: ReviewAnchor | null;
  number: number;
  minimized: boolean;
  onMinimize: () => void;
  onRestore: () => void;
  onClose: () => void;
  targets: readonly CommentDeliveryTarget[];
  selectedLinkId: string;
  onSelectLinkId: (linkId: string) => void;
  fileOwnerMode: boolean;
  storedRecipientMode: boolean;
  recipientUnavailableReason?: string;
  ownerSaving: boolean;
  dirty: boolean;
  sendPhase: PdfAiSendPhase;
  sendError: string | null;
  busy: boolean;
  onCreateMark: PdfMarkFloatingCardProps["onCreateMark"];
  onReplyMark: PdfMarkFloatingCardProps["onReplyMark"];
  onResolveMark: PdfMarkFloatingCardProps["onResolveMark"];
  onDeleteMark: PdfMarkFloatingCardProps["onDeleteMark"];
}) {
  const dragContext = useContext(ReviewCardDragContext);
  const [body, setBody] = useState("");
  const [sendToAgent, setSendToAgent] = useState<boolean | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  const exactRecipient = fileOwnerMode || storedRecipientMode;
  const recipientPlaceholder = fileOwnerMode ? "Choose file owner" : "Choose linked recipient";
  const activeTarget = useMemo(
    () => targets.find((t) => t.linkId === selectedLinkId) ?? (exactRecipient ? null : targets[0] ?? null),
    [targets, selectedLinkId, exactRecipient],
  );
  const mentionedTarget = useMemo(
    () => exactRecipient ? null : matchMentionedTarget(body, targets),
    [body, targets, exactRecipient],
  );
  const effectiveSendTarget = mentionedTarget ?? ((sendToAgent ?? fileOwnerMode) ? activeTarget : null);
  const isBusy = ownerSaving || busy || sendPhase === "saving" || sendPhase === "sending";
  const isResolved = mark?.thread.state === "closed";
  const isReady = Boolean(mark && mark.addressed_version !== null && !isResolved);

  useEffect(() => {
    setBody("");
  }, [mark?.thread.id, draftAnchor?.page, draftAnchor?.x, draftAnchor?.y]);

  useEffect(() => {
    if (exactRecipient) setSendToAgent(null);
  }, [exactRecipient, mark?.thread.id, draftAnchor?.page, draftAnchor?.x, draftAnchor?.y]);

  useEffect(() => {
    if (!minimized) {
      const raf = window.requestAnimationFrame(() => {
        inputRef.current?.focus({ preventScroll: true });
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [minimized, mark?.thread.id, draftAnchor]);

  useEffect(() => {
    if (!minimized && bodyScrollRef.current) {
      bodyScrollRef.current.scrollTop = bodyScrollRef.current.scrollHeight;
    }
  }, [minimized, mark?.entries.length]);

  if (minimized) {
    return (
      <button
        type="button"
        className="pdf-mark-pin-badge"
        aria-label={`Restore Note ${number}`}
        title={`Restore Note ${number}`}
        onClick={onRestore}
      >
        <span className="pdf-mark-pin-num">{isReady ? "✓" : number}</span>
        <span className="pdf-mark-pin-lbl">
          {mark ? `Note ${number}` : "Draft"}
        </span>
        <Maximize2 size={12} aria-hidden="true" />
      </button>
    );
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = body.trim();
    if (!trimmed || isBusy) return;
    try {
      if (draftAnchor) {
        await onCreateMark(draftAnchor, trimmed, effectiveSendTarget);
      } else if (mark) {
        await onReplyMark(mark, trimmed, effectiveSendTarget);
      }
      setBody("");
    } catch {
      // Keep reply text intact if save/send fails.
    }
  };

  return (
    <section
      className="pdf-beside-card"
      role="dialog"
      aria-label={mark ? `Comment thread ${number}` : `New note ${number}`}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <header
        className="pdf-beside-head"
        data-draggable={dragContext?.draggable ? "true" : undefined}
        data-dragging={dragContext?.dragging ? "true" : undefined}
        {...(dragContext?.draggable ? dragContext.handleProps : undefined)}
      >
        {dragContext?.draggable ? (
          <GripVertical
            className="pdf-beside-grip"
            size={13}
            aria-hidden="true"
          />
        ) : null}
        <span className="pdf-mark-pin-num">{number}</span>
        <span className="pdf-beside-meta">
          {mark
            ? [
                mark.entries[0]?.author.label || mark.entries[0]?.author.id,
                `p.${mark.page}`,
                mark.agent ? `@${mark.agent}` : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : `New note · p.${draftAnchor?.page ?? 1}`}
        </span>
        {mark ? (
          <button
            type="button"
            className="pdf-beside-icon"
            disabled={isBusy}
            aria-label={isResolved ? "Reopen" : "Resolve"}
            title={isResolved ? "Reopen thread" : "Resolve thread"}
            onClick={() => void onResolveMark(mark, !isResolved)}
          >
            {isResolved ? (
              <RotateCcw size={13} aria-hidden="true" />
            ) : (
              <Check size={13} aria-hidden="true" />
            )}
          </button>
        ) : null}
        <button
          type="button"
          className="pdf-beside-icon"
          disabled={isBusy}
          aria-label={mark ? "Delete thread" : "Discard draft"}
          title={mark ? "Delete thread" : "Discard draft"}
          onClick={() => {
            if (mark) void onDeleteMark(mark);
            else onClose();
          }}
        >
          <Trash2 size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="pdf-beside-icon"
          aria-label="Minimize"
          title="Minimize to pin"
          onClick={onMinimize}
        >
          <Minimize2 size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="pdf-beside-icon"
          aria-label="Close"
          title="Close (Esc)"
          onClick={onClose}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </header>

      {mark ? (
        <>
          <div className="pdf-beside-body" ref={bodyScrollRef}>
            {mark.working ? (
              <div className="pdf-beside-notice">
                <span className="pdf-status-spinner" aria-hidden="true" />
                <span>Waiting for @{mark.agent || activeTarget?.label || "agent"}…</span>
              </div>
            ) : null}
            {mark.entries.map((entry) => {
              const authorLabel = entry.author.label || entry.author.id || "User";
              const isAi = entry.author.type === "agent";
              return (
                <article key={entry.id} className="pdf-beside-entry">
                  <span
                    className={`pdf-beside-avatar${isAi ? " is-ai" : ""}`}
                    aria-hidden="true"
                  >
                    {authorLabel.slice(0, 1).toUpperCase()}
                  </span>
                  <div className="pdf-beside-entry-content">
                    <div className="pdf-beside-entry-meta">
                      <strong>{authorLabel}</strong>
                      <span>{formatRelativeTime(entry.created_at)}</span>
                    </div>
                    <p className="pdf-beside-entry-body">{entry.body}</p>
                  </div>
                </article>
              );
            })}
          </div>

          <form className="pdf-beside-reply-form" onSubmit={(e) => void handleSubmit(e)}>
            {targets.length > 0 ? (
              <div className="pdf-beside-send-row">
                <label className="pdf-beside-send-toggle">
                  <input
                    type="checkbox"
                    checked={Boolean(effectiveSendTarget)}
                    disabled={isBusy || Boolean(mentionedTarget) || (exactRecipient && !activeTarget)}
                    onChange={(e) => setSendToAgent(e.target.checked)}
                  />
                  <span>
                    {mentionedTarget
                      ? `Will send to @${mentionedTarget.label}`
                      : "Send to"}
                  </span>
                </label>
                {!mentionedTarget ? (
                  <select
                    className="pdf-agent-select is-compact"
                    aria-label="Agent recipient for comment reply"
                    disabled={isBusy}
                    value={activeTarget?.linkId ?? ""}
                    onChange={(e) => onSelectLinkId(e.target.value)}
                  >
                    {exactRecipient && !activeTarget ? <option value="" disabled>{recipientPlaceholder}</option> : null}
                    {targets.map((t) => (
                      <option key={t.linkId} value={t.linkId}>
                        @{t.label}
                      </option>
                    ))}
                  </select>
                ) : null}
                {dirty && effectiveSendTarget ? (
                  <span className="pdf-saves-first-pill">Saves first</span>
                ) : null}
              </div>
            ) : null}

            {recipientUnavailableReason ? (
              <p className="pdf-inline-hint" role="status">{recipientUnavailableReason}</p>
            ) : null}
            <div className="pdf-beside-reply-box">
              <input
                ref={(el) => {
                  inputRef.current = el;
                }}
                type="text"
                value={body}
                readOnly={isBusy}
                aria-label="Reply to comment thread"
                placeholder={
                  targets.length > 0 && !exactRecipient
                    ? "Reply or @agent…"
                    : "Write a reply…"
                }
                onChange={(e) => setBody(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && isImeComposing(e)) {
                    e.preventDefault();
                  }
                }}
              />
              <button
                type="submit"
                className="pdf-beside-send-btn"
                aria-label={effectiveSendTarget ? "Send reply to agent" : "Add reply"}
                disabled={!body.trim() || isBusy}
              >
                {effectiveSendTarget ? (
                  <Send size={12} aria-hidden="true" />
                ) : (
                  <ArrowUp size={13} aria-hidden="true" />
                )}
              </button>
            </div>

            {sendPhase === "saving" ? (
              <div className="pdf-inline-status is-saving" role="status" aria-live="polite">
                <span className="pdf-status-spinner" aria-hidden="true" />
                <span>Saving first…</span>
              </div>
            ) : sendPhase === "sending" ? (
              <div className="pdf-inline-status is-sending" role="status" aria-live="polite">
                <span className="pdf-status-spinner" aria-hidden="true" />
                <span>
                  Sending to @{effectiveSendTarget?.label ?? activeTarget?.label ?? "agent"}…
                </span>
              </div>
            ) : sendPhase === "error" || sendError ? (
              <div className="pdf-inline-status is-error" role="alert">
                <AlertCircle size={12} aria-hidden="true" />
                <span>{sendError || "Failed to send reply."}</span>
              </div>
            ) : null}
          </form>
        </>
      ) : (
        <form
          className="pdf-beside-draft-form"
          onSubmit={(e) => void handleSubmit(e)}
        >
          <textarea
            ref={(el) => {
              inputRef.current = el;
            }}
            aria-label="What should change, and how?"
            placeholder="What should change, and how?"
            value={body}
            readOnly={isBusy}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if (shouldSubmitComposerKey(e, "mod-enter")) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          {targets.length > 0 ? (
            <div className="pdf-beside-send-row">
              <label className="pdf-beside-send-toggle">
                <input
                  type="checkbox"
                  checked={Boolean(effectiveSendTarget)}
                  disabled={isBusy || Boolean(mentionedTarget) || (exactRecipient && !activeTarget)}
                  onChange={(e) => setSendToAgent(e.target.checked)}
                />
                <span>
                  {mentionedTarget
                    ? `Send to @${mentionedTarget.label}`
                    : "Send to"}
                </span>
              </label>
              {!mentionedTarget ? (
                <select
                  className="pdf-agent-select is-compact"
                  aria-label="Agent recipient for new note"
                  disabled={isBusy}
                  value={activeTarget?.linkId ?? ""}
                  onChange={(e) => onSelectLinkId(e.target.value)}
                >
                  {exactRecipient && !activeTarget ? <option value="" disabled>{recipientPlaceholder}</option> : null}
                  {targets.map((t) => (
                    <option key={t.linkId} value={t.linkId}>
                      @{t.label}
                    </option>
                  ))}
                </select>
              ) : null}
              {dirty && effectiveSendTarget ? (
                <span className="pdf-saves-first-pill">Saves first</span>
              ) : null}
            </div>
          ) : null}
          <div className="pdf-beside-draft-actions">
            <button
              type="submit"
              className="pdf-inline-send"
              disabled={!body.trim() || isBusy}
            >
              {effectiveSendTarget ? "Save & Send" : "Save note"}
            </button>
          </div>
          {sendPhase === "error" || sendError ? (
            <div className="pdf-inline-status is-error" role="alert">
              <AlertCircle size={12} aria-hidden="true" />
              <span>{sendError || "Could not save note."}</span>
            </div>
          ) : null}
        </form>
      )}
    </section>
  );
}

export function PdfMarkFloatingCard({
  stageRef,
  scrollRef,
  positionKey,
  pageCount,
  displayWidth,
  zoom,
  sheetDimensions = DEFAULT_PDF_SHEET_SIZE,
  jumpSeq = 0,
  activeMark,
  draftAnchor,
  nextMarkNumber = 1,
  minimized,
  onMinimize,
  onRestore,
  onClose,
  targets,
  selectedLinkId,
  onSelectLinkId,
  fileOwnerMode = false,
  storedRecipientMode = false,
  recipientUnavailableReason,
  ownerSaving = false,
  dirty = false,
  sendPhase = "idle",
  sendError = null,
  busy = false,
  onCreateMark,
  onReplyMark,
  onResolveMark,
  onDeleteMark,
}: PdfMarkFloatingCardProps) {
  if (!activeMark && !draftAnchor) return null;

  const anchor = draftAnchor ?? (activeMark ? markToReviewAnchor(activeMark) : null);
  const targetPage = anchor?.page ?? null;
  const detached = Boolean(
    !draftAnchor &&
      activeMark &&
      pageCount > 0 &&
      activeMark.page > pageCount,
  );
  const activeCardKey = draftAnchor
    ? `draft:${draftAnchor.page}:${draftAnchor.x}:${draftAnchor.y}`
    : activeMark!.thread.id;
  const number = activeMark?.number ?? nextMarkNumber;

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
      card={
        <PdfBesideMarkCardBody
          mark={activeMark}
          draftAnchor={draftAnchor}
          number={number}
          minimized={minimized}
          onMinimize={onMinimize}
          onRestore={onRestore}
          onClose={onClose}
          targets={targets}
          selectedLinkId={selectedLinkId}
          onSelectLinkId={onSelectLinkId}
          fileOwnerMode={fileOwnerMode}
          storedRecipientMode={storedRecipientMode}
          recipientUnavailableReason={recipientUnavailableReason}
          ownerSaving={ownerSaving}
          dirty={dirty}
          sendPhase={sendPhase}
          sendError={sendError}
          busy={busy}
          onCreateMark={onCreateMark}
          onReplyMark={onReplyMark}
          onResolveMark={onResolveMark}
          onDeleteMark={onDeleteMark}
        />
      }
    />
  );
}
