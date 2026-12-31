import { useEffect, useRef, type PointerEvent } from "react";
import { setPanelDragActive } from "@/ui/workbench/routing/panelDragSignals";
import { GROW_MS, GROW_EASING, isCalm } from "./useGrowInPlace";

/** Pulled wider than this share of the centre, a pane takes all of it. */
export const TAKES_THE_CENTRE = 0.84;

/**
 * The left edge of a pane that has taken the whole centre. Pulled to the
 * right it gives the centre back at that width; let go near the start, the pane
 * takes it all again. A double click goes back to the width it had.
 */
export function GrownPaneEdge({ onLeave }: {
  /** The pane's new share of the centre, or null for the one it had. */
  onLeave: (share: number | null) => void;
}) {
  // Ends the pull that runs now. The edge goes away under the pointer when the
  // pane goes back by its button or closes. A pane that goes back has by then
  // started from the width it was pulled to, so this must not run before it.
  const letGo = useRef<(() => void) | null>(null);
  useEffect(() => () => letGo.current?.(), []);
  const start = (event: PointerEvent<HTMLDivElement>) => {
    const content = event.currentTarget.closest<HTMLElement>(".lens-tiled-content");
    const pane = content?.querySelector<HTMLElement>("[data-in-place]");
    if (event.button !== 0 || letGo.current || !content || !pane || pane.dataset.inPlace !== "large") return;
    event.preventDefault();
    const edge = event.currentTarget;
    const { pointerId } = event;
    const from = event.clientX;
    const all = content.clientWidth;
    if (!all) return;
    let width = all;
    let moved = false;
    try { edge.setPointerCapture(pointerId); } catch { /* A made-up pointer cannot be captured. */ }
    const move = (next: globalThis.PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      width = Math.max(0, Math.min(all, all - (next.clientX - from)));
      if (width === all && !moved) return;
      if (!moved) setPanelDragActive(true, "vertical");
      moved = true;
      content.dataset.sideMotion = "pulled";
      pane.style.width = `${width}px`;
      edge.style.translate = `${all - width}px`;
    };
    const stop = () => {
      letGo.current = null;
      edge.removeEventListener("pointermove", move);
      edge.removeEventListener("pointerup", end);
      edge.removeEventListener("pointercancel", end);
      edge.style.translate = "";
      if (moved) setPanelDragActive(false, "vertical");
    };
    const end = (last: globalThis.PointerEvent) => {
      if (last.pointerId !== pointerId) return;
      stop();
      if (!moved) return;
      if (last.type === "pointerup" && width <= all * TAKES_THE_CENTRE) {
        onLeave(width / all);
        return;
      }
      pane.style.width = "";
      delete content.dataset.sideMotion;
      if (!isCalm()) pane.animate?.([{ translate: `${all - width}px 0` }, { translate: "0 0" }], { duration: GROW_MS / 2, easing: GROW_EASING });
    };
    letGo.current = () => {
      stop();
      pane.style.width = "";
      if (content.dataset.sideMotion === "pulled") delete content.dataset.sideMotion;
    };
    edge.addEventListener("pointermove", move);
    edge.addEventListener("pointerup", end);
    edge.addEventListener("pointercancel", end);
  };
  return (
    <div
      className="lens-grown-pane-edge"
      role="separator"
      aria-orientation="vertical"
      aria-label="Pull to make the pane smaller"
      title="Pull to make it smaller. Double-click for the width it had"
      tabIndex={0}
      onPointerDown={start}
      onDoubleClick={() => onLeave(null)}
      onKeyDown={(event) => {
        if (event.key !== "ArrowRight") return;
        event.preventDefault();
        onLeave(null);
      }}
    />
  );
}
