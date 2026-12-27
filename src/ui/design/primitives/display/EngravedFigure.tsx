import { useLayoutEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { identiconSeed } from "./Identicon";
import "./engravedFigure.css";

const WAVES = [.3, .34, .24, .22];

/** The same seed draws the same figure everywhere: one strong wave, a faint second one, a twist. */
function shapeOf(seed: string) {
  const h = identiconSeed(seed);
  const waves = [0, 0, 0, 0];
  const main = (h >>> 25) % 4;
  waves[(main + 1 + (h >>> 3) % 3) % 4] = ((h >>> 6) % 5) * .02;
  waves[main] = WAVES[main] * (.8 + ((h >>> 10) % 5) * .05);
  return { waves, twist: .018 + ((h >>> 15) % 10) * .002, size: .8 + ((h >>> 20) % 7) * .01 };
}

function draw(canvas: HTMLCanvasElement, seed: string) {
  const ctx = canvas.getContext("2d");
  const { offsetWidth: w, offsetHeight: h } = canvas;
  if (!ctx || !w || !h) return;
  const k = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * k)) canvas.width = Math.round(w * k);
  if (canvas.height !== Math.round(h * k)) canvas.height = Math.round(h * k);
  const { waves, twist, size } = shapeOf(seed);
  const lines = w < 50 ? 13 : 26;
  const radius = Math.min(w, h) * .5 * size / (1 + Math.max(...waves) * .8);
  ctx.setTransform(k, 0, 0, k, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = getComputedStyle(canvas).color;
  ctx.lineWidth = .7;
  for (let i = 0; i < lines; i++) {
    const u = i / lines;
    ctx.beginPath();
    for (let j = 0; j <= 110; j++) {
      const t = j * Math.PI / 55;
      const a = t + u * twist * 56;
      const r = radius * (1 - u * .3) * waves.reduce((sum, wave, n) => sum + wave * Math.cos((n + 2) * t), 1);
      ctx.lineTo(w / 2 + r * Math.cos(a), h / 2 + r * Math.sin(a));
    }
    ctx.globalAlpha = .1 + .45 * u ** 1.4;
    ctx.stroke();
  }
}

/** A small engraved line figure of its own for anything with a seed. Decoration only. */
export function EngravedFigure({ seed, className }: { seed: string; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas || typeof CanvasRenderingContext2D === "undefined") return;
    const redraw = () => draw(canvas, seed);
    // Also called once for the size it starts with.
    const size = new ResizeObserver(redraw);
    const theme = new MutationObserver(redraw);
    size.observe(canvas);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-lens-theme"] });
    return () => { size.disconnect(); theme.disconnect(); };
  }, [seed]);
  return <canvas ref={ref} className={cn("lens-engraved", className)} aria-hidden="true" />;
}
