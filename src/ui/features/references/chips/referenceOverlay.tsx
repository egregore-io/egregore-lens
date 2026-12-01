// The reference overlay (Earl 2026-11-25: "Modal overlay" for some
// entities; "tasks are good"). Clicking a ticket, decision or Nexus message
// reference anywhere (a chat, a channel, a lane, a description, a comment,
// the inbox) opens it over the window, never in a split of the surface it
// was clicked in:
// - a ticket in the Action Board's own ticket pop-up (the redesign's
//   `openTicket(id, "popup")` path, with its Dock to the rail);
// - a decision as its board card, answerable there;
// - a message with a few messages before and after it and "Go to
//   conversation".
// Decisions and messages share one shell (the pop-up's shape). One overlay
// at a time; Esc or a click outside closes it.
import { AgentLaneOpened, ReferenceRailAvailable } from "@/ui/features/references/ReferenceScope";
import { lazy, Suspense, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, Copy, X } from "lucide-react";
import { Button, IconButton, Identicon } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { useLensRuntimeOptional } from "@/runtime";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import { toast } from "@/stores/toasts";
import { openTaskTab } from "@/plugin/taskDiscussionSideOpen";
import { ReferenceText } from "../ReferenceLink";
import {
  contextScopedReference,
  type Reference,
  type ReferenceMessageContext,
  type ReferenceScope,
  type ScopedReferenceEntry,
} from "../references";
import { DecisionMark, MessageMark, TicketMark } from "./ReferenceChip";
import { refreshReferenceData } from "./referenceData";
import { aliasKey, useAliasData } from "./referenceLoaders";
import { goToSource, sourceLabel, type SourceTarget } from "./referenceSource";

export type OverlayTarget =
  | { kind: "ticket"; alias: string; from?: Element | null }
  | { kind: "decision"; alias: string }
  | { kind: "message"; reference: Reference; entry: ScopedReferenceEntry; scope: ReferenceScope | null };

let current: OverlayTarget | null = null;
let roots = 0;
let ticketOpenEpoch = 0;
const listeners = new Set<() => void>();

function set(next: OverlayTarget | null) {
  current = next;
  ticketOpenEpoch += 1;
  for (const listener of [...listeners]) listener();
}

/** Open a reference in the overlay. False where no overlay root is mounted (the caller falls back). */
export function openReferenceOverlay(target: OverlayTarget): boolean {
  if (roots <= 0) return false;
  set(target);
  return true;
}

export function closeReferenceOverlay(): void {
  if (current) set(null);
}

