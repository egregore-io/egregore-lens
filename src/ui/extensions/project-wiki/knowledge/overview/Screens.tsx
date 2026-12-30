import type { FormEvent, RefObject } from "react";
import { ArrowUp } from "lucide-react";
import { AGENT_PROGRAMS } from "../agentPrograms";
import { ProgramIcon } from "./partIcons";
import { useOverview } from "./state";
import { COMMENT, FAR, FAULTS, isScreen, OLD_CHAT, PHONE, TALK } from "./story";

/** The chat and the terminal: what one sees oneself while the message is on its way. */
export function Screens({ chat, terminal }: { chat: RefObject<HTMLDivElement>; terminal: RefObject<HTMLDivElement> }) {
  const { state: { way, at, agent, fault, said }, plan, dispatch } = useOverview();
  const [asks, doing, result, answer] = TALK[agent], mine = said ?? asks, program = AGENT_PROGRAMS.find(entry => entry.id === agent)!, ids = plan.steps.map(step => step.id), now = ids[at], step = plan.steps[at];
  const first = ids.indexOf("program"), works = ids.indexOf("program", first + 1), home = ids.lastIndexOf(way === PHONE ? "phone" : "lens"), stored = ids.indexOf("store"), back = home > 0 && at >= home, wrong = fault ? FAULTS[fault] : null;
  const send = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("message") as HTMLInputElement, text = field.value.trim();
    if (text) { field.value = ""; dispatch({ type: "say", text }); }
  };
  const over = Boolean(wrong) && (step.over || (step.refused && fault === "agent"));
  const talk = wrong
    ? fault === "agent" ? <p data-quiet="">{over ? wrong.you : "You are not even here right now."}</p>
      : <><p data-mine="">{mine}<small>{over ? (wrong.good ? "Arrived" : "Not delivered") : "Sending"}</small></p>{over && <p data-mood={wrong.good ? "back" : "bad"}>{wrong.you}</p>}</>
    : way === OLD_CHAT ? back ? <><p data-mine="">{mine}</p><p>{answer}</p><p data-mine="">And the pictures?</p><p>Checked. They load.</p></> : <p data-quiet="">Opening the chat</p>
      : <><p data-mine="">{mine}<small>{stored > 0 && at > stored ? "Arrived" : "Sending"}</small></p>{back ? <p>{answer}</p> : works > 0 && at >= works && <p data-quiet="">{doing}</p>}</>;
  const reads = first > 0 && at >= first && !wrong, done = works > 0 && at >= works;
  return <div className="kbo-screens">
    <div ref={chat} className="kbo-screen" data-screen="chat" data-here={at === 0 || at === home || isScreen(now) || now === "host" || undefined}>
      <header><b>{way === PHONE ? "Lens on your phone" : way === FAR ? "Another computer" : way === COMMENT ? "A comment in Lens" : "Lens"}</b><small>{way === FAR ? "Ben" : program.name}</small></header>
      <div className="kbo-talk">{talk}</div>
      <form onSubmit={send}><input name="message" aria-label="Write to the agent" placeholder="Write something" maxLength={34} autoComplete="off" /><button type="submit" aria-label="Send"><ArrowUp size={16} strokeWidth={2} /></button></form>
    </div>
    <div ref={terminal} className="kbo-screen" data-screen="term" data-here={now === "program" || undefined}>
      <header><ProgramIcon of={agent} /><b>{program.name}</b><small>terminal</small></header>
      <div className="kbo-term"><p><em>{program.sign}</em> {reads ? mine : <u />}</p>{reads && (done ? <><p data-quiet="">{doing}</p><p data-mood="back">{result}</p><p>{answer}</p><p><em>{program.sign}</em> <u /></p></> : <p><u /></p>)}</div>
      <div className="kbo-programs" role="group" aria-label="Agent program">{AGENT_PROGRAMS.map(entry => <button key={entry.id} type="button" title={entry.name} aria-label={entry.name} aria-pressed={entry.id === agent} onClick={() => dispatch({ type: "agent", agent: entry.id })}><ProgramIcon of={entry.id} /></button>)}</div>
    </div>
  </div>;
}
