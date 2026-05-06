// Two side-by-side selects: provider, then model.
//
// Replaces the prior single-<select>-with-<optgroup> design. The two-step
// flow is easier to scan when the model count grows (LiteLLM ships 200+
// models across providers) and matches how every other tool shows it
// (OpenRouter, OpenAI playground, Anthropic console).
//
// Selection contract is unchanged — `value` is still the full
// "provider:model" id and `onChange` fires with the same shape, so
// callers that switch agents on model change don't need to know there
// are two dropdowns underneath.

import { useMemo } from "react";
import type { ProviderGroup } from "../lib/types";

interface Props {
  groups: ProviderGroup[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}

export function ProviderSelect({ groups, value, onChange, disabled }: Props) {
  // Find which group currently holds `value` so the provider dropdown
  // shows the right entry and the model dropdown lists its models.
  const currentGroup = useMemo(
    () => groups.find((g) => g.models.some((m) => m.id === value)) ?? null,
    [groups, value],
  );

  const selectedProvider = currentGroup?.provider ?? "";
  const selectedAvailable = currentGroup?.available ?? false;

  if (groups.length === 0) {
    return <span className="cap" style={{ color: "var(--stone)" }}>No models</span>;
  }

  const handleProviderChange = (nextProvider: string) => {
    const next = groups.find((g) => g.provider === nextProvider);
    if (!next || next.models.length === 0) return;
    // Pick the first model in the new provider — caller's onChange will
    // boot a fresh agent with it. Picking the *first* (vs preserving any
    // prior preference) keeps this stateless; if you want sticky model
    // memory per provider, layer that in the App.
    onChange(next.models[0].id);
  };

  return (
    <div className="provider-select">
      <span
        className="provider-dot"
        data-available={selectedAvailable ? "true" : "false"}
        title={selectedAvailable ? "API key set" : "API key missing — add to .env"}
      />
      <select
        value={selectedProvider}
        onChange={(e) => handleProviderChange(e.target.value)}
        disabled={disabled}
        aria-label="Provider"
      >
        {groups.map((g) => (
          <option
            key={g.provider}
            value={g.provider}
            disabled={!g.available}
          >
            {g.provider}{g.available ? "" : " — no key"}
          </option>
        ))}
      </select>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled || !currentGroup}
        aria-label="Model"
      >
        {(currentGroup?.models ?? []).map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
    </div>
  );
}
