import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Input } from "@/ui/design/primitives/controls/Input";
import { colouredCode } from "../../knowledge/colouredCode";
import { usePlaysInView, wait, wantsStill } from "../../knowledge/playing";
import { useEased } from "./easing";
import { FilmSheet, said, type Sheet } from "./FilmSheet";
import { drawLine, LINE_AT_REST, lineWith } from "./lineDrawing";
import { codeOf, FIRST_TEXT, freshHook, IN_USE, journey, PLACES, refusal, TOOLS, type Hook, type Hooks, type Outcome, type Tool } from "./messageLine";
import "./films.css";

const TOOL_NAMES = Object.keys(TOOLS) as Tool[];
const ToolSign = ({ tool }: { tool: Tool }) => <svg viewBox="0 0 24 34" aria-hidden="true"><path d={tool === "crash" ? "M13 0L8 16h8L10 33" : "M15 0v22a5.5 5.5 0 0 1-11 0"} /></svg>;

/** One message on one line, from Send to the finished work. One can hang hooks on it, or crash the daemon, and see what becomes of it. */
export default function MessageOnTheLine() {
  const box = useRef<HTMLDivElement>(null), stage = useRef<HTMLDivElement>(null), ghost = useRef<HTMLSpanElement>(null), draws = useRef<(() => void) | null>(null);
  const [hooks, setHooks] = useState<Hooks>({}), [text, setText] = useState(FIRST_TEXT), [chosen, setChosen] = useState<number | null>(null), [example, setExample] = useState<number | null>(null);
  const [tool, setTool] = useState<Tool | null>(null), [refused, setRefused] = useState<{ place: number; tool: Tool } | null>(null), [dragged, setDragged] = useState<Tool | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null), [tag, setTag] = useState({ words: "", along: 0 });
  const run = useRef(0), answer = useRef<((allowed: boolean) => void) | null>(null), away = useRef(false), drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  // Without motion, and where nobody sees the line, a message is at its end at once.
  const still = () => wantsStill() || away.current, { now, to } = useEased(LINE_AT_REST, 7, draws, still);
  usePlaysInView(stage, () => { away.current = false; }, () => { away.current = true; });
  useEffect(() => () => { run.current += 1; }, []);
  const draw = useCallback((sheet: Sheet) => drawLine(sheet, now.current, hooks, chosen, outcome ?? {}), [now, hooks, chosen, outcome]);

  const stop = () => { run.current += 1; answer.current = null; setOutcome(null); setTag({ words: "", along: 0 }); to({ travels: 0 }); };
  const lay = (next: Hooks, place: number | null, of: number | null = null) => { stop(); setHooks(next); setChosen(place); setExample(of); setTool(null); setRefused(null); to(lineWith(next)); };
  const send = async (message: string, on: Hooks) => {
    const mine = run.current += 1, steps = journey(message, on);
    answer.current = null;
    to({ message: 0, travels: 0 }, true);
    let allowed: boolean | undefined;
    for (;;) {
      const { value: moment, done } = steps.next(allowed);
      if (done || !moment) return;
      const along = PLACES[moment.at]?.at ?? 1;
      setOutcome(moment.outcome);
      setTag({ words: moment.words, along });
      to(moment.outcome.ended ? { travels: 0 } : { message: along === 1 ? 1.06 : along, travels: 1 });
      if (moment.outcome.waits) allowed = await new Promise<boolean>(done => { answer.current = done; });
      else if (moment.ms) await wait(still() ? 0 : moment.ms);
      if (run.current !== mine) return;
    }
  };
  const put = (place: number, what: Tool) => {
    if (!PLACES[place].takes.includes(what)) { setTool(null); setRefused({ place, tool: what }); return; }
    // The daemon crashes at one moment only.
    const others = Object.fromEntries(Object.entries(hooks).filter(([, hook]) => what !== "crash" || hook.tool !== "crash"));
    lay({ ...others, [place]: freshHook(place, what) }, place);
  };
  const write = (more: Partial<Hook>) => { if (chosen !== null && hooks[chosen]) setHooks({ ...hooks, [chosen]: { ...hooks[chosen], ...more } }); };

  const pull = (event: PointerEvent<HTMLButtonElement>, what: Tool) => {
    const from = drag.current;
    if (!from || (!from.moved && Math.hypot(event.clientX - from.x, event.clientY - from.y) < 6)) return;
    if (!from.moved) { from.moved = true; setDragged(what); setTool(what); }
    const root = box.current!.getBoundingClientRect();
    if (ghost.current) ghost.current.style.transform = `translate(${event.clientX - root.left - 34}px, ${event.clientY - root.top - 20}px)`;
  };
  const drop = (event: PointerEvent<HTMLButtonElement>, what: Tool) => {
    if (!drag.current?.moved) return;
    setDragged(null);
    setTool(null);
    const line = stage.current!.getBoundingClientRect(), along = (event.clientX - line.left) / line.width;
    if (event.type === "pointerup" && event.clientY > line.top - 20 && event.clientY < line.bottom + 20) put(PLACES.reduce((near, place, at) => (Math.abs(place.at - along) < Math.abs(PLACES[near].at - along) ? at : near), 0), what);
  };

  const hook = chosen === null ? undefined : hooks[chosen], code = hook ? codeOf(chosen!, hook) : "";
  return <div className="docs-film">
    <div className="docs-film-box docs-film-wire" ref={box}>
      <div className="docs-film-strand" ref={stage}>
        <FilmSheet draw={draw} draws={draws} />
        {tag.words && <span className="docs-film-tag" style={{ insetInlineStart: `${tag.along * 100}%`, translate: `${-tag.along * 100}% 0` }}>{tag.words}</span>}
        {PLACES.map((place, at) => <button key={place.name} type="button" className="docs-film-place" style={{ insetInlineStart: `${place.at * 100}%` }} aria-pressed={chosen === at} aria-label={hooks[at] ? `${place.name}: ${TOOLS[hooks[at].tool].name}` : place.name}
          data-on={hooks[at] ? "" : undefined} data-takes={tool ? (place.takes.includes(tool) ? "yes" : "no") : undefined}
          onClick={() => { if (tool) put(at, tool); else if (hooks[at]) { setChosen(at); setRefused(null); } }}><b>{place.name}</b><code>{place.event}</code></button>)}
      </div>
      <div className="docs-film-hand">
        <div role="group" aria-label="Tools">{TOOL_NAMES.map(name => <button key={name} type="button" data-tool={name} aria-pressed={tool === name}
          onPointerDown={event => { drag.current = { x: event.clientX, y: event.clientY, moved: false }; event.currentTarget.setPointerCapture?.(event.pointerId); }}
          onPointerMove={event => { if (event.buttons) pull(event, name); }} onPointerUp={event => drop(event, name)} onPointerCancel={event => drop(event, name)}
          onClick={() => { const moved = drag.current?.moved; drag.current = null; if (!moved) { setRefused(null); setTool(tool === name ? null : name); } }}><ToolSign tool={name} />{TOOLS[name].name}</button>)}</div>
        <form onSubmit={event => { event.preventDefault(); void send(text, hooks); }}><Input bare aria-label="Your message" value={text} onChange={event => setText(event.target.value)} /><button type="submit" className="docs-film-key">Send</button></form>
      </div>
      <div className="docs-film-low">
        <div className="docs-film-outcome" aria-live="polite">{outcome ? <Told outcome={outcome} onAnswer={allowed => answer.current?.(allowed)} /> : <p className="docs-film-line" data-quiet="">Here you will see what became of your message.</p>}</div>
        <div className="docs-film-beside">
          <h4 className="docs-film-heading">{refused ? PLACES[refused.place].name : hook ? PLACES[chosen!].name : example !== null ? IN_USE[example].name : "Put something on the line"}</h4>
          <p className="docs-film-line">{refused ? refusal(refused.place, refused.tool) : example !== null ? said(IN_USE[example].says) : hook ? TOOLS[hook.tool].says : "Pull a tool onto a place, or press the tool and then the place. Then send."}</p>
          {!refused && hook && <>
            {(chosen === 0 || chosen === 4) && !hook.whole && hook.tool !== "crash" && hook.tool !== "look" && <label>Only if it says <Input bare value={hook.when} placeholder="anything" onChange={event => write({ when: event.target.value })} /></label>}
            {hook.tool === "change" && !hook.whole && <label>{chosen === 3 ? "Use" : hook.when ? "Write instead" : "Put in front"} <Input bare value={hook.to ?? ""} onChange={event => write({ to: event.target.value })} /></label>}
            {code && <pre className="kb-code docs-film-code">{colouredCode(chosen === 1 ? "hook.json" : "hook.py", code)}</pre>}
            <button type="button" className="docs-film-quiet" onClick={() => { const { [chosen!]: _off, ...rest } = hooks; lay(rest, null); }}>Take it off</button>
          </>}
        </div>
      </div>
      <div className="docs-film-uses">
        <span>In use</span>
        {IN_USE.map((use, at) => <button key={use.name} type="button" aria-pressed={example === at} onClick={() => { lay(use.hooks, Number(Object.keys(use.hooks)[0]), at); setText(use.text); void send(use.text, use.hooks); }}>{use.name}</button>)}
        <button type="button" onClick={() => { lay({}, null); setText(FIRST_TEXT); }}>Clear the line</button>
      </div>
      {dragged && <span className="docs-film-ghost" ref={ghost} data-tool={dragged} aria-hidden="true"><ToolSign tool={dragged} />{TOOLS[dragged].name}</span>}
    </div>
  </div>;
}

