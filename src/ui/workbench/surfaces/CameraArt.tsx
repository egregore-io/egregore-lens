import { forwardRef, useId, useImperativeHandle, useRef, useLayoutEffect } from "react";
import { openingTiming as timing, shortTiming } from "./openingTiming";
import "./cameraArt.css";
import { shortFocus, shortTransition } from "./shortTransition";
import { lettering } from "./cameraShapes";

export type CameraHandle = {
  draw(seconds: number, lean: boolean, mark: DOMRect | null, heldSeconds?: number, waiting?: boolean, rail?: boolean): void;
};

// The three subpaths from the stamped Lens mark, in its original 100-unit coordinates.
const sections = [
  "M21.35,65.00 L23.15,65.00 L23.15,34.50 L48.20,20.04 L33.48,11.54 L8.43,26.00 L8.43,74.00 L21.35,81.46Z",
  "M76.85,34.50 L76.85,63.42 L91.57,54.92 L91.57,26.00 L50.00,2.00 L37.08,9.46 L51.33,17.69 L50.43,19.25Z",
  "M91.57,74.00 L91.57,59.08 L77.31,67.31 L76.41,65.75 L50.00,81.00 L24.95,66.54 L24.95,83.54 L50.00,98.00Z",
];
const directions = [190, 310, 70].map(degrees => degrees * Math.PI / 180);
const aspect = 4.625;
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const step = (t: number, start: number, end: number) => clamp((t - start) / (end - start));
const smooth = (x: number) => x ** 3 * (x * (6 * x - 15) + 10);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

// Cubic Bézier with control points (x1, 0) and (x2, 1).
function ease(x: number, x1: number, x2: number) {
  if (x === 0 || x === 1) return x;
  let lo = 0, hi = 1;
  for (let i = 0; i < 18; i++) {
    const t = (lo + hi) / 2;
    const u = 1 - t;
    if (3 * u * u * t * x1 + 3 * u * t * t * x2 + t ** 3 < x) lo = t;
    else hi = t;
  }
  const t = (lo + hi) / 2;
  return t * t * (3 - 2 * t);
}

// Every piece lands out of focus on its note. Then all of them turn, shut and come sharp in one move.
function focus(paths: NodeListOf<SVGPathElement>, t: number) {
  const breath = 2.2 * Math.sin(Math.PI * step(t, timing.wait, timing.close + .03));
  const shut = step(t, timing.close, timing.shutter) ** 3;
  const soft = 1 - smooth(step(t, timing.wait, timing.sharp));
  paths.forEach((path, index) => {
    const i = index % sections.length;
    const lands = timing.pieces[i];
    const landed = step(t, lands - timing.flight, lands + .02);
    const far = (1 - landed) ** 2.4;
    const after = Math.max(0, t - lands);
    const settle = landed < 1 ? 0 : 1.3 * Math.exp(-after / .07) * Math.sin(after * 34);
    const apart = (13 + 26 * far - settle + breath) * (1 - shut);
    const turn = -32 * (1 + .8 * far) * (1 - shut);
    const blur = 3 * soft + 2 * far;
    path.style.opacity = String(smooth(clamp(landed * 1.25)) * (1 - .3 * soft));
    path.style.transform = `rotate(${turn}deg) translate(${Math.cos(directions[i]) * apart}px,${Math.sin(directions[i]) * apart}px) scale(${1 + .34 * far + .07 * soft})`;
    path.style.filter = blur > .01 ? `blur(${blur}px)` : "none";
  });
}

function measure(art: HTMLElement, canvas: HTMLCanvasElement, parts: SVGSVGElement) {
  const bounds = art.getBoundingClientRect();
  const { width, height } = bounds;
  if (!width || !height) return null;
  const style = getComputedStyle(art);
  const ink = style.color;
  const center = Math.min(width * .62, 560);
  const k = Math.min(window.devicePixelRatio || 1, 1.5);
  canvas.width = Math.round(width * k);
  canvas.height = Math.round(height * k);
  const ctx = canvas.getContext("2d");
  const pale = !!art.closest('[data-theme="light"]');
  const sign = ctx && lettering(ctx, style, pale);
  ctx?.setTransform(k, 0, 0, k, 0, 0);
  return { bounds, ink, center, ctx, sign, pale, paths: parts.querySelectorAll("path") };
}

