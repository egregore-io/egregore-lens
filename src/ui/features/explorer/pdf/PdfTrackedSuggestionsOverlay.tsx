import type { MouseEvent, PointerEvent } from "react";
import { Check, MessageSquare, Sparkles, X } from "lucide-react";
import type { ReviewSuggestion } from "@/runtime/types/reviews";

export interface PdfTrackedSuggestionsOverlayProps {
  /** 1-based original PDF page number matching `ReviewSuggestion.page`, or null for blank/inserted pages. */
  pageNumber: number | null;
  suggestions: readonly ReviewSuggestion[];
  currentBaseHash?: string | null;
  busy?: boolean;
  activeSuggestionId?: string | null;
  onAccept: (suggestion: ReviewSuggestion) => void;
  onReject: (suggestion: ReviewSuggestion) => void;
  onFollowUp: (suggestion: ReviewSuggestion) => void;
}

function stopSheetPointer(event: PointerEvent<HTMLElement> | MouseEvent<HTMLElement>): void {
  event.stopPropagation();
}

function suggestionFormSummary(suggestion: ReviewSuggestion): string {
  const payload = suggestion.payload ?? {};
  const fieldName =
    typeof payload.fieldName === "string"
      ? payload.fieldName
      : typeof payload.field_name === "string"
        ? payload.field_name
        : typeof payload.name === "string"
          ? payload.name
          : suggestion.anchor_key || "Field";
  const value =
    payload.fieldValue !== undefined
      ? String(payload.fieldValue)
      : payload.value !== undefined
        ? String(payload.value)
        : suggestion.after_text;
  return `${fieldName}: ${value}`;
}

function SuggestionControls({
  suggestion,
  busy,
  outOfDate,
  onAccept,
  onReject,
  onFollowUp,
}: {
  suggestion: ReviewSuggestion;
  busy: boolean;
  outOfDate: boolean;
  onAccept: (suggestion: ReviewSuggestion) => void;
  onReject: (suggestion: ReviewSuggestion) => void;
  onFollowUp: (suggestion: ReviewSuggestion) => void;
}) {
  return (
    <div
      className="pdf-sug-controls"
      role="group"
      aria-label={`Actions for @${suggestion.author} suggestion`}
      onPointerDown={stopSheetPointer}
      onMouseDown={stopSheetPointer}
      onClick={stopSheetPointer}
    >
      <span className="pdf-sug-controls-meta">@{suggestion.author}</span>
      {outOfDate ? (
        <span
          className="pdf-sug-stale-badge"
          title="This suggestion targets an older version of the PDF."
        >
          Out of date
        </span>
      ) : null}
      <button
        type="button"
        className="pdf-sug-btn is-accept"
        disabled={busy || outOfDate}
        title={outOfDate ? "This suggestion is out of date with the current PDF." : undefined}
        aria-label={`Accept @${suggestion.author} suggestion`}
        onClick={(e) => {
          e.stopPropagation();
          onAccept(suggestion);
        }}
      >
        <Check size={11} aria-hidden="true" />
        <span>Accept</span>
      </button>
      <button
        type="button"
        className="pdf-sug-btn is-reject"
        disabled={busy}
        aria-label={`Reject @${suggestion.author} suggestion`}
        onClick={(e) => {
          e.stopPropagation();
          onReject(suggestion);
        }}
      >
        <X size={11} aria-hidden="true" />
        <span>Reject</span>
      </button>
      <button
        type="button"
        className="pdf-sug-btn is-follow"
        disabled={busy}
        aria-label={`Follow up with @${suggestion.author}`}
        onClick={(e) => {
          e.stopPropagation();
          onFollowUp(suggestion);
        }}
      >
        <MessageSquare size={11} aria-hidden="true" />
        <span>Follow up</span>
      </button>
    </div>
  );
}

