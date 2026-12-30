import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Pin, Square, X } from "lucide-react";
import type { SurfaceFinish, ThemeMode } from "@/lib/appearance";
import { bindModalEscapeDismissal } from "@/lib/modalEscape";
import { canMove, GOES } from "@/ui/design/motion/movement";
import { moving } from "@/ui/design/motion/moving";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { LINEUP, MODES, shortName, SURFACES, type Look } from "./look";
import { Swatch, wearById } from "./LookLayers";
import { PreviewLens, SCENES, type Scene } from "./PreviewLens";
import { RadioSet } from "./RadioSet";

export type PreviewState = "closed" | "open" | "pinned";
const REMEMBERED = "lens.appearance.preview.v1";
const OPENS = 420, CLOSES = 260, PINS = 300;
/** From here on the window lies beside the choices of the page; in a smaller one it brings its own. */
const ROOMY = 1240;

/** Whether the preview is there. Pinned it is there again next time. */
export function usePreview() {
  const [state, setState] = useState<PreviewState>(() => { try { return localStorage.getItem(REMEMBERED) === "pinned" ? "pinned" : "closed"; } catch { return "closed"; } });
  const [leaving, setLeaving] = useState(false);
  const change = useCallback((next: PreviewState) => {
    setState(next);
    setLeaving(false);
    try { if (next === "pinned") localStorage.setItem(REMEMBERED, next); else localStorage.removeItem(REMEMBERED); } catch { /* It is only not remembered. */ }
  }, []);
  /** It goes back into its button first. */
  const leave = useCallback(() => setLeaving(true), []);
  return { state, change, leaving, leave };
}

/** A small and a large circle around the middle of the button, seen from the window. */
function circles(frame: Element, button: Element | null): [string, string] {
  const at = frame.getBoundingClientRect(), from = button?.getBoundingClientRect() ?? at;
  const x = from.x + from.width / 2 - at.x, y = from.y + from.height / 2 - at.y;
  const far = Math.ceil(Math.hypot(Math.max(x, at.width - x), Math.max(y, at.height - y)) + 30);
  return [`circle(18px at ${x}px ${y}px)`, `circle(${far}px at ${x}px ${y}px)`];
}

const THEMES = LINEUP.map((entry) => ({ value: entry.id, label: shortName(entry) }));
type Side = Exclude<ThemeMode, "system">;
const SIDES = MODES.flatMap(({ value, label }): { value: Side; label: string }[] => (value === "system" ? [] : [{ value, label }]));

