import { useEffect, useRef, useState } from "react";
import { runCamera, type Camera } from "./cameraDrawing";
import type { Chapter, Guide, Question } from "./guides";

/** Why a chapter is this part of a camera. */
const WHY: Readonly<Record<string, string>> = {
  overview: "From up here you see the whole camera. Scroll, and you go down into the lens.",
  transport: "It decides what gets through, and the light is your message.",
  "lens-and-nexus": "Each group does its own work. Together they make one picture.",
  bridge: "Here Lens sits on Nexus. Everything between them goes over these contacts.",
  plugins: "A turret carries several small lenses, each for one thing. So do Lens and Nexus.",
  "write-a-plugin": "One socket is free. This is where the plugin you write goes.",
  devices: "Outside the lens: the body, and beside it all that shows the same picture.",
};
/** What is engraved on the parts. All of it are names from the code. */
export const ENGRAVED = {
  front: ["canonicalJson", "createOperatorSigner", "sdkDesktopProof", "recordLiveEvent", "broadcast", "addLiveFrame"],
  iris: ["ALLOWED_REQUEST_METHODS", "ALLOWED_CORE_QUERIES", "ALLOWED_LIVE_COMMANDS"],
  mount: ["lens-bridge.sock", "live.subscribe", "live.command"],
  plugins: ["accounts", "Action Board", "proxy", "video", "identities", "changes", "mcp-hub", "slides"],
} as const;
const GAP = "   \u00b7   ";
const NAMES = {
  front: ["INSIDE LENS", ...ENGRAVED.front, ""].join(GAP), iris: [...ENGRAVED.iris, ""].join(GAP), mount: ENGRAVED.mount.join(GAP), plugins: ENGRAVED.plugins,
  lens: ["LENS", "projects", "tickets", "screens"].join(GAP), nexus: ["NEXUS", "agents", "messages", "recordings"].join(GAP),
};
const WHEEL_QUIET_MS = 160;
/** So long one flies on into a part before its page is there. */
const LEAVE_MS = 680;

/** The way into a camera, one part for each chapter. The wheel and the arrow keys go one part on. */
export function InsideCamera({ guide, at, onAt, onOpen }: { guide: Guide; at: number; onAt(at: number): void; onOpen(chapter: Chapter, question: Question): void }) {
  const box = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null);
  const camera = useRef<Camera>({ goal: at, pointer: { x: 0, y: 0 }, still: window.matchMedia("(prefers-reduced-motion: reduce)").matches });
  camera.current.goal = at;
  const step = useRef<(by: number) => void>(() => {});
  step.current = by => {
    const next = Math.max(0, Math.min(guide.chapters.length - 1, at + by));
    if (next !== at) onAt(next);
  };
  useEffect(() => (canvas.current ? runCamera(canvas.current, camera.current, NAMES) : undefined), []);
  useEffect(() => {
    const root = box.current;
    if (!root) return;
    let last = 0;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      const quiet = event.timeStamp - last > WHEEL_QUIET_MS;
      last = event.timeStamp;
      if (quiet) step.current(Math.sign(event.deltaY));
    };
    root.addEventListener("wheel", wheel, { passive: false });
    return () => root.removeEventListener("wheel", wheel);
  }, []);
  const chapter = guide.chapters[at], question = chapter.questions.find(entry => entry.page);
  // The part one is flying into. Whoever moves on to another part meanwhile does not open the page.
  const [into, setInto] = useState<string | null>(null), leaving = into === chapter.id;
  camera.current.leaving = leaving;
  const open = () => { if (!question || leaving) return; if (camera.current.still) onOpen(chapter, question); else setInto(chapter.id); };
  const go = useRef(() => {});
  go.current = () => { if (question) onOpen(chapter, question); };
  useEffect(() => {
    if (!leaving) return;
    const there = window.setTimeout(() => { go.current(); setInto(null); }, LEAVE_MS);
    return () => { window.clearTimeout(there); setInto(null); };
  }, [leaving]);
  return (
    <div className="kb-camera" tabIndex={-1} data-leaving={leaving || undefined} ref={box} onPointerMove={event => {
      const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
      camera.current.pointer = { x: (event.clientX - left) / width * 2 - 1, y: (event.clientY - top) / height * 2 - 1 };
    }} onKeyDown={event => {
      const by = ["ArrowDown", "ArrowRight", "PageDown"].includes(event.key) ? 1 : ["ArrowUp", "ArrowLeft", "PageUp"].includes(event.key) ? -1 : 0;
      if (!by) return;
      event.preventDefault();
      // The button one stands on goes with its part, and the next key must still be heard.
      if ((event.target as HTMLElement).closest("section")) event.currentTarget.focus({ preventScroll: true });
      step.current(by);
    }}>
      <canvas ref={canvas} aria-hidden="true" data-opens={question ? true : undefined} onClick={open} />
      <section key={chapter.id}>
        <h2>{chapter.name}</h2>{chapter.means && <small>({chapter.means})</small>}
        <p>{chapter.say}</p>{WHY[chapter.id] && <p>{WHY[chapter.id]}</p>}
        {question ? <button type="button" onClick={open}>{question.label}</button> : <span>Not written yet</span>}
      </section>
      <nav aria-label="Chapters">{guide.chapters.map((entry, index) => (
        <button key={entry.id} type="button" aria-label={entry.means ? `${entry.name} (${entry.means})` : entry.name} aria-current={index === at || undefined} onClick={() => onAt(index)}>{entry.name}{entry.means && <span> ({entry.means})</span>}</button>))}</nav>
    </div>
  );
}
