import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Maximize2, Minimize2, RotateCcw } from "lucide-react";
import { drawingAsText } from "../drawingStory";
import { Hairlines } from "./Hairlines";
import { ProcessWindow, type Spot } from "./ProcessWindow";
import { Says } from "./Says";
import { Screens } from "./Screens";
import { frontOf, Sheets, type Lie } from "./Sheets";
import { Slider } from "./Slider";
import { StoryChoice } from "./StoryChoice";
import { useOverview } from "./state";
import { restOf, type Process } from "./story";
import { rememberOpening, TIGHT, useOpening } from "./useOpening";
import { Wires, type WiresHandle } from "./Wires";

const GLIDES = 760;
/** What a sheet measures before it is scaled. On a phone it is slimmer, with its parts in pairs, so that one can still read them. */
const SHEET = [780, 236] as const, PAIRED = [480, 236] as const;

/** The window with the drawing: the way of a message through Lens and Nexus, to look at and to play. */
export function Drawing() {
  const { state, plan, sheets, dispatch } = useOverview(), { at, playing, inside, opening, large, follows, missing } = state;
  const pane = useRef<HTMLDivElement>(null), stage = useRef<HTMLDivElement>(null), space = useRef<HTMLDivElement>(null), chat = useRef<HTMLDivElement>(null), terminal = useRef<HTMLDivElement>(null), wires = useRef<WiresHandle>(null), spot = useRef<Spot | null>(null), closer = useRef<(() => void) | null>(null);
  const [size, setSize] = useState({ pane: 0, width: 0, height: 0 }), slim = size.pane <= 640, pairs = size.pane <= 480, sheet = pairs ? PAIRED : SHEET, front = frontOf(plan.steps[at], missing, opening);
  useLayoutEffect(() => {
    const read = () => { const next = { pane: pane.current!.clientWidth, width: space.current!.clientWidth, height: space.current!.clientHeight }; setSize(old => (old.pane === next.pane && old.width === next.width && old.height === next.height ? old : next)); };
    read();
    const watch = new ResizeObserver(read); watch.observe(pane.current!); watch.observe(space.current!);
    return () => watch.disconnect();
  }, []);

  const count = sheets.length, gap = pairs ? 140 : 228, whole = Math.max(0, Math.min(1.12, size.width / (pairs ? 505 : slim ? 785 : 775), size.height / (count * gap * .825 + 150))), small = size.pane > 640 ? .76 : .8;
  const opened = useCallback(() => dispatch({ type: "opened" }), [dispatch]), phase = useOpening(opening, whole, sheet, gap, small, { stage, chat, terminal, wires }, opened);
  const lie = useMemo<Lie>(() => ({
    scale: whole * (phase && phase.lie !== "whole" ? small : 1), gap: phase?.lie === "tight" ? TIGHT : gap, still: false, slow: phase !== null && phase.lie !== "tight",
    forward: whole ? Math.min(pairs ? size.height / (244 * whole) : whole < .66 ? 1.45 : 1.16, (size.width - (slim ? 6 : 26)) / (sheet[0] * whole)) : 1, room: pairs && whole ? size.height / whole : null,
  }), [whole, phase, small, gap, slim, pairs, size.width, size.height, sheet]);
  // Another size is taken over at once, without a glide.
  const drawn = useRef(size), still = drawn.current !== size || phase?.lie === "tight";
  useEffect(() => { drawn.current = size; }, [size]);

  const leant = useRef<Process | null | undefined>(undefined);
  useLayoutEffect(() => { if (leant.current !== front && !opening) wires.current?.follow(GLIDES); leant.current = front; }, [front, opening]);
  useEffect(() => { if (!opening) wires.current?.follow(phase === null && !still ? GLIDES : 0); }, [count]);
  useEffect(() => { if (opening) rememberOpening(); }, [opening]);

  // From step to step, as long as somebody can see it.
  useEffect(() => {
    if (!playing) return;
    let timer = 0;
    const start = () => { window.clearTimeout(timer); if (!document.hidden) timer = window.setTimeout(() => dispatch({ type: "tick" }), restOf(plan, at)); };
    start(); document.addEventListener("visibilitychange", start);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", start); };
  }, [playing, plan, at, dispatch]);
  useEffect(() => {
    if (!inside && !large) return;
    const key = (event: globalThis.KeyboardEvent) => { if (event.key !== "Escape" || event.defaultPrevented) return; event.preventDefault(); event.stopPropagation(); if (inside) closer.current?.(); else dispatch({ type: "large", large: false }); };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [inside, large, dispatch]);

  const last = plan.steps.length - 1, open = useCallback((place: Process, part?: string, back?: boolean) => dispatch({ type: "open", place, part, back }), [dispatch]);
  const keys = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement;
    if (event.key !== "Tab" && event.key !== "Shift" && event.key !== "Escape") dispatch({ type: "touch" });
    if (target.closest("input, pre") || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") { event.preventDefault(); dispatch({ type: "go", at: (at + (event.key === "ArrowRight" ? 1 : last)) % (last + 1) }); }
    if (event.key === " " && !target.closest("button, summary")) { event.preventDefault(); dispatch({ type: "play" }); }
  };
  return <div ref={pane} className="kbo-pane kbo-skin" role="group" aria-label="The way of a message" data-opening={opening || undefined} data-dark={phase?.dark || undefined} onKeyDown={keys} onPointerDown={event => { /* A press in the bar must not move what is pressed: there it counts when it has done something. */ if (!(event.target as Element).closest(".kbo-head") && pane.current!.contains(event.target as Node)) dispatch({ type: "touch" }); }}>
    <header className="kbo-head" data-asks={(!follows && !large) || undefined}><Hairlines height={56} count={11} amp={4.1} /><b>The way of a message</b>{!follows && !large && <button type="button" data-follow="" className="kbo-key" onClick={() => dispatch({ type: "follow" })}>Follow the text again</button>}
      <div><StoryChoice within={pane} /><button type="button" className="kbo-round" aria-label="Show the opening again" title="Show the opening again" onClick={() => dispatch({ type: "again" })}><RotateCcw size={16} /></button>
        <button type="button" className="kbo-round" aria-label={large ? "Make it small again" : "Make it large"} title={large ? "Make it small again" : "Make it large"} aria-pressed={large} onClick={() => dispatch({ type: "large", large: !large })}>{large ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button></div></header>
    <div ref={stage} className="kbo-stage" data-missing={missing ? "" : undefined} data-stands={phase ? `${phase.stands[0] ? "chat " : ""}${phase.stands[1] ? "term" : ""}` : undefined}>
      <Screens chat={chat} terminal={terminal} />
      <div ref={space} className="kbo-space"><Sheets lie={still ? { ...lie, still } : lie} open={open} /></div>
      <Wires ref={wires} stage={stage} front={front} scale={whole} wide={!slim} pairs={pairs} />
      <Says /><Slider />
    </div>
    {inside && <ProcessWindow inside={inside} pane={pane} spot={spot} closer={closer} />}
    <DrawingInWords />
  </div>;
}

/** For whoever cannot see it. */
const TEXT = drawingAsText();
const DrawingInWords = () => <div className="kbo-words">{TEXT.split("\n").filter(Boolean).map((line, index) => <p key={index}>{line.replace(/^(#+|-) /, "")}</p>)}</div>;
