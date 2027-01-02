// A reference preview expands in place for this hover or focus visit.
import type { CommitLinkTarget } from "@/ui/features/projects/commitUri";
import type { ProjectPageLinkTarget } from "@/ui/features/projects/projectPageUri";
import type { SymbolLinkTarget } from "@/ui/features/projects/symbolUri";
import { loadPeekCardsModule } from "./peekCardsLoader";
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
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { usePhonePreview } from "@/lib/phoneHistory";
import { lensRuntimeVisit } from "@/runtime";
import { isJustUncovered } from "@/stores/workbench/overlays/overlayStore";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/ui/design/primitives";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhoneLayout, usePhonePeekGesture } from "@/ui/design/utils/phonePeek";
import type { ShownDiscussion } from "./discussionReference";
import { PeekReplyProvider } from "./peekReplyDraft";
import {
  resolvePeekOwnerForReferenceKind,
  subscribePeekRegistry,
  type PeekProtocolTarget,
} from "../peekProtocol";
import {
  hasScopedChannelPeekSession,
  parseScopedReferenceKindOwner,
  scopedPeekKey,
  subscribeScopedReferences,
  type Reference,
  type ReferenceScope,
  type ScopedReferenceEntry,
} from "../references";

const NO_SUBSCRIPTION = () => () => {};

/** What a peek shows: its target, as the chip knows it. */
export type PeekTarget =
  | { kind: "discussion"; discussion: ShownDiscussion }
  | { kind: "question"; ownerKey: string; setId: string; questionId?: string }
  | { kind: "ticket"; alias: string }
  | { kind: "decision"; alias: string }
  | { kind: "file"; path: string; line?: number; projectId?: string | null; pending?: boolean; unavailable?: boolean }
  | {
      kind: "scoped";
      style: "agent" | "channel" | "link";
      reference: Reference;
      entry: ScopedReferenceEntry;
      scope: ReferenceScope | null;
      /** A rail row can supply its exact lane's live display state. */
      state?: string;
    }
  | { kind: "commit"; commit: CommitLinkTarget; projectId: string | null }
  | { kind: "symbol"; symbol: SymbolLinkTarget; projectId: string | null }
  | { kind: "project-page"; page: ProjectPageLinkTarget }
  /** A person or agent the app names without a Nexus identity here (an assignee): its name, and what it is to this place. */
  | { kind: "person"; name: string; role?: string; projectId?: string | null; scope?: ReferenceScope | null; state?: string }
  /** Shared peek protocol target: resolved via the registered plugin/built-in PeekProvider. */
  | { kind: "protocol"; target: PeekProtocolTarget; scope: ReferenceScope | null };

export const PEEK_OPEN_DELAY_MS = 350;
export const PEEK_CLOSE_DELAY_MS = 150;

// Only a chip's context menu can be reacquired. Peeks never enter history.
function phonePeekKey(target: PeekTarget): string | undefined {
  const key = (...parts: unknown[]) => JSON.stringify(["peek", lensRuntimeVisit(), target.kind, ...parts]);
  switch (target.kind) {
    case "scoped": {
      const owner = scopedPeekKey(target.reference.kind, target.entry);
      return owner ? key(owner, target.reference.value, target.scope?.gateway, target.scope?.projectId,
        target.scope?.agentLinks?.projectId) : undefined;
    }
    case "file": return key(target.projectId, target.path, target.line);
    case "decision":
    case "ticket": return key(target.alias);
    case "discussion": return key(target.discussion.projectId, target.discussion.ownerId, target.discussion.threadId);
    case "question": return key(target.ownerKey, target.setId, target.questionId);
    case "commit": return key(target.projectId, target.commit.repo, target.commit.sha);
    case "symbol": return key(target.projectId, target.symbol.repo, target.symbol.path, target.symbol.name);
    case "project-page": return key(target.page.projectId, target.page.kind, target.page.slug);
    case "person": return key(target.projectId, target.scope?.gateway, target.name);
    case "protocol": return key(target.target.plugin, target.target.kind, target.target.id, target.target.nodeId, target.scope?.gateway, target.scope?.projectId);
  }
}

const InsidePeek = createContext(false);
export const PhonePeekTrigger = createContext<((from: HTMLElement) => void) | null>(null);
export const PhonePeekIdentity = createContext<string | undefined>(undefined);
const PeekExpandTrigger = createContext<((triggerEl?: HTMLElement | null) => void) | null>(null);
const PeekPopoutContext = createContext<{
  open: boolean;
  toggle: (triggerEl?: HTMLElement | null) => void;
} | null>(null);
const peekDismissListeners = new Set<() => void>();

