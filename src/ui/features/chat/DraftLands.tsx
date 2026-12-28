import { Component, createRef } from "react";
import { canMove, GOES, LANDS } from "@/ui/design/motion/movement";

const FALLS_MS = 460;
const FADES_MS = 160;
const BOX = ".lens-chat-shell-bottom-chrome-inner";
const TITLE = ".lens-chat-shell-empty-hero";

type Props = { draft: boolean };
type Before = { box: HTMLElement; stood: DOMRect; title: HTMLElement | null };

/** The first message of a new chat: the box it was written in falls quickly to the end of the page and
 * lands softly, and the title fades. The page is already the chat; one can write on at once. */
export class DraftLands extends Component<Props> {
  private place = createRef<HTMLSpanElement>();

  private root = () => this.place.current?.closest<HTMLElement>(".lens-chat-shell-root") ?? null;

  getSnapshotBeforeUpdate(was: Props): Before | null {
    const box = was.draft && !this.props.draft ? this.root()?.querySelector<HTMLElement>(BOX) : null;
    if (!box || !canMove(box)) return null;
    return { box, stood: box.getBoundingClientRect(), title: this.root()!.querySelector<HTMLElement>(TITLE) };
  }

  componentDidUpdate(_was: Props, _state: unknown, before: Before | null) {
    if (!before?.box.isConnected || !before.stood.height) return;
    const { box, stood, title } = before;
    const now = box.getBoundingClientRect();
    // Its words stand where they stood: the box is measured from its lower edge, which is what lands.
    box.animate([{ translate: `${stood.left - now.left}px ${stood.bottom - now.bottom}px` }, { translate: "0px 0px" }], { duration: FALLS_MS, easing: LANDS });
    if (title && !title.isConnected) this.fade(title);
  }

  private fade(title: HTMLElement) {
    const root = this.root();
    if (!root) return;
    title.setAttribute("aria-hidden", "true");
    // It is only seen in an empty chat, and this one is none any more.
    Object.assign(title.style, {
      display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "flex-end",
      bottom: "max(calc(var(--lens-space-6) + 11.5rem), 50%)", paddingBottom: "var(--lens-space-6)", pointerEvents: "none",
    });
    root.append(title);
    const move = title.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADES_MS, easing: GOES, fill: "forwards" });
    move.onfinish = move.oncancel = () => title.remove();
  }

  render() {
    return <span ref={this.place} hidden />;
  }
}
