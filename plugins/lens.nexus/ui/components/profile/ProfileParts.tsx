// Small shared pieces of the agent profile: section headings, rows, cards,
// the status word and the dialog frame.
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { ModalDialog } from "@/ui/design/patterns/frames";

export function Heading({ children, extra }: { children: ReactNode; extra?: ReactNode }) {
  return (
    <div className="nx-pf-heading">
      <h2>{children}</h2>
      {extra}
    </div>
  );
}

export function Socket({ children }: { children: ReactNode }) {
  return (
    <span className="nx-pf-socket" aria-hidden="true">
      {children}
    </span>
  );
}

export function Pair({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="nx-pf-kv">
      <span>{label}</span>
      <div>{children}</div>
    </div>
  );
}

/** A fact Nexus does not report. The reason is the text, never a guess. */
export function Unreported({ children = "Not reported" }: { children?: ReactNode }) {
  return <span className="nx-pf-muted">{children}</span>;
}

export function Note({ children, alert }: { children: ReactNode; alert?: boolean }) {
  return (
    <p className="nx-pf-note" data-alert={alert || undefined} role={alert ? "alert" : undefined}>
      {children}
    </p>
  );
}

export function LinkButton({ children, onClick, disabled }: { children: ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" className="nx-pf-link" onClick={onClick} disabled={disabled}>
      {children}
      <ChevronRight size={14} aria-hidden="true" />
    </button>
  );
}

export type VerdictTone = "good" | "warn" | "muted";

export function Verdict({ tone, children }: { tone: VerdictTone; children: ReactNode }) {
  return (
    <span className="nx-pf-verdict" data-tone={tone}>
      {children}
    </span>
  );
}

export function Row({
  icon,
  title,
  detail,
  end,
  onClick,
  testId,
}: {
  icon?: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  end?: ReactNode;
  onClick?: () => void;
  testId?: string;
}) {
  const body = (
    <>
      {icon ? <Socket>{icon}</Socket> : null}
      <span className="nx-pf-rowtext">
        <b>{title}</b>
        {detail ? <small>{detail}</small> : null}
      </span>
      {end ? <span className="nx-pf-rowend">{end}</span> : null}
    </>
  );
  return onClick ? (
    <button type="button" className="nx-pf-row" onClick={onClick} data-testid={testId}>
      {body}
    </button>
  ) : (
    <div className="nx-pf-row" data-testid={testId}>
      {body}
    </div>
  );
}

/** A line to press in a dialog window. What is chosen lies on a lighter plate, with a tick. */
export function ChoiceRow({ icon, title, detail, end, chosen, disabled, onClick }: {
  icon?: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  end?: ReactNode;
  chosen?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  const body = (
    <>
      {icon}
      <span className="nx-pf-rowtext">
        <b>{title}</b>
        {detail ? <small>{detail}</small> : null}
      </span>
      {end ? <span className="nx-pf-rowend">{end}</span> : null}
      {chosen ? <Check size={15} aria-hidden="true" /> : null}
    </>
  );
  return onClick || disabled ? (
    <button type="button" className="lens-dialog-row" data-chosen={chosen || undefined} disabled={disabled} onClick={onClick}>{body}</button>
  ) : (
    <div className="lens-dialog-row" data-chosen={chosen || undefined}>{body}</div>
  );
}

export function ProfileDialog({
  title,
  note,
  drawing,
  onClose,
  footer,
  children,
  testId,
}: {
  title: string;
  /** What the window is about, under its title. */
  note?: ReactNode;
  drawing?: ReactNode;
  onClose: () => void;
  footer?: ReactNode;
  children?: ReactNode;
  testId?: string;
}) {
  if (typeof document === "undefined") return null;
  return createPortal(
    <ModalDialog
      title={title}
      onClose={onClose}
      closeOnOverlayMouseDown
      note={note}
      drawing={drawing}
      footer={footer}
    >
      {children || testId ? <div className="nx-pf-dialogbody" data-testid={testId}>
        {children}
      </div> : null}
    </ModalDialog>,
    document.body,
  );
}

export function ConfirmDialog({
  title,
  body,
  confirm,
  takesAway,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  title: string;
  body: ReactNode;
  confirm: string;
  /** Afterwards something is gone or no longer joined. */
  takesAway?: boolean;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <ProfileDialog
      title={title}
      note={body}
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button variant={takesAway ? "destructive" : "primary"} disabled={busy} onClick={onConfirm}>
            {confirm}
          </Button>
        </>
      }
    >
      {error ? <Note alert>{error}</Note> : null}
    </ProfileDialog>
  );
}
