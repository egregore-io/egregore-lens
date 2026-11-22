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
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronLeft, ChevronRight, CornerDownRight, LocateFixed, Pin, X } from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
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
  interactiveElementDismissals,
  interactiveElementKey,
  interactiveElementModes,
  setInteractiveElementPinned,
  useInteractiveElementPinned,
} from "./interactiveElementPins";
import { useBoundedLocalRecord } from "./boundedLocalRecords";

/** Transcript rows carry this metadata key to name their element. */
export const INTERACTIVE_ELEMENT_ID_KEY = "interactiveElementId";

type InteractiveElementsContextValue = {
  ownerKey: string;
  elements: readonly InteractiveElementInstance[];
  byId: ReadonlyMap<string, InteractiveElementInstance>;
  dockCurrentId: string | null;
  showInDock(id: string): void;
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
  const [rowReveal] = useState(createChatRowReveal);
  const owned = useMemo(() => elements.filter((element) => element.ownerKey === ownerKey), [elements, ownerKey]);
  const value = useMemo<InteractiveElementsContextValue>(
    () => ({
      ownerKey,
      elements: owned,
      byId: new Map(owned.map((element) => [element.id, element])),
      dockCurrentId,
      showInDock: setDockCurrentId,
    }),
    [dockCurrentId, owned, ownerKey],
  );
  return (
    <ChatRowRevealContext.Provider value={rowReveal}>
      <InteractiveElementsContext.Provider value={value}>{children}</InteractiveElementsContext.Provider>
    </ChatRowRevealContext.Provider>
  );
}

function useInteractiveElements(): InteractiveElementsContextValue | null {
  return useContext(InteractiveElementsContext);
}

/** Collapsed/expanded: follows `active` until the user chooses, and again
 * whenever `active` changes (an answered element folds to its summary). */
function useExpanded(active: boolean): [boolean, (next: boolean) => void] {
  const [state, setState] = useState<{ active: boolean; override: boolean | null }>({ active, override: null });
  if (state.active !== active) setState({ active, override: null });
  const override = state.active === active ? state.override : null;
  return [override ?? active, (next) => setState({ active, override: next })];
}

