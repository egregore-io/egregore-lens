import { Component, createRef } from "react";
import { ringFrom } from "./Rings";
import "./workWord.css";

/** How long the button says that it worked. */
const SAID_MS = 1400;

type Props = {
  busy: boolean;
  /** What went wrong, if something did: then nothing lights up. */
  failed?: unknown;
  /** What the button does, what it is doing, and what it says when that worked. */
  words: readonly [does: string, doing: string, done?: string];
};

/** The word of a button that works for a moment. The button keeps its width, a thin line runs through once while it
 * works, and when it worked the button sends out one ring. */
export class WorkWord extends Component<Props, { worked: boolean }> {
  state = { worked: false };
  private place = createRef<HTMLSpanElement>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  componentWillUnmount() {
    clearTimeout(this.timer);
  }

  componentDidUpdate(was: Props) {
    if (was.busy === this.props.busy) return;
    clearTimeout(this.timer);
    const worked = was.busy && !this.props.failed;
    if (worked !== this.state.worked) this.setState({ worked });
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
        {[does, doing, ...(done ? [done] : [])].map((word) => <i key={word} data-word={word} data-shown={word === says ? "" : undefined} aria-hidden />)}
        <span>{busy ? doing : does}</span>
        {busy ? <b aria-hidden /> : null}
      </span>
    );
  }
}
