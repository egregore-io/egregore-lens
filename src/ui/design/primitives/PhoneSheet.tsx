import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import type { SheetGesture } from "../utils/phonePeek";
import { usePhoneSheetDrag } from "./phoneSheetDrag";
import "./phoneSheet.css";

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
  const drag = usePhoneSheetDrag(() => setTall(true), onClose);
  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      {/* The backdrop belongs to this visit. Don't let the rail's outside-press
          listener unmount the original row before the second tap arrives. */}
      <Dialog.Overlay className="lens-phone-sheet-overlay" data-narrow-rail-control=""
        {...sheetGesture} onClick={event => { event.stopPropagation(); onClose(); }} />
      <Dialog.Content {...useThemeScopeProps()} className="lens-phone-sheet" data-phone-history-overlay="" data-tall={tall || undefined}
        aria-describedby={undefined} {...sheetGesture} {...drag}
        onClick={event => event.stopPropagation()} onPointerDown={event => { event.stopPropagation(); drag.onPointerDown(event); }}
        onKeyDown={event => event.stopPropagation()}>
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
