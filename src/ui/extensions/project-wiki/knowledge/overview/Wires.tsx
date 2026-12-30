import { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { LineFigure, type LineSheet } from "@/ui/design/primitives/display/LineFigure";
import { beginMovement } from "@/ui/workbench/routing/panelDragSignals";
import { wantsStill } from "../playing";
import { linksOf, strokesOf, type Spot, type Stroke, type Tone } from "./lines";
import { useOverview } from "./state";
import { FAULTS, isBack, isScreen, seatNow, type Process } from "./story";

export type WiresHandle = Readonly<{ /** The sheets move for so long: the lines go along. */ follow(ms: number): void }>;
const DOTS_A_SECOND = 16;

/** All connections on one sheet, and the word that travels. Where things stand is read after a change and while something moves, never in between. */
export const Wires = forwardRef<WiresHandle, { stage: RefObject<HTMLElement | null>; front: Process | null; scale: number; wide: boolean; /** The sheets carry their parts in pairs. */ pairs: boolean }>(function Wires({ stage, front, scale, wide, pairs }, handle) {
  const { state: { at, fault, missing, opening }, plan, sheets } = useOverview();
  const links = useMemo(() => { const all = linksOf(plan, sheets, at, fault, missing); /* There the one in front covers the others, and lines to them would only run over its parts. */ return pairs && front ? all.filter(({ from, to }) => [from, to].every(key => key === "chat" || key.startsWith(`${front}:`))) : all; }, [pairs, front, plan, sheets, at, fault, missing]);
  const step = plan.steps[at], screen = isScreen(step.id), seat = seatNow(plan, sheets, at), good = fault ? FAULTS[fault].good : false;
  const pill = useRef<HTMLSpanElement>(null), redraw = useRef<(() => void) | null>(null), strokes = useRef<readonly Stroke[]>([]);
  const goal = useRef<readonly [number, number] | null>(null), place = useRef<readonly [number, number] | null>(null), loop = useRef(0), until = useRef(0), painted = useRef(0), release = useRef<(() => void) | null>(null);

  const measure = useCallback(() => {
    const root = stage.current; if (!root) return;
    const origin = root.getBoundingClientRect(), spots = new Map<string, Spot>();
    const spotOf = (box: DOMRect): Spot => ({ x: box.left + box.width / 2 - origin.left, y: box.top + box.height / 2 - origin.top, w: box.width, h: box.height });
    for (const tile of root.querySelectorAll<HTMLElement>("[data-seat]")) spots.set(tile.dataset.seat!, spotOf(tile.getBoundingClientRect()));
    const side = (name: string, part: number): Spot => {
      const { x, y, w, h } = spotOf(root.querySelector(`[data-screen="${name}"]`)!.getBoundingClientRect());
      return { x: wide ? x + w / 2 : x, y: wide ? y - h / 2 + h * part : y + h / 2, w, h };
    };
    const chat = side("chat", .42), space = spotOf(root.querySelector(".kbo-space")!.getBoundingClientRect());
    strokes.current = strokesOf(links, { spots, chat, term: side("term", .5), wide, pairs, middle: space.x, front });
    const word = pill.current, here = seat ? spots.get(seat) : null, to = here ?? chat;
    if (word) {
      const half = word.offsetWidth / 2, left = space.x - space.w / 2;
      goal.current = [Math.max(left + (screen ? half + 6 : half - 40), Math.min(left + space.w - half, to.x)), here ? here.y - here.h / 2 - (wide ? 9 : pairs ? 7 : 4) : chat.y];
    }
  }, [stage, links, front, wide, pairs, seat, screen]);

  const latest = useRef(measure); latest.current = measure;
  /* The word glides after its part, which may move itself. */
  const glide = useCallback((gone: number) => {
    if (!goal.current || !pill.current) return false;
    const [x, y] = place.current ?? goal.current, part = place.current && !wantsStill() ? 1 - Math.exp(-gone / 105) : 1, dx = goal.current[0] - x, dy = goal.current[1] - y, there = Math.abs(dx) + Math.abs(dy) < .4;
    place.current = there ? goal.current : [x + dx * part, y + dy * part];
    pill.current.style.transform = `translate(${place.current[0].toFixed(1)}px, ${place.current[1].toFixed(1)}px) translate(-50%, -50%)`;
    return !there && part < 1;
  }, []);
  const follow = useCallback((ms: number) => {
    until.current = Math.max(until.current, performance.now() + ms);
    if (loop.current) return;
    painted.current = performance.now();
    release.current ??= beginMovement();
    const go = (now: number) => {
      const moves = now < until.current; if (moves) { latest.current(); redraw.current?.(); }
      const glides = glide(Math.max(0, Math.min(50, now - painted.current))); painted.current = now;
      if (moves || glides) { loop.current = requestAnimationFrame(go); return; }
      loop.current = 0; latest.current(); redraw.current?.(); release.current?.(); release.current = null;
    };
    loop.current = requestAnimationFrame(go);
  }, [glide]);
  useImperativeHandle(handle, () => ({ follow }), [follow]);
  useLayoutEffect(() => () => { cancelAnimationFrame(loop.current); loop.current = 0; release.current?.(); release.current = null; }, []);
  useLayoutEffect(() => { if (!opening) { measure(); follow(0); } }, [measure, follow, opening, scale]);

  const runs = links.some(link => link.runs) && !missing && !opening;
  const draw = useCallback(({ ctx, time, canvas }: LineSheet) => {
    const look = getComputedStyle(canvas), tones: Record<Tone, string> = { out: look.color, back: look.getPropertyValue("--way-back"), bad: look.getPropertyValue("--way-bad") };
    ctx.lineCap = "round";
    for (const { tone, curve: [x0, y0, x1, y1, x2, y2, x3, y3], width, alpha, dots, dashed, arrow } of strokes.current) {
      ctx.strokeStyle = ctx.fillStyle = tones[tone]; ctx.globalAlpha = alpha; ctx.lineWidth = width;
      ctx.setLineDash(dots ? [1, 13] : dashed ? [7, 7] : []); ctx.lineDashOffset = dots ? -(time * DOTS_A_SECOND) % 14 : 0;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.bezierCurveTo(x1, y1, x2, y2, x3, y3); ctx.stroke();
      if (!arrow) continue;
      const turn = Math.atan2(y3 - y2, x3 - x2), cos = Math.cos(turn), sin = Math.sin(turn), corner = (x: number, y: number) => [x3 + x * cos - y * sin, y3 + x * sin + y * cos] as const;
      ctx.beginPath(); ctx.moveTo(...corner(-7.7, -4.4)); ctx.lineTo(...corner(1.1, 0)); ctx.lineTo(...corner(-7.7, 4.4)); ctx.fill();
    }
    ctx.setLineDash([]); ctx.globalAlpha = 1;
  }, []);
  return <>
    <LineFigure draw={draw} still={!runs} handle={redraw} className="kbo-wires" />
    <span ref={pill} className="kbo-word" aria-hidden="true" data-mood={step.refused || step.over ? (good ? "back" : "bad") : isBack(plan, at) ? "back" : undefined}>{step.carries || (at ? "working" : "you write")}</span>
  </>;
});
