import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button, Input, Select } from "@/ui/design/primitives";

export function SelectRow({
  label,
  hint,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <label className="relative flex h-9 w-72 max-w-full items-center">
        <Select
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          className="h-9 w-full bg-secondary text-sm disabled:opacity-60"
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </Select>
        <ChevronDown className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
      </label>
    </SettingRow>
  );
}

export function NumberRow({
  disabled,
  label,
  hint,
  value,
  float,
  onChange,
}: {
  disabled?: boolean;
  label: string;
  hint?: string;
  value: unknown;
  float?: boolean;
  onChange: (value: number | null) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <Input
        type="number"
        step={float ? "0.1" : undefined}
        value={value == null ? "" : String(value)}
        disabled={disabled}
        placeholder="default"
        onChange={(event) => {
          const raw = event.target.value;
          if (raw === "") {
            onChange(null);
            return;
          }
          const parsed = float ? Number.parseFloat(raw) : Number.parseInt(raw, 10);
          if (!Number.isNaN(parsed)) onChange(parsed);
        }}
        className="h-9 w-72 rounded-lg text-sm"
      />
    </SettingRow>
  );
}

export function IconAction({
  icon,
  children,
  disabled,
  onClick,
}: {
  icon: ReactNode;
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={disabled}
      onClick={onClick}
      className="flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
    >
      {icon}
      <span>{children}</span>
    </Button>
  );
}

export function ToggleRow({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <Button
        type="button"
        variant="ghost"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-10 rounded-full transition-colors disabled:cursor-default disabled:opacity-50 ${
          checked ? "bg-[var(--lens-accent)]" : "bg-secondary"
        }`}
      >
        <span
          className={`absolute left-0 top-1 size-4 rounded-full bg-white transition-transform ${
            checked ? "translate-x-5" : "translate-x-1"
          }`}
        />
      </Button>
    </SettingRow>
  );
}

export function TextInputRow({
  disabled,
  label,
  hint,
  value,
  placeholder,
  onChange,
}: {
  disabled?: boolean;
  label: string;
  hint?: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <Input
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 w-72 rounded-lg text-sm"
      />
    </SettingRow>
  );
}

export function SliderRow({
  label,
  hint,
  value,
  min,
  max,
  suffix,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  suffix?: string;
  onChange: (value: number) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <div className="flex w-52 items-center gap-3">
        <Input
          type="range"
          min={min}
          max={max}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
          className="h-2 flex-1 accent-[var(--lens-accent)]"
        />
        <span className="w-14 text-right text-sm tabular-nums text-muted-foreground">
          {value}
          {suffix}
        </span>
      </div>
    </SettingRow>
  );
}

export function FontSizeRow({
  label,
  hint,
  value,
  min,
  max,
  suffix,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  suffix: string;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commit = (raw: string) => {
    const next = Number(raw);
    if (!Number.isFinite(next)) return;
    onChange(Math.min(max, Math.max(min, next)));
  };

  return (
    <SettingRow label={label} hint={hint}>
      <div className="flex items-center gap-2">
        <Input
          type="number"
          value={draft}
          min={min}
          max={max}
          onChange={(event) => {
            const raw = event.target.value;
            setDraft(raw);
            if (raw !== "") commit(raw);
          }}
          onBlur={() => {
            if (draft === "") {
              setDraft(String(value));
              return;
            }
            commit(draft);
          }}
          className="h-8 w-20 rounded-lg text-center"
        />
        <span className="text-sm text-muted-foreground">{suffix}</span>
      </div>
    </SettingRow>
  );
}

export function SettingRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-2">
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        {hint && <div className="mt-1 text-sm text-muted-foreground">{hint}</div>}
      </div>
      {children}
    </div>
  );
}
