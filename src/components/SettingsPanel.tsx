// Settings panel = unified profile editor.
//
// Picks a profile (defaults to the active one), shows its full bundle in
// tabs (Agent / Instructions / per-scaffold), and lets the user save
// changes back to that profile or apply it (make it active + rebuild).
//
// Save dispatches:
//   - Editing the active profile + only hot-applicable changes → use the
//     fine-grained mutators (updateAgentSettings / updateInstructions /
//     updateScaffoldConfigs) so conversation is preserved.
//   - Editing the active profile but provider or scaffolds list changed →
//     saveProfileBundle then applyProfile (rotates session).
//   - Editing a non-active profile → saveProfileBundle (persists; the
//     running agent is untouched).
//
// Apply makes the editing profile active. If there are unsaved changes,
// they get saved first so the apply uses the latest draft.

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  applyProfile,
  getActiveProfile,
  getScaffoldSchemas,
  listProviders,
  listScaffolds,
  saveProfileBundle,
  updateAgentSettings,
  updateInstructions,
  updateScaffoldConfigs,
  type ProfileBundle,
  type ScaffoldField,
  type ScaffoldSchema,
} from "../lib/ipc";
import type { ProviderGroup, ScaffoldInfo } from "../lib/types";
import { useSubscribe } from "../lib/useSubscribe";

interface Props {
  open: boolean;
  onClose: () => void;
  // Bumped after a successful Apply so the host can refresh snapshot,
  // chat stream, etc. (Apply rebuilds the agent under the hood.)
  onApplied: () => void;
  // What's currently mounted on the running agent. We render a settings
  // tab per mounted scaffold so users always see configurable scaffolds
  // regardless of whether they appear on the active profile yet.
  mountedScaffolds: string[];
}

type ConfigsMap = Record<string, Record<string, unknown>>;
type CallMode = "call" | "acall" | "astream";

const TAB_KEY = "lens.settings.tab";

// Mutable agent-level settings — names mapped to UI input kinds. Anything
// not in this map is dropped from the Agent tab even if the backend sends
// it. (Read-only display fields stay out by design.)
const AGENT_FIELD_DEFS: Record<string, { kind: ScaffoldField["kind"]; hint?: string }> = {
  max_tool_hops: {
    kind: "int",
    hint: "Cap on provider→tool→provider hops within one user message. Empty = no cap.",
  },
  max_tool_executions: {
    kind: "int",
    hint: "Hard limit on total tool executions per turn. Empty = unlimited.",
  },
  tool_retention: {
    kind: "int",
    hint: "How many past tool calls/results to keep in context. Empty = unlimited.",
  },
  reasoning: {
    kind: "bool",
    hint: "Require a reasoning-capable model.",
  },
  api_call_delay: {
    kind: "float",
    hint: "Throttle between provider calls (seconds). Empty = no delay.",
  },
};

// Empty bundle skeleton used while loading or as a fallback.
const EMPTY_BUNDLE: ProfileBundle = {
  id: "",
  name: "",
  provider: "",
  instructions: "",
  scaffolds: [],
  scaffold_configs: {},
  call_mode: "acall",
  agent_settings: {},
  builtin: false,
  created_at: 0,
  updated_at: 0,
};

