import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePictures } from "@/ui/theme-views/Picture";
import { flushSync } from "react-dom";
import { onceRailStill } from "@/stores/workbench/railShell";
import { isLayoutResizeActive, subscribeLayoutResizeActive } from "@/ui/workbench/routing/panelDragSignals";
import { cutOf, followEdge, isDrawingHeld } from "./edgeMoves";
import { heldAway } from "./heldPanes";
import { barLines, lineStrength, paneOutline, type Box } from "./sharedBarShape";
import "./sharedBar.css";

const MAIN = ":scope > .lens-tiled-main:not([hidden], [data-behind-maximized])";
const SIDE = ":scope > .lens-tiled-side:not([hidden], [data-narrow-overlay], [data-leaves], [data-behind-maximized])";
/** A pane of the center that was made large lies over everything beside it. */
const LARGE = ".lens-tile-maximized-layer";
const SIDE_STRIP = ".lens-header-side-slot";
const OPEN_TAB = '[role="tab"][aria-selected="true"]:not([data-tab-away]), .lens-pane-tab[data-active="true"]:not([data-tab-away])';
/** A chat alone in the center has no tabs: its name stands where the open tab would. */
const ALONE = ".lens-surface-frame-identity";
const BUSY = '[role="tab"], button, .lens-surface-frame-identity';
/** Its status dot belongs to the name; a whole row of tools does not. */
const STATE = ".lens-surface-frame-items:not(.lens-surface-frame-tools)";
const TOOLS = ".lens-surface-frame-tools, .lens-header-side-tools";
const STATE_AT_MOST = 40;
const BESIDE_NAME = 14;
/** Further in than this a name does not stand at the start of its pane: the keys of the window are there. */
const AT_THE_START = 60;
const LINES_WIDTH = 1200;
const RUNS_OUT = 26;
/** Less of a tab has no outline of its own. */
const LEAST = 20;

type Part = { key: "main" | "side"; outline: string; tab: Box | null; here: boolean };
type Picture = {
  width: number;
  height: number;
  bar: { x: number; w: number; h: number } | null;
  parts: Part[];
  strength: { at: number; strength: number }[];
};

type Plate = {
  key: "main" | "side";
  plate: HTMLElement;
  strip: HTMLElement | null;
  tab: Element | null;
  name: Element | null;
  state: Element | null;
  here: boolean;
  /** Where each of its tabs and buttons stood, and how wide the pane was then. */
  busy: { from: number; to: number; ofTools: boolean }[];
  stood: Box;
};
/** What the picture is made of. Looked up once; while an edge moves the same things are asked again. */
type Things = { row: HTMLElement; plates: Plate[]; height: number };

const boxIn = (row: HTMLElement) => {
  const own = row.getBoundingClientRect();
  return { own, local: (element: Element): Box => {
    const box = element.getBoundingClientRect();
    return { x: box.left - own.left, y: box.top - own.top, w: box.width, h: box.height };
  } };
};