export function readReferenceOverlay(): OverlayTarget | null {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Tests only. */
export function resetReferenceOverlayForTests(): void {
  current = null;
  ticketOpenEpoch = 0;
  listeners.clear();
}

// The Action Board's ticket pop-up and its opener, loaded when first needed.
const TicketPopupHost = lazy(() =>
  import("@/ui/extensions/action-board/ActionBoardTicketPopup").then((module) => ({ default: module.ActionBoardTicketPopupHost })),
);

/** Passive readiness runs after the suspended popup host has mounted and registered. */
function ReadyTicketPopupHost({ onReady }: { onReady: () => void }) {
  useEffect(onReady, [onReady]);
  return <TicketPopupHost />;
}

/** Mounted once in the workbench: draws the overlay (and hosts the ticket pop-up anywhere in the app). */
export function ReferenceOverlayRoot() {
  const [ticketHostReady, setTicketHostReady] = useState(false);
  const onTicketHostReady = useCallback(() => setTicketHostReady(true), []);
  useEffect(() => {
    roots += 1;
    return () => {
      roots -= 1;
    };
  }, []);
  const target = useSyncExternalStore(subscribe, readReferenceOverlay, readReferenceOverlay);
  return (
    <>
      <Suspense fallback={null}><ReadyTicketPopupHost onReady={onTicketHostReady} /></Suspense>
      {target?.kind === "ticket" && ticketHostReady ? (
        <TicketOpener key={target.alias} alias={target.alias} from={target.from ?? null} />
      ) : null}
      {target && target.kind !== "ticket" && typeof document !== "undefined"
        ? createPortal(<OverlayShellFor target={target} />, document.body)
        : null}
    </>
  );
}

/** Resolve the ticket before opening; a failed read stays visible and retryable. */
function TicketOpener({ alias, from }: { alias: string; from: Element | null }) {
  const layout = useLayoutPortOptional();
  const railAvailable = useContext(ReferenceRailAvailable);
  const state = useAliasData(alias, "task");
  const [popupUnavailable, setPopupUnavailable] = useState(false);
  const [retired, setRetired] = useState(false);
  const [confirmedError, setConfirmedError] = useState(false);
  const failedRef = useRef(false);
  const fromInsidePopup = Boolean(from instanceof HTMLElement && from.closest(".lens-ticket-popup"));
  const originPopupTaskIdRef = useRef<string | null>(
    from instanceof HTMLElement
      ? from.closest("[data-ticket-popup]")?.getAttribute("data-ticket-popup") ?? null
      : null,
  );
  const originPopupObjectRef = useRef<unknown>(undefined);
  const originWasConnectedRef = useRef(Boolean(from?.isConnected) && !fromInsidePopup);
  const triggerElRef = useRef<HTMLElement | null>(
    from instanceof HTMLElement && !fromInsidePopup
      ? from
      : typeof document !== "undefined" &&
          document.activeElement instanceof HTMLElement &&
          !document.activeElement.closest(".lens-ticket-popup")
        ? document.activeElement
        : null,
  );
  const [inheritedReturnFocus, setInheritedReturnFocus] = useState<HTMLElement | null>(null);
  const isOriginDetached = () =>
    Boolean(originWasConnectedRef.current && from && !from.isConnected);
  const isRequestRetired = (currentPopup?: { taskId?: string } | null) => {
    if (isOriginDetached()) return true;
    if (!fromInsidePopup) return false;
    if (originPopupObjectRef.current !== undefined) {
      return currentPopup !== originPopupObjectRef.current;
    }
    if (
      originPopupTaskIdRef.current !== null &&
      currentPopup !== undefined &&
      currentPopup?.taskId !== originPopupTaskIdRef.current
    ) {
      return true;
    }
    return false;
  };
  useEffect(() => {
    if (from instanceof HTMLElement && !from.closest(".lens-ticket-popup")) {
      triggerElRef.current = from;
    }
  }, [from]);
  useEffect(() => {
    let active = true;
    let unbindEscape: (() => void) | undefined;
    let unsubscribePopup: (() => void) | undefined;
    void import("@/ui/extensions/action-board/actionBoardTicketOpen")
      .then((open) => {
        if (!active) return;
        const existingPopup = open.readTicketPopup?.() ?? null;
        if (fromInsidePopup) {
          if (
            !existingPopup ||
            (originPopupTaskIdRef.current !== null &&
              existingPopup.taskId !== originPopupTaskIdRef.current)
          ) {
            setRetired(true);
            closeReferenceOverlay();
            return;
          }
          originPopupObjectRef.current = existingPopup;
          if (existingPopup.returnFocusTo && !triggerElRef.current) {
            triggerElRef.current = existingPopup.returnFocusTo;
            setInheritedReturnFocus(existingPopup.returnFocusTo);
          }
          unsubscribePopup = open.subscribeTicketPopup?.(() => {
            const current = open.readTicketPopup?.() ?? null;
            if (!failedRef.current && current !== originPopupObjectRef.current) {
              setRetired(true);
              closeReferenceOverlay();
            }
          });
        } else {
          unbindEscape = bindModalEscapeDismissal(closeReferenceOverlay);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unbindEscape?.();
      unsubscribePopup?.();
    };
  }, [alias, fromInsidePopup]);
  useEffect(() => {
    setPopupUnavailable(false);
    setConfirmedError(false);
    failedRef.current = false;
    const epoch = ++ticketOpenEpoch;
    let live = true;
    const failedRead = state.status === "missing" || state.status === "unavailable";
    if (failedRead) {
      if (isOriginDetached()) {
        setRetired(true);
        closeReferenceOverlay();
        return () => {
          live = false;
        };
      }
      void import("@/ui/extensions/action-board/actionBoardTicketOpen")
        .then((open) => {
          if (!live || epoch !== ticketOpenEpoch) return;
          const existing = open.readTicketPopup?.() ?? null;
          if (isRequestRetired(existing)) {
            setRetired(true);
            closeReferenceOverlay();
            return;
          }
          failedRef.current = true;
          if (existing?.returnFocusTo && !triggerElRef.current) {
            triggerElRef.current = existing.returnFocusTo;
            setInheritedReturnFocus(existing.returnFocusTo);
          }
          if (existing) {
            open.closeTicketPopup?.();
          }
          setConfirmedError(true);
        })
        .catch(() => {
          if (!live || epoch !== ticketOpenEpoch) return;
          if (isOriginDetached()) {
            setRetired(true);
            closeReferenceOverlay();
            return;
          }
          failedRef.current = true;
          setConfirmedError(true);
        });
      return () => {
        live = false;
      };
    }
    if (state.status !== "ready" || state.data.kind !== "task") {
      return () => {
        live = false;
      };
    }
    const task = state.data.task;
    void (async () => {
      try {
        const open = await import("@/ui/extensions/action-board/actionBoardTicketOpen");
        if (!live || epoch !== ticketOpenEpoch) return;
        const existing = open.readTicketPopup?.() ?? null;
        // If the originating pane/chip was retired or the parent popup changed
        // while the lookup was pending, cancel instead of hijacking the new view.
        if (isRequestRetired(existing)) {
          setRetired(true);
          closeReferenceOverlay();
          return;
        }
        const returnFocusTo =
          (triggerElRef.current?.isConnected ? triggerElRef.current : null) ??
          (existing?.returnFocusTo?.isConnected ? existing.returnFocusTo : null) ??
          triggerElRef.current;
        if (
          open.openTicketPopup(
            { id: task.id, ref: task.ref ?? alias },
            undefined,
            {
              outsideBoard: true,
              initialTask: task,
              returnFocusTo,
            },
          )
        ) {
          open.publishTicketOpenCue({ taskId: task.id, taskRef: task.ref ?? alias, target: "popup", from, surfaceId: null });
          closeReferenceOverlay();
        } else if (layout && railAvailable) {
          openTaskTab(layout, alias);
          closeReferenceOverlay();
        } else {
          failedRef.current = true;
          if (existing) open.closeTicketPopup?.();
          setPopupUnavailable(true);
        }
      } catch {
        if (live && epoch === ticketOpenEpoch && !isOriginDetached()) {
          failedRef.current = true;
          setPopupUnavailable(true);
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [alias, from, fromInsidePopup, layout, railAvailable, state]);
  const failed =
    !retired &&
    !isOriginDetached() &&
    ((confirmedError && (state.status === "missing" || state.status === "unavailable")) ||
      popupUnavailable);
  if (!failed) return null;
  return createPortal(
    <ReferenceOverlayShell
      label={`Ticket ${alias}`}
      mark={<TicketMark status={null} scope="" />}
      title={alias}
      source={null}
      copy={alias}
      returnFocusTo={inheritedReturnFocus ?? triggerElRef.current}
    >
      <p className="lens-refoverlay-note">{state.status === "missing" ? `No ticket ${alias} on this board now.` : `Could not load ${alias}. Try again.`}</p>
      <Button variant="quiet" size="sm" aria-label={`Retry ${alias}`} onClick={() => refreshReferenceData(aliasKey(alias))}>Retry</Button>
    </ReferenceOverlayShell>,
    document.body,
  );
}

function OverlayShellFor({ target }: { target: Exclude<OverlayTarget, { kind: "ticket" }> }) {
  if (target.kind === "decision") return <DecisionOverlay alias={target.alias} />;
  return <MessageOverlay reference={target.reference} entry={target.entry} scope={target.scope} />;
}

/** The shared shell: the ticket pop-up's shape, a header with Go to source, Copy and Close. */
export function ReferenceOverlayShell({ label, mark, title, source, copy, returnFocusTo, children }: {
  label: string;
  mark: ReactNode;
  title: string;
  source: SourceTarget | null;
  copy: string;
  returnFocusTo?: HTMLElement | null;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(returnFocusTo ?? null);
  returnFocusRef.current = returnFocusTo ?? returnFocusRef.current;
  const layout = useLayoutPortOptional();
  const navigation = useNavigationOptional();
  const runtime = useLensRuntimeOptional();
  useEffect(() => {
    const before =
      document.activeElement instanceof HTMLElement &&
      !document.activeElement.closest(".lens-ticket-popup")
        ? document.activeElement
        : null;
    dialog.current?.focus({ preventScroll: true });
    const unbindEscape = bindModalEscapeDismissal(closeReferenceOverlay);
    return () => {
      unbindEscape();
      const target =
        (returnFocusRef.current?.isConnected ? returnFocusRef.current : null) ??
        (before?.isConnected ? before : null);
      target?.focus({ preventScroll: true });
    };
  }, []);
  const context = {
    ...(layout ? { layout } : {}),
    ...(navigation ? { navigation } : {}),
    ...(runtime ? { runtime } : {}),
  };
  return (
    <div className="lens-refoverlay-layer" onPointerDown={(event) => { if (event.target === event.currentTarget) closeReferenceOverlay(); }}>
      <div ref={dialog} className="lens-refoverlay" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        <header className="lens-refoverlay-head">
          <span className="lens-refoverlay-mark" aria-hidden="true">{mark}</span>
          <span className="lens-refoverlay-title">{title}</span>
          {source ? (
            <IconButton type="button" variant="ghost" size="icon" aria-label={sourceLabel(source)} title={sourceLabel(source)}
              onClick={() => { closeReferenceOverlay(); void goToSource(source, context); }}>
              <ArrowUpRight className="lens-refoverlay-glyph" />
            </IconButton>
          ) : null}
          <IconButton type="button" variant="ghost" size="icon" aria-label={`Copy ${copy}`} title={`Copy ${copy}`}
            onClick={() => void navigator.clipboard?.writeText(copy).catch((error: unknown) => toast({ kind: "error", message: `Could not copy ${copy}. ${String(error)}` }))}>
            <Copy className="lens-refoverlay-glyph" />
          </IconButton>
          <IconButton type="button" variant="ghost" size="icon" aria-label="Close" title="Close (Esc)" onClick={closeReferenceOverlay}>
            <X className="lens-refoverlay-glyph" />
          </IconButton>
        </header>
        <div className="lens-refoverlay-body"><AgentLaneOpened.Provider value={closeReferenceOverlay}>{children}</AgentLaneOpened.Provider></div>
      </div>
    </div>
  );
}

// ---- decision --------------------------------------------------------------

const DecisionOverlayCard = lazy(() =>
  import("@/ui/extensions/projects-dashboard/ProjectNeedsYouPanel").then((module) => ({ default: module.DecisionOverlayCard })),
);
const DecisionSummary = lazy(() => import("./peekCards").then((module) => ({ default: module.DecisionSummary })));

function DecisionOverlay({ alias }: { alias: string }) {
  const state = useAliasData(alias, "decision");
  const decision = state?.status === "ready" && state.data.kind === "decision" ? state.data.decision : null;
  return (
    <ReferenceOverlayShell
      label={`Decision ${alias}`}
      mark={<DecisionMark state={decision?.state ?? null} />}
      title={decision ? `${alias} · ${decision.title}` : alias}
      source={{ kind: "decision", alias }}
      copy={alias}
    >
      {!state || state.status === "loading" ? <div className="lens-peek-loading" aria-hidden="true" /> : null}
      {state && state.status !== "loading" && !decision ? <p className="lens-refoverlay-note">No decision {alias} on this board now.</p> : null}
      {decision ? (
        <Suspense fallback={<div className="lens-peek-loading" aria-hidden="true" />}>
          {decision.state === "open" ? <DecisionOverlayCard decisionRef={alias} projectId={decision.project_id} /> : null}
          {/* Decided or withdrawn (or not answerable here): its recorded answer. */}
          {decision.state !== "open" ? <DecisionSummary decision={decision} /> : null}
        </Suspense>
      ) : null}
    </ReferenceOverlayShell>
  );
}

// ---- message ---------------------------------------------------------------

function clock(when: number | null | undefined): string {
  if (!when) return "";
  const ms = when < 1e12 ? when * 1000 : when;
  return Date.now() - ms > 24 * 60 * 60 * 1000
    ? formatRelativeTime(ms)
    : new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function MessageOverlay({ reference, entry, scope }: { reference: Reference; entry: ScopedReferenceEntry; scope: ReferenceScope | null }) {
  const [context, setContext] = useState<ReferenceMessageContext | null | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    void contextScopedReference(reference, entry, scope, controller.signal).then((value) => {
      if (!controller.signal.aborted) setContext(value);
    });
    return () => controller.abort();
  }, [entry, reference, scope]);
  const source: SourceTarget = { kind: "scoped", reference, entry, scope };
  const layout = useLayoutPortOptional();
  const navigation = useNavigationOptional();
  const runtime = useLensRuntimeOptional();
  return (
    <ReferenceOverlayShell
      label={`Message ${reference.text}`}
      mark={<MessageMark />}
      title={context?.where ?? entry.label}
      source={null}
      copy={reference.text}
    >
      {context === undefined ? <div className="lens-peek-loading" aria-hidden="true" /> : null}
      {context === null ? <p className="lens-refoverlay-note">This message cannot be shown here.</p> : null}
      {context ? (
        <ol className="lens-refoverlay-messages">
          {context.messages.map((message, index) => (
            <li key={index} className="lens-refoverlay-message" data-focus={message.focus ? "true" : "false"}>
              <span className="lens-refoverlay-avatar" aria-hidden="true"><Identicon seed={message.from} /></span>
              <span className="lens-refoverlay-message-main">
                <span className="lens-refoverlay-message-head">
                  <b>{message.from}</b>
                  <span className="lens-refoverlay-when">{clock(message.when)}</span>
                </span>
                <span className="lens-refoverlay-message-text"><ReferenceText code text={message.text} /></span>
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      <div className="lens-refoverlay-foot">
        <button type="button" className="lens-peek-btn"
          onClick={() => {
            closeReferenceOverlay();
            void goToSource(source, {
              ...(layout ? { layout } : {}),
              ...(navigation ? { navigation } : {}),
              ...(runtime ? { runtime } : {}),
            });
          }}>
          <ArrowUpRight aria-hidden="true" strokeWidth={1.75} />Go to conversation
        </button>
      </div>
    </ReferenceOverlayShell>
  );
}
