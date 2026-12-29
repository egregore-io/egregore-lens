import { useEffect, useMemo, useRef, useState } from "react";
import { Cable, CornerDownLeft, FileText, SquareTerminal, type LucideIcon } from "lucide-react";
import { HarnessIcon } from "@/ui/extensions/host";
import { AGENT_PROGRAMS, type AgentProgram } from "./agentPrograms";
import { Choice } from "./Choice";
import { colouredCode } from "./colouredCode";
import { ProductMark } from "./marks";
import { usePlaysInView, wait, wantsStill } from "./playing";
import { Strands, type Hop, type Link } from "./Strands";

type Mode = "headless" | "terminal";
type Stop = Readonly<{ id: string; name: string; note: string; says: string }>;

/** The stops between Nexus and one program, in the order a message passes them, and the way back. */
export function stopsOf(program: AgentProgram, mode: Mode): Readonly<{ stops: readonly Stop[]; back: readonly string[] }> | null {
  const daemon: Stop = { id: "daemon", name: "Nexus", note: "routing_turn_exec.rs", says: "Each agent session can run in a different mode. RoutingTurnExec checks how this one is attached and chooses the path: the app server of Codex, a managed terminal, or headless ACP." };
  if (mode === "headless") {
    if (!program.headless) return null;
    const own: Stop = { id: "program", name: program.name, note: program.headless.adapter ? program.id : program.headless.command, says: program.headless.adapter ? "Receives the prompt through its adapter and does the work. It does not need to know that Nexus speaks ACP to the adapter." : "Receives the prompt and does the work. It speaks ACP over standard input and output itself, so no adapter is needed." };
    const engine: Stop = { id: "engine", name: "ACP engine", note: "adapter/engine.rs", says: "All headless agents share this engine. It sends session/prompt, collects the session/update pieces in order, and treats the turn as complete when a stop reason arrives." };
    return program.headless.adapter ? { stops: [daemon, engine, { id: "adapter", name: "Adapter", note: program.headless.adapter, says: `${program.name} does not speak ACP. This small process translates between ACP on the Nexus side and the protocol of ${program.name} on the other.` }, own], back: ["program", "adapter", "engine", "daemon"] }
      : { stops: [daemon, engine, own], back: ["program", "engine", "daemon"] };
  }
  const own: Stop = { id: "program", name: program.name, note: "its own screen", says: "Runs in a real terminal, just as if you had started it yourself. You can open that terminal at any time and type alongside Nexus." };
  const read: Stop = { id: "read", name: "Output reader", note: program.headed.where, says: `Terminal output mixes words with colours and redrawn lines. Where a program offers a structured source, Nexus reads that instead. For ${program.name} it reads ${program.headed.comesBack}.` };
  return program.headed.goesIn === "server"
    ? { stops: [daemon, { id: "server", name: "App server", note: "turn/start", says: "Replies and approvals are hard to follow when text is pasted into a terminal. Codex offers an app server, so Nexus sends each message to it as a structured turn/start request." }, own, read], back: ["program", "read", "daemon"] }
    : { stops: [daemon, { id: "mux", name: "Terminal", note: "nexus mux-host", says: "If the daemon owned the terminal, restarting Nexus would end the agent. A separate nexus mux-host process therefore holds it, one per agent. Nexus pastes each message as one block, so that a text of several lines is not submitted early." }, own, read], back: ["program", "read", "daemon"] };
}
const IN = (program: AgentProgram, mode: Mode) => mode === "headless" ? `{\n  "method": "session/prompt",\n  "params": {\n    "sessionId": "s-7",\n    "prompt": [{ "type": "text", "text": "Is the build green?" }]\n  }\n}`
  : program.headed.goesIn === "server" ? `{\n  "method": "turn/start",\n  "params": {\n    "threadId": "t-3",\n    "input": [{ "type": "text", "text": "Is the build green?" }]\n  }\n}` : `<nexus-batch>\n  <nexus from="Ada" kind="human">\n    Is the build green?\n  </nexus>\n</nexus-batch>`;
const OUT = (mode: Mode) => mode === "headless" ? `{\n  "method": "session/update",\n  "params": {\n    "update": {\n      "sessionUpdate": "agent_message_chunk",\n      "content": { "type": "text", "text": "Yes. All " }\n    }\n  }\n}` : `{\n  "event": "agent.update",\n  "kind": "text",\n  "turnId": "t-3",\n  "text": "Yes. All "\n}`;
const SIGN: Readonly<Record<string, LucideIcon>> = { engine: Cable, adapter: CornerDownLeft, mux: SquareTerminal, server: Cable, read: FileText };

