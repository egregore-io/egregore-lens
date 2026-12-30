import { AGENT_PROGRAMS } from "../agentPrograms";
import { useOverview } from "./state";
import { FAULTS, isScreen, PART_WORDS, PLACE_NAMES, placeOf, WITHOUT } from "./story";

/** What happens in this step, in plain words. */
export function Says() {
  const { state: { at, agent, fault, missing, playing, inside }, plan, dispatch } = useOverview();
  const step = plan.steps[at], words = PART_WORDS[step.id], wrong = fault ? FAULTS[fault] : null, ended = step.refused || step.over, away = isScreen(step.id);
  if (missing) return <div className="kbo-says" data-missing="" aria-live="polite"><p className="kbo-count">Without {missing}</p><h4 data-mood="bad">What stops</h4><p>{WITHOUT[missing].stops}</p><h4 data-mood="back">What goes on</h4><p>{WITHOUT[missing].stays}</p></div>;
  const name = ended ? (wrong!.good ? "It goes well" : step.over ? "What you see" : "It stops here") : step.id === "program" ? AGENT_PROGRAMS.find(entry => entry.id === agent)!.name : words.name;
  return <div className="kbo-says" data-place={placeOf(step.id)} data-bad={ended && !wrong!.good ? "" : undefined} data-behind={inside ? "" : undefined} aria-live={playing ? "off" : "polite"}>
    <p className="kbo-count">{ended ? wrong!.name : `${at + 1} of ${plan.steps.length}${away ? "" : `, ${PLACE_NAMES[placeOf(step.id)]}`}`}</p>
    <h4>{name}</h4><p className="kbo-is">{step.refused ? wrong!.says : step.over ? wrong!.you : words.is}</p>{!ended && <p className="kbo-does">{words.does}</p>}
    {!away && <button type="button" className="kbo-key" onClick={() => dispatch({ type: "look" })}>Look inside</button>}
  </div>;
}
