import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useSheetMotion } from "../motion/useOutOf";
import type { SheetGesture } from "../utils/phonePeek";
import { usePhoneSheetDrag } from "./phoneSheetDrag";
import "./phoneSheet.css";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function getTrapFocusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hidden && el.getAttribute("aria-hidden") !== "true" && !el.closest("[inert]"),
  );
}

/** Where it opens: a card beside the sign it came from, or a sheet from below. */
function placeOf(from: Element | null | undefined): "top" | "foot" | "below" {
  const box = from?.getBoundingClientRect();
  if (!box?.height) return "below";
  if (box.bottom < window.innerHeight * 0.45) return "top";
  return box.top > window.innerHeight * 0.7 ? "foot" : "below";
}

/** Shared mobile frame. Keep the owning row's click and key handlers outside the portal.
 * With `from` it is a card: it opens out of what was pressed and goes back into it. */
export function PhoneSheet({ label, subtitle, mark, onClose, children, sheetGesture, from, tools, foot, closeMark, quiet }: {
  sheetGesture?: SheetGesture;
  label: string;
  subtitle?: ReactNode;
  mark?: ReactNode;
  onClose(): void;
  children: ReactNode;
  /** What was pressed to open it. */
  from?: Element | null;
  /** Signs beside the closing one. */
  tools?: ReactNode;
  /** Stays in sight below what scrolls: the main key, or the line to write on. */
  foot?: ReactNode;
  /** Drawn in place of the cross, where the sign it came out of stands. */
  closeMark?: ReactNode;
  /** Its title only says where this belongs. */
  quiet?: boolean;
}) {
  const [tall, setTall] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const veil = useRef<HTMLDivElement>(null);
  const [place] = useState(() => placeOf(from));
  const drag = usePhoneSheetDrag(() => { if (place === "below") setTall(true); }, onClose, place === "top" ? "up" : "down");

  useSheetMotion(contentRef, veil, place === "below" ? null : from);

  // Lightweight zero-reflow focus trap + focus restoration so modal={false}
  // preserves full keyboard dialog containment without react-remove-scroll's
  // 60-114 ms <style>/body forced reflow on open/close.
  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const container = contentRef.current;
    if (container && (!previousFocus || !container.contains(previousFocus))) {
      container.focus({ preventScroll: true });
    }
    return () => {
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key !== "Tab") return;
    const container = contentRef.current;
    if (!container) return;
    const focusables = getTrapFocusables(container);
    if (focusables.length === 0) {
      event.preventDefault();
      container.focus({ preventScroll: true });
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || active === container || !container.contains(active)) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      }
    } else if (active === last || !container.contains(active)) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  };

  // Use modal={false} with an explicit backdrop, aria-modal, and our zero-reflow
  // keyboard focus trap so Radix skips react-remove-scroll and full-#root aria-hidden walks.
  return <Dialog.Root open modal={false} onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      {/* The backdrop belongs to this visit. Don't let the rail's outside-press
          listener unmount the original row before the second tap arrives. */}
      <div ref={veil} className="lens-phone-sheet-overlay" aria-hidden="true" data-narrow-rail-control=""
        {...sheetGesture} onClick={event => { event.stopPropagation(); onClose(); }} />
      <Dialog.Content ref={contentRef} tabIndex={-1} {...useThemeScopeProps()} className="lens-phone-sheet" aria-modal="true" data-phone-history-overlay="" data-tall={tall || undefined} data-at={place}
        aria-describedby={undefined} {...sheetGesture} {...drag}
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229) {
            event.preventDefault();
          }
        }}
        onPointerDownOutside={event => event.preventDefault()}
        onClick={event => event.stopPropagation()} onPointerDown={event => { event.stopPropagation(); drag.onPointerDown(event); }}
        onKeyDown={handleKeyDown}>
        <div className="lens-phone-sheet-grip" aria-hidden="true" />
        <div className="lens-phone-sheet-head">
          {mark}
          <div data-quiet={quiet || undefined}><Dialog.Title>{label}</Dialog.Title>{subtitle && <small>{subtitle}</small>}</div>
          {tools}
          <Dialog.Close type="button" aria-label="Close">{closeMark ?? <X size={18} />}</Dialog.Close>
        </div>
        {foot ? <><div className="lens-phone-sheet-body" data-peek-scroll="">{children}</div><div className="lens-phone-sheet-foot">{foot}</div></> : children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