/** How Nexus speaks with one agent program, without a window and in a terminal. */
export function AgentWays() {
  const box = useRef<HTMLDivElement>(null), touched = useRef(false);
  const [id, setId] = useState("claude"), [mode, setMode] = useState<Mode>("headless"), [hop, setHop] = useState<Hop | null>(null), [lit, setLit] = useState<string | null>(null), [seen, setSeen] = useState(false);
  const program = AGENT_PROGRAMS.find(entry => entry.id === id)!;
  const way = useMemo(() => stopsOf(program, mode), [program, mode]);
  const links = useMemo<readonly Link[]>(() => {
    if (!way) return [];
    const there = way.stops.filter(stop => stop.id !== "read").map(stop => stop.id), pairs = [there, way.back].flatMap(list => list.slice(1).map((to, at) => [list[at], to] as const));
    return pairs.filter(([a, b], at) => pairs.findIndex(([c, d]) => (a === c && b === d) || (a === d && b === c)) === at).map(([from, to]) => ({ from, to }));
  }, [way]);
  useEffect(() => {
    if (!seen || !way || wantsStill()) return;
    let on = true;
    const there = way.stops.filter(stop => stop.id !== "read").map(stop => stop.id);
    void (async () => {
      for (let round = 0; round < 3 && on; round += 1) for (const list of [there, way.back]) {
        setLit(list[0]); await wait(500);
        for (let at = 1; at < list.length && on; at += 1) { setHop({ from: list[at - 1], to: list[at], since: performance.now(), ms: 620 }); await wait(620); if (!on) return; setHop(null); setLit(list[at]); await wait(620); }
        await wait(500);
      }
      if (on) setLit(null);
    })();
    return () => { on = false; setHop(null); setLit(null); };
  }, [seen, way]);
  usePlaysInView(box, () => setSeen(true), () => setSeen(false));
  // Untouched, the page shows one program after the other.
  useEffect(() => {
    if (!seen || wantsStill()) return;
    const next = window.setInterval(() => { if (touched.current) return; const following = AGENT_PROGRAMS[(AGENT_PROGRAMS.findIndex(entry => entry.id === id) + 1) % AGENT_PROGRAMS.length]; setId(following.id); setMode(following.headless ? "headless" : "terminal"); }, 9000);
    return () => window.clearInterval(next);
  }, [seen, id]);
  return (
    <div className="kb-ways">
      <div className="kb-ways-pick"><div role="group" aria-label="Agent programs">{AGENT_PROGRAMS.map(entry => <button key={entry.id} type="button" aria-pressed={entry.id === id} onClick={() => { touched.current = true; setId(entry.id); if (!entry.headless) setMode("terminal"); }}><HarnessIcon harness={entry.id} size={18} />{entry.name}</button>)}</div>
        <Choice label="Way" value={mode} options={[["headless", "Headless"], ["terminal", "With a terminal"]]} onChange={next => { touched.current = true; setMode(next); }} /></div>
      <div className="kb-ways-stage" ref={box} data-mode={mode}>
        <Strands box={box} links={links} hop={hop} />
        {way ? <ol>{way.stops.map(stop => { const Sign = SIGN[stop.id]; return <li key={stop.id} data-node={stop.id} data-lit={lit === stop.id || undefined}><i>{Sign ? <Sign size={19} strokeWidth={1.6} aria-hidden="true" /> : stop.id === "daemon" ? <ProductMark of="nexus" kind="small" /> : <HarnessIcon harness={id} size={20} />}</i><b>{stop.name}</b><small>{stop.note}</small></li>; })}</ol>
          : <p>{program.name} has no way to run without a terminal.</p>}
      </div>
      {way && <><ol className="kb-ways-says">{way.stops.map(stop => <li key={stop.id} data-now={lit === stop.id || undefined}><b>{stop.name}</b> {stop.says}</li>)}</ol>
        <div className="kb-ways-code">{[["What goes in", IN(program, mode)], ["What comes back", OUT(mode)]].map(([name, text]) => <figure key={name} className="kb-code"><div className="kb-code-head"><span>{name}</span></div><pre>{text.startsWith("<") ? text : colouredCode("frame.json", text)}</pre></figure>)}</div></>}
      {program.note && <p className="kb-note">{program.note}</p>}
    </div>
  );
}