export function LookPreview({ look, state, leaving, onState, onLeave, button, page, dock }: {
  look: Look;
  state: Exclude<PreviewState, "closed">;
  leaving: boolean;
  onState: (state: PreviewState) => void;
  onLeave: () => void;
  button: RefObject<HTMLButtonElement | null>;
  page: RefObject<HTMLElement | null>;
  dock: RefObject<HTMLElement | null>;
}) {
  const pinned = state === "pinned", scope = useThemeScopeProps();
  const [large, setLarge] = useState(false);
  const [scene, setScene] = useState<Scene>("chat");
  const frame = useRef<HTMLElement>(null), moved = useRef(false), stood = useRef<DOMRect | null>(null), fresh = useRef(!pinned);

  /** Beside the title and above the choices, or over a small window. */
  const home = useCallback(() => {
    const element = frame.current, room = page.current?.getBoundingClientRect(), choices = dock.current?.getBoundingClientRect();
    if (!element || !room || !choices || moved.current) return;
    const { innerWidth: width, innerHeight: height } = window, roomy = width > ROOMY;
    const w = roomy ? Math.min(740, room.width * 0.6) : Math.min(room.width - 32, 680);
    const h = roomy ? Math.max(330, Math.min(520, choices.top - 78)) : Math.min(height - 32, 560);
    Object.assign(element.style, {
      width: `${w}px`, height: `${h}px`, left: `${Math.round(room.right - w - (roomy ? 34 : 16))}px`, top: `${Math.round(roomy ? Math.max(18, (choices.top - 46 - h) / 2) : 16)}px`,
    });
  }, [page, dock]);

  useLayoutEffect(() => {
    if (pinned) return;
    moved.current = false;
    home();
    const again = () => { moved.current = false; home(); };
    window.addEventListener("resize", again);
    return () => window.removeEventListener("resize", again);
  }, [pinned, home]);

  // It opens out of its button, and glides between its own place and the one beside the page.
  useLayoutEffect(() => {
    const element = frame.current, before = stood.current;
    stood.current = null;
    if (!canMove(element)) return;
    if (fresh.current) {
      const [small, whole] = circles(element, button.current);
      moving(element.animate([{ clipPath: small, opacity: 0.4 }, { opacity: 1, offset: 0.25 }, { clipPath: whole, opacity: 1 }], { duration: OPENS, easing: GOES }));
    } else if (before) {
      const now = element.getBoundingClientRect();
      if (now.width && now.height) moving(element.animate([
        { transformOrigin: "0 0", transform: `translate(${before.x - now.x}px, ${before.y - now.y}px) scale(${before.width / now.width}, ${before.height / now.height})` },
        { transformOrigin: "0 0", transform: "none" },
      ], { duration: PINS, easing: GOES }));
    }
    fresh.current = false;
  }, [pinned, button]);

  const pin = () => { stood.current = frame.current?.getBoundingClientRect() ?? null; setLarge(false); onState(pinned ? "open" : "pinned"); };
  useEffect(() => {
    if (!leaving) return;
    const element = frame.current, done = () => onState("closed");
    if (!canMove(element)) return done();
    const [small, whole] = circles(element, button.current);
    const move = moving(element.animate([{ clipPath: whole, opacity: 1 }, { opacity: 1, offset: 0.7 }, { clipPath: small, opacity: 0 }], { duration: CLOSES, easing: GOES, fill: "forwards" }));
    move.onfinish = done;
    return () => { move.onfinish = null; };
  }, [leaving, onState, button]);
  // The button is out of sight while the preview is pinned, so the focus waits until it is back.
  useEffect(() => () => { const back = button.current; requestAnimationFrame(() => back?.focus({ preventScroll: true })); }, [button]);
  const escape = useRef(onLeave);
  escape.current = () => { if (large) setLarge(false); else onLeave(); };
  const takesEscape = !pinned || large;
  useEffect(() => (takesEscape ? bindModalEscapeDismissal(() => escape.current()) : undefined), [takesEscape]);

  /** Follows the pointer until it is let go. */
  const pull = (event: PointerEvent<HTMLElement>, follow: (start: DOMRect, x: number, y: number, style: CSSStyleDeclaration) => void) => {
    const element = frame.current, handle = event.currentTarget;
    if (!element || pinned || large || event.button !== 0 || (event.target as Element).closest("button")) return;
    event.preventDefault();
    handle.setPointerCapture?.(event.pointerId);
    const start = element.getBoundingClientRect(), { clientX, clientY } = event;
    const go = (now: globalThis.PointerEvent) => { moved.current = true; follow(start, now.clientX - clientX, now.clientY - clientY, element.style); };
    const end = () => { handle.removeEventListener("pointermove", go); handle.removeEventListener("pointerup", end); handle.removeEventListener("pointercancel", end); };
    handle.addEventListener("pointermove", go);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };
  const within = (least: number, value: number, most: number) => `${Math.max(least, Math.min(most, value))}px`;

  const { appearance, updateAppearance, loader } = look;
  const pinWords = pinned ? "Unpin the preview" : "Pin the preview beside the page";
  const drawn = (
    <section {...scope} ref={frame} className="lens-set lens-look-preview" role={pinned ? "region" : "dialog"} aria-label="Preview" data-testid="appearance-preview" data-state={state} data-large={large || undefined}>
      <header onDoubleClick={(event) => { if (!(event.target as Element).closest("button")) setLarge(!large); }} onPointerDown={(event) => pull(event, (start, x, y, style) => {
        style.left = within(80 - start.width, start.left + x, window.innerWidth - 80);
        style.top = within(0, start.top + y, window.innerHeight - 44);
      })}>
        <b>Preview</b><span>{look.name}</span>
        <RadioSet className="lens-look-bar lens-look-scenes" label="What it shows" items={SCENES} value={scene} onChange={setScene} />
        <button type="button" aria-pressed={pinned} aria-label={pinWords} title={pinWords} onClick={pin}><Pin aria-hidden="true" /></button>
        <button type="button" aria-label={large ? "Smaller" : "Larger"} onClick={() => setLarge(!large)}><Square aria-hidden="true" data-size="" /></button>
        <button type="button" aria-label="Close the preview" onClick={onLeave}><X aria-hidden="true" /></button>
      </header>
      <PreviewLens look={look} scene={scene} />
      <div className="lens-look-choices">
        <RadioSet className="lens-look-dots" label="Colours" items={look.palettes} value={loader.activePalette ?? ""} onChange={(id) => loader.selectPalette(id || null)} draw={({ swatches }) => <Swatch colours={swatches} />} />
        <RadioSet label="Theme" items={THEMES} value={look.other ? null : look.chosen?.id ?? null} onChange={(id) => wearById(look, id)} />
        <RadioSet label="Light or dark" items={SIDES} value={look.side} onChange={(themeMode) => updateAppearance({ themeMode })} />
        <RadioSet<SurfaceFinish, (typeof SURFACES)[number]> label="Surface" items={SURFACES} value={appearance.surface} onChange={(surface) => updateAppearance({ surface })} />
      </div>
      {pinned || large ? null : <i className="lens-look-corner" aria-hidden="true" onPointerDown={(event) => pull(event, (start, x, y, style) => {
        style.width = within(320, start.width + x, window.innerWidth - start.left - 4);
        style.height = within(260, start.height + y, window.innerHeight - start.top - 4);
      })} />}
    </section>
  );
  return pinned ? drawn : createPortal(drawn, document.body);
}
