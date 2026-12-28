import { Component, createRef } from "react";
import { canMove, GOES } from "./movement";

const ROLLS = 220;
const STRETCHES = 240;

/** A number that rolls like a counter when it changes: up when it grows, down when it falls. */
export class Rolls extends Component<{ children: string | number }> {
  private place = createRef<HTMLElement>();

  componentDidUpdate(was: { children: string | number }) {
    const [old, now] = [was.children, this.props.children];
    const place = this.place.current;
    const words = place?.firstElementChild;
    // Only from one number to the next: what was not known yet simply stands there.
    if (old === now || !canMove(place) || !words || Number.isNaN(Number.parseFloat(`${old}`)) || Number.isNaN(Number.parseFloat(`${now}`))) return;
    const way = Number.parseFloat(`${now}`) >= Number.parseFloat(`${old}`) ? 1 : -1;
    place.querySelectorAll("[data-leaves]").forEach((one) => one.remove());
    const gone = document.createElement("bdi");
    gone.dataset.leaves = "";
    gone.setAttribute("aria-hidden", "true");
    gone.textContent = `${old}`;
    Object.assign(gone.style, { position: "absolute", insetInlineStart: "0", insetBlockStart: "0", whiteSpace: "nowrap" });
    place.append(gone);
    const timing = { duration: ROLLS, easing: GOES };
    // Cut above and below, not at the sides: the old number can be the wider one.
    place.animate([{ clipPath: "inset(0 -4em)" }, { clipPath: "inset(0 -4em)" }], timing);
    words.animate([{ transform: `translateY(${way * 100}%)` }, { transform: "none" }], timing);
    const move = gone.animate([{ transform: "none" }, { transform: `translateY(${way * -100}%)` }], timing);
    move.onfinish = move.oncancel = () => gone.remove();
  }

  render() {
    // Not a `span`: many a page gives its spans a look of their own.
    return <bdi ref={this.place} style={{ position: "relative", display: "inline-block" }}><bdi style={{ display: "inline-block" }}>{this.props.children}</bdi></bdi>;
  }
}

type FillProps = { percent: number; "data-low"?: string; "data-window"?: string; className?: string };

/** What a bar is filled with. It takes its new length at once and is seen to stretch there. */
export class BarFill extends Component<FillProps> {
  private place = createRef<HTMLElement>();

  componentDidUpdate(was: FillProps) {
    const place = this.place.current;
    if (was.percent === this.props.percent || this.props.percent <= 0 || !canMove(place)) return;
    place.animate([{ transformOrigin: "0 50%", transform: `scaleX(${Math.max(0, was.percent) / this.props.percent})` }, { transformOrigin: "0 50%", transform: "none" }],
      { duration: STRETCHES, easing: GOES });
  }

  render() {
    const { percent, ...rest } = this.props;
    return <i ref={this.place} {...rest} style={{ width: `${percent}%` }} />;
  }
}
