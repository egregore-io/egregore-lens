import "./app-pages.css";
import { useEffect, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Plus } from "lucide-react";
import { Button, IconButton, Input, Select, Textarea } from "@/ui/design/primitives";
import type {
  ScaffoldField,
  ScaffoldSchema,
} from "@/ports";

const DEFAULT_SCAFFOLD_PROFILE_ID = "default";

export function uniqueProfileName(base: string, existingNames: string[]): string {
  const existing = new Set(existingNames.map((name) => name.trim()));
  if (!existing.has(base)) return base;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base} ${index}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base} ${Date.now()}`;
}

export function normalizeScaffoldProfileId(profileId?: string | null): string {
  if (!profileId) {
    return DEFAULT_SCAFFOLD_PROFILE_ID;
  }
  return profileId;
}

export function CatalogRow({
  description,
  enabled,
  enabledLabel,
  icon,
  onOpen,
  onToggle,
  saving = false,
  title,
}: {
  description: string;
  enabled: boolean;
  enabledLabel?: string;
  icon: ReactNode;
  onOpen?: () => void;
  onToggle?: () => void;
  saving?: boolean;
  title: string;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen?.();
        }
      }}
      className="lens-scaffoldviews-catalog-row"
    >
      <div className="lens-scaffoldviews-catalog-icon">
        {icon}
      </div>
      <div className="u-min-w-0">
        <div className="u-row u-gap-2">
          <div className="lens-scaffoldviews-catalog-title">{title}</div>
          {enabled && enabledLabel ? (
            <span className="lens-scaffoldviews-catalog-badge">
              {enabledLabel}
            </span>
          ) : null}
        </div>
        <div className="lens-scaffoldviews-catalog-sub">{description}</div>
      </div>
      {onToggle ? (
        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
          disabled={saving}
          className="lens-scaffoldviews-toggle-btn"
          aria-label={enabled ? `Disable ${title}` : `Enable ${title}`}
        >
          {enabled ? <Check style={{ width: 16, height: 16 }} /> : <Plus style={{ width: 16, height: 16 }} />}
        </IconButton>
      ) : enabled ? (
        <span className="lens-scaffoldviews-enabled-check">
          <Check style={{ width: 16, height: 16 }} />
        </span>
      ) : (
        <span />
      )}
    </div>
  );
}

export function ScaffoldDetailPage({
  config,
  description,
  enabled,
  icon,
  isSaving,
  onBack,
  onConfigChange,
  onToggle,
  rootLabel = "Scaffolds",
  schema,
  title,
}: {
  config: Record<string, unknown>;
  description: string;
  enabled: boolean;
  icon: ReactNode;
  isSaving: boolean;
  onBack: () => void;
  onConfigChange: (fieldName: string, value: unknown) => void;
  onToggle: () => void;
  rootLabel?: string;
  schema: ScaffoldSchema | null;
  title: string;
}) {
  return (
    <div className="lens-scaffoldviews-detail">
      <div className="lens-scaffoldviews-detail-nav">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onBack}
          className="lens-scaffoldviews-detail-nav-btn"
        >
          <span>{rootLabel}</span>
          <ChevronRight style={{ width: 14, height: 14 }} />
          <span style={{ color: "var(--lens-text-primary)" }}>{title}</span>
        </Button>
      </div>

      <div className="lens-scaffoldviews-detail-hero">
        <div className="lens-scaffoldviews-detail-hero-icon">
          {icon}
        </div>
        <div className="u-min-w-0">
          <h2 className="lens-scaffoldviews-detail-h2">{title}</h2>
          <p className="lens-scaffoldviews-detail-desc">
            {description}
          </p>
        </div>
      </div>

      <div className="lens-scaffoldviews-detail-preview">
        <div className="lens-scaffoldviews-detail-preview-icon">
          {icon}
        </div>
      </div>

      <section className="lens-scaffoldviews-section">
        <h3 className="lens-scaffoldviews-section-h3">Includes</h3>
        <div className="lens-scaffoldviews-includes-card">
          <div className="lens-scaffoldviews-includes-row">
            <div className="lens-scaffoldviews-includes-icon">
              {icon}
            </div>
            <div className="u-min-w-0">
              <div className="lens-scaffoldviews-setting-name">{title}</div>
              <div className="lens-scaffoldviews-catalog-sub">
                {description}
              </div>
            </div>
            <ToggleSwitch checked={enabled} disabled={isSaving} onClick={onToggle} />
          </div>
        </div>
      </section>

      <section className="lens-scaffoldviews-section">
        <h3 className="lens-scaffoldviews-section-h3">Settings</h3>
        <div className="lens-scaffoldviews-settings-card">
          {!schema || schema.fields.length === 0 ? (
            <div className="lens-scaffoldviews-no-settings">
              No configurable settings for this scaffold.
            </div>
          ) : (
            <div>
              {schema.fields.map((field) => (
                <ScaffoldSettingRow
                  key={field.name}
                  field={field}
                  operations={schema.operations}
                  value={config[field.name] ?? field.default}
                  onChange={(value) => onConfigChange(field.name, value)}
                />
              ))}
            </div>
          )}
        </div>
      </section>

      <section>
        <h3 className="lens-scaffoldviews-section-h3">Information</h3>
        <div className="lens-scaffoldviews-info-card">
          <InfoRow label="Category" value="Built in, Scaffold" />
          <InfoRow label="Capabilities" value={schema?.operations.join(", ") || "Context"} />
          <InfoRow label="Developer" value="Lens" />
          <InfoRow label="Identifier" value={schema?.scaffold_id ?? title} />
        </div>
      </section>
    </div>
  );
}

function ScaffoldSettingRow({
  field,
  operations,
  onChange,
  value,
}: {
  field: ScaffoldField;
  operations: string[];
  onChange: (value: unknown) => void;
  value: unknown;
}) {
  const isOperationList =
    field.name === "disabled_operations" && operations.length > 0;
  return (
    <div className="lens-scaffoldviews-setting-row">
      <div className="u-min-w-0">
        <div className="lens-scaffoldviews-setting-name">{field.name}</div>
        {field.description && (
          <div className="lens-scaffoldviews-setting-desc">
            {field.description}
          </div>
        )}
      </div>
      {isOperationList ? (
        <div className="lens-scaffoldviews-op-list">
          {operations.map((operation) => {
            const selected = Array.isArray(value) && value.includes(operation);
            return (
              <Button
                key={operation}
                type="button"
                variant="outline"
                size="xs"
                aria-pressed={selected}
                onClick={() => {
                  const next = new Set(Array.isArray(value) ? value : []);
                  if (selected) next.delete(operation);
                  else next.add(operation);
                  onChange(Array.from(next));
                }}
                className="lens-scaffoldviews-op-chip"
                data-selected={selected ? "true" : "false"}
              >
                {operation}
              </Button>
            );
          })}
        </div>
      ) : (
        <ScaffoldSettingInput field={field} value={value} onChange={onChange} />
      )}
    </div>
  );
}

function ScaffoldSettingInput({
  field,
  onChange,
  value,
}: {
  field: ScaffoldField;
  onChange: (value: unknown) => void;
  value: unknown;
}) {
  if (field.kind === "bool") {
    return (
      <ToggleSwitch
        checked={Boolean(value)}
        onClick={() => onChange(!Boolean(value))}
      />
    );
  }

  if (field.kind === "select") {
    return (
      <label className="lens-scaffoldviews-select-wrap">
        <Select
          value={value == null ? "" : String(value)}
          onChange={(event) => onChange(event.target.value)}
          className="lens-scaffoldviews-select"
        >
          {field.choices?.map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </Select>
        <ChevronDown className="lens-scaffoldviews-select-caret" />
      </label>
    );
  }

  if (field.kind === "int" || field.kind === "float") {
    return (
      <Input
        type="number"
        step={field.kind === "float" ? 0.1 : 1}
        value={value == null ? "" : String(value)}
        placeholder={field.optional ? "default" : ""}
        onChange={(event) => {
          const raw = event.target.value;
          if (raw === "") {
            onChange(null);
            return;
          }
          const parsed =
            field.kind === "float"
              ? Number.parseFloat(raw)
              : Number.parseInt(raw, 10);
          if (!Number.isNaN(parsed)) onChange(parsed);
        }}
        className="lens-scaffoldviews-num-input"
      />
    );
  }

  if (field.kind === "json") {
    return <JsonSettingInput value={value} onChange={onChange} />;
  }

  return (
    <Input
      value={value == null ? "" : String(value)}
      placeholder={field.optional ? "default" : ""}
      onChange={(event) => onChange(event.target.value || null)}
      className="lens-scaffoldviews-text-input"
    />
  );
}

function JsonSettingInput({
  onChange,
  value,
}: {
  onChange: (value: unknown) => void;
  value: unknown;
}) {
  const [text, setText] = useState(() =>
    value == null ? "" : JSON.stringify(value, null, 2),
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setText(value == null ? "" : JSON.stringify(value, null, 2));
    setError(null);
  }, [value]);

  const commit = () => {
    const trimmed = text.trim();
    if (!trimmed) {
      onChange(null);
      setError(null);
      return;
    }
    try {
      onChange(JSON.parse(trimmed));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div className="lens-scaffoldviews-json-wrap">
      <Textarea
        value={text}
        onBlur={commit}
        onChange={(event) => setText(event.target.value)}
        spellCheck={false}
        className="lens-scaffoldviews-json-textarea"
        data-error={error ? "true" : "false"}
      />
      {error && <div className="lens-scaffoldviews-json-error">{error}</div>}
    </div>
  );
}

function ToggleSwitch({
  checked,
  disabled,
  onClick,
}: {
  checked: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onClick}
      className="lens-scaffoldviews-switch"
      data-checked={checked ? "true" : "false"}
    >
      <span
        className="lens-scaffoldviews-switch-thumb"
        data-checked={checked ? "true" : "false"}
      />
    </Button>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="lens-scaffoldviews-info-row">
      <div className="lens-scaffoldviews-info-label">{label}</div>
      <div className="lens-scaffoldviews-info-value">{value}</div>
    </div>
  );
}
