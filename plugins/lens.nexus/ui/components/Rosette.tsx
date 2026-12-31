import { useLayoutEffect, useRef } from "react";
import { useMovingBackgrounds } from "@/lib/lensTheme";
import { pictureDue } from "@/ui/design/primitives";
import type { LaunchableHarness } from "../model";

const shapes: Record<LaunchableHarness, number[]> = {
  claude: [0, .34, 0, .05, .031, .80],
  codex: [.30, 0, 0, 0, .026, .84],
  agy: [.10, 0, 0, .22, .024, .82],
  opencode: [0, 0, .24, 0, .021, .86],
  hermes: [.12, .16, 0, .14, .036, .80],
};

// The gradient and text clearings change with the layout, never with the flow.
function lighting(canvas: HTMLCanvasElement, mask: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  const rect = canvas.getBoundingClientRect();
  const { width: w, height: h } = rect;
  if (!w || !h) return null;
  const k = Math.min(window.devicePixelRatio || 1, 1.5);
  const pale = !!canvas.closest('[data-theme="light"]');
  for (const layer of [canvas, mask]) {
    if (layer.width !== Math.round(w * k)) layer.width = Math.round(w * k);
    if (layer.height !== Math.round(h * k)) layer.height = Math.round(h * k);
  }
  ctx.save();
  ctx.setTransform(k, 0, 0, k, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const light = ctx.createLinearGradient(0, 0, w * .75, h);
  light.addColorStop(0, pale ? "rgba(0,0,0,.66)" : "#000");
  light.addColorStop(1, pale ? "#000" : "rgba(0,0,0,.66)");
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, w, h);
  // Clear the text and controls with soft edges.
  ctx.globalCompositeOperation = "destination-out";
  ctx.shadowColor = "#000";
  ctx.shadowOffsetX = 5000 * k;
  ctx.fillStyle = "#000";
  function keep(selector: string, side: number, vertical: number, blur: number) {
    ctx.shadowBlur = blur * k;
    canvas.parentElement?.querySelectorAll(selector).forEach(el => {
      const r = el.getBoundingClientRect();
      if (!r.height) return;
      for (let pass = 0; pass < 2; pass++) {
        ctx.fillRect(r.left - rect.left - side - 5000, r.top - rect.top - vertical,
          r.width + 2 * side, r.height + 2 * vertical);
      }
    });
  }
  keep(".nx-first-greeting", 26, 24, 56);
  keep(".nx-first-well", 28, 30, 60);
  keep(".nx-first-install, .nx-first-talk p, .nx-program", 24, 26, 56);
  keep(".nx-first-roles button, .nx-first-roles p", 16, 11, 46);
  keep(".nx-first-mark", 20, 16, 50);
  ctx.restore();

  const wideX = w + Math.min(.04 * w, 40) + Math.max(0, 760 - w) * .3;
  const phone = Math.min(1, Math.max(0, (610 - w) / 90));
  const strokes = Array.from({ length: 64 }, (_, i) => pale
    ? `rgba(25,27,29,${.08 + .34 * (i / 64) ** 1.4})`
    : `rgba(244,243,239,${.09 + .38 * (i / 64) ** 1.4})`);
  return {
    mask, k, strokes,
    cx: wideX + (.92 * w - wideX) * phone,
    cy: h * (.44 + .06 * phone),
    radius: Math.min((.6 + .26 * phone) * w, .58 * h),
  };
}

function draw(ctx: CanvasRenderingContext2D, layer: NonNullable<ReturnType<typeof lighting>>,
  shape: number[], clock: number, pace: number, spin = 0, progress = 1) {
  const { mask, k, strokes, cx, cy, radius } = layer;
  const gust = pace * (.62 + .22 * Math.sin(clock * .31) + .16 * Math.sin(clock * .19 + 2));
  const sway = pace * .035 * Math.sin(clock * .13);
  ctx.clearRect(0, 0, mask.width, mask.height);
  ctx.save();
  ctx.setTransform(k, 0, 0, k, 0, 0);
  ctx.lineWidth = .8;
  const count = Math.max(4, Math.round(strokes.length * progress));
  strokes.forEach((stroke, i) => {
    if (i < strokes.length - count) return;
    ctx.beginPath();
    for (let j = 0; j <= 120; j++) {
      const t = j * Math.PI / 60;
      const a = t + i * shape[4] + sway;
      const wind = gust ? 1 + gust * (.024 * Math.sin(3*a - .85*clock + .05*i)
        + .011 * Math.sin(8*a - 1.5*clock + .11*i)) : 1;
      const q = wind * radius * shape[5] * (1 + shape[0] * Math.cos(2*t) + shape[1] * Math.cos(3*t)
        + shape[2] * Math.cos(4*t) + shape[3] * Math.cos(5*t)) * (1 - i * .0052);
      ctx.lineTo(cx + q * Math.cos(a + spin), cy + q * Math.sin(a + spin));
    }
    ctx.strokeStyle = stroke;
    ctx.stroke();
  });
  ctx.resetTransform();
  ctx.globalCompositeOperation = "destination-in";
  ctx.drawImage(mask, 0, 0);
  ctx.restore();
}

