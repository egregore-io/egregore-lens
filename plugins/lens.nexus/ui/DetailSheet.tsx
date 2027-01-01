import type { ReactNode } from "react";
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
  usePhonePreview(phone, onClose);
  if (phone) return <PhoneSheet label={label} onClose={onClose}><div className={`${of}-shell`} data-in-sheet="" data-testid={testid}>{children}</div></PhoneSheet>;
  return <>
    <div className={`${of}-sheet-backdrop`} onClick={onClose} aria-hidden="true" />
    <section ref={slides} className={`${of}-sheet`} role="dialog" aria-label={label} data-testid={testid}>
      <button type="button" className={`${of}-btn ${of}-sheet-close`} data-tone="quiet" data-size={of === "nx-pm" ? "sm" : undefined} data-icon-only="true" aria-label="Close" onClick={onClose}>
        <X size={14} aria-hidden="true" />
      </button>
      {children}
    </section>
  </>;
}
