import { useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { Choice } from "./Choice";
import { CodeBlock } from "./LiveExample";
import "./ownLens.css";

const REACHES = { tokens: "Tokens only", peek: "A peek", layout: "A layout", app: "The whole app", brand: "Your own brand" } as const;
type Reach = keyof typeof REACHES;
const SAYS: Record<Reach, string> = {
  tokens: "Only values. Every part of Lens follows them, and nothing moves.",
  peek: "The small window over a ticket has a form of its own. The page under it is still drawn by Lens.",
  layout: "The board is a village at night instead of columns. The more windows are lit, the further a ticket is. Rail and bar are still drawn by Lens.",
  app: "No rail, no bar, no columns. Tickets are boats that sail from left to right, and the lamps on the shore lead to the other places.",
  brand: "The same app under a name, a mark and words of its own. A ticket is called a boat here, wherever Lens speaks of one.",
};
const VIEWS: Record<Reach, readonly [place: string, file: string] | null> = {
  tokens: null, peek: ["peek.ticket", "views/boat-card.mdx"], layout: ["board", "views/village.mdx"], app: ["app", "views/harbour.mdx"], brand: ["app", "views/harbour.mdx"],
};
const COLOURS = {
  silver: ["Silver", "#030303", "#f2f3f4", "#c2d4d1"], amber: ["Amber", "#0b0806", "#f8efe2", "#d9a441"], sea: ["Sea", "#04090f", "#eef6fb", "#7cc4d8"], // lens-style-allow: three sets somebody may try.
} as const;
type Colour = keyof typeof COLOURS;
const STAGES = ["To do", "At work", "Done"];
const PLACES = ["Board", "Chat", "Files"];
const TICKETS = ["Paint the boat", "Order new rope", "Mend the sail", "Clean the deck"];

const press = (run: () => void) => ({
  role: "button", tabIndex: 0, onClick: run,
  onKeyDown: (event: KeyboardEvent) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); run(); } },
});
const Boat = () => <><path className="own-lit" d="M-20 0h40l-8 9h-24Z" /><path className="own-ink" d="M-2 -2V-24L18 -4Z" /></>;
const Hills = ({ y, tone }: { y: number; tone: string }) => <path className={tone} d={`M-400 900V${y + 20}H0Q100 ${y - 20} 210 ${y + 12}T430 ${y}T640 ${y + 8}T800 ${y - 12}H1200V900Z`} />;
const Stars = () => <>{Array.from({ length: 60 }, (_, at) => <circle key={at} className="own-ink" cx={(at * 137.5) % 800} cy={(at * 61.8) % 130} r={at % 5 ? 0.8 : 1.4} opacity={0.3 + (at % 4) * 0.15} />)}</>;

type Shown = { at: readonly number[]; move(ticket: number): void; place: number; go(place: number): void };

function Village({ at, move }: Shown) {
  return <svg className="own-village" viewBox="0 0 800 380" preserveAspectRatio="xMidYMax meet">
    <Stars /><circle className="own-ink" cx="640" cy="70" r="26" /><Hills y={190} tone="own-far" /><Hills y={245} tone="own-near" />
    {TICKETS.map((name, ticket) => { const x = 48 + ticket * 200, y = 226 + (ticket % 2) * 16; return (
      <g key={name} aria-label={`${name}, ${STAGES[at[ticket]!]}`} {...press(() => move(ticket))}>
        <path className="own-ground" d={`M${x} ${y + 82}V${y + 22}L${x + 52} ${y - 12}L${x + 104} ${y + 22}V${y + 82}Z`} />
        {[0, 1, 2].map((window) => <rect key={window} className="own-lit" x={x + 14 + window * 28} y={y + 34} width="20" height="24" rx="2" opacity={window <= at[ticket]! ? 1 : 0.13} />)}
        <text x={x + 52} y={y + 106} textAnchor="middle">{name}</text>
      </g>
    ); })}
  </svg>;
}