export function SettingsPanel({ open, onClose, onApplied, mountedScaffolds }: Props) {
  // ---- profile state ----
  // SettingsPanel always edits the *active* profile. To edit another
  // profile, switch to it via ProfilesPanel — there's no in-panel
  // selector. Keeps the mental model clean: settings = active profile.
  const [activeProfileId, setActiveProfileId] = useState<string>("default");
  // Server snapshot — used as the "clean" reference for diffing dirtiness
  // and for deciding which fine-grained mutator to call on save.
  const [bundle, setBundle] = useState<ProfileBundle>(EMPTY_BUNDLE);
  // User's working copy.
  const [draft, setDraft] = useState<ProfileBundle>(EMPTY_BUNDLE);

  // ---- options for the editor ----
  const [schemas, setSchemas] = useState<ScaffoldSchema[]>([]);
  const [providerGroups, setProviderGroups] = useState<ProviderGroup[]>([]);
  const [scaffoldOptions, setScaffoldOptions] = useState<ScaffoldInfo[]>([]);
  const [agentMutableFields, setAgentMutableFields] = useState<string[]>([]);

  // ---- ui state ----
  const [activeTab, setActiveTab] = useState<string>(() => {
    try { return localStorage.getItem(TAB_KEY) || "agent"; } catch { return "agent"; }
  });
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Refresh the active profile + the editor lookup lists.
  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [active, sch, provs, scaffs] = await Promise.all([
        getActiveProfile(),
        getScaffoldSchemas(),
        listProviders(),
        listScaffolds(),
      ]);
      setActiveProfileId(active.profile_id);
      setBundle(active.bundle);
      setDraft(active.bundle);
      setSchemas(sch.scaffolds);
      setProviderGroups(provs.groups);
      setScaffoldOptions(scaffs.scaffolds);
      setAgentMutableFields(Object.keys(AGENT_FIELD_DEFS));
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      if (!cancelled) await reload();
    })();
    return () => {
      cancelled = true;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // External mutations refresh the panel.
  const refreshIfOpen = useCallback(() => {
    if (!open) return;
    void reload();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useSubscribe("profiles_changed", refreshIfOpen);
  useSubscribe("scaffold_configs_changed", refreshIfOpen);
  useSubscribe("agent_settings_changed", refreshIfOpen);
  useSubscribe("instructions_changed", refreshIfOpen);

  useEffect(() => {
    try { localStorage.setItem(TAB_KEY, activeTab); } catch { /* ignore */ }
  }, [activeTab]);

  // Esc closes; Cmd/Ctrl+S saves.
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, draft, bundle]);

  // ---- dirtiness ----

  const dirty = useMemo(() => {
    if (!bundle.id) return false;
    return JSON.stringify(serializeForDiff(bundle)) !== JSON.stringify(serializeForDiff(draft));
  }, [bundle, draft]);

  // What changed between bundle and draft? Drives save dispatch.
  const diff = useMemo(() => computeDiff(bundle, draft), [bundle, draft]);

  // ---- mutations ----

  // Saving with provider/scaffolds-list changes implies a full rebuild
  // that mints a new session (conversation reset). Visible warning in
  // the footer; user confirms via Save.
  const wouldRotateSession = diff.providerChanged || diff.scaffoldsChanged;

  const handleSave = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (diff.providerChanged || diff.scaffoldsChanged) {
        // Provider or scaffolds list changed → full rebuild via apply.
        await saveProfileBundle({
          name: draft.name,
          provider: draft.provider,
          instructions: draft.instructions,
          scaffolds: draft.scaffolds,
          scaffold_configs: draft.scaffold_configs,
          call_mode: draft.call_mode as CallMode,
          agent_settings: draft.agent_settings as Record<string, unknown>,
          profile_id: draft.id,
        });
        await applyProfile(draft.id);
        onApplied();
      } else {
        // Hot path: only mutable bits changed, apply surgically so the
        // conversation is preserved.
        if (diff.agentSettingsChanged) {
          const updates: Record<string, unknown> = {};
          for (const k of Object.keys(AGENT_FIELD_DEFS)) {
            const a = (draft.agent_settings as Record<string, unknown>)[k];
            const b = (bundle.agent_settings as Record<string, unknown>)[k];
            if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) {
              updates[k] = a;
            }
          }
          if (Object.keys(updates).length > 0) await updateAgentSettings(updates);
        }
        if (diff.instructionsChanged) {
          await updateInstructions(draft.instructions);
        }
        if (diff.scaffoldConfigsChanged) {
          await updateScaffoldConfigs(draft.scaffold_configs);
        }
        if (diff.nameChanged || diff.callModeChanged) {
          await saveProfileBundle({
            name: draft.name,
            provider: draft.provider,
            instructions: draft.instructions,
            scaffolds: draft.scaffolds,
            scaffold_configs: draft.scaffold_configs,
            call_mode: draft.call_mode as CallMode,
            agent_settings: draft.agent_settings as Record<string, unknown>,
            profile_id: draft.id,
          });
        }
      }
      await reload();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleApply = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      if (dirty) {
        // Persist first so apply uses the latest draft.
        await saveProfileBundle({
          name: draft.name,
          provider: draft.provider,
          instructions: draft.instructions,
          scaffolds: draft.scaffolds,
          scaffold_configs: draft.scaffold_configs,
          call_mode: draft.call_mode as CallMode,
          agent_settings: draft.agent_settings as Record<string, unknown>,
          profile_id: draft.id,
        });
      }
      await applyProfile(draft.id);
      onApplied();
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  // Save current draft as a new profile, then activate it. The user is
  // saying "fork the current profile under a new name" — so apply the
  // new one immediately, since the natural follow-up is to keep working
  // under it.
  const handleSaveAs = async () => {
    const name = window.prompt("New profile name:", draft.name + " (copy)");
    if (!name || !name.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const meta = await saveProfileBundle({
        name: name.trim(),
        provider: draft.provider,
        instructions: draft.instructions,
        scaffolds: draft.scaffolds,
        scaffold_configs: draft.scaffold_configs,
        call_mode: draft.call_mode as CallMode,
        agent_settings: draft.agent_settings as Record<string, unknown>,
        profile_id: null,
      });
      await applyProfile(meta.id);
      onApplied();
      await reload();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  // ---- field updaters ----

  const updateDraft = (patch: Partial<ProfileBundle>) =>
    setDraft((prev) => ({ ...prev, ...patch }));

  const updateScaffoldField = (scaffoldId: string, fieldName: string, value: unknown) => {
    setDraft((prev) => {
      const cfgs: ConfigsMap = { ...(prev.scaffold_configs as ConfigsMap) };
      const sectionPrev = cfgs[scaffoldId] || {};
      const section = { ...sectionPrev };
      if (value === null || value === undefined) {
        delete section[fieldName];
      } else {
        section[fieldName] = value;
      }
      if (Object.keys(section).length === 0) {
        delete cfgs[scaffoldId];
      } else {
        cfgs[scaffoldId] = section;
      }
      return { ...prev, scaffold_configs: cfgs };
    });
  };

  const updateAgentSetting = (name: string, value: unknown) => {
    setDraft((prev) => {
      const cur = (prev.agent_settings as Record<string, unknown>) || {};
      const next = { ...cur };
      if (value === null || value === undefined) delete next[name];
      else next[name] = value;
      return { ...prev, agent_settings: next };
    });
  };

  // Render a scaffold tab for every scaffold that's either mounted on the
  // running agent OR sitting on the active profile. Without the
  // `mountedScaffolds` half, brand-new profiles (default starts empty)
  // would have no scaffold tabs at all even though the user has scaffolds
  // running. With both, tabs always reflect what's configurable.
  const sectionsToRender = useMemo(() => {
    const ids = new Set<string>([...mountedScaffolds, ...draft.scaffolds]);
    return schemas.filter((s) => ids.has(s.scaffold_id));
  }, [schemas, draft.scaffolds, mountedScaffolds]);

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
          <div className="settings-head-left">
            <span className="cap" id="settings-title">Settings</span>
            <span className="settings-active-notice">
              editing{" "}
              <strong>{bundle.name || activeProfileId}</strong>
              {bundle.builtin && <span className="settings-active-tag">built-in</span>}
            </span>
          </div>
          <button
            className="panel-icon-btn"
            onClick={onClose}
            aria-label="Close"
            title="Close (Esc)"
          >
            ✕
          </button>
        </div>

        <div className="settings-split">
          {!loading && (
            <div className="settings-tabs" role="tablist">
              <TabButton id="agent" active={activeTab} onPick={setActiveTab}>Agent</TabButton>
              <TabButton id="instructions" active={activeTab} onPick={setActiveTab}>Instructions</TabButton>
              {sectionsToRender.map((schema) => (
                <TabButton
                  key={schema.scaffold_id}
                  id={schema.scaffold_id}
                  active={activeTab}
                  onPick={setActiveTab}
                >
                  {schema.label}
                </TabButton>
              ))}
            </div>
          )}

          <div className="modal-body settings-body">
            {loading && <div className="settings-status">Loading…</div>}
            {error && <div className="settings-error">{error}</div>}

            {!loading && activeTab === "agent" && (
              <AgentTab
                draft={draft}
                bundle={bundle}
                providerGroups={providerGroups}
                scaffoldOptions={scaffoldOptions}
                schemas={sectionsToRender}
                agentMutableFields={agentMutableFields}
                onPatch={updateDraft}
                onAgentField={updateAgentSetting}
                onScaffoldField={updateScaffoldField}
              />
            )}

            {!loading && activeTab === "instructions" && (
              <InstructionsTab
                value={draft.instructions}
                onChange={(content) => updateDraft({ instructions: content })}
              />
            )}

            {!loading && activeTab !== "agent" && activeTab !== "instructions" && (() => {
              const schema = sectionsToRender.find((s) => s.scaffold_id === activeTab);
              if (!schema) {
                return (
                  <div className="settings-status">
                    Scaffold not in this profile. Pick another tab or add it
                    in the Agent tab.
                  </div>
                );
              }
              return (
                <ScaffoldSection
                  key={schema.scaffold_id}
                  schema={schema}
                  values={(draft.scaffold_configs as ConfigsMap)[schema.scaffold_id] || {}}
                  onChange={(name, value) =>
                    updateScaffoldField(schema.scaffold_id, name, value)
                  }
                />
              );
            })()}
          </div>
        </div>

        <div className="settings-footer">
          <div className="settings-footer-left">
            {wouldRotateSession && (
              <span className="settings-warn">
                Saving will reset the current conversation (provider or scaffolds changed).
              </span>
            )}
          </div>
          <div className="settings-footer-right">
            <button
              className="settings-btn settings-btn-ghost"
              onClick={handleSaveAs}
              disabled={saving}
              title="Fork the current settings under a new profile name"
            >
              Save As…
            </button>
            <button
              className="settings-btn settings-btn-ghost"
              onClick={handleApply}
              disabled={saving}
              title="Re-apply this profile (rebuilds the agent — current conversation is preserved)"
            >
              Re-apply
            </button>
            <button
              className="settings-btn settings-btn-primary"
              onClick={handleSave}
              disabled={!dirty || saving}
              title={dirty ? "Save changes to this profile" : "No changes to save"}
            >
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function TabButton({
  id,
  active,
  onPick,
  children,
}: {
  id: string;
  active: string;
  onPick: (id: string) => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active === id}
      className={`settings-tab ${active === id ? "is-active" : ""}`}
      onClick={() => onPick(id)}
    >
      {children}
    </button>
  );
}

// ============================================================
// Agent tab — provider, scaffolds list, agent_settings, and
// hoisted cross-scaffold params.
// ============================================================
function AgentTab({
  draft,
  bundle: _bundle,
  providerGroups,
  scaffoldOptions,
  schemas,
  agentMutableFields,
  onPatch,
  onAgentField,
  onScaffoldField,
}: {
  draft: ProfileBundle;
  bundle: ProfileBundle;
  providerGroups: ProviderGroup[];
  scaffoldOptions: ScaffoldInfo[];
  schemas: ScaffoldSchema[];
  agentMutableFields: string[];
  onPatch: (patch: Partial<ProfileBundle>) => void;
  onAgentField: (name: string, value: unknown) => void;
  onScaffoldField: (scaffoldId: string, fieldName: string, value: unknown) => void;
}) {
  const settings = (draft.agent_settings as Record<string, unknown>) || {};

  const toggleScaffold = (sid: string) => {
    const set = new Set(draft.scaffolds);
    if (set.has(sid)) set.delete(sid);
    else set.add(sid);
    onPatch({ scaffolds: [...set] });
  };

  return (
    <>
      <section className="settings-section">
        <header className="settings-section-head">
          <h3 className="settings-section-title">Identity</h3>
        </header>
        <div className="settings-section-body">
          <div className="settings-field">
            <div className="settings-field-label"><span>name</span></div>
            <div className="settings-field-input">
              <input
                className="settings-input"
                type="text"
                value={draft.name}
                onChange={(e) => onPatch({ name: e.target.value })}
              />
            </div>
          </div>
          <ProviderModelPicker
            value={draft.provider}
            providerGroups={providerGroups}
            onChange={(next) => onPatch({ provider: next })}
          />
          <div className="settings-field">
            <div className="settings-field-label">
              <span>call mode</span>
              <span className="settings-field-hint">Default streaming mode for this profile's sessions.</span>
            </div>
            <div className="settings-field-input">
              <select
                className="settings-input"
                value={draft.call_mode}
                onChange={(e) => onPatch({ call_mode: e.target.value as CallMode })}
              >
                <option value="acall">acall (async, no streaming)</option>
                <option value="astream">astream (async, streaming)</option>
                <option value="call">call (sync)</option>
              </select>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <header className="settings-section-head">
          <h3 className="settings-section-title">Scaffolds</h3>
          <p className="settings-section-hint">
            Which scaffolds are mounted when this profile boots. Per-scaffold params live on each scaffold's tab.
          </p>
        </header>
        <div className="settings-section-body">
          {scaffoldOptions.length === 0 && (
            <div className="settings-status">No scaffolds available.</div>
          )}
          <div className="settings-op-picker">
            {scaffoldOptions.map((opt) => {
              const on = draft.scaffolds.includes(opt.id);
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`settings-op-pill ${on ? "is-on" : ""}`}
                  aria-pressed={on}
                  onClick={() => toggleScaffold(opt.id)}
                  title={opt.description || opt.id}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <section className="settings-section">
        <header className="settings-section-head">
          <h3 className="settings-section-title">Agent settings</h3>
          <p className="settings-section-hint">
            Mutable runtime config. Changes apply hot when this is the active profile (no agent rebuild).
          </p>
        </header>
        <div className="settings-section-body">
          {agentMutableFields.length === 0 && (
            <div className="settings-status">No agent settings exposed.</div>
          )}
          {agentMutableFields
            .filter((name) => name in AGENT_FIELD_DEFS)
            .map((name) => {
              const def = AGENT_FIELD_DEFS[name];
              const field: ScaffoldField = {
                name,
                kind: def.kind,
                default: null,
                description: def.hint ?? "",
                optional: true,
                choices: null,
              };
              const value = settings[name];
              const overridden = value !== undefined && value !== null;
              return (
                <FieldRowRaw
                  key={name}
                  field={field}
                  value={value}
                  isOverridden={overridden}
                  onChange={(v) => onAgentField(name, v)}
                />
              );
            })}
        </div>
      </section>

      {schemas.length > 0 && (
        <AgentScaffoldSection
          schemas={schemas}
          configs={(draft.scaffold_configs as ConfigsMap)}
          onChange={(fieldName, value) => {
            // Fan out: write to every scaffold that hoisted this field.
            for (const sch of schemas) {
              if (sch.agent_section_fields.includes(fieldName)) {
                onScaffoldField(sch.scaffold_id, fieldName, value);
              }
            }
          }}
        />
      )}
    </>
  );
}

// ============================================================
// Provider + model picker — two cascading dropdowns. The first picks
// a provider (openai / anthropic / …) from those with API keys configured;
// the second narrows to that provider's models. The combined `provider:model`
// string is what the backend stores. Switching providers clears the model
// (the previous one belongs to a different vendor) and auto-selects the
// new provider's first available model when there is one.
// ============================================================
function ProviderModelPicker({
  value,
  providerGroups,
  onChange,
}: {
  value: string;
  providerGroups: ProviderGroup[];
  onChange: (next: string) => void;
}) {
  const [providerName, modelId] = useMemo(() => splitProviderId(value), [value]);
  const selectedGroup = providerGroups.find((g) => g.provider === providerName);

  const handleProviderChange = (nextProvider: string) => {
    if (!nextProvider) {
      onChange("");
      return;
    }
    // Pre-select the first available model so the field doesn't end up
    // half-set ("openai" + no model).
    const group = providerGroups.find((g) => g.provider === nextProvider);
    if (group && group.models.length > 0) {
      const firstAvailable = group.models[0]; // groups already filter by availability upstream
      onChange(firstAvailable.id);
    } else {
      onChange(`${nextProvider}:`);
    }
  };

  const handleModelChange = (nextModelId: string) => {
    onChange(nextModelId);
  };

  return (
    <>
      <div className="settings-field">
        <div className="settings-field-label">
          <span>provider</span>
          <span className="settings-field-hint">Vendor / API. Changing this rebuilds the agent.</span>
        </div>
        <div className="settings-field-input">
          <select
            className="settings-input"
            value={providerName}
            onChange={(e) => handleProviderChange(e.target.value)}
          >
            <option value="">(unset)</option>
            {providerGroups.map((g) => (
              <option key={g.provider} value={g.provider} disabled={!g.available}>
                {g.provider}{g.available ? "" : " — no key"}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="settings-field">
        <div className="settings-field-label">
          <span>model</span>
          <span className="settings-field-hint">
            {selectedGroup ? `Models available on ${selectedGroup.provider}.` : "Pick a provider first."}
          </span>
        </div>
        <div className="settings-field-input">
          <select
            className="settings-input"
            value={modelId ? `${providerName}:${modelId}` : ""}
            onChange={(e) => handleModelChange(e.target.value)}
            disabled={!selectedGroup || !selectedGroup.available}
          >
            <option value="">(none)</option>
            {selectedGroup?.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </>
  );
}

function splitProviderId(value: string): [string, string] {
  // The combined value is "<provider>:<model>" (with arbitrary colons in
  // model names allowed). Split on the FIRST colon only so model ids
  // like "openai:gpt-5.4-preview" round-trip cleanly.
  const idx = value.indexOf(":");
  if (idx === -1) return [value, ""];
  return [value.slice(0, idx), value.slice(idx + 1)];
}

// ============================================================
// Instructions tab — markdown textarea editing draft.instructions.
// ============================================================
function InstructionsTab({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <section className="settings-section settings-instructions">
      <header className="settings-section-head">
        <h3 className="settings-section-title">System instructions</h3>
        <p className="settings-section-hint">
          Markdown. Saved to this profile's <code>instructions.md</code>.
          Hot-applied to the running agent when this is the active profile.
        </p>
      </header>
      <div className="settings-section-body">
        <textarea
          className="settings-textarea settings-instructions-textarea"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          rows={24}
          spellCheck={false}
          placeholder="You are…"
        />
      </div>
    </section>
  );
}

// ============================================================
// Per-scaffold tab body — same shape as before, just driven from draft.
// ============================================================
function ScaffoldSection({
  schema,
  values,
  onChange,
}: {
  schema: ScaffoldSchema;
  values: Record<string, unknown>;
  onChange: (name: string, value: unknown) => void;
}) {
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

// ============================================================
// Cross-scaffold hoisted params (operation_ttl, etc.) — one input
// fans out to every mounted scaffold that accepts the field.
// ============================================================
function AgentScaffoldSection({
  schemas,
  configs,
  onChange,
}: {
  schemas: ScaffoldSchema[];
  configs: ConfigsMap;
  onChange: (fieldName: string, value: unknown) => void;
}) {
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

  const effectiveValue = (fname: string): unknown => {
    for (const sch of schemas) {
      if (!sch.agent_section_fields.includes(fname)) continue;
      const v = configs[sch.scaffold_id]?.[fname];
      if (v !== undefined) return v;
    }
    return undefined;
  };

  const isOverridden = (fname: string): boolean => {
    for (const sch of schemas) {
      if (!sch.agent_section_fields.includes(fname)) continue;
      if (configs[sch.scaffold_id]?.[fname] !== undefined) return true;
    }
    return false;
  };

  return (
    <section className="settings-section">
      <header className="settings-section-head">
        <h3 className="settings-section-title">Cross-scaffold defaults</h3>
        <p className="settings-section-hint">
          Hoisted scaffold params. Editing here applies to every mounted scaffold that accepts the parameter.
        </p>
      </header>
      <div className="settings-section-body">
        {fields.map((field) => {
          const value = effectiveValue(field.name);
          const overridden = isOverridden(field.name);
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

// ============================================================
// Field rendering — shared between scaffold tabs and agent tab.
// ============================================================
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
            title="Reset to default"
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

// ============================================================
// Diff helpers
// ============================================================
function serializeForDiff(b: ProfileBundle) {
  // Only the editable surfaces — exclude timestamps + id-ish bits.
  return {
    name: b.name,
    provider: b.provider,
    instructions: b.instructions,
    scaffolds: [...b.scaffolds].sort(),
    scaffold_configs: b.scaffold_configs,
    call_mode: b.call_mode,
    agent_settings: b.agent_settings,
  };
}

interface DiffResult {
  nameChanged: boolean;
  providerChanged: boolean;
  instructionsChanged: boolean;
  scaffoldsChanged: boolean;
  scaffoldConfigsChanged: boolean;
  callModeChanged: boolean;
  agentSettingsChanged: boolean;
}

function computeDiff(a: ProfileBundle, b: ProfileBundle): DiffResult {
  const eq = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  return {
    nameChanged: a.name !== b.name,
    providerChanged: a.provider !== b.provider,
    instructionsChanged: a.instructions !== b.instructions,
    scaffoldsChanged: !eq([...a.scaffolds].sort(), [...b.scaffolds].sort()),
    scaffoldConfigsChanged: !eq(a.scaffold_configs, b.scaffold_configs),
    callModeChanged: a.call_mode !== b.call_mode,
    agentSettingsChanged: !eq(a.agent_settings, b.agent_settings),
  };
}
