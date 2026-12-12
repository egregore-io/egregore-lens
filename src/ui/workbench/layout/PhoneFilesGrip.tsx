import { useRef, useState, type PointerEvent } from "react";
import { X } from "lucide-react";
import { closePhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { isPhoneFlick } from "@/ui/design/primitives/phoneSheetDrag";
import "./phoneFilesDrawer.css";

/** Only the grip and header own horizontal drags; the Files pane keeps its
 * normal tab scrolling, editor selection, navigation and file gestures. */
export function PhoneFilesGrip() {
  const [expanded, setExpanded] = useState(false);
  const start = useRef<{ pointerId: number; x: number; y: number; at: number; width: number }>();
  const dragged = useRef(false);

  function finish(event: PointerEvent<HTMLElement>, cancel = false) {
    const origin = start.current;
    if (!origin || event.pointerId !== origin.pointerId) return;
    start.current = undefined;
    const dx = event.clientX - origin.x;
    const dy = Math.abs(event.clientY - origin.y);
    dragged.current = cancel || Math.max(Math.abs(dx), dy) > 8;
    event.currentTarget.parentElement?.style.removeProperty("--drawer-drag");
    if (cancel || dy >= Math.abs(dx)) return;
    if (dx >= Math.max(12, origin.width * 0.25) || isPhoneFlick(dx, event.timeStamp - origin.at)) {
      closePhoneFilesDrawer();
    } else if (dx <= -32) setExpanded(true);
  }

  const drag = {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.button !== 0 || start.current || event.target !== event.currentTarget) return;
      const drawer = event.currentTarget.parentElement!;
      start.current = {
        pointerId: event.pointerId, x: event.clientX, y: event.clientY,
        at: event.timeStamp, width: drawer.getBoundingClientRect().width,
      };
      dragged.current = false;
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const origin = start.current;
      if (!origin || origin.pointerId !== event.pointerId) return;
      const dx = event.clientX - origin.x;
      const travel = dx > Math.abs(event.clientY - origin.y) ? dx : 0;
      event.currentTarget.parentElement?.style.setProperty("--drawer-drag", travel + "px");
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => finish(event),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => finish(event, true),
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => finish(event, true),
  };
  return <>
    <button type="button" className="lens-files-grip" {...drag}
      aria-label={expanded ? "Restore Files drawer" : "Expand Files drawer"}
      aria-expanded={expanded}
      onClick={event => {
        if (!dragged.current || !event.detail) setExpanded(value => !value);
      }}
    />
    <div className="lens-files-drawer-head" {...drag}>
      Files
      <button type="button" aria-label="Close Files drawer" onClick={closePhoneFilesDrawer}><X size={18} /></button>
    </div>
  </>;
}
