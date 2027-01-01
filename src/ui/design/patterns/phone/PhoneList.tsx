import { useState, type HTMLAttributes, type ReactNode } from "react";
import { Check, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "../../primitives/controls/Input";
import { ClickableRow } from "../layout/ClickableRow";

/** One line of a list: a face, sign or ring, a name over a small line, and a word at the end. */
export function PhoneRow({ lead, title, line, end, lines = 1, className, ...press }:
  Omit<HTMLAttributes<HTMLDivElement>, "title" | "onClick"> & {
    lead?: ReactNode;
    title: ReactNode;
    line?: ReactNode;
    end?: ReactNode;
    /** How many lines the name may take. */
    lines?: 1 | 2;
    onPress?(event: { currentTarget: HTMLElement }): void;
  }) {
  return (
    <ClickableRow {...press} className={cn("lens-phone-row", className)} data-lines={lines}>
      {lead && <span className="lens-phone-row-lead">{lead}</span>}
      <span className="lens-phone-row-words">
        <b>{title}</b>
        {line && <small>{line}</small>}
      </span>
      {end && <span className="lens-phone-row-end">{end}</span>}
    </ClickableRow>
  );
}

/** The heading of a part of a list. With `onPress` it folds what stands under it. */
export function PhoneGroup({ title, count, tools, open, onPress }: {
  title: ReactNode; count?: number; tools?: ReactNode; open?: boolean; onPress?(): void;
}) {
  const words = <>{title}{count === undefined ? null : <span>{count}</span>}</>;
  return (
    <h2 className="lens-phone-group">
      {onPress ? <button type="button" aria-expanded={open} onClick={onPress}>{words}</button> : words}{tools}
    </h2>
  );
}

/** The first few of a list, and a key for the rest. What `keep` names always shows. */
export function PhoneCut<T>({ items, shown = 3, keep, all = "Show all", children }: {
  items: readonly T[];
  shown?: number;
  keep?(item: T): boolean;
  /** The words of the key; the number follows. */
  all?: string;
  children(item: T): ReactNode;
}) {
  const [whole, setWhole] = useState(false);
  // One more than the few takes no more room than the key would.
  const cut = !whole && items.length > shown + 1;
  const visible = cut ? items.filter((item, index) => index < shown || keep?.(item)) : items;
  return <>
    {visible.map(children)}
    {cut && visible.length < items.length && (
      <button type="button" className="lens-phone-all" onClick={() => setWhole(true)}>{all} {items.length}</button>
    )}
  </>;
}

type Choice<T extends string> = { id: T; label: string; mark?: ReactNode };
type Choices<T extends string> = {
  label: string;
  value: T | undefined;
  choices: readonly Choice<T>[];
  onChange(id: T): void;
};

/** One of a few, side by side on one track. */
export function PhoneSegments<T extends string>({ label, value, choices, onChange }: Choices<T>) {
  return (
    <div className="lens-phone-segments" role="group" aria-label={label}>
      {choices.map(({ id, label: name, mark }) => (
        <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}>{mark}{name}</button>
      ))}
    </div>
  );
}

/** One of several, as many lines as they need. */
export function PhoneChips<T extends string>({ label, value, choices, onChange }: Choices<T>) {
  return (
    <div className="lens-phone-chips" role="group" aria-label={label}>
      {choices.map(({ id, label: name, mark }) => (
        <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}>{mark}{name}</button>
      ))}
    </div>
  );
}

/** Several of several: each is on or off by itself. Of many the first few show, and those that are on. */
export function PhoneMany({ label, choices, chosen, shown = 7, onToggle }: {
  label: string; choices: readonly Choice<string>[]; chosen: ReadonlySet<string>; shown?: number; onToggle(id: string): void;
}) {
  return (
    <div className="lens-phone-chips" role="group" aria-label={label}>
      <PhoneCut items={choices} shown={shown} keep={({ id }) => chosen.has(id)}>
        {({ id, label: name, mark }) => (
          <button key={id} type="button" aria-pressed={chosen.has(id)} onClick={() => onToggle(id)}>{mark}{name}</button>
        )}
      </PhoneCut>
    </div>
  );
}

/** One of many, one under the other, as in a card that asks for it. */
export function PhonePicks<T extends string>({ label, value, choices, onChange }: Omit<Choices<T>, "choices"> & {
  choices: readonly (Choice<T> & { line?: ReactNode })[];
}) {
  return (
    <div role="radiogroup" aria-label={label}>
      {choices.map(({ id, label: name, mark, line }) => (
        <PhoneRow key={id} role="radio" aria-checked={value === id} lead={mark} title={name} line={line}
          end={value === id && <Check aria-hidden="true" size={18} />} onPress={() => onChange(id)} />
      ))}
    </div>
  );
}

/** What is looked for in this list. */
export function PhoneFind({ label, value, onChange, onClose }: {
  label: string; value: string; onChange(next: string): void; onClose(): void;
}) {
  return (
    <div className="lens-phone-find">
      <Search aria-hidden="true" />
      <Input bare type="text" enterKeyHint="search" autoFocus={!value} aria-label={label} placeholder={label} value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); if (event.key === "Escape") { event.stopPropagation(); onClose(); } }} />
      <button type="button" aria-label="Leave the search" onClick={onClose}><X aria-hidden="true" /></button>
    </div>
  );
}

/** The parts of a page in one line that is pulled sideways. */
export function PhoneSections<T extends string>({ label, value, choices, onChange }: Omit<Choices<T>, "choices"> & {
  choices: readonly (Choice<T> & { count?: number })[];
}) {
  return (
    <div className="lens-phone-sections" role="group" aria-label={label}>
      {choices.map(({ id, label: name, mark, count }) => (
        <button key={id} type="button" aria-pressed={value === id}
          onClick={(event) => { event.currentTarget.scrollIntoView?.({ inline: "center", block: "nearest" }); onChange(id); }}>
          {mark}{name}{count === undefined ? null : <small>{count}</small>}
        </button>
      ))}
    </div>
  );
}
