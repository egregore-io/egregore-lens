import { canMove, GOES, WEIGHT } from "./movement";
import "./landing.css";

type Box = Pick<DOMRect, "left" | "top" | "width" | "height">;
const LINES = [
  { left: "0", right: "0", top: "0", height: "1px" }, { left: "0", right: "0", bottom: "0", height: "1px" },
  { top: "0", bottom: "0", left: "0", width: "1px" }, { top: "0", bottom: "0", right: "0", width: "1px" },
];

/** With round corners: two ends that keep their shape and what is between them, which gets longer. */
const ends = (round: number) => [
  { top: "0", bottom: "0", left: "0", width: `${round}px`, borderWidth: "1px 0 1px 1px", borderRadius: `${round}px 0 0 ${round}px` },
  { top: "0", bottom: "0", left: `${round}px`, right: `${round}px`, borderWidth: "1px 0" },
  { top: "0", bottom: "0", right: "0", width: `${round}px`, borderWidth: "1px 1px 1px 0", borderRadius: `0 ${round}px ${round}px 0` },
];

/** The one place where the thing in the hand would land. To another one it stretches, goes a little too far and settles. */
export class Landing {
  private area: HTMLElement | null = null;

  show(to: Box | null, round = 0, look: Record<string, string> = {}) {
    const old = this.area;
    // Overtaken, it goes on from where it is seen.
    const seen = old && [old.firstElementChild!, old.lastElementChild!].map((piece) => piece.getBoundingClientRect());
    const from = !old || !seen ? null : "round" in old.dataset
      ? new DOMRect(seen[0].left, seen[0].top, seen[1].right - seen[0].left, seen[0].height) : seen[0];
    this.area = null;
    if (!to) {
      if (!old) return;
      const moves = Boolean(canMove(old));
      if (moves) old.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 70, easing: GOES, fill: "forwards" }).onfinish = () => old.remove();
      else old.remove();
      return;
    }
    old?.remove();
    const area = this.area = document.createElement("div");
    area.className = "lens-lands";
    area.setAttribute("aria-hidden", "true");
    if (round) area.dataset.round = "";
    for (const [name, value] of Object.entries(look)) if (value) area.style.setProperty(name, value);
    Object.assign(area.style, { left: `${to.left}px`, top: `${to.top}px`, width: `${to.width}px`, height: `${to.height}px` });
    const piece = (name: string, look: object) => {
      const one = document.createElement(name);
      Object.assign(one.style, look);
      return one;
    };
    area.append(...(round ? ends(round).map((look) => piece("b", look)) : [piece("b", {}), ...LINES.map((look) => piece("i", look))]));
    document.body.append(area);
    if (!canMove(area)) return;
    if (!from) {
      area.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: GOES });
      return;
    }
    const [x, y, w, h] = [from.left - to.left, from.top - to.top, from.width / to.width, from.height / to.height];
    const [end, foot] = [from.left + from.width - to.left - to.width, from.top + from.height - to.top - to.height];
    const between = (from.width - 2 * round) / Math.max(1, to.width - 2 * round);
    const starts = round ? [[x, y, 1, h], [x, y, between, h], [end, y, 1, h]] : [[x, y, w, h], [x, y, w, 1], [x, foot, w, 1], [x, y, 1, h], [end, y, 1, h]];
    [...area.children].forEach((piece, index) => {
      const [left, top, wide, tall] = starts[index];
      piece.animate([{ transform: `translate(${left}px, ${top}px) scale(${wide}, ${tall})` }, { transform: "none" }], { duration: 320, easing: WEIGHT });
    });
  }

  remove() {
    this.area?.remove();
    this.area = null;
  }
}

/** Which surface is showing the landing now (through its leave grace period too). */
type LandingOwner = object;
/** One thing at a time is dragged over the page: from one place that would take it to the next there is one area. */
const landing = new Landing();
let over: { place: Element; at: string } | null = null;
let owner: LandingOwner | undefined;
let left: ReturnType<typeof setTimeout> | undefined;
const ENDS = ["drop", "dragend"];
function detachEnds() {
  for (const end of ENDS) window.removeEventListener(end, onDragEnd, { capture: true });
}
const onDragEnd = () => {
  detachEnds();
  landsAt(null);
};

/** Stops any pending landing and removes its area: call it when the surface showing it goes away. Other surfaces' landing is left alone. */
export function clearLanding(of?: LandingOwner) {
  if (of !== undefined && owner !== of) return;
  clearTimeout(left);
  left = undefined;
  over = null;
  owner = undefined;
  detachEnds();
  landing.remove();
}

export function landsAt(place: Element | null, of?: LandingOwner) {
  if (!place && of !== undefined && owner !== undefined && owner !== of) return;
  clearTimeout(left);
  if (!place) {
    // Leaving one place comes just before entering the next.
    owner = of ?? owner;
    left = setTimeout(() => {
      left = undefined;
      over = null;
      owner = undefined;
      detachEnds();
      landing.show(null);
    }, 40);
    return;
  }
  const box = place.getBoundingClientRect();
  const at = [box.left, box.top, box.width, box.height].map(Math.round).join();
  if (over?.place === place && over.at === at) {
    owner = of ?? owner;
    return;
  }
  if (!over) for (const end of ENDS) window.addEventListener(end, onDragEnd, { once: true, capture: true });
  over = { place, at };
  owner = of ?? owner;
  const look = getComputedStyle(place);
  landing.show(box, Math.min(parseFloat(look.borderTopLeftRadius) || 0, box.width / 2, box.height / 2),
    { "--lands-ground": look.getPropertyValue("--lands-ground"), "--lands-edge": look.getPropertyValue("--lands-edge") });
}
