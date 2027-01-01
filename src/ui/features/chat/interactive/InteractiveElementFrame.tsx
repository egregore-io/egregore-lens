// The interactive element frame (C44): one host for every atomic interactive
// element in a chat, whatever its type. Inline it sits in the transcript row
// the element came from; pinned, its live copy sits in the dock above the
// composer (the inline row keeps a one-line stub), so there is never a second
// interactive copy. The frame owns the title row, pin/unpin, collapse,
// mode, "Jump to message", dismiss, the dock pager, the polite arrival
// announcement and the focus rules. It knows nothing about any element type.
//
// Focus: the frame never moves focus on its own. It moves focus only after
// the user's own action inside it removed the focused control (Escape
// collapse, or a body that closed after a send), and then only to its own
// title button.
import "./interactive-elements.css";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { ChevronDown, CornerDownRight, LocateFixed, Pin, X } from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import {
  AuxActionCardFrame,
  AuxActionCardPager,
} from "@/ui/features/chat/composer/AuxActionCardFrame";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import { ChatRowRevealContext, createChatRowReveal, useChatRowReveal } from "@/ui/features/chat/lens-copilot/revealChatRow";
import {
  useInteractiveElementType,
  type InteractiveElementDescription,
  type InteractiveElementInstance,
  type InteractiveElementPlacement,
  type InteractiveElementType,
} from "./interactiveElementRegistry";
import {
  interactiveElementKey,
  setInteractiveElementPinned,
  useInteractiveElementPinned,
} from "./interactiveElementPins";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { OwnWordsProvider } from "./ownWords";
import { useInteractiveSender } from "./useInteractiveSender";
import { interactiveElementPreferences, updateInteractiveElementPreferences } from "./interactiveElementPreferences";
import { useBoundedLocalRecord } from "./boundedLocalRecords";

/** Transcript rows carry this metadata key to name their element. */
export const INTERACTIVE_ELEMENT_ID_KEY = "interactiveElementId";

/** Exact gesture & render identity for an interactive element instance. */
function interactiveElementIdentity(
  instance: Pick<InteractiveElementInstance, "ownerKey" | "id" | "type">,
): string {
  return `${interactiveElementKey(instance.ownerKey, instance.id)}\u0000${instance.type}`;
}

type HeldPressSource = "pointer" | "keyboard";

type HeldActionPress = {
  owner: string;
  action: string;
  source: HeldPressSource;
  released: boolean;
};

type ActionPressGuard = {
  beginPress(
    owner: string,
    action: string,
    source: HeldPressSource,
    target?: EventTarget | null,
  ): void;
  consumeClick(owner: string, action: string): boolean;
};

function isActivationKey(key: string): boolean {
  return key === " " || key === "Spacebar" || key === "Enter";
}

