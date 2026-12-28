/** An edge of the right side that is dragged. The center takes its new width at every step, so a chat is always
 * drawn as wide as it stands. The page beside it can be anything, and as heavy: it keeps the size and the content
 * it had, is only pushed along, and takes its new size once, when the edge is let go. */
let away = 0;

/** How far the edge is from where the side was laid out for. Nought when nothing is held. */
export const heldAway = () => away;

const STRIP = ".lens-header-side-slot";

export type HeldPanes = { to(x: number): void; end(): void };

export function holdPanes(handle: HTMLElement, main: HTMLElement, side: HTMLElement): HeldPanes {
  const strip = handle.closest(".lens-app-shell")?.querySelector<HTMLElement>(STRIP) ?? null;
  const stood = side.getBoundingClientRect().left;
  const wide = main.getBoundingClientRect().width;
  const pushed = [side, handle, strip].filter((element) => element !== null);
  const before = pushed.map((element) => [element, element.style.translate, element.style.willChange] as const);
  const { flex, marginRight } = main.style;
  // A picture of its own from the start: then a step only puts it somewhere else. The tabs in the bar are small
  // and are painted along: as a picture of their own they could be missing in the first one.
  side.style.willChange = "translate";
  let over = false;
  return {
    to(x) {
      if (over) return;
      away = x - stood;
      for (const element of pushed) element.style.translate = `${away}px 0`;
      // The margin takes up what the center gains or gives: the side is not moved in the layout.
      main.style.flex = `0 0 ${Math.max(0, wide + away)}px`;
      main.style.marginRight = `${-away}px`;
    },
    end() {
      if (over) return;
      over = true;
      away = 0;
      for (const [element, translate, willChange] of before) Object.assign(element.style, { translate, willChange });
      Object.assign(main.style, { flex, marginRight });
    },
  };
}