/** Dismiss all currently active ReferencePeek hover cards (and cancel pending hover visits). */
export function dismissAllReferencePeeks(): void {
  for (const dismiss of [...peekDismissListeners]) dismiss();
}

export function usePeekExpandTrigger() {
  return useContext(PeekExpandTrigger);
}

export function usePeekPopout() {
  return useContext(PeekPopoutContext);
}
const PeekDiscussion = createContext<{
  discussionOpen: boolean;
  setDiscussionOpen(open: boolean): void;
  discardReply: RefObject<(() => void) | null> | null;
}>({ discussionOpen: false, setDiscussionOpen: () => {}, discardReply: null });

const PeekKeepOpen = createContext<(keepOpen: boolean) => void>(() => {});
const PeekCancelAction = createContext<RefObject<(() => boolean) | null> | null>(null);
const PeekPinContext = createContext<{ pinned: boolean; togglePin: () => void } | null>(null);

export function usePeekKeepOpen() {
  return useContext(PeekKeepOpen);
}

/** explicit user pin toggle so an interactive peek can stay open until unpinned. */
export function usePeekPin() {
  return useContext(PeekPinContext);
}

/** The mounted inline action panel registers how outer Escape dismisses it before closing the peek. */
export function useCancelPeekAction(cancel: () => boolean) {
  const cancelAction = useContext(PeekCancelAction);
  useImperativeHandle(cancelAction, () => cancel, [cancel]);
}

export function usePeekDiscussion() {
  return useContext(PeekDiscussion);
}

/** The mounted discussion knows which draft the host's Escape would dismiss. */
export function useDiscardPeekReply(discard: () => void) {
  const { discardReply } = useContext(PeekDiscussion);
  useImperativeHandle(discardReply, () => discard, [discard]);
}

/** Local discussion host for an expanded subject row; Escape returns to Discuss. */
export function InlineDiscussionScope({ children }: { children: ReactNode }) {
  const [discussionOpen, setDiscussionOpen] = useState(false);
  const discardReply = useRef<(() => void) | null>(null);
  return <PeekDiscussion.Provider value={{ discussionOpen, setDiscussionOpen, discardReply }}>
    <div onKeyDown={event => {
      if (event.key !== "Escape" || !discussionOpen) return;
      event.preventDefault(); event.stopPropagation();
      discardReply.current?.();
      setDiscussionOpen(false);
      event.currentTarget.querySelector<HTMLButtonElement>("[data-peek-discuss]")?.focus();
    }}>{children}</div>
  </PeekDiscussion.Provider>;
}

const focusable = "button:not(:disabled),a[href],input:not(:disabled),textarea:not(:disabled),select:not(:disabled)";

/** True inside a peek: a chip there is drawn without a peek of its own. */
export function useInsidePeek(): boolean {
  return useContext(InsidePeek);
}

const textFields = 'textarea,input:not([type]),input[type="text"],input[type="search"]';

function hasDraft(card: HTMLElement | null) {
  return [...(card?.querySelectorAll<HTMLInputElement>(textFields) ?? [])]
    .some(field => !field.disabled && !field.closest("[hidden],[inert]") && field.value.trim() !== "");
}

// Begin loading code on touch, not sensitive data. If ready at release, render
// directly so React.lazy doesn't suspend an already-cached preview.
let warmCard: typeof import("./peekCards").default | undefined;
const loadPeekCards = async () => {
  const cards = await loadPeekCardsModule();
  warmCard = cards.default;
  return cards;
};
const LazyPeekCard = lazy(loadPeekCards);
function WarmPeekCard(props: ComponentProps<typeof LazyPeekCard>) {
  // Keep the component type for this visit. Switching from lazy to warm on
  // a focus render can replace the pressed button before its click arrives.
  const [Card] = useState(() => warmCard ?? LazyPeekCard);
  return <Card {...props} />;
}

function warmPeekCards() {
  if (!warmCard) void loadPeekCards().catch(() => { /* The actual visit retries via Suspense. */ });
}

