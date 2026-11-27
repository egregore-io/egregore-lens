import { useLayoutEffect, useRef } from "react";
import { anchorStyle } from "./reviewGeometry";
import type { FrozenTarget } from "./ReviewMedia";

export function HtmlTextReplacement({
  target,
  value,
  fontSize,
}: {
  target: FrozenTarget;
  value: string;
  fontSize: number;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const run = ref.current;
    if (!run) return;
    const fit = () => {
      if (!run.clientWidth || !run.clientHeight) return;
      const fits = () =>
        run.scrollHeight <= run.clientHeight &&
        run.scrollWidth <= run.clientWidth;
      run.style.fontSize = fontSize + "px";
      if (fits()) return;
      // Measure browser line wrapping in the original frozen box. Adjacent labels
      // retain their own pixels and the complete new text stays on the page.
      let low = 0,
        high = fontSize;
      for (let i = 0; i < 14; i++) {
        const middle = (low + high) / 2;
        run.style.fontSize = middle + "px";
        if (fits()) low = middle;
        else high = middle;
      }
      run.style.fontSize = Math.max(0.01, low) + "px";
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(run);
    return () => observer.disconnect();
  }, [target, value, fontSize]);
  return (
    <span
      ref={ref}
      className="review-html-edit"
      title={value}
      style={{
        ...anchorStyle(target),
        color: target.color,
        background: target.background,
        fontFamily: target.fontFamily,
        fontWeight: target.fontWeight,
        fontSize,
      }}
    >
      {value}
    </span>
  );
}
