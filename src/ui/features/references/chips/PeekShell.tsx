// The one shape every peek card shares: a header that stays at the
// top (kind mark, id, title line, close), a middle that scrolls, and a foot
// that stays at the bottom (the reply composer above the foot's actions).
// The peek frame caps the card at one maximum height; short content keeps
// its own height, long content scrolls in the middle only.
import { createContext, useContext, useMemo, useState, type HTMLAttributes, type ReactNode } from "react";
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

type Slot = { element: HTMLDivElement | null; set: (element: HTMLDivElement | null) => void };
const ShellSlot = createContext<Slot>({ element: null, set: () => {} });

/** The frame alone. What stands in it is put together from the three parts below. */
export function PeekFrame({ children, className, ...rest }: Omit<ShellProps, "head" | "foot">) {
  const [element, set] = useState<HTMLDivElement | null>(null);
  return (
    <div {...useThemeScopeProps()} {...rest} className={cn("lens-peek-shell", className)} data-peek-shell="">
      <ShellSlot.Provider value={useMemo(() => ({ element, set }), [element])}>{children}</ShellSlot.Provider>
    </div>
  );
}
/** Stays at the top. */
export const PeekHead = ({ children }: { children?: ReactNode }) => <div className="lens-peek-shell-head" data-peek-part="head">{children}</div>;
/** Scrolls. */
export const PeekBody = ({ children }: { children?: ReactNode }) => (
  <ComposerSlot.Provider value={useContext(ShellSlot).element}>
    <div className="lens-peek-shell-body" data-peek-part="body" data-peek-scroll="">{children}</div>
  </ComposerSlot.Provider>
);
/** Stays at the bottom: what one writes, and the actions under it. */
export const PeekBase = ({ children }: { children?: ReactNode }) => (
  <div className="lens-peek-shell-foot" data-peek-part="foot">
    <div ref={useContext(ShellSlot).set} className="lens-peek-shell-composer" />
    {children}
  </div>
);

export function PeekShell({ head, foot, children, ...rest }: ShellProps) {
  return <PeekFrame {...rest}>
    {head ? <PeekHead>{head}</PeekHead> : null}
    <PeekBody>{children}</PeekBody>
    <PeekBase>{foot}</PeekBase>
  </PeekFrame>;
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
