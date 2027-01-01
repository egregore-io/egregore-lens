import { LaidOnce } from "./laidOnce";
import { canMove, GOES } from "./movement";
import { tellUnfolding } from "./unfolding";
import { around, covered, glideAround, UNFOLDS, unseenOf } from "./Unfolds";

/** The browser's own folding parts (`details`) unfold like all others: laid out once, what comes is
 * uncovered and everything around it glides. One listener for the whole page. */
export function watchDetails(): () => void {
  const running = new Map<HTMLDetailsElement, LaidOnce>();
  const press = (event: MouseEvent) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    const summary = event.target.closest("summary");
    const details = summary?.parentElement;
    if (!(details instanceof HTMLDetailsElement) || !canMove(details)) return;
    // Something inside the heading that has its own press does not fold it.
    const own = event.target.closest("a, button, input, select, textarea, label");
    if (own && summary!.contains(own)) return;
    running.get(details)?.settle();
    const parts = [...details.children].filter((part): part is HTMLElement => part instanceof HTMLElement && part !== summary);
    const before = new Map(around(details).map((one) => [one, one.getBoundingClientRect()] as const).filter(([, box]) => box.height > 0));
    const stoodAt = details.getBoundingClientRect().top;
    const laid = new LaidOnce();
    running.set(details, laid);
    const closing = details.open;
    tellUnfolding(details, !closing);
    if (closing) {
      event.preventDefault();
      const home = details.getBoundingClientRect();
      if (getComputedStyle(details).position === "static") laid.restyle(details, "position", "relative");
      const stood = parts.map((part) => [part, part.getBoundingClientRect(), part.style.cssText] as const);
      for (const [part, box, style] of stood) {
        Object.assign(part.style, {
          position: "absolute", boxSizing: "border-box", margin: "0", left: `${box.left - home.left - details.clientLeft}px`,
          top: `${box.top - home.top - details.clientTop}px`, width: `${box.width}px`, height: `${box.height}px`,
        });
        laid.onSettle(() => { part.style.cssText = style; });
      }
      laid.onSettle(() => {
        details.open = false;
        running.delete(details);
      });
    }
    // The browser opens it after this press; before the next picture everything has its place.
    requestAnimationFrame(() => {
      if (running.get(details) !== laid || (!closing && !details.open)) return;
      const timing = { duration: UNFOLDS, easing: GOES } as const;
      const home = stoodAt - details.getBoundingClientRect().top;
      // Several parts below one heading are each uncovered by themselves, all the way.
      const box = parts.length === 1 ? parts[0].getBoundingClientRect() : null;
      const unseen = box ? unseenOf(Math.min(box.top, box.top + home), box.height) : 0;
      glideAround(laid, before, !closing, home, unseen, timing);
      for (const part of parts) laid.moves.push(part.animate(covered(!closing, home, unseen), { ...timing, fill: "both" }));
      const last = laid.moves.at(-1);
      const done = () => { laid.settle(); running.delete(details); };
      if (!last) return done();
      last.onfinish = done;
      laid.startSeen();
    });
  };
  // After the page's own listeners: one of them can have said no.
  window.addEventListener("click", press);
  return () => {
    window.removeEventListener("click", press);
    for (const laid of running.values()) laid.settle();
  };
}
