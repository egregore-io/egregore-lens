// A reference preview expands in place for this hover or focus visit.
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  lazy,
  Suspense,
  useContext,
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

export type PeekActionLabel = "Open" | "Go to board" | "Open chat" | "Open channel" | "Go to conversation";

export type PeekActions = {
  label?: PeekActionLabel;
  open?: () => void;
  conversation?: () => void;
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
}) {
  const inside = useContext(InsidePeek);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  if (inside) return children;
  const child = Children.only(children);
  if (!isValidElement(child)) return children;

  const close = () => {
    setExpanded(false);
    setOpen(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const own = anchor ? undefined : (child.props as { onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void }).onKeyDown;
    own?.(event);
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && open) {
      event.preventDefault();
      close();
    }
    if (open && (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey))) {
      const first = content.current?.querySelector<HTMLButtonElement>(".lens-peek-foot button");
      if (first) {
        event.preventDefault();
        returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        first.focus();
      }
    }
  };

  return (
    <HoverCard
      open={open}
      onOpenChange={(next) => {
        if (next) setOpen(true);
        else close();
      }}
      openDelay={PEEK_OPEN_DELAY_MS}
      closeDelay={PEEK_CLOSE_DELAY_MS}
    >
      <HoverCardTrigger asChild onBlur={(event) => {
        if (content.current?.contains(event.relatedTarget as Node | null)) event.preventDefault();
      }}>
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
        role="tooltip"
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) close();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            returnFocus.current?.focus();
            close();
          }
          if (event.key !== "Tab") return;
          const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>("button,a[href]")];
          const position = buttons.indexOf(document.activeElement as HTMLElement);
          const next = buttons[position + (event.shiftKey ? -1 : 1)];
          if (next) { event.preventDefault(); next.focus(); }
          else { returnFocus.current?.focus(); close(); }
        }}
        aria-label={label}
        data-expanded={expanded ? "true" : "false"}
        data-peek={target.kind === "scoped" ? target.style : target.kind}
        onEscapeKeyDown={close}
      >
        <div ref={content}>
          <InsidePeek.Provider value>
            <Suspense fallback={<div className="lens-peek-loading" aria-hidden="true" />}>
            <PeekCard
              target={target}
              actions={actions}
              expanded={expanded}
              onExpand={() => setExpanded(value => !value)}
            />
            </Suspense>
          </InsidePeek.Provider>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}
