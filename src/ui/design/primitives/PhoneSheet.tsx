import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import { Dialog } from "radix-ui";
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

/** Shared mobile frame. Keep the owning row's click and key handlers outside the portal. */
export function PhoneSheet({ label, subtitle, mark, onClose, children, sheetGesture }: {
  sheetGesture?: SheetGesture;
  label: string;
  subtitle?: ReactNode;
  mark?: ReactNode;
  onClose(): void;
  children: ReactNode;
}) {
  const [tall, setTall] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const drag = usePhoneSheetDrag(() => setTall(true), onClose);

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
      <div className="lens-phone-sheet-overlay" aria-hidden="true" data-narrow-rail-control=""
        {...sheetGesture} onClick={event => { event.stopPropagation(); onClose(); }} />
      <Dialog.Content ref={contentRef} tabIndex={-1} {...useThemeScopeProps()} className="lens-phone-sheet" aria-modal="true" data-phone-history-overlay="" data-tall={tall || undefined}
        aria-describedby={undefined} {...sheetGesture} {...drag}
        onPointerDownOutside={event => event.preventDefault()}
        onClick={event => event.stopPropagation()} onPointerDown={event => { event.stopPropagation(); drag.onPointerDown(event); }}
        onKeyDown={handleKeyDown}>
        <div className="lens-phone-sheet-grip" aria-hidden="true" />
        <div className="lens-phone-sheet-head">
          {mark}
          <div><Dialog.Title>{label}</Dialog.Title>{subtitle && <small>{subtitle}</small>}</div>
          <Dialog.Close type="button" aria-label="Close"><X size={18} /></Dialog.Close>
        </div>
        {children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
