import { canMove, GOES } from "./movement";

const LIGHT = 900;

/** The edge of a card is lit for a moment, all the way around, and calms down: what was pressed on it has counted. */
export function lightsEdge(card: Element | null | undefined): void {
  if (!card || !canMove(card)) return;
  card.querySelector(":scope > .lens-edge-light")?.remove();
  if (getComputedStyle(card).position === "static") card.style.position = "relative";
  const light = document.createElement("i");
  light.className = "lens-edge-light";
  light.setAttribute("aria-hidden", "true");
  Object.assign(light.style, { position: "absolute", inset: "0", zIndex: "1", borderRadius: "inherit", pointerEvents: "none", boxShadow: "inset 0 0 0 1.5px var(--lens-text-primary)" });
  card.append(light);
  const move = light.animate([{ opacity: 0 }, { opacity: 1, offset: 0.2 }, { opacity: 0 }], { duration: LIGHT, easing: GOES });
  move.onfinish = move.oncancel = () => light.remove();
}
