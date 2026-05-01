// Settings modal — per-scaffold __init__ params.
//
// Each scaffold's section is rendered from its introspected schema
// (returned by get_scaffold_schemas). Field "kind" picks the right
// input: int/float → number, bool → checkbox, str → text (or select
// when there are choices), json → JSON textarea.
//
// Applying changes rebuilds the agent (scaffolds are constructor-only)
// and reloads the current session's history so the conversation stays
// intact across the swap.

import { useEffect, useMemo, useState } from "react";
import {
  getScaffoldSchemas,
  getScaffoldConfigs,
  updateScaffoldConfigs,
  type ScaffoldSchema,
  type ScaffoldField,
} from "../lib/ipc";

interface Props {
  open: boolean;
  onClose: () => void;
  // Scaffolds the user currently has mounted. We only render config
  // sections for these — schemas for unmounted scaffolds would just be
  // dead UI. Use the StatusBar's ScaffoldPicker to mount/unmount.
  mountedScaffolds: string[];
  // Bumped after a successful apply so the host can refresh snapshot,
  // chat stream, etc. (apply rebuilds the agent under the hood).
  onApplied: () => void;
}

type ConfigsMap = Record<string, Record<string, unknown>>;

export function SettingsPanel({ open, onClose, mountedScaffolds, onApplied }: Props) {
  const [schemas, setSchemas] = useState<ScaffoldSchema[]>([]);
  const [configs, setConfigs] = useState<ConfigsMap>({});
  const [draft, setDraft] = useState<ConfigsMap>({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const [sch, cfg] = await Promise.all([getScaffoldSchemas(), getScaffoldConfigs()]);
        if (cancelled) return;
        setSchemas(sch.scaffolds);
        setConfigs(cfg.configs);
        setDraft(cfg.configs);
      } catch (e) {
        if (cancelled) return;
        setError(String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Esc closes; Cmd/Ctrl+S applies.
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        void handleApply();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, draft]);

  const dirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(configs),
    [draft, configs],
  );

  const sectionsToRender = useMemo(
    () => schemas.filter((s) => mountedScaffolds.includes(s.scaffold_id)),
    [schemas, mountedScaffolds],
  );

  const updateField = (scaffoldId: string, fieldName: string, value: unknown) => {
    setDraft((prev) => {
      const next = { ...prev };
      const sectionPrev = next[scaffoldId] || {};
      const section = { ...sectionPrev };
      // null = use scaffold's own default (drop the override)
      if (value === null || value === undefined) {
        delete section[fieldName];
      } else {
        section[fieldName] = value;
      }
      if (Object.keys(section).length === 0) {
        delete next[scaffoldId];
      } else {
        next[scaffoldId] = section;
      }
      return next;
    });
  };

  const handleApply = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setError(null);
    try {
      await updateScaffoldConfigs(draft);
      setConfigs(draft);
      onApplied();
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-window settings-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
      >
        <div className="modal-head">
          <span className="cap" id="settings-title">Scaffold settings</span>
          <button
            className="panel-icon-btn"
            onClick={onClose}
            aria-label="Close"
            title="Close (Esc)"
          >
            ✕
          </button>
        </div>

        <div className="modal-body settings-body">
          {loading && <div className="settings-status">Loading…</div>}
          {error && <div className="settings-error">{error}</div>}

          {!loading && sectionsToRender.length === 0 && (
            <div className="settings-status">
              No scaffolds mounted. Mount one from the status bar to configure
              its parameters here.
            </div>
          )}

          {/*
            Agent section — fields the schema marked agent_section. Each
            input fans out: setting operation_retention here writes it to
            every mounted scaffold that accepts the param. Hidden from
            per-scaffold sections so it doesn't render twice.
          */}
          {sectionsToRender.length > 0 && (
            <AgentSection
              schemas={sectionsToRender}
              draft={draft}
              onChange={(fieldName, value) => {
                setDraft((prev) => {
                  const next = { ...prev };
                  for (const sch of sectionsToRender) {
                    if (!sch.agent_section_fields.includes(fieldName)) continue;
                    const sectionPrev = next[sch.scaffold_id] || {};
                    const section = { ...sectionPrev };
                    if (value === null || value === undefined) {
                      delete section[fieldName];
                    } else {
                      section[fieldName] = value;
                    }
                    if (Object.keys(section).length === 0) {
                      delete next[sch.scaffold_id];
                    } else {
                      next[sch.scaffold_id] = section;
                    }
                  }
                  return next;
                });
              }}
            />
          )}

          {sectionsToRender.map((schema) => (
            <ScaffoldSection
              key={schema.scaffold_id}
              schema={schema}
              values={draft[schema.scaffold_id] || {}}
              onChange={(name, value) => updateField(schema.scaffold_id, name, value)}
            />
          ))}
        </div>

        <div className="settings-footer">
          <button className="settings-btn settings-btn-ghost" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button
            className="settings-btn settings-btn-primary"
            onClick={handleApply}
            disabled={!dirty || saving}
            title={
              dirty
                ? "Save — agent rebuilds, conversation preserved"
                : "No changes to save"
            }
          >
            {saving ? "Saving…" : dirty ? "Save settings" : "No changes"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ScaffoldSection({
  schema,
  values,
  onChange,
}: {
  schema: ScaffoldSchema;
  values: Record<string, unknown>;
  onChange: (name: string, value: unknown) => void;
}) {
  // Per-scaffold rendering skips fields hoisted to the global Agent
  // section (they show up there instead).
  const renderable = schema.fields.filter(
    (f) => !schema.agent_section_fields.includes(f.name),
  );
  return (
    <section className="settings-section">
      <header className="settings-section-head">
        <h3 className="settings-section-title">{schema.label}</h3>
        {schema.description && (
          <p className="settings-section-hint">{schema.description}</p>
        )}
      </header>
      <div className="settings-section-body">
        {renderable.length === 0 && (
          <div className="settings-status">No configurable params.</div>
        )}
        {renderable.map((field) => (
          <FieldRow
            key={field.name}
            field={field}
            value={values[field.name]}
            scaffoldOperations={schema.operations}
            onChange={(v) => onChange(field.name, v)}
          />
        ))}
      </div>
    </section>
  );
}

function AgentSection({
  schemas,
  draft,
  onChange,
}: {
  schemas: ScaffoldSchema[];
  draft: ConfigsMap;
  onChange: (fieldName: string, value: unknown) => void;
}) {
  // Union of fields any mounted scaffold marked as agent_section. We
  // de-duplicate by name (operation_ttl on InternalNotes and TaskList
  // is the same conceptual setting; one input controls both).
  const fieldByName = new Map<string, ScaffoldField>();
  for (const sch of schemas) {
    for (const fname of sch.agent_section_fields) {
      const f = sch.fields.find((x) => x.name === fname);
      if (f && !fieldByName.has(fname)) {
        fieldByName.set(fname, f);
      }
    }
  }
  const fields = Array.from(fieldByName.values());
  if (fields.length === 0) return null;

  // Effective value for a field = whatever the first scaffold has for
  // it (they should agree since the input fans out). Fall back to
  // schema default if nothing's been set.
  const effectiveValue = (fname: string): unknown => {
    for (const sch of schemas) {
      if (!sch.agent_section_fields.includes(fname)) continue;
      const v = draft[sch.scaffold_id]?.[fname];
      if (v !== undefined) return v;
    }
    return undefined;
  };

  // Whether anyone has overridden this field — controls the "default"
  // tag and the reset button.
  const isOverridden = (fname: string): boolean => {
    for (const sch of schemas) {
      if (!sch.agent_section_fields.includes(fname)) continue;
      if (draft[sch.scaffold_id]?.[fname] !== undefined) return true;
    }
    return false;
  };

  return (
    <section className="settings-section">
      <header className="settings-section-head">
        <h3 className="settings-section-title">Agent</h3>
        <p className="settings-section-hint">
          Cross-scaffold defaults. Editing here applies to every mounted
          scaffold that accepts the parameter.
        </p>
      </header>
      <div className="settings-section-body">
        {fields.map((field) => {
          const value = effectiveValue(field.name);
          const overridden = isOverridden(field.name);
          // Synthesize a synthetic field row — same shape as FieldRow
          // but the value+override status come from the union.
          return (
            <FieldRowRaw
              key={field.name}
              field={field}
              value={overridden ? value : field.default}
              isOverridden={overridden}
              onChange={(v) => onChange(field.name, v)}
            />
          );
        })}
      </div>
    </section>
  );
}

function FieldRow({
  field,
  value,
  onChange,
  scaffoldOperations,
}: {
  field: ScaffoldField;
  value: unknown;
  onChange: (v: unknown) => void;
  scaffoldOperations?: string[];
}) {
  const isOverridden = value !== undefined;
  const effective = isOverridden ? value : field.default;
  return (
    <FieldRowRaw
      field={field}
      value={effective}
      isOverridden={isOverridden}
      onChange={onChange}
      scaffoldOperations={scaffoldOperations}
    />
  );
}

function FieldRowRaw({
  field,
  value,
  isOverridden,
  onChange,
  scaffoldOperations,
}: {
  field: ScaffoldField;
  value: unknown;
  isOverridden: boolean;
  onChange: (v: unknown) => void;
  scaffoldOperations?: string[];
}) {
  const labelExtras: string[] = [];
  if (field.optional) labelExtras.push("optional");
  if (!isOverridden) labelExtras.push("default");

  // Special case: disabled_operations is a list-of-strings whose valid
  // values are the scaffold's @operation names. Render as a checkbox
  // picker rather than a JSON textarea so the user can't typo it.
  const useOperationPicker =
    field.name === "disabled_operations" &&
    scaffoldOperations &&
    scaffoldOperations.length > 0;

  return (
    <div className="settings-field">
      <div className="settings-field-label">
        <span>
          {field.name}
          {labelExtras.length > 0 && (
            <span className="settings-field-tags">
              {" "}
              {labelExtras.join(" · ")}
            </span>
          )}
        </span>
        {field.description && (
          <span className="settings-field-hint">{field.description}</span>
        )}
      </div>
      <div className="settings-field-input">
        {useOperationPicker ? (
          <OperationPicker
            available={scaffoldOperations!}
            selected={Array.isArray(value) ? (value as string[]) : []}
            onChange={(next) =>
              onChange(next.length === 0 ? null : next)
            }
          />
        ) : (
          <FieldInput field={field} value={value} onChange={onChange} />
        )}
        {isOverridden && (
          <button
            type="button"
            className="settings-field-reset"
            onClick={() => onChange(null)}
            title="Reset to scaffold default"
          >
            reset
          </button>
        )}
      </div>
    </div>
  );
}

function OperationPicker({
  available,
  selected,
  onChange,
}: {
  available: string[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const set = new Set(selected);
  // Toggle pills (button-style). Filled = disabled. Native checkboxes
  // rendered too small for readable labels.
  return (
    <div className="settings-op-picker">
      {available.map((op) => {
        const isDisabled = set.has(op);
        return (
          <button
            key={op}
            type="button"
            className={`settings-op-pill ${isDisabled ? "is-on" : ""}`}
            title={isDisabled ? `Re-enable ${op}` : `Disable ${op}`}
            aria-pressed={isDisabled}
            onClick={() => {
              const next = new Set(set);
              if (isDisabled) next.delete(op);
              else next.add(op);
              onChange(Array.from(next));
            }}
          >
            {op}
          </button>
        );
      })}
    </div>
  );
}

function FieldInput({
  field,
  value,
  onChange,
}: {
  field: ScaffoldField;
  value: unknown;
  onChange: (v: unknown) => void;
}) {
  switch (field.kind) {
    case "bool": {
      const on = Boolean(value);
      return (
        <button
          type="button"
          className={`settings-bool ${on ? "is-on" : "is-off"}`}
          onClick={() => onChange(!on)}
          aria-pressed={on}
        >
          <span className="settings-bool-knob" />
          <span className="settings-bool-label">{on ? "Enabled" : "Disabled"}</span>
        </button>
      );
    }

    case "int":
    case "float":
      return (
        <input
          className="settings-input"
          type="number"
          step={field.kind === "float" ? 0.1 : 1}
          value={value == null ? "" : String(value)}
          placeholder={field.optional ? "default" : ""}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "") {
              onChange(field.optional ? null : 0);
              return;
            }
            const n = field.kind === "float" ? parseFloat(v) : parseInt(v, 10);
            if (!Number.isNaN(n)) onChange(n);
          }}
        />
      );

    case "select":
      return (
        <select
          className="settings-input"
          value={value == null ? "" : String(value)}
          onChange={(e) => onChange(e.target.value)}
        >
          {field.choices?.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      );

    case "json":
      return <JsonInput value={value} onChange={onChange} />;

    case "str":
    default:
      return (
        <input
          className="settings-input"
          type="text"
          value={value == null ? "" : String(value)}
          placeholder={field.optional ? "default" : ""}
          onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
        />
      );
  }
}

function JsonInput({
  value,
  onChange,
}: {
  value: unknown;
  onChange: (v: unknown) => void;
}) {
  // Local text state so the user can type partial JSON without it being
  // rejected on every keystroke. Commit on blur (parse and propagate).
  const [text, setText] = useState(() =>
    value == null ? "" : JSON.stringify(value, null, 2),
  );
  const [parseError, setParseError] = useState<string | null>(null);

  useEffect(() => {
    setText(value == null ? "" : JSON.stringify(value, null, 2));
  }, [value]);

  const commit = () => {
    if (text.trim() === "") {
      onChange(null);
      setParseError(null);
      return;
    }
    try {
      onChange(JSON.parse(text));
      setParseError(null);
    } catch (e) {
      setParseError(String(e));
    }
  };

  return (
    <div className="settings-json">
      <textarea
        className="settings-textarea settings-json-input"
        rows={3}
        value={text}
        placeholder="JSON value (or leave blank for default)"
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        spellCheck={false}
      />
      {parseError && (
        <div className="settings-json-error">Invalid JSON: {parseError}</div>
      )}
    </div>
  );
}
