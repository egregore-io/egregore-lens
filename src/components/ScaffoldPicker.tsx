// Scaffold mount picker — checkbox list. Changes don't take effect until the
// caller re-runs init_agent (typically on a small delay or "apply" gesture).

import { useState } from "react";
import type { ScaffoldInfo } from "../lib/types";

interface Props {
  available: ScaffoldInfo[];
  selected: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}

export function ScaffoldPicker({ available, selected, onChange, disabled }: Props) {
  const [open, setOpen] = useState(false);
  const sel = new Set(selected);

  const toggle = (id: string) => {
    const next = new Set(sel);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange([...next]);
  };

  const summary = selected.length === 0
    ? "no scaffolds"
    : `${selected.length} scaffold${selected.length === 1 ? "" : "s"}`;

  return (
    <div className={`scaffold-picker ${open ? "open" : ""}`}>
      <button
        type="button"
        className="ghost scaffold-picker-trigger"
        onClick={() => setOpen((o) => !o)}
        disabled={disabled}
      >
        {summary} <span className="scaffold-picker-chevron">{open ? "▴" : "▾"}</span>
      </button>

      {open && (
        <div className="scaffold-picker-menu">
          {available.length === 0 && (
            <div className="muted" style={{ padding: "var(--s-3)" }}>No scaffolds available.</div>
          )}
          {available.map((s) => (
            <label key={s.id} className="scaffold-row">
              <input
                type="checkbox"
                checked={sel.has(s.id)}
                onChange={() => toggle(s.id)}
                disabled={disabled}
              />
              <div className="scaffold-row-text">
                <span className="scaffold-row-label">{s.label}</span>
                <span className="scaffold-row-desc">{s.description}</span>
              </div>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
