import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent, type RefObject } from "react";
import { Play, X } from "lucide-react";
import { AGENT_PROGRAMS } from "../agentPrograms";
import { colouredCode } from "../colouredCode";
import { wantsStill } from "../playing";
import { useOpenFile } from "./codeFolders";
import { ASIDE, boxesOf, CHART_WIDTH, litIn, MIDDLE, type Box } from "./flowChart";
import { Hairlines } from "./Hairlines";
import { PartIcon } from "./partIcons";
import { useOverview, type Inside } from "./state";
import { FAULTS, FLOW, PART_WORDS, PLACE_NAMES, sourceOf } from "./story";

const STRANDS = [-3, -2, -1, 0, 1, 2, 3];
const Bundle = ({ from: [x0, y0], to: [x1, y1], look, hit }: { from: readonly [number, number]; to: readonly [number, number]; look?: string; hit?: boolean }) => <g data-look={look} data-hit={hit ? "" : undefined}>
  {STRANDS.map(strand => { const o = strand * Math.min(3.1, (Math.abs(x1 - x0) + Math.abs(y1 - y0)) * .035); return <path key={strand} data-main={strand ? undefined : ""} d={x0 === x1 ? `M${x0} ${y0}C${x0 + o} ${y0 + (y1 - y0) * .35} ${x0 + o} ${y0 + (y1 - y0) * .65} ${x1} ${y1}` : `M${x0} ${y0}C${x0 + (x1 - x0) * .35} ${y0 + o} ${x0 + (x1 - x0) * .65} ${y0 + o} ${x1} ${y1}`} />; })}
  <path data-tip="" d={x0 === x1 ? `M${x1 - 4} ${y1 - 7}L${x1} ${y1 + 1}L${x1 + 4} ${y1 - 7}z` : `M${x1 - 7} ${y1 - 4}L${x1 + 1} ${y1}L${x1 - 7} ${y1 + 4}z`} />
</g>;
const Gem = () => <svg className="kbo-gem" viewBox="0 0 252 92" aria-hidden="true"><path data-foot="" d="M118 9Q126 5 134 9L240 43Q250 48 240 53L134 87Q126 91 118 87L12 53Q2 48 12 43Z" /><path data-face="" d="M118 5Q126 1 134 5L240 39Q250 44 240 49L134 83Q126 87 118 83L12 49Q2 44 12 39Z" /><path data-light="" d="M118 5Q126 1 134 5L240 39Q250 44 240 49" /></svg>;

/** What happens in one process, box by box, with every place where it can go another way. */
const Chart = memo(function Chart({ boxes, height, zoom, lit, hit, pick, good, agent, onPick, onFault }: { boxes: readonly Box[]; height: number; zoom: number; lit: number; hit: number; pick: number; good: boolean; agent: string; onPick(at: number): void; onFault(fault: string): void }) {
  return <div className="kbo-chart-in" style={{ blockSize: height, inlineSize: CHART_WIDTH, zoom }}>
    <svg className="kbo-links" width={CHART_WIDTH} height={height} aria-hidden="true">{boxes.map(({ node, y, half }, index) => { const before = boxes[index - 1]; return <g key={index}>
      {before && <Bundle from={[MIDDLE, before.y + before.half + (typeof before.node !== "string" && before.node.no ? 2 : 1)]} to={[MIDDLE, y - half - 3]} look={lit >= index ? "on" : undefined} />}
      {typeof node !== "string" && node.no && <Bundle from={[MIDDLE + 126, y]} to={[ASIDE - 88, y]} look={node.no.kind === "bad" ? "bad" : "back"} hit={index === hit} />}</g>; })}</svg>
    {boxes.map(({ node, y }, index) => typeof node === "string" ? <p key={index} className="kbo-end" style={{ insetInlineStart: MIDDLE, insetBlockStart: y }}>{node}</p> : <div key={index} role="group">
      <button type="button" className="kbo-box" data-kind={node.no ? "asks" : "does"} data-on={index === lit || undefined} aria-pressed={index === pick} style={{ insetInlineStart: MIDDLE, insetBlockStart: y }} onClick={() => onPick(index)}>{node.no ? <Gem /> : <PartIcon of={node.part} agent={agent} />}<span>{node.text}</span></button>
      {node.no && <><small className="kbo-answer" style={{ insetInlineStart: MIDDLE + 16, insetBlockStart: y + 61 }}>{node.yes}</small><small className="kbo-answer" style={{ insetInlineStart: MIDDLE + 150, insetBlockStart: y - 15 }}>{node.no.out}</small>
        {node.no.fail && FAULTS[node.no.fail] ? <button type="button" className="kbo-aside" data-mood={node.no.kind === "bad" ? "bad" : "back"} data-hit={index === hit ? (good ? "good" : "bad") : undefined} title="Play this" style={{ insetInlineStart: ASIDE, insetBlockStart: y }} onClick={() => onFault(node.no!.fail!)}><b>{node.no.to}<Play size={11} fill="currentColor" aria-hidden="true" /></b><small>{node.no.note}</small></button>
          : <div className="kbo-aside" data-mood={node.no.kind === "bad" ? "bad" : "back"} style={{ insetInlineStart: ASIDE, insetBlockStart: y }}><b>{node.no.to}</b><small>{node.no.note}</small></div>}</>}
    </div>)}
  </div>;
});

