import { useEffect, useRef, useState } from "react";
import { ArrowUp, MousePointer2, Pause, Play } from "lucide-react";
import { travel, usePlaysInView, wait, wantsStill } from "../../knowledge/playing";
import { RingFigure } from "./RingFigure";
import "./films.css";

const QUESTION = "Is the build green?", ANSWER = "Yes. All 284 tests passed.", WORK = ["Running npm test", "284 passed"];
const DONE = ["Who is it? You.", "Written down.", "builder is awake.", "Has arrived."];
const ROUNDS = 2;
type State = Readonly<{ typed: string | null; sent: "" | "Sending" | "Accepted" | "Delivered"; answered: boolean; /** Lines in the terminal; -1 while it waits. */ lines: number; done: number; pressed: boolean }>;
const EMPTY: State = { typed: "", sent: "", answered: false, lines: -1, done: 0, pressed: false };
const END: State = { typed: null, sent: "Delivered", answered: true, lines: 4, done: 4, pressed: false };

/** One question seen from both sides: it leaves one window and arrives in the other. It plays in view and rests on the last picture. */
export default function QuestionAndAnswer() {
  const box = useRef<HTMLDivElement>(null), packet = useRef<HTMLSpanElement>(null), pointer = useRef<HTMLSpanElement>(null), touched = useRef(false);
  const [playing, setPlaying] = useState(false), [state, setState] = useState<State>(END);
  usePlaysInView(box, () => { if (!touched.current && !wantsStill()) setPlaying(true); }, () => setPlaying(false));
  useEffect(() => {
    if (!playing) return;
    let on = true;
    const say = (next: Partial<State>) => { if (on) setState(old => ({ ...old, ...next })); };
    const at = (name: string, across: number, down: number): [number, number] => {
      const root = box.current!.getBoundingClientRect(), it = box.current!.querySelector(`[data-place="${name}"]`)!.getBoundingClientRect();
      return [it.left - root.left + it.width * across, it.top - root.top + it.height * down];
    };
    // Where the windows stand below each other the message goes down and not across.
    const spot = (name: "app" | "daemon" | "terminal") => {
      const [app, terminal, daemon] = [at("app", .5, .5), at("terminal", .5, .5), at("daemon", .5, .5)];
      if (name === "daemon") return daemon;
      if (terminal[1] - app[1] < 80) return [name === "app" ? at("app", .92, 0)[0] : at("terminal", .12, 0)[0], daemon[1]] as const;
      return [daemon[0], name === "app" ? at("app", 0, .97)[1] : at("terminal", 0, .06)[1]] as const;
    };
    const fly = async (from: "app" | "daemon" | "terminal", to: "app" | "daemon" | "terminal", word: string, ms: number) => {
      if (!packet.current) return;
      packet.current.textContent = word;
      const through = from !== "daemon" && to !== "daemon" ? [spot("daemon")] : [];
      await travel(packet.current, [spot(from), ...through, spot(to)], ms);
      if (packet.current) packet.current.hidden = true;
    };
    void (async () => {
      const steps: readonly (() => Promise<unknown> | void)[] = [
        () => { say(EMPTY); if (pointer.current) pointer.current.hidden = true; return wait(500); },
        ...[...QUESTION].map((_, letter) => () => { say({ typed: QUESTION.slice(0, letter + 1) }); return wait(46); }),
        () => travel(pointer.current, [at("field", .7, 1.6), at("send", .6, .6)], 480),
        () => { say({ pressed: true }); return wait(240); },
        () => { say({ typed: null, sent: "Sending", pressed: false }); if (pointer.current) pointer.current.hidden = true; },
        () => fly("app", "daemon", "message", 760),
        () => { say({ done: 1 }); return wait(420); },
        () => { say({ done: 2, sent: "Accepted" }); return wait(520); },
        () => { say({ done: 3 }); return fly("daemon", "terminal", "message", 760); },
        () => { say({ lines: 1 }); return wait(420); },
        () => fly("terminal", "daemon", "seen", 620),
        () => { say({ done: 4, sent: "Delivered" }); return wait(350); },
        () => { say({ lines: 2 }); return wait(850); },
        () => { say({ lines: 3 }); return wait(500); },
        () => { say({ lines: 4 }); return fly("terminal", "app", "answer", 1150); },
        () => { say({ answered: true }); return wait(2600); },
      ];
      for (let round = 0; round < ROUNDS; round += 1) for (const step of steps) { if (!on) return; await step(); }
      if (on) setPlaying(false);
    })();
    const moved = [packet.current, pointer.current];
    return () => { on = false; for (const one of moved) if (one) { one.getAnimations?.().forEach(move => move.cancel()); one.hidden = true; } setState(END); };
  }, [playing]);
  const terminal = [`> ${QUESTION}`, ...WORK, ANSWER].slice(0, Math.max(0, state.lines));
  return <div className="docs-film">
    <div className="docs-film-box docs-film-sides" data-playing={playing || undefined}>
      <div className="docs-film-scene" ref={box}>
        <div className="docs-film-window" data-tone="yours" data-place="app">
          <header><i /><i /><i /><b>Your app</b></header>
          <div className="docs-film-talk">{state.sent && <p className="docs-film-mine">{QUESTION}<small>{state.sent}</small></p>}{state.answered && <p className="docs-film-line">{ANSWER}</p>}</div>
          <div className="docs-film-field" data-place="field"><span data-empty={state.typed === null || undefined}>{state.typed ?? "Write to builder"}</span><em data-place="send" data-pressed={state.pressed || undefined}><ArrowUp size={16} aria-hidden="true" /></em></div>
        </div>
        <div className="docs-film-daemon">
          <u />
          <div data-place="daemon"><RingFigure sides={6} /></div>
          <b>nexus daemon</b>
          <ul>{DONE.map((words, at) => <li key={words} data-done={at < state.done || undefined}>{words}</li>)}</ul>
        </div>
        <div className="docs-film-window" data-tone="agent" data-place="terminal">
          <header><i /><i /><i /><b>builder</b><small>terminal</small></header>
          <div className="docs-film-terminal">{state.lines < 0 ? <p data-quiet="">ready</p> : terminal.map((words, at) => <p key={words} data-quiet={at === 1 || at === 2 ? "" : undefined}>{words}</p>)}</div>
        </div>
        <span className="docs-film-packet" ref={packet} hidden aria-hidden="true" />
        <span className="docs-film-pointer" ref={pointer} hidden aria-hidden="true"><MousePointer2 size={22} /></span>
      </div>
      <button type="button" className="docs-film-run" aria-label={playing ? "Pause" : "Play"} onClick={() => { touched.current = true; setPlaying(!playing && !wantsStill()); }}>{playing ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}</button>
    </div>
  </div>;
}
