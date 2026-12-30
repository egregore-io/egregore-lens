import { createContext, useContext, type Dispatch } from "react";
import { beforeFault, FAULTS, FLOW, isBack, isScreen, LOST, placeOf, planOf, stepOfPart, WRITE_UP, type Direction, type Plan, type Process, type Sheet, type Shows } from "./story";

/** The open window of one process. `pick`: the box somebody pressed; null follows the message. */
export type Inside = Readonly<{ place: Process; direction: Direction; pick: number | null }>;
export type OverviewState = Readonly<{
  way: number; at: number; playing: boolean; agent: string; fault: string | null; missing: string | null;
  /** What somebody wrote into the chat. */ said: string | null;
  inside: Inside | null; opening: boolean; large: boolean;
  /** The text decides what is shown, until somebody uses the drawing. */ follows: boolean;
  /** The section one reads. */ section: string | null;
}>;
export type OverviewAction =
  | { type: "read"; section: string | null } | { type: "show"; shows: Shows; agent?: string } | { type: "touch" } | { type: "follow" }
  | { type: "go"; at: number } | { type: "tick" } | { type: "play" } | { type: "large"; large: boolean }
  | { type: "say"; text: string } | { type: "agent"; agent: string } | { type: "story"; way?: number; fault?: string; missing?: string } | { type: "fault"; fault: string }
  | { type: "open"; place: Process; part?: string; back?: boolean } | { type: "look" } | { type: "turn"; direction: Direction } | { type: "pick"; pick: number } | { type: "close" }
  | { type: "again" } | { type: "opened" };

export const startOf = (opening: boolean, still: boolean): OverviewState =>
  ({ way: 0, at: 0, playing: !opening && !still, agent: "claude", fault: null, missing: null, said: null, inside: null, opening, large: false, follows: true, section: null });
export const planIn = (state: OverviewState): Plan => planOf(state.way, state.agent, state.fault);

function showing(state: OverviewState, shows: Shows): OverviewState {
  const next = { ...state, way: 0, fault: shows.fail ?? null, missing: null, inside: null, opening: false, playing: Boolean(shows.play) }, plan = planIn(next);
  return { ...next, at: shows.fail ? beforeFault(plan) : shows.part ? Math.max(0, stepOfPart(plan, shows.part, Boolean(shows.back))) : 0 };
}
/** The open window goes along to the process the message is in. */
function alongside(state: OverviewState): OverviewState {
  if (!state.inside) return state;
  const plan = planIn(state), step = plan.steps[state.at], place = placeOf(step.id);
  if (isScreen(step.id) || place === "lens") return { ...state, inside: { ...state.inside, pick: null } };
  return { ...state, inside: { place, direction: isBack(plan, state.at) ? "back" : "in", pick: null } };
}
const sectionShows = (id: string | null): Shows => WRITE_UP.sections.find(section => section.id === id)?.show ?? {};

export function overviewReducer(state: OverviewState, action: OverviewAction): OverviewState {
  switch (action.type) {
    case "read": {
      if (action.section === state.section) return state;
      const next = { ...state, section: action.section };
      return state.follows ? showing(next, sectionShows(action.section)) : next;
    }
    case "show": return { ...showing(action.agent ? { ...state, agent: action.agent, said: null } : state, action.shows), follows: true };
    case "touch": return state.follows ? { ...state, follows: false } : state;
    case "follow": return { ...showing(state, sectionShows(state.section)), follows: true };
    case "go": {
      const last = planIn(state).steps.length - 1;
      return alongside({ ...state, at: Math.max(0, Math.min(last, action.at)), playing: false });
    }
    case "tick": {
      if (!state.playing) return state;
      const count = planIn(state).steps.length;
      if (state.at === count - 1 && state.fault) return { ...state, playing: false };
      return alongside({ ...state, at: (state.at + 1) % count });
    }
    case "play": return state.playing ? { ...state, playing: false } : { ...state, playing: true, at: state.at === planIn(state).steps.length - 1 ? 0 : state.at };
    case "large": return { ...state, large: action.large };
    case "say": return { ...state, said: action.text, way: 0, at: 0, fault: null, missing: null, playing: true, inside: null };
    case "agent": return { ...state, agent: action.agent, said: null, at: 0, playing: state.missing === null };
    case "story": {
      const missing = action.missing ?? null;
      return { ...state, way: missing ? LOST[missing].way : action.way ?? 0, fault: action.fault ?? null, missing, said: null, at: 0, playing: !missing, inside: null, follows: false };
    }
    case "fault": {
      if (!FAULTS[action.fault]) return state;
      const next = { ...state, way: 0, fault: action.fault, missing: null, playing: true, inside: state.inside && { ...state.inside, pick: null } };
      return { ...next, at: beforeFault(planIn(next)) };
    }
    case "open": {
      const plan = planIn(state), now = plan.steps[state.at], { place, part } = action;
      if (!part) return { ...state, playing: false, inside: { place, direction: !isScreen(now.id) && placeOf(now.id) === place && isBack(plan, state.at) ? "back" : "in", pick: null } };
      const back = Boolean(action.back), at = plan.steps.findIndex((step, index) => step.id === part && !step.refused && isBack(plan, index) === back), direction = back ? "back" : "in";
      const pick = FLOW[place][direction].findIndex(node => typeof node !== "string" && node.part === part);
      return { ...state, playing: false, at: at >= 0 ? at : state.at, inside: { place, direction, pick: pick >= 0 ? pick : null } };
    }
    case "look": {
      const plan = planIn(state), place = placeOf(plan.steps[state.at].id);
      return place === "lens" ? state : { ...state, playing: false, inside: { place, direction: isBack(plan, state.at) ? "back" : "in", pick: null } };
    }
    case "turn": return state.inside ? { ...state, playing: false, inside: { ...state.inside, direction: action.direction, pick: null } } : state;
    case "pick": return state.inside ? { ...state, playing: false, inside: { ...state.inside, pick: action.pick } } : state;
    case "close": return { ...state, inside: null };
    case "again": return { ...state, way: 0, at: 0, fault: null, missing: null, inside: null, opening: true, playing: false, follows: false };
    case "opened": return state.opening ? { ...state, opening: false, at: 0, playing: true } : state;
  }
}

export type Overview = Readonly<{ state: OverviewState; plan: Plan; sheets: readonly Sheet[]; dispatch: Dispatch<OverviewAction>; onPage(id: string): void }>;
export const OverviewContext = createContext<Overview | null>(null);
export function useOverview(): Overview {
  const overview = useContext(OverviewContext);
  if (!overview) throw new Error("This part of the overview stands outside of it.");
  return overview;
}
