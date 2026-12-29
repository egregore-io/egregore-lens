import { useEffect, useLayoutEffect, useRef, type CSSProperties } from "react";
import type { Chapter } from "./guides";

/** A bar on a sheet: where it lies, how large it is, and whether it is bright or only an outline. */
type Bar = readonly [x: number, y: number, width: number, height: number, look?: "bright" | "outline"];
type Sheet = Readonly<{ chapter: string; x: number; y: number; width: number; depth: number; height: number; bars: readonly Bar[]; rings?: boolean }>;
const row = <T,>(values: readonly T[], bar: (value: T, at: number) => Bar | readonly Bar[]): Bar[] =>
  values.flatMap((value, at) => { const made = bar(value, at); return (Array.isArray(made[0]) ? made : [made]) as Bar[]; });

const CODE_INDENT = [0, 18, 36, 36, 18, 0, 0, 18, 36, 54, 36, 18, 0, 0, 18, 18, 0];
const CODE_WIDTH = [220, 330, 260, 410, 190, 60, 280, 350, 240, 300, 170, 120, 40, 310, 270, 200, 90];

/** The window of Lens, taken apart. Every chapter has the sheet it is about; the order is the one they lie in. */
const SHEETS: readonly Sheet[] = [
  { chapter: "computers", x: -420, y: -290, width: 840, depth: 580, height: -210, bars: [], rings: true },
  { chapter: "themes", x: -400, y: -270, width: 800, depth: 540, height: -80, bars: [[0, 0, 800, 1, "outline"], [14, 8, 9, 9], [30, 8, 9, 9], [330, 9, 140, 7]] },
  { chapter: "start", x: -385, y: -255, width: 150, depth: 510, height: 30, bars: [[14, 16, 60, 9, "bright"],
    ...row([70, 52, 80, 60, 74, 48, 66, 58, 72], (width, at) => [[14, 54 + at * 36, 18, 18], [42, 59 + at * 36, width, 7, at === 1 ? "bright" : undefined]]), [14, 470, 122, 6]] },
  { chapter: "chats", x: -220, y: -255, width: 370, depth: 510, height: 80, bars: [[196, 26, 150, 34], ...row([250, 292, 230, 120], (width, at) => [24, 84 + at * 15, width, 6]),
    [156, 168, 190, 34], ...row([280, 250, 300, 262, 210, 140], (width, at) => [24, 226 + at * 15, width, 6]), [24, 336, 322, 74, "outline"],
    ...row([120, 180, 90], (width, at) => [38, 350 + at * 16, width, 6]), [24, 446, 322, 42, "outline"], [306, 454, 28, 26, "bright"]] },
  { chapter: "projects", x: 165, y: -255, width: 220, depth: 510, height: 50, bars: [[16, 18, 90, 10, "bright"],
    ...row([120, 90, 140, 100, 70], (width, at) => [[16, 52 + at * 88, 188, 74, "outline"], [28, 66 + at * 88, width, 7, at === 0 ? "bright" : undefined],
      [28, 86 + at * 88, [80, 110, 60, 90, 100][at], 6], [28, 102 + at * 88, 40, 6]])] },
  { chapter: "trouble", x: 60, y: 60, width: 230, depth: 130, height: 210, bars: [[18, 20, 130, 9, "bright"], [18, 44, 180, 6], [18, 60, 150, 6], [18, 92, 76, 22, "bright"], [104, 92, 64, 22, "outline"]] },
  { chapter: "developers", x: -420, y: -290, width: 840, depth: 580, height: -330, bars: row(CODE_WIDTH, (width, at) => [
    [26 + CODE_INDENT[at], 24 + at * 32, width, 7, at === 3 || at === 8 ? "bright" : undefined], [470 + [0, 18, 36, 18, 0][at % 5], 24 + at * 32, [190, 120, 250, 160, 80][at % 5], 7]]) },
];
/** The rings under the window: 40 closed lines, each a little smaller and turned a little further. */
const RINGS = Array.from({ length: 40 }, (_, ring) => {
  const points = Array.from({ length: 90 }, (__, at) => {
    const angle = at / 90 * Math.PI * 2, reach = (235 - ring * 5.2) * (1 + .12 * Math.cos(3 * angle + ring * .055)), turn = angle + ring * .022;
    return `${(420 + reach * 1.45 * Math.cos(turn)).toFixed(1)} ${(290 + reach * Math.sin(turn)).toFixed(1)}`;
  });
  return `M${points.join("L")}Z`;
}).join("");

