import { between, part } from "./easing";
import type { Said, Sheet } from "./FilmSheet";
import { fill, parcel, polygon, rope, somebody, stroke, tag, write, type Pen, type Somebody } from "./shapes";

/** Seconds. */
export const LONG = 56;
/** What the drawing shows before anybody has started it. */
export const FIRST_PICTURE = 4.2;
/** The size of the scene, in its own measure. */
const WIDE = 1180, HIGH = 600;
/** `shows`: the moment whose picture says the most, for whoever wants no motion. */
export type Chapter = Readonly<{ from: number; shows: number; name: string; says: Said }>;
export const CHAPTERS: readonly Chapter[] = [
  { from: 0, shows: FIRST_PICTURE, name: "Everybody with everybody", says: ["Six programs want to talk to each other. That takes ", { strong: "fifteen lines" }, ", and somebody has to build every one."] },
  { from: 6.5, shows: 12, name: "One in the middle", says: ["With Nexus in the middle, each needs ", { strong: "one" }, ". And a seventh program adds one line, not six."] },
  { from: 13, shows: 14.9, name: "A closed parcel", says: ["Whatever you send goes into a parcel: a picture, a sentence, a number. ", { strong: "Nexus only reads the address." }] },
  { from: 20, shows: 24.5, name: "Written down first", says: ["Before anything else, Nexus writes the parcel down. If the power fails now, it is still there."] },
  { from: 27, shows: 32.2, name: "Done", says: ["The receiver does its work and says: done. ", { strong: "Only then does Nexus forget the parcel." }] },
  { from: 34, shows: 39.4, name: "Nobody says done", says: ["This receiver crashes. Nexus cannot know why, it only hears no \"done\". After 30 seconds the next one gets the parcel."] },
  { from: 44, shows: 49.5, name: "At an agent's door", says: ["An agent is an address like any other. Only here is the parcel opened, and becomes a message the agent can read."] },
  { from: 51, shows: 54.4, name: "All together", says: ["One line each. Anything inside. Nothing gets lost in silence."] },
];
export const endOf = (chapter: number) => CHAPTERS[chapter + 1]?.from ?? LONG;
export const chapterAt = (time: number) => CHAPTERS.reduce((found, chapter, at) => (chapter.from <= time + .001 ? at : found), 0);

/** When, where the eye rests, and how near it is. */
const CAMERA = [[0, 0, 5, 1], [12, 0, 5, 1], [13.6, -440, -62, 2.5], [20, -440, -62, 2.5], [22, -60, 0, 1.9], [26, 0, 0, 1.9], [28, 240, -10, 1.55], [33, 240, -10, 1.55], [35, 150, 30, 1.12], [43, 170, 40, 1.12], [45, 255, -160, 2.1], [50, 265, -165, 2.1], [52, 0, 5, 1]] as const;
export function cameraAt(time: number) {
  const next = CAMERA.findIndex(([from]) => from > time), a = CAMERA[next < 0 ? CAMERA.length - 1 : Math.max(0, next - 1)], b = next < 0 ? a : CAMERA[next], k = a === b ? 0 : part(time, a[0], b[0]);
  return { x: between(a[1], b[1], k), y: between(a[2], b[2], k), near: between(a[3], b[3], k) };
}

const SCRIPT: Somebody = { x: -480, y: -60, sides: 4, reach: 40, name: "a script", tone: "yours" }, PHONE: Somebody = { x: -290, y: -205, sides: 5, reach: 36, name: "a phone", tone: "outside" };
const AGENT: Somebody = { x: 290, y: -205, sides: 6, reach: 40, name: "an agent", tone: "agent" }, FIRST: Somebody = { x: 480, y: -20, sides: 8, reach: 40, name: "resizer 1", tone: "yours" };
const SECOND: Somebody = { x: 370, y: 185, sides: 8, reach: 40, name: "resizer 2", tone: "yours" }, FAR: Somebody = { x: -330, y: 190, sides: 4, reach: 40, name: "another computer", wide: 1.25, tone: "outside" };
const YOURS: Somebody = { x: 20, y: 232, sides: 3, reach: 36, name: "your program", tone: "yours" };
const ALL = [SCRIPT, PHONE, AGENT, FIRST, SECOND, FAR];
type Point = readonly [number, number];
const at = ({ x, y }: Somebody): Point => [x, y];
const onWay = (from: Point, to: Point, k: number): Point => [between(from[0], to[0], k), between(from[1], to[1], k)];
const MIDDLE: Point = [0, 0], KEPT: Point = [0, -4];

