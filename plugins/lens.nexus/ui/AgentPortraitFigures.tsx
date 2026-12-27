/**
 * Shared Obsidian Deco canvas figures for the Agent page and Harness page:
 * - `PortraitWaves`: full-bleed wavy relief radiating from the portrait subject.
 * - `ActivityGraph`: 42-hour strand wave / bar graph with day boundaries.
 *
 * Both run on Lens's single shared `LineFigure` animation loop and honour
 * reduced motion automatically.
 */

import { useCallback, useMemo, type RefObject } from "react";
import { LineFigure, type LineSheet } from "@/ui/design/primitives";

const ACTIVITY_BUCKETS = 42;

function resolveProbeColor(el: HTMLElement | null): string {
  if (!el || typeof window === "undefined") return "currentColor";
  return window.getComputedStyle(el).color || "currentColor";
}

export function interpolateValue(position: number, values: readonly number[]): number {
  if (values.length === 0) return 0;
  const clamped = Math.max(0, Math.min(values.length - 1, position));
  const lo = Math.floor(clamped);
  const hi = Math.min(values.length - 1, lo + 1);
  const frac = clamped - lo;
  return (values[lo] ?? 0) * (1 - frac) + (values[hi] ?? 0) * frac;
}

export function dayNameForBucket(bucketIndex: number, now: Date): string {
  const target = new Date(
    now.getTime() - (ACTIVITY_BUCKETS - 1 - bucketIndex) * 3_600_000,
  );
  const startToday = new Date(now);
  startToday.setHours(0, 0, 0, 0);
  const startTarget = new Date(target);
  startTarget.setHours(0, 0, 0, 0);
  const diffDays = Math.round(
    (startToday.getTime() - startTarget.getTime()) / 86_400_000,
  );
  if (diffDays === 0) return "today";
  if (diffDays === 1) return "yesterday";
  return target.toLocaleDateString(undefined, { weekday: "long" });
}

export function bucketHour(bucketIndex: number, now: Date): number {
  return (((now.getHours() - (ACTIVITY_BUCKETS - 1) + bucketIndex) % 24) + 24) % 24;
}