const RISE_MS = 1200;

/** One window for a whole guide. A press on it opens the page of the chapter one is in, a name goes to its chapter. */
export function LensWindow({ chapters, at, opens, onOpen, onChapter }: {
  chapters: readonly Chapter[]; at: number; opens: boolean; onOpen(): void; onChapter(at: number): void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const current = chapters[at].id;

  // The threads go from the corner of each sheet to its name. A sheet that rises takes its thread along.
  useLayoutEffect(() => {
    const root = box.current;
    if (!root) return;
    let frame = 0;
    const until = performance.now() + RISE_MS;
    const lay = () => {
      const { left, top, width, height } = root.getBoundingClientRect();
      if (width > 820) {
        const ends = SHEETS.map(({ chapter }) => {
          const corner = root.querySelector(`[data-sheet="${chapter}"] u`)!.getBoundingClientRect();
          return { chapter, x: corner.left - left, y: corner.top - top, name: root.querySelector<HTMLElement>(`[data-name="${chapter}"]`)! };
        }).sort((a, b) => a.y - b.y);
        const sizes = ends.map(({ name }) => [name.offsetWidth, name.offsetHeight] as const);
        let y = height * .06;
        ends.forEach(({ chapter, x, y: from, name }, index) => {
          y = Math.max(y, Math.min(from, height * (.1 + index * .115)));
          const right = width - sizes[index][0] - Math.max(20, width * .04), knee = Math.min(right - 40, Math.max(x + 24, width * .85));
          name.style.transform = `translate(${right}px, ${y - sizes[index][1] / 2}px)`;
          root.querySelector(`[data-thread="${chapter}"]`)!.setAttribute("d", `M${x} ${from}L${knee} ${y}H${right - 14}`);
          const end = root.querySelector(`[data-end="${chapter}"]`)!;
          end.setAttribute("cx", String(x));
          end.setAttribute("cy", String(from));
          y += height * .068;
        });
      }
      frame = performance.now() < until ? requestAnimationFrame(lay) : 0;
    };
    lay();
    const sizes = new ResizeObserver(() => { if (!frame) lay(); });
    sizes.observe(root);
    return () => { cancelAnimationFrame(frame); sizes.disconnect(); };
  }, [current]);

  // What a press will do stands beside the pointer.
  useEffect(() => { if (tip.current) tip.current.hidden = true; }, [current]);
  const point = (event: React.PointerEvent) => {
    const label = tip.current, root = box.current;
    if (!label || !root || event.pointerType === "touch") return;
    const { left, top, width } = root.getBoundingClientRect();
    label.hidden = false;
    label.style.transform = `translate(${Math.min(width - label.offsetWidth - 12, event.clientX - left + 18)}px, ${event.clientY - top + 20}px)`;
  };
  return (
    <div className="kb-window" ref={box}>
      <svg aria-hidden="true">{SHEETS.map(({ chapter }) => <g key={chapter} data-on={chapter === current || undefined}>
        <path data-thread={chapter} /><circle data-end={chapter} r={chapter === current ? 4 : 2.5} />
      </g>)}</svg>
      <button type="button" className="kb-sheets" aria-label={opens ? `Open ${chapters[at].name}` : `${chapters[at].name}: not written yet`} aria-disabled={!opens || undefined}
        onClick={() => { if (opens) onOpen(); }} onPointerMove={point} onPointerLeave={() => { if (tip.current) tip.current.hidden = true; }}>
        {SHEETS.map(sheet => (
          <span key={sheet.chapter} data-sheet={sheet.chapter} data-on={sheet.chapter === current || undefined}
            style={{ "--x": `${sheet.x}px`, "--y": `${sheet.y}px`, "--h": `${sheet.height}px`, width: sheet.width, height: sheet.depth } as CSSProperties}>
            {sheet.rings && <svg viewBox="0 0 840 580" aria-hidden="true"><path d={RINGS} /></svg>}
            {sheet.bars.map(([left, top, width, height, look], index) => <i key={index} data-look={look} style={{ left, top, width, height }} />)}
            <u />
          </span>
        ))}
      </button>
      <nav aria-label="Chapters">{chapters.map((chapter, index) => (
        <button key={chapter.id} type="button" data-name={chapter.id} aria-current={index === at || undefined} onClick={() => onChapter(index)}>{chapter.name}</button>
      ))}</nav>
      <span className="kb-tip" ref={tip} hidden aria-hidden="true">{opens ? `Open ${chapters[at].name}` : "Not written yet"}</span>
    </div>
  );
}
