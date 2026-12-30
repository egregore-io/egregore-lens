// Two weeks as hills: one line a day from midnight to midnight, as high as
// things happened, today in front and ending now.
import { useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { between, dayTitle, type ChangeDay } from "./changes";

const WIDE = 1000, POINTS = 120;
/** Where the line of a day stands, from the top. */
const ground = (day: number, last: number) => 300 + 600 * (day / last) ** 1.15;

type Ridge = { day: number; whole: boolean; near: number; line: string; shape: string };

function ridges(days: readonly ChangeDay[], now: number): Ridge[] {
  const last = days.length - 1, high = Math.max(1, ...days.flatMap(day => day.hours));
  const first = days.findIndex(day => day.known);
  const clock = new Date(now), passed = (clock.getHours() + clock.getMinutes() / 60) / 24;
  const all: Ridge[] = [];
  // Between two days lies one more, fainter line; the eye follows the change.
  for (let step = Math.max(0, first) * 2; step <= last * 2; step++) {
    const day = step / 2, i = Math.floor(day), part = day - i, near = day / last;
    const own = days[i].hours, next = days[Math.min(last, i + 1)].hours;
    const height = (x: number) => {
      const place = x / WIDE * 24 - .5;
      return ground(day, last) - Math.sqrt(Math.max(0, between(own, place) * (1 - part) + between(next, place) * part) / high) * (200 + 160 * near);
    };
    const until = step === last * 2 ? Math.max(8, passed * WIDE) : WIDE;
    let line = "";
    for (let k = 0; k <= POINTS; k++) {
      const x = until * k / POINTS;
      line += `${k ? "L" : "M"}${x.toFixed(1)} ${height(x).toFixed(1)}`;
    }
    all.push({ day: i, whole: !part, near, line, shape: `${line}L${until.toFixed(1)} ${WIDE}L0 ${WIDE}Z` });
  }
  return all;
}

export function Hills({ days, now, day, choose, label }: {
  days: readonly ChangeDay[]; now: number; day: number; choose(day: number): void; label: string;
}) {
  const fade = useId();
  const last = days.length - 1;
  const minute = Math.floor(now / 60_000);
  const lines = useMemo(() => ridges(days, minute * 60_000), [days, minute]);
  const [hot, setHot] = useState<{ day: number; x: number; y: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const first = Math.max(0, days.findIndex(each => each.known));
  const point = (event: PointerEvent) => {
    const area = box.current!.getBoundingClientRect(), y = event.clientY - area.top;
    let best = last;
    for (let i = first; i <= last; i++) {
      if (Math.abs(ground(i, last) / WIDE * area.height - 6 - y) < Math.abs(ground(best, last) / WIDE * area.height - 6 - y)) best = i;
    }
    setHot({ day: best, x: Math.max(120, Math.min(area.width - 120, event.clientX - area.left)), y: Math.max(40, y - 12) });
  };
  const key = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    choose(Math.max(first, Math.min(last, day + step)));
  };
  const end = lines.at(-1)?.line.match(/L([\d.]+) ([\d.]+)$/);
  const total = (i: number) => `${days[i].rows.length} ${days[i].rows.length === 1 ? "change" : "changes"}`;
  return <div ref={box} className="od-hills" role="slider" tabIndex={0} aria-label={label} aria-orientation="horizontal"
    aria-valuemin={first + 1} aria-valuemax={last + 1} aria-valuenow={day + 1} aria-valuetext={`${dayTitle(days[day].start, now)}, ${total(day)}`}
    onPointerMove={point} onPointerLeave={() => setHot(null)} onClick={() => hot && choose(hot.day)} onKeyDown={key}>
    <svg viewBox={`0 0 ${WIDE} ${WIDE}`} preserveAspectRatio="none" aria-hidden="true">
      <defs>{["day", "today"].map(name => <linearGradient key={name} id={fade + name} className="od-hill-ink" data-day={name} gradientUnits="userSpaceOnUse" x1="0" x2={WIDE} y1="0" y2="0">
        <stop offset="0" stopOpacity=".25" /><stop offset=".3" stopOpacity="1" /><stop offset="1" stopOpacity=".7" />
      </linearGradient>)}</defs>
      {lines.map(({ day: i, whole, near, line, shape }, k) => {
        const today = k === lines.length - 1, on = whole && !today && (hot?.day === i || day === i);
        return <g key={k} style={{ "--near": `${Math.round(near * 100)}%` } as CSSProperties}>
          <path className="od-hill-ground" d={shape} />
          <path className="od-hill" d={line} stroke={`url(#${fade}${today ? "today" : "day"})`} data-strong={on || today ? "" : undefined}
            opacity={on ? 1 : today ? .95 : whole ? .2 + .42 * near : .08 + .12 * near} />
        </g>;
      })}
    </svg>
    {end && <i className="od-hill-now" style={{ insetInlineStart: `${Number(end[1]) / 10}%`, insetBlockStart: `${Number(end[2]) / 10}%` }} aria-hidden="true" />}
    {hot && <span className="od-hill-tip" style={{ transform: `translate(${hot.x}px, ${hot.y}px) translate(-50%, -100%)` }}>{dayTitle(days[hot.day].start, now)}, {total(hot.day)}</span>}
  </div>;
}
