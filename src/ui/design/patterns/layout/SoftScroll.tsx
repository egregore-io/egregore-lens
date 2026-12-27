import { useLayoutEffect, useRef, type ReactNode } from "react";
import "./softScroll.css";

/** A named part that scrolls in its own place. A soft edge says that there is more. */
export function SoftScroll({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const mark = () => {
    const box = ref.current;
    if (!box) return;
    box.toggleAttribute("data-up", box.scrollTop > 2);
    box.toggleAttribute("data-down", box.scrollTop + box.clientHeight < box.scrollHeight - 2);
  };
  useLayoutEffect(() => {
    mark();
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(mark);
    for (const node of [ref.current, ref.current?.firstElementChild]) if (node) sizes.observe(node);
    return () => sizes.disconnect();
  }, []);
  return <div ref={ref} className="lens-soft-scroll" role="region" aria-label={label} tabIndex={0} onScroll={mark}>
    <div>{children}</div>
  </div>;
}
