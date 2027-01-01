import { useEffect, useLayoutEffect, useRef, type PointerEvent, type RefObject } from "react";
import { canMove, LANDS } from "@/ui/design/motion/movement";
import { moving } from "@/ui/design/motion/moving";

const GOES_ASIDE = 14;
/** As long as a press and the building of a long chat take together, and evenly: it must not stand still before the next page is there. */
const LEAVES_MS = 240;
const EVENLY = "cubic-bezier(0.3, 0.2, 0.6, 1)";
const COMES_MS = 200;
/** The page that goes stays a little to be seen, and the next one begins there: in between it never gets dark. */
const FAINT = 0.3;

/** One page of a pane takes the place of another. The old one begins to go with the press itself: what moves then
 * goes on while the next page is built, so the time for that is not seen as a stop. */
class PageTurn {
  private leaving: Animation | null = null;
  private coming: Animation | null = null;

  constructor(private pane: RefObject<HTMLElement | null>) {}

  private page = (id: string) => [...this.pane.current?.querySelectorAll<HTMLElement>("[data-surface-panel-id]") ?? []]
    .find((page) => page.dataset.surfacePanelId === id) ?? null;

  leaves(id: string, way: number) {
    const page = this.page(id);
    if (this.leaving || !canMove(page)) return;
    this.leaving = page.animate([{ opacity: 1, translate: "0 0" }, { opacity: FAINT, translate: `${-way * GOES_ASIDE}px 0` }],
      { duration: LEAVES_MS, easing: EVENLY, fill: "forwards" });
  }

  /** It was only pressed, or dragged away: the page comes back. */
  stays() {
    const back = this.leaving;
    this.leaving = null;
    if (!back) return;
    back.onfinish = () => back.cancel();
    back.reverse();
  }

  comes(id: string, way: number) {
    this.ends();
    const page = this.page(id);
    if (!canMove(page)) return;
    this.coming = moving(page.animate([{ opacity: FAINT, translate: `${way * GOES_ASIDE}px 0` }, { opacity: 1, translate: "0 0" }],
      { duration: COMES_MS, easing: LANDS }));
  }

  ends() {
    this.leaving?.cancel();
    this.coming?.cancel();
    this.leaving = this.coming = null;
  }
}

/** `wanted` is the tab that was chosen, `shown` the page that is seen: until the next one is built, that of before. */
export function usePageTurn(pane: RefObject<HTMLElement | null>, { wanted, shown, tabs, on }: {
  wanted: string | null; shown: string | null; tabs: readonly string[]; on: boolean;
}) {
  const turn = useRef<PageTurn>();
  turn.current ??= new PageTurn(pane);
  const now = useRef({ wanted, shown, tabs });
  const wayTo = (from: string, to: string, among: readonly string[]) =>
    among.includes(from) && among.includes(to) ? Math.sign(among.indexOf(to) - among.indexOf(from)) : 0;
  const letGo = useRef<() => void>();

  useLayoutEffect(() => {
    const before = now.current;
    now.current = { wanted, shown, tabs };
    if (!on || !shown || !before.shown) return;
    if (before.shown !== shown) turn.current!.comes(shown, wayTo(before.shown, shown, tabs));
    else if (before.wanted === wanted) return;
    // Chosen again before the other one was built: it never went.
    else if (wanted === shown) turn.current!.stays();
    else if (wanted) turn.current!.leaves(shown, wayTo(shown, wanted, tabs));
  });
  useEffect(() => () => { letGo.current?.(); turn.current!.ends(); }, []);

  return (event: PointerEvent) => {
    const tab = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-pane-tabs] [data-surface-tab]") : null;
    const to = tab?.dataset.surfaceTab;
    const from = now.current.shown;
    if (!on || !to || !from || to === from || event.button !== 0 || (event.target as Element).closest(".lens-tab-close")) return;
    letGo.current?.();
    turn.current!.leaves(from, wayTo(from, to, now.current.tabs));
    const released = () => {
      letGo.current?.();
      // The click that changes the page comes right after this.
      setTimeout(() => { if (now.current.shown === from && now.current.wanted === from) turn.current!.stays(); });
    };
    letGo.current = () => {
      window.removeEventListener("pointerup", released, true);
      window.removeEventListener("pointercancel", released, true);
      letGo.current = undefined;
    };
    window.addEventListener("pointerup", released, true);
    window.addEventListener("pointercancel", released, true);
  };
}
