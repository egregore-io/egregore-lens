import { useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import type { LucideIcon } from "lucide-react";
import type { ReachableAgent } from "@/stores/workbench/agentReach";
import { Identicon } from "@/ui/design/primitives";

export type FanKey = Readonly<{ id: string; label: string; icon: LucideIcon; count: number; hot?: boolean; choose(): void }>;

/** The angles of `count` things spread over `span` degrees, around the middle between left and up. */
const spread = (count: number, span: number) => count < 2 ? [45] : Array.from({ length: count }, (_, at) => 45 - span / 2 + (at * span) / (count - 1));

/**
 * Two rows around the button. Inside, the agents written to last, as a hand of
 * cards; outside, wider, what there is besides. Without agents only one row.
 */
export function Fan({ agents, keys, write, focused }: {
  agents: readonly ReachableAgent[]; keys: readonly FanKey[]; write(key: string): void;
  /** Opened from the keyboard: the first one has the focus. */
  focused: boolean;
}) {
  const fan = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (focused) fan.current?.querySelector("button")?.focus(); }, [focused]);
  const hand = spread(agents.length, 56);
  const outer = spread(keys.length, keys.length > 2 ? 66 : agents.length ? 40 : 90);
  const radius = agents.length ? 186 : 98;
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[event.key];
    const all = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? all.length - 1 : step ? (at + step + all.length) % all.length : null;
    if (next === null) return;
    event.preventDefault();
    all[next]?.focus();
  };
  // A mark here. A rule that looked into the fan for it (`:has`) would be asked again with every change in the window.
  const overHand = (event: PointerEvent<HTMLDivElement>) => event.currentTarget.toggleAttribute("data-over-hand",
    event.type === "pointerover" && (event.target as Element).closest(".lens-access-hand") !== null);
  return <div ref={fan} className="lens-access-fan" role="menu" aria-label="Ease of access" onKeyDown={move}
    onPointerOver={overHand} onPointerLeave={overHand}>
    {agents.map(({ key, name, seed, working, state }, at) => <button key={key} type="button" role="menuitem" className="lens-access-hand"
      style={{ "--turned": `${-hand[at]!}deg`, "--above": agents.length - at, "--wait": `${at * 34}ms` } as CSSProperties}
      aria-label={`Write to ${name}, ${state.toLowerCase()}`} onClick={() => write(key)}>
      <span><Identicon seed={seed} />{working && <i aria-hidden="true" />}<strong>{name}</strong></span>
    </button>)}
    {keys.map(({ id, label, icon: Icon, count, hot, choose }, at) => {
      const angle = (outer[at]! * Math.PI) / 180;
      return <button key={id} type="button" role="menuitem" className="lens-access-key" data-hot={hot || undefined}
        style={{ "--x": `${-Math.sin(angle) * radius}px`, "--y": `${-Math.cos(angle) * radius}px`, "--wait": `${70 + at * 26}ms` } as CSSProperties}
        aria-label={count ? `${label}, ${count}` : label} onClick={choose}>
        <Icon aria-hidden="true" />{count > 0 && <b>{count}</b>}<em>{label}</em>
      </button>;
    })}
  </div>;
}
