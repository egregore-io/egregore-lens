import { useLayoutEffect, useRef, type ReactNode } from "react";

/** A horizontal lane is the CSS sticky containing block even when its page
 * owns vertical scrolling. Express the visible page edges in lane coordinates. */
export function BoardColumnsViewport({ children, className }: { children: ReactNode; className: string }) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const lane = ref.current!;
    const frames: HTMLElement[] = [];
    for (let parent = lane.parentElement; parent; parent = parent.parentElement) {
      if (/^(auto|scroll|overlay|hidden|clip)$/.test(getComputedStyle(parent).overflowY)) {
        frames.push(parent);
      }
    }
    const update = () => {
      const bounds = lane.getBoundingClientRect();
      let visibleTop = 0;
      let visibleBottom = window.innerHeight;
      for (const frame of frames) {
        const top = frame.getBoundingClientRect().top + frame.clientTop;
        visibleTop = Math.max(visibleTop, top);
        visibleBottom = Math.min(visibleBottom, top + frame.clientHeight);
      }
      lane.style.setProperty("--board-visible-top", `${Math.max(0, visibleTop - bounds.top)}px`);
      lane.style.setProperty("--board-visible-bottom", `${Math.max(0, bounds.top + lane.clientHeight - visibleBottom)}px`);
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(lane);
    for (const frame of frames) {
      frame.addEventListener("scroll", update, { passive: true });
      observer?.observe(frame);
    }
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      for (const frame of frames) frame.removeEventListener("scroll", update);
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, []);

  return (
    <div ref={ref} className={className} tabIndex={0} role="region" aria-label="Status columns">
      {children}
    </div>
  );
}
