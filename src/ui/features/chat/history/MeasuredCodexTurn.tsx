import {
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import type { TurnLayoutRow } from "./types";

export function MeasuredCodexTurn({
  children,
  contentWidth,
  onMeasuredHeight,
  row,
}: {
  children: ReactNode;
  contentWidth: number;
  onMeasuredHeight: (key: string, height: number, width: number) => void;
  row: TurnLayoutRow;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    let frameId: number | null = null;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      onMeasuredHeight(row.turn.key, rect.height, rect.width);
    };
    const schedule = () => {
      if (frameId != null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        measure();
      });
    };
    measure();
    const observer = new ResizeObserver(schedule);
    observer.observe(node);
    return () => {
      if (frameId != null) window.cancelAnimationFrame(frameId);
      observer.disconnect();
    };
  }, [contentWidth, onMeasuredHeight, row.turn.key]);
  return (
    <div
      ref={ref}
      className="u-min-w-0"
      data-turn-key={row.turn.key}
    >
      {children}
    </div>
  );
}
