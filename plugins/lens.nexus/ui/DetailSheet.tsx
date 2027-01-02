import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { useSideSheet } from "@/ui/design/motion/useSideSheet";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePreview } from "@/lib/phoneHistory";

/** One thing of a settings page of Nexus: at the side of the page, on the phone a sheet from below. `of` is the page whose look it wears. */
export function DetailSheet({ of, label, testid, onClose, children }: {
  of: "nx-pm" | "nx-ns"; label: string; testid: string; onClose(): void; children: ReactNode;
}) {
  const phone = usePhoneLayout();
  const slides = useSideSheet();
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  usePhonePreview(phone, onClose);
  useEffect(() => {
    if (phone) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (previous && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [phone]);
  if (phone) return <PhoneSheet label={label} onClose={onClose}><div className={`${of}-shell`} data-in-sheet="" data-testid={testid}>{children}</div></PhoneSheet>;
  return <>
    <div className={`${of}-sheet-backdrop`} onClick={onClose} aria-hidden="true" />
    <section ref={slides} className={`${of}-sheet`} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} data-testid={testid}>
      <button ref={closeRef} type="button" className={`${of}-btn ${of}-sheet-close`} data-tone="quiet" data-size={of === "nx-pm" ? "sm" : undefined} data-icon-only="true" aria-label="Close" onClick={onClose}>
        <X size={14} aria-hidden="true" />
      </button>
      {children}
    </section>
  </>;
}