function rosette(ctx: CanvasRenderingContext2D, t: number, lean: boolean, ink: string,
  width: number, height: number, out: number, flash: number, opacity: number, pale: boolean) {
  ctx.clearRect(0, 0, width, height);
  const phone = clamp((610 - width) / 90);
  const side = width + Math.min(.04 * width, 40) + Math.max(0, 760 - width) * .3;
  const cx = mix(side, width * .92, phone);
  const cy = height * (.44 + .06 * phone);
  const radius = Math.min((.6 + .26 * phone) * width, .58 * height) * .82;
  const ring = .35 * smooth(step(t, timing.ringStart, timing.ringRest)) +
    .65 * ease(step(t, timing.ringStart * 2, timing.ringRest), .3, .1);
  const seen = smooth(step(t, timing.ringStart, timing.ringVisible));
  const light = .6 * smooth(step(t, timing.ringVisible, timing.ringRest)) * (1 - out);
  const glow = ctx.createConicGradient((.55 + t / timing.lightPeriod) * 2 * Math.PI - .9 * Math.PI, cx, cy);
  for (const p of [0, .3, .45, .52, 1]) glow.addColorStop(p, p === .45 ? ink : "transparent");
  const lines = 64 * (1 - .86 * out);
  const samples = lean ? 60 : 120;
  ctx.lineWidth = .8;
  for (let i = 64 - Math.round(lines); i < 64; i++) {
    ctx.beginPath();
    const tilt = i * .031 + .035 * Math.sin(t * .13);
    const spread = (1 - ring) * (.3 + .55 * (63 - i) / 63);
    for (let j = 0; j <= samples; j++) {
      const angle = j * Math.PI * 2 / samples;
      const a = angle + tilt;
      const wave = 1 + .02 * Math.sin(3 * a - .85 * t + .05 * i);
      const r = radius * wave * (1 + .34 * Math.cos(3 * angle) + .05 * Math.cos(5 * angle))
        * (1 - i * .0052) * (1 + spread);
      const b = a - (1 - ring) * 1.5;
      ctx.lineTo(cx + r * Math.cos(b), cy + r * Math.sin(b));
    }
    const fade = clamp((i - 64 + lines + 1) / (1 + 9 * Math.sin(Math.PI * out)));
    const weight = (i / 64) ** 1.4;
    const strength = pale ? (.08 + .34 * weight) * 1.15 * (1 + .35 * flash)
      : (.09 + .38 * weight) * (1 + 2.2 * flash);
    ctx.globalAlpha = opacity * clamp(strength * seen * (.45 + .55 * ring) * fade);
    ctx.strokeStyle = ink;
    ctx.stroke();
    if (light > .01) {
      ctx.globalAlpha = opacity * fade * light * (.25 + .6 * i / 64);
      ctx.strokeStyle = glow;
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}

export const CameraArt = forwardRef<CameraHandle>(function CameraArt(_, ref) {
  const metal = useId();
  const view = useRef<ReturnType<typeof measure>>(null);
  const firstFlash = useRef<number | null>(null);
  const art = useRef<HTMLDivElement>(null);
  const veil = useRef<HTMLDivElement>(null);
  const rings = useRef<HTMLCanvasElement>(null);
  const brand = useRef<HTMLDivElement>(null);
  const parts = useRef<SVGSVGElement>(null);
  const exposure = useRef<HTMLDivElement>(null);
  const glow = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const invalidate = () => { view.current = null; };
    window.addEventListener("resize", invalidate);
    return () => window.removeEventListener("resize", invalidate);
  }, []);
  useImperativeHandle(ref, () => ({
    draw(t, lean, mark, heldSeconds, waiting, rail) {
      if (!art.current || !rings.current || !brand.current || !parts.current || !veil.current ||
          !exposure.current || !glow.current) return;
      if (!view.current) {
        view.current = measure(art.current, rings.current, parts.current);
        if (!view.current) return;
        const { bounds, center } = view.current;
        glow.current.style.setProperty("--flash-x", `${bounds.width / 2 - center * .406}px`);
        brand.current.style.transform =
          `translate(${(bounds.width - center) / 2}px,${(bounds.height - center / aspect) / 2}px)`;
      }
      const { bounds, center, ctx, ink, sign, pale, paths } = view.current;
      const { width, height } = bounds;
      const short = heldSeconds !== undefined;
      const schedule = short ? shortTiming : timing;
      const clock = t + (heldSeconds ?? 0);
      const focusTime = short ? shortFocus(t) : t;
      const out = ease(step(t, schedule.transition, schedule.end), .5, .12);
      const since = t - schedule.shutter;
      // A slow frame may cross the shutter instant. Anchor the one flash to
      // the first rendered frame after it, so it always starts at full strength.
      if (since >= 0 && firstFlash.current === null) {
        firstFlash.current = clock;
        veil.current.dataset.lit = "true";
      }
      const elapsed = firstFlash.current === null ? -1 : clock - firstFlash.current;
      const highlight = waiting ? .5 : elapsed < 0 ? 0 : Math.exp(-((elapsed / timing.glowDecay) ** 1.4));
      const peak = elapsed < 0 ? 0 : 1 - smooth(step(elapsed, timing.flashHold, timing.flashDuration));
      const click = waiting ? 0 : Math.sin(Math.PI * clamp(since / timing.compression + .35));
      const growth = 1 + .02 * smooth(clamp(since / timing.growthDuration));
      const destination = mark ? Math.min(mark.width, mark.height * aspect) : center;
      const full = center * (1 - .06 * click) * growth;
      const daily = short || rail ? shortTransition(t, out, full, full / aspect, bounds, mark, schedule) : null;
      const size = mix(full, destination, out);
      const targetX = mark ? mark.left - bounds.left + destination / 2 : width / 2;
      const x = mix(width / 2, targetX, out) - size / 2;
      const y = mix(height / 2, mark ? mark.top - bounds.top + mark.height / 2 : height / 2, out) - size / aspect / 2;
      const done = !waiting && focusTime >= timing.shutter;
      const reveal = daily?.reveal ?? smooth(step(t, timing.transition + timing.veilDelay, timing.end));
      veil.current.style.opacity = String(1 - reveal);
      if (!done) {
        brand.current.style.opacity = "1";
        focus(paths, focusTime);
      } else {
        brand.current.style.opacity = "0";
      }
      glow.current.style.opacity = String(.34 * highlight * (1 - reveal));
      exposure.current.style.opacity = String(.97 * peak * (1 - reveal));
      const ringClock = short ? focusTime + Math.max(0, clock - schedule.shutter) : t;
      if (ctx) rosette(ctx, ringClock, lean, ink, width, height, out, highlight, daily?.lines ?? (1 - reveal), pale);
      if (done && sign) {
        const named = since >= 0;
        const bylineOpacity = named ? 1 - clamp(out / .3) : 0;
        const edge = smooth(step(out, .45, 1));
        if (daily) {
          sign(daily.x, daily.y, daily.height, named ? daily.word : 0, bylineOpacity, 0, highlight, daily.opacity);
        } else {
          sign(x, y, size / aspect, named ? 1 : 0, bylineOpacity, edge, highlight, mark ? 1 : 1 - reveal);
        }
      }
    },
  }), []);

  return <div className="camera-art" ref={art} aria-hidden="true">
    <div className="camera-veil" ref={veil} />
    <div className="camera-glow" ref={glow} />
    <canvas ref={rings} />
    <div className="camera-brand" ref={brand}>
      <svg viewBox="0 -126 3699.8 800" ref={parts}>
        <defs>
          <linearGradient id={metal} gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="2" y2="98">
            <stop stopColor="var(--camera-top)" />
            <stop offset="1" stopColor="var(--camera-bottom)" />
          </linearGradient>
        </defs>
        {["var(--camera-rim)", "var(--camera-shadow)", `url(#${metal})`].map((fill, i) =>
          <g key={fill} transform={`translate(-70.27 ${-142.67 + (1 - i) * 31}) scale(8.3333)`} fill={fill}>
            {sections.map(d => <path key={d} d={d} />)}
          </g>)}
      </svg>
    </div>
    <div className="camera-exposure" ref={exposure} />
  </div>;
});