function useHeldActionPressGuard(enabled = true): ActionPressGuard {
  const heldRef = useRef<HeldActionPress | null>(null);
  const clearTimerRef = useRef<number | null>(null);
  const detachTargetRef = useRef<(() => void) | null>(null);

  const clearTimer = useCallback(() => {
    if (clearTimerRef.current !== null) {
      window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
  }, []);

  const detachTarget = useCallback(() => {
    if (detachTargetRef.current) {
      detachTargetRef.current();
      detachTargetRef.current = null;
    }
  }, []);

  const resetHeld = useCallback(() => {
    clearTimer();
    detachTarget();
    heldRef.current = null;
  }, [clearTimer, detachTarget]);

  const scheduleRelease = useCallback(
    (source?: HeldPressSource) => {
      const held = heldRef.current;
      if (!held) return;
      if (source && held.source !== source) return;
      held.released = true;
      clearTimer();
      clearTimerRef.current = window.setTimeout(() => {
        clearTimerRef.current = null;
        if (heldRef.current?.released) {
          detachTarget();
          heldRef.current = null;
        }
      }, 0);
    },
    [clearTimer, detachTarget],
  );

  useEffect(() => {
    if (!enabled) {
      resetHeld();
      return;
    }
    const onPointerRelease = () => scheduleRelease("pointer");
    const onKeyUp = (event: KeyboardEvent) => {
      if (isActivationKey(event.key)) {
        scheduleRelease("keyboard");
      }
    };
    const onWindowBlur = () => scheduleRelease();
    window.addEventListener("pointerup", onPointerRelease, true);
    window.addEventListener("pointercancel", onPointerRelease, true);
    window.addEventListener("mouseup", onPointerRelease, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("pointerup", onPointerRelease, true);
      window.removeEventListener("pointercancel", onPointerRelease, true);
      window.removeEventListener("mouseup", onPointerRelease, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onWindowBlur);
      resetHeld();
    };
  }, [enabled, resetHeld, scheduleRelease]);

  return useMemo<ActionPressGuard>(
    () => ({
      beginPress(owner, action, source, target) {
        clearTimer();
        detachTarget();
        heldRef.current = { owner, action, source, released: false };
        if (target instanceof HTMLElement) {
          const onDetachedPointerRelease = () => {
            if (!target.isConnected) scheduleRelease("pointer");
          };
          const onDetachedKeyUp = (event: KeyboardEvent) => {
            if (!target.isConnected && isActivationKey(event.key)) {
              scheduleRelease("keyboard");
            }
          };
          const onDetachedClick = () => {
            if (!target.isConnected) resetHeld();
          };
          target.addEventListener("pointerup", onDetachedPointerRelease);
          target.addEventListener("pointercancel", onDetachedPointerRelease);
          target.addEventListener("mouseup", onDetachedPointerRelease);
          target.addEventListener("keyup", onDetachedKeyUp);
          target.addEventListener("click", onDetachedClick);
          detachTargetRef.current = () => {
            target.removeEventListener("pointerup", onDetachedPointerRelease);
            target.removeEventListener("pointercancel", onDetachedPointerRelease);
            target.removeEventListener("mouseup", onDetachedPointerRelease);
            target.removeEventListener("keyup", onDetachedKeyUp);
            target.removeEventListener("click", onDetachedClick);
          };
        }
      },
      consumeClick(owner, action) {
        const held = heldRef.current;
        if (held !== null && (held.owner !== owner || held.action !== action)) {
          resetHeld();
          return false;
        }
        resetHeld();
        return true;
      },
    }),
    [clearTimer, detachTarget, resetHeld, scheduleRelease],
  );
}

type DockClaimant = {
  id: string;
  priority: "embedded" | "standalone";
};

function resolveDockOwner(claimants: readonly DockClaimant[]): string | null {
  const embedded = claimants.find((entry) => entry.priority === "embedded");
  return (embedded ?? claimants[0])?.id ?? null;
}

type InteractiveElementsContextValue = {
  ownerKey: string;
  elements: readonly InteractiveElementInstance[];
  byId: ReadonlyMap<string, InteractiveElementInstance>;
  borrowed: { id: string; visit: symbol } | null;
  borrow(id: string, visit: symbol): () => void;
  dockCurrentId: string | null;
  showInDock(id: string): void;
  dockOwnerId: string | null;
  claimDock(id: string, priority: "embedded" | "standalone"): () => void;
  pressGuard: ActionPressGuard;
};

const InteractiveElementsContext = createContext<InteractiveElementsContextValue | null>(null);

/** One chat's interactive elements, for its transcript rows and its dock. */
export function InteractiveElementsProvider({
  ownerKey,
  elements,
  children,
}: {
  ownerKey: string;
  elements: readonly InteractiveElementInstance[];
  children: ReactNode;
}) {
  const [dockCurrentId, setDockCurrentId] = useState<string | null>(null);
  const [borrowed, setBorrowed] = useState<InteractiveElementsContextValue["borrowed"]>(null);
  const dockClaimantsRef = useRef<DockClaimant[]>([]);
  const [dockOwnerId, setDockOwnerId] = useState<string | null>(null);
  const pressGuard = useHeldActionPressGuard(true);
  const claimDock = useCallback(
    (id: string, priority: "embedded" | "standalone") => {
      const existing = dockClaimantsRef.current.filter((entry) => entry.id !== id);
      dockClaimantsRef.current = [...existing, { id, priority }];
      const nextOwner = resolveDockOwner(dockClaimantsRef.current);
      setDockOwnerId((current) => (current === nextOwner ? current : nextOwner));
      return () => {
        dockClaimantsRef.current = dockClaimantsRef.current.filter((entry) => entry.id !== id);
        const fallbackOwner = resolveDockOwner(dockClaimantsRef.current);
        setDockOwnerId((current) => (current === fallbackOwner ? current : fallbackOwner));
      };
    },
    [],
  );
  const borrow = useCallback((id: string, visit: symbol) => {
    setBorrowed({ id, visit });
    return () => setBorrowed(current => current?.visit === visit ? null : current);
  }, []);
  const [rowReveal] = useState(createChatRowReveal);
  const owned = useMemo(() => elements.filter((element) => element.ownerKey === ownerKey), [elements, ownerKey]);
  const value = useMemo<InteractiveElementsContextValue>(
    () => ({
      ownerKey,
      elements: owned,
      byId: new Map(owned.map((element) => [element.id, element])),
      borrowed, borrow, dockCurrentId,
      showInDock: setDockCurrentId,
      dockOwnerId,
      claimDock,
      pressGuard,
    }),
    [borrowed, borrow, claimDock, dockCurrentId, dockOwnerId, owned, ownerKey, pressGuard],
  );
  return (
    <ChatRowRevealContext.Provider value={rowReveal}>
      <InteractiveElementsContext.Provider value={value}><OwnWordsProvider>{children}</OwnWordsProvider></InteractiveElementsContext.Provider>
    </ChatRowRevealContext.Provider>
  );
}

export function useInteractiveElements(): InteractiveElementsContextValue | null {
  return useContext(InteractiveElementsContext);
}

function TypedElementBody({
  instance,
  type,
  mode,
  sender,
  borrowed,
  placement,
}: {
  instance: InteractiveElementInstance;
  type: InteractiveElementType;
  mode: "interactive" | "sterile";
  sender: InteractiveElementInstance["host"]["sendPrompt"];
  borrowed: boolean;
  placement: InteractiveElementPlacement;
}) {
  const sendPrompt = useInteractiveSender(borrowed ? undefined : sender);
  return (
    <type.Render
      instance={{
        ...instance,
        mode,
        host: { ownerLabel: instance.host.ownerLabel, ...(sender && { sendPrompt }) },
      }}
      placement={placement}
    />
  );
}

function FrameView({
  instance,
  type,
  description,
  placement,
  pinned,
  pager,
  onShowInDock,
}: {
  instance: InteractiveElementInstance;
  type: InteractiveElementType;
  description: InteractiveElementDescription;
  placement: InteractiveElementPlacement;
  pinned: boolean;
  pager?: ReactNode;
  onShowInDock?: () => void;
}) {
  const { reveal } = useChatRowReveal();
  const context = useInteractiveElements();
  const localPressGuard = useHeldActionPressGuard(!context);
  const pressGuard = context?.pressGuard ?? localPressGuard;
  const key = interactiveElementKey(instance.ownerKey, instance.id);
  const elementIdentity = interactiveElementIdentity(instance);
  const preferences = useBoundedLocalRecord(interactiveElementPreferences, key);
  const expansionKey = description.active ? "expanded" : "expandedAfterCompletion";
  const expanded = preferences?.[expansionKey] ?? description.active;
  const setExpanded = (next: boolean) => updateInteractiveElementPreferences(key, { [expansionKey]: next });
  const borrowed = context?.borrowed?.id === instance.id;
  const canSend = Boolean(description.active && description.canSend && instance.host.sendPrompt);
  const mode = canSend ? (preferences?.mode ?? instance.mode ?? "interactive") : "sterile";
  const sender = mode === "interactive" ? instance.host.sendPrompt : undefined;
  const titleId = useId();
  const bodyId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const stub = placement === "inline" && pinned;
  const showBody = expanded && !stub;

  const dismiss = description.dismiss ?? {
    label: `Dismiss ${description.title}`,
    run: () => updateInteractiveElementPreferences(key, { dismissed: true }),
  };

  const guardedActionProps = (action: string, onConfirmed: () => void) => ({
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.currentTarget.disabled) return;
      pressGuard.beginPress(elementIdentity, action, "pointer", event.currentTarget);
    },
    onMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (event.currentTarget.disabled) return;
      pressGuard.beginPress(elementIdentity, action, "pointer", event.currentTarget);
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (event.currentTarget.disabled) return;
      if (isActivationKey(event.key) && !event.repeat) {
        pressGuard.beginPress(elementIdentity, action, "keyboard", event.currentTarget);
      }
    },
    onClick: () => {
      if (!pressGuard.consumeClick(elementIdentity, action)) return;
      onConfirmed();
    },
  });

  return (
    <AuxActionCardFrame
      role="group"
      aria-labelledby={titleId}
      className="lens-interactive-frame"
      headerClassName="lens-interactive-head"
      trailingClassName="lens-interactive-actions"
      bodyClassName="lens-interactive-body"
      bodyId={bodyId}
      bodyInert={borrowed}
      bodyDataAttributes={{ "data-placement": placement }}
      data-placement={placement}
      data-pinned={pinned ? "true" : "false"}
      data-active={description.active ? "true" : "false"}
      data-mode={mode}
      data-testid="interactive-element-frame"
      data-element-id={instance.id}
      titleToggleRef={toggleRef}
      expanded={showBody}
      restoreFocusOnBodyClose
      onEscapeCollapse={showBody ? () => setExpanded(false) : undefined}
      leading={
        <>
          <IconButton
            key={`${elementIdentity}:pin`}
            variant="ghost"
            size="icon-xs"
            aria-label={`Pin ${description.title}`}
            aria-pressed={pinned}
            title={pinned ? "Unpin" : "Pin above the composer"}
            data-testid="interactive-element-pin"
            {...guardedActionProps("pin", () =>
              setInteractiveElementPinned(instance.ownerKey, instance.id, !pinned, description.active),
            )}
          >
            <Pin aria-hidden="true" className="lens-interactive-icon" fill={pinned ? "currentColor" : "none"} />
          </IconButton>
          <span className="lens-interactive-glyph" aria-hidden="true">
            {description.glyph}
          </span>
        </>
      }
      title={
        <button
          key={`${elementIdentity}:title`}
          ref={toggleRef}
          type="button"
          id={titleId}
          className="lens-interactive-title"
          aria-expanded={stub ? undefined : showBody}
          aria-controls={stub ? undefined : bodyId}
          {...guardedActionProps("title", () => {
            if (stub) onShowInDock?.();
            else setExpanded(!showBody);
          })}
        >
          {description.title}
        </button>
      }
      meta={
        description.summary ? (
          <span className="lens-interactive-summary">{description.summary}</span>
        ) : null
      }
      pager={pager}
      actions={
        !stub ? (
          <>
            <Button
              key={`${elementIdentity}:mode`}
              type="button"
              size="xs"
              variant="ghost"
              disabled={!canSend}
              aria-pressed={mode === "interactive"}
              title={mode === "interactive" ? "Interactive · allow posting to the agent" : "Sterile · display only"}
              {...guardedActionProps("mode", () =>
                updateInteractiveElementPreferences(key, {
                  mode: mode === "interactive" ? "sterile" : "interactive",
                }),
              )}
            >
              {mode === "interactive" ? "Interactive" : "Sterile"}
            </Button>
            <IconButton
              key={`${elementIdentity}:jump`}
              variant="ghost"
              size="icon-xs"
              aria-label="Jump to message"
              title="Jump to message"
              {...guardedActionProps("jump", () => reveal(instance.rowId))}
            >
              <LocateFixed aria-hidden="true" className="lens-interactive-icon" />
            </IconButton>
            <IconButton
              key={`${elementIdentity}:collapse`}
              variant="ghost"
              size="icon-xs"
              aria-label={showBody ? `Collapse ${description.title}` : `Expand ${description.title}`}
              aria-expanded={showBody}
              aria-controls={bodyId}
              title={showBody ? "Collapse (Esc)" : "Expand"}
              {...guardedActionProps("collapse", () => setExpanded(!showBody))}
            >
              <ChevronDown
                aria-hidden="true"
                className="lens-interactive-icon lens-interactive-caret"
                data-open={showBody ? "true" : "false"}
              />
            </IconButton>
            <IconButton
              key={`${elementIdentity}:dismiss`}
              variant="ghost"
              size="icon-xs"
              aria-label={dismiss.label}
              title={dismiss.label}
              {...guardedActionProps("dismiss", dismiss.run)}
            >
              <X aria-hidden="true" className="lens-interactive-icon" />
            </IconButton>
          </>
        ) : null
      }
    >
      <TypedElementBody
        key={elementIdentity}
        instance={instance}
        type={type}
        mode={mode}
        sender={sender}
        borrowed={borrowed}
        placement={placement}
      />
    </AuxActionCardFrame>
  );
}

