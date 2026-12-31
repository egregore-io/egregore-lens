import { Input } from "@/ui/design/primitives";
import { CopyWord } from "@/ui/design/motion/CopyWords";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Pause, Play, SkipBack, SkipForward } from "lucide-react";
import { Choice } from "./Choice";
import { colouredCode } from "./colouredCode";
import { digestOf, FLOWS, flowAsText, PLACES, type FlowStep, type Place } from "./messageFlow";

const STEP_MS = 3400;
const WIDTH = 214, GAP = 42, DEPTH = 226;
const linesOf = (value: unknown) => JSON.stringify(value, null, 2).split("\n");
const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Each step has its point on the plate of its place, in the order they are passed. */
function pointsOf(steps: readonly FlowStep[], back: boolean) {
  const left = (place: Place) => PLACES.findIndex(entry => entry.id === place) * (WIDTH + GAP);
  return steps.map((step, at) => {
    let first = at, last = at;
    while (steps[first - 1]?.place === step.place) first -= 1;
    while (steps[last + 1]?.place === step.place) last += 1;
    const share = last === first ? .5 : (at - first) / (last - first);
    return { x: left(step.place) + 34 + (back ? 1 - share : share) * (WIDTH - 68), y: 134 + ((at - first) % 2) * 52 };
  });
}

