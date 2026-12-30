import type { ReactNode } from "react";
import { ChevronRight, Play } from "lucide-react";
import { AGENT_PROGRAMS } from "../agentPrograms";
import type { GuidePage } from "../themePages";
import { ProgramIcon } from "./partIcons";
import { useOverview } from "./state";
import { isBack, marksIn, placeOf, WRITE_UP, type Section } from "./story";

/** A text whose marked words show their part in the drawing. */
function Marked({ text, section }: { text: string; section: string }) {
  const { state, plan, dispatch } = useOverview(), step = plan.steps[state.at], back = isBack(plan, state.at);
  return <>{marksIn(text).map((piece, index): ReactNode => typeof piece === "string" ? piece
    : <button key={index} type="button" className="kbo-mark" data-place={placeOf(piece.part)} data-now={(state.section === section && !state.fault && !state.missing && step.id === piece.part && back === piece.back) || undefined}
      onClick={() => dispatch({ type: "show", shows: { part: piece.part, back: piece.back } })}>{piece.word}</button>)}</>;
}

function Body({ section }: { section: Section }) {
  const { state, plan, dispatch } = useOverview(), step = plan.steps[state.at], here = state.section === section.id;
  return <>
    {section.body?.map(text => <p key={text}><Marked text={text} section={section.id} /></p>)}
    {section.list && <div className="kbo-list">{section.list.map(([place, name, part, says]) => <button key={place} type="button" data-place={place} data-now={(here && placeOf(step.id) === place) || undefined} onClick={() => dispatch({ type: "show", shows: { part } })}><b>{name}</b><span>{says}</span></button>)}</div>}
    {section.steps && <ol className="kbo-steps">{section.steps.map(([part, text]) => { const parts = [part, ...marksIn(text).flatMap(piece => (typeof piece === "string" ? [] : piece.part))]; return <li key={text} data-place={placeOf(part)} data-now={(!isBack(plan, state.at) && parts.includes(step.id)) || undefined}><Marked text={text} section={section.id} /></li>; })}</ol>}
    {section.plays && <div className="kbo-plays">{section.plays.map(([fault, says]) => <button key={fault} type="button" data-now={state.fault === fault || undefined} onClick={() => dispatch({ type: "show", shows: { fail: fault, play: true } })}><i><Play size={13} fill="currentColor" aria-hidden="true" /></i>{says}</button>)}</div>}
    {section.agents && <div className="kbo-agents" role="group" aria-label="Agent program">{AGENT_PROGRAMS.map(entry => <button key={entry.id} type="button" aria-pressed={entry.id === state.agent} onClick={() => dispatch({ type: "show", shows: { part: "program" }, agent: entry.id })}><ProgramIcon of={entry.id} />{entry.name}</button>)}</div>}
    {section.after && <p><Marked text={section.after} section={section.id} /></p>}
  </>;
}
function ReadOn() {
  const { onPage } = useOverview();
  return <nav className="kbo-next" aria-label="Read on"><small>Read on</small>{WRITE_UP.next.map(({ page, name, note }) => <button key={page} type="button" onClick={() => onPage(page)}><b>{name}</b><span>{note}</span><ChevronRight size={17} aria-hidden="true" /></button>)}</nav>;
}
export const OVERVIEW_PARTS: GuidePage["parts"] = [...WRITE_UP.sections.map(section => ({ id: section.id, title: section.title, body: <Body section={section} /> })), { id: "next", title: null, body: <ReadOn /> }];
