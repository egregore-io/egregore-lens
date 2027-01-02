// Shared Nexus page kit: one page frame, header, panel, list row,
// status pill, tabs, search field, key/value row and state panel for every
// Nexus screen. Built on the Lens design primitives; Nexus only adds layout.
import { PageComing } from "@/ui/design/patterns/layout";
import { forwardRef, useContext, useState, type HTMLAttributes, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  EmptyState,
  StatusBadge,
  type StatusBadgeTone,
} from "@/ui/design/patterns";
import { Button, Input } from "@/ui/design/primitives/controls";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { PhoneArt } from "@/ui/design/DecoDrawing";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { PhoneMainSeat, UnderPhoneHead, usePhonePageName } from "@/ui/workbench/frame/PhonePage";
import { useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import "./nexusKit.css";

const PHONE_EDGE = { phoneEdge: true } as const;

/** The page frame every Nexus directory, detail and dashboard view uses.
 * `solo` is the narrow centred column of action sheets and single cards. */
export function DetailPage({
  width = "wide",
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & {
  width?: "wide" | "narrow" | "solo";
}) {
  // On the phone it scrolls by itself, so that it runs under the head. Inside such a page it is a part of it.
  const inside = useContext(UnderPhoneHead);
  const pages = usePhoneLayout() && !inside;
  const [seat, setSeat] = useState<HTMLElement | null>(null);
  useSurfaceHeader(pages ? PHONE_EDGE : null);
  const page = (
    <div
      {...rest}
      className={cn("nx-dash nx-home nx-page", className)}
      data-width={width}
      data-phone-scroll={pages ? "" : undefined}
    >
      {children}
    </div>
  );
  if (!pages) return page;
  return (
    <UnderPhoneHead.Provider value><PhoneMainSeat.Provider value={seat}>
      <div className="lens-phone-view">{page}<span ref={setSeat} /></div>
    </PhoneMainSeat.Provider></UnderPhoneHead.Provider>
  );
}

/** Page title block: optional eyebrow, title, subtitle and trailing actions. */
export function PageHeader({
  eyebrow,
  leading,
  title,
  subtitle,
  actions,
  before,
}: {
  eyebrow?: ReactNode;
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  /** A control shown above the title (for example a back button). */
  before?: ReactNode;
}) {
  const phone = usePhoneLayout() && typeof title === "string";
  usePhonePageName(phone ? (title as string) : null);
  // The way back is the sign at the top left.
  if (phone) return <>
    <PhoneTitle title={title as string} over={eyebrow} line={subtitle} art={<PhoneArt name="nerve" />} />
    {actions && <div className="nx-page-actions">{actions}</div>}
  </>;
  return (
    <header className="nx-page-head">
      {before ? <div className="nx-page-before">{before}</div> : null}
      <div className="nx-page-head-row">
        <div className="nx-page-head-copy">
          {eyebrow ? <div className="nx-page-eyebrow">{eyebrow}</div> : null}
          <h1>
            {leading ? <span className="nx-page-leading">{leading}</span> : null}
            {title}
          </h1>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
        {actions ? <div className="nx-page-actions">{actions}</div> : null}
      </div>
    </header>
  );
}

/** A raised card with an optional heading row. */
export function Panel({
  title,
  action,
  className,
  children,
  ...rest
}: Omit<HTMLAttributes<HTMLElement>, "title"> & {
  title?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section {...rest} className={cn("nx-panel", className)}>
      {title || action ? (
        <div className="nx-panel-head">
          {title ? <h2>{title}</h2> : <span />}
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** One row of every Nexus list: leading mark, title, subtitle, trailing
 * pill or chevron. A row with `onClick` is a button; otherwise a plain row. */
export function ListRow({
  leading,
  title,
  subtitle,
  trailing,
  chevron,
  onClick,
  selected,
  disabled,
  className,
  testId,
  ariaLabel,
  extra,
  ...rest
}: Omit<HTMLAttributes<HTMLElement>, "title" | "onClick"> & {
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  chevron?: boolean;
  /** Content under the row's line (an inline error or confirm note). */
  extra?: ReactNode;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  selected?: boolean;
  disabled?: boolean;
  testId?: string;
  ariaLabel?: string;
}) {
  const body = (
    <>
      {leading ? <span className="nx-list-lead">{leading}</span> : null}
      <span className="nx-list-text">
        <strong>{title}</strong>
        {subtitle ? <small>{subtitle}</small> : null}
      </span>
      {trailing ? <span className="nx-list-trail">{trailing}</span> : null}
      {chevron ? (
        <ChevronRight className="nx-list-chevron" size={16} aria-hidden="true" />
      ) : null}
    </>
  );
  if (extra)
    return (
      <div
        {...(rest as HTMLAttributes<HTMLDivElement>)}
        className={cn("nx-list-row nx-list-row--extra", className)}
        data-testid={testId}
        aria-label={ariaLabel}
      >
        <div className="nx-list-line">{body}</div>
        {extra}
      </div>
    );
  if (onClick)
    return (
      <button
        {...(rest as HTMLAttributes<HTMLButtonElement>)}
        type="button"
        className={cn("nx-list-row", className)}
        data-testid={testId}
        aria-label={ariaLabel}
        aria-pressed={selected === undefined ? undefined : selected}
        disabled={disabled}
        onClick={onClick}
      >
        {body}
      </button>
    );
  return (
    <div
      {...(rest as HTMLAttributes<HTMLDivElement>)}
      className={cn("nx-list-row", className)}
      data-testid={testId}
      aria-label={ariaLabel}
    >
      {body}
    </div>
  );
}

export type StatusPillTone = StatusBadgeTone;

/** The one status pill: Running, Idle, Working, Done, Ready, counts. */
export const StatusPill = forwardRef<
  HTMLSpanElement,
  HTMLAttributes<HTMLSpanElement> & { tone?: StatusPillTone }
>(function StatusPill({ tone = "default", className, ...rest }, ref) {
  return (
    <StatusBadge
      {...rest}
      ref={ref}
      tone={tone}
      className={cn("nx-pill", className)}
    />
  );
});

/** Underlined section tabs that switch views (Agents | Harnesses). */
export function SegmentedTabs<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  reselectable = false,
}: {
  items: readonly { id: T; label: ReactNode }[];
  value: T;
  onChange: (id: T) => void;
  ariaLabel: string;
  /** The current tab also answers a click (a detail page under it goes back). */
  reselectable?: boolean;
}) {
  return (
    <nav className="nx-tabs" aria-label={ariaLabel}>
      {items.map((item) => {
        const current = item.id === value;
        return (
          <button
            type="button"
            key={item.id}
            aria-current={current ? "page" : undefined}
            onClick={() => {
              if (!current || reselectable) onChange(item.id);
            }}
          >
            {item.label}
          </button>
        );
      })}
    </nav>
  );
}

/** Full-width search field for directory lists. */
export function SearchField({
  value,
  onChange,
  placeholder,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
}) {
  return (
    <Input
      className="nx-search"
      type="search"
      aria-label={label}
      placeholder={placeholder}
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
    />
  );
}

/** Label on the left, value on the right, hairline between rows. */
export function KeyValueRow({
  label,
  children,
  testId,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  label: ReactNode;
  children: ReactNode;
  testId?: string;
  [data: `data-${string}`]: string | undefined;
}) {
  return (
    <div {...rest} className="nx-kv" data-testid={testId}>
      <span>{label}</span>
      <span>{children}</span>
    </div>
  );
}

/** Loading, empty, offline, error and "not available yet" states. */
export function StatePanel({
  title,
  body,
  actions,
  tone = "empty",
  shape,
  className,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  title?: ReactNode;
  body?: ReactNode;
  actions?: ReactNode;
  tone?: "empty" | "loading" | "offline" | "error" | "unavailable";
  shape?: "rows" | "cards" | "text" | "code";
}) {
  if (tone === "loading" && typeof title === "string") {
    return <PageComing className={className} label={title} shape={shape} />;
  }
  return (
    <EmptyState
      {...rest}
      role={tone === "error" ? "alert" : "status"}
      className={cn("nx-state-panel", className)}
      data-tone={tone}
      title={title}
      body={body}
    >
      {actions ? <div className="nx-state-panel-actions">{actions}</div> : null}
    </EmptyState>
  );
}

/** An inline "are you sure" strip under a row or button group: the
 * question, an optional detail line, Cancel and the confirming action. */
export function InlineConfirm({
  question,
  detail,
  confirmLabel,
  busy,
  onCancel,
  onConfirm,
  testId,
}: {
  question: ReactNode;
  detail?: ReactNode;
  confirmLabel: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  testId?: string;
}) {
  return (
    <div className="nx-inline-confirm" role="group" data-testid={testId}>
      <div>
        <strong>{question}</strong>
        {detail ? <p>{detail}</p> : null}
      </div>
      <div className="nx-page-actions">
        <Button variant="outline" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" disabled={busy} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}

/** The options sheet: a centred card on desktop, a bottom sheet on the
 * phone, titled with the subject ("#release") and what it offers. */
export function ActionSheet({
  title,
  subtitle,
  onClose,
  children,
  testId,
}: {
  title: string;
  subtitle: string;
  onClose: () => void;
  children: ReactNode;
  testId?: string;
}) {
  const phone = usePhoneLayout();
  const body = (
    <div className="nx-sheet-body" data-testid={testId}>
      <Panel title="Options">{children}</Panel>
    </div>
  );
  if (phone)
    return (
      <PhoneSheet label={title} subtitle={subtitle} onClose={onClose}>
        {body}
      </PhoneSheet>
    );
  if (typeof document === "undefined") return null;
  // Portalled: a sheet opened from the rail must not be laid out in it.
  return createPortal(
    <ModalDialog
      ariaLabel={`${title} · ${subtitle}`}
      title={title}
      note={subtitle}
      onClose={onClose}
      closeOnOverlayMouseDown
    >
      {body}
    </ModalDialog>,
    document.body,
  );
}

/** Title and note on the left, a checkbox on the right. */
export function ToggleRow({
  title,
  subtitle,
  checked,
  onChange,
  disabled,
  testId,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <label className="nx-toggle-row" data-testid={testId}>
      <span className="nx-list-text">
        <strong>{title}</strong>
        {subtitle ? <small>{subtitle}</small> : null}
      </span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    </label>
  );
}

/** A focused one-task card (Attach an account, Voice model): icon tile,
 * title, note, the form, then a footer of actions on a hairline. */
export function FocusCard({
  icon,
  title,
  subtitle,
  footer,
  children,
  ...rest
}: Omit<HTMLAttributes<HTMLElement>, "title"> & {
  icon: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  footer: ReactNode;
}) {
  return (
    <section {...rest} className="nx-panel nx-focus">
      <span className="nx-focus-icon" aria-hidden="true">
        {icon}
      </span>
      <h1>{title}</h1>
      {subtitle ? <p className="nx-panel-note">{subtitle}</p> : null}
      {children}
      <div className="nx-focus-foot">{footer}</div>
    </section>
  );
}

/** An on/off switch: light track when on, quiet when off. */
export function Switch({
  checked,
  onChange,
  label,
  disabled,
  title,
}: {
  checked: boolean;
  onChange?: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      className="nx-switch"
      aria-checked={checked}
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={() => onChange?.(!checked)}
    >
      <i aria-hidden="true" />
    </button>
  );
}
