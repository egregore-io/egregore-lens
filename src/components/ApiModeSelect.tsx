// Dropdown to pick which egregore Agent interface drives a turn.
// Lets us A/B the call/acall/stream/astream/events APIs at runtime.

import type { SendMode } from "../lib/ipc";

const MODES: { id: SendMode; label: string; hint: string }[] = [
  { id: "acall", label: "acall", hint: "async · full multi-turn tool loop (default)" },
  { id: "call", label: "call", hint: "sync · full multi-turn tool loop (run in worker thread)" },
  { id: "astream", label: "astream", hint: "async stream · single provider call, yields chunks" },
  { id: "stream", label: "stream", hint: "sync stream · single provider call" },
  { id: "events", label: "events", hint: "typed event stream — hierarchical, hook-based" },
];

interface Props {
  value: SendMode;
  onChange: (m: SendMode) => void;
  disabled?: boolean;
}

export function ApiModeSelect({ value, onChange, disabled }: Props) {
  const current = MODES.find((m) => m.id === value) ?? MODES[0];
  return (
    <label className="api-mode-select" title={current.hint}>
      <span className="cap api-mode-cap">api</span>
      <select
        className="api-mode"
        value={value}
        onChange={(e) => onChange(e.target.value as SendMode)}
        disabled={disabled}
      >
        {MODES.map((m) => (
          <option key={m.id} value={m.id} title={m.hint}>
            {m.label}
          </option>
        ))}
      </select>
    </label>
  );
}