function SuggestionBody({ suggestion }: { suggestion: ReviewSuggestion }) {
  if (suggestion.kind === "text_replace") {
    return (
      <div className="pdf-sug-diff">
        {suggestion.before_text ? (
          <del className="pdf-sug-del">{suggestion.before_text}</del>
        ) : null}
        {suggestion.after_text ? (
          <ins className="pdf-sug-ins">{suggestion.after_text}</ins>
        ) : (
          <span className="pdf-sug-tag">Delete text</span>
        )}
        <span className="pdf-sug-author">@{suggestion.author}</span>
      </div>
    );
  }

  if (suggestion.kind === "text_insert") {
    return (
      <div className="pdf-sug-diff">
        <ins className="pdf-sug-ins">
          {suggestion.after_text || suggestion.summary || "Insert text"}
        </ins>
        <span className="pdf-sug-author">@{suggestion.author}</span>
      </div>
    );
  }

  if (suggestion.kind === "highlight") {
    return (
      <div className="pdf-sug-banner-body">
        <span className="pdf-sug-tag">Highlight</span>
        <span className="pdf-sug-summary">
          {suggestion.summary || suggestion.after_text || "Suggested highlight"}
        </span>
        <span className="pdf-sug-author">@{suggestion.author}</span>
      </div>
    );
  }

  if (suggestion.kind === "whiteout") {
    return (
      <div className="pdf-sug-banner-body">
        <span className="pdf-sug-tag">Whiteout</span>
        <span className="pdf-sug-summary">
          {suggestion.summary || suggestion.before_text || "Cover region"}
        </span>
        <span className="pdf-sug-author">@{suggestion.author}</span>
      </div>
    );
  }

  if (suggestion.kind === "form_value") {
    return (
      <div className="pdf-sug-banner-body">
        <span className="pdf-sug-tag">Form</span>
        <span className="pdf-sug-summary">{suggestionFormSummary(suggestion)}</span>
        <span className="pdf-sug-author">@{suggestion.author}</span>
      </div>
    );
  }

  if (suggestion.kind === "note") {
    return (
      <div className="pdf-sug-banner-body">
        <span className="pdf-sug-tag">Note</span>
        <span className="pdf-sug-summary">
          {suggestion.after_text || suggestion.summary || "Suggested note"}
        </span>
        <span className="pdf-sug-author">@{suggestion.author}</span>
      </div>
    );
  }

  return (
    <div className="pdf-sug-banner-body">
      <span className="pdf-sug-tag">
        <Sparkles size={10} aria-hidden="true" />
        <span>PDF patch</span>
      </span>
      <span className="pdf-sug-summary">
        {suggestion.summary || suggestion.after_text || "Suggested PDF patch"}
      </span>
      <span className="pdf-sug-author">@{suggestion.author}</span>
    </div>
  );
}

export function PdfTrackedSuggestionsOverlay({
  pageNumber,
  suggestions,
  currentBaseHash = null,
  busy = false,
  activeSuggestionId = null,
  onAccept,
  onReject,
  onFollowUp,
}: PdfTrackedSuggestionsOverlayProps) {
  if (pageNumber === null) return null;
  const pendingForPage = suggestions.filter(
    (s) => s.status === "pending" && s.page === pageNumber,
  );
  if (pendingForPage.length === 0) return null;

  const isOutOfDate = (sug: ReviewSuggestion): boolean =>
    Boolean(currentBaseHash && sug.base_hash && sug.base_hash !== currentBaseHash);

  const pinnedSuggestions = pendingForPage.filter(
    (s) => s.rect === null || s.kind === "pdf_patch",
  );
  const anchoredSuggestions = pendingForPage.filter(
    (s) => s.rect !== null && s.kind !== "pdf_patch",
  );

  return (
    <div
      className="pdf-sug-layer"
      aria-label={`Tracked AI suggestions on page ${pageNumber}`}
    >
      {pinnedSuggestions.length > 0 ? (
        <div className="pdf-sug-pinned-stack">
          {pinnedSuggestions.map((sug) => {
            const outOfDate = isOutOfDate(sug);
            return (
              <div
                key={sug.id}
                className={`pdf-sug-pinned-card is-${sug.kind}${
                  activeSuggestionId === sug.id ? " is-active" : ""
                }${outOfDate ? " is-stale" : ""}`}
                data-suggestion-id={sug.id}
                onPointerDown={stopSheetPointer}
                onMouseDown={stopSheetPointer}
                onClick={stopSheetPointer}
              >
                <SuggestionBody suggestion={sug} />
                <SuggestionControls
                  suggestion={sug}
                  busy={busy}
                  outOfDate={outOfDate}
                  onAccept={onAccept}
                  onReject={onReject}
                  onFollowUp={onFollowUp}
                />
              </div>
            );
          })}
        </div>
      ) : null}

      {anchoredSuggestions.map((sug) => {
        const rect = sug.rect!;
        const alignRight = rect.x > 0.55;
        const placeAbove = rect.y > 0.78;
        const outOfDate = isOutOfDate(sug);
        return (
          <div
            key={sug.id}
            className={`pdf-sug-anchor is-${sug.kind}${
              activeSuggestionId === sug.id ? " is-active" : ""
            }${alignRight ? " is-align-right" : ""}${
              placeAbove ? " is-controls-above" : ""
            }${outOfDate ? " is-stale" : ""}`}
            data-suggestion-id={sug.id}
            style={{
              left: `${Math.max(0, Math.min(0.96, rect.x)) * 100}%`,
              top: `${Math.max(0, Math.min(0.96, rect.y)) * 100}%`,
              width: `${Math.max(0.08, Math.min(1 - rect.x, rect.width)) * 100}%`,
              minHeight: `${Math.max(0.028, Math.min(1 - rect.y, rect.height)) * 100}%`,
            }}
            onPointerDown={stopSheetPointer}
            onMouseDown={stopSheetPointer}
            onClick={stopSheetPointer}
          >
            <div className="pdf-sug-region-card">
              <SuggestionBody suggestion={sug} />
            </div>
            <SuggestionControls
              suggestion={sug}
              busy={busy}
              outOfDate={outOfDate}
              onAccept={onAccept}
              onReject={onReject}
              onFollowUp={onFollowUp}
            />
          </div>
        );
      })}
    </div>
  );
}
