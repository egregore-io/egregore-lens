// The one shape every peek card shares (T-842): a header that stays at the
// top (kind mark, id, title line, close), a middle that scrolls, and a foot
// that stays at the bottom (the reply composer above the foot's actions).
// The peek frame caps the card at one maximum height; short content keeps
// its own height, long content scrolls in the middle only.
import { createContext, useContext, useState, type HTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { cn } from "@/lib/utils";

/** undefined: not inside a shell. null: inside one, slot not mounted yet. */
const ComposerSlot = createContext<HTMLElement | null | undefined>(undefined);

type ShellProps = Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  head?: ReactNode;
  foot?: ReactNode;
  children?: ReactNode;
};

export function PeekShell({ head, foot, children, className, ...rest }: ShellProps) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <div {...useThemeScopeProps()} {...rest} className={cn("lens-peek-shell", className)} data-peek-shell="">
      {head ? <div className="lens-peek-shell-head" data-peek-part="head">{head}</div> : null}
      <ComposerSlot.Provider value={slot}>
        <div className="lens-peek-shell-body" data-peek-part="body" data-peek-scroll="">{children}</div>
      </ComposerSlot.Provider>
      <div className="lens-peek-shell-foot" data-peek-part="foot">
        <div ref={setSlot} className="lens-peek-shell-composer" />
        {foot}
      </div>
    </div>
  );
}

/**
 * A reply composer that lives inside the scrolling middle in the component
 * tree but is drawn in the shell's foot, so it stays put while the middle
 * scrolls. Outside a peek shell it is drawn where it stands.
 */
export function PeekComposer({ className, children }: { className?: string; children: ReactNode }) {
  const slot = useContext(ComposerSlot);
  if (slot === undefined) return <>{children}</>;
  if (slot === null) return null;
  return createPortal(<div className={className}>{children}</div>, slot);
}

/** Scroll the peek's middle just enough to show an element that just opened in it. */
export function revealInPeek(element: HTMLElement | null) {
  const scroller = element?.closest<HTMLElement>("[data-peek-scroll]");
  if (!element || !scroller) return;
  const view = scroller.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  if (box.bottom > view.bottom) scroller.scrollTop += Math.min(box.bottom - view.bottom, box.top - view.top);
  else if (box.top < view.top) scroller.scrollTop -= view.top - box.top;
}
