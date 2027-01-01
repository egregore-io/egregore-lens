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
    comes: [[{ clipPath: "inset(-2px 100% -2px 0)" }, { clipPath: "inset(-2px -2px -2px 0)" }], { duration: 260, easing: GOES }],
    goes: [[{ opacity: 1 }, { opacity: 0 }], { duration: 70, easing: GOES }],
  },
} satisfies Record<string, { comes: Step; goes: Step }>;
export type SwapWay = keyof typeof WAYS;

type Props = {
  /** Which one is shown. Another name is another thing. */
  name: string;
  way: SwapWay;
  children: ReactNode;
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
    if (sign && copy) {
      const { fill, width, height } = getComputedStyle(sign);
      Object.assign(copy.style, { fill, width, height });
    }
    return picture;
  }

  componentDidUpdate(_was: Props, _state: unknown, old: Element | null) {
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
    now.animate(comes[0], { fill: "backwards", ...comes[1] });
    // What fades lies over what comes: a sign may, a word may not.
    if (this.props.way === "fades" && /\w/.test(gone.textContent ?? "")) return;
    place.append(gone);
    const move = gone.animate(goes[0], { fill: "forwards", ...goes[1] });
    move.onfinish = move.oncancel = () => gone.remove();
  }

  render() {
    return <span ref={this.place} className={this.props.className} style={{ position: "relative", display: "inline-flex", minWidth: 0 }}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: "inherit", minWidth: 0 }}>{this.props.children}</span>
    </span>;
  }
}
