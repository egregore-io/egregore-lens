import { useEffect } from "react";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";

const TURN = ".lens-copilot__turn";

/** On the phone a touch on a message shows its signs, a second one or a touch elsewhere puts them away.
 * It marks the message itself: a long chat is not drawn anew for it. */
export function useTouchedTurn(scroller: HTMLElement | null): void {
  const phone = usePhoneLayout();
  useEffect(() => {
    if (!phone || !scroller) return;
    const touch = ({ target }: MouseEvent) => {
      // A key, a link or a chip in the text does its own thing; marking words is no touch either.
      if (!(target instanceof Element) || target.closest("a, button, input, textarea, summary, [role], [data-phone-gesture]")) return;
      if (window.getSelection()?.isCollapsed === false) return;
      const turn = target.closest<HTMLElement>(TURN);
      const was = turn?.hasAttribute("data-touched");
      for (const other of scroller.querySelectorAll(`${TURN}[data-touched]`)) other.removeAttribute("data-touched");
      if (turn && !was) turn.setAttribute("data-touched", "");
    };
    scroller.addEventListener("click", touch);
    return () => scroller.removeEventListener("click", touch);
  }, [phone, scroller]);
}
