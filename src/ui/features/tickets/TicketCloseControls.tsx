import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Ban, CheckCircle2, RotateCcw, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { isOpaqueAgentId } from "@/lib/humanLabels";
import { DialogFrame } from "@/ui/design/patterns";
import { Button, Input } from "@/ui/design/primitives";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import {
  MAX_TICKET_CLOSE_NOTE_CHARS,
  type TicketCloseOutcome,
  type TicketCloseSubject,
  type TicketLifecycleResult,
  type TicketNotificationNotice,
  type TicketOwnerResolution,
} from "@/stores/extensions/ticketClose";
import "./ticket-close.css";

function ownerHintText(owner: TicketOwnerResolution): string {
  switch (owner.status) {
    case "ready":
      return `Notifies ${owner.target.label}`;
    case "loading": {
      const who = owner.displayName ?? (isOpaqueAgentId(owner.owner) ? "the assigned agent" : owner.owner);
      return `Checking link for ${who}…`;
    }
    case "person":
      return "Assigned to you";
    case "none":
      return "No owner assigned";
    case "ambiguous": {
      const who = owner.displayName ?? (isOpaqueAgentId(owner.owner) ? "the assigned agent" : owner.owner);
      return `Multiple links match ${who} — closes without notifying`;
    }
    case "unavailable": {
      const who = owner.displayName ?? (isOpaqueAgentId(owner.owner) ? "The assigned agent" : owner.owner);
      const subject = who === "the assigned agent" ? "The assigned agent" : who;
      return `${subject} is not linked — closes without notifying`;
    }
  }
}

export function TicketClosePanel({
  ticketLabel,
  doneBlocked = false,
  owner,
  busy,
  error,
  compact = false,
  initialOutcome = "done",
  onSubmit,
  onCancel,
}: {
  ticketLabel: string;
  doneBlocked?: boolean;
  owner: TicketOwnerResolution;
  busy: boolean;
  error: string | null;
  compact?: boolean;
  initialOutcome?: TicketCloseOutcome;
  onSubmit: (outcome: TicketCloseOutcome, note: string) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [outcome, setOutcome] = useState<TicketCloseOutcome>(initialOutcome);
  const [note, setNote] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setOutcome(initialOutcome);
  }, [initialOutcome]);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const cannotSubmit = busy || owner.status === "loading" || (outcome === "done" && doneBlocked);
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (cannotSubmit) return;
    void onSubmit(outcome, note);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && !busy) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };

  return (
    <form
      className={cn("lens-ticket-close-panel", compact && "lens-ticket-close-panel-compact")}
      data-peek-keep-open="true"
      aria-label={`Close ${ticketLabel}`}
      onSubmit={submit}
      onKeyDown={handleKeyDown}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="lens-ticket-close-outcomes" role="group" aria-label="Close outcome">
        <button
          type="button"
          className="lens-ticket-close-choice"
          data-outcome="done"
          aria-pressed={outcome === "done"}
          disabled={busy}
          onClick={() => setOutcome("done")}
        >
          <CheckCircle2 aria-hidden="true" />
          <span>Done</span>
        </button>
        <button
          type="button"
          className="lens-ticket-close-choice"
          data-outcome="abandoned"
          aria-pressed={outcome === "abandoned"}
          disabled={busy}
          title="Set status to cancelled"
          onClick={() => setOutcome("abandoned")}
        >
          <Ban aria-hidden="true" />
          <span>Abandon</span>
        </button>
      </div>
      <Input
        ref={inputRef}
        type="text"
        className="lens-ticket-close-note"
        value={note}
        maxLength={MAX_TICKET_CLOSE_NOTE_CHARS}
        disabled={busy}
        autoComplete="off"
        aria-label="Closing note (optional)"
        placeholder="Optional note (saved to ticket history)"
        onChange={(event) => setNote(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !isImeComposing(event)) {
            event.preventDefault();
            submit();
          }
        }}
      />
      {error ? (
        <p className="lens-ticket-close-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="lens-ticket-close-foot">
        <span className="lens-ticket-close-owner" data-state={owner.status}>
          {ownerHintText(owner)}
        </span>
        <span className="lens-ticket-close-actions">
          <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant={outcome === "abandoned" ? "destructive" : "primary"}
            size="xs"
            disabled={cannotSubmit}
          >
            {busy ? "Saving…" : outcome === "abandoned" ? "Abandon ticket" : "Close as Done"}
          </Button>
        </span>
      </div>
    </form>
  );
}

