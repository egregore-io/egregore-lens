import { useLayoutEffect, useRef } from "react";
import { canMove } from "@/ui/design/motion/movement";
import { moving } from "@/ui/design/motion/moving";

/** The same as the rail itself takes when it comes over a page. */
const GLIDE = { duration: 460, easing: "cubic-bezier(0.32, 0.72, 0, 1)" };

/** The rows the highlight can be tied to; WorkspaceRail.css names the same ones. */
const IN_SECTION = ".lens-ws-section-body:not([hidden])";
const LANE = `${IN_SECTION} .nx-sess-row[data-selected], ${IN_SECTION} .nx-chan-row[data-active="true"]`;
const ENTRY = `${IN_SECTION} .lens-ws-entry[aria-current]`;
const openRow = (body: Element) =>
  [...body.querySelectorAll(LANE)].at(-1) ?? [...body.querySelectorAll(ENTRY)].at(-1) ?? null;
/** How far a running movement still holds it away from its place. */
const carried = (mark: Element) => parseFloat(getComputedStyle(mark).translate.split(" ")[1] ?? "") || 0;

/** The one highlight of the rail. CSS ties it to the open row; when another row opens it stands there at once
 * and is carried over from the row before, so the rail is not laid out again on the way. */
export function RailGlide({ folded }: { folded: boolean }) {
  const mark = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const glide = mark.current;
    const body = glide?.parentElement;
    if (!glide || !body) return;
    let row = openRow(body);
    let move: Animation | null = null;
    const follow = () => {
      const next = openRow(body);
      if (next === row) return;
      const before = row;
      row = next;
      if (!next) {
        move?.cancel();
        move = null;
        return;
      }
      if (!before?.isConnected || !before.getClientRects().length || !glide.getClientRects().length || !canMove(glide)) return;
      const way = before.getBoundingClientRect().top - next.getBoundingClientRect().top + carried(glide);
      move?.cancel();
      move = moving(glide.animate([{ translate: `0 ${way}px` }, { translate: "0 0" }], GLIDE));
    };
    const rows = new MutationObserver(follow);
    rows.observe(body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-selected", "data-active", "aria-current", "hidden"] });
    return () => {
      rows.disconnect();
      move?.cancel();
    };
    // The rail folds and unfolds with a movement of its own.
  }, [folded]);
  return <i ref={mark} className="lens-ws-glide" aria-hidden />;
}
