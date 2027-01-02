import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { AlertCircle, ArrowUp, MessageSquare, Sparkles, X } from "lucide-react";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { ReviewSuggestionRect } from "@/runtime/types/reviews";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import {
  clampCardPosition,
  finalizeCardPlacement,
  type CardPlacement,
  type RectBounds,
} from "../review/reviewCardPosition";

export interface PdfInlineAskSelection {
  /** 1-based page number. */
  page: number;
  /** Where the page stands now, when pages were moved. */
  shownPage?: number;
  rect: ReviewSuggestionRect;
  quote?: string;
  anchorKey?: string;
  label?: string;
}

export type PdfAiSendPhase = "idle" | "saving" | "sending" | "error";

export interface PdfInlineAskPopoverProps {
  open: boolean;
  selection: PdfInlineAskSelection | null;
  /** Selection rect in the same coordinate space as `containerBounds` (e.g. stage-relative px). */
  anchorBounds?: RectBounds | null;
  /** Scroll/stage pane bounds in px so the popover clamps cleanly at 630px–740px. */
  containerBounds?: RectBounds | null;
  targets: readonly CommentDeliveryTarget[];
  selectedLinkId: string;
  onSelectLinkId: (linkId: string) => void;
  fileOwnerMode?: boolean;
  ownerSaving?: boolean;
  deliveryUnavailableReason?: string | null;
  dirty?: boolean;
  phase?: PdfAiSendPhase;
  errorMessage?: string | null;
  initialPrompt?: string;
  onSend: (prompt: string, target: CommentDeliveryTarget) => Promise<void> | void;
  onSwitchToComment: (selection: PdfInlineAskSelection) => void;
  onClose: () => void;
}

const QUICK_COMMANDS = ["Tighten", "Verify figures", "Make executive"] as const;
const POPOVER_DESIRED_WIDTH = 352;
const POPOVER_EST_HEIGHT = 178;
const POPOVER_EDGE_PAD = 8;

function computePopoverPlacement(
  anchorBounds: RectBounds,
  containerBounds: RectBounds,
): CardPlacement {
  const paneW = Math.max(220, containerBounds.right - containerBounds.left - POPOVER_EDGE_PAD * 2);
  const width = Math.min(POPOVER_DESIRED_WIDTH, paneW);
  const innerBounds: RectBounds = {
    left: containerBounds.left + POPOVER_EDGE_PAD,
    top: containerBounds.top + POPOVER_EDGE_PAD,
    right: Math.max(containerBounds.left + POPOVER_EDGE_PAD, containerBounds.right - POPOVER_EDGE_PAD),
    bottom: Math.max(containerBounds.top + POPOVER_EDGE_PAD, containerBounds.bottom - POPOVER_EDGE_PAD),
  };

  const spaceBelow = innerBounds.bottom - (anchorBounds.bottom + 8);
  const spaceAbove = anchorBounds.top - 8 - innerBounds.top;
  const preferredY =
    spaceBelow >= POPOVER_EST_HEIGHT || spaceBelow >= spaceAbove
      ? anchorBounds.bottom + 8
      : anchorBounds.top - POPOVER_EST_HEIGHT - 8;

  const clamped = clampCardPosition(
    { x: anchorBounds.left, y: preferredY },
    innerBounds,
    { width, height: POPOVER_EST_HEIGHT },
  );
  return finalizeCardPlacement({ ...clamped, maxWidth: width }, innerBounds);
}