function lookUp(row: HTMLElement): Things | null {
  const { own, local } = boxIn(row);
  if (!own.width || !own.height) return null;
  const center = row.querySelector<HTMLElement>(MAIN);
  const sideRegion = row.querySelector<HTMLElement>(SIDE);
  const wholeScreenSide = sideRegion?.hasAttribute("data-whole-screen-side") ?? false;
  const largeMain = center?.querySelector<HTMLElement>(LARGE) ?? null;
  const largeSide = !wholeScreenSide ? (sideRegion?.querySelector<HTMLElement>(LARGE) ?? null) : null;
  const main = largeMain ?? (largeSide ? null : center);
  const side = largeMain && !wholeScreenSide ? null : largeSide ?? sideRegion;
  const active = row.ownerDocument.activeElement;
  const sideStrip = largeSide
    ? (largeSide.querySelector<HTMLElement>(".lens-surface-frame-row:not([data-corner])") ??
       row.ownerDocument.querySelector<HTMLElement>(SIDE_STRIP))
    : row.ownerDocument.querySelector<HTMLElement>(SIDE_STRIP);
  const found = [
    main ? { key: "main" as const, plate: main, strip: main.querySelector<HTMLElement>(".lens-surface-frame-row:not([data-corner])") } : null,
    side ? { key: "side" as const, plate: side, strip: sideStrip } : null,
  ].filter((entry) => entry !== null);
  const plates = found.map(({ key, plate, strip }): Plate => {
    const tab = strip?.querySelector(OPEN_TAB) ?? null;
    const name = tab ? null : strip?.querySelector(ALONE) ?? null;
    return {
      key, plate, strip, tab, name,
      state: name?.nextElementSibling?.matches(STATE) ? name.nextElementSibling : null,
      here: found.length === 1 || plate.contains(active),
      busy: [...(strip?.querySelectorAll(BUSY) ?? [])].map((element) => ({ box: local(element), ofTools: Boolean(element.closest(TOOLS)) }))
        .filter(({ box }) => box.w > 0).map(({ box, ofTools }) => ({ from: box.x, to: box.x + box.w, ofTools })),
      stood: local(plate),
    };
  });
  const heads = plates.flatMap(({ strip }) => (strip ? [local(strip)] : []));
  return { row, plates, height: heads.length ? Math.max(...heads.map((head) => head.y + head.h)) : 0 };
}

function pictureOf({ row, plates, height }: Things): Picture | null {
  const { own, local } = boxIn(row);
  if (!own.width || !own.height) return null;
  // A side that is held keeps its size; drawn is the one it will have: it reaches to its old end.
  const held = heldAway();
  const boxes = plates.map(({ key, plate, stood }) => {
    const box = local(plate);
    return held && key === "side" ? { ...box, w: stood.x + stood.w - box.x } : box;
  });
  const parts = plates.map(({ key, strip, tab: open, name, state: dot, here }, index): Part => {
    const box = boxes[index];
    const named = name ? local(name) : null;
    const state = dot ? local(dot) : null;
    const end = named ? (state && state.w <= STATE_AT_MOST ? state.x + state.w : named.x + named.w) : 0;
    const begin = named && named.x - box.x > AT_THE_START ? named.x - BESIDE_NAME : box.x;
    const [left, right] = open ? cutOf(open) : [0, 0];
    const whole = open ? local(open) : null;
    const at = whole ? { ...whole, x: whole.x + left, w: whole.w - left - right }
      : named?.w ? { ...named, x: begin, w: end + BESIDE_NAME - begin } : null;
    // Half a pixel in: a line of one pixel then stands on whole pixels.
    const top = strip ? height : box.y;
    const pane = { x: box.x + 0.5, y: top + 0.5, w: box.w - 1, h: box.y + box.h - top };
    const tab = at && at.w > LEAST ? { x: at.x + 0.5, y: 4.5, w: at.w - 1, h: height - 4 } : null;
    return { key, tab, here, outline: paneOutline(pane, tab, { left: false, right: index === plates.length - 1 }) };
  });
  const barred = boxes.filter((_box, index) => plates[index].strip);
  const from = barred[0];
  const to = barred.at(-1);
  // Tabs hold on to the left end of their pane, tools to its right end.
  const busy = plates.flatMap(({ key, busy, stood }, index) => {
    const left = boxes[index].x - stood.x;
    const right = held && key === "side" ? left : left + boxes[index].w - stood.w;
    return busy.map(({ from, to, ofTools }) => ({ from: from + (ofTools ? right : left), to: to + (ofTools ? right : left) }));
  });
  return {
    width: own.width,
    height: own.height,
    bar: from && to ? { x: from.x, w: to.x + to.w - from.x, h: height } : null,
    parts,
    strength: lineStrength(own.width, busy),
  };
}

const samePicture = (a: Picture | null, b: Picture | null) => JSON.stringify(a) === JSON.stringify(b);