function Harbour({ at, move, place, go, brand }: Shown & { brand: boolean }) {
  const sailing = at.filter((stage) => stage < 2).length;
  return <svg className="own-harbour" viewBox="0 0 800 440" preserveAspectRatio="xMidYMid meet">
    <Stars /><Hills y={150} tone="own-far" /><rect className="own-near" x="-400" y="178" width="1600" height="800" />
    {brand ? <><g transform="translate(42,46)"><Boat /></g><text className="own-name" x="72" y="50">Harbour</text><text className="own-quiet" x="775" y="48" textAnchor="end">{sailing} {sailing === 1 ? "boat" : "boats"} at sea</text></> : null}
    {place ? <text x="400" y="290" textAnchor="middle">{PLACES[place]}, in the same harbour</text> : <>
      {STAGES.map((stage, column) => <text key={stage} className="own-quiet" x={135 + column * 265} y="207" textAnchor="middle">{stage}</text>)}
      {TICKETS.map((name, ticket) => (
        <g key={name} className="own-boat" style={{ transform: `translate(${75 + at[ticket]! * 255}px, ${250 + ticket * 32}px)` }} aria-label={`${name}, ${STAGES[at[ticket]!]}`} {...press(() => move(ticket))}>
          <rect x="-24" y="-24" width="186" height="34" fill="transparent" /><Boat /><text x="28" y="6">{name}</text>
        </g>
      ))}
    </>}
    <path className="own-ground" d="M-400 400H0Q200 384 400 396T800 388H1200V900H-400Z" />
    {PLACES.map((name, index) => (
      <g key={name} aria-label={name} {...press(() => go(index))}>
        <circle className="own-lit" cx={250 + index * 150} cy="399" r={index === place ? 15 : 9} opacity={index === place ? 0.3 : 0.12} /><circle className="own-lit" cx={250 + index * 150} cy="399" r="4" opacity={index === place ? 1 : 0.6} />
        <text x={250 + index * 150} y="428" textAnchor="middle">{name}</text>
      </g>
    ))}
  </svg>;
}

function Usual({ at, move, place, go, reach }: Shown & { reach: Reach }) {
  let page: ReactNode = <p className="own-other">{PLACES[place]}: this theme leaves it to Lens.</p>;
  if (!place) page = reach === "layout" ? <Village {...{ at, move, place, go }} /> : <>
    <div className="own-columns">{STAGES.map((stage, column) => <div key={stage}><small>{stage}</small>
      {TICKETS.map((name, ticket) => at[ticket] === column ? <button key={name} type="button" onClick={() => move(ticket)}>{name}</button> : null)}</div>)}</div>
    <div className="own-peek" data-own={reach === "peek" || undefined}>
      {reach === "peek" ? <svg viewBox="0 0 300 70" aria-hidden="true"><path className="own-far" d="M0 52Q75 42 150 52T300 50V70H0Z" /><g transform={`translate(${60 + at[0]! * 80},50)`}><Boat /></g></svg> : null}
      <b>{TICKETS[0]}</b><small>{STAGES[at[0]!]}, two coats of blue</small>
    </div>
  </>;
  return <div className="own-usual"><div className="own-rail">{PLACES.map((name, index) => (
    <button key={name} type="button" aria-label={name} aria-pressed={index === place} onClick={() => go(index)}>{name[0]}</button>
  ))}</div><div className="own-page"><div className="own-bar">{PLACES[place]}</div>{page}</div></div>;
}

/** A small Lens that a theme takes over step by step. What one can do in it stays the same in every version. */
export function OwnLens() {
  const [reach, setReach] = useState<Reach>("tokens");
  const [colour, setColour] = useState<Colour>("silver");
  const [at, setAt] = useState<readonly number[]>([0, 0, 1, 2]);
  const [place, go] = useState(0);
  const [, ground, ink, accent] = COLOURS[colour];
  const shown: Shown = { at, place, go, move: (ticket) => setAt((all) => all.map((stage, index) => index === ticket ? (stage + 1) % 3 : stage)) };
  const view = VIEWS[reach];
  const manifest = JSON.stringify({ name: "Harbour", ...(reach === "brand" ? { brand: { name: "Harbour", mark: "mark.svg" }, words: { ticket: "boat" } } : {}), ...(view ? { views: { [view[0]]: view[1] } } : {}) }, null, 2);
  return <div className="own-lens">
    <Choice label="How far the theme goes" value={reach} options={Object.entries(REACHES) as [Reach, string][]} onChange={(next) => { setReach(next); go(0); }} />
    <Choice label="Values of the tokens" value={colour} options={(Object.keys(COLOURS) as Colour[]).map((id) => [id, COLOURS[id][0]] as const)} onChange={setColour} />
    <div className="own-try">
      <div className="own-stage" style={{ "--own-ground": ground, "--own-ink": ink, "--own-accent": accent } as CSSProperties}>
        {reach === "app" || reach === "brand" ? <Harbour {...shown} brand={reach === "brand"} /> : <Usual {...shown} reach={reach} />}
      </div>
      <div><CodeBlock name="manifest.json">{manifest}</CodeBlock>
        <CodeBlock name="theme.css">{`:root {\n  --lens-bg-primary: ${ground};\n  --lens-text-primary: ${ink};\n  --lens-accent: ${accent};\n}`}</CodeBlock></div>
    </div>
    <p className="kb-quiet">{SAYS[reach]} Press a {reach === "brand" ? "boat" : "ticket"}: it goes on one stage.</p>
  </div>;
}
