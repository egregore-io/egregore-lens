import drawn from "../drawingTexts.json";
import { FLOWS, type FlowStep } from "../messageFlow";
import words from "./overviewTexts.json";

export type Process = "outside" | "main" | "bridge" | "nexus" | "agent";
export type Place = "lens" | Process;
export type Direction = "in" | "back";
/** Where a question leads when it is not answered the usual way. */
export type Otherwise = Readonly<{ out: string; to: string; note: string; kind: "bad" | "ok"; fail?: string }>;
export type FlowNode = string | Readonly<{ part: string; text: string; yes?: string; no?: Otherwise }>;
export type PartWords = Readonly<{ name: string; is: string; does: string; why: string }>;
export type Fault = Readonly<{ name: string; at: string; word: string; says: string; you: string; good?: boolean; ends: string }>;

export const PART_WORDS: Readonly<Record<string, PartWords>> = words.parts;
export const FLOW = words.flow as unknown as Readonly<Record<Process, Record<Direction, readonly FlowNode[]>>>;
export const FAULTS: Readonly<Record<string, Fault>> = words.faults;
export const TALK: Readonly<Record<string, readonly string[]>> = words.talk;

const HOMES: Record<Place, readonly string[]> = {
  lens: ["lens", "window"], main: ["list", "main", "key", "host", "python", "line"], bridge: ["sock", "lanes", "pass", "live", "wal", "db"],
  nexus: ["check", "once", "store", "route", "hub", "pact", "plugins", "jobs"], agent: ["mux", "server", "reader", "acp", "adapter", "program"], outside: ["gateway", "relay", "phone", "far"],
};
const PLACE_OF = Object.fromEntries(Object.entries(HOMES).flatMap(([place, ids]) => ids.map(id => [id, place as Place])));
export const placeOf = (id: string): Place => PLACE_OF[id];
export const PLACE_NAMES: Record<Place, string> = { lens: "Lens", main: "Main process", bridge: "Lens bridge", nexus: "Nexus", agent: "The agent", outside: "From outside" };
/** The parts one sees as a screen at the side, and not on a sheet. */
export const isScreen = (id: string) => id === "lens" || id === "phone" || id === "far";

type Told = Readonly<{ id: string; carries: string }>;
export const STORIES: readonly Readonly<{ name: string; note: string }>[] = drawn.ways.map((way, at) => ({ name: way.name, note: words.stories[at] }));
export const PHONE = 3, FAR = 4, OLD_CHAT = 1, COMMENT = 2;
const OTHER = drawn.other_agents as Record<string, readonly Told[] | undefined>;
/** Which way in and out depends on the agent program. */
export function storySteps(way: number, agent: string): readonly Told[] {
  const other = OTHER[agent], typed = (id: string) => id === "mux" || id === "server";
  return drawn.ways[way].steps.map(({ id, carries }) => ({ id: (typed(id) ? other?.find(step => typed(step.id))?.id : undefined) ?? id, carries }));
}

export type Step = Readonly<{ id: string; carries: string; refused?: boolean; over?: boolean }>;
export type Plan = Readonly<{
  steps: readonly Step[];
  /** The step after which the way leads back. */ turn: number;
  /** The story without the fault. */ whole: readonly Readonly<{ id: string; back: boolean }>[];
}>;
export function planOf(way: number, agent: string, fault: string | null): Plan {
  const told = storySteps(way, agent), ids = told.map(step => step.id), program = ids.indexOf("program"), turn = program > 0 ? program : way === OLD_CHAT ? ids.indexOf("pact") : told.length;
  const whole = ids.map((id, at) => ({ id, back: at > turn })), wrong = fault ? FAULTS[fault] : null;
  if (!wrong) return { steps: told, turn, whole };
  const steps: Step[] = [...told.slice(0, ids.indexOf(wrong.at) + 1), { id: wrong.at, refused: true, carries: wrong.word }];
  if (fault !== "agent") steps.push({ id: "lens", over: true, carries: wrong.word });
  return { steps, turn: steps.length, whole };
}
export const isBack = (plan: Plan, at: number) => at > plan.turn;
/** Where a story with a fault begins: just before it. */
export const beforeFault = (plan: Plan) => Math.max(0, plan.steps.findIndex(step => step.refused) - 1);
export function stepOfPart(plan: Plan, part: string, back: boolean): number {
  const exact = plan.steps.findIndex((step, at) => step.id === part && !step.refused && isBack(plan, at) === back);
  return exact >= 0 ? exact : plan.steps.findIndex(step => step.id === part);
}

