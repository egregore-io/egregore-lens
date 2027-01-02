import { useCallback, useEffect, useRef } from "react";
import { History, Redo2, RotateCcw, Undo2, X } from "lucide-react";
import type { ReviewVersion, ReviewVersionKind } from "@/runtime/types/reviews";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import type { PdfUndoEntry, PdfUndoEntryKind } from "./pdfDocumentModel";

export interface PdfHistoryDrawerProps {
  open: boolean;
  onClose: () => void;
  undoEntries: readonly PdfUndoEntry[];
  redoEntries: readonly PdfUndoEntry[];
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  versions: readonly ReviewVersion[];
  currentVersionNumber?: number | null;
  pendingSuggestionsCount?: number;
  restoringVersion?: number | null;
  busy?: boolean;
  onRestoreVersion: (versionNumber: number) => void;
}

function versionKindLabel(kind: ReviewVersionKind | undefined): string {
  switch (kind) {
    case "initial":
      return "Initial";
    case "ai_accepted":
      return "AI accepted";
    case "auto_before_send":
      return "Before send";
    case "restore":
      return "Restored";
    case "return":
      return "Agent draft";
    case "manual":
    default:
      return "Manual";
  }
}

function defaultVersionSummary(kind: ReviewVersionKind | undefined): string {
  switch (kind) {
    case "initial":
      return "Initial PDF baseline";
    case "ai_accepted":
      return "Accepted AI suggestion";
    case "auto_before_send":
      return "Auto-saved before sending";
    case "restore":
      return "Restored earlier version";
    case "manual":
    default:
      return "Manual edit";
  }
}

function undoKindLabel(kind: PdfUndoEntryKind): string {
  switch (kind) {
    case "ai_accept":
      return "AI accept";
    case "ai_reject":
      return "AI reject";
    case "restore":
      return "Restore";
    case "manual":
    default:
      return "Manual";
  }
}

