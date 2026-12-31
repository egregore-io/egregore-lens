import { Component, type RefObject } from "react";
import { canMove, LANDS } from "./movement";

type Props = {
  /** The list whose new last ones rise into their place. */
  within: RefObject<HTMLElement | null>;
  /** It is shown. What is there when it opens stands still. */
  open: boolean;
};

/** The next one in a list rises when it comes, and waits for nothing: an agent may be faster than any movement. */
export class Rises extends Component<Props> {
  getSnapshotBeforeUpdate(was: Props): number | null {
    const list = this.props.within.current;
    return was.open && this.props.open && list?.isConnected ? list.childElementCount : null;
  }

  componentDidUpdate(_was: Props, _state: unknown, before: number | null) {
    const list = this.props.within.current;
    // An empty list that fills is not a next one.
    if (!before || !list || list.childElementCount <= before || !canMove(list)) return;
    for (const one of [...list.children].slice(before)) {
      one.animate([{ opacity: 0, translate: "0 10px" }, { opacity: 1, translate: "0 0" }],
        { duration: 200, easing: LANDS });
    }
  }

  render() {
    return null;
  }
}
