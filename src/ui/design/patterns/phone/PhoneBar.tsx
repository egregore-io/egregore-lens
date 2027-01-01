import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePhoneHold } from "./phoneHold";

export type PhoneBarItem = {
  id: string;
  label: string;
  icon: ReactNode;
  /** The page it leads to is the one that shows. */
  current?: boolean;
  /** It opens a drawer: whether that is open. */
  expanded?: boolean;
  onPress(): void;
};

const NAME_STAYS_MS = 700;

function BarSign({ item }: { item: PhoneBarItem }) {
  const [named, setNamed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const held = usePhoneHold({
    start() { clearTimeout(timer.current); setNamed(true); },
    end() { timer.current = setTimeout(() => setNamed(false), NAME_STAYS_MS); },
  });
  return (
    <button type="button" {...held} aria-label={item.label} aria-current={item.current ? "page" : undefined}
      aria-expanded={item.expanded} onClick={item.onPress}>
      <span>{item.icon}</span>
      {named && <span className="lens-phone-bar-name" aria-hidden="true">{item.label}</span>}
    </button>
  );
}

/** The few places at the bottom, as signs. Their names are read out, and shown while one is held. */
export function PhoneBar({ label, items }: { label: string; items: readonly PhoneBarItem[] }) {
  return (
    <nav className="lens-phone-bar" aria-label={label} data-narrow-rail-control="">
      {items.map((item) => <BarSign key={item.id} item={item} />)}
    </nav>
  );
}
