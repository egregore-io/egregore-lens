import "./app-pages.css";
import { useEffect, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Plus } from "lucide-react";
import { Button, IconButton, Input, Select, Textarea } from "@/ui/design/primitives";
import type {
  OverseerProfileBundle,
  OverseerProfileMeta,
  ScaffoldField,
  ScaffoldSchema,
} from "@/ports";

const DEFAULT_SCAFFOLD_PROFILE_ID = "default";
const DEFAULT_OVERSEER_PROFILE_ID = "overseer-default";
const DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE = `<introspective-thoughts from="wake-context">
I am taking a step back before continuing.
I woke because: {{session_params.wake.trigger_reason}}.

<worker_system_prompt>
{{session_params.worker.system_prompt}}
</worker_system_prompt>

<worker_scaffolds>
{{session_params.worker.scaffolds}}
</worker_scaffolds>

<current_cycle>
{{session_params.worker.current_cycle_context}}
</current_cycle>
</introspective-thoughts>`;
const DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE =
  DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE;
const DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE = `<introspective-thoughts from="wake-context">
I am checking back before continuing.
This is a successive wake.
I woke because: {{session_params.wake.trigger_reason}}.

<worker_system_prompt>
{{session_params.worker.system_prompt}}
</worker_system_prompt>

<worker_scaffolds>
{{session_params.worker.scaffolds}}
</worker_scaffolds>

<current_cycle>
{{session_params.worker.current_cycle_context}}
</current_cycle>
</introspective-thoughts>`;
const DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE = `<introspective-thoughts from="{{session_params.worker.id}}">
{{session_params.worker.message}}

When I introspect, check:
- What am I trying to finish right now?
- Did I miss anything from the current cycle?
- Are there stale files, failed tools, or notifications I need to account for?
- Should I add a note, close context, or continue without intervention?

Tool failure guidance:
If a tool fails, inspect whether the failure is caused by tool misuse, scaffold capacity, stale context, or a genuine runtime failure.
If file-manager capacity is high but no files are open, do not conclude the file manager is broken.

If the build fails after many edits, ask what smallest verification step is missing before opening more files.
</introspective-thoughts>`;

export function defaultOverseerProfileBundle(): OverseerProfileBundle {
  return {
    id: DEFAULT_OVERSEER_PROFILE_ID,
    name: "Default Overseer",
    provider: null,
    reasoning_effort: "auto",
    context_mode: "summary",
    overseer_mode: "wake",
    concurrency: "concurrent",
    first_wake: 2,
    cadence: 5,
    max_tool_failures: null,
    consecutive_tool_failures: null,
    overseer_awake: 2,
    overseer_cadence: 5,
    overseer_token_threshold: null,
    system_message: "",
    wake_ingress_template: DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
    first_wake_ingress_template: DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
    recurring_wake_ingress_template:
      DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
    introspection_request_template:
      DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
    prompt_path: null,
    private_scaffold_profile_id: null,
    builtin: true,
    created_at: 0,
    updated_at: 0,
  };
}

export function buildOverseerBehaviorMarkdown(bundle: OverseerProfileBundle): string {
  const wakeIngress =
    bundle.wake_ingress_template ?? DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE;
  const firstWakeIngress =
    bundle.first_wake_ingress_template ??
    wakeIngress ??
    DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE;
  const recurringWakeIngress =
    bundle.recurring_wake_ingress_template ??
    wakeIngress ??
    DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE;
  const introspection =
    bundle.introspection_request_template ??
    DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE;
  return `---
kind: overseer
profile: ${bundle.id || DEFAULT_OVERSEER_PROFILE_ID}
mode: ${bundle.overseer_mode || "wake"}
concurrency: ${bundle.concurrency || "concurrent"}
model: ${bundle.provider || "inherit"}
reasoning_effort: ${bundle.reasoning_effort || "auto"}
first_wake: ${bundle.first_wake ?? bundle.overseer_awake ?? 2}
cadence: ${bundle.cadence ?? bundle.overseer_cadence ?? 5}
max_tool_failures: ${bundle.max_tool_failures ?? "disabled"}
consecutive_tool_failures: ${bundle.consecutive_tool_failures ?? "disabled"}
token_threshold: ${bundle.overseer_token_threshold ?? "disabled"}
---

# Overseer

## Metadata

This section is generated from Lens metadata controls.
System instructions are edited in the separate system instructions surface.

## Automatic first wake

\`\`\`xml
${firstWakeIngress}
\`\`\`

## Successive wake

\`\`\`xml
${recurringWakeIngress}
\`\`\`

## Introspection request

\`\`\`xml
${introspection}
\`\`\`
`;
}

export function formatInstructionStats(text: string): string {
  if (!text) return "0 lines · 0 chars";
  const lines = text.split(/\r\n|\r|\n/).length;
  return `${lines.toLocaleString()} lines · ${text.length.toLocaleString()} chars`;
}

export function formatOverseerProfileDescription(profile: OverseerProfileMeta): string {
  const model = profile.provider || "chat model";
  const awake = profile.first_wake || profile.overseer_awake || 2;
  const cadence = profile.cadence || profile.overseer_cadence || 5;
  const tokenThreshold = profile.overseer_token_threshold
    ? `, token ${profile.overseer_token_threshold}`
    : "";
  const failures = profile.max_tool_failures
    ? `, failures ${profile.max_tool_failures}`
    : "";
  const consecutive = profile.consecutive_tool_failures
    ? `, consecutive ${profile.consecutive_tool_failures}`
    : "";
  const contextMode = profile.context_mode || "summary";
  const overseerMode = profile.overseer_mode || "wake";
  const concurrency = profile.concurrency || "concurrent";
  return `${model} · ${profile.reasoning_effort || "auto"} · ${contextMode}/${overseerMode}/${concurrency} · first ${awake}, cadence ${cadence}${failures}${consecutive}${tokenThreshold}`;
}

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
