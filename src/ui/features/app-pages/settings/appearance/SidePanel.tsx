import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { bindModalEscapeDismissal } from "@/lib/modalEscape";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePreview } from "@/lib/phoneHistory";
import { useSideSheet } from "@/ui/design/motion/useSideSheet";

export type PanelName = "text" | "own" | "movement" | "more";
const TITLES: Readonly<Record<PanelName, string>> = { text: "Text and chat", own: "Your own colours", movement: "Movement", more: "More" };

/** What belongs to one of the buttons of the page, at its right side. The page behind it stays in use. */
export function SidePanel({ name, onClose, children }: { name: PanelName; onClose: () => void; children: ReactNode }) {
  const phone = usePhoneLayout();
  usePhonePreview(phone, onClose);
  const slides = useSideSheet(), place = useRef<HTMLElement | null>(null), close = useRef(onClose);
  close.current = onClose;
  // The same function at every drawing: a new one would send the panel out and in again each time.
  const stands = useCallback((element: HTMLElement | null) => { place.current = element; slides(element); }, [slides]);
  useEffect(() => phone ? undefined : bindModalEscapeDismissal(() => close.current()), [phone]);
  useLayoutEffect(() => {
    place.current?.scrollTo?.({ top: 0 });
    place.current?.focus({ preventScroll: true });
  }, [name]);
  if (phone) return <PhoneSheet label={TITLES[name]} onClose={onClose}><div className="lens-set lens-look-panel-sheet" data-panel={name}>{children}</div></PhoneSheet>;
  return (
    <aside ref={stands} className="lens-look-panel" role="dialog" aria-label={TITLES[name]} tabIndex={-1} data-panel={name}>
      <header><h2>{TITLES[name]}</h2><button type="button" className="lens-look-close" aria-label="Close" onClick={onClose}><X aria-hidden="true" /></button></header>
      {children}
    </aside>
  );
}