/** The picture of one moment. */
export function drawParcelStory({ g, width, height, inks, font }: Sheet, t: number) {
  const eye = cameraAt(t), scale = Math.min(width / WIDE, height / HIGH) * eye.near;
  g.save();
  g.translate(width / 2 - eye.x * scale, height / 2 - eye.y * scale);
  g.scale(scale, scale);
  const pen: Pen = { g, inks, font, px: 1 / scale, letters: Math.max(15 / eye.near, 12.5 / scale) };
  const hub = part(t, 8.4, 9.8), wholeView = 1 - .72 * (part(t, 12.8, 13.8) - part(t, 51, 52.5)), crash = part(t, 37.2, 37.6) - part(t, 51, 52);
  waysAndPeople(pen, t, hub, wholeView, crash > .5);
  if (t > 13.4 && t < 34) firstParcel(pen, t);
  if (t > 34.2 && t < 44.2) lostParcel(pen, t);
  if (t > 44.6 && t < 51.4) message(pen, t);
  if (t > 51.6) [...ALL, YOURS].forEach((one, index) => {
    const far = part(t, 51.8 + index * .22, 54.6 + index * .1), [x, y] = index % 2 ? onWay(MIDDLE, at(one), .36 + .4 * far) : onWay(at(one), MIDDLE, .16 + .44 * far);
    parcel(pen, x, y, 11, { alpha: part(t, 51.8 + index * .22, 52.3 + index * .22) });
  });
  g.restore();
}

function waysAndPeople(pen: Pen, t: number, hub: number, wholeView: number, crashed: boolean) {
  const { g, inks, letters } = pen, pull = part(t, 6.6, 9), old = 1 - part(t, 8.8, 9.8), seventh = part(t, 10.4, 11.6);
  let way = 0;
  for (let a = 0; a < 6; a += 1) for (let b = a + 1; b < 6; b += 1, way += 1) rope(pen, at(ALL[a]), at(ALL[b]), { alpha: part(t, .2 + way * .22, 1 + way * .22) * old * .8, middle: MIDDLE, pull });
  // Whoever the chapter is about is seen clearly, the others step back.
  const seen = (one: Somebody) => Math.max(wholeView, one === SCRIPT ? part(t, 12.8, 13.8) * (1 - part(t, 44, 45)) : one === AGENT ? part(t, 43.4, 44.6) : one === FIRST ? part(t, 26.6, 28) * (1 - part(t, 44, 45)) : one === SECOND ? part(t, 34, 35) * (1 - part(t, 44, 45)) : 0);
  for (const one of ALL) rope(pen, at(one), MIDDLE, { alpha: hub * seen(one), spread: 5 });
  rope(pen, at(YOURS), MIDDLE, { alpha: seventh * wholeView, spread: 5 });
  if (hub > .01) {
    polygon(g, 0, 0, 92 * hub, 6, Math.PI / 6);
    fill(pen, inks.ground, 1);
    for (let ring = 0; ring < 22; ring += 1) {
      const out = ring / 21, last = ring === 21;
      polygon(g, 0, 0, between(50, 92, out) * hub, 6, Math.PI / 6 + (1 - out) * .16);
      stroke(pen, last ? inks.ink : inks.line, hub * (last ? .95 : .12 + .3 * Math.abs(Math.sin(ring * .5))), last ? 1.6 : .9);
    }
    write(pen, "Nexus", 0, 99, { size: letters * 1.08, colour: inks.ink, alpha: hub });
  }
  const works = (from: number, to: number) => (t > from && t < to ? (t - from) * 1.6 : 0);
  for (const one of ALL) somebody(pen, one, { alpha: Math.max(seen(one), t < 12 ? 1 : 0) * part(t, -1, .4), turn: one === FIRST ? works(30, 31.6) + works(36.6, 37.3) : one === SECOND ? works(41.6, 42.8) : 0, bad: one === FIRST && crashed });
  somebody(pen, YOURS, { alpha: seventh * wholeView });
}

