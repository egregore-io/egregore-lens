import { forwardRef, useEffect, useState, type ComponentPropsWithoutRef } from "react";
import { ArrowLeftRight, ChevronDown, Minus, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/ui/design/primitives/controls";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/ui/design/primitives/overlays";
import "./settingRows.css";

export const RowButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<"button"> & { kind?: "key" | "quiet" | "icon" }>(
  function RowButton({ kind, className, ...rest }, ref) {
    return <button type="button" {...rest} ref={ref} className={cn("lens-row-button", className)} data-kind={kind} />;
  },
);

/** One button for on or off: it says how it is now, and a press changes it. */
export function OnOff({ label, value, onChange, words = ["On", "Off"], ...rest }: Omit<ComponentPropsWithoutRef<"button">, "value" | "onChange"> & {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  words?: readonly [on: string, off: string];
}) {
  return (
    <button type="button" {...rest} role="switch" aria-checked={value} aria-label={label} className="lens-row-button lens-row-onoff"
      onClick={() => onChange(!value)}>{value ? words[0] : words[1]}</button>
  );
}

export type Choice<T extends string> = Readonly<{ value: T; label: string; disabled?: boolean }>;

/** One choice of a few: two change places with a press, more open a list. */
export function OneOf<T extends string>({ label, value, options, onChange, disabled, shown, testid }: {
  label: string;
  value: T;
  options: readonly Choice<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  /** What the button says when the value is not one of the choices. */
  shown?: string;
  testid?: string;
}) {
  const now = options.find((option) => option.value === value)?.label ?? shown ?? "";
  // A value not offered as a named choice (e.g. a mode hidden in this build)
  // shows no name and stays until the person picks one from the menu.
  const known = options.some((option) => option.value === value);
  const other = known && options.length === 2 && !shown ? options.find((option) => option.value !== value) : undefined;
  if (other && !other.disabled) return (
    <RowButton disabled={disabled} data-testid={testid} aria-label={`${label}: ${now}. Change to ${other.label}`} title={`Change to ${other.label}`}
      onClick={() => onChange(other.value)}>{now}<ArrowLeftRight aria-hidden="true" /></RowButton>
  );
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <RowButton data-testid={testid} aria-label={`${label}: ${now}`}><span>{now}</span><ChevronDown aria-hidden="true" /></RowButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="lens-row-menu">
        <DropdownMenuRadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value} disabled={option.disabled}>{option.label}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A number with less and more beside it. A typed number counts when the field is left. */
export function NumberField({ label, value, min, max, step = 1, unit, disabled, onChange }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => setDraft(null), [value]);
  const set = (next: number) => {
    setDraft(null);
    if (Number.isFinite(next)) onChange(Number(Math.min(max, Math.max(min, next)).toFixed(2)));
  };
  return (
    <span className="lens-row-number" data-long={max > 9999 || undefined}>
      <button type="button" aria-label={`${label}: less`} disabled={disabled || value <= min} onClick={() => set(value - step)}><Minus aria-hidden="true" /></button>
      <Input bare inputMode="decimal" aria-label={label} disabled={disabled} value={draft ?? value.toLocaleString("en")}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => { if (draft !== null) set(draft.trim() ? Number(draft.replace(/,/g, "")) : NaN); }}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />
      {unit ? <span>{unit}</span> : null}
      <button type="button" aria-label={`${label}: more`} disabled={disabled || value >= max} onClick={() => set(value + step)}><Plus aria-hidden="true" /></button>
    </span>
  );
}

export const TextField = forwardRef<HTMLInputElement, ComponentPropsWithoutRef<"input">>(function TextField({ className, ...rest }, ref) {
  return <Input bare autoComplete="off" spellCheck={false} {...rest} ref={ref} className={cn("lens-row-field", className)} />;
});

export function ColourField({ label, value, testid, onChange }: { label: string; value: string; testid?: string; onChange: (value: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => setDraft(null), [value]);
  return (
    <span className="lens-row-colour">
      <label style={{ background: value }}>
        <input type="color" value={value} aria-label={`${label}, choose a colour`} onChange={(event) => onChange(event.target.value)} />
      </label>
      <Input bare value={draft ?? value.toUpperCase()} maxLength={7} aria-label={`${label}, colour code`} data-testid={testid}
        onChange={(event) => {
          setDraft(event.target.value.toUpperCase());
          if (/^#[0-9a-f]{6}$/i.test(event.target.value)) onChange(event.target.value);
        }}
        onBlur={() => setDraft(null)} />
    </span>
  );
}
