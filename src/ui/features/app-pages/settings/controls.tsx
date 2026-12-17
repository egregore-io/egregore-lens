import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button, Input, Select } from "@/ui/design/primitives";
import "./settings.css";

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
      <label className="lens-settings-select-wrapper">
        <Select
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          className="lens-settings-select"
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </Select>
        <ChevronDown className="lens-settings-select-caret" />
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
        className="lens-settings-input-wide"
      />
    </SettingRow>
  );
}

export function IconAction({
  icon,
  children,
  disabled,
  rowId,
  onClick,
}: {
  icon: ReactNode;
  children: ReactNode;
  disabled?: boolean;
  rowId?: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-settings-row={rowId}
      disabled={disabled}
      onClick={onClick}
      className="lens-settings-icon-action"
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
  testid,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  testid?: string;
  onChange: (value: boolean) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <Button
        type="button"
        variant="ghost"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="lens-settings-toggle"
        data-testid={testid}
      >
        <span className="lens-settings-toggle-thumb" />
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
        className="lens-settings-input-wide"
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
      <div className="lens-settings-slider-row">
        <Input
          type="range"
          min={min}
          max={max}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
          className="lens-settings-slider u-flex-1"
        />
        <span className="lens-settings-slider-value">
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
      <div className="lens-settings-font-size-row">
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
          className="lens-settings-input-font-size"
        />
        <span className="lens-settings-font-size-suffix">{suffix}</span>
      </div>
    </SettingRow>
  );
}

/** C15 addendum: the row anchor search and deep links reveal. Native rows
 * default to a slug of their label, e.g. "Translucent sidebar" ->
 * "translucent-sidebar"; register the same id in the page's `rows`. */
export function settingsRowId(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function SettingRow({
  label,
  hint,
  rowId,
  children,
}: {
  label: string;
  hint?: string;
  rowId?: string;
  children: ReactNode;
}) {
  return (
    <div className="lens-settings-row" data-settings-row={rowId ?? settingsRowId(label)}>
      <div className="lens-settings-row-label">
        <div className="lens-settings-row-label-text">{label}</div>
        {hint && <div className="lens-settings-row-hint">{hint}</div>}
      </div>
      {children}
    </div>
  );
}

/** Reference settings shape: a small group heading (and optional actions)
 * sits ABOVE the card; the card holds only the rows. */
export function SettingsGroup({
  actions,
  children,
  hint,
  rowId,
  title,
}: {
  actions?: ReactNode;
  children: ReactNode;
  hint?: string;
  /** Anchor the whole group as one searchable row. */
  rowId?: string;
  title?: string;
}) {
  return (
    <section className="lens-settings-group" data-settings-row={rowId}>
      {title || actions ? (
        <div className="lens-settings-group-head u-row u-gap-2">
          <div className="u-flex-1 u-min-w-0">
            {title ? (
              <h2 className="lens-settings-group-title">{title}</h2>
            ) : null}
            {hint ? <p className="lens-settings-group-hint">{hint}</p> : null}
          </div>
          {actions}
        </div>
      ) : null}
      <div className="lens-settings-section">
        <div className="lens-settings-divide">{children}</div>
      </div>
    </section>
  );
}