function Source({ id }: { id: string }) {
  const { file, code, exact } = sourceOf(id), open = useOpenFile(file), cut = file ? file.lastIndexOf("/") : -1;
  return <>{(file || code) && <figure className="kbo-code">{file && <figcaption><span><b>{file.slice(cut + 1)}</b><small>{file.slice(0, Math.max(0, cut))}</small></span>{open && <button type="button" onClick={open}>Open file</button>}</figcaption>}{code && <pre tabIndex={0}>{colouredCode("a.ts", code)}</pre>}</figure>}
    <details><summary>In detail</summary><p>{exact}</p></details></>;
}

export type Spot = { x: number; y: number };
/** The window of one process. It stays inside the drawing, can be moved, and gives the focus back when it closes. */
export function ProcessWindow({ inside, pane, spot, closer }: { inside: Inside; pane: RefObject<HTMLElement | null>; spot: MutableRefObject<Spot | null>; closer: MutableRefObject<(() => void) | null> }) {
  const { state: { at, agent, fault }, plan, dispatch } = useOverview();
  const box = useRef<HTMLDivElement>(null), shut = useRef<HTMLButtonElement>(null), chart = useRef<HTMLDivElement>(null), tell = useRef<HTMLDivElement>(null), grip = useRef<Spot | null>(null), asked = useRef<Element | null>(null), [zoom, setZoom] = useState(1);
  const { boxes, height } = useMemo(() => boxesOf(FLOW[inside.place][inside.direction]), [inside.place, inside.direction]), { lit, hit, pick } = litIn(inside, plan, at, fault), node = boxes[pick].node, part = typeof node === "string" ? "lens" : node.part;
  const program = AGENT_PROGRAMS.find(entry => entry.id === agent)!.name, words = PART_WORDS[part], name = inside.place === "agent" ? program : PLACE_NAMES[inside.place];

  const place = useCallback((next: Spot) => {
    const self = box.current, room = pane.current; if (!self || !room) return;
    spot.current = { x: Math.max(8, Math.min(room.clientWidth - self.offsetWidth - 8, next.x)), y: Math.max(8, Math.min(room.clientHeight - self.offsetHeight - 8, next.y)) };
    self.style.transform = `translate(${spot.current.x}px, ${spot.current.y}px)`;
  }, [pane, spot]);
  useLayoutEffect(() => {
    const self = box.current!, room = pane.current!, sheet = room.querySelector(`.kbo-plate[data-place="${inside.place}"]`);
    asked.current = document.activeElement;
    const settle = () => place(spot.current ?? { x: room.clientWidth, y: room.clientWidth > 640 ? 64 : 12 });
    settle();
    if (sheet && self.animate && !wantsStill()) { const a = sheet.getBoundingClientRect(), b = self.getBoundingClientRect(), { x, y } = spot.current!; self.animate([{ transform: `translate(${x + (a.left + a.right - b.left - b.right) / 2}px, ${y + (a.top + a.bottom - b.top - b.bottom) / 2}px) scale(.35)`, opacity: 0 }, { transform: `translate(${x}px, ${y}px)`, opacity: 1 }], { duration: 340, easing: "cubic-bezier(.2,0,0,1)" }); }
    shut.current!.focus({ preventScroll: true });
    const size = new ResizeObserver(() => { settle(); const wide = chart.current?.clientWidth; if (wide) setZoom(Math.max(.6, Math.min(1, (wide - 12) / CHART_WIDTH))); });
    size.observe(room); size.observe(chart.current!);
    return () => size.disconnect();
    // Only once, when it opens: later the message may lead it to another process.
  }, []);
  const close = useCallback(() => {
    dispatch({ type: "close" });
    const back = asked.current instanceof HTMLElement && asked.current.isConnected && pane.current?.contains(asked.current) ? asked.current : pane.current?.querySelector<HTMLElement>(`.kbo-plate[data-place="${inside.place}"] .kbo-tile`);
    back?.focus({ preventScroll: true });
  }, [dispatch, inside.place, pane]);
  useEffect(() => { closer.current = close; return () => { closer.current = null; }; }, [close, closer]);
  // What is lit comes into view.
  useEffect(() => { const view = chart.current; if (view && lit >= 0) view.scrollTo({ top: boxes[lit].y * zoom - view.clientHeight * .45, behavior: wantsStill() ? "auto" : "smooth" }); }, [lit, boxes, zoom]);
  useEffect(() => { tell.current?.scrollTo({ top: 0 }); }, [part, inside.place, inside.direction, pick]);

  const drag = {
    onPointerDown: (event: PointerEvent<HTMLElement>) => { if (event.button || (event.target as Element).closest("button")) return; grip.current = { x: event.clientX - spot.current!.x, y: event.clientY - spot.current!.y }; event.currentTarget.setPointerCapture(event.pointerId); },
    onPointerMove: (event: PointerEvent<HTMLElement>) => { if (grip.current) place({ x: event.clientX - grip.current.x, y: event.clientY - grip.current.y }); },
    onPointerUp: () => { grip.current = null; }, onPointerCancel: () => { grip.current = null; },
  };
  const onPick = useCallback((next: number) => dispatch({ type: "pick", pick: next }), [dispatch]), onFault = useCallback((next: string) => dispatch({ type: "fault", fault: next }), [dispatch]);
  return <div ref={box} className="kbo-window" role="dialog" aria-label={name} data-place={inside.place}>
    <header {...drag}><Hairlines height={58} count={11} amp={4.1} /><b>{name}</b>
      <div role="group" aria-label="Direction">{(["in", "back"] as const).map(way => <button key={way} type="button" aria-pressed={inside.direction === way} onClick={() => dispatch({ type: "turn", direction: way })}>{way === "in" ? "Your message" : "The answer"}</button>)}</div>
      <button ref={shut} type="button" className="kbo-round" aria-label="Close" onClick={close}><X size={18} /></button></header>
    <div className="kbo-window-in"><div ref={chart} className="kbo-chart"><Chart boxes={boxes} height={height} zoom={zoom} lit={lit} hit={hit} pick={pick} good={Boolean(fault && FAULTS[fault].good)} agent={agent} onPick={onPick} onFault={onFault} /></div>
      <div ref={tell} className="kbo-tell"><div className="kbo-tell-head"><i><PartIcon of={part} agent={agent} size={28} /></i><div><h4>{part === "program" ? program : words.name}</h4><p>{words.is}</p></div></div>
        <dl><div><dt>What it is for</dt><dd>{words.does}</dd></div><div><dt>Why it is there</dt><dd>{words.why}</dd></div></dl><Source key={part} id={part} /></div></div>
  </div>;
}