function useFrameDescription(instance: InteractiveElementInstance, type: InteractiveElementType) {
  // Description hooks can describe a local dismiss action. Only the live
  // body ever receives a transport capability, after applying the user mode.
  const description = type.useDescription({ ...instance, host: { ownerLabel: instance.host.ownerLabel } });
  const preferences = useBoundedLocalRecord(interactiveElementPreferences, interactiveElementKey(instance.ownerKey, instance.id));
  const dismissed = preferences?.dismissed;
  const pinned = useInteractiveElementPinned(instance.ownerKey, instance.id, description.defaultPinned, description.active);
  // On the phone it stands in the text, where it was asked. There is no second place above the message box.
  const phone = usePhoneLayout();
  return { description, dismissed, pinned: !phone && !dismissed && pinned };
}

function TypedInlineFrame({ instance, type }: { instance: InteractiveElementInstance; type: InteractiveElementType }) {
  const { description, dismissed, pinned } = useFrameDescription(instance, type);
  const context = useInteractiveElements();
  if (dismissed) {
    return <p className="lens-interactive-fallback">{description.title} · Dismissed</p>;
  }
  return (
    <FrameView
      instance={instance}
      type={type}
      description={description}
      placement="inline"
      pinned={pinned}
      onShowInDock={() => context?.showInDock(instance.id)}
    />
  );
}

