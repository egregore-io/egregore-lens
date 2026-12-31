import { Input } from "@/ui/design/primitives";
import { CopyWord } from "@/ui/design/motion/CopyWords";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowUp, Pause, Play, Plus, SkipForward } from "lucide-react";
import { HarnessIcon } from "@/ui/extensions/host";
import { AGENT_PROGRAMS } from "./agentPrograms";
import { ElectronMark } from "./ElectronMark";
import { Lines, type Hop, type Link } from "./DrawingLines";
import { Detail, groupOf, type Group, type Inner } from "./drawingParts";
import { CLOSED, drawingAsText, LINKS, PARTS, WAYS, WITHOUT, type Step } from "./drawingStory";
import "./drawing.css";

const TALK: Record<string, [string, string, string, string]> = { claude: ["Is the build green?", "Running npm test", "284 passed", "Yes. All 284 tests passed."], codex: ["Why is it slow?", "Reading the profile", "one loop, 1.2 s", "One loop reads every file twice."], agy: ["Check it on Windows.", "Opening the page", "3 pictures taken", "Looks right in all three sizes."], opencode: ["Rename the button.", "Editing 2 files", "saved", "Done. It says Send now."], hermes: ["What changed today?", "Reading 14 commits", "2 of them large", "Mostly the new search."], pi: ["Tidy this function.", "Editing 1 file", "saved", "Shorter by twelve lines."] };
const lens = groupOf("lens");
const GROUPS: Record<string, Group> = { mainbox: { ...lens, id: "mainbox", name: "Main process", note: PARTS.main.note, sign: <ElectronMark size={24} />, parts: ["list", "main", "key", "python", "host", "line"].map(id => lens.parts.find(part => part.id === id)!) },
  bridge: { ...groupOf("bridge"), parts: ["sock", "lanes", "pass", "db", "wal", "live"].map(id => groupOf("bridge").parts.find(part => part.id === id)!) }, daemon: { ...groupOf("daemon"), parts: ["check", "once", "store", "pact", "hub", "route", "plugins", "jobs"].map(id => groupOf("daemon").parts.find(part => part.id === id)!) },
  agents: { ...groupOf("agents"), name: "The way to it", parts: ["reader", "mux", "server", "acp", "adapter"].map(id => groupOf("agents").parts.find(part => part.id === id)!) }, outside: { ...groupOf("outside"), note: PARTS.outside.note } };
const ownerOf: Record<string, string> = Object.fromEntries(Object.values(GROUPS).flatMap(group => group.parts.map(part => [part.id, group.id])));
/** Where the parts stand, as [column, row], so that a message goes in on the left, out on the right, and crosses nothing. */
const THREE: Record<string, [number, number | string]> = { list: [1, 1], main: [2, 1], key: [3, 1], host: [1, 2], python: [2, 2], line: [3, 2], sock: [1, 1], wal: [2, 1], db: [3, 1], pass: [1, 2], lanes: [2, 2], live: [3, 2],
  check: [1, 1], once: [1, 2], store: [1, 3], plugins: [2, 1], jobs: [2, 2], hub: [3, 1], pact: [3, 2], route: [3, 3], gateway: [1, "1 / 3"], relay: [2, "1 / 3"], phone: [3, 1], far: [3, 2] };
