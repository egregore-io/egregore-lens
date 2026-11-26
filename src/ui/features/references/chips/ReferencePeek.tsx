// The hover peek for anything that names a ticket, decision, channel,
// agent, file or Nexus message (Earl 2026-11-25: "hover shows, click goes to
// where the thing lives"; "hover should work for every chip too"). It rides
// the app's one hover primitive (HoverCard: open delay, leave grace, focus
// opens it, Escape closes it, viewport-aware placement) and adds the pin:
// pinned, it stays while you keep working, the whole card text shows (scrolling)
// and Open / Copy appear; Escape or the pin closes it.
//
// The peek's content is read only once it opens (never before the delay),
// from the shared cache, and a read still running when it closes is
// cancelled. Inside a peek, chips draw no peek of their own.
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/ui/design/primitives";
import type { Reference, ReferenceScope, ScopedReferenceEntry } from "../references";

/** What a peek shows: its target, as the chip knows it. */
export type PeekTarget =
  | { kind: "ticket"; alias: string }
  | { kind: "decision"; alias: string }
  | { kind: "file"; path: string; line?: number }
  | {
      kind: "scoped";
      style: "agent" | "channel" | "link";
      reference: Reference;
      entry: ScopedReferenceEntry;
      scope: ReferenceScope | null;
    }
  /** A person or agent the app names without a Nexus identity here (an assignee): its name, and what it is to this place. */
  | { kind: "person"; name: string; role?: string; projectId?: string | null; scope?: ReferenceScope | null };

export const PEEK_OPEN_DELAY_MS = 350;
export const PEEK_CLOSE_DELAY_MS = 150;

const InsidePeek = createContext(false);

/** True inside a peek: a chip there is drawn without a peek of its own. */
export function useInsidePeek(): boolean {
  return useContext(InsidePeek);
}

const PeekCard = lazy(() => import("./peekCards"));

export type PeekActions = {
  /** Where a click goes, in words ("Action Board · T-242"). */
  place: string;
  /** Opens the thing (the chip's own click). Absent: the peek offers no Open. */
  open?: () => void;
  /** What Copy puts on the clipboard (the reference as written). */
  copy?: string;
  /** One more pinned action of this kind (a file's "External": its external editor). */
  extra?: { label: string; run: () => void };
  /** Where the thing lives (the same "Go to source" as its right-click menu). */
  source?: () => void;
  sourceLabel?: string;
};

/**
 * Wraps ONE element (a chip, or a control such as an assignee menu button)
 * with the peek. The element keeps its own click; the peek only shows on
 * hover or focus, after the delay.
 */
export function ReferencePeek({
  target,
  actions,
  children,
  label,
  anchor,
  pinnable = true,
}: {
  target: PeekTarget;
  actions: PeekActions;
  children: ReactElement;
  /** The peek's accessible name ("T-242 preview"). */
  label: string;
  /**
   * The element is itself another popup's trigger (a menu or context-menu
   * button): the peek anchors on a wrapper around it, inline (a chip or
   * button) or as a full-width row, so both popups place correctly.
   */
  anchor?: "inline" | "row" | "text";
  /** False for something unavailable: its peek offers nothing, so it cannot be pinned either. */
  pinnable?: boolean;
}) {
  const inside = useContext(InsidePeek);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const pinRef = useRef<HTMLButtonElement | null>(null);
  const focusPin = useRef(false);

  useEffect(() => {
    if (pinned && focusPin.current) {
      focusPin.current = false;
      pinRef.current?.focus();
    }
  }, [pinned]);

  if (inside) return children;
  const child = Children.only(children);
  if (!isValidElement(child)) return children;

  const close = () => {
    setPinned(false);
    setOpen(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const own = anchor ? undefined : (child.props as { onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void }).onKeyDown;
    own?.(event);
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && (open || pinned)) {
      close();
      return;
    }
    // P pins the peek while it shows (and moves focus into it).
    if (pinnable && (event.key === "p" || event.key === "P") && open && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      focusPin.current = true;
      setPinned(true);
    }
  };

  return (
    <HoverCard
      open={open || pinned}
      onOpenChange={(next) => {
        if (!next && pinned) return;
        setOpen(next);
      }}
      openDelay={PEEK_OPEN_DELAY_MS}
      closeDelay={PEEK_CLOSE_DELAY_MS}
    >
      <HoverCardTrigger asChild>
        {anchor ? (
          <span className="lens-peek-anchor" data-anchor={anchor} onKeyDown={onKeyDown}>{child}</span>
        ) : cloneElement(child as ReactElement<{ onKeyDown?: unknown }>, { onKeyDown })}
      </HoverCardTrigger>
      <HoverCardContent
        className="lens-peek"
        side="top"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        role={pinned ? "dialog" : "tooltip"}
        aria-label={label}
        data-pinned={pinned ? "true" : "false"}
        data-peek={target.kind === "scoped" ? target.style : target.kind}
        onEscapeKeyDown={close}
      >
        <InsidePeek.Provider value>
          <Suspense fallback={<div className="lens-peek-loading" aria-hidden="true" />}>
            <PeekCard
              target={target}
              actions={actions}
              pinned={pinned}
              pinRef={pinRef}
              onPin={() => (pinned ? close() : setPinned(true))}
            />
          </Suspense>
        </InsidePeek.Provider>
      </HoverCardContent>
    </HoverCard>
  );
}
