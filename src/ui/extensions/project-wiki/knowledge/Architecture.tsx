import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Bell, Bot, Box, Clock, Cloud, Code, Database, DoorOpen, FileText, Hexagon, KeyRound, Layers, List, Monitor, Package, Pause, Play, Plug, RadioTower, Repeat, ShieldCheck, Smartphone, Split, SquareTerminal, User, Waypoints, type LucideIcon } from "lucide-react";
import { ElectronMark } from "./ElectronMark";
import { ProductMark } from "./marks";
import { travel, usePlaysInView, wait, wantsStill } from "./playing";

const SIGNS = { window: Monitor, program: Box, old: SquareTerminal, plug: Plug, agent: Bot, door: DoorOpen, store: Database, record: FileText, phone: Smartphone, far: Cloud, relay: RadioTower, person: User, code: Code, parcel: Package, loop: Repeat, check: ShieldCheck, core: Hexagon, key: KeyRound, split: Split, list: List, bell: Bell, clock: Clock, way: Waypoints, layers: Layers } satisfies Record<string, LucideIcon>;
const MARKS = { nexus: <ProductMark of="nexus" kind="small" />, electron: <ElectronMark size={16} /> };
/** What a colour stands for. Without one a part belongs to the product the page is about. */
export type Tone = "nexus" | "yours" | "agent" | "plugin" | "kept" | "check" | "outside";
const TONES: Readonly<Record<Tone, string>> = { nexus: "Nexus", yours: "You and your programs", agent: "Agents", plugin: "Plugins", kept: "What is kept", check: "Checks", outside: "Outside this computer" };
type Point = readonly [number, number];
type Side = "l" | "r" | "t" | "b";
/** `x` and `w` in percent, `y` and `h` in pixels. */
export type Part = Readonly<{ name: string; note?: string; sign: keyof typeof SIGNS | keyof typeof MARKS; tone?: Tone; x: number; y: number; w: number; h: number; holds?: readonly string[]; dashed?: boolean; /** The one the drawing is about. */ main?: boolean; says: string }>;
export type Line = Readonly<{ from: string; to: string; word?: string; sides: `${Side}${Side}`; bend?: number; out?: number | Point; in?: number | Point; wordAt?: readonly [number, number]; dashed?: boolean }>;
/** Part, what it does, and what travels there. */
export type Way = Readonly<{ name: string; steps: readonly (readonly [part: string, does: string, carries: string])[]; also?: string }>;
export type ArchitectureDrawing = Readonly<{ of: string; height: number; zones: readonly Readonly<{ name: string; x: number; y: number; w: number; h: number }>[]; parts: Readonly<Record<string, Part>>; lines: readonly Line[]; ways: readonly Way[] }>;

function pointsOf({ parts }: ArchitectureDrawing, line: Line): Point[] {
  const end = (part: Part, side: string, shift: number | Point = 0): Point => {
    const upright = side === "t" || side === "b", [x, y] = typeof shift === "number" ? (upright ? [shift, 0] : [0, shift]) : shift;
    return side === "l" ? [part.x + x, part.y + part.h / 2 + y] : side === "r" ? [part.x + part.w + x, part.y + part.h / 2 + y]
      : [part.x + part.w / 2 + x, (side === "t" ? part.y : part.y + part.h) + y];
  };
  const a = end(parts[line.from], line.sides[0], line.out), b = end(parts[line.to], line.sides[1], line.in);
  const upright = (side: string) => side === "t" || side === "b";
  if (upright(line.sides[0]) && upright(line.sides[1])) { const y = line.bend ?? (a[1] + b[1]) / 2; return [a, [a[0], y], [b[0], y], b]; }
  if (upright(line.sides[0]) !== upright(line.sides[1])) return [a, upright(line.sides[0]) ? [a[0], b[1]] : [b[0], a[1]], b];
  const x = line.bend ?? (a[0] + b[0]) / 2;
  return [a, [x, a[1]], [x, b[1]], b];
}

const NO_STEPS: Way["steps"] = [];

