import type { KeyboardEvent, ReactNode } from "react";

/** The arrow keys go through the choices of a group, and choose. */
export function stepThroughRadios(event: KeyboardEvent<HTMLElement>): void {
  const step = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 0;
  const at = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[role=radio]") : null;
  if (!step || !at) return;
  event.preventDefault();
  const all = [...event.currentTarget.querySelectorAll<HTMLElement>("[role=radio]")];
  const next = all[(all.indexOf(at) + step + all.length) % all.length];
  next?.focus();
  next?.click();
}

export type RadioItem<T extends string> = Readonly<{ value: T; label: string; testid?: string }>;

/** One choice of a few that are all in sight. `draw` says how each of them looks; without it they are the parts of one bar. */
export function RadioSet<T extends string, Item extends RadioItem<T>>({ label, value, items, onChange, draw, className = "lens-look-bar", itemClass, testid }: {
  label: string;
  value: T | null;
  items: readonly Item[];
  onChange: (value: T) => void;
  draw?: (item: Item, on: boolean) => ReactNode;
  className?: string;
  itemClass?: string;
  testid?: string;
}) {
  const reached = items.some((item) => item.value === value) ? value : items[0]?.value;
  return (
    <div className={className} role="radiogroup" aria-label={label} onKeyDown={stepThroughRadios}>
      {items.map((item) => {
        const on = item.value === value;
        return (
          <button key={item.value} type="button" role="radio" aria-checked={on} aria-label={draw ? item.label : undefined} tabIndex={item.value === reached ? 0 : -1}
            className={itemClass} data-testid={item.testid ?? (testid ? `${testid}-${item.value}` : undefined)} onClick={() => onChange(item.value)}>
            {draw ? draw(item, on) : item.label}
          </button>
        );
      })}
    </div>
  );
}

/** On or off, as a switch. */
export function Switch({ label, value, disabled, testid, onChange }: { label: string; value: boolean; disabled?: boolean; testid?: string; onChange: (value: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={value} aria-label={label} disabled={disabled} data-testid={testid} className="lens-look-switch" onClick={() => onChange(!value)} />;
}