function expandGrantKey(target: PeekTarget): string | null {
  if (target.kind === "file") {
    if (target.pending || target.unavailable) return null;
    return `file:${target.path}:${target.line ?? ""}:${target.projectId ?? ""}`;
  }
  // Said yes to one of them is not said yes to the next one the same card shows.
  if (target.kind === "symbol") {
    const { repo, path, name } = target.symbol;
    return JSON.stringify(["symbol", lensRuntimeVisit(), target.projectId, repo, path, name]);
  }
  if (target.kind === "commit") return JSON.stringify(["commit", lensRuntimeVisit(), target.projectId, target.commit.repo, target.commit.sha]);
  if (target.kind === "project-page") return JSON.stringify(["page", lensRuntimeVisit(), target.page.projectId, target.page.kind, target.page.slug]);
  return target.kind;
}

export type PeekActionLabel = "Open" | "Open discussion" | "Go to board" | "Go to Action Board" | "Open chat" | "Open channel" | "Go to conversation";

export type PeekActions = {
  label?: PeekActionLabel;
  open?: () => void;
  openMain?: () => void;
  openRail?: () => void;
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
  expandOnClick = false,
  popoutOnClick = false,
}: {
  target: PeekTarget;
  actions: PeekActions;
  children: ReactElement;
  /** The peek's accessible name ("T-42 preview"). */
  label: string;
  /**
   * The element is itself another popup's trigger (a menu or context-menu
   * button): the peek anchors on a wrapper around it, inline (a chip or
   * button) or as a full-width row, so both popups place correctly.
   */
  anchor?: "inline" | "row" | "text";
  /** Clicking the trigger opens this peek card already expanded. */
  expandOnClick?: boolean;
  /** Clicking the trigger toggles a pinned compact pop-out card (task chip). */
  popoutOnClick?: boolean;
}) {
  const inside = useContext(InsidePeek);
  const phone = usePhoneLayout();
  const [open, setOpen] = useState(false);
  const [popout, setPopout] = useState(false);
  const [expandedGrant, setExpandedGrant] = useState<string | null>(null);
  const currentGrant = expandGrantKey(target);
  const expanded = Boolean(currentGrant && expandedGrant === currentGrant);
  const setExpanded = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setExpandedGrant((prevGrant) => {
        const prevExpanded = Boolean(currentGrant && prevGrant === currentGrant);
        const resolved = typeof next === "function" ? next(prevExpanded) : next;
        return resolved ? currentGrant : null;
      });
    },
    [currentGrant],
  );
  useEffect(() => {
    if (expandedGrant !== null && expandedGrant !== currentGrant) {
      setExpandedGrant(null);
    }
  }, [expandedGrant, currentGrant]);
  const [focusInputRequest, setFocusInputRequest] = useState(0);
  const [discussionOpen, setDiscussionOpen] = useState(false);
  const [actionOpen, setActionOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const discardReply = useRef<(() => void) | null>(null);
  const cancelAction = useRef<(() => boolean) | null>(null);
  const isAgentPeek = target.kind === "scoped" && target.style === "agent";
  const isChannelTarget = target.kind === "scoped" && target.style === "channel";
  const subscribeChannelSession = isChannelTarget ? subscribeScopedReferences : NO_SUBSCRIPTION;
  const readChannelSession = useCallback(
    () => isChannelTarget && hasScopedChannelPeekSession(target.reference),
    [isChannelTarget, target],
  );
  const isChannelPeek = useSyncExternalStore(subscribeChannelSession, readChannelSession, readChannelSession);
  const opensFullOnHover = isAgentPeek || isChannelPeek;
  const isScopedProtocol = useSyncExternalStore(
    target.kind === "scoped" ? subscribePeekRegistry : NO_SUBSCRIPTION,
    useCallback(() => {
      if (target.kind !== "scoped") return false;
      const parsed = parseScopedReferenceKindOwner(target.reference.kind);
      return Boolean(parsed && resolvePeekOwnerForReferenceKind(parsed.pluginId, parsed.localKind));
    }, [target]),
    useCallback(() => {
      if (target.kind !== "scoped") return false;
      const parsed = parseScopedReferenceKindOwner(target.reference.kind);
      return Boolean(parsed && resolvePeekOwnerForReferenceKind(parsed.pluginId, parsed.localKind));
    }, [target]),
  );
  const isProtocolPeek = target.kind === "protocol" || isScopedProtocol;
  const interactive = target.kind === "ticket" || target.kind === "decision" || target.kind === "question" || isAgentPeek || isChannelPeek || isProtocolPeek;
  const [userPinned, setUserPinned] = useState(false);
  const pinned = phone || userPinned || (opensFullOnHover ? editing : interactive && (popout || discussionOpen || actionOpen || expanded || editing));
  const togglePin = useCallback(() => {
    setUserPinned((value) => !value);
  }, []);
  const peekPinValue = useMemo(
    () => (isAgentPeek || isProtocolPeek ? { pinned: userPinned, togglePin } : null),
    [isAgentPeek, isProtocolPeek, togglePin, userPinned],
  );
  const content = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const pendingPopoutFocus = useRef(false);
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const close = useCallback(() => {
    pendingPopoutFocus.current = false;
    setUserPinned(false);
    setPopout(false);
    setExpandedGrant(null);
    setDiscussionOpen(false);
    setActionOpen(false);
    setEditing(false);
    setOpen(false);
    setTrigger(null);
    returnFocus.current = null;
  }, []);
  const focusAnchor = useCallback(() => {
    const button = trigger?.matches(focusable) ? trigger : trigger?.querySelector<HTMLElement>(focusable);
    (returnFocus.current ?? button ?? trigger)?.focus({ preventScroll: true });
  }, [trigger]);
  const closeAndReturnFocus = useCallback(() => {
    focusAnchor();
    close();
  }, [close, focusAnchor]);
  const openExpanded = useCallback((triggerEl?: HTMLElement | null) => {
    if (triggerEl) {
      setTrigger(triggerEl);
      returnFocus.current = triggerEl;
    }
    setOpen(true);
    setExpanded(true);
    setFocusInputRequest((count) => count + 1);
  }, [setExpanded]);
  const togglePopout = useCallback((triggerEl?: HTMLElement | null) => {
    if (popout && open) {
      const targetEl = triggerEl ?? returnFocus.current ?? trigger;
      close();
      targetEl?.focus({ preventScroll: true });
      return;
    }
    if (triggerEl) {
      setTrigger(triggerEl);
      returnFocus.current = triggerEl;
    }
    pendingPopoutFocus.current = true;
    setOpen(true);
    setPopout(true);
    setExpanded(false);
    setFocusInputRequest((count) => count + 1);
  }, [close, open, popout, trigger]);

  // When a click pop-out opens, focus its primary action once it mounts
  // (including after a cold async lookup resolves), without stealing focus
  // if the user intentionally moved focus elsewhere in the meantime.
  useEffect(() => {
    if (!open || !popout || !pendingPopoutFocus.current) return;
    let observer: MutationObserver | null = null;
    const userMovedAway = () => {
      const active = document.activeElement;
      if (!active || active === document.body || active === document.documentElement) return false;
      if (trigger?.contains(active)) return false;
      if (content.current?.contains(active)) return false;
      return true;
    };
    const tryFocusInitial = () => {
      if (!pendingPopoutFocus.current) {
        observer?.disconnect();
        return;
      }
      if (userMovedAway()) {
        pendingPopoutFocus.current = false;
        observer?.disconnect();
        return;
      }
      const initial = content.current?.querySelector<HTMLElement>(
        "[data-peek-initial]:not(:disabled), .lens-peek-foot button:not(:disabled)",
      );
      if (initial) {
        pendingPopoutFocus.current = false;
        observer?.disconnect();
        if (!content.current?.contains(document.activeElement)) {
          initial.focus({ preventScroll: true });
        }
      }
    };
    const attachObserver = () => {
      if (!pendingPopoutFocus.current || observer) return;
      if (content.current) {
        observer = new MutationObserver(tryFocusInitial);
        observer.observe(content.current, { childList: true, subtree: true });
      }
    };
    const onFocusIn = () => {
      if (userMovedAway()) {
        pendingPopoutFocus.current = false;
        observer?.disconnect();
      }
    };
    document.addEventListener("focusin", onFocusIn, true);
    tryFocusInitial();
    attachObserver();
    const frame = requestAnimationFrame(() => {
      attachObserver();
      tryFocusInitial();
    });
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("focusin", onFocusIn, true);
      observer?.disconnect();
    };
  }, [open, popout, focusInputRequest, trigger]);

  // Listen only for the current hover/focus visit, including its open delay.
  useEffect(() => {
    const win = trigger?.ownerDocument.defaultView;
    if (!trigger || !win || pinned) return;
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
  }, [close, trigger, pinned]);

  useEffect(() => {
    if (!open && !trigger) return;
    peekDismissListeners.add(close);
    return () => {
      peekDismissListeners.delete(close);
    };
  }, [close, open, trigger]);

  const showPhonePeek = (from: HTMLElement) => {
    dismissAllReferencePeeks();
    setTrigger(from);
    setExpanded(opensFullOnHover);
    setOpen(true);
  };
  const peekId = phone && !inside ? phonePeekKey(target) : undefined;
  usePhonePreview(phone && !inside && open, close);
  const { gesture, sheetGesture } = usePhonePeekGesture({
    enabled: !inside, wrapTrigger: true, peek: showPhonePeek, open, dismiss: close,
    direct: target.kind === "file",
    warm: warmPeekCards,
  });
  if (inside) return children;
  const child = Children.only(children);
  if (!isValidElement(child)) return children;
  const anchorRect = !phone && interactive && trigger ? trigger.getBoundingClientRect() : null;
  const roomBelow = trigger && anchorRect ? (trigger.ownerDocument.defaultView?.innerHeight ?? 0) - anchorRect.bottom : 0;
  const side = interactive && (!anchorRect || roomBelow >= anchorRect.top) ? "bottom" : "top";
  const anotherPinned = (node: HTMLElement) => {
    const card = node.ownerDocument.querySelector('.lens-peek[data-pinned="true"]');
    return card !== null && !card.contains(content.current);
  };
  const beginVisit = (event: SyntheticEvent<HTMLElement>) => {
    // The ticket that was opened here has just closed: its preview would only stand in the way, and hold everything up.
    if (isJustUncovered()) return event.preventDefault();
    warmPeekCards();
    if (!anotherPinned(event.currentTarget)) setTrigger(event.currentTarget);
  };
  const escape = (event: { preventDefault(): void; stopPropagation(): void }) => {
    event.preventDefault();
    event.stopPropagation();
    if (actionOpen) {
      const cancelled = cancelAction.current?.() ?? true;
      if (cancelled) {
        setActionOpen(false);
        setEditing(false);
      }
      return;
    }
    if (opensFullOnHover) {
      focusAnchor();
      close();
      return;
    }
    if (popout && !discussionOpen) {
      focusAnchor();
      close();
      return;
    }
    if (pinned) {
      if (discussionOpen) discardReply.current?.();
      setDiscussionOpen(false);
      setExpanded(false);
      const toggle = content.current?.querySelector<HTMLElement>(
        discussionOpen ? "[data-peek-discuss]" : '.lens-peek-foot [aria-expanded="true"]',
      );
      if (toggle) toggle.focus({ preventScroll: true });
      else focusAnchor();
      setEditing(false);
    } else {
      focusAnchor();
      close();
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const own = anchor ? undefined : (child.props as { onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void }).onKeyDown;
    own?.(event);
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && open) {
      escape(event);
      return;
    }
    if (open && (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey))) {
      const first = content.current?.querySelector<HTMLElement>("[data-peek-initial]:not(:disabled),.lens-peek-foot button:not(:disabled)")
        ?? content.current?.querySelector<HTMLElement>(focusable);
      if (first) {
        event.preventDefault();
        returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        first.focus();
      }
    }
  };

  const cardProps = {
    target,
    actions: phone ? { ...actions, openRail: undefined } : actions,
    expanded,
    popout,
    onClose: popout ? closeAndReturnFocus : close,
    focusInputRequest,
    onExpand: () => setExpanded((value) => {
      const next = !value;
      if (next) setFocusInputRequest((count) => count + 1);
      return next;
    }),
  };
  const frameContent = (body: ReactElement) => (
    <div ref={content}>
      <InsidePeek.Provider value>
        <PeekKeepOpen.Provider value={setActionOpen}>
          <PeekPinContext.Provider value={peekPinValue}>
            <PeekCancelAction.Provider value={cancelAction}>
              <PeekDiscussion.Provider value={{ discussionOpen, setDiscussionOpen, discardReply }}>
                {body}
              </PeekDiscussion.Provider>
            </PeekCancelAction.Provider>
          </PeekPinContext.Provider>
        </PeekKeepOpen.Provider>
      </InsidePeek.Provider>
    </div>
  );
  const frame = (body: ReactElement) => phone ? (
    <PhoneSheet label={label} onClose={close} sheetGesture={sheetGesture}>
      <div className="lens-hovercard-content lens-peek" data-pinned="true" data-expanded={expanded}
        data-peek={target.kind === "scoped" ? target.style : target.kind}>
        {frameContent(body)}
      </div>
    </PhoneSheet>
  ) : (
      <HoverCardContent
        className="lens-peek"
        side={side}
        align="start"
        sideOffset={6}
        collisionPadding={8}
        role={interactive ? "dialog" : "tooltip"}
        data-pinned={pinned}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
        onFocusCapture={event => {
          if (interactive && (event.target as Element).matches(textFields)) setEditing(true);
        }}
        onInput={event => {
          if (interactive) {
            if (opensFullOnHover) setEditing((event.target as Element).matches(textFields));
            else setEditing(hasDraft(content.current) || (event.target as Element).matches(textFields));
          }
        }}
        onBlur={event => {
          const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
          const insideCard = event.currentTarget.contains(next);
          if (opensFullOnHover) {
            const keepEditing = insideCard && !!next?.matches(textFields);
            setEditing(keepEditing);
            if (!insideCard && !trigger?.contains(next)) close();
            return;
          }
          const keepDraft = interactive && (hasDraft(content.current) || (insideCard && !!next?.matches(textFields)));
          setEditing(keepDraft);
          if (!insideCard && !(interactive && (discussionOpen || actionOpen || expanded || keepDraft))) close();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            escape(event);
            return;
          }
          if (event.key !== "Tab") return;
          const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>(focusable)]
            .filter(el => !el.closest("[hidden],[inert]"));
          const position = buttons.indexOf(document.activeElement as HTMLElement);
          const next = buttons[position + (event.shiftKey ? -1 : 1)];
          if (next) { event.preventDefault(); next.focus(); }
          else {
            const editingDraft = !opensFullOnHover && hasDraft(content.current);
            focusAnchor();
            if (!editingDraft) close();
          }
        }}
        aria-label={label}
        data-expanded={expanded ? "true" : "false"}
        data-popout={popout ? "true" : undefined}
        data-peek={target.kind === "scoped" ? target.style : target.kind}
        onEscapeKeyDown={escape}
        onPointerDownOutside={event => {
          if ((expandOnClick || popoutOnClick) && trigger && event.target instanceof Node && trigger.contains(event.target)) {
            event.preventDefault();
            return;
          }
          if (userPinned) {
            event.preventDefault();
            return;
          }
          if (isAgentPeek || isChannelPeek) {
            close();
            return;
          }
          // Clicking elsewhere may dismiss an expanded card unless a reply is in progress.
          if (pinned && hasDraft(content.current)) event.preventDefault();
          else close();
        }}
      >
        {frameContent(body)}
      </HoverCardContent>
  );
  const PeekCard = WarmPeekCard;
  const preview = open ? (
    target.kind === "scoped" && target.style === "channel" ? (
      <Suspense fallback={phone ? frame(<div className="lens-peek-loading" aria-hidden="true" />) : null}>
        <PeekCard {...cardProps} channelFrame={frame} />
      </Suspense>
    ) : frame(
      <Suspense fallback={<div className="lens-peek-loading" aria-hidden="true" />}>
        <PeekCard {...cardProps} />
      </Suspense>,
    )
  ) : null;
  // A reference can point outside the project that rendered the trigger.
  const mounted = preview && <ThemeScope value={null}>{preview}</ThemeScope>;
  const card = phone ? (
    <>
      <span className="lens-peek-anchor" data-anchor={anchor ?? "text"} data-phone-gesture=""
        data-state={open ? "open" : "closed"} {...gesture}>
        <PhonePeekIdentity.Provider value={peekId}>
          <PhonePeekTrigger.Provider value={showPhonePeek}>{child}</PhonePeekTrigger.Provider>
        </PhonePeekIdentity.Provider>
      </span>
      {mounted}
    </>
  ) : (
    <HoverCard
      open={open}
      onOpenChange={(next) => {
        if (next) {
          const allow = Boolean(trigger && !anotherPinned(trigger));
          setOpen(allow);
          if (allow && opensFullOnHover) setExpanded(true);
        } else if (!pinned && !content.current?.contains(document.activeElement)) close();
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
      {mounted}
    </HoverCard>
  );
  const wrapped = target.kind === "ticket" || target.kind === "decision" ? <PeekReplyProvider>{card}</PeekReplyProvider> : card;
  return (
    <PeekExpandTrigger.Provider value={expandOnClick ? openExpanded : null}>
      <PeekPopoutContext.Provider value={popoutOnClick ? { open: popout && open, toggle: togglePopout } : null}>
        {wrapped}
      </PeekPopoutContext.Provider>
    </PeekExpandTrigger.Provider>
  );
}
