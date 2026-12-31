import { Component, createRef } from "react";
import { canMove, GOES, LANDS } from "@/ui/design/motion/movement";
import { moving } from "@/ui/design/motion/moving";

const FALLS_MS = 460;
const FADES_MS = 160;
const RISES_MS = 200;
const PAGE = ".nx-first-chat";
const BOX = ".nx-first-well";
const TITLE = ".nx-first-greeting";
const LANDED = ".lens-chat-shell-bottom-chrome-inner";
const FRAME = ".lens-composer-frame, .lens-composer-shell";
const SAID = ".lens-chat-user-bubble";

type Props = { open: boolean };
type Before = { page: HTMLElement; box: DOMRect; title: HTMLElement | null; at: DOMRect | null };

/** The first message of a new chat: the box it was written in falls quickly to the end of the page and lands
 * softly, the greeting fades and the message rises into its place. The page is already the chat; one can write on at once. */
export class FirstLands extends Component<Props> {
  private place = createRef<HTMLSpanElement>();

  getSnapshotBeforeUpdate(was: Props): Before | null {
    const page = this.place.current?.closest<HTMLElement>(PAGE);
    const box = !was.open && this.props.open ? page?.querySelector(BOX) : null;
    if (!page || !box || !canMove(page)) return null;
    const title = page.querySelector<HTMLElement>(TITLE);
    const picture = title && title.cloneNode(true) as HTMLElement;
    if (title && picture) picture.style.color = getComputedStyle(title).color;
    return { page, box: box.getBoundingClientRect(), title: picture, at: title && title.getBoundingClientRect() };
  }

  componentDidUpdate(_was: Props, _state: unknown, before: Before | null) {
    if (!before?.box.height) return;
    const { page, box, title, at } = before;
    const landed = page.querySelector<HTMLElement>(LANDED);
    const now = landed?.querySelector(FRAME)?.getBoundingClientRect();
    if (landed && now) {
      // From where it began: what stands over it now would lie over the greeting otherwise.
      const [x, y] = [box.left + box.width / 2 - now.left - now.width / 2, box.top - now.top];
      moving(landed.animate([{ translate: `${x}px ${y}px` }, { translate: "0px 0px" }], { duration: FALLS_MS, easing: LANDS }));
    }
    page.querySelector(SAID)?.animate([{ opacity: 0, translate: "0 10px" }, { opacity: 1, translate: "0 0" }], { duration: RISES_MS, easing: LANDS });
    if (title && at) this.fade(page, title, at);
  }

  private fade(page: HTMLElement, title: HTMLElement, at: DOMRect) {
    const home = page.getBoundingClientRect();
    title.setAttribute("aria-hidden", "true");
    title.inert = true;
    Object.assign(title.style, {
      position: "absolute", zIndex: "2", margin: "0", left: `${at.left - home.left - page.clientLeft}px`, top: `${at.top - home.top - page.clientTop + page.scrollTop}px`,
      width: `${at.width}px`, height: `${at.height}px`, pointerEvents: "none",
    });
    page.append(title);
    const move = title.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADES_MS, easing: GOES, fill: "forwards" });
    move.onfinish = move.oncancel = () => title.remove();
  }

  render() {
    return <span ref={this.place} hidden />;
  }
}