function FrameView({
  instance,
  type,
  description,
  placement,
  pinned,
  expanded,
  setExpanded,
  pager,
  onShowInDock,
}: {
  instance: InteractiveElementInstance;
  type: InteractiveElementType;
  description: InteractiveElementDescription;
  placement: InteractiveElementPlacement;
  pinned: boolean;
  expanded: boolean;
  setExpanded(next: boolean): void;
  pager?: ReactNode;
  onShowInDock?: () => void;
}) {
  const { reveal } = useChatRowReveal();
  const key = interactiveElementKey(instance.ownerKey, instance.id);
  const override = useBoundedLocalRecord(interactiveElementModes, key);
  const canSend = Boolean(description.active && description.canSend && instance.host.sendPrompt);
  const mode = canSend ? (override ?? instance.mode ?? "interactive") : "sterile";
  const sender = mode === "interactive" ? instance.host.sendPrompt : undefined;
  // A handler retained across a mode change, placement change or unmount
  // loses its capability too.
  const liveSender = useRef(sender);
  useLayoutEffect(() => {
    liveSender.current = sender;
    return () => { liveSender.current = undefined; };
  }, [sender]);
  const sendPrompt = useCallback((text: string) => {
    if (!liveSender.current) return Promise.reject(new Error("This element is display only."));
    return liveSender.current(text);
  }, []);
  const titleId = useId();
  const bodyId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const focusInside = useRef(false);
  const stub = placement === "inline" && pinned;
  const showBody = expanded && !stub;

  // A body that closed while it held focus hands focus to the title button,
  // never to the document body. Nothing else here moves focus.
  useLayoutEffect(() => {
    if (showBody || !focusInside.current) return;
    const active = document.activeElement;
    if (!active || active === document.body || rootRef.current?.contains(active)) {
      toggleRef.current?.focus();
    }
  }, [showBody]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || !showBody) return;
    event.preventDefault();
    focusInside.current = true;
    setExpanded(false);
  };

  const dismiss = description.dismiss ?? {
    label: `Dismiss ${description.title}`,
    run: () => interactiveElementDismissals.set(key, true),
  };
  return (
    <div
      ref={rootRef}
      role="group"
      aria-labelledby={titleId}
      className="lens-interactive-frame"
      data-placement={placement}
      data-pinned={pinned ? "true" : "false"}
      data-active={description.active ? "true" : "false"}
      data-mode={mode}
      data-testid="interactive-element-frame"
      data-element-id={instance.id}
      onKeyDown={onKeyDown}
      onFocus={() => {
        focusInside.current = true;
      }}
      onBlur={(event) => {
        if (rootRef.current?.contains(event.relatedTarget as Node | null)) return;
        // Decided after this commit: a control removed by a collapse blurs
        // first, and the layout effect above must still see focus inside.
        queueMicrotask(() => {
          if (!rootRef.current?.contains(document.activeElement)) focusInside.current = false;
        });
      }}
    >
      <div className="lens-interactive-head">
        <IconButton
          variant="ghost"
          size="icon-xs"
          aria-label={`Pin ${description.title}`}
          aria-pressed={pinned}
          title={pinned ? "Unpin" : "Pin above the composer"}
          data-testid="interactive-element-pin"
          onClick={() => setInteractiveElementPinned(instance.ownerKey, instance.id, !pinned, description.active)}
        >
          <Pin aria-hidden="true" className="lens-interactive-icon" fill={pinned ? "currentColor" : "none"} />
        </IconButton>
        <span className="lens-interactive-glyph" aria-hidden="true">
          {description.glyph}
        </span>
        <button
          ref={toggleRef}
          type="button"
          id={titleId}
          className="lens-interactive-title"
          aria-expanded={stub ? undefined : showBody}
          aria-controls={stub ? undefined : bodyId}
          onClick={() => {
            if (stub) onShowInDock?.();
            else setExpanded(!showBody);
          }}
        >
          {description.title}
        </button>
        {description.summary ? <span className="lens-interactive-summary">{description.summary}</span> : null}
        <span className="lens-interactive-actions">
          {pager}
          {!stub && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={!canSend}
              aria-pressed={mode === "interactive"}
              title={mode === "interactive" ? "Interactive · allow posting to the agent" : "Sterile · display only"}
              onClick={() => interactiveElementModes.set(key, mode === "interactive" ? "sterile" : "interactive")}
            >
              {mode === "interactive" ? "Interactive" : "Sterile"}
            </Button>
          )}
          {!stub ? (
            <IconButton
              variant="ghost"
              size="icon-xs"
              aria-label="Jump to message"
              title="Jump to message"
              onClick={() => reveal(instance.rowId)}
            >
              <LocateFixed aria-hidden="true" className="lens-interactive-icon" />
            </IconButton>
          ) : null}
          {!stub ? (
            <IconButton
              variant="ghost"
              size="icon-xs"
              aria-label={showBody ? `Collapse ${description.title}` : `Expand ${description.title}`}
              aria-expanded={showBody}
              aria-controls={bodyId}
              title={showBody ? "Collapse (Esc)" : "Expand"}
              onClick={() => setExpanded(!showBody)}
            >
              <ChevronDown
                aria-hidden="true"
                className="lens-interactive-icon lens-interactive-caret"
                data-open={showBody ? "true" : "false"}
              />
            </IconButton>
          ) : null}
          {!stub ? (
            <IconButton
              variant="ghost"
              size="icon-xs"
              aria-label={dismiss.label}
              title={dismiss.label}
              onClick={dismiss.run}
            >
              <X aria-hidden="true" className="lens-interactive-icon" />
            </IconButton>
          ) : null}
        </span>
      </div>
      {showBody ? (
        <div id={bodyId} className="lens-interactive-body" data-placement={placement}>
          <type.Render
            instance={{
              ...instance,
              mode,
              host: { ownerLabel: instance.host.ownerLabel, ...(sender && { sendPrompt }) },
            }}
            placement={placement}
          />
        </div>
      ) : null}
    </div>
  );
}