type Props = { kind: LaunchableHarness; duration: number; flow: boolean; typing?: boolean; progress?: number };

export function Rosette({ kind, duration, flow, typing = false, progress = 1 }: Props) {
  const moving = useMovingBackgrounds();
  const ref = useRef<HTMLCanvasElement>(null);
  const shape = useRef(shapes[kind]);
  const motion = useRef({ clock: 0, pace: 0, lines: progress, target: progress });
  const redraw = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    motion.current.target = progress;
    redraw.current?.();
  }, [progress]);
  const mask = useRef<HTMLCanvasElement | null>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    const page = canvas?.parentElement;
    if (!canvas || !page || typeof CanvasRenderingContext2D === "undefined") return;
    const sheet = mask.current ??= document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const light = sheet.getContext("2d");
    if (!ctx || !light) return;
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const still = () => !moving || !!media?.matches;
    const state = motion.current;
    const from = shape.current;
    const to = shapes[kind];
    const start = performance.now();
    let last = start;
    let frame = 0;
    let visible = typeof IntersectionObserver === "undefined";
    let layer: ReturnType<typeof lighting> = null;
    if (!flow && !typing) state.pace = 0;

    function tick(now: number) {
      frame = 0;
      if (!layer || !visible || document.hidden || still()) return;
      const gap = now - last;
      if (pictureDue(now, last)) {
        last = now;
        const dt = Math.min(gap, 60) / 1000;
        const u = duration ? Math.min(1, (now - start) / duration) : 1;
        const t = u*u*u*(u*(6*u-15)+10);
        if (shape.current !== to) shape.current = u === 1 ? to : from.map((v, i) => v + (to[i] - v) * t);
        state.pace += (Number(flow) - state.pace) * Math.min(1, 1.2 * dt);
        if (!flow && state.pace < .01) state.pace = 0;
        state.clock += dt;
        state.lines += (state.target - state.lines) * Math.min(1, 3 * dt);
        if (Math.abs(state.target - state.lines) < .005) state.lines = state.target;
        draw(ctx!, layer, shape.current, state.clock, state.pace, 0, state.lines);
      }
      if (flow || state.pace || shape.current !== to || state.lines !== state.target) frame = requestAnimationFrame(tick);
    }

    const refresh = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (!visible || document.hidden) {
        state.pace = 0;
        return;
      }
      layer = lighting(canvas, sheet, light);
      if (!layer) {
        state.pace = 0;
        return;
      }
      if (!duration || still()) shape.current = to;
      if (still()) {
        state.pace = 0;
        state.lines = state.target;
      }
      draw(ctx, layer, shape.current, state.clock, state.pace, 0, state.lines);
      if (!still() && (flow || state.pace || shape.current !== to || state.lines !== state.target)) {
        frame = requestAnimationFrame(tick);
      }
    };
    // Frequent byte updates must not keep restarting the animation clock.
    redraw.current = () => {
      if (still()) refresh();
      else if (!frame) frame = requestAnimationFrame(tick);
    };
    const intersection = typeof IntersectionObserver !== "undefined" && new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      refresh();
    });
    if (intersection) intersection.observe(canvas);
    else refresh();
    const resize = typeof ResizeObserver !== "undefined" && new ResizeObserver(refresh);
    if (resize) {
      resize.observe(canvas);
      page.querySelectorAll(".nx-first-talk,.nx-first-mark,.nx-first-roles").forEach(el => resize.observe(el));
    }
    let refreshFrame = 0;
    const scheduleRefresh = () => {
      if (refreshFrame) return;
      refreshFrame = requestAnimationFrame(() => {
        refreshFrame = 0;
        refresh();
      });
    };
    const changes = new MutationObserver(scheduleRefresh);
    changes.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    changes.observe(page, { childList: true, characterData: true, subtree: true });
    media?.addEventListener?.("change", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      redraw.current = null;
      media?.removeEventListener?.("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
      if (intersection) intersection.disconnect();
      if (resize) resize.disconnect();
      changes.disconnect();
      cancelAnimationFrame(refreshFrame);
      cancelAnimationFrame(frame);
    };
  }, [kind, duration, flow, typing, moving]);
  return <canvas ref={ref} aria-hidden="true" />;
}