export function PdfHistoryDrawer({
  open,
  onClose,
  undoEntries,
  redoEntries,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  versions,
  currentVersionNumber = null,
  pendingSuggestionsCount = 0,
  restoringVersion = null,
  busy = false,
  onRestoreVersion,
}: PdfHistoryDrawerProps) {
  const drawerRef = useRef<HTMLElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const closeAndRestoreFocus = useCallback(() => {
    onClose();
    const prev = previousFocusRef.current;
    if (prev && prev.isConnected) {
      window.requestAnimationFrame(() => prev.focus({ preventScroll: true }));
    }
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    drawerRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, closeAndRestoreFocus]);

  if (!open) return null;

  const visibleVersions = versions
    .filter((v) => v.kind !== "return")
    .slice()
    .sort((a, b) => b.number - a.number);

  const effectiveCurrent =
    currentVersionNumber ?? visibleVersions[0]?.number ?? null;

  const reversedUndo = undoEntries.slice().reverse();
  const reversedRedo = redoEntries.slice().reverse();

  return (
    <>
      <div
        className="pdf-history-backdrop"
        aria-hidden="true"
        onClick={closeAndRestoreFocus}
      />
      <aside
        ref={drawerRef}
        className="pdf-history-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="History and unified undo"
        tabIndex={-1}
      >
        <div className="pdf-history-head">
          <div className="pdf-history-title-wrap">
            <History size={14} aria-hidden="true" />
            <span className="pdf-history-title">History &amp; Unified Undo</span>
          </div>
          <button
            type="button"
            className="pdf-history-close"
            aria-label="Close history drawer"
            title="Close"
            onClick={closeAndRestoreFocus}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="pdf-history-body">
          {/* Top Section: Unified Undo Stack */}
          <section className="pdf-history-sec" aria-label="Unified undo stack">
            <div className="pdf-history-sec-head">
              <span>Unified Undo (Ctrl Z / Ctrl Shift Z)</span>
              <div className="pdf-history-undo-btns">
                <button
                  type="button"
                  className="pdf-history-mini-btn"
                  disabled={!canUndo || busy}
                  aria-label="Undo last action"
                  onClick={onUndo}
                >
                  <Undo2 size={11} aria-hidden="true" />
                  <span>Undo</span>
                </button>
                <button
                  type="button"
                  className="pdf-history-mini-btn"
                  disabled={!canRedo || busy}
                  aria-label="Redo last undone action"
                  onClick={onRedo}
                >
                  <Redo2 size={11} aria-hidden="true" />
                  <span>Redo</span>
                </button>
              </div>
            </div>

            {reversedUndo.length === 0 && reversedRedo.length === 0 ? (
              <p className="pdf-history-empty">
                Manual edits, accepted AI suggestions, and rejections share this undo stack.
              </p>
            ) : (
              <div className="pdf-undo-list">
                {reversedRedo.map((entry, idx) => (
                  <div
                    key={`redo-${idx}-${entry.label}`}
                    className="pdf-undo-item is-undone"
                  >
                    <span className="pdf-undo-label" title={entry.label}>
                      {entry.label}
                    </span>
                    <span className="pdf-kind-badge">Redo</span>
                  </div>
                ))}
                {reversedUndo.map((entry, idx) => {
                  const isAi =
                    entry.kind === "ai_accept" || entry.kind === "ai_reject";
                  return (
                    <div
                      key={`undo-${idx}-${entry.label}`}
                      className="pdf-undo-item"
                    >
                      <span className="pdf-undo-label" title={entry.label}>
                        {entry.label}
                      </span>
                      <span
                        className={`pdf-kind-badge${isAi ? " is-ai" : ""}`}
                      >
                        {idx === 0 ? "Next Ctrl Z" : undoKindLabel(entry.kind)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Main Section: Version History */}
          <section className="pdf-history-sec" aria-label="Version history">
            <div className="pdf-history-sec-head">
              <span>Version History</span>
              <span>
                {visibleVersions.length}{" "}
                {visibleVersions.length === 1 ? "version" : "versions"}
              </span>
            </div>

            {visibleVersions.length === 0 ? (
              <p className="pdf-history-empty">No saved versions yet.</p>
            ) : (
              <div className="pdf-ver-list">
                {visibleVersions.map((ver) => {
                  const isCurrent = ver.number === effectiveCurrent;
                  const kind = ver.kind ?? "manual";
                  const mergedCount = ver.merged_count ?? 1;
                  const summary = ver.summary?.trim() || defaultVersionSummary(kind);
                  const timestamp = ver.updated_at ?? ver.created_at;
                  const isRestoring = restoringVersion === ver.number;
                  const hasLegacyEdits = (ver.edits?.length ?? 0) > 0;

                  return (
                    <article
                      key={ver.number}
                      className="pdf-ver-card"
                      aria-current={isCurrent ? "true" : undefined}
                    >
                      <div className="pdf-ver-top">
                        <div className="pdf-ver-badges">
                          <span className="pdf-ver-tag">v{ver.number}</span>
                          <span
                            className={`pdf-kind-badge${
                              kind === "ai_accepted" ? " is-ai" : ""
                            }`}
                          >
                            {versionKindLabel(kind)}
                          </span>
                          {mergedCount > 1 ? (
                            <span className="pdf-kind-badge is-merged">
                              {mergedCount} quick saves merged
                            </span>
                          ) : null}
                          {hasLegacyEdits ? (
                            <span className="pdf-kind-badge">Legacy overlays</span>
                          ) : null}
                          {isCurrent && pendingSuggestionsCount > 0 ? (
                            <span className="pdf-kind-badge is-pending">
                              {pendingSuggestionsCount} AI pending
                            </span>
                          ) : null}
                        </div>

                        {!isCurrent ? (
                          <button
                            type="button"
                            className="pdf-history-mini-btn"
                            disabled={busy || restoringVersion !== null || hasLegacyEdits}
                            title={
                              hasLegacyEdits
                                ? "Legacy overlay version — cannot restore as raw PDF bytes"
                                : undefined
                            }
                            aria-label={`Restore v${ver.number}`}
                            onClick={() => onRestoreVersion(ver.number)}
                          >
                            <RotateCcw size={10} aria-hidden="true" />
                            <span>{isRestoring ? "Restoring…" : "Restore"}</span>
                          </button>
                        ) : (
                          <span className="pdf-ver-current-lbl">Current</span>
                        )}
                      </div>

                      <div className="pdf-ver-summary">{summary}</div>
                      <div className="pdf-ver-meta">
                        <span>{ver.author || "You"}</span>
                        <span>{formatRelativeTime(timestamp)}</span>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </aside>
    </>
  );
}
