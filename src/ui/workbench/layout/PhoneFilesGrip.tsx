import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { drawerLeaves } from "@/ui/design/motion/movement";
import { X } from "lucide-react";
import { closePhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { isPhoneFlick } from "@/ui/design/primitives/phoneSheetDrag";
import "./phoneFilesDrawer.css";

/** Pulls a drawer by so many px towards its edge, and the shade beside the left one with it. Null lets go. */
function pull(drawer: HTMLElement | null, by: number | null): void {
  if (!drawer) return;
  const shade = drawer.hasAttribute("data-phone-more-drawer") ? document.querySelector<HTMLElement>(".lens-more-scrim") : null;
  if (by === null) {
    drawer.style.removeProperty("--drawer-drag");
    shade?.style.removeProperty("left");
    return;
  }
  drawer.style.setProperty("--drawer-drag", `${by}px`);
  if (shade) shade.style.left = `${drawer.offsetWidth + by}px`;
}

/** Only the grip and header own horizontal drags; the Files pane keeps its
 * normal tab scrolling, editor selection, navigation and file gestures. */
export function PhoneFilesGrip({ title = "Files", children, onClose = closePhoneFilesDrawer }: {
  children?: ReactNode;
  title?: "Files" | "Browser" | "Mock-ups" | "Workspace" | "Chats";
  onClose?: () => void;
}) {
  const sign = title === "Workspace" || title === "Chats" ? -1 : 1;
  const [expanded, setExpanded] = useState(false);
  const start = useRef<{ pointerId: number; x: number; y: number; at: number; width: number }>();
  const dragged = useRef(false);
  const grip = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const drawer = grip.current?.parentElement ?? null;
    return () => drawerLeaves(drawer, sign < 0 ? "left" : "right", () => !!drawer?.querySelector(":scope > .lens-files-grip"));
  }, [sign]);

  function finish(event: PointerEvent<HTMLElement>, cancel = false) {
    const origin = start.current;
    if (!origin || event.pointerId !== origin.pointerId) return;
    start.current = undefined;
    const dx = sign * (event.clientX - origin.x);
    const dy = Math.abs(event.clientY - origin.y);
    dragged.current = cancel || Math.max(Math.abs(dx), dy) > 8;
    const drawer = event.currentTarget.parentElement;
    if (!cancel && dy < Math.abs(dx) && (dx >= Math.max(12, origin.width * 0.25) || isPhoneFlick(dx, event.timeStamp - origin.at))) {
      // It leaves from where the finger let it go.
      onClose();
      requestAnimationFrame(() => pull(drawer, null));
      return;
    }
    pull(drawer, null);
    if (cancel || dy >= Math.abs(dx)) return;
    if (dx <= -32) setExpanded(true);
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
      pull(event.currentTarget.parentElement, sign * travel);
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => finish(event),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => finish(event, true),
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => finish(event, true),
  };
  return <>
    <button ref={grip} type="button" className="lens-files-grip" {...drag}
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

/** The outer edge on the left. From there the drawer follows the finger in; let go early and it goes back.
 * Vertical scrolling is left to the page. */
export function ChatsDrawerEdge({ opened, open, close }: { opened: boolean; open: () => void; close: () => void }) {
  const latest = useRef({ open, close });
  latest.current = { open, close };
  const edge = useRef<HTMLDivElement>(null);
  const pulledIn = useRef<HTMLElement | null>(null);
  // The finger was its way in. Given back while it is open, that movement would run once more.
  useEffect(() => {
    if (opened) return;
    pulledIn.current?.style.removeProperty("animation");
    pulledIn.current = null;
  }, [opened]);
  useEffect(() => {
    const at = edge.current;
    if (!at) return;
    let start: { id: number; x: number; y: number; at: number; pulls: boolean } | undefined;
    const drawer = () => document.querySelector<HTMLElement>("[data-phone-more-drawer]");
    const follow = (x: number) => {
      const plate = drawer();
      if (!plate) return;
      plate.style.animation = "none";
      pulledIn.current = plate;
      pull(plate, Math.min(0, x - plate.offsetWidth));
    };
    const down = (event: globalThis.PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return;
      start = { id: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp, pulls: false };
      at.setPointerCapture?.(event.pointerId);
    };
    const move = (event: globalThis.PointerEvent) => {
      if (!start || start.id !== event.pointerId) return;
      const dx = event.clientX - start.x;
      if (!start.pulls) {
        if (dx < 10 || dx <= Math.abs(event.clientY - start.y)) return;
        start.pulls = true;
        latest.current.open();
      }
      follow(event.clientX);
    };
    const end = (event: globalThis.PointerEvent) => {
      const was = start;
      if (!was || was.id !== event.pointerId) return;
      start = undefined;
      const dx = event.clientX - was.x;
      if (!was.pulls) return;
      if (event.type === "pointerup" && (dx >= 56 || isPhoneFlick(dx, event.timeStamp - was.at))) {
        const plate = drawer();
        // From here it finds its place alone.
        plate?.style.setProperty("transition", "transform var(--lens-duration-standard) var(--lens-easing-standard)");
        pull(plate, null);
        setTimeout(() => { plate?.style.removeProperty("transition"); }, 300);
      } else {
        // Closed it is no drawer any more, but what was pulled stays on it.
        const plate = drawer();
        latest.current.close();
        requestAnimationFrame(() => pull(plate, null));
      }
    };
    at.addEventListener("pointerdown", down);
    at.addEventListener("pointermove", move);
    at.addEventListener("pointerup", end);
    at.addEventListener("pointercancel", end);
    return () => {
      at.removeEventListener("pointerdown", down);
      at.removeEventListener("pointermove", move);
      at.removeEventListener("pointerup", end);
      at.removeEventListener("pointercancel", end);
    };
  }, []);
  return <div ref={edge} className="lens-more-edge" data-opened={opened || undefined} aria-hidden="true" data-narrow-rail-control="" />;
}
