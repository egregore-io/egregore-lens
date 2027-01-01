import { Fragment, useLayoutEffect, useRef, type MutableRefObject } from "react";
import { moveLines, sheetOf } from "@/ui/design/primitives/display/lineMotion";

/** Every colour a drawing may ask for. What each one is stands in films.css, so a theme decides it. */
const INKS = ["ink", "line", "ground", "shade", "side", "top", "raised", "muted", "bad", "badWord", "badGround", "warn", "yours", "agent", "plugin", "kept", "check", "outside"] as const;
export type Ink = typeof INKS[number];
export type Inks = Readonly<Record<Ink, string>>;
export type Sheet = Readonly<{ g: CanvasRenderingContext2D; width: number; height: number; inks: Inks; /** The font of the page, and the size of its text. */ font: string; em: number }>;

/** A canvas in the colours of the theme. It is painted when it is drawn anew, when its size or the theme changes, and when `draws` is called. */
export function FilmSheet({ draw, draws }: { draw(sheet: Sheet): void; draws: MutableRefObject<(() => void) | null> }) {
  const canvas = useRef<HTMLCanvasElement>(null), colours = useRef<HTMLSpanElement>(null), latest = useRef(draw);
  latest.current = draw;
  useLayoutEffect(() => {
    const sheet = canvas.current;
    if (!sheet || typeof CanvasRenderingContext2D === "undefined") return;
    let dress: Pick<Sheet, "inks" | "font" | "em"> | null = null;
    const read = () => {
      const { fontFamily, fontSize } = getComputedStyle(sheet);
      return { font: fontFamily, em: Number.parseFloat(fontSize), inks: Object.fromEntries(INKS.map((name, at) => [name, getComputedStyle(colours.current!.children[at]).color])) as Inks };
    };
    const { redraw, stop } = moveLines(sheet, () => {
      const size = sheetOf(sheet);
      if (!size) return;
      dress ??= read();
      const { ctx: g, width, height, k } = size;
      g.setTransform(k, 0, 0, k, 0, 0);
      g.globalAlpha = 1;
      g.clearRect(0, 0, width, height);
      latest.current({ g, width, height, ...dress });
    }, { moving: false });
    const anew = () => { dress = null; redraw(); };
    draws.current = redraw;
    const theme = new MutationObserver(anew);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-lens-look", "data-surface"] });
    document.fonts?.addEventListener("loadingdone", anew);
    return () => {
      stop();
      theme.disconnect();
      document.fonts?.removeEventListener("loadingdone", anew);
      draws.current = null;
    };
  }, [draws]);
  useLayoutEffect(() => { draws.current?.(); });
  return <><canvas ref={canvas} aria-hidden="true" /><span ref={colours} hidden>{INKS.map(name => <i key={name} data-ink={name} />)}</span></>;
}

/** Words of a page of which some are strong. */
export type Said = readonly (string | Readonly<{ strong: string }>)[];
export const said = (words: Said) => words.map((word, at) => <Fragment key={at}>{typeof word === "string" ? word : <b>{word.strong}</b>}</Fragment>);