export function FollowMessage() {
  const [flowId, setFlowId] = useState<"out" | "back">("out");
  const [troubleId, setTroubleId] = useState<string | null>(null);
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(() => !still());
  const [text, setText] = useState("Please check the tests.");
  const [digest, setDigest] = useState("…");
  const [copied, setCopied] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const flow = FLOWS.find(entry => entry.id === flowId)!;
  const trouble = flow.troubles.find(entry => entry.id === troubleId) ?? null;
  const steps = (trouble ?? flow).steps;
  const step = steps[at];
  const points = useMemo(() => pointsOf(steps, flowId === "back"), [steps, flowId]);
  const example = { text, digest };

  useEffect(() => {
    let here = true;
    void digestOf(text).then(made => { if (here) setDigest(made); }, () => {});
    return () => { here = false; };
  }, [text]);
  useEffect(() => {
    if (!playing) return;
    if (at >= steps.length - 1) { setPlaying(false); return; }
    const next = window.setTimeout(() => setAt(at + 1), STEP_MS);
    return () => window.clearTimeout(next);
  }, [playing, at, steps]);
  // It waits while nobody can see it.
  useEffect(() => {
    if (!stage.current || typeof IntersectionObserver === "undefined") return;
    const seen = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) setPlaying(false); });
    seen.observe(stage.current);
    return () => seen.disconnect();
  }, []);

  const go = useCallback((next: number) => { setPlaying(false); setAt(Math.max(0, Math.min(steps.length - 1, next))); }, [steps]);
  const begin = (nextFlow: "out" | "back", nextTrouble: string | null) => {
    const from = nextTrouble ? FLOWS.find(entry => entry.id === nextFlow)!.troubles.find(entry => entry.id === nextTrouble)! : null;
    const usual = FLOWS.find(entry => entry.id === nextFlow)!.steps;
    setFlowId(nextFlow);
    setTroubleId(nextTrouble);
    // Straight to the last step that is still as usual: what follows is the interesting part.
    setAt(from ? Math.max(0, from.steps.findIndex((entry, index) => entry !== usual[index]) - 1) : 0);
    setPlaying(!still());
  };
  const keys = (event: KeyboardEvent) => {
    if ((event.target as HTMLElement).closest("input")) return;
    const by = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (by) { event.preventDefault(); go(at + by); }
  };
  const carried = linesOf(step.carries(example));
  const had = new Set(at > 0 ? linesOf(steps[at - 1].carries(example)).map(line => line.trim().replace(/,$/, "")) : []);
  const path = points.slice(0, at + 1).map(({ x, y }, index) => `${index ? "L" : "M"}${x} ${y}`).join("");
  const whole = points.map(({ x, y }, index) => `${index ? "L" : "M"}${x} ${y}`).join("");
  const file = step.file.slice(step.file.lastIndexOf("/") + 1);
  return (
    <div className="kb-flow" onKeyDown={keys} data-end={step.end}>
      <div className="kb-flow-head">
        <Choice label="Direction" value={flowId} options={FLOWS.map(entry => [entry.id, entry.name] as const)} onChange={next => begin(next, null)} />
        {flowId === "out" && <label>Your message<Input bare value={text} maxLength={60} onChange={event => setText(event.target.value)} /></label>}
        <button type="button" onClick={() => { void navigator.clipboard?.writeText(flowAsText()).then(() => setCopied(true), () => {}); }}><CopyWord copied={copied} before="Copy this page for an LLM" /></button>
      </div>
      <div className="kb-flow-stage" ref={stage}>
        <div className="kb-flow-world">
          {PLACES.map((place, index) => (
            <div key={place.id} className="kb-flow-plate" data-on={place.id === step.place || undefined} style={{ left: index * (WIDTH + GAP), width: WIDTH, height: DEPTH }}>
              <b>{place.name}</b><small>{place.what}</small>
            </div>
          ))}
          <svg viewBox={`0 0 ${5 * WIDTH + 4 * GAP} ${DEPTH}`} aria-hidden="true"><path d={whole} /><path data-gone d={path} />
            {points.map(({ x, y }, index) => <circle key={index} cx={x} cy={y} r="5" data-gone={index <= at || undefined} />)}</svg>
          <div className="kb-flow-packet" style={{ transform: `translate3d(${points[at].x}px, ${points[at].y}px, 0)` } as CSSProperties}>
            <span key={`${flowId}${troubleId}${at}`}><i /><i /><i /></span></div>
        </div>
      </div>
      <div className="kb-flow-keys">
        <button type="button" aria-label="Step back" disabled={at === 0} onClick={() => go(at - 1)}><SkipBack size={17} aria-hidden="true" /></button>
        <button type="button" aria-label={playing ? "Pause" : "Play"} onClick={() => { if (!playing && at === steps.length - 1) setAt(0); setPlaying(!playing); }}>{playing ? <Pause size={17} aria-hidden="true" /> : <Play size={17} aria-hidden="true" />}</button>
        <button type="button" aria-label="Next step" disabled={at === steps.length - 1} onClick={() => go(at + 1)}><SkipForward size={17} aria-hidden="true" /></button>
        <ol>{steps.map((entry, index) => <li key={entry.id}><button type="button" aria-label={`${index + 1}, ${entry.fn}`} aria-current={index === at ? "step" : undefined} data-gone={index < at || undefined} onClick={() => go(index)} /></li>)}</ol>
        <div role="group" aria-label="What if">{flow.troubles.map(entry => (
          <button key={entry.id} type="button" aria-pressed={entry.id === troubleId} onClick={() => begin(flowId, entry.id === troubleId ? null : entry.id)}>{entry.name}</button>))}</div>
      </div>
      <div className="kb-flow-step" key={step.id}>
        <section aria-live={playing ? "off" : "polite"}>
          <p className="kb-quiet">{at + 1} of {steps.length}, {PLACES.find(place => place.id === step.place)!.name}</p>
          <h4>{step.fn}</h4>
          <p>{trouble && !flow.steps.includes(step) && at === steps.findIndex(entry => !flow.steps.includes(entry)) && <>{trouble.says} </>}<b>{step.does}</b></p>
          {step.why && <p>{step.why}</p>}
        </section>
        <figure className="kb-code">
          <div className="kb-code-head"><span title={step.file}>{step.repository}, {step.file}</span></div>
          {step.code ? <pre>{colouredCode(file, step.code)}</pre> : <p className="kb-quiet">Read it in {file}.</p>}
        </figure>
        <figure className="kb-code">
          <div className="kb-code-head"><span>What it carries now</span></div>
          <pre>{carried.map((line, index) => <span key={index} data-new={!had.has(line.trim().replace(/,$/, "")) || undefined}>{colouredCode("carried.json", line)}</span>)}</pre>
        </figure>
      </div>
    </div>
  );
}
