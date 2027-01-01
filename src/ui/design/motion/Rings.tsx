import { Component, createRef, type ReactNode } from "react";
import { CLEAR } from "./laidOnce";
import { canMove, GOES, LANDS } from "./movement";
import "./rings.css";

const REACH = 13;
/** A dot is this large at most. Words stand close beside it, so its ring goes less far. */
const DOT = 12;
const DOT_REACH = 9;
const RINGS_MS = 620;
/** What changes in the first moments was already so: it has only just been read. */
const JUST_READ = 2000;

/** One ring goes out from an element, equally far on every side, and is gone. */
export function ringFrom(host: HTMLElement, color?: string): void {
  if (!canMove(host)) return;
  host.querySelector(":scope > .lens-ring")?.remove();
  const [look, width, height] = [getComputedStyle(host), host.offsetWidth || 1, host.offsetHeight || 1];
  if (look.position === "static") host.style.position = "relative";
  const reach = width <= DOT ? DOT_REACH : REACH;
  const ring = document.createElement("i");
  ring.className = "lens-ring";
  ring.setAttribute("aria-hidden", "true");
  // As large as it gets: made larger, its line would get thick.
  Object.assign(ring.style, { inset: `-${reach}px`, borderRadius: `${(parseFloat(look.borderTopLeftRadius) || 0) + reach}px` });
  if (/%$/.test(look.borderTopLeftRadius)) ring.style.borderRadius = "50%";
  ring.style.borderColor = color ?? "var(--lens-text-primary)";
  host.append(ring);
  ring.animate([{ scale: `${width / (width + 2 * reach)} ${height / (height + 2 * reach)}` }, { scale: "1 1" }], { duration: RINGS_MS, easing: LANDS });
  // It is out soon and fades later: at one pace it would be gone before anybody sees it.
  const move = ring.animate([{ opacity: 1 }, { opacity: 0.6, offset: 0.35 }, { opacity: 0 }], { duration: RINGS_MS, fill: "forwards" });
  move.onfinish = move.oncancel = () => ring.remove();
}

type Props = {
  /** What it says now. Another state, or a higher number, is something new; a lower number is not. */
  when: string | number;
  /** Whose state it is: another one is not a change. */
  of?: string;
  /** Its being there is the news. */
  now?: boolean;
};

/** In a dot or a mark: that sends out one ring whenever it says something new. */
export class Rings extends Component<Props> {
  private place = createRef<HTMLElement>();
  private born = performance.now();

  private ring() {
    const dot = this.place.current?.parentElement;
    if (!dot) return;
    // A dot has the colour of what it says; a mark with words in it has the colour of these.
    const own = getComputedStyle(dot).backgroundColor;
    ringFrom(dot, dot.offsetWidth <= DOT && !CLEAR.test(own) ? own : undefined);
  }

  componentDidMount() {
    if (this.props.now) this.ring();
  }

  componentDidUpdate(was: Props) {
    const { when, of } = this.props;
    if (was.when === when || was.of !== of || performance.now() - this.born < JUST_READ) return;
    if (typeof when === "number" && typeof was.when === "number" && when < was.when) return;
    this.ring();
  }

  render() {
    return <i ref={this.place} hidden aria-hidden="true" />;
  }
}

/** A mark that is only there while there is something new. It rings when it comes and when it counts more, and the
 * number in it, in a `bdi` of its own, fades in. */
export class NewsRings extends Component<{ count: number; children: ReactNode }> {
  private place = createRef<HTMLElement>();
  private born = performance.now();

  componentDidUpdate(was: { count: number }) {
    const mark = this.place.current?.nextElementSibling;
    if (this.props.count > was.count && performance.now() - this.born >= JUST_READ && mark instanceof HTMLElement) {
      ringFrom(mark);
      const number = mark.querySelector(":scope > bdi");
      if (canMove(number)) number.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: GOES });
    }
  }

  render() {
    return <><i ref={this.place} hidden aria-hidden="true" />{this.props.children}</>;
  }
}