/** The element in its transcript row. */
export function InteractiveElementFrame({ instance }: { instance: InteractiveElementInstance }) {
  const type = useInteractiveElementType(instance.type);
  if (!type) return null;
  return <TypedInlineFrame key={interactiveElementIdentity(instance)} instance={instance} type={type} />;
}

function TypedStandaloneFrame({ instance, type }: { instance: InteractiveElementInstance; type: InteractiveElementType }) {
  const { description, dismissed, pinned } = useFrameDescription(instance, type);
  if (dismissed) {
    return <p className="lens-interactive-fallback">{description.title} · Dismissed</p>;
  }
  return <FrameView instance={instance} type={type} description={description} placement="dock" pinned={pinned} />;
}

/**
 * One element shown on its own, outside its chat (the Needs you badge): the
 * docked frame, whatever its pin state. Its "Jump to message" goes through
 * the nearest `ChatRowRevealContext`.
 */
export function InteractiveElementCard<Payload>({
  instance,
  type,
}: {
  instance: InteractiveElementInstance<Payload>;
  type: InteractiveElementType<Payload>;
}) {
  return (
    <TypedStandaloneFrame
      key={interactiveElementIdentity(instance)}
      instance={instance as InteractiveElementInstance}
      type={type as InteractiveElementType}
    />
  );
}

