import { useEffect, useRef, type CSSProperties } from "react";
import type { PictureOf } from "@/ui/theme-views/Picture";
import type { FormName, Point } from "./forms";
import { hang } from "./hang";
import type { Sight } from "./pen";
import "./sea.css";

const see = (form: FormName, at: number, { turn = [0, 0, 0], zoom = 1, x = .5, y = 0 }: { turn?: Point; zoom?: number; x?: number; y?: number } = {}): Sight => ({ form, at, turn, zoom, x, y });

const COVERS = [see("nautilus", 15), see("jellyfish", 19), see("manta", 22), see("wave", 26), see("urchin", 30), see("scallop", 34)];
const SECTIONS: Record<string, Sight> = {
  plans: see("wave", 9, { x: .6, zoom: 1.15 }),
  specs: see("nautilus", 24, { x: .64, zoom: 1.2, turn: [.5, -.2, .5] }),
  briefs: see("scallop", 12, { x: .62, zoom: 1.1, turn: [.35, 0, .3] }),
  reports: see("urchin", 7, { x: .64, zoom: 1.2, turn: [0, .5, .2] }),
  documents: see("manta", 11, { x: .6, zoom: 1.25, turn: [-.9, 0, .1] }),
  rcas: see("jellyfish", 8, { x: .64, zoom: 1.15, turn: [0, .1, -.4] }),
  decisions: see("scallop", 28, { x: .66, zoom: 1.5, y: -.12, turn: [-.5, -.2, -.5] }),
};
const STAGES: Record<string, Sight> = {
  backlog: see("wave", 26, { x: .64, zoom: 1.2 }),
  todo: see("scallop", 9, { x: .66, zoom: 1.2 }),
  in_progress: see("manta", 22, { x: .64, zoom: 1.4 }),
  in_review: see("nautilus", 15, { x: .68, zoom: 1.2 }),
  done: see("urchin", 30, { x: .67, zoom: 1.25 }),
  blocked: see("jellyfish", 19, { x: .68, zoom: 1.15, turn: [0, 0, -.3] }),
};
const PEEKS: Record<string, Sight> = {
  ticket: see("nautilus", 6, { x: .7, zoom: 1.6, turn: [.2, .1, .9] }),
  decision: see("scallop", 18, { x: .7, zoom: 1.35, turn: [.2, 0, -.3] }),
  agent: see("jellyfish", 27, { x: .7, zoom: 1.3, y: -.05, turn: [0, 0, .25] }),
  channel: see("wave", 16, { x: .66, zoom: 1.35, turn: [.2, .1, 0] }),
  file: see("urchin", 21, { x: .7, zoom: 1.5, turn: [0, .4, 0] }),
};
const BACKDROPS: Record<string, Sight> = {
  start: see("nautilus", 15, { x: .72, zoom: 1.2 }),
  today: see("wave", 26, { x: .74, y: .06, zoom: 1.08 }),
  projects: see("scallop", 34, { x: .72, zoom: 1.15, turn: [.2, 0, .12] }),
  guides: see("urchin", 30, { x: .72, zoom: 1.1 }),
  settings: see("manta", 22, { x: .69, zoom: 1.2 }),
};

/** The same name always gives the same look at the same sculpture. */
function named(name: string, x: number, zoom: number): Sight {
  const n = [...name].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 99991, 7);
  const lean = (k: number) => ((n * (k * 37 + 11)) % 997) / 997 - .5;
  return { ...COVERS[n % COVERS.length], at: n % 60, turn: [lean(1) * .6, lean(2) * .3, lean(3) * .5], x: x + lean(4) * .06, zoom: zoom + lean(5) * .2, y: 0 };
}
/** Nothing where the page itself puts the figure: only the water is seen. */
function sightOf(of: PictureOf): Sight | null {
  switch (of.kind) {
    case "project": return COVERS[of.index % COVERS.length] ?? COVERS[0];
    case "section": return SECTIONS[of.name] ?? named(of.name, .64, 1.15);
    case "stage": return STAGES[of.name] ?? named(of.name, .66, 1.2);
    case "peek": return PEEKS[of.name];
    case "thread": return named(of.name, .68, 1.25);
    case "backdrop": return of.name === "agents" ? null : of.of ? named(of.of, .72, 1.2) : BACKDROPS[of.name];
    case "computer": return { ...named(of.name, .5, 0), form: "urchin", turn: [0, .62, 0], x: .5, zoom: 1.36 };
  }
}

export default function Picture(of: PictureOf) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const large = of.kind === "backdrop" || of.kind === "thread" || of.kind === "computer";
  const moves = !large ? "touched" : of.kind === "backdrop" && of.calm ? "never" : "always";
  const sight = sightOf(of), which = sight && JSON.stringify(sight);
  useEffect(() => which ? hang(canvas.current!, JSON.parse(which) as Sight, moves) : undefined, [which, moves]);
  const water = !sight || sight.x === .5 ? undefined : { "--sea-x": `${Math.round(sight.x * 100)}%` } as CSSProperties;
  return <canvas ref={canvas} className="sea-picture" data-round={of.kind === "computer" || undefined} style={water} aria-hidden="true" />;
}