export function TicketCloseNoticeBanner({
  notice,
  retrying,
  onRetry,
  onDismiss,
  compact = false,
}: {
  notice: TicketNotificationNotice | null;
  retrying: boolean;
  onRetry: () => void | Promise<unknown>;
  onDismiss: () => void;
  compact?: boolean;
}) {
  if (!notice) return null;
  return (
    <div
      className={cn("lens-ticket-close-notice", compact && "lens-ticket-close-notice-compact")}
      data-tone={notice.tone}
      role={notice.tone === "warning" ? "alert" : "status"}
    >
      <span className="lens-ticket-close-notice-text">{notice.message}</span>
      {notice.retry ? (
        <Button type="button" variant="outline" size="xs" disabled={retrying} onClick={() => void onRetry()}>
          <RotateCcw aria-hidden="true" className="lens-ticket-close-icon" />
          {retrying ? "Retrying…" : "Retry notify"}
        </Button>
      ) : null}
      <button
        type="button"
        className="lens-ticket-close-notice-dismiss"
        aria-label="Dismiss notice"
        title="Dismiss"
        onClick={onDismiss}
      >
        <X aria-hidden="true" />
      </button>
    </div>
  );
}

export function TicketCloseDialog({
  ticket,
  owner,
  busy,
  retryingNotify,
  doneBlocked,
  error,
  notice,
  returnFocusTo = null,
  onSubmit,
  onRetryNotify,
  onClose,
}: {
  ticket: TicketCloseSubject | null;
  owner: TicketOwnerResolution;
  busy: boolean;
  retryingNotify: boolean;
  doneBlocked?: boolean;
  error: string | null;
  notice: TicketNotificationNotice | null;
  returnFocusTo?: HTMLElement | null;
  onSubmit: (outcome: TicketCloseOutcome, note: string) => Promise<TicketLifecycleResult>;
  onRetryNotify: () => Promise<boolean>;
  onClose: () => void;
}) {
  const [settled, setSettled] = useState(false);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    setSettled(false);
  }, [ticket?.id]);

  useEffect(() => {
    if (!ticket) return;
    return bindModalEscapeDismissal(() => {
      if (!busyRef.current) onCloseRef.current();
    });
  }, [ticket]);

  if (!ticket) return null;
  const ticketLabel = ticket.ref ? `${ticket.ref} · ${ticket.title || "Untitled action"}` : ticket.title || "Untitled action";

  const handleSubmit = async (outcome: TicketCloseOutcome, note: string) => {
    const result = await onSubmit(outcome, note);
    if (!result.ok) return;
    if (result.notice) setSettled(true);
    else onClose();
  };

  return (
    <DialogFrame
      open
      placement="center"
      overlayClassName="lens-ticket-close-backdrop"
      panelClassName="lens-ticket-close-dialog"
      ariaLabel={`Close ${ticket.ref ?? ticket.title ?? "ticket"}`}
      returnFocusTo={returnFocusTo ?? null}
      closeOnOverlayMouseDown={!busy}
      onClose={() => {
        if (!busy) onClose();
      }}
      header={
        <div className="lens-ticket-close-dialog-head">
          <span className="lens-ticket-close-dialog-title" title={ticketLabel}>
            Close {ticketLabel}
          </span>
          <button
            type="button"
            className="lens-ticket-close-notice-dismiss"
            aria-label="Cancel close dialog"
            disabled={busy}
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </button>
        </div>
      }
      panelProps={{
        onClick: (event) => event.stopPropagation(),
        onKeyDown: (event) => {
          if (event.key === "Escape" && !busy) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        },
      }}
    >
      {settled && notice ? (
        <div className="lens-ticket-close-dialog-settled">
          <TicketCloseNoticeBanner
            notice={notice}
            retrying={retryingNotify}
            onRetry={async () => {
              const ok = await onRetryNotify();
              if (ok) onClose();
            }}
            onDismiss={onClose}
          />
          <div className="lens-ticket-close-foot">
            <span />
            <Button type="button" variant="primary" size="xs" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <TicketClosePanel
          ticketLabel={ticketLabel}
          doneBlocked={doneBlocked}
          owner={owner}
          busy={busy}
          error={error}
          onSubmit={handleSubmit}
          onCancel={onClose}
        />
      )}
    </DialogFrame>
  );
}