/* ---- What lies on the sheets ---- */
/** A part on a sheet. Some stand there twice, once for the way there (`o`) and once for the way back (`b`). */
export type Seat = Readonly<{ key: string; id: string; back: boolean }>;
export type Sheet = Readonly<{ place: Process; /** From left to right; null keeps a place free. */ behind: readonly (Seat | null)[]; front: readonly (Seat | null)[] }>;
type Rows = readonly [behind: string, front: string];
/* From sheet to sheet the direction turns, so that the lines stay short. */
const USUAL: Record<Process, Rows> = {
  main: ["- b:line", "o:list o:main o:key o:line"], bridge: ["b:live b:wal b:sock", "o:pass o:lanes o:sock"],
  nexus: ["b:hub b:pact", "o:check o:once o:store o:route"], agent: ["b:reader", "o:program o:WAY"], outside: ["-", "b:gateway o:relay o:gateway"],
};
/* What does not come over the bridge goes to the store at once. It comes in on the right, and what goes back leaves on the left, so no line crosses another. */
const DIRECT: Rows = ["b:hub b:pact o:store", "o:check o:once - o:route"];
const SPECIAL: Record<number, Partial<Record<Process, Rows>>> = {
  [COMMENT]: { main: ["b:line - o:host", "o:list o:main o:key o:line"], nexus: DIRECT },
  [PHONE]: { main: ["b:main o:line o:main", "b:python o:list o:key o:python"], nexus: DIRECT },
  [FAR]: { nexus: DIRECT },
};
export function sheetsOf(way: number, agent: string): readonly Sheet[] {
  const typed = storySteps(way, agent).find(step => step.id === "mux" || step.id === "server")?.id ?? (agent === "codex" ? "server" : "mux");
  const row = (place: Process, text: string) => text.split(" ").map((entry): Seat | null => {
    const [side, name] = entry.split(":"), id = name === "WAY" ? typed : name;
    return name ? { key: `${place}:${side}:${id}`, id, back: side === "b" } : null;
  });
  const outside = way === PHONE || way === FAR;
  return (["outside", "main", "bridge", "nexus", "agent"] as const).filter(place => place !== "outside" || outside).map(place => {
    const [behind, front] = SPECIAL[way]?.[place] ?? USUAL[place];
    return { place, behind: row(place, behind), front: row(place, front) };
  });
}
export function seatOf(sheets: readonly Sheet[], id: string, back: boolean): string | null {
  const seats = sheets.flatMap(sheet => [...sheet.behind, ...sheet.front]).filter((seat): seat is Seat => seat?.id === id);
  return (seats.find(seat => seat.back === (back && id !== "program")) ?? seats[0])?.key ?? null;
}
/** The seat the message is in, or null while it is on a screen. */
export function seatNow(plan: Plan, sheets: readonly Sheet[], at: number): string | null {
  const step = plan.steps[at];
  return isScreen(step.id) ? null : seatOf(sheets, step.id, isBack(plan, at));
}
export const usedSeats = (plan: Plan, sheets: readonly Sheet[]) => new Set(plan.whole.filter(step => !isScreen(step.id)).map(step => seatOf(sheets, step.id, step.back)));

/** The first question a part asks on this way. */
export function questionOf(place: Place, id: string, back: boolean): string | null {
  if (place === "lens") return null;
  const node = FLOW[place][back ? "back" : "in"].find(entry => typeof entry !== "string" && entry.no && entry.part === id);
  return node && typeof node !== "string" ? node.text : null;
}

/* ---- What is missing, and in which story one sees it best ---- */
export const WITHOUT: Readonly<Record<string, Readonly<{ stops: string; stays: string }>>> = drawn.without;
export const LOST: Readonly<Record<string, Readonly<{ sheet?: Process; part?: string; way: number }>>> = {
  "the Gateway": { part: "gateway", way: PHONE }, "the relay": { part: "relay", way: PHONE }, "the bridge": { sheet: "bridge", way: 0 }, Nexus: { sheet: "nexus", way: 0 }, Lens: { sheet: "main", way: 0 },
};

/* ---- Along the slider ---- */
export type Run = Readonly<{ place: Place; from: number; to: number }>;
export const placeOfStep = (step: Step): Place => (step.over || isScreen(step.id) ? "lens" : placeOf(step.id));
export function runsOf(steps: readonly Step[]): readonly Run[] {
  const runs: { place: Place; from: number; to: number }[] = [];
  steps.forEach((step, at) => { const place = placeOfStep(step), last = runs.at(-1); if (last?.place === place) last.to = at; else runs.push({ place, from: at, to: at }); });
  return runs;
}
/** As long as it takes to read what a step says. */
export function restOf(plan: Plan, at: number): number {
  const step = plan.steps[at];
  return at === plan.steps.length - 1 || step.refused ? 5200 : 1500 + PART_WORDS[step.id].is.split(" ").length * 190;
}

/* ---- Code and files, from the page that follows a message ---- */
const CODE_OF: Record<string, string> = { lens: "send", window: "preload", list: "allow", main: "broadcast", key: "sign", line: "frame", sock: "fan", lanes: "lane", pass: "forward", check: "verify", once: "once", store: "queue", route: "prompt", hub: "publish", live: "serve", wal: "append", pact: "recorded", reader: "emit" };
const CODE = new Map<string, FlowStep>(FLOWS.flatMap(flow => flow.steps).map(step => [step.id, step]));
export function sourceOf(id: string): Readonly<{ file: string | null; code: string | null; exact: string }> {
  const step = CODE.get(CODE_OF[id]), part = (drawn.parts as Record<string, { says: string; file: string | null }>)[id === "program" ? "programs" : id];
  return { file: step?.file ?? part.file, code: step?.code ?? null, exact: part.says };
}

/* ---- The write-up ---- */
/** What a section shows while one reads it. */
export type Shows = Readonly<{ part?: string; back?: boolean; fail?: string; play?: boolean }>;
export type Section = Readonly<{ id: string; show: Shows; title: string; body?: readonly string[]; list?: readonly (readonly string[])[]; steps?: readonly (readonly string[])[]; plays?: readonly (readonly string[])[]; agents?: boolean; after?: string }>;
export const WRITE_UP = words as unknown as Readonly<{ title: string; lead: string; sections: readonly Section[]; next: readonly Readonly<{ page: string; name: string; note: string }>[] }>;
export type Mark = Readonly<{ word: string; part: string; back: boolean }>;
/** `{word|part}` connects a word with a part, `{word|part:b}` with the part on the way back. */
export const marksIn = (text: string): readonly (string | Mark)[] =>
  text.split(/(\{[^{}|]+\|[a-z]+(?::b)?\})/).filter(Boolean).map(piece => {
    const mark = /^\{([^|]+)\|([a-z]+)(:b)?\}$/.exec(piece);
    return mark ? { word: mark[1], part: mark[2], back: Boolean(mark[3]) } : piece;
  });
