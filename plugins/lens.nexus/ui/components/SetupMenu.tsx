// The parts every choice of the agent setup is made of: a tile that says what is chosen, and
// the menu it opens. They know no program, project or tool.
import { useState, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { Check, ChevronDown, type LucideIcon } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";

/** The arrows walk over everything that can be chosen, and round again at the ends. */
function walk(event: KeyboardEvent<HTMLElement>) {
  // The menu is drawn elsewhere, but its keys still pass the card it was opened from.
  event.stopPropagation();
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" || event.nativeEvent.isComposing) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-row]:not(:disabled)")];
  if (!rows.length) return;
  event.preventDefault();
  const at = rows.indexOf(document.activeElement as HTMLElement);
  const step = event.key === "ArrowDown" ? 1 : -1;
  rows[at < 0 ? (step > 0 ? 0 : rows.length - 1) : (at + step + rows.length) % rows.length]!.focus();
}

export function SetupMenu({ trigger, label, align = "start", wide, startOpen, children }: {
  trigger: ReactElement;
  label: string;
  align?: "start" | "end";
  wide?: boolean;
  startOpen?: boolean;
  /** `close` gives the focus back to the trigger. */
  children(close: () => void): ReactNode;
}) {
  const [open, setOpen] = useState(!!startOpen);
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>{trigger}</PopoverTrigger>
    <PopoverContent align={align} sideOffset={6} collisionPadding={12} aria-label={label}
      className="agent-setup-menu" data-wide={wide || undefined}
      onEscapeKeyDown={event => {
        if (event.isComposing || event.keyCode === 229) {
          event.preventDefault();
          return;
        }
        const active = event.target instanceof HTMLInputElement
          ? event.target
          : document.activeElement instanceof HTMLInputElement
            ? document.activeElement
            : null;
        if (active && active.hasAttribute("data-find") && active.value.length > 0) {
          event.preventDefault();
        }
      }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        walk(event);
        // Also in the first moment, when the menu itself does not listen yet.
        if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); setOpen(false); }
      }}
      onOpenAutoFocus={event => {
        event.preventDefault();
        const el = event.target as HTMLElement;
        const chosen = el.querySelector<HTMLElement>("[data-row][aria-checked=true]");
        (el.querySelector<HTMLElement>("[data-find]") ?? chosen ?? el.querySelector<HTMLElement>("[data-row]") ?? el).focus({ preventScroll: true });
        chosen?.scrollIntoView?.({ block: "nearest" });
      }}>
      {children(() => setOpen(false))}
    </PopoverContent>
  </Popover>;
}

export type SetupTileProps = {
  icon: LucideIcon;
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  disabled?: boolean;
  align?: "start" | "end";
  startOpen?: boolean;
  children(close: () => void): ReactNode;
};
export function SetupTile({ icon: Icon, label, value, detail, disabled, align, startOpen, children }: SetupTileProps) {
  return <SetupMenu label={label} align={align} startOpen={startOpen} trigger={
    <button type="button" className="agent-setup-tile" disabled={disabled}>
      <Icon size={18} aria-hidden="true" />
      <small>{label}</small>
      <b>{value}{detail && <>{" "}<em>{detail}</em></>}</b>
      <ChevronDown size={15} aria-hidden="true" />
    </button>
  }>{children}</SetupMenu>;
}

/** One of several. */
export function Choice({ on, icon, label, note, side, onPick }: {
  on: boolean; icon?: ReactNode; label: ReactNode; note?: ReactNode; side?: ReactNode; onPick(): void;
}) {
  return <button type="button" role="radio" aria-checked={on} data-row="" className="agent-setup-row" onClick={onPick}>
    {icon}<span>{label}{note && <small>{note}</small>}</span>{side && <em>{side}</em>}
    {on && <Check size={15} aria-hidden="true" />}
  </button>;
}

/** On or off, and the menu stays. */
export function Switch({ on, label, note, fixed, onFlip }: {
  on: boolean; label: ReactNode; note?: ReactNode; fixed?: string; onFlip(on: boolean): void;
}) {
  return <button type="button" role="switch" aria-checked={on} data-row="" className="agent-setup-row" disabled={!!fixed}
    title={fixed} onClick={() => onFlip(!on)}>
    <span>{label}{(fixed || note) && <small>{fixed ?? note}</small>}</span><i aria-hidden="true" />
  </button>;
}

/** Does something, or leads on. */
export function Act({ icon, children, onPick }: { icon: LucideIcon; children: ReactNode; onPick(): void }) {
  const Icon = icon;
  return <button type="button" data-row="" className="agent-setup-row" onClick={onPick}><Icon size={16} aria-hidden="true" /><span>{children}</span></button>;
}

/** Search over `items`, and what is left of them. */
export function Findable<T>({ items, find, words, none, children }: {
  items: readonly T[]; find: string; words(item: T): string; none: string; children(item: T): ReactNode;
}) {
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLowerCase();
  const found = items.filter(item => words(item).toLowerCase().includes(wanted));
  return <>
    <input data-find="" className="agent-setup-find" placeholder={find} aria-label={find} value={query} autoComplete="off"
      spellCheck={false} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape" && query) {
          event.preventDefault();
          event.stopPropagation();
          setQuery("");
        }
      }} />
    <div className="agent-setup-list">{found.length ? found.map(children) : <p>{none}</p>}</div>
  </>;
}

/** A line to fill in, inside a menu. `onDone` may say what is wrong with it. */
export function MenuField({ label, value = "", action, icon, may, onDone }: {
  label: string; value?: string; action: string; icon: LucideIcon; may?(value: string): boolean;
  onDone(value: string): void | Promise<void>;
}) {
  const [text, setText] = useState(value);
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState("");
  const ready = !busy && (may ? may(text) : !!text.trim());
  const done = async () => {
    if (!ready) return;
    setBusy(true);
    setWrong("");
    try { await onDone(text.trim()); }
    catch (err) { setWrong(err instanceof Error ? err.message : "That did not work."); }
    finally { setBusy(false); }
  };
  return <>
    <input autoFocus className="agent-setup-find" placeholder={label} aria-label={label} value={text} autoComplete="off" spellCheck={false}
      aria-invalid={!!wrong} readOnly={busy} onChange={event => { setText(event.target.value); setWrong(""); }}
      onKeyDown={event => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        void done();
      }} />
    {wrong && <p role="alert" data-wrong="">{wrong}</p>}
    <button type="button" data-row="" className="agent-setup-row" disabled={!ready} onClick={() => void done()}>
      {(Icon => <Icon size={16} aria-hidden="true" />)(icon)}<span>{action}</span>
    </button>
  </>;
}
