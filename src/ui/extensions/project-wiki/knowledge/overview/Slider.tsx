import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { AGENT_PROGRAMS } from "../agentPrograms";
import { Hairlines } from "./Hairlines";
import { useOverview } from "./state";
import { FAR, FAULTS, isBack, PART_WORDS, PHONE, PLACE_NAMES, placeOf, placeOfStep, questionOf, runsOf } from "./story";

/** The way from left to right, with the processes it passes and the decisions on it. */
export function Slider() {
  const { state: { way, at, agent, fault, missing, playing }, plan, dispatch } = useOverview();
  const track = useRef<HTMLDivElement>(null), drags = useRef(false), [tip, setTip] = useState<number | null>(null), [width, setWidth] = useState(0);
  const { steps } = plan, last = steps.length - 1, runs = useMemo(() => runsOf(steps), [steps]), along = (index: number) => index / last * 100, step = steps[at], ended = step.refused || step.over, wrong = fault ? FAULTS[fault] : null;
  const nameOf = (index: number) => { const { id, refused, over } = steps[index]; return refused || over ? wrong!.name : id === "program" ? AGENT_PROGRAMS.find(entry => entry.id === agent)!.name : PART_WORDS[id].name; };
  useLayoutEffect(() => {
    const box = track.current; if (!box) return;
    setWidth(box.clientWidth);
    const size = new ResizeObserver(() => setWidth(box.clientWidth)); size.observe(box);
    return () => size.disconnect();
  }, []);
  /* Names that would lie over each other give way, first to the one the message is in. */
  const names = useRef<HTMLDivElement>(null), here = runs.findIndex(run => at >= run.from && at <= run.to);
  useLayoutEffect(() => {
    const spans = [...names.current?.children ?? []] as HTMLElement[], wide = spans.map(span => (span.firstElementChild as HTMLElement).offsetWidth / 2 + 9);
    const reach = runs.map((run, index) => { const middle = (run.from + run.to) / 2 / last * width; return [middle - wide[index], middle + wide[index]] as const; }), keep = here >= 0 ? [here] : [];
    runs.forEach((_, index) => { if (index !== here && keep.every(other => reach[index][1] <= reach[other][0] || reach[index][0] >= reach[other][1])) keep.push(index); });
    spans.forEach((span, index) => { span.toggleAttribute("data-gone", !keep.includes(index)); });
  }, [runs, here, width, last]);
  const colours = useId();
  const stepAt = (event: PointerEvent) => { const box = track.current!.getBoundingClientRect(); return Math.max(0, Math.min(last, Math.round((event.clientX - box.left) / (box.width || 1) * last))); };
  const go = (next: number) => dispatch({ type: "go", at: next });
  const keys = (event: KeyboardEvent) => {
    const next = event.key === "Home" ? 0 : event.key === "End" ? last : event.key === "ArrowRight" || event.key === "ArrowUp" ? Math.min(last, at + 1) : event.key === "ArrowLeft" || event.key === "ArrowDown" ? Math.max(0, at - 1) : null;
    if (next === null) return;
    event.preventDefault(); event.stopPropagation(); go(next);
  };
  return <div className="kbo-flow" data-missing={missing ? "" : undefined} {...(missing ? { inert: "" } : {})}>
    <div className="kbo-keys"><button type="button" className="kbo-key" aria-label="One step back" onClick={() => go((at + last) % (last + 1))}><ChevronLeft size={16} /></button>
      <button type="button" className="kbo-key" data-play="" aria-label={playing ? "Pause" : "Play"} onClick={() => dispatch({ type: "play" })}>{playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}</button>
      <button type="button" className="kbo-key" aria-label="Next step" onClick={() => go((at + 1) % (last + 1))}><ChevronRight size={16} /></button></div>
    <div ref={track} className="kbo-track" role="slider" tabIndex={0} aria-label="The way of the message" aria-valuemin={1} aria-valuemax={last + 1} aria-valuenow={at + 1} aria-valuetext={nameOf(at)} data-place={placeOf(step.id)} data-bad={ended && !wrong!.good ? "" : undefined}
      style={{ "--along": `${along(at)}%`, "--rest": `${100 - along(at)}%` } as CSSProperties} onKeyDown={keys}
      onPointerDown={event => { drags.current = true; event.currentTarget.setPointerCapture(event.pointerId); go(stepAt(event)); }} onPointerMove={event => { const next = stepAt(event); setTip(next); if (drags.current && next !== at) go(next); }}
      onPointerUp={() => { drags.current = false; }} onPointerCancel={() => { drags.current = false; }} onPointerLeave={() => setTip(null)}>
      <svg className="kbo-colours" aria-hidden="true"><linearGradient id={colours}>{runs.map((run, index) => <Fragment key={index}><stop offset={`${along(run.from)}%`} data-place={run.place} /><stop offset={`${along(run.to)}%`} data-place={run.place} /></Fragment>)}</linearGradient></svg>
      <div className="kbo-way" data-rest=""><Hairlines height={40} count={9} amp={2.6} shift={.2} colour={`url(#${colours})`} /></div>
      <div className="kbo-past"><div><div className="kbo-way"><Hairlines height={40} count={9} amp={2.6} shift={.2} colour={`url(#${colours})`} /></div></div></div>
      <div ref={names} className="kbo-names">{runs.map((run, index) => <span key={index} data-place={run.place} data-on={index === here || undefined} style={{ insetInlineStart: `${along((run.from + run.to) / 2)}%` }}><b>{run.place === "lens" ? (way === PHONE ? "Your phone" : way === FAR ? "Other computer" : "Lens") : PLACE_NAMES[run.place]}</b></span>)}</div>
      {steps.map((entry, index) => <i key={index} data-place={placeOfStep(entry)} data-asks={!entry.over && questionOf(placeOf(entry.id), entry.id, isBack(plan, index)) ? "" : undefined} data-end={entry.refused || entry.over ? (wrong!.good ? "good" : "bad") : undefined} data-done={index <= at || undefined} style={{ insetInlineStart: `${along(index)}%` }} />)}
      <div className="kbo-glider"><span className="kbo-knob" /></div>
      {tip !== null && <span className="kbo-tip" style={{ insetInlineStart: `${along(Math.min(tip, last))}%` }}>{nameOf(Math.min(tip, last))}</span>}
    </div>
  </div>;
}
