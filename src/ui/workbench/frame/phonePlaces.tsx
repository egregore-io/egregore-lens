import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useSurfaceFrameKey } from "./surfaceHeader";

/* What floats over the top of the phone comes from several owners: the page gives its title and its signs,
   Needs you its number. The head only says where each of them stands. */

const places = new Map<string, HTMLElement>();
export type PhoneLargeTitle = Readonly<{ title: string; away: boolean; signs: boolean }>;
const titles = new Map<string, PhoneLargeTitle>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** "needs", the signs of the left drawer, or what one surface puts there: its signs, and its tools in the card behind "...". */
export type PhonePlaceName = "needs" | "drawer" | `signs:${string}` | `tools:${string}`;

export function usePhonePlace(name: PhonePlaceName | null): HTMLElement | null {
  const read = () => (name ? places.get(name) ?? null : null);
  return useSyncExternalStore(subscribe, read, () => null);
}

export function PhonePlace({ name, className }: { name: PhonePlaceName; className: string }) {
  const own = useRef<HTMLElement | null>(null);
  const seat = useCallback((node: HTMLElement | null) => {
    if (node) places.set(name, node);
    else if (places.get(name) === own.current) places.delete(name);
    own.current = node;
    notify();
  }, [name]);
  return <span ref={seat} className={className} />;
}

/** The large title of the page that shows, as its pill needs it. */
export function usePhoneLargeTitle(key: string | null | undefined): PhoneLargeTitle | null {
  const read = () => (key ? titles.get(key) ?? null : null);
  return useSyncExternalStore(subscribe, read, () => null);
}

/** The large title at the start of a page of the phone, in what the page scrolls. Once it has gone under the
 * head, its words stand in the pill there. `signs` (one or two PhoneSign) stand at the top right, `art`
 * is a drawing behind it all. */
export function PhoneTitle({ title, over, line, signs, art, onPress }: {
  /** Without it only its signs go to the head, and the pill there keeps the name. */
  title?: string;
  /** Above and below the title. */
  over?: ReactNode; line?: ReactNode;
  signs?: ReactNode; art?: ReactNode;
  /** The title itself is a key, as for choosing another project. */
  onPress?(from: HTMLElement): void;
}) {
  const phone = usePhoneLayout();
  const key = useSurfaceFrameKey();
  const heading = useRef<HTMLHeadingElement>(null);
  const [away, setAway] = useState(false);
  const hasSigns = signs != null && signs !== false;
  const place = usePhonePlace(phone && key && hasSigns ? `signs:${key}` : null);

  useEffect(() => {
    if (!phone || !heading.current || typeof IntersectionObserver === "undefined") return;
    const head = document.querySelector(".lens-phone-head")?.getBoundingClientRect().bottom ?? 0;
    const observer = new IntersectionObserver(([entry]) => {
      // A page behind another one has no size: it keeps what it said.
      if (entry && entry.boundingClientRect.height > 0) setAway(!entry.isIntersecting);
    }, { rootMargin: `-${Math.round(head)}px 0px 0px 0px` });
    observer.observe(heading.current);
    return () => observer.disconnect();
  }, [phone]);

  useLayoutEffect(() => {
    if (!phone || !key) return;
    const mine: PhoneLargeTitle = { title: title ?? "", away: away || title === undefined, signs: hasSigns };
    titles.set(key, mine);
    notify();
    return () => {
      if (titles.get(key) !== mine) return;
      titles.delete(key);
      notify();
    };
  }, [phone, key, title, away, hasSigns]);

  if (!phone) return null;
  if (title === undefined) return place && createPortal(signs, place);
  return (
    <div className="lens-phone-title">
      {art && <div className="lens-phone-title-art" aria-hidden="true">{art}</div>}
      {over != null && over !== false && <div className="lens-phone-title-line">{over}</div>}
      <h1 ref={heading}>{onPress
        ? <button type="button" aria-haspopup="dialog" onClick={(event) => onPress(event.currentTarget)}>{title}<ChevronDown aria-hidden="true" /></button>
        : title}</h1>
      {line != null && line !== false && <div className="lens-phone-title-line">{line}</div>}
      {place && createPortal(signs, place)}
    </div>
  );
}
