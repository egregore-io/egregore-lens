import { useLayoutEffect, useRef } from "react";
import { useMovingBackgrounds } from "@/lib/lensTheme";
import { moveLines, sheetOf } from "./lineMotion";

export type LineSheet = Readonly<{
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  /** Seconds it has moved. It stands still while nobody sees it, and when the person wants no motion. */
  time: number;
  /** The text colour of the figure. */
  ink: string;
  canvas: HTMLCanvasElement;
}>;

/**
 * A drawing made of lines that moves slowly, in the one loop that all of them share.
 * With `label` it is a picture with a name, without it decoration.
 */
export function LineFigure({ draw, label, className, warning }: {
  draw(sheet: LineSheet): void;
  label?: string;
  className?: string;
  warning?: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef(draw);
  latest.current = draw;
  const ink = useRef("");
  const redraw = useRef<(() => void) | null>(null);
  const moving = useMovingBackgrounds();
  useLayoutEffect(() => {
    const sheet = canvas.current;
    if (!sheet || typeof CanvasRenderingContext2D === "undefined") return;
    ink.current = getComputedStyle(sheet).color;
    const run = moveLines(sheet, (time) => {
      const size = sheetOf(sheet);
      if (!size) return;
      const { ctx, width, height, k } = size;
      ctx.setTransform(k, 0, 0, k, 0, 0);
      ctx.clearRect(0, 0, width, height);
      latest.current({ ctx, width, height, time, ink: ink.current, canvas: sheet });
    }, { moving });
    redraw.current = run.redraw;
    const theme = new MutationObserver(() => {
      ink.current = getComputedStyle(sheet).color;
      run.redraw();
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-lens-theme"] });
    // What scrolls around it may show another part of it.
    const scrolled = (event: Event) => { if (event.target instanceof Node && event.target.contains(sheet)) run.redraw(); };
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    return () => {
      run.stop();
      theme.disconnect();
      document.removeEventListener("scroll", scrolled, { capture: true });
      redraw.current = null;
    };
  }, [moving]);
  // It was laid out anew: another colour, or something else to draw.
  useLayoutEffect(() => {
    if (!redraw.current || !canvas.current) return;
    ink.current = getComputedStyle(canvas.current).color;
    redraw.current();
  });
  return (
    <canvas
      ref={canvas}
      className={className}
      data-warning={warning ? "true" : undefined}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    />
  );
}
