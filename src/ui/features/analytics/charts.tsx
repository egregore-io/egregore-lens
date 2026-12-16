import { useEffect, useId, useRef, useState, type CSSProperties } from "react";

/** Token series, always in this order (never cycled): input, output, cache read, cache write. */
export const TOKEN_SERIES = [
  { key: "input", name: "Input", color: "var(--lens-chart-1)" },
  { key: "output", name: "Output", color: "var(--lens-chart-2)" },
  { key: "cacheRead", name: "Cache read", color: "var(--lens-chart-3)" },
  { key: "cacheWrite", name: "Cache write", color: "var(--lens-chart-4)" },
] as const;

export const SERIES_COLORS = [
  "var(--lens-chart-1)",
  "var(--lens-chart-2)",
  "var(--lens-chart-3)",
  "var(--lens-chart-4)",
  "var(--lens-chart-5)",
];

export function Legend({ items }: { items: ReadonlyArray<{ name: string; color: string }> }) {
  return (
    <div className="lens-an-legend">
      {items.map((item) => (
        <span key={item.name} className="lens-an-key" style={{ "--an-key": item.color } as CSSProperties}>
          {item.name}
        </span>
      ))}
    </div>
  );
}

function useWidth<T extends HTMLElement>(fallback: number) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      if (w > 0) setWidth(w);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

function roundTop(x: number, y: number, w: number, h: number, r: number): string {
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

export type ColumnRow = {
  label: string;
  values: number[];
  title: string;
  /** The current, unfinished bucket: drawn hatched. */
  partial?: boolean;
};

/**
 * Stacked (or single-series) columns with a three-tick y axis. Each column
 * carries a native tooltip with its exact figures.
 */
export function StackedColumns({
  rows,
  colors,
  height = 168,
  yFormat,
  label,
  maxColumnWidth = 48,
}: {
  rows: ColumnRow[];
  colors: string[];
  height?: number;
  yFormat: (v: number) => string;
  label: string;
  maxColumnWidth?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>(600);
  const hatchId = useId().replace(/:/g, "");
  const W = Math.max(160, width);
  const H = height;
  const padL = 44;
  const padB = 22;
  const padT = 8;
  const totals = rows.map((r) => r.values.reduce((a, b) => a + (b || 0), 0));
  const max = niceMax(Math.max(0, ...totals) * 1.04);
  const ticks = [0, max / 2, max];
  const iw = W - padL - 4;
  const ih = H - padB - padT;
  const band = rows.length ? iw / rows.length : iw;
  const bw = Math.min(maxColumnWidth, band * 0.58);
  const labelEvery = rows.length > 14 ? Math.ceil(rows.length / 10) : 1;
  return (
    <div ref={ref} className="lens-an-chart">
      <svg width={W} height={H} role="img" aria-label={label}>
        <defs>
          <pattern id={hatchId} width="5" height="5" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
            <rect width="2" height="5" style={{ fill: "var(--lens-bg-primary)" }} />
          </pattern>
        </defs>
        {ticks.map((t) => {
          const y = padT + ih - (t / max) * ih;
          return (
            <g key={t}>
              <line x1={padL} x2={W - 4} y1={y} y2={y} className="lens-an-grid" />
              <text x={padL - 8} y={y + 4} textAnchor="end" className="lens-an-axis">
                {yFormat(t)}
              </text>
            </g>
          );
        })}
        {rows.map((row, i) => {
          const x = padL + i * band + (band - bw) / 2;
          let y = padT + ih;
          const segs = row.values.map((v, k) => ({ v, k })).filter((o) => o.v > 0);
          return (
            <g key={i} data-testid="an-column" data-partial={row.partial ? "true" : undefined}>
              <title>{row.title}</title>
              <rect x={padL + i * band} y={padT} width={band} height={ih} className="lens-an-hit" />
              {segs.map((o, j) => {
                const h = Math.max(1, (o.v / max) * ih);
                const top = j === segs.length - 1;
                const gap = j > 0 ? 2 : 0;
                const hh = Math.max(1, h - gap);
                y -= h;
                const color = colors[o.k] ?? colors[0];
                return (
                  <g key={o.k}>
                    {top ? (
                      <path d={roundTop(x, y + gap, bw, hh, Math.min(4, hh))} style={{ fill: color }} />
                    ) : (
                      <rect x={x} y={y + gap} width={bw} height={hh} style={{ fill: color }} />
                    )}
                    {row.partial ? (
                      <rect x={x} y={y + gap} width={bw} height={hh} fill={`url(#${hatchId})`} opacity={0.55} />
                    ) : null}
                  </g>
                );
              })}
              {i % labelEvery === 0 ? (
                <text x={x + bw / 2} y={H - 6} textAnchor="middle" className="lens-an-axis">
                  {row.label}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** De-emphasised line with the latest point in the accent series colour. */
export function Sparkline({
  values,
  width = 84,
  height = 22,
  color = "var(--lens-text-muted)",
  label,
}: {
  values: number[];
  width?: number;
  height?: number;
  color?: string;
  label?: string;
}) {
  if (values.length < 2) return <span className="lens-an-spark-empty" aria-hidden="true" />;
  const max = Math.max(...values) || 1;
  const step = width / (values.length - 1);
  const pts = values.map((v, i) => [i * step, height - 3 - (v / max) * (height - 6)] as const);
  const d = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join("");
  const last = pts[pts.length - 1];
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      className="lens-an-spark"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-points={values.join(",")}
    >
      <path d={d} fill="none" style={{ stroke: color }} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={last[0]} cy={last[1]} r={3} className="lens-an-spark-dot" />
    </svg>
  );
}

/** A proportional bar made of parts (2px surface gaps), e.g. tokens by type. */
export function SegmentBar({
  parts,
  widthPct = 100,
  height = 6,
}: {
  parts: Array<{ value: number; color: string; title?: string }>;
  widthPct?: number;
  height?: number;
}) {
  const visible = parts.filter((p) => p.value > 0);
  return (
    <div className="lens-an-segbar" style={{ width: `${Math.max(2, widthPct)}%`, height }}>
      {visible.map((p, i) => (
        <i key={i} title={p.title} style={{ flex: `${p.value} 1 0`, background: p.color }} />
      ))}
    </div>
  );
}