/** An architecture that shows its own ways: the lines flow, a packet travels, and the text keeps pace. It plays three rounds in view and rests then. */
export function Architecture({ drawing, more }: { drawing: ArchitectureDrawing; /** What else there is to a part, below its words. */ more?(part: string): ReactNode }) {
  const { parts, lines, ways } = drawing;
  const box = useRef<HTMLDivElement>(null), packet = useRef<HTMLSpanElement>(null), touched = useRef(false);
  const [way, setWay] = useState(0), [part, setPart] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false), [step, setStep] = useState(-1);
  const routes = useMemo(() => lines.map(line => pointsOf(drawing, line)), [drawing, lines]);
  const quiet = part !== null, steps = (ways[way]?.steps ?? NO_STEPS);

  useEffect(() => {
    if (!playing) return;
    let on = true;
    const between = (from: string, to: string): Point[] | null => {
      const there = lines.findIndex(line => line.from === from && line.to === to), back = lines.findIndex(line => line.from === to && line.to === from);
      return there >= 0 ? routes[there] : back >= 0 ? [...routes[back]].reverse() : null;
    };
    void (async () => {
      for (let round = 0; round < 3; round += 1) for (let at = 0; at < steps.length; at += 1) {
        const [id, , carries] = steps[at], path = at ? between(steps[at - 1][0], id) : null, wide = box.current?.clientWidth ?? 0;
        if (path && packet.current) {
          setStep(-1);
          packet.current.textContent = carries;
          packet.current.dataset.tone = parts[steps[at - 1][0]].tone ?? "";
          const real = path.map(([x, y]) => [x * wide / 100, y] as const);
          const long = real.reduce((sum, [x, y], index) => (index ? sum + Math.hypot(x - real[index - 1][0], y - real[index - 1][1]) : 0), 0);
          // A part that stands on another hands over without a way.
          if (long > 2) await travel(packet.current, real, Math.max(420, Math.min(1150, long * 4)));
        }
        if (!on) return;
        if (packet.current) packet.current.hidden = true;
        setStep(at);
        await wait(at === steps.length - 1 ? 1700 : 950);
        if (!on) return;
      }
      setPlaying(false);
    })();
    const moving = packet.current;
    return () => { on = false; moving?.getAnimations?.().forEach(one => one.cancel()); if (moving) moving.hidden = true; setStep(-1); };
  }, [playing, steps, lines, parts, routes]);
  usePlaysInView(box, () => { if (!touched.current && !wantsStill()) setPlaying(true); }, () => setPlaying(false));

  const take = (next: { way?: number; part?: string | null }) => {
    touched.current = true;
    setPart(next.part ?? null);
    if (next.way !== undefined) setWay(next.way);
    setPlaying(next.way !== undefined && !wantsStill());
  };
  const hops = new Set(quiet ? [] : steps.slice(1).map(([id], at) => `${steps[at][0]}>${id}`));
  const lineState = ({ from, to }: Line) => part ? (from === part || to === part ? "on" : "quiet")
    : hops.has(`${from}>${to}`) || hops.has(`${to}>${from}`) ? "flows" : undefined;
  const beside = part ? new Set([part, ...lines.filter(line => line.from === part || line.to === part).flatMap(line => [line.from, line.to])]) : null;
  const tones = (Object.keys(TONES) as Tone[]).filter(tone => Object.values(parts).some(entry => entry.tone === tone));
  return (
    <figure className="kb-arch" data-playing={playing || undefined}>
      <div className="kb-arch-scroll"><div className="kb-arch-box" ref={box} style={{ blockSize: drawing.height }}>
        {drawing.zones.map(zone => <div key={zone.name} className="kb-arch-zone" style={{ insetInlineStart: `${zone.x}%`, insetBlockStart: zone.y, inlineSize: `${zone.w}%`, blockSize: zone.h }}>{zone.name}</div>)}
        <svg viewBox={`0 0 100 ${drawing.height}`} preserveAspectRatio="none" aria-hidden="true">{lines.map((line, index) => (
          <path key={index} d={`M${routes[index].map(point => point.join(" ")).join("L")}`} data-tone={parts[line.from].tone} data-state={lineState(line)} data-dashed={line.dashed || undefined} vectorEffect="non-scaling-stroke" />))}</svg>
        {lines.flatMap((line, index) => {
          if (lineState(line) !== "flows") return [];
          const back = !hops.has(`${line.from}>${line.to}`), way_ = back ? [...routes[index]].reverse() : routes[index], tone = parts[back ? line.to : line.from].tone;
          return way_.slice(1).map((to, at) => {
            const from = way_[at], flat = Math.abs(from[1] - to[1]) < .5, long = flat ? Math.abs(to[0] - from[0]) : Math.abs(to[1] - from[1]);
            if (long < .05) return null;
            return <i key={`${index}/${at}`} className="kb-arch-flow" data-flat={flat || undefined} data-back={(flat ? to[0] < from[0] : to[1] < from[1]) || undefined} data-tone={tone}
              style={{ insetInlineStart: `${Math.min(from[0], to[0])}%`, insetBlockStart: Math.min(from[1], to[1]), [flat ? "inlineSize" : "blockSize"]: flat ? `${long}%` : long } as CSSProperties}><u /></i>;
          });
        })}
        {lines.map((line, index) => {
          if (!line.word) return null;
          const [, b, c] = routes[index], [x, y] = line.wordAt ?? [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2];
          return <span key={index} className="kb-arch-word" data-state={lineState(line)} style={{ insetInlineStart: `${x}%`, insetBlockStart: y }}>{line.word}</span>;
        })}
        {Object.entries(parts).map(([id, entry]) => {
          const Sign = entry.sign in SIGNS ? SIGNS[entry.sign as keyof typeof SIGNS] : null;
          return <button key={id} type="button" className="kb-arch-part" data-tone={entry.tone} data-kept={entry.tone === "kept" || undefined} data-dashed={entry.dashed || undefined} data-main={entry.main || undefined}
            data-state={beside && !beside.has(id) ? "quiet" : undefined} data-lit={(playing && step >= 0 && steps[step][0] === id) || undefined} aria-pressed={part === id} aria-label={entry.name}
            style={{ insetInlineStart: `${entry.x}%`, insetBlockStart: entry.y, inlineSize: `${entry.w}%`, blockSize: entry.h }} onClick={() => take({ part: part === id ? null : id })}>
            <b>{Sign ? <Sign size={15} strokeWidth={1.7} aria-hidden="true" /> : MARKS[entry.sign as keyof typeof MARKS]}{entry.name}</b>{entry.note && <small>{entry.note}</small>}{entry.holds && <span>{entry.holds.map(word => <i key={word}>{word}</i>)}</span>}
          </button>;
        })}
        <span className="kb-packet" ref={packet} hidden aria-hidden="true" />
      </div></div>
      <div className="kb-arch-key"><span><i />{drawing.of}</span>{tones.map(tone => <span key={tone} data-tone={tone}><i />{TONES[tone]}</span>)}</div>
      {ways.length > 0 && <div className="kb-arch-ways">
        <button type="button" className="kb-arch-run" aria-label={playing ? "Pause" : "Play"} onClick={() => { if (playing) { touched.current = true; setPlaying(false); } else take({ way }); }}>{playing ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}</button>
        {ways.map((entry, index) => <button key={entry.name} type="button" aria-pressed={!quiet && index === way} onClick={() => take({ way: index })}>{entry.name}</button>)}
      </div>}
      {(part || steps.length > 0) && <figcaption aria-live="polite">
        {part ? <><p><b>{parts[part].name}.</b> {parts[part].says}</p>{more?.(part)}</>
          : <><ol>{steps.map(([id, does], index) => <li key={index} data-now={(playing && index === step) || undefined}><b>{parts[id].name}</b> {does}</li>)}</ol>{ways[way]?.also && <p>{ways[way].also}</p>}</>}
      </figcaption>}
    </figure>
  );
}
