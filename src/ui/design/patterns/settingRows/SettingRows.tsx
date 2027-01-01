import { useLayoutEffect, type HTMLAttributes, type ReactNode } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePreview } from "@/lib/phoneHistory";
import { useSettingsLook } from "./settingsLook";
import { RowButton } from "./settingControls";
import "./settingRows.css";

/** Rows that belong together, under one short title. */
export function RowGroup({ title, count, say, action, after, rowId, children, className, ...rest }: Omit<HTMLAttributes<HTMLElement>, "title"> & {
  title?: ReactNode;
  count?: number;
  say?: ReactNode;
  action?: ReactNode;
  /** A line under the rows. */
  after?: ReactNode;
  rowId?: string;
}) {
  return (
    <section {...rest} className={cn("lens-rows", className)} data-settings-row={rowId}>
      {title || action ? (
        <div className="lens-rows-head">
          <h2>{title}{count === undefined ? null : <em>{count}</em>}</h2>
          {action}
        </div>
      ) : null}
      {say ? <p className="lens-rows-say">{say}</p> : null}
      {children}
      {after ? <p className="lens-rows-after">{after}</p> : null}
    </section>
  );
}

/** One row: what it is on the left, the one control for it on the right. `onOpen` makes the whole row lead somewhere. */
export function SettingLine({ label, hint, rowId, lead, stacked, wide, onOpen, children, className, ...rest }: Omit<HTMLAttributes<HTMLElement>, "title"> & {
  label: ReactNode;
  hint?: ReactNode;
  rowId?: string;
  lead?: ReactNode;
  /** On a phone the control goes under the words. */
  stacked?: boolean;
  /** The control always stands under the words. */
  wide?: boolean;
  onOpen?: () => void;
}) {
  const words = useSettingsLook()?.rows[rowId ?? ""];
  const said = words?.hint ?? hint;
  const body = <>
    {lead ? <span className="lens-row-lead" aria-hidden="true">{lead}</span> : null}
    <span className="lens-row-text"><b>{words?.label ?? label}</b>{said ? <small>{said}</small> : null}</span>
    {children || onOpen ? <span className="lens-row-control">{children}{onOpen ? <ChevronRight aria-hidden="true" className="lens-row-go" /> : null}</span> : null}
  </>;
  const attributes = {
    ...rest, className: cn("lens-row", className), "data-settings-row": rowId,
    "data-stacked": stacked || undefined, "data-wide": wide || undefined, "data-lead": lead ? true : undefined,
  };
  return onOpen
    ? <button {...attributes} type="button" onClick={onOpen}>{body}</button>
    : <div {...attributes}>{body}</div>;
}

/** A page inside a page: the way back, its name and one line. */
export function InnerHead({ back, onBack, title, say }: { back: string; onBack: () => void; title?: ReactNode; say?: ReactNode }) {
  const onInner = useSettingsLook()?.onInner;
  usePhonePreview(usePhoneLayout(), onBack);
  useLayoutEffect(() => {
    onInner?.(true);
    return () => onInner?.(false);
  }, [onInner]);
  return (
    <header className="lens-inner-head">
      <button type="button" className="lens-row-back" onClick={onBack}><ArrowLeft aria-hidden="true" />{back}</button>
      {title ? <h1>{title}</h1> : null}
      {say ? <p>{say}</p> : null}
    </header>
  );
}

/** Tabs of a page, or small ones beside a title. */
export function RowTabs<T extends string>({ items, value, onChange, label, small }: {
  items: readonly { id: T; label: string; count?: number; icon?: ReactNode }[];
  value: T | undefined;
  onChange: (id: T) => void;
  label: string;
  small?: boolean;
}) {
  return (
    <div className="lens-row-tabs" role="group" aria-label={label} data-small={small || undefined}>
      {items.map((item) => (
        <button key={item.id} type="button" aria-pressed={item.id === value} data-testid={small ? undefined : `settings-section-${item.id}`}
          onClick={() => onChange(item.id)}>{item.icon}{item.label}{item.count === undefined ? null : <small>{item.count}</small>}</button>
      ))}
    </div>
  );
}

/** Comes up under rows whose change waits for Save, and when a save says something. */
export function SaveLine({ changed, saving, note, error, canSave = true, onUndo, onSave }: {
  changed: boolean;
  saving?: boolean;
  /** What was saved, once nothing is waiting any more. */
  note?: string | null;
  error?: string | null;
  canSave?: boolean;
  onUndo: () => void;
  onSave: () => void;
}) {
  if (!changed) return error || note
    ? <p className="lens-rows-after" role={error ? "alert" : "status"} data-tone={error ? "bad" : undefined}>{error ?? note}</p> : null;
  return (
    <div className="lens-row-save">
      <p role={error ? "alert" : undefined} data-tone={error ? "bad" : undefined}>{error ?? "Not saved yet"}</p>
      <RowButton kind="quiet" disabled={saving} onClick={onUndo}>Undo</RowButton>
      <RowButton kind="key" disabled={saving || !canSave} onClick={onSave}>Save</RowButton>
    </div>
  );
}

/** A state in one word, with a dot that carries its colour. */
export function StateWord({ tone, children }: { tone?: "good" | "warn" | "bad"; children: ReactNode }) {
  return <span className="lens-row-state" data-tone={tone}>{children}</span>;
}
