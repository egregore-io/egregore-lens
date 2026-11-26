// A reference preview expands in place for this hover or focus visit.
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type SyntheticEvent,
} from "react";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/ui/design/primitives";
import type { DiscussionReference } from "./discussionReference";
import type { Reference, ReferenceScope, ScopedReferenceEntry } from "../references";

/** What a peek shows: its target, as the chip knows it. */
export type PeekTarget =
  | { kind: "discussion"; discussion: DiscussionReference }
  | { kind: "ticket"; alias: string }
  | { kind: "decision"; alias: string }
  | { kind: "file"; path: string; line?: number; projectId?: string | null }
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

export type PeekActionLabel = "Open" | "Open discussion" | "Go to board" | "Open chat" | "Open channel" | "Go to conversation";

export type PeekActions = {
  label?: PeekActionLabel;
  open?: () => void;
  conversation?: () => void;
};

/** A wheel can originate on a different row of the same scrolling pane. */
function wheelScroller(target: Element): Node {
  for (let node: Element | null = target; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(`${style.overflow} ${style.overflowY} ${style.overflowX}`)) return node;
  }
  return target.ownerDocument;
}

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
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const close = useCallback(() => {
    setExpanded(false);
    setOpen(false);
    setTrigger(null);
  }, []);

  // Listen only for the current hover/focus visit, including its open delay.
  useEffect(() => {
    const win = trigger?.ownerDocument.defaultView;
    if (!trigger || !win) return;
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target === win || (target instanceof Node && target.contains(trigger))) close();
    };
    const onWheel = (event: WheelEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) { onScroll(event); return; }
      if (!content.current?.parentElement?.contains(target) && wheelScroller(target).contains(trigger)) close();
    };
    const options = { capture: true, passive: true };
    win.addEventListener("scroll", onScroll, options);
    win.addEventListener("wheel", onWheel, options);
    return () => {
      win.removeEventListener("scroll", onScroll, true);
      win.removeEventListener("wheel", onWheel, true);
    };
  }, [close, trigger]);

  if (inside) return children;
  const child = Children.only(children);
  if (!isValidElement(child)) return children;
  const beginVisit = (event: SyntheticEvent<HTMLElement>) => setTrigger(event.currentTarget);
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

  const cardProps = { target, actions, expanded, onExpand: () => setExpanded(value => !value) };
  const frame = (body: ReactElement) => (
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
          {body}
        </InsidePeek.Provider>
      </div>
    </HoverCardContent>
  );

  return (
    <HoverCard
      open={open}
      onOpenChange={(next) => {
        if (next) setOpen(Boolean(trigger));
        else close();
      }}
      openDelay={PEEK_OPEN_DELAY_MS}
      closeDelay={PEEK_CLOSE_DELAY_MS}
    >
      <HoverCardTrigger
        asChild
        onPointerEnter={event => { if (event.pointerType !== "touch") beginVisit(event); }}
        onPointerLeave={() => { if (!open) setTrigger(null); }}
        onFocus={beginVisit}
        onBlur={event => {
          if (content.current?.contains(event.relatedTarget as Node | null)) event.preventDefault();
          else if (!open) setTrigger(null);
        }}
      >
        {anchor ? (
          <span className="lens-peek-anchor" data-anchor={anchor} onKeyDown={onKeyDown}>{child}</span>
        ) : cloneElement(child as ReactElement<{ onKeyDown?: unknown }>, { onKeyDown })}
      </HoverCardTrigger>
      {target.kind === "scoped" && target.style === "channel" ? (
        open && <Suspense fallback={null}><PeekCard {...cardProps} channelFrame={frame} /></Suspense>
      ) : frame(
        <Suspense fallback={<div className="lens-peek-loading" aria-hidden="true" />}>
          <PeekCard {...cardProps} />
        </Suspense>,
      )}
    </HoverCard>
  );
}
