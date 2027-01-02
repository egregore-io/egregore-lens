import { useId, useState } from "react";
import { AlertTriangle, Check } from "lucide-react";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { PersistedActionItem } from "@/runtime/types/projects";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays/Popover";
import type { MockupApprovalRecord, MockupReviewState } from "./mockupApproval";

export type MockupApproveProps = Readonly<{
  name: string;
  versionLabel: string;
  sourceHash?: string;
  openNotes: number;
  reviewState: MockupReviewState;
  approval: MockupApprovalRecord | null;
  linkedTicket: PersistedActionItem | null;
  ticketIdHint?: string;
  availableTickets: readonly PersistedActionItem[];
  canRecord: boolean;
  onApprove: (ticket: PersistedActionItem) => Promise<void>;
}>;

export function MockupApproveControl({
  name,
  versionLabel,
  openNotes,
  reviewState,
  approval,
  linkedTicket,
  ticketIdHint,
  availableTickets,
  canRecord,
  onApprove,
}: MockupApproveProps) {
  const ticketSelectId = useId();
  const [open, setOpen] = useState(false);
  const [selectedTicketId, setSelectedTicketId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const targetTicket =
    linkedTicket ?? (selectedTicketId ? availableTickets.find((ticket) => ticket.id === selectedTicketId) ?? null : null);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    setError("");
    if (!next) {
      setSelectedTicketId("");
    }
  };

  const handleConfirm = async () => {
    if (!targetTicket || !canRecord || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await onApprove(targetTicket);
      setOpen(false);
    } catch (err) {
      setError(humanErrorMessage(err, "Could not record approval."));
    } finally {
      setSubmitting(false);
    }
  };

  const approvedTicketText = `${linkedTicket?.ref ?? linkedTicket?.id ?? ticketIdHint ?? "Ticket"}${
    linkedTicket?.title ? ` · ${linkedTicket.title}` : ""
  }`;

  return (
    <Popover onOpenChange={handleOpenChange} open={open}>
      <PopoverTrigger asChild>
        <button
          className="lens-surface-frame-item-button mockups-approve-trigger"
          data-state={reviewState}
          type="button"
        >
          <Check aria-hidden="true" size={14} />
          {reviewState === "approved" ? "Approved" : "Approve"}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="mockups-popover mockups-approve-popover">
        {reviewState === "approved" && approval ? (
          <>
            <h3 className="mockups-popover-title">{`Approved ${approval.version} of ${name}`}</h3>
            <p className="mockups-popover-meta">{approvedTicketText}</p>
            {approval.approvedAt ? (
              <p className="mockups-popover-meta">{`Recorded ${approval.approvedAt.slice(0, 10)}`}</p>
            ) : null}
            <div className="mockups-popover-actions">
              <button
                className="mockups-btn mockups-btn-secondary"
                onClick={() => setOpen(false)}
                type="button"
              >
                Close
              </button>
            </div>
          </>
        ) : (
          <>
            <h3 className="mockups-popover-title">{`Approve ${versionLabel} of ${name}?`}</h3>
            {linkedTicket ? (
              <p className="mockups-popover-meta">{`${linkedTicket.ref ?? linkedTicket.id} · ${linkedTicket.title}`}</p>
            ) : availableTickets.length > 0 ? (
              <div className="mockups-popover-field">
                <label className="mockups-popover-label" htmlFor={ticketSelectId}>
                  Ticket
                </label>
                <select
                  aria-label="Ticket"
                  className="mockups-popover-select"
                  id={ticketSelectId}
                  onChange={(event) => {
                    setSelectedTicketId(event.target.value);
                    if (error) setError("");
                  }}
                  value={selectedTicketId}
                >
                  <option value="">Choose a ticket…</option>
                  {availableTickets.map((ticket) => (
                    <option key={ticket.id} value={ticket.id}>
                      {`${ticket.ref ?? ticket.id} · ${ticket.title}`}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <p className="mockups-popover-meta">Link a ticket to record approval.</p>
            )}
            {approval && reviewState === "superseded" ? (
              <p className="mockups-popover-meta">{`Replaces previous approval of ${approval.version}.`}</p>
            ) : null}
            {openNotes > 0 ? (
              <div className="mockups-approve-warning" role="note">
                <AlertTriangle aria-hidden="true" size={14} />
                <span>
                  {`${openNotes} open ${openNotes === 1 ? "note" : "notes"} on this mock-up. You can still approve — open notes stay saved.`}
                </span>
              </div>
            ) : null}
            {!canRecord ? (
              <p className="mockups-popover-meta">Ticket updates are unavailable in this window.</p>
            ) : null}
            {error ? (
              <p className="mockups-approve-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="mockups-popover-actions">
              <button
                className="mockups-btn mockups-btn-secondary"
                disabled={submitting}
                onClick={() => setOpen(false)}
                type="button"
              >
                Cancel
              </button>
              <button
                className="mockups-btn mockups-btn-primary"
                disabled={!targetTicket || !canRecord || submitting}
                onClick={() => void handleConfirm()}
                type="button"
              >
                {submitting ? "Approving…" : `Approve ${versionLabel}`}
              </button>
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
