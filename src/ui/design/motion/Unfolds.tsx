import { moving } from "./moving";
import { Component, createRef, type HTMLAttributes, type ReactNode } from "react";
import { LaidOnce } from "./laidOnce";
import { canMove, GOES } from "./movement";
import { tellUnfolding } from "./unfolding";

export const UNFOLDS = 180;
export const SHUT = { clipPath: "inset(0 0 100% 0)", opacity: 0.2 };
export const SHOWN = { clipPath: "inset(0 0 0% 0)", opacity: 1 };
const SCROLLS = /auto|scroll/;

type Props = Omit<HTMLAttributes<HTMLDivElement>, "hidden"> & {
  open: boolean;
  children: ReactNode;
  /** What is folded stays in the page unseen, because somebody still asks it something. */
  stays?: boolean;
  /** It is shown or hidden for another reason than a press on its heading. */
  still?: boolean;
  /** It opens from a bright line in its middle and closes into one. */
  line?: boolean;
};
type State = { kept: boolean };
/** Opening from a line, closing into one, and the text below: all one movement. */
const LINE = 240;
type Before = { parts: Map<HTMLElement, DOMRect>; home: number };

/** The way of the folding part itself. When the page scrolls along, it has to go with its heading:
 * otherwise the text that closes the gap runs over it. */
export function covered(open: boolean, away: number, unseen = 0): Keyframe[] {
  const [there, here] = [`0px ${away}px`, "0px 0px"];
  const shown = { ...SHOWN, clipPath: `inset(0 0 ${unseen ? `${unseen}px` : "0%"} 0)` };
  return open ? [{ ...SHUT, translate: there }, { ...shown, translate: here }] : [{ ...shown, translate: there }, { ...SHUT, translate: here }];
}

/** How much of something this high, that starts here, lies below the window: nobody sees that part go or
 * come, so the movement begins and ends at the edge of the window. */
export const unseenOf = (top: number, height: number) => Math.max(0, height - Math.max(0, window.innerHeight - top));

/** Everything around a folding part glides from where it stood, also what was outside the window until now. */
export function glideAround(laid: LaidOnce, before: Map<HTMLElement, DOMRect>, open: boolean, home: number, unseen: number, timing: KeyframeAnimationOptions): void {
  const ways = [...before].flatMap(([one, stood]) => {
    const now = one.getBoundingClientRect();
    return seen(stood) || seen(now) ? [[one, stood.top - now.top] as const] : [];
  });
  for (const [one, away] of ways) {
    // What stands above only goes where the page scrolls to.
    const cut = Math.abs(away - home) < 1 ? 0 : unseen;
    laid.carry(one, [0, open ? away : away - cut], [0, open && cut ? -cut : 0], timing);
  }
}

/** All that stands above and below a place, up to where the page scrolls. The place itself and what
 * holds it are left out: nothing is carried twice. */
export function around(place: HTMLElement): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (let one: HTMLElement | null = place; one?.parentElement; one = one.parentElement) {
    for (const child of one.parentElement.children) {
      if (child !== one && child instanceof HTMLElement) found.push(child);
    }
    if (SCROLLS.test(getComputedStyle(one.parentElement).overflowY)) break;
  }
  return found;
}

export const seen = (box: DOMRect) => box.height > 0 && box.bottom > 0 && box.top < window.innerHeight;

/** Something that unfolds in the middle of a page. The page is laid out once; what comes is uncovered,
 * and everything around it glides from where it was seen, also when the page itself scrolls along. */
export class Unfolds extends Component<Props, State> {
  state: State = { kept: this.props.open };
  private place = createRef<HTMLDivElement>();
  private body = createRef<HTMLDivElement>();
  private laid = new LaidOnce();
  private waits: ResizeObserver | null = null;

  static getDerivedStateFromProps(props: Props, state: State): State | null {
    return props.open && !state.kept ? { kept: true } : null;
  }

  componentWillUnmount() {
    this.waits?.disconnect();
    this.laid.settle();
  }

  getSnapshotBeforeUpdate(was: Props): Before | null {
    const place = this.place.current;
    if (was.open === this.props.open || was.still || this.props.still || !place || !canMove(place) || typeof ResizeObserver === "undefined") return null;
    return {
      parts: new Map(around(place).map((one) => [one, one.getBoundingClientRect()] as const).filter(([, box]) => box.height > 0)),
      home: place.parentElement!.getBoundingClientRect().top,
    };
  }

