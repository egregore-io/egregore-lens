// The dial of the big card. Every ring is a part of the project: outside the
// last 24 hours, then the agents, a stroke for each ticket on the way, and one
// for each page. Pointing at a ring says it in the middle, pressing opens its card.
import { memo, useEffect, useState, type CSSProperties, type PointerEvent, type ReactNode, type RefObject } from "react";
import { Identicon } from "@/ui/design/primitives";
import { useMovingBackgrounds } from "@/lib/lensTheme";
import { between } from "./changes";
import type { Part, Stage } from "./parts";

const SEATS = 8, TICKET_STROKES = 72, PAGE_STROKES = 90, HOUR_STROKES = 120, NOW_STROKES = 5;
const turn = (at: number, of: number) => (at / of - .25) * 2 * Math.PI;

export type DialAgent = { id: string; name: string; text: string; working: boolean };
export type DialRing = { key: string; count: number; tone?: string; stage?: Stage };
export type DialWords = Partial<Record<Part, readonly [value: ReactNode, words: string]>>;

function Stroke({ at, of, from, to, ...rest }: { at: number; of: number; from: number; to: number } & React.SVGProps<SVGLineElement>) {
  const a = turn(at + .5, of), x = Math.cos(a), y = Math.sin(a);
  const place = (r: number, v: number) => (500 + v * r).toFixed(1);
  return <line x1={place(from, x)} y1={place(from, y)} x2={place(to, x)} y2={place(to, y)} {...rest} />;
}

/** With more of them than strokes fit, the strokes stand for shares; the numbers stay exact. */
export function strokesOf(rings: readonly DialRing[], most: number) {
  const total = rings.reduce((sum, ring) => sum + ring.count, 0);
  return rings.flatMap(ring => Array.from({ length: total <= most ? ring.count : ring.count && Math.max(2, Math.round(ring.count / total * most)) }, () => ring));
}

/** Who works comes first. More than there are seats share the last one. */
export function seatsOf(agents: readonly DialAgent[]) {
  const ordered = [...agents].sort((a, b) => Number(b.working) - Number(a.working));
  const shown = ordered.length > SEATS ? ordered.slice(0, SEATS - 1) : ordered;
  return { shown, more: ordered.length - shown.length };
}

const FIGURE = Array.from({ length: 28 }, (_, line) => {
  const v = line / 27, q = 1 - v * .6, lean = .5 + v * 2.1;
  const points = Array.from({ length: 73 }, (_, i) => {
    const b = i * Math.PI / 36, m = q * (1 + .17 * Math.cos(3 * (b - lean)));
    return `${((Math.cos(b) * m * 1.12 + (v - .5) * .3) * 100).toFixed(1)} ${((Math.sin(b) * m + (v - .5) * .16) * 100).toFixed(1)}`;
  });
  return { d: `M${points.join("L")}Z`, opacity: (.08 + .42 * v ** 1.3) * .8 };
});

const Rings = memo(function Rings({ hours, hour, tickets, pages }: {
  hours: readonly number[]; hour: number; tickets: readonly DialRing[]; pages: readonly DialRing[];
}) {
  const high = Math.max(28, ...hours);
  const onTheWay = strokesOf(tickets, TICKET_STROKES), sheets = strokesOf(pages, PAGE_STROKES);
  return <svg className="od-rings" viewBox="0 0 1000 1000" fill="none" strokeLinecap="round" aria-hidden="true">
    <g data-ring="changes">{Array.from({ length: HOUR_STROKES }, (_, i) => {
      const height = Math.sqrt(Math.max(0, between(hours, i / HOUR_STROKES * 24 - .5)) / high) * 82;
      return <Stroke key={i} at={i} of={HOUR_STROKES} from={405} to={411 + height} data-on={Math.floor(i / HOUR_STROKES * 24) === hour ? "" : undefined}
        data-now={i >= HOUR_STROKES - NOW_STROKES ? "" : undefined} strokeWidth="4.5" style={{ "--late": `${Math.round(i / HOUR_STROKES * 100)}%` } as CSSProperties}
        opacity={(.4 + .55 * i / HOUR_STROKES).toFixed(2)} />;
    })}</g>
    <circle className="od-ring-line" cx="500" cy="500" r="345" strokeWidth="3" />
    <g data-ring="tickets">{onTheWay.map(({ stage }, i) => <Stroke key={i} at={i} of={onTheWay.length} from={258} to={284} data-stage={stage} strokeWidth="8" />)}</g>
    <g data-ring="pages">{sheets.map(({ tone }, i) => <Stroke key={i} at={i} of={sheets.length} from={208} to={226} strokeWidth="4.8"
      style={tone ? { "--tone": tone } as CSSProperties : undefined} />)}</g>
  </svg>;
});