function useFrameDescription(instance: InteractiveElementInstance, type: InteractiveElementType) {
  // Description hooks can describe a local dismiss action. Only the live
  // body ever receives a transport capability, after applying the user mode.
  const description = type.useDescription({ ...instance, host: { ownerLabel: instance.host.ownerLabel } });
  const dismissed = useBoundedLocalRecord(interactiveElementDismissals, interactiveElementKey(instance.ownerKey, instance.id));
  const pinned = useInteractiveElementPinned(instance.ownerKey, instance.id, description.defaultPinned, description.active);
  return { description, dismissed, pinned: !dismissed && pinned };
}

function TypedInlineFrame({ instance, type }: { instance: InteractiveElementInstance; type: InteractiveElementType }) {
  const { description, dismissed, pinned } = useFrameDescription(instance, type);
  const [expanded, setExpanded] = useExpanded(description.active);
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
      expanded={expanded}
      setExpanded={setExpanded}
      onShowInDock={() => context?.showInDock(instance.id)}
    />
  );
}

/** The element in its transcript row. */
export function InteractiveElementFrame({ instance }: { instance: InteractiveElementInstance }) {
  const type = useInteractiveElementType(instance.type);
  if (!type) return null;
  return <TypedInlineFrame key={interactiveElementKey(instance.ownerKey, instance.id) + instance.type} instance={instance} type={type} />;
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
  return <TypedInlineFrame key={interactiveElementKey(instance.ownerKey, instance.id) + instance.type} instance={instance} type={type} />;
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

function TypedDockSlot({
  instance,
  type,
  current,
  report,
  pager,
}: {
  instance: InteractiveElementInstance;
  type: InteractiveElementType;
  current: boolean;
  report(id: string, pinned: boolean): void;
  pager: ReactNode;
}) {
  const { description, pinned } = useFrameDescription(instance, type);
  const [expanded, setExpanded] = useExpanded(description.active);
  useLayoutEffect(() => {
    report(instance.id, pinned);
  }, [instance.id, pinned, report]);
  useLayoutEffect(() => () => report(instance.id, false), [instance.id, report]);
  if (!pinned || !current) return null;
  return (
    <FrameView
      instance={instance}
      type={type}
      description={description}
      placement="dock"
      pinned
      expanded={expanded}
      setExpanded={setExpanded}
      pager={pager}
    />
  );
}

function DockSlot(props: {
  instance: InteractiveElementInstance;
  current: boolean;
  report(id: string, pinned: boolean): void;
  pager: ReactNode;
}) {
  const type = useInteractiveElementType(props.instance.type);
  if (!type) return null;
  return <TypedDockSlot key={props.instance.type} {...props} type={type} />;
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
 * time (oldest first) with a pager. Inside the chat's bottom chrome it is
 * measured with the composer, so the transcript reserves its height and it
 * never covers the message being read; the composer stays usable.
 */
export function InteractiveElementDock() {
  const context = useInteractiveElements();
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [localCurrent, setLocalCurrent] = useState<string | null>(null);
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
  const order = context.elements.map((element) => element.id).filter((id) => pinnedIds.has(id));
  const currentId = localCurrent && order.includes(localCurrent) ? localCurrent : (order[0] ?? null);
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
      <span className="lens-interactive-pager">
        <IconButton variant="ghost" size="icon-xs" aria-label="Previous pinned element" onClick={() => move(-1)}>
          <ChevronLeft aria-hidden="true" className="lens-interactive-icon" />
        </IconButton>
        <span className="lens-interactive-pager-count">{`${index + 1} of ${order.length}`}</span>
        <IconButton variant="ghost" size="icon-xs" aria-label="Next pinned element" onClick={() => move(1)}>
          <ChevronRight aria-hidden="true" className="lens-interactive-icon" />
        </IconButton>
      </span>
    ) : null;
  return (
    <div
      className="lens-interactive-dock"
      role={order.length ? "region" : undefined}
      aria-label={order.length ? "Pinned interactive elements" : undefined}
      data-empty={order.length === 0 ? "true" : "false"}
      data-testid="interactive-element-dock"
    >
      <ArrivalAnnouncer elements={context.elements} />
      {context.elements.map((element) => (
        <DockSlot
          key={interactiveElementKey(element.ownerKey, element.id)}
          instance={element}
          current={element.id === currentId}
          report={report}
          pager={pager}
        />
      ))}
    </div>
  );
}