/** The chat row renderer: a row whose metadata names an element of this chat. */
export function InteractiveElementTurn({ content, metadata }: SpecialChatRowRendererProps) {
  const context = useInteractiveElements();
  const id = typeof metadata?.[INTERACTIVE_ELEMENT_ID_KEY] === "string" ? (metadata[INTERACTIVE_ELEMENT_ID_KEY] as string) : null;
  const instance = id ? context?.byId.get(id) : undefined;
  const type = useInteractiveElementType(instance?.type ?? "");
  if (!instance || !type) {
    // Never swallow the row: without its element it reads as plain text.
    return <p className="lens-interactive-fallback">{content}</p>;
  }
  return <TypedInlineFrame key={interactiveElementIdentity(instance)} instance={instance} type={type} />;
}

/** Transcript rows that belong to an element (e.g. the answers it sent)
 * carry this short label and render as a one-line pointer to it, so their
 * text is not shown twice. */
export const INTERACTIVE_REFERENCE_LABEL_KEY = "interactiveReferenceLabel";

/** The chat row renderer for such a pointer. */
export function InteractiveElementReferenceTurn({ content, metadata }: SpecialChatRowRendererProps) {
  const { reveal } = useChatRowReveal();
  const context = useInteractiveElements();
  const id = typeof metadata?.[INTERACTIVE_ELEMENT_ID_KEY] === "string" ? (metadata[INTERACTIVE_ELEMENT_ID_KEY] as string) : null;
  const label = typeof metadata?.[INTERACTIVE_REFERENCE_LABEL_KEY] === "string" ? (metadata[INTERACTIVE_REFERENCE_LABEL_KEY] as string) : null;
  const instance = id ? context?.byId.get(id) : undefined;
  if (!instance || !label) return <p className="lens-interactive-fallback">{content}</p>;
  return (
    <div className="lens-interactive-reference" data-testid="interactive-element-reference">
      <CornerDownRight aria-hidden="true" className="lens-interactive-icon" />
      <span className="lens-interactive-reference-label">{label}</span>
      <button
        type="button"
        className="lens-interactive-reference-link"
        onClick={() => {
          context?.showInDock(instance.id);
          reveal(instance.rowId);
        }}
      >
        Show
      </button>
    </div>
  );
}