export function PdfInlineAskPopover({
  open,
  selection,
  anchorBounds = null,
  containerBounds = null,
  targets,
  selectedLinkId,
  onSelectLinkId,
  fileOwnerMode = false,
  ownerSaving = false,
  deliveryUnavailableReason = null,
  dirty = false,
  phase = "idle",
  errorMessage = null,
  initialPrompt = "",
  onSend,
  onSwitchToComment,
  onClose,
}: PdfInlineAskPopoverProps) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setPrompt(initialPrompt);
  }, [open, initialPrompt, selection?.page, selection?.anchorKey, selection?.quote]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  const activeTarget = useMemo(
    () => targets.find((t) => t.linkId === selectedLinkId) ?? (fileOwnerMode ? null : targets[0] ?? null),
    [targets, selectedLinkId, fileOwnerMode],
  );
  const busy = ownerSaving || phase === "saving" || phase === "sending";
  const hasAgent = Boolean(activeTarget);

  const placement = useMemo(() => {
    if (!anchorBounds || !containerBounds) return null;
    return computePopoverPlacement(anchorBounds, containerBounds);
  }, [anchorBounds, containerBounds]);

  if (!open || !selection) return null;

  const closeAndRestoreFocus = () => {
    onClose();
    const prev = previousFocusRef.current;
    if (prev && prev.isConnected) {
      window.requestAnimationFrame(() => prev.focus({ preventScroll: true }));
    }
  };

  const dispatchPrompt = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || !activeTarget || busy) return;
    try {
      await onSend(trimmed, activeTarget);
      setPrompt("");
    } catch {
      // Keep prompt intact on error so the user never loses their text.
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void dispatchPrompt(prompt);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      if (isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
    }
  };

  const snippet = selection.quote?.trim() || selection.label?.trim() || `Page ${selection.shownPage ?? selection.page} selection`;
  const truncatedSnippet = snippet.length > 72 ? `${snippet.slice(0, 71)}…` : snippet;

  return (
    <section
      className={`pdf-inline-ask${placement ? " is-anchored" : ""}`}
      role="dialog"
      aria-label="Ask AI about selection"
      style={
        placement
          ? {
              left: `${placement.x}px`,
              top: `${placement.y}px`,
              maxWidth: placement.maxWidth ? `${placement.maxWidth}px` : undefined,
              maxHeight: placement.maxHeight ? `${placement.maxHeight}px` : undefined,
            }
          : undefined
      }
      onKeyDown={handleKeyDown}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="pdf-inline-ask-top">
        <div className="pdf-inline-ask-context">
          <select
            className="pdf-agent-select"
            aria-label="Select agent"
            disabled={busy || targets.length === 0}
            value={activeTarget?.linkId ?? ""}
            onChange={(e) => onSelectLinkId(e.target.value)}
          >
            {!hasAgent ? (
              <option value="" disabled>{targets.length ? "Choose file owner" : "No agent configured"}</option>
            ) : null}
            {targets.map((t) => (
              <option key={t.linkId} value={t.linkId}>
                @{t.label}
              </option>
            ))}
          </select>
          <span className="pdf-inline-ask-snippet" title={snippet}>
            {truncatedSnippet}
          </span>
        </div>

        <div className="pdf-inline-ask-top-right">
          {dirty ? (
            <span
              className="pdf-saves-first-pill"
              title="Unsaved manual edits will be saved before sending"
            >
              Saves first
            </span>
          ) : null}
          <button
            type="button"
            className="pdf-inline-close"
            aria-label="Close inline AI prompt"
            title="Close (Esc)"
            onClick={closeAndRestoreFocus}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="pdf-inline-chips" role="group" aria-label="Quick actions">
        {QUICK_COMMANDS.map((cmd) => (
          <button
            key={cmd}
            type="button"
            className="pdf-quick-chip"
            disabled={busy}
            onClick={() => {
              if (!activeTarget) {
                setPrompt(cmd);
                inputRef.current?.focus({ preventScroll: true });
                return;
              }
              setPrompt(cmd);
              void dispatchPrompt(cmd);
            }}
          >
            <Sparkles size={10} aria-hidden="true" />
            <span>{cmd}</span>
          </button>
        ))}
        <button
          type="button"
          className="pdf-quick-chip is-comment"
          disabled={busy}
          onClick={() => onSwitchToComment(selection)}
        >
          <MessageSquare size={10} aria-hidden="true" />
          <span>Comment</span>
        </button>
      </div>

      {!hasAgent ? (
        <p className="pdf-inline-hint" role="status">
          {deliveryUnavailableReason ||
            "No agent is linked to this project yet — configure a recipient to send prompts, or use Comment for a local note."}
        </p>
      ) : null}

      <form className="pdf-inline-form" onSubmit={handleSubmit}>
        <input
          ref={inputRef}
          type="text"
          className="pdf-inline-input"
          value={prompt}
          disabled={busy || !hasAgent}
          placeholder={
            activeTarget
              ? `Ask @${activeTarget.label} to edit or verify…`
              : "Configure an agent to ask…"
          }
          aria-label="Prompt for selected PDF region"
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && isImeComposing(e)) {
              e.preventDefault();
            }
          }}
        />
        <button
          type="submit"
          className="pdf-inline-send"
          disabled={busy || !hasAgent || !prompt.trim()}
          aria-label="Send prompt"
        >
          <ArrowUp size={12} aria-hidden="true" />
          <span>Send</span>
        </button>
      </form>

      {phase === "saving" ? (
        <div className="pdf-inline-status is-saving" role="status" aria-live="polite">
          <span className="pdf-status-spinner" aria-hidden="true" />
          <span>Saving first…</span>
        </div>
      ) : phase === "sending" ? (
        <div className="pdf-inline-status is-sending" role="status" aria-live="polite">
          <span className="pdf-status-spinner" aria-hidden="true" />
          <span>Sending to @{activeTarget?.label ?? "agent"}…</span>
        </div>
      ) : phase === "error" || errorMessage ? (
        <div className="pdf-inline-status is-error" role="alert">
          <AlertCircle size={12} aria-hidden="true" />
          <span>{errorMessage || "Could not send prompt."}</span>
        </div>
      ) : null}
    </section>
  );
}
