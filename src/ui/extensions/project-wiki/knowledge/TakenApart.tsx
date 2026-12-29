import { useEffect, useLayoutEffect, useRef, type CSSProperties } from "react";
import type { Figure } from "./figures";
import type { Chapter } from "./guides";

/** The rings under the window: 40 closed lines, each a little smaller and turned a little further. */
const RINGS = Array.from({ length: 40 }, (_, ring) => {
  const points = Array.from({ length: 90 }, (__, at) => {
    const angle = at / 90 * Math.PI * 2, reach = (235 - ring * 5.2) * (1 + .12 * Math.cos(3 * angle + ring * .055)), turn = angle + ring * .022;
    return `${(420 + reach * 1.45 * Math.cos(turn)).toFixed(1)} ${(290 + reach * Math.sin(turn)).toFixed(1)}`;
  });
  return `M${points.join("L")}Z`;
}).join("");

const RISE_MS = 1200;

/** One figure for a whole guide. A press on it opens the page of the chapter one is in, a name goes to its chapter. */
export function TakenApart({ figure, chapters, at, opens, onOpen, onChapter }: {
  figure: Figure; chapters: readonly Chapter[]; at: number; opens: boolean; onOpen(): void; onChapter(at: number): void;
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
        const ends = chapters.map(({ id: chapter }) => {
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
  }, [current, chapters]);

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
      <svg aria-hidden="true">{chapters.map(({ id: chapter }) => <g key={chapter} data-on={chapter === current || undefined}>
        <path data-thread={chapter} /><circle data-end={chapter} r={chapter === current ? 4 : 2.5} />
      </g>)}</svg>
      <button type="button" className="kb-sheets" aria-label={opens ? `Open ${chapters[at].name}` : `${chapters[at].name}: not written yet`} aria-disabled={!opens || undefined}
        onClick={() => { if (opens) onOpen(); }} onPointerMove={point} onPointerLeave={() => { if (tip.current) tip.current.hidden = true; }}>
        {figure.sheets.map((sheet, index) => (
          <span key={index} data-sheet={sheet.chapter} data-on={sheet.chapter === current || undefined}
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