function TypedDockProbe({
  instance,
  type,
  report,
}: {
  instance: InteractiveElementInstance;
  type: InteractiveElementType;
  report(id: string, pinned: boolean): void;
}) {
  const { pinned } = useFrameDescription(instance, type);
  useLayoutEffect(() => {
    report(instance.id, pinned);
  }, [instance.id, pinned, report]);
  useLayoutEffect(() => () => report(instance.id, false), [instance.id, report]);
  return null;
}

function DockProbe({
  instance,
  report,
}: {
  instance: InteractiveElementInstance;
  report(id: string, pinned: boolean): void;
}) {
  const type = useInteractiveElementType(instance.type);
  if (!type) return null;
  return <TypedDockProbe key={instance.type} instance={instance} type={type} report={report} />;
}

function TypedActiveDockedSlot({
  instance,
  type,
  pager,
}: {
  instance: InteractiveElementInstance;
  type: InteractiveElementType;
  pager: ReactNode;
}) {
  const { description, pinned } = useFrameDescription(instance, type);
  if (!pinned) return null;
  return (
    <FrameView
      instance={instance}
      type={type}
      description={description}
      placement="dock"
      pinned
      pager={pager}
    />
  );
}

function ActiveDockedSlot({
  instance,
  pager,
}: {
  instance: InteractiveElementInstance;
  pager: ReactNode;
}) {
  const type = useInteractiveElementType(instance.type);
  if (!type) return null;
  return <TypedActiveDockedSlot key={instance.type} instance={instance} type={type} pager={pager} />;
}

