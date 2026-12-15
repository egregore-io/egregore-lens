import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import { closePhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { isPhoneFlick } from "@/ui/design/primitives/phoneSheetDrag";
import "./phoneFilesDrawer.css";

/** Only the grip and header own horizontal drags; the Files pane keeps its
 * normal tab scrolling, editor selection, navigation and file gestures. */
export function PhoneFilesGrip({ title = "Files", children, onClose = closePhoneFilesDrawer }: {
  children?: ReactNode;
  title?: "Files" | "Browser" | "Mock-ups" | "More" | "Workspace" | "Chats";
  onClose?: () => void;
}) {
  const sign = title === "More" || title === "Workspace" || title === "Chats" ? -1 : 1;
  const [expanded, setExpanded] = useState(false);
  const start = useRef<{ pointerId: number; x: number; y: number; at: number; width: number }>();
  const dragged = useRef(false);

  function finish(event: PointerEvent<HTMLElement>, cancel = false) {
    const origin = start.current;
    if (!origin || event.pointerId !== origin.pointerId) return;
    start.current = undefined;
    const dx = sign * (event.clientX - origin.x);
    const dy = Math.abs(event.clientY - origin.y);
    dragged.current = cancel || Math.max(Math.abs(dx), dy) > 8;
    event.currentTarget.parentElement?.style.removeProperty("--drawer-drag");
    if (cancel || dy >= Math.abs(dx)) return;
    if (dx >= Math.max(12, origin.width * 0.25) || isPhoneFlick(dx, event.timeStamp - origin.at)) {
      onClose();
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
      const dx = sign * (event.clientX - origin.x);
      const travel = dx > Math.abs(event.clientY - origin.y) ? dx : 0;
      event.currentTarget.parentElement?.style.setProperty("--drawer-drag", sign * travel + "px");
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => finish(event),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => finish(event, true),
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => finish(event, true),
  };
  return <>
    <button type="button" className="lens-files-grip" {...drag}
      aria-label={(expanded ? "Restore " : "Expand ") + title + " drawer"}
      aria-expanded={expanded}
      onClick={event => {
        if (!dragged.current || !event.detail) setExpanded(value => !value);
      }}
    />
    <div className="lens-files-drawer-head" {...drag}>
      {children ?? title}
      <button type="button" aria-label={"Close " + title + " drawer"} onClick={onClose}><X size={18} /></button>
    </div>
  </>;
}

/** Hit zone only at the outer edge. Vertical scrolling is left to the page. */
export function MoreDrawerEdge({ open }: { open: () => void }) {
  const start = useRef<{ id: number; x: number; y: number; at: number }>();
  return <div className="lens-more-edge" aria-hidden="true" data-narrow-rail-control=""
    onPointerDown={e => {
      if (!e.isPrimary || e.button !== 0) return;
      start.current = { id: e.pointerId, x: e.clientX, y: e.clientY, at: e.timeStamp };
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }}
    onPointerCancel={() => { start.current = undefined; }}
    onPointerUp={e => {
      const origin = start.current;
      if (!origin || origin.id !== e.pointerId) return;
      start.current = undefined;
      const dx = e.clientX - origin.x;
      if (dx > Math.abs(e.clientY - origin.y) && (dx >= 56 || isPhoneFlick(dx, e.timeStamp - origin.at))) open();
    }}
  />;
}
