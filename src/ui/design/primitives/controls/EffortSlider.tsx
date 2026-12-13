import { useRef, useState } from "react";
import "./effortSlider.css";

type Choice = { id: string; label: string; disabledReason?: string };
const order = ["auto", "default", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
function rank(id: string) {
  const i = order.indexOf(id);
  return i < 0 ? order.length : i;
}

/** Drag previews locally. Only release on the same offer can change the model. */
export function EffortSlider({ choices, current, disabled, offer, onPick }: {
  choices: readonly Choice[];
  current?: string | null;
  disabled?: boolean;
  offer?: unknown;
  onPick: (id: string) => void;
}) {
  const levels = [...choices].sort((a, b) => rank(a.id) - rank(b.id));
  const active = levels.findIndex(level => level.id === current);
  const drag = useRef<{ pointer: number; offer: unknown; value: number; ids: string }>();
  const [preview, show] = useState<number>();
  const ids = JSON.stringify(levels.map(level => level.id));
  const index = preview ?? active;
  const level = levels[index];
  const locked = disabled || !levels.some(choice => !choice.disabledReason && choice.id !== current);
  function pick(i: number) {
    const next = levels[i];
    if (!locked && next && next.id !== current && !next.disabledReason) onPick(next.id);
  }
  function reset() {
    drag.current = undefined;
    show(undefined);
  }
  const label = level?.label ?? "Not reported";
  return <div className="lens-effort-slider" data-off={locked || undefined}>
    <div className="lens-effort-track" aria-hidden="true">
      {levels.map((choice, i) => (
        <span key={choice.id} data-active={i === index || undefined}
          data-disabled={!!choice.disabledReason || undefined} />
      ))}
    </div>
    <input type="range" aria-label="Effort" aria-valuetext={label} title={level?.disabledReason ?? label}
      min={0} max={Math.max(0, levels.length - 1)} step={1} value={Math.max(0, index)}
      disabled={locked}
      onPointerDown={e => {
        if (e.button !== 0 || drag.current) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { pointer: e.pointerId, offer, value: Math.max(active, 0), ids };
        show(active);
      }}
      onChange={e => {
        const i = e.currentTarget.valueAsNumber;
        if (!drag.current) return pick(i);
        drag.current.value = i;
        show(i);
      }}
      onPointerUp={e => {
        const held = drag.current;
        if (!held || held.pointer !== e.pointerId) return;
        reset();
        if (held.offer === offer && held.ids === ids) pick(held.value);
      }}
      onLostPointerCapture={reset} onPointerCancel={reset} onBlur={reset}
      onKeyDown={e => {
        const keys = ["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp", "Home", "End", "PageUp", "PageDown"];
        if (!keys.includes(e.key)) return;
        e.stopPropagation();
        e.preventDefault();
        if (drag.current) return;
        const step = ["ArrowLeft", "ArrowDown", "End", "PageDown"].includes(e.key) ? -1 : 1;
        let i = e.key === "Home" ? 0 : e.key === "End" ? levels.length - 1 : active + step;
        while (levels[i]?.disabledReason) i += step;
        pick(i);
      }}
    />
    {level && <span aria-hidden="true" className="lens-effort-hint">{label}</span>}
  </div>;
}