  componentDidUpdate(was: Props, state: State, before: Before | null) {
    // Only now is it gone from the page: uncovered any earlier, all of it would be seen once more.
    if (state.kept && !this.state.kept) this.laid.settle();
    if (was.open === this.props.open) return;
    this.waits?.disconnect();
    this.laid.settle();
    if (this.place.current && !was.still && !this.props.still) tellUnfolding(this.place.current, this.props.open);
    const [place, body] = [this.place.current, this.body.current];
    if (!before || !place || !body) {
      if (!this.props.open) this.setState({ kept: false });
      return;
    }
    // A chat that holds on to its end scrolls when it hears of its new height. It is asked first,
    // and still before anything is painted: only then does one see where everything ends.
    this.waits = new ResizeObserver(() => {
      this.waits?.disconnect();
      this.waits = null;
      this.glide(before, place, body);
    });
    this.waits.observe(place);
  }

  private glide(before: Before, place: HTMLElement, body: HTMLElement) {
    const timing = { duration: this.props.line ? LINE : UNFOLDS, easing: GOES } as const;
    const home = before.home - place.parentElement!.getBoundingClientRect().top;
    const box = body.getBoundingClientRect();
    const unseen = unseenOf(Math.min(box.top, box.top + home), box.height);
    glideAround(this.laid, before.parts, this.props.open, home, unseen, timing);
    if (this.props.line) {
      this.line(body, home).onfinish = this.ends;
      this.laid.startSeen();
      return;
    }
    const move = body.animate(covered(this.props.open, home, unseen), { ...timing, fill: "both" });
    this.laid.moves.push(moving(move));
    move.onfinish = this.ends;
    this.laid.startSeen();
  }

  private ends = () => {
    if (this.props.open) this.laid.settle();
    else this.setState({ kept: false });
  };

  private line(body: HTMLElement, home: number): Animation {
    const { open } = this.props;
    if (open) this.laid.restyle(body, "position", "relative");
    // The middle of what is seen: a notice can keep a distance from what stands above.
    const [whole, notice] = [body.getBoundingClientRect(), (body.firstElementChild ?? body).getBoundingClientRect()];
    const middle = notice.top - whole.top + notice.height / 2;
    const slit = (sides: string) => `inset(${middle - 1}px ${sides} ${whole.height - middle - 1}px ${sides})`;
    const line = document.createElement("i");
    line.setAttribute("aria-hidden", "true");
    // In front of the words and higher than the slit, which would show crumbs of them.
    Object.assign(line.style, { position: "absolute", insetInline: "0", top: `${middle - 2}px`, height: "4px", background: "var(--lens-text-secondary)", pointerEvents: "none" });
    body.append(line);
    this.laid.onSettle(() => line.remove());
    if (home) this.laid.carry(body, [0, home], [0, 0], { duration: LINE, easing: GOES });
    const timing = { duration: LINE, easing: GOES, fill: "both" } as const;
    const [full, shut] = [{ clipPath: "inset(0px 0px 0px 0px)" }, { clipPath: slit("0px") }];
    // How far the text below is when it passes the line: that is only seen while the text is beyond it.
    const at = Math.min(0.8, Math.max(0.2, whole.height ? middle / whole.height : 0.5));
    const off = 1 - at;
    const [lit, shape] = open ? [
      line.animate([{ opacity: 1 }, { opacity: 1, offset: at + 0.02 }, { opacity: 0, offset: at + 0.12 }, { opacity: 0 }], timing),
      body.animate([{ ...shut, opacity: 0 }, { ...shut, opacity: 0, offset: at - 0.05 }, { ...shut, opacity: 1, offset: at }, { ...full, opacity: 1 }], timing),
    ] : [
      line.animate([{ opacity: 0 }, { opacity: 0, offset: off - 0.1 }, { opacity: 1, offset: off }, { opacity: 1 }], timing),
      body.animate([full, { ...shut, offset: off }, { clipPath: slit("50%"), offset: off + 0.15 }, { clipPath: slit("50%") }], timing),
    ];
    this.laid.moves.push(moving(lit), moving(shape));
    return shape;
  }

  render() {
    const { open, children, stays, still: _still, line: _line, style, ...rest } = this.props;
    // Going: it takes no room any more, and is seen until it is covered.
    const goes = !open && this.state.kept;
    return (
      <div ref={this.place} {...rest} hidden={!this.state.kept} aria-hidden={!open || undefined}
        {...(open ? {} : { inert: "" })} style={goes ? { position: "relative", height: 0, overflow: "visible" } : style}>
        {this.state.kept || stays ? (
          <div ref={this.body} className="u-min-w-0" style={goes ? { position: "absolute", insetInline: 0, top: 0 } : undefined}>{children}</div>
        ) : null}
      </div>
    );
  }
}
