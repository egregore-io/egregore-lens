import { Component, createRef } from "react";
import { Check } from "lucide-react";
import { canMove, GOES } from "./movement";
import { ringFrom } from "./Rings";
import "./workWord.css";

/** How long the button says that it worked. */
const SAID_MS = 1400;
const FADES = 180;

type Props = {
  busy: boolean;
  /** What went wrong, if something did: then nothing lights up. */
  failed?: unknown;
  /** What the button does, what it is doing, and what it says when that worked. */
  words: readonly [does: string, doing: string, done?: string];
};

/** The word of a button that works for a moment. The button keeps its width, a thin line runs through once while it
 * works, and when it worked the button sends out one ring and has a tick beside its word. */
export class WorkWord extends Component<Props, { worked: boolean }> {
  state = { worked: false };
  private place = createRef<HTMLSpanElement>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  componentWillUnmount() {
    clearTimeout(this.timer);
  }

  /** Another word fades in; the old one is not seen under it. */
  private fades() {
    const word = this.place.current?.querySelector(":scope > [data-shown]") ?? this.place.current?.querySelector(":scope > span");
    if (word && canMove(word)) word.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADES, easing: GOES });
  }

  componentDidUpdate(was: Props, had: { worked: boolean }) {
    if (was.busy === this.props.busy) {
      if (had.worked !== this.state.worked) this.fades();
      return;
    }
    clearTimeout(this.timer);
    const worked = was.busy && !this.props.failed;
    if (worked !== this.state.worked) this.setState({ worked });
    else this.fades();
    if (!worked) return;
    this.timer = setTimeout(() => this.setState({ worked: false }), SAID_MS);
    const button = this.place.current?.closest<HTMLElement>("button");
    if (button) ringFrom(button);
  }

  render() {
    const { busy, words: [does, doing, done] } = this.props;
    const says = !busy && this.state.worked ? done : undefined;
    return (
      <span ref={this.place} className="lens-work-word" data-says={says ? "" : undefined}>
        {[does, doing, ...(done ? [done] : [])].map((word) => <i key={word} data-word={word} data-shown={word === says ? "" : undefined} aria-hidden>{word === says ? <Check /> : null}</i>)}
        <span>{busy ? doing : does}</span>
        {busy ? <b aria-hidden /> : null}
      </span>
    );
  }
}