/** What became of the message, as far as it has come. */
function Told({ outcome, onAnswer }: { outcome: Outcome; onAnswer(allowed: boolean): void }) {
  const last = (words: string) => (outcome.ended ? words : "…"), row = (name: string, what: ReactNode, look?: "bad" | "new" | "waits") => <div data-look={look}><small>{name}</small><p className="docs-film-line">{what}</p></div>;
  const command = <code>{outcome.command}</code>;
  return <>
    {row("You see", outcome.see, outcome.see === "Refused" || outcome.see === "No receipt" ? "bad" : outcome.see === "Outcome unknown" ? "waits" : undefined)}
    {row("The agent read", outcome.read ?? last("Nothing"), outcome.changed ? "new" : undefined)}
    {row("The model was asked", outcome.refusedModel ? "Never" : outcome.asked ? `${outcome.asked === 2 ? "Twice" : "Once"}, with ${outcome.account}` : last("Never"), outcome.refusedModel ? "bad" : outcome.otherAccount ? "new" : undefined)}
    {row("The answer", outcome.endedOnTheWay ? "Ended on the way" : outcome.answer ?? last("None"), outcome.endedOnTheWay ? "bad" : undefined)}
    {outcome.waits ? <div data-look="waits"><small>On your computer</small><p className="docs-film-line">It wants to run {command}</p><span><button type="button" className="docs-film-key" onClick={() => onAnswer(true)}>Allow</button><button type="button" className="docs-film-quiet" onClick={() => onAnswer(false)}>Refuse</button></span></div>
      : row("On your computer", outcome.ran ? <>{command} has run</> : outcome.ran === false ? <>{command} did not run</> : last("Nothing has happened"), outcome.ran === false ? "bad" : undefined)}
    {outcome.told.length > 0 && <div><small>Your hook was told</small>{outcome.told.map((what, at) => <p key={at} className="docs-film-line">{what}</p>)}</div>}
    {outcome.note && <p className="docs-film-line docs-film-note">{outcome.note}</p>}
  </>;
}