/** Draws the bar that the center and the right side share, and each pane with its open tab as one outline.
 * It lies behind the real tabs and panes and follows where they stand. */
export function SharedBar({ stamp }: { stamp: unknown }) {
  const own = useRef<SVGSVGElement>(null);
  const [picture, setPicture] = useState<Picture | null>(null);
  const id = useId();
  const things = useRef<Things | null>(null);
  const drawn = useRef<Picture | null>(null);

  const draw = useCallback((next: Picture | null, now: boolean) => {
    // Most calls change nothing: then not even React is asked.
    if (samePicture(drawn.current, next)) return;
    drawn.current = next;
    if (now) flushSync(() => setPicture(next));
    else setPicture(next);
  }, []);
  const look = useCallback((now = false) => {
    const row = own.current?.parentElement;
    if (!row || isDrawingHeld()) return;
    things.current = lookUp(row);
    draw(things.current && pictureOf(things.current), now);
  }, [draw]);
  /** An edge moves: the same panes and tabs stand somewhere else. Nothing is looked for in the page. */
  const follow = useCallback(() => {
    const known = things.current;
    if (!known || known.plates.some(({ plate, tab, name }) => !plate.isConnected || !(tab ?? name ?? plate).isConnected)) return look(true);
    if (!isDrawingHeld()) draw(pictureOf(known), true);
  }, [draw, look]);

  /** Asked once the page has its places anyway, before it is painted: asking in between would lay it out twice. */
  const waiting = useRef<ResizeObserver | null>(null);
  const lookWhenPlaced = useCallback(() => {
    const row = own.current?.parentElement;
    if (!row || typeof ResizeObserver === "undefined") return look();
    waiting.current?.disconnect();
    waiting.current = new ResizeObserver(() => {
      waiting.current?.disconnect();
      look(true);
    });
    waiting.current.observe(row);
  }, [look]);
  useLayoutEffect(() => {
    lookWhenPlaced();
    return () => waiting.current?.disconnect();
  }, [lookWhenPlaced, stamp]);

  useEffect(() => {
    const row = own.current?.parentElement;
    if (!row || typeof ResizeObserver === "undefined") return;
    let forget = () => {};
    // Sizes are told before the picture is painted: drawn at once, the outline is on the same one.
    const now = () => {
      forget();
      forget = onceRailStill(() => look(true));
    };
    // While an edge is dragged or the window changes its size, only what moves is asked; the rest at the end.
    const told = () => { if (isLayoutResizeActive()) follow(); else now(); };
    const rested = subscribeLayoutResizeActive((active) => { if (!active) now(); });
    // An edge that moves says so itself, also while the rail folds.
    const unfollow = followEdge("draw", () => { if (isLayoutResizeActive()) follow(); else look(true); });
    const focused = lookWhenPlaced;
    const sizes = new ResizeObserver(told);
    const strip = row.ownerDocument.querySelector(SIDE_STRIP);
    for (const element of [row, ...row.querySelectorAll(`${MAIN}, ${SIDE}`), ...(strip ? [strip] : [])]) sizes.observe(element);
    // A name that stands alone gets wider with what is said beside it, and can come later than its bar.
    const names = new MutationObserver(told);
    for (const head of [...row.querySelectorAll(`${MAIN} .lens-surface-frame-row`), ...(strip ? [strip] : [])]) {
      names.observe(head, { childList: true, subtree: true });
      for (const name of head.querySelectorAll(".lens-surface-frame-identity")) sizes.observe(name);
    }
    for (const tab of [...row.querySelectorAll(".lens-pane-tab"), ...(strip?.querySelectorAll('[role="tab"]') ?? [])]) sizes.observe(tab);
    row.addEventListener("focusin", focused);
    return () => {
      sizes.disconnect();
      names.disconnect();
      unfollow();
      rested();
      forget();
      row.removeEventListener("focusin", focused);
    };
  }, [follow, look, lookWhenPlaced, stamp]);

  // The lines are made once for a height and only stretched to the width, so an edge
  // that is dragged costs no new lines.
  const height = picture?.bar?.h ?? 0;
  // A theme with pictures of its own has no lines beside them.
  const pictures = usePictures();
  const lines = useMemo(() => (height && !pictures ? barLines(LINES_WIDTH, height) : []).map(({ d, opacity }, index) => (
    <g key={index} opacity={opacity}>
      <path className="lens-shared-bar-lit" transform="translate(0 1)" d={d} />
      <path className="lens-shared-bar-cut" d={d} />
    </g>
  )), [height, pictures]);
  const stretched = picture?.bar ? `translate(${picture.bar.x} 0) scale(${picture.bar.w / LINES_WIDTH} 1)` : undefined;
  return (
    <svg ref={own} className="lens-shared-bar" aria-hidden="true" data-has-bar={picture?.bar ? "" : undefined}>
      {picture ? (
        <>
          <defs>
            <linearGradient id={`${id}quiet`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={picture.width} y2="0">
              {picture.strength.map(({ at, strength }) => <stop key={at} offset={at} stopColor="#fff" stopOpacity={strength} />)}
            </linearGradient>
            <linearGradient id={`${id}sink`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#fff" stopOpacity="0.5" />
              <stop offset="0.45" stopColor="#fff" stopOpacity="0.38" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={`${id}sheen`} x1="0" y1="0" x2="0.62" y2="0.5">
              <stop className="lens-shared-bar-sheen" offset="0" />
              <stop className="lens-shared-bar-sheen" offset="1" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={`${id}out`} x1="0" y1="0" x2="0" y2="1">
              <stop className="lens-shared-bar-out" offset="0" />
              <stop className="lens-shared-bar-out" offset="0.35" />
              <stop className="lens-shared-bar-out" offset="1" stopOpacity="0" />
            </linearGradient>
            {picture.bar ? (
              <mask id={`${id}hush`} maskUnits="userSpaceOnUse" x="0" y="0" width={picture.width} height={picture.bar.h}>
                <rect width={picture.width} height={picture.bar.h} fill={`url(#${id}quiet)`} />
              </mask>
            ) : null}
            {picture.parts.map(({ key, tab }) => tab ? (
              <mask key={key} id={`${id}${key}`} maskUnits="userSpaceOnUse" x={tab.x} y={tab.y} width={tab.w} height={tab.h}>
                <rect x={tab.x + 1} y={tab.y + 1} width={Math.max(0, tab.w - 2)} height={tab.h} rx="9" fill={`url(#${id}sink)`} />
              </mask>
            ) : null)}
          </defs>
          {picture.bar ? (
            <>
              <path className="lens-shared-bar-ground"
                d={`M${picture.bar.x} ${picture.bar.h}V12Q${picture.bar.x} 0 ${picture.bar.x + 12} 0H${picture.bar.x + picture.bar.w}V${picture.bar.h}Z`} />
              {/* Between the round corners of two panes the bar runs out into the gap. */}
              <rect x={picture.bar.x} y={picture.bar.h} width={picture.bar.w} height={RUNS_OUT} fill={`url(#${id}out)`} />
              <path className="lens-shared-bar-edge" d={`M${picture.bar.x + 12} .5H${picture.bar.x + picture.bar.w}`} />
              <g mask={`url(#${id}hush)`}><g transform={stretched}>{lines}</g></g>
            </>
          ) : null}
          {picture.parts.map(({ key, outline, tab, here }) => (
            <g key={key} data-pane-outline={key} data-here={here ? "" : undefined}>
              <path className="lens-shared-bar-pane" d={outline} />
              <path d={outline} fill={`url(#${id}sheen)`} />
              {tab && picture.bar ? (
                <g mask={`url(#${id}${key})`} className="lens-shared-bar-on-tab">
                  <g transform={stretched}>{lines}</g>
                </g>
              ) : null}
            </g>
          ))}
        </>
      ) : null}
    </svg>
  );
}
