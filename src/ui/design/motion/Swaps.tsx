import { Component, createRef, type ReactNode } from "react";
import { canMove, GOES } from "./movement";

type Step = readonly [frames: Keyframe[], timing: KeyframeAnimationOptions];
const WAYS = {
  /** The old one goes up and away, the new one comes from below. */
  flies: {
    comes: [[{ translate: "0 100%", clipPath: "inset(0 -4em 100% -4em)" }, { translate: "0 0", clipPath: "inset(0 -4em)" }], { duration: 260, easing: GOES }],
    goes: [[{ translate: "0 0", clipPath: "inset(0 -4em)" }, { translate: "0 -100%", clipPath: "inset(100% -4em 0 -4em)" }], { duration: 260, easing: GOES }],
  },
  fades: {
    comes: [[{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: GOES }],
    goes: [[{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: GOES }],
  },
  /** A tick, uncovered along its one stroke. */
  drawn: {
    comes: [[{ clipPath: "inset(-2px 100% -2px 0)" }, { clipPath: "inset(-2px -2px -2px 0)" }], { duration: 220, easing: GOES }],
    goes: [[{ opacity: 1 }, { opacity: 0 }], { duration: 110, easing: GOES }],
  },
} satisfies Record<string, { comes: Step; goes: Step }>;
export type SwapWay = keyof typeof WAYS;
/** The tick of what ended well is drawn and seen before the next one comes. */
const TICKED = 240;

/** A tick is drawn where the dot or the word was that said it was running. That leaves while the tick comes. */
function tickOff(picture: Element): Element | null {
  const running = picture.matches("[data-runs]") ? picture : picture.querySelector("[data-runs]");
  if (!running) return null;
  const tick = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [name, value] of Object.entries({ viewBox: "0 0 24 24", width: "13", height: "13", fill: "none", stroke: "currentColor", "stroke-width": "2.5", "stroke-linecap": "round", "stroke-linejoin": "round" })) tick.setAttribute(name, value);
  tick.style.flex = "none";
  tick.innerHTML = '<path d="M20 6 9 17l-5-5"/>';
  const place = document.createElement("span");
  place.style.cssText = "position: relative; display: inline-flex; justify-content: flex-end; align-items: center; flex: none;";
  running.replaceWith(place);
  place.append(tick, running);
  const says = /\w/.test(running.textContent ?? "");
  Object.assign((running as HTMLElement).style, { position: "absolute", margin: "0", right: says ? "0" : "3px" });
  // A word makes room from its end, a dot fades under the stroke.
  running.animate(says ? [{ clipPath: "inset(0 0 0 0)" }, { clipPath: "inset(0 100% 0 0)" }] : [{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: GOES, fill: "forwards" });
  tick.animate([{ clipPath: "inset(-2px 100% -2px 0)" }, { clipPath: "inset(-2px)" }], { duration: 180, delay: says ? 40 : 0, easing: GOES, fill: "backwards" });
  return tick;
}

type Props = {
  /** Which one is shown. Another name is another thing. */
  name: string;
  way: SwapWay;
  children: ReactNode;
  /** What was shown has ended well: its `data-runs` becomes a tick first. */
  ticks?: (was: string) => boolean;
  /** The side at which both stand. */
  at?: "start" | "end";
  className?: string;
};

/** A sign or a word that is exchanged for another in the same place. The new one stands there at once;
 * what is seen of the old one is a picture. */
export class Swaps extends Component<Props> {
  private place = createRef<HTMLSpanElement>();

  getSnapshotBeforeUpdate(was: Props): Element | null {
    const old = this.place.current?.firstElementChild;
    if (was.name === this.props.name || !old || !canMove(this.place.current)) return null;
    const picture = old.cloneNode(true) as Element;
    // What it stands in may change its look in the same step.
    const [sign, copy] = [old.querySelector("svg"), picture.querySelector("svg")];
    if (sign && copy) copy.style.fill = getComputedStyle(sign).fill;
    if (this.props.ticks && this.props.at !== "end") (picture as HTMLElement).style.width = `${(old as HTMLElement).offsetWidth}px`;
    return picture;
  }

  componentDidUpdate(was: Props, _state: unknown, old: Element | null) {
    const place = this.place.current;
    const now = place?.firstElementChild;
    if (!old || !place || !now) return;
    place.querySelectorAll(":scope > [data-leaves]").forEach((one) => one.remove());
    const { comes, goes } = WAYS[this.props.way];
    const gone = old as HTMLElement;
    gone.dataset.leaves = "";
    gone.setAttribute("aria-hidden", "true");
    gone.removeAttribute("id");
    Object.assign(gone.style, { position: "absolute", inset: this.props.at === "end" ? "0 0 0 auto" : "0 auto 0 0", height: "fit-content", marginBlock: "auto", pointerEvents: "none", whiteSpace: "nowrap" });
    // Beside a shorter word it would break into two lines.
    gone.style.width ||= "max-content";
    const tick = this.props.ticks?.(was.name) ? tickOff(gone) : null;
    const after = tick ? TICKED : 0;
    const fades = this.props.way === "fades";
    // What fades lies over what comes: a sign may, a word may not.
    const timing: KeyframeAnimationOptions = comes[1];
    now.animate(comes[0], { fill: "backwards", ...timing, delay: after + (tick && fades ? 100 : 0) + (timing.delay ?? 0) });
    if (fades && !tick && /\w/.test(gone.textContent ?? "")) return;
    place.append(gone);
    const move = gone.animate(goes[0], { fill: "both", ...goes[1], delay: after });
    move.onfinish = move.oncancel = () => gone.remove();
  }

  render() {
    return <span ref={this.place} className={this.props.className} style={{ position: "relative", display: "inline-flex", minWidth: 0 }}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: "inherit", minWidth: 0 }}>{this.props.children}</span>
    </span>;
  }
}
