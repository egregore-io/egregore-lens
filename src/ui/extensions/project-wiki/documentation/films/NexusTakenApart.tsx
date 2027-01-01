import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { usePlaysInView, wantsStill } from "../../knowledge/playing";
import { SHELF } from "../shelf";
import { useEased } from "./easing";
import { FilmSheet, type Sheet } from "./FilmSheet";
import { drawPlates, FIRST_PLATE, plateAt, PLATES, POSE } from "./plates";
import "./films.css";

const OPEN = .62, FEW = 3;
const QUESTIONS: ReadonlyMap<string, readonly string[]> = new Map(SHELF.flatMap(one => one.groups).flatMap(group => group.pages).flatMap(({ id, questions }) => (id ? [[id, questions] as const] : [])));

/** Nexus as plates one can turn and pull apart. The chosen one says which questions its page answers. */
export function NexusTakenApart({ onOpen }: { onOpen(page: string): void }) {
  const stage = useRef<HTMLDivElement>(null), slider = useRef<HTMLInputElement>(null), draws = useRef<(() => void) | null>(null);
  const [chosen, setChosen] = useState(FIRST_PLATE), [over, setOver] = useState<string | null>(null), [all, setAll] = useState(false), [keyed, setKeyed] = useState(false);
  const { now, goal, to } = useEased(POSE, 6, draws, wantsStill), begun = useRef(false), lies = useRef<ReturnType<typeof drawPlates>>(new Map());
  const drag = useRef<{ x: number; y: number; turn: number; open: number; far: number } | null>(null);
  const draw = useCallback((sheet: Sheet) => { lies.current = drawPlates(sheet, now.current, chosen, over, keyed); }, [now, chosen, over, keyed]);
  // It comes apart once, when somebody sees it.
  usePlaysInView(stage, () => { if (!begun.current) { begun.current = true; to({ open: OPEN }); } }, () => {});

  const choose = (page: string) => { setChosen(page); setAll(false); to(Object.fromEntries(PLATES.map(plate => [`lift ${plate.page}`, plate.page === page ? 1 : 0]))); };
  const pose = (turn: number, open: number) => {
    const apart = Math.max(0, Math.min(1, open));
    begun.current = true;
    if (slider.current) slider.current.value = String(apart * 100);
    to({ turn, open: apart });
  };
  const under = ({ clientX, clientY }: PointerEvent) => { const { left, top } = stage.current!.getBoundingClientRect(); return plateAt(lies.current, clientX - left, clientY - top); };
  const move = (event: PointerEvent) => {
    const from = drag.current;
    if (!from) { setOver(under(event)); return; }
    const x = event.clientX - from.x, y = event.clientY - from.y;
    from.far = Math.max(from.far, Math.hypot(x, y));
    if (from.far > 4) pose(from.turn + x * .006, from.open - y * .003);
  };
  const release = (event: PointerEvent) => {
    const from = drag.current, page = from && from.far < 5 ? under(event) : null;
    drag.current = null;
    if (page) choose(page);
  };
  const keys = (event: KeyboardEvent) => {
    const turn = { ArrowLeft: -.12, ArrowRight: .12 }[event.key] ?? 0, open = { ArrowUp: .08, ArrowDown: -.08 }[event.key] ?? 0;
    if (!turn && !open) return;
    event.preventDefault();
    pose(goal.current.turn + turn, goal.current.open + open);
  };
  const plate = PLATES.find(({ page }) => page === chosen)!, questions = QUESTIONS.get(chosen) ?? [];
  return <div className="docs-film">
    <div className="docs-film-apart">
      <div className="docs-film-title"><h2 className="docs-film-heading">Nexus</h2><p className="docs-film-line">It connects agents, programs and computers. Press a part to see what it does.</p></div>
      <div className="docs-film-plates" ref={stage} data-over={over ? "" : undefined} onKeyDown={keys} onPointerMove={move} onPointerUp={release}
        onPointerDown={event => { if ((event.target as Element).closest("button")) return; drag.current = { x: event.clientX, y: event.clientY, turn: goal.current.turn, open: goal.current.open, far: 0 }; event.currentTarget.setPointerCapture?.(event.pointerId); }}
        onPointerCancel={() => { drag.current = null; }} onPointerLeave={() => { if (!drag.current) setOver(null); }}>
        <FilmSheet draw={draw} draws={draws} />
        <div role="group" aria-label="The parts of Nexus. Pull to turn, press a plate.">{PLATES.map(({ page, name }) => <button key={page} type="button" aria-pressed={page === chosen} onFocus={() => { setOver(page); setKeyed(true); }} onBlur={() => { setOver(null); setKeyed(false); }} onClick={() => choose(page)}>{name}</button>)}</div>
      </div>
      <input ref={slider} className="docs-film-pull" type="range" min="0" max="100" defaultValue={OPEN * 100} aria-label="Pull apart" onChange={event => pose(goal.current.turn, Number(event.target.value) / 100)} />
      <div className="docs-film-part" aria-live="polite">
        <p className="docs-film-line" data-quiet="">{plate.says}</p>
        <h3 className="docs-film-heading">{plate.name}</h3>
        {questions.slice(0, all ? undefined : FEW).map(question => <button key={question} type="button" className="docs-film-question" onClick={() => onOpen(chosen)}>{question}</button>)}
        {!all && questions.length > FEW && <button type="button" className="docs-film-more" onClick={() => setAll(true)}>Show all {questions.length}</button>}
        <button type="button" className="docs-film-key" onClick={() => onOpen(chosen)}>Open</button>
      </div>
    </div>
  </div>;
}
