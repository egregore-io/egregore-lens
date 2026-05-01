// Native <select> grouped by provider via <optgroup>. Models with no API
// key are still listed (for visibility) but disabled. Leading dot reflects
// the *currently selected* model's availability.

import { useMemo } from "react";
import type { ProviderGroup } from "../lib/types";

interface Props {
  groups: ProviderGroup[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}

export function ProviderSelect({ groups, value, onChange, disabled }: Props) {
  const selectedAvailable = useMemo(() => {
    for (const g of groups) {
      if (g.models.some((m) => m.id === value)) return g.available;
    }
    return false;
  }, [groups, value]);

  if (groups.length === 0) {
    return <span className="cap" style={{ color: "var(--stone)" }}>No models</span>;
  }

  return (
    <div className="provider-select">
      <span
        className="provider-dot"
        data-available={selectedAvailable ? "true" : "false"}
        title={selectedAvailable ? "API key set" : "API key missing — add to .env"}
      />
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
      >
        {groups.map((g) => (
          <optgroup
            key={g.provider}
            label={`${g.provider}${g.available ? "" : " — no key"}`}
          >
            {g.models.map((m) => (
              <option key={m.id} value={m.id} disabled={!g.available}>
                {m.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}
