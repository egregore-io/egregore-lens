import { useLayoutEffect, useRef, type MutableRefObject } from "react";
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
 *
 * It is painted anew when `draw` is another function, so keep that one for as long as it draws the same.
 */
export function LineFigure({ draw, label, className, warning, follows, still, handle }: {
  draw(sheet: LineSheet): void;
  label?: string;
  className?: string;
  warning?: boolean;
  /** It draws where other things on the page stand, so it is painted after every change around it. */
  follows?: boolean;
  /** Nothing in it moves by itself: it is painted only when something changes. */
  still?: boolean;
  /** Takes the function that paints it anew in the next frame, for whoever moves what it draws. */
  handle?: MutableRefObject<(() => void) | null>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef(draw);
  latest.current = draw;
  /** Read in the next picture, when the page has its styles anyway: asked in between, it would be laid out for that alone. */
  const ink = useRef<string | null>(null);
  const redraw = useRef<(() => void) | null>(null);
  const moving = useMovingBackgrounds() && !still;
  useLayoutEffect(() => {
    const sheet = canvas.current;
    if (!sheet || typeof CanvasRenderingContext2D === "undefined") return;
    ink.current = null;
    const run = moveLines(sheet, (time) => {
      const size = sheetOf(sheet);
      if (!size) return;
      const { ctx, width, height, k } = size;
      ink.current ??= getComputedStyle(sheet).color;
      ctx.setTransform(k, 0, 0, k, 0, 0);
      ctx.clearRect(0, 0, width, height);
      latest.current({ ctx, width, height, time, ink: ink.current, canvas: sheet });
    }, { moving });
    redraw.current = run.redraw;
    if (handle) handle.current = run.redraw;
    const theme = new MutationObserver(() => {
      ink.current = null;
      run.redraw();
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-lens-look"] });
    // What scrolls around it may show another part of it.
    const scrolled = (event: Event) => { if (event.target instanceof Node && event.target.contains(sheet)) run.redraw(); };
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    return () => {
      run.stop();
      theme.disconnect();
      document.removeEventListener("scroll", scrolled, { capture: true });
      redraw.current = null;
      if (handle) handle.current = null;
    };
  }, [moving, handle]);
  // Something else to draw, or another colour. Not at every render: a window with agents at work has many a second.
  useLayoutEffect(() => {
    ink.current = null;
    redraw.current?.();
  }, [draw, className, warning]);
  useLayoutEffect(() => { if (follows) redraw.current?.(); });
  return (
    <canvas
      ref={canvas}
      className={className}
      data-warning={warning ? "true" : undefined}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    />
  );
}
