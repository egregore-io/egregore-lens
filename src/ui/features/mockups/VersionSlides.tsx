import { Component, createRef, type ReactElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { canMove, GOES } from "@/ui/design/motion/movement";
import { moving } from "@/ui/design/motion/moving";
import "./versionSlides.css";

const SLIDES = 300;
/** A page that never says it is there is shown after this long. */
const LONGEST = 1500;
const LOADED = ["load", "dom-ready", "did-finish-load", "did-fail-load"];

type Props = {
  /** Which page is shown. Null while the next one is only being fetched. */
  id: string | null;
  /** Its number: a higher one comes from the right, a lower one from the left. */
  at: number;
  /** The same page for as long as it is only seen: it tells nobody anything any more. */
  still(page: ReactElement): ReactElement;
  /** What is said while there is no page at all. */
  otherwise: ReactNode;
  /** Something went wrong: then no old page stays in front of what is said. */
  failed: boolean;
  children: ReactElement | null;
};
type Page = { id: string; at: number; page: ReactElement };

/** Another version of a page: the old one stays until the new one is there, then the new one pushes it aside. */
export class VersionSlides extends Component<Props> {
  private stage = createRef<HTMLDivElement>();
  /** The page one sees: it stays in front until the next one has slid in. */
  private front: Page | null = null;
  /** The one that slides in now. */
  private comes: Page | null = null;
  private waitsFor: string | null = null;
  private moves: Animation[] = [];
  private stop = () => {};

  componentDidMount() {
    this.front = this.shown();
  }

  componentWillUnmount() {
    this.rest();
  }

  private shown(): Page | null {
    const { id, at, children } = this.props;
    return id !== null && children ? { id, at, page: children } : null;
  }

  private rest() {
    this.stop();
    for (const move of this.moves) move.cancel();
    this.moves = [];
    this.comes = null;
    this.waitsFor = null;
  }

  componentDidUpdate() {
    const now = this.shown();
    if (this.comes && this.comes.id !== this.props.id) {
      // Another one is wanted already: the last one is there.
      this.front = this.comes;
      this.rest();
    }
    if (this.props.failed || !this.front || !canMove(this.stage.current) || now?.id === this.front.id) {
      this.rest();
      this.front = this.props.failed ? null : now;
    } else if (now && !this.comes && this.waitsFor !== now.id) this.wait(now);
  }

  /** Until the new page has painted something, the old one is in front of it. */
  private wait(now: Page) {
    this.stop();
    this.waitsFor = now.id;
    const stage = this.stage.current!;
    const go = () => {
      this.stop();
      this.slide(now);
    };
    const loaded = (event: Event) => {
      if (event.target instanceof Element && event.target.matches("iframe, webview") && !event.target.closest("[data-old]")) go();
    };
    for (const name of LOADED) stage.addEventListener(name, loaded, true);
    const timer = setTimeout(go, LONGEST);
    this.stop = () => {
      clearTimeout(timer);
      for (const name of LOADED) stage.removeEventListener(name, loaded, true);
      this.stop = () => {};
    };
  }

  private slide(now: Page) {
    const [gone, page] = [this.stage.current?.querySelector(":scope > [data-old]"), this.stage.current?.querySelector(":scope > :not([data-old])")];
    const over = () => {
      this.rest();
      this.front = this.shown();
      this.forceUpdate();
    };
    // While the page was loading somebody can have asked for no movement.
    if (!gone || !page || !this.front || !canMove(this.stage.current)) return over();
    this.comes = now;
    const side = now.at >= this.front.at ? 1 : -1;
    const timing = { duration: SLIDES, easing: GOES, fill: "both" } as const;
    this.moves = [
      moving(gone.animate([{ translate: "0 0" }, { translate: `${-100 * side}% 0` }], timing)),
      moving(page.animate([{ translate: `${100 * side}% 0` }, { translate: "0 0" }], timing)),
    ];
    // At once: the old page would be seen once more where it stood.
    this.moves[1].onfinish = () => flushSync(over);
  }

  render() {
    const { id, children, otherwise, failed, still } = this.props;
    const front = this.comes && this.comes.id !== id ? this.comes : this.front;
    const old = !failed && front && front.id !== id && canMove(this.stage.current) ? front : null;
    if (!children && !old) return otherwise;
    return <div ref={this.stage} className="mockups-slides">
      {old ? <div key={old.id} data-old="" aria-hidden="true" {...{ inert: "" }}>{still(old.page)}</div> : null}
      {children && id !== null ? <div key={id}>{children}</div> : null}
    </div>;
  }
}