export function PortraitWaves({
  offline,
  probeRef,
  className = "nx-ap-portrait-canvas",
}: {
  offline: boolean;
  probeRef: RefObject<HTMLSpanElement | null>;
  className?: string;
}) {
  const draw = useCallback(
    ({ ctx, width: w, height: h, time: t }: LineSheet) => {
      const strokeColor = resolveProbeColor(probeRef.current);
      const cx = w * 0.5;
      const cy = h * 0.4;
      const radius = Math.hypot(w, h) * 0.5;

      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1;
      for (let layer = 0; layer < 46; layer += 1) {
        const v = layer / 45;
        ctx.beginPath();
        for (let step = 0; step <= 120; step += 1) {
          const angle = (step / 120) * Math.PI * 2;
          const r =
            radius *
            (0.2 + v * 0.98) *
            (1 +
              (0.05 + 0.1 * v) * Math.cos(6 * angle + v * 5 - t * 0.07) +
              0.035 * Math.sin(3 * angle - v * 7 + t * 0.05));
          const x = cx + Math.cos(angle) * r;
          const y = cy + Math.sin(angle) * r;
          if (step === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.globalAlpha =
          (offline ? 0.14 : 0.36) * Math.pow(1 - v, 1.15) + 0.025;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    },
    [offline, probeRef],
  );

  return <LineFigure className={className} draw={draw} />;
}

export function ActivityGraph({
  points,
  styleMode,
  waveProbeRef,
  faintProbeRef,
  accentProbeRef,
  onSelectNow,
  onHoverIndex,
  hoverIndex,
  className = "nx-ap-activity-canvas",
}: {
  points: readonly number[];
  styleMode: "wave" | "bars";
  waveProbeRef: RefObject<HTMLSpanElement | null>;
  faintProbeRef: RefObject<HTMLSpanElement | null>;
  accentProbeRef: RefObject<HTMLSpanElement | null>;
  onSelectNow?: () => void;
  onHoverIndex: (index: number) => void;
  hoverIndex: number;
  className?: string;
}) {
  const total = useMemo(() => points.reduce((s, n) => s + n, 0), [points]);
  const maxVal = useMemo(() => Math.max(1, ...points), [points]);

  const draw = useCallback(
    ({ ctx, width: w, height: h, time: t, canvas }: LineSheet) => {
      const waveColor = resolveProbeColor(waveProbeRef.current);
      const faintColor = resolveProbeColor(faintProbeRef.current);
      const titleColor = resolveProbeColor(accentProbeRef.current);
      const nowDate = new Date();
      const baseH = h - 19;
      const stepW = w / ACTIVITY_BUCKETS;
      const mid = baseH / 2 + 1;

      ctx.font = `500 12px ${window.getComputedStyle(canvas).fontFamily || "sans-serif"}`;
      for (let i = 0; i < ACTIVITY_BUCKETS; i += 1) {
        const hr = bucketHour(i, nowDate);
        if (hr === 0 || (i === 0 && hr < 18)) {
          const x = i * stepW;
          const label = dayNameForBucket(i, nowDate);
          const cap = label.charAt(0).toUpperCase() + label.slice(1);
          ctx.fillStyle = faintColor;
          ctx.globalAlpha = 0.9;
          ctx.fillText(cap, x, h - 3);
          if (i > 0) {
            ctx.fillStyle = titleColor;
            ctx.globalAlpha = 0.12;
            ctx.fillRect(x - 4, 0, 1, h - 4);
          }
        }
      }
      ctx.globalAlpha = 1;

      if (styleMode === "bars") {
        for (let i = 0; i < ACTIVITY_BUCKETS; i += 1) {
          const v = points[i] ?? 0;
          const barH = Math.max(1.5, (v / maxVal) * (baseH - 4));
          const isHot = hoverIndex === i;
          ctx.fillStyle = isHot ? titleColor : waveColor;
          ctx.globalAlpha = isHot
            ? 1
            : 0.25 + (0.7 * i) / (ACTIVITY_BUCKETS - 1);
          ctx.beginPath();
          const rx = i * stepW + stepW * 0.2;
          const ry = baseH - barH;
          const rw = Math.max(1.5, stepW * 0.6);
          const rad = Math.min(3, stepW * 0.25);
          if (typeof ctx.roundRect === "function") {
            ctx.roundRect(rx, ry, rw, barH, rad);
          } else {
            ctx.rect(rx, ry, rw, barH);
          }
          ctx.fill();
        }
        ctx.globalAlpha = 1;
        return;
      }

      if (hoverIndex >= 0) {
        ctx.fillStyle = titleColor;
        ctx.globalAlpha = 0.1;
        ctx.fillRect(hoverIndex * stepW, 0, stepW, baseH);
      }

      for (let layer = 0; layer < 9; layer += 1) {
        const z = layer / 8;
        ctx.beginPath();
        for (let x = 0; x <= w; x += 2) {
          const interp = interpolateValue(x / stepW - 0.5, points);
          const amp = (0.03 + (0.97 * interp) / maxVal) * (mid - 3);
          const y =
            mid +
            amp *
              (1 - z * 0.84) *
              Math.sin(x * 0.16 + z * 1.5 - t * 0.35);
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = waveColor;
        ctx.globalAlpha = 0.82 * (1 - z * 0.72);
        ctx.lineWidth = layer === 0 ? 1.15 : 0.75;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    },
    [
      points,
      maxVal,
      styleMode,
      hoverIndex,
      waveProbeRef,
      faintProbeRef,
      accentProbeRef,
    ],
  );

  return (
    <div
      className={className}
      tabIndex={0}
      role="img"
      aria-label={`${total} ${total === 1 ? "message" : "messages"} in the last 42 hours`}
      onPointerMove={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        if (rect.width <= 0) return;
        const idx = Math.max(
          0,
          Math.min(
            ACTIVITY_BUCKETS - 1,
            Math.floor(
              ((e.clientX - rect.left) / rect.width) * ACTIVITY_BUCKETS,
            ),
          ),
        );
        onHoverIndex(idx);
      }}
      onPointerLeave={() => onHoverIndex(-1)}
      onBlur={() => onHoverIndex(-1)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          onHoverIndex(
            Math.max(
              0,
              (hoverIndex < 0 ? ACTIVITY_BUCKETS - 1 : hoverIndex) - 1,
            ),
          );
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          onHoverIndex(
            Math.min(ACTIVITY_BUCKETS - 1, (hoverIndex < 0 ? 0 : hoverIndex) + 1),
          );
        }
      }}
      onClick={onSelectNow}
    >
      <LineFigure className={className} draw={draw} />
    </div>
  );
}
