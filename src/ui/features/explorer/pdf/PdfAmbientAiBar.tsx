import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import { AlertCircle, ArrowUp } from "lucide-react";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import type { PdfAiSendPhase } from "./PdfInlineAskPopover";

export interface PdfAmbientAiBarProps {
  targets: readonly CommentDeliveryTarget[];
  selectedLinkId: string;
  onSelectLinkId: (linkId: string) => void;
  fileOwnerMode?: boolean;
  ownerSaving?: boolean;
  deliveryUnavailableReason?: string | null;
  dirty?: boolean;
  phase?: PdfAiSendPhase;
  errorMessage?: string | null;
  inputRef?: RefObject<HTMLInputElement | null>;
  /** Optional container ref; when provided, Cmd/Ctrl+K inside this container focuses the bar input. */
  scopeRef?: RefObject<HTMLElement | null>;
  onSend: (prompt: string, target: CommentDeliveryTarget) => Promise<void> | void;
}

export function PdfAmbientAiBar({
  targets,
  selectedLinkId,
  onSelectLinkId,
  fileOwnerMode = false,
  ownerSaving = false,
  deliveryUnavailableReason = null,
  dirty = false,
  phase = "idle",
  errorMessage = null,
  inputRef: externalInputRef,
  scopeRef,
  onSend,
}: PdfAmbientAiBarProps) {
  const [prompt, setPrompt] = useState("");
  const internalInputRef = useRef<HTMLInputElement | null>(null);
  const resolvedInputRef = externalInputRef ?? internalInputRef;

  const activeTarget = useMemo(
    () => targets.find((t) => t.linkId === selectedLinkId) ?? (fileOwnerMode ? null : targets[0] ?? null),
    [targets, selectedLinkId, fileOwnerMode],
  );
  const busy = ownerSaving || phase === "saving" || phase === "sending";
  const hasAgent = Boolean(activeTarget);

  useEffect(() => {
    if (!scopeRef) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const root = scopeRef.current;
      if (!root) return;
      const target = event.target instanceof Node ? event.target : null;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const inPane = target ? root.contains(target) : Boolean(active && root.contains(active));
      if (!inPane) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        resolvedInputRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [scopeRef, resolvedInputRef]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || !activeTarget || busy) return;
    try {
      await onSend(trimmed, activeTarget);
      setPrompt("");
    } catch {
      // Preserve prompt text so failed saves/sends are never silently dropped.
    }
  };

  return (
    <div className="pdf-ambient-wrap">
      {phase === "saving" || phase === "sending" || phase === "error" || errorMessage ? (
        <div
          className={`pdf-ambient-status${phase === "error" || errorMessage ? " is-error" : ""}`}
          role={phase === "error" || errorMessage ? "alert" : "status"}
          aria-live="polite"
        >
          {phase === "saving" ? (
            <>
              <span className="pdf-status-spinner" aria-hidden="true" />
              <span>Saving first…</span>
            </>
          ) : phase === "sending" ? (
            <>
              <span className="pdf-status-spinner" aria-hidden="true" />
              <span>Sending to @{activeTarget?.label ?? "agent"}…</span>
            </>
          ) : (
            <>
              <AlertCircle size={12} aria-hidden="true" />
              <span>{errorMessage || "Could not send prompt."}</span>
            </>
          )}
        </div>
      ) : null}

      <form
        className="pdf-ambient-bar"
        autoComplete="off"
        onSubmit={(e) => void handleSubmit(e)}
      >
        <select
          className="pdf-agent-select"
          aria-label="Choose agent"
          disabled={busy || targets.length === 0}
          value={activeTarget?.linkId ?? ""}
          onChange={(e) => onSelectLinkId(e.target.value)}
        >
          {!hasAgent ? (
            <option value="" disabled>{targets.length ? "Choose file owner" : "No agent"}</option>
          ) : null}
          {targets.map((t) => (
            <option key={t.linkId} value={t.linkId}>
              @{t.label}
            </option>
          ))}
        </select>

        <input
          ref={(el) => {
            (resolvedInputRef as { current: HTMLInputElement | null }).current = el;
          }}
          type="text"
          className="pdf-ambient-input"
          value={prompt}
          disabled={busy || !hasAgent}
          placeholder={
            activeTarget
              ? `Ask @${activeTarget.label} about this PDF… · Ctrl K`
              : deliveryUnavailableReason || "Link an agent to ask about this PDF…"
          }
          aria-label="Ask AI about this PDF"
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && isImeComposing(e)) {
              e.preventDefault();
            }
          }}
        />

        {dirty ? (
          <span
            className="pdf-saves-first-pill"
            title="Unsaved manual edits will be saved before sending"
          >
            Saves first
          </span>
        ) : null}

        <button
          type="submit"
          className="pdf-ambient-send"
          disabled={busy || !hasAgent || !prompt.trim()}
        >
          <ArrowUp size={12} aria-hidden="true" />
          <span>Send</span>
        </button>
      </form>
    </div>
  );
}