const TWO: Record<string, string[]> = { mainbox: ["list", "main", "host", "key", "python", "line"], bridge: ["sock", "db", "lanes", "wal", "pass", "live"], daemon: ["check", "hub", "once", "pact", "store", "route", "jobs", "plugins"], outside: ["gateway", "relay", "far", "phone"] };
const GONE: Record<string, string[]> = { "the Gateway": ["gateway", "phone", "far"], "the relay": ["relay"], "the bridge": GROUPS.bridge.parts.map(part => part.id), Nexus: [...GROUPS.bridge.parts, ...GROUPS.daemon.parts, ...GROUPS.agents.parts, ...GROUPS.outside.parts].map(part => part.id).concat("program"), Lens: [...GROUPS.mainbox.parts.map(part => part.id), "lens", "phone"] };
const nap = (ms: number) => new Promise<void>(done => setTimeout(done, ms)), still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Two stores one can see on the closed daemon too. */
const CHIPS = ["store", "pact"];
/** How a message travels through Lens and Nexus. A part opens where it stands, and the message then runs through what is inside. */
export function MessageDrawing() {
  const box = useRef<HTMLDivElement>(null), [open, setOpen] = useState<readonly string[]>([]), openRef = useRef(open);
  const [agent, setAgent] = useState("claude"), [turning, setTurning] = useState(false), [own, setOwn] = useState("");
  const [talk, setTalk] = useState({ typed: "", mine: "", state: "", answer: "", term: [] as string[] });
  const [hop, setHop] = useState<Hop | null>(null), [lit, setLit] = useState<string | null>(null), [word, setWord] = useState<{ n: number; of: number; name: string; says: string } | null>(null);
  const [way, setWay] = useState(0), [loss, setLoss] = useState<string | null>(null), [picked, setPicked] = useState<Inner | null>(null), [copied, setCopied] = useState(false);
  const [run, setRun] = useState<{ way: number; agents: string[]; text: string | null; key: number } | null>(() => still() ? null : { way: 0, agents: AGENT_PROGRAMS.map(entry => entry.id), text: null, key: 0 }), paused = useRef(false), skip = useRef(false), [isPaused, setPaused] = useState(false);
  openRef.current = open; paused.current = isPaused;
  const seat = (id: string, who: string, opened = openRef.current) => id === "program" ? who : CHIPS.includes(id) ? id : ownerOf[id] && !opened.includes(ownerOf[id]) ? (ownerOf[id] === "agents" ? null : ownerOf[id]) : id;
  const nameOf = (id: string, who: string): string => id === "program" || AGENT_PROGRAMS.some(entry => entry.id === id) ? AGENT_PROGRAMS.find(entry => entry.id === who)!.name : (GROUPS[id] ?? PARTS[id]).name;

  useEffect(() => {
    if (!run) return;
    let on = true, facing = agent;
    const rest = async (ms: number, stop = true) => { for (let gone = 0; on && gone < ms && !(stop && skip.current); gone += 40) await nap(40); if (!stop) return; while (on && paused.current && !skip.current) await nap(60); skip.current = false; };
    const total = (who: string) => { let last: string | null = null, sum = 0; for (const [id, , , quick] of WAYS[run.way].steps(who)) { const here = seat(id, who); if (here && here !== last) { last = here; if (!quick) sum += 1; } } return sum; };
    const say = (patch: Partial<typeof talk>) => { if (on) setTalk(old => ({ ...old, ...patch })); };
    void (async () => {
      for (const who of run.agents) {
        if (who !== facing) { setTurning(true); await nap(250); if (!on) return; setAgent(who); facing = who; setTurning(false); }
        const [asks, does, result, answers] = TALK[who], text = run.text ?? asks, steps: readonly Step[] = WAYS[run.way].steps(who), typed = run.way === 0, chat = typed || run.way === 3, words = answers.split(" "), first = words.slice(0, Math.ceil(words.length / 2)).join(" ");
        if (chat) { say({ typed: "", mine: "", state: "", answer: "", term: [] }); await rest(350, false); if (typed && !run.text) for (let at = 1; at <= text.length && on; at += 1) { say({ typed: text.slice(0, at) }); await rest(34, false); } }
        let last: string | null = null, count = 0, arrived = false, came = 0;
        for (const [at, [id, says, carries, quick]] of steps.entries()) {
          if (!on) return;
          const here = seat(id, who), fine = id === "program" || here === id;
          if (typed && at === 1) say({ typed: "", mine: text, state: "Sending" });
          if (!typed && chat && id === "main" && !arrived) say({ mine: text, state: "From your phone" });
          if (here && here !== last) {
            const root = box.current!, has = last && root.querySelector(`[data-node="${last}"]`) && root.querySelector(`[data-node="${here}"]`);
            const holds = (a: string, b: string) => ownerOf[a] === b, touching = (a: string | null, b: string) => a && (holds(a, b) || holds(b, a) || (a === "bridge" && holds(b, "daemon") && !openRef.current.includes("daemon")) || [a, b].every(entry => entry === "bridge" || entry === "daemon"));
            if (has && carries && !touching(last, here)) { const inside = ownerOf[last!] && ownerOf[last!] === ownerOf[here], ms = (inside ? 460 : 680) * (quick ? .55 : 1); setLit(null); const post = (id: string) => (CHIPS.includes(id) && !openRef.current.includes("daemon") ? "daemon" : id); setHop({ from: post(last!), to: post(here), since: performance.now(), ms, word: carries }); await rest(ms, false); if (!on) return; setHop(null); }
            setLit(here); last = here;
            if (quick) { await rest(170, false); if (!on) return; }
            else {
              const spoken = fine || run.way !== 0 ? says : CLOSED[here]?.[at > steps.findIndex(step => step[0] === "program") ? 1 : 0] ?? says;
              count += 1; setWord({ n: count, of: total(who), name: nameOf(here, who), says: spoken });
              // As long as it takes to read it.
              await rest(620 + spoken.split(" ").length * 165); if (!on) return;
            }
          }
          if (chat && id === "store") say({ state: "Accepted" });
          if (chat && id === "program" && !arrived) { arrived = true; say({ state: "Delivered", term: [text] }); await rest(300, false); say({ term: [text, does] }); await rest(600, false); say({ term: [text, does, result] }); await rest(400, false); }
          else if (chat && id === "program" && arrived) { came += 1; say({ term: [text, does, result, came === 1 && typed ? first : answers] }); }
          if (typed && id === "lens" && at > 0) say({ answer: came < 2 ? first : answers });
          if (!typed && chat && id === "phone" && at > 0) say({ answer: answers });
        }
        await rest(1700); if (!on) return; setLit(null);
      }
      setRun(null);
    })();
    return () => { on = false; setHop(null); setLit(null); setTurning(false); };
  }, [run]);

  const start = (which: number, agents?: string[], text: string | null = null) => { alone.current = false; skip.current = false; setWay(which); setLoss(null); setPicked(null); setPaused(false); if (which && which !== 3) { const who = (agents ?? [agent])[0], [asks, does, result, answers] = TALK[who]; setTalk({ typed: "", mine: asks, state: "Delivered", answer: answers, term: [asks, does, result, answers] }); } setRun({ way: which, agents: agents ?? [agent], text, key: Date.now() }); };
  const next = () => { setPaused(true); skip.current = true; };
  useEffect(() => { const key = (event: KeyboardEvent) => { const at = event.target as HTMLElement; if (event.key === "ArrowRight" && run && !at.closest("input") && (at === document.body || at.closest(".kb-page"))) { event.preventDefault(); next(); } }; addEventListener("keydown", key); return () => removeEventListener("keydown", key); }, [run]);
  // With everything open the drawing is taller than the page: it follows the message, until one scrolls oneself.
  const alone = useRef(false);
  useEffect(() => { const page = box.current!.closest(".kb-page")!, mine = () => { alone.current = true; }; page.addEventListener("wheel", mine, { passive: true }); page.addEventListener("pointerdown", mine); return () => { page.removeEventListener("wheel", mine); page.removeEventListener("pointerdown", mine); }; }, []);
  useEffect(() => { if (lit && open.length && !alone.current && !still()) box.current!.querySelector(`[data-node="${lit}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [lit]);
  const need: Record<number, string[]> = { 2: ["mainbox"], 3: ["outside"], 4: ["outside"] };
  const goneIds = loss ? GONE[loss] : [], isGone = (id: string) => goneIds.includes(id) || (GROUPS[id]?.parts.every(part => goneIds.includes(part.id)) ?? false);
  const links = useMemo<Link[]>(() => {
    const seen = new Map<string, Link>();
    for (const link of LINKS) for (const who of link.from === "program" || link.to === "program" ? [agent] : [""]) {
      const post = (id: string) => { const here = seat(id, who, open); return here && CHIPS.includes(here) && !open.includes("daemon") ? "daemon" : here; }, from = post(link.from), to = post(link.to);
      if (!from || !to || from === to || ownerOf[from] === to || ownerOf[to] === from || (CHIPS.includes(from) && CHIPS.includes(to)) || (CHIPS.includes(to) && from === "bridge") || [from, to].every(id => id === "bridge" || id === "daemon")) continue;
      if (link.faint && [from, to].some(id => GROUPS[id])) continue;
      const whole = GROUPS[from] && GROUPS[to];
      const key = [from, to].sort().join("|"), old = seen.get(key), next: Link = { ...link, only: link.only && !whole, from, to, gone: isGone(from) || isGone(to) };
      if (!old || (old.faint && !link.faint) || (old.only && !link.only)) seen.set(key, next);
    }
    if (!open.includes("agents")) { const hub = open.includes("daemon"); for (const entry of AGENT_PROGRAMS) seen.set(`d|${entry.id}`, { from: hub ? "route" : "daemon", to: entry.id, ...(entry.id === agent ? {} : { faint: true, many: 3 }), gone: isGone("program") }); if (hub) seen.set("back", { from: agent, to: "hub", many: 4, gone: isGone("program") }); }
    if (!open.includes("mainbox")) seen.set("gm", { from: open.includes("outside") ? "gateway" : "outside", to: "mainbox", many: 5, gone: isGone("outside") });
    return [...seen.values()];
  }, [open, agent, loss]);
  const toggle = (id: string) => { setOpen(old => old.includes(id) ? old.filter(entry => entry !== id) : [...old, id]); setPicked(null); };
  const middle = ["bridge", "daemon", "outside"].some(id => open.includes(id)), columns = Number(open.includes("mainbox")) + Number(middle) + Number(open.includes("agents")), any = columns > 0;
  const many = columns > 1, fr = [many ? 2 : any ? 2.1 : 3, open.includes("mainbox") ? (columns > 1 ? 3.4 : 5.2) : any ? 1.65 : 2.4, middle ? (many ? 4 : 6.2) : any ? 2.1 : 2.8, open.includes("agents") ? (columns > 1 ? 2.75 : 3.6) : .55, many ? 2 : any ? 2.2 : 3.2];
  const inside = (group: Group) => <div className="kb-draw-in"><div><div className="kb-draw-grid" data-two={columns > 1 || undefined} data-of={group.id}>{(columns > 1 && TWO[group.id] ? TWO[group.id].map(id => group.parts.find(part => part.id === id)!) : group.parts).map(part => <button key={part.id} type="button" data-node={part.id} style={columns > 1 || !THREE[part.id] ? undefined : { gridColumn: THREE[part.id][0], gridRow: THREE[part.id][1] }} data-tone={part.tone ?? group.tone} data-lit={lit === part.id || undefined} data-gone={isGone(part.id) || undefined} aria-pressed={picked?.id === part.id} onClick={() => { if (picked?.id !== part.id) setPaused(true); setPicked(picked?.id === part.id ? null : part); }}><i>{part.sign}</i><b>{part.name}</b><small>{part.note}</small></button>)}</div></div></div>;
  const card = (id: string, extra?: ReactNode) => { const group = GROUPS[id], on = open.includes(id); return <div className="kb-draw-card" data-of={id} data-node={id} data-open={on || undefined} data-tone={group.tone} data-lit={lit === id || undefined} data-gone={isGone(id) || undefined}><button type="button" className="kb-draw-head" aria-expanded={on} onClick={() => toggle(id)}><i>{group.sign}</i><b>{group.name}</b><small>{group.note}</small><u /></button>{extra}{id === "daemon" && !on && <div className="kb-draw-chips">{CHIPS.map(chip => { const part = group.parts.find(entry => entry.id === chip)!; return <span key={chip} data-node={chip} data-lit={lit === chip || undefined}>{part.sign}{part.name}</span>; })}</div>}{inside(group)}</div>; };
  const program = AGENT_PROGRAMS.find(entry => entry.id === agent)!, info = loss ? WITHOUT[loss] : null, all = Object.keys(GROUPS);
  return <>
    <div className="kb-draw-stage" data-tight={any || undefined} data-many={columns > 1 || undefined} ref={box} style={{ "--columns": fr.map(value => `minmax(0, ${value}fr)`).join(" ") } as CSSProperties}>
      <Lines box={box} links={links} hop={hop} />
      <div className="kb-scene-window" data-node="lens" data-gone={isGone("lens") || undefined}><header><b>Lens</b><small>{program.name}</small></header>
        <div className="kb-scene-chat">{talk.mine && <p data-mine="">{talk.mine}<small>{talk.state}</small></p>}{talk.answer && <p>{talk.answer}</p>}</div>
        <form onSubmit={event => { event.preventDefault(); const text = own.trim(); setOwn(""); start(0, [agent], text || null); }}><Input bare aria-label="Send your own" placeholder={any ? "Write" : "Write something"} maxLength={34} value={talk.typed || own} onFocus={() => { if (run) { setRun(null); setTalk(old => ({ ...old, typed: "" })); } }} onChange={event => setOwn(event.target.value)} /><button type="submit" aria-label="Send"><ArrowUp size={16} /></button></form></div>
      {card("mainbox")}
      <div className="kb-draw-stack">{card("bridge")}{card("daemon")}{card("outside")}</div>
      <div className="kb-draw-agents" data-open={open.includes("agents") || undefined}><div className="kb-draw-way">{open.includes("agents") && <p>How Nexus reaches {program.name}</p>}{inside(GROUPS.agents)}</div><div className="kb-scene-agents">{AGENT_PROGRAMS.map(entry => <button key={entry.id} type="button" data-node={entry.id} aria-pressed={entry.id === agent} title={entry.name} aria-label={entry.name} data-lit={lit === entry.id || undefined} data-gone={isGone("program") || undefined} onClick={() => start(way, [entry.id])}><HarnessIcon harness={entry.id} size={22} /></button>)}<button type="button" className="kb-draw-more" aria-expanded={open.includes("agents")} aria-label="How Nexus reaches them" title="How Nexus reaches them" onClick={() => toggle("agents")}><Plus size={18} /></button></div></div>
      <div className="kb-scene-turn"><div key={agent} className="kb-scene-window" data-turning={turning || undefined} data-gone={isGone("program") || undefined}><header><HarnessIcon harness={agent} size={17} /><b>{program.name}</b><small>terminal</small></header><div className="kb-scene-terminal">{talk.term.map((line, at) => <p key={at}>{at === 0 && <i>{program.sign} </i>}{line}</p>)}<p><i>{program.sign} </i><u /></p></div></div></div>
    </div>
    {picked && <div className="kb-draw-more-of" ref={here => here?.scrollIntoView({ block: "nearest", behavior: still() ? "auto" : "smooth" })}><Detail group={GROUPS[ownerOf[picked.id]]} part={picked} /></div>}
    <div className="kb-draw-bar"><div className="kb-draw-far"><i style={{ transform: `scaleX(${run && word && !loss ? word.n / word.of : 0})` }} /></div><div className="kb-draw-says" aria-live="polite">{info ? <p><b>Stops:</b> {info.stops} <b>Goes on:</b> {info.stays}{info.also && <> {info.also}</>}</p> : word && run ? <p key={word.n + word.name}><span>{word.n}</span><b>{word.name}</b> {word.says}</p>  : WAYS[way].note && !loss ? <p className="kb-draw-note">{WAYS[way].note}</p> : <p>Press a part with a plus to open it. The message then runs through it.</p>}</div>
      <div className="kb-draw-ways"><button type="button" className="kb-arch-run" aria-label={run && !isPaused ? "Pause" : "Play"} onClick={() => { if (run) setPaused(!isPaused); else start(way); }}>{run && !isPaused ? <Pause size={15} /> : <Play size={15} />}</button><button type="button" className="kb-arch-run" aria-label="Next step" title="Next step" disabled={!run} onClick={next}><SkipForward size={15} /></button>{WAYS.map((entry, at) => <button key={entry.name} type="button" aria-pressed={!loss && at === way} onClick={() => { const more = (need[at] ?? []).filter(id => !open.includes(id)); if (more.length) setOpen(old => [...old, ...more]); start(at); }}>{entry.name}</button>)}</div>
      <div className="kb-draw-ways"><span>Without</span>{Object.keys(GONE).map(name => <button key={name} type="button" aria-pressed={loss === name} onClick={() => { setRun(null); setPicked(null); setLoss(old => old === name ? null : name); }}>{name}</button>)}<button type="button" className="kb-draw-all" onClick={() => { void navigator.clipboard?.writeText(drawingAsText()).then(() => setCopied(true), () => {}); }}><CopyWord copied={copied} before="Copy for an LLM" /></button><button type="button" onClick={() => { alone.current = false; setOpen(open.length === all.length ? [] : all); }}>{open.length === all.length ? "Close all" : "Open all"}</button></div></div>
  </>;
}