const PLACES: readonly [Part, radius: number, width: number][] = [["changes", 447, 126], ["agents", 345, 80], ["tickets", 276, 57], ["pages", 219, 58]];

export function Dial({ root, now, hours, tickets, pages, agents, words, waiting, away, opened, open }: {
  /** The page. A card under the pointer lights its ring, and a ring its card. */
  root: RefObject<HTMLElement>; now: number;
  hours: readonly number[]; tickets: readonly DialRing[]; pages: readonly DialRing[]; agents: readonly DialAgent[];
  words: DialWords; waiting: number; away: boolean;
  /** The card that is open. Until another part is pointed at, the dial speaks of it. */
  opened: Part | null; open(part: Part): void;
}) {
  const [pointed, setHint] = useState<Part | null>(null);
  const hint = pointed ?? opened;
  const [agent, setAgent] = useState<DialAgent | null>(null);
  const [hour, setHour] = useState(-1);
  const moving = useMovingBackgrounds();
  useEffect(() => {
    const page = root.current;
    if (!page) return;
    const over = (event: Event) => setHint((event.target as Element).closest<HTMLElement>("[data-part]")?.dataset.part as Part | undefined ?? null);
    const out = () => setHint(null);
    page.addEventListener("pointerover", over);
    page.addEventListener("pointerleave", out);
    return () => { page.removeEventListener("pointerover", over); page.removeEventListener("pointerleave", out); };
  }, [root]);
  useEffect(() => {
    if (hint) root.current?.setAttribute("data-hint", hint);
    else root.current?.removeAttribute("data-hint");
  }, [hint, root]);
  const { shown, more } = seatsOf(agents);
  const seats = shown.length + Number(more > 0) + Number(waiting > 0);
  const seat = (at: number): CSSProperties => {
    const a = turn(at + .5, seats);
    return { insetInlineStart: `${(50 + Math.cos(a) * 34.5).toFixed(2)}%`, insetBlockStart: `${(50 + Math.sin(a) * 34.5).toFixed(2)}%` };
  };
  const overHours = (event: PointerEvent) => {
    const area = event.currentTarget.closest(".od-dial")!.getBoundingClientRect();
    const a = Math.atan2(event.clientY - area.top - area.height / 2, event.clientX - area.left - area.width / 2);
    setHour(Math.floor((a / (2 * Math.PI) + 1.25) % 1 * 24));
  };
  const from = (new Date(now).getHours() + hour + 1) % 24;
  const [value, text] = agent ? [agent.name, agent.text]
    : hour >= 0 ? [hours[hour], `${from}:00 to ${(from + 1) % 24}:00`]
      : words[hint ?? "tickets"] ?? words.tickets ?? ["", ""];
  return <div className="od-dial">
    <svg className="od-figure" data-still={moving ? undefined : ""} viewBox="-118 -118 236 236" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      {FIGURE.map(({ d, opacity }, i) => <path key={i} d={d} opacity={opacity.toFixed(3)} />)}
    </svg>
    <Rings hours={hours} hour={hour} tickets={tickets} pages={pages} />
    {/* By keyboard the same is reached with the key on each card. */}
    <svg className="od-places" viewBox="0 0 1000 1000" fill="none" aria-hidden="true">
      {PLACES.map(([part, radius, width]) => <circle key={part} data-part={part} cx="500" cy="500" r={radius} strokeWidth={width} onClick={() => open(part)}
        {...(part === "changes" && { onPointerMove: overHours, onPointerLeave: () => setHour(-1) })} />)}
    </svg>
    <div className="od-dial-middle" data-words={agent ? "" : undefined}><b>{value}</b><span>{text}</span></div>
    {shown.map((each, i) => <button key={each.id} type="button" className="od-seat" data-part="agents" data-working={each.working ? "" : undefined} style={seat(i)}
      aria-label={[each.name, each.text].filter(Boolean).join(": ")} onClick={() => open("agents")}
      onPointerEnter={() => setAgent(each)} onPointerLeave={() => setAgent(null)} onFocus={() => setAgent(each)} onBlur={() => setAgent(null)}>
      <Identicon seed={each.name} />
    </button>)}
    {more > 0 && <button type="button" className="od-seat od-seat-more" data-part="agents" style={seat(shown.length)} aria-label={`${more} more agents`} onClick={() => open("agents")}>+{more}</button>}
    {waiting > 0 && <button type="button" className="od-seat od-seat-needs" data-part="needs" data-away={away ? "" : undefined} style={seat(seats - 1)}
      aria-label={waiting === 1 ? "One thing needs you" : `${waiting} things need you`} onClick={() => open("needs")}>{waiting}</button>}
  </div>;
}