/** It is packed, written down, brought, and forgotten when the receiver says done. */
function firstParcel(pen: Pen, t: number) {
  const shown = part(t, 13.6, 14.4), gone = part(t, 20.6, 22.8), [x, y] = onWay([-420, -52], KEPT, gone), size = between(24, 19, gone);
  if (t < 27.2) parcel(pen, x, y, size, { alpha: shown, inside: t < 15.3 ? 4 : t < 16.8 ? 6 : 3, open: 1 - part(t, 17.8, 18.5) });
  else {
    const [far, down] = onWay(KEPT, [452, -20], part(t, 27.2, 29.6));
    parcel(pen, ...KEPT, 19, { alpha: 1 - part(t, 32.6, 33.4), place: true });
    parcel(pen, far, down, 19, { alpha: 1 - part(t, 29.7, 30.2) });
  }
  // Below the name beside it, however large the letters are.
  tag(pen, -420, Math.max(-6, pen.letters * 2.75 - 22), t < 15.3 ? "a picture" : t < 16.8 ? "a sentence" : t < 18.1 ? "a number" : "", { alpha: shown, quiet: true });
  tag(pen, x, y + size + pen.letters * 1.5, "to: resizer", { alpha: part(t, 18.4, 19) * (1 - part(t, 26.6, 27.2)) });
  tag(pen, 0, -60, "written down", { alpha: part(t, 23.2, 24) * (1 - part(t, 32.6, 33.2)), quiet: true });
  if (t > 31.6 && t < 33) { const [back, up] = onWay([440, -18], [70, -5], part(t, 31.6, 32.8)); tag(pen, back, up - 14, "done"); }
}

/** The first receiver crashes. When the time is over the second one gets it. */
function lostParcel(pen: Pen, t: number) {
  const { g, inks } = pen, bring = (from: Point, to: Point, k: number, alpha = 1) => { const [x, y] = onWay(from, to, k); parcel(pen, x, y, 19, { alpha }); };
  if (t < 35.4) return bring([-440, -55], KEPT, part(t, 34.2, 35.2));
  parcel(pen, ...KEPT, 19, { alpha: 1 - part(t, 42.6, 43.4), place: true });
  if (t < 37.4) bring(KEPT, [452, -20], part(t, 35.4, 36.6), 1 - part(t, 36.6, 37));
  const over = (t - 37.4) / 2.7;
  if (over > 0 && over < 1) {
    g.beginPath(); g.arc(...KEPT, 40, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - over));
    stroke(pen, inks.warn, 1, 3);
    tag(pen, 0, -68, `${Math.ceil(30 * (1 - over))} seconds`, { quiet: true });
  }
  if (t > 40.2) bring(KEPT, [348, 172], part(t, 40.2, 41.4), 1 - part(t, 41.4, 41.8));
  if (t > 42.7 && t < 43.7) { const [x, y] = onWay([335, 166], [60, 20], part(t, 42.7, 43.6)); tag(pen, x, y, "done"); }
}

/** At an agent the parcel is opened and is a message. */
function message(pen: Pen, t: number) {
  const { g, inks, px } = pen, [x, y] = onWay(KEPT, [222, -168], part(t, 44.8, 46.4));
  parcel(pen, x, y, 19, { alpha: 1 - part(t, 47.4, 48), inside: 6, open: part(t, 46.8, 47.6) });
  const alpha = part(t, 47.6, 48.4) * (1 - part(t, 50.8, 51.4));
  if (alpha < .01) return;
  // Never smaller than one can read, also in a narrow window.
  const large = Math.max(1, px * 11 / 9.5);
  g.save();
  g.translate(268, -170 + (1 - alpha) * 10);
  g.scale(large, large);
  g.beginPath(); g.roundRect(-132, -62, 132, 62, 9); fill(pen, inks.ink, alpha);
  write(pen, "from: a script", -120, -51, { size: 9.5, colour: inks.ground, alpha: alpha * .72, weight: 400, align: "left" });
  write(pen, "The picture is", -120, -37, { size: 13, colour: inks.ground, alpha, align: "left" });
  write(pen, "ready.", -120, -22, { size: 13, colour: inks.ground, alpha, align: "left" });
  g.restore();
}