/** Announces elements that appear after mount (never the ones already there). */
function ArrivalAnnouncer({ elements }: { elements: readonly InteractiveElementInstance[] }) {
  const known = useRef<Set<string> | null>(null);
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (known.current === null) {
      known.current = new Set(elements.map((element) => element.id));
      return;
    }
    const arrived = elements.filter((element) => !known.current!.has(element.id));
    for (const element of arrived) known.current.add(element.id);
    const text = arrived.map((element) => element.announcement).filter(Boolean).join(". ");
    if (text) setMessage(text);
  }, [elements]);
  return (
    <div className="lens-interactive-sr-only" role="status" aria-live="polite" aria-atomic="true">
      {message}
    </div>
  );
}

/**
 * The dock above the composer: the chat's pinned elements, one shown at a
 * time (oldest first) with a pager. Inside the chat's bottom chrome (and
 * embedded inside AuxiliaryChatBar when hosted by Composer) it is measured
 * with the composer, so the transcript reserves its height and it never covers
 * the message being read; the composer stays usable.
 */
export function InteractiveElementDock({ embedded = false }: { embedded?: boolean } = {}) {
  const context = useInteractiveElements();
  const claimantId = useId();
  const claimDock = context?.claimDock;
  const priority = embedded ? "embedded" : "standalone";
  useLayoutEffect(() => {
    if (!claimDock) return;
    return claimDock(claimantId, priority);
  }, [claimDock, claimantId, priority]);

  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [localCurrent, setLocalCurrent] = useState<string | null>(null);
  const pendingPagerFocusRef = useRef<"prev" | "next" | null>(null);
  const report = useCallback((id: string, pinned: boolean) => {
    setPinnedIds((previous) => {
      if (previous.has(id) === pinned) return previous;
      const next = new Set(previous);
      if (pinned) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const requested = context?.dockCurrentId ?? null;
  useEffect(() => {
    if (requested) setLocalCurrent(requested);
  }, [requested]);
  if (!context) return null;
  if (context.dockOwnerId !== null && context.dockOwnerId !== claimantId) {
    return null;
  }
  const order = context.elements.map((element) => element.id).filter((id) => pinnedIds.has(id));
  const currentId = localCurrent && order.includes(localCurrent) ? localCurrent : (order[0] ?? null);
  const currentElement = currentId ? context.byId.get(currentId) ?? null : null;
  const index = currentId ? order.indexOf(currentId) : -1;
  const move = (step: number) => {
    const next = order[(index + step + order.length) % order.length];
    if (next) {
      setLocalCurrent(next);
      context.showInDock(next);
    }
  };
  const pager =
    order.length > 1 ? (
      <AuxActionCardPager
        index={index}
        count={order.length}
        onPrev={() => move(-1)}
        onNext={() => move(1)}
        prevLabel="Previous pinned element"
        nextLabel="Next pinned element"
        format="of"
        pendingFocusRef={pendingPagerFocusRef}
        className="lens-interactive-pager"
        countClassName="lens-interactive-pager-count"
        iconClassName="lens-interactive-icon"
      />
    ) : null;
  return (
    <div
      className="lens-interactive-dock"
      role={order.length ? "region" : undefined}
      aria-label={order.length ? "Pinned interactive elements" : undefined}
      data-empty={order.length === 0 ? "true" : "false"}
      data-embedded={embedded ? "true" : undefined}
      data-testid="interactive-element-dock"
    >
      <ArrivalAnnouncer elements={context.elements} />
      {context.elements.map((element) => (
        <DockProbe
          key={interactiveElementKey(element.ownerKey, element.id)}
          instance={element}
          report={report}
        />
      ))}
      {currentElement ? (
        <ActiveDockedSlot instance={currentElement} pager={pager} />
      ) : null}
    </div>
  );
}
