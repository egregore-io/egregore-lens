// The reference overlay (Owner 2026-11-25: "Modal overlay" for some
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
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, Copy, X } from "lucide-react";
import { Button, IconButton, Identicon } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { useLensRuntimeOptional } from "@/runtime";
import { bindModalEscapeDismissal, bindModalLayer } from "@/ui/workbench/overlays/escapeCoordinator";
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
  | { kind: "decision"; alias: string; from?: Element | null }
  | { kind: "message"; reference: Reference; entry: ScopedReferenceEntry; scope: ReferenceScope | null; from?: Element | null };

let current: OverlayTarget | null = null;
let overlaySeq = 0;
let roots = 0;
let ticketOpenEpoch = 0;
let skipNextOverlayFocusRestore = false;
const listeners = new Set<() => void>();

function set(next: OverlayTarget | null) {
  current = next;
  overlaySeq += 1;
  ticketOpenEpoch += 1;
  for (const listener of [...listeners]) listener();
}

/** Open a reference in the overlay. False where no overlay root is mounted (the caller falls back). */
export function openReferenceOverlay(target: OverlayTarget): boolean {
  if (roots <= 0) return false;
  skipNextOverlayFocusRestore = false;
  set(target);
  return true;
}

export function closeReferenceOverlay(): void {
  if (current) set(null);
}

function closeReferenceOverlayForNavigation(): void {
  skipNextOverlayFocusRestore = true;
  closeReferenceOverlay();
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
  overlaySeq = 0;
  ticketOpenEpoch = 0;
  skipNextOverlayFocusRestore = false;
  listeners.clear();
}

type TicketOpenApi = typeof import("@/ui/extensions/action-board/actionBoardTicketOpen");
let ticketOpenApi: TicketOpenApi | null = null;

async function loadTicketOpenApi(): Promise<TicketOpenApi> {
  if (ticketOpenApi) return ticketOpenApi;
  ticketOpenApi = await import("@/ui/extensions/action-board/actionBoardTicketOpen");
  return ticketOpenApi;
}

// The Action Board's ticket pop-up and its opener, loaded together when first
// needed so TicketOpener always has synchronous access to readTicketPopupVersion()
// the instant ticketHostReady becomes true (zero async gap for race windows).
const TicketPopupHost = lazy(async () => {
  const [popupMod, openMod] = await Promise.all([
    import("@/ui/extensions/action-board/ActionBoardTicketPopup"),
    loadTicketOpenApi(),
  ]);
  ticketOpenApi = openMod;
  return { default: popupMod.ActionBoardTicketPopupHost };
});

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
        <TicketOpener
          key={`${overlaySeq}:${target.alias}`}
          alias={target.alias}
          from={target.from ?? null}
        />
      ) : null}
      {target && target.kind !== "ticket" && typeof document !== "undefined"
        ? createPortal(<OverlayShellFor key={overlaySeq} target={target} />, document.body)
        : null}
    </>
  );
}

/**
 * Ticket overlay opener state machine (T-510):
 *
 * States:
 *   - `opening`    : waiting on lookup for `alias` (either outer chat click
 *                    or nested from an already-open ticket popup).
 *   - `recovering` : lookup failed, this overlay deliberately closed any prior
 *                    ticket popup and now owns retries (`expectedVersion`
 *                    updated to the popup version after close).
 *   - `retired`    : superseded or orphaned — renders null and causes zero side effects.
 *
 * Lookup winning rules (latest explicit user action always wins):
 *   1. A newer `openReferenceOverlay` unmounts this opener (monotonic key).
 *   2. Any external `openTicketPopup` / `closeTicketPopup` change advances
 *      `readTicketPopupVersion()` past `expectedVersionRef`, retiring BOTH
 *      outer and nested pending lookups (or a recovering error overlay).
 *   3. Outer chip detachment (`originWasConnected && !from.isConnected`)
 *      retires a pending lookup before it can open a popup or error modal.
 *   4. A nested lookup whose parent popup is already gone on mount starts `retired`.
 *   5. In `recovering`, Retry refreshes `alias` under the error overlay's own
 *      `expectedVersionRef`, so a recovered ticket opens cleanly unless a newer
 *      popup took over in the meantime.
 */
type TicketOpenerPhase = "opening" | "recovering" | "retired";

function TicketOpener({ alias, from }: { alias: string; from: Element | null }) {
  const layout = useLayoutPortOptional();
  const railAvailable = useContext(ReferenceRailAvailable);
  const state = useAliasData(alias, "task");
  const fromInsidePopup = Boolean(from instanceof HTMLElement && from.closest(".lens-ticket-popup"));
  const originWasConnectedRef = useRef(Boolean(from?.isConnected) && !fromInsidePopup);
  const expectedVersionRef = useRef<number | null>(
    ticketOpenApi ? ticketOpenApi.readTicketPopupVersion() : null,
  );
  const initialPhase: TicketOpenerPhase =
    fromInsidePopup && ticketOpenApi && !ticketOpenApi.readTicketPopup()
      ? "retired"
      : "opening";
  const phaseRef = useRef<TicketOpenerPhase>(initialPhase);
  const [phase, setPhase] = useState<TicketOpenerPhase>(initialPhase);
  const [popupUnavailable, setPopupUnavailable] = useState(false);
  const initialInheritedFocus =
    fromInsidePopup && ticketOpenApi?.readTicketPopup()?.returnFocusTo
      ? ticketOpenApi.readTicketPopup()!.returnFocusTo!
      : null;
  const triggerElRef = useRef<HTMLElement | null>(
    from instanceof HTMLElement && !fromInsidePopup
      ? from
      : initialInheritedFocus ??
        (typeof document !== "undefined" &&
          document.activeElement instanceof HTMLElement &&
          !document.activeElement.closest(".lens-ticket-popup")
          ? document.activeElement
          : null),
  );
  const [inheritedReturnFocus, setInheritedReturnFocus] = useState<HTMLElement | null>(
    initialInheritedFocus,
  );

  const isOriginDetached = () =>
    Boolean(originWasConnectedRef.current && from && !from.isConnected);

  const retire = useCallback(() => {
    if (phaseRef.current === "retired") return;
    phaseRef.current = "retired";
    setPhase("retired");
    closeReferenceOverlay();
  }, []);

  // Subscribe to popup changes immediately so any external open/close
  // retires a stale outer, nested, or recovering ticket opener.
  useEffect(() => {
    if (phaseRef.current === "retired") {
      closeReferenceOverlay();
      return;
    }
    let active = true;
    let unbindEscape: (() => void) | undefined;
    let unsubscribePopup: (() => void) | undefined;

    const attach = (open: TicketOpenApi) => {
      if (!active || phaseRef.current === "retired") return;
      if (expectedVersionRef.current === null) {
        const existingPopup = open.readTicketPopup();
        if (fromInsidePopup && !existingPopup) {
          retire();
          return;
        }
        expectedVersionRef.current = open.readTicketPopupVersion();
        if (fromInsidePopup && existingPopup?.returnFocusTo && !triggerElRef.current) {
          triggerElRef.current = existingPopup.returnFocusTo;
          setInheritedReturnFocus(existingPopup.returnFocusTo);
        }
      } else if (open.readTicketPopupVersion() !== expectedVersionRef.current) {
        retire();
        return;
      }
      unsubscribePopup = open.subscribeTicketPopup(() => {
        if (!active || phaseRef.current === "retired") return;
        if (
          expectedVersionRef.current !== null &&
          open.readTicketPopupVersion() !== expectedVersionRef.current
        ) {
          retire();
        }
      });
      if (!fromInsidePopup) {
        unbindEscape = bindModalEscapeDismissal(closeReferenceOverlay);
      }
    };

    if (ticketOpenApi) {
      attach(ticketOpenApi);
    } else {
      void loadTicketOpenApi().then(attach).catch(() => undefined);
    }
    return () => {
      active = false;
      unbindEscape?.();
      unsubscribePopup?.();
    };
  }, [fromInsidePopup, retire]);

  useEffect(() => {
    if (phaseRef.current === "retired") return;
    setPopupUnavailable(false);
    const epoch = ++ticketOpenEpoch;
    let live = true;
    const failedRead = state.status === "missing" || state.status === "unavailable";

    const isStaleAgainst = (open: TicketOpenApi): boolean => {
      if (phaseRef.current === "retired") return true;
      if (phaseRef.current === "opening" && isOriginDetached()) return true;
      if (
        expectedVersionRef.current !== null &&
        open.readTicketPopupVersion() !== expectedVersionRef.current
      ) {
        return true;
      }
      return false;
    };

    const handleFailed = (open: TicketOpenApi) => {
      if (!live || epoch !== ticketOpenEpoch) return;
      if (isStaleAgainst(open)) {
        retire();
        return;
      }
      const existing = open.readTicketPopup();
      if (existing?.returnFocusTo && !triggerElRef.current) {
        triggerElRef.current = existing.returnFocusTo;
        setInheritedReturnFocus(existing.returnFocusTo);
      }
      if (existing) {
        // Deliberately retire the parent/previous popup and claim the resulting
        // popup version so this error overlay owns subsequent retries.
        phaseRef.current = "recovering";
        expectedVersionRef.current = open.readTicketPopupVersion() + 1;
        open.closeTicketPopup();
        expectedVersionRef.current = open.readTicketPopupVersion();
      } else {
        phaseRef.current = "recovering";
        expectedVersionRef.current = open.readTicketPopupVersion();
      }
      setPhase("recovering");
    };

    const handleReady = (open: TicketOpenApi, task: Extract<typeof state, { status: "ready" }>["data"] extends infer D ? D extends { kind: "task"; task: infer T } ? T : never : never) => {
      if (!live || epoch !== ticketOpenEpoch) return;
      if (isStaleAgainst(open)) {
        retire();
        return;
      }
      const existing = open.readTicketPopup();
      const returnFocusTo =
        (triggerElRef.current?.isConnected ? triggerElRef.current : null) ??
        (existing?.returnFocusTo?.isConnected ? existing.returnFocusTo : null) ??
        triggerElRef.current;
      // Claim the popup change before calling openTicketPopup so our own
      // subscriber does not misclassify this open as an external takeover.
      phaseRef.current = "retired";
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
        phaseRef.current = "recovering";
        if (existing) {
          expectedVersionRef.current = open.readTicketPopupVersion() + 1;
          open.closeTicketPopup();
        }
        expectedVersionRef.current = open.readTicketPopupVersion();
        setPhase("recovering");
        setPopupUnavailable(true);
      }
    };

    if (failedRead) {
      if (phaseRef.current === "opening" && isOriginDetached()) {
        retire();
        return () => {
          live = false;
        };
      }
      void loadTicketOpenApi()
        .then(handleFailed)
        .catch(() => {
          if (!live || epoch !== ticketOpenEpoch) return;
          if (phaseRef.current === "opening" && isOriginDetached()) {
            retire();
            return;
          }
          phaseRef.current = "recovering";
          setPhase("recovering");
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
    void loadTicketOpenApi()
      .then((open) => handleReady(open, task))
      .catch(() => {
        if (live && epoch === ticketOpenEpoch && !(phaseRef.current === "opening" && isOriginDetached())) {
          phaseRef.current = "recovering";
          setPhase("recovering");
          setPopupUnavailable(true);
        }
      });
    return () => {
      live = false;
    };
  }, [alias, from, layout, railAvailable, retire, state]);

  const showErrorShell =
    phase === "recovering" &&
    ((state.status === "missing" || state.status === "unavailable") || popupUnavailable);
  if (!showErrorShell) return null;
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

const OVERLAY_FOCUSABLE = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(",");

function overlayFocusables(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(OVERLAY_FOCUSABLE)].filter(
    (el) => !el.hasAttribute("inert") && !el.closest("[hidden],[inert]"),
  );
}

function insideOwnedPortal(target: Node): boolean {
  return target instanceof Element && Boolean(
    target.closest('[data-radix-popper-content-wrapper], .lens-peek-card'),
  );
}

function OverlayShellFor({ target }: { target: Exclude<OverlayTarget, { kind: "ticket" }> }) {
  const returnFocusTo = target.from instanceof HTMLElement ? target.from : null;
  if (target.kind === "decision") return <DecisionOverlay alias={target.alias} returnFocusTo={returnFocusTo} />;
  return <MessageOverlay reference={target.reference} entry={target.entry} scope={target.scope} returnFocusTo={returnFocusTo} />;
}

const OverlayNavigationCloseContext = createContext<() => void>(closeReferenceOverlayForNavigation);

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
  const lastInsideFocusRef = useRef<HTMLElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(returnFocusTo ?? null);
  returnFocusRef.current = returnFocusTo ?? returnFocusRef.current;
  const originTicketRef = useRef<{
    version: number | null;
    taskId: string | null;
    element: Element | null;
  } | null>(null);
  const isTopModalRef = useRef<() => boolean>(() => true);
  const layout = useLayoutPortOptional();
  const navigation = useNavigationOptional();
  const runtime = useLensRuntimeOptional();
  useEffect(() => {
    const before =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const openedWithOverlay = readReferenceOverlay() !== null;
    const openedTicketVersion = ticketOpenApi?.readTicketPopupVersion() ?? null;
    const initialCandidate = returnFocusRef.current ?? before;
    const openedTicketPopupEl = initialCandidate?.closest(".lens-ticket-popup") ?? null;
    const openedTicketPopupId = openedTicketPopupEl?.getAttribute("data-ticket-popup") ?? null;
    const activeTicketPopupEl = openedTicketPopupEl ?? document.querySelector(".lens-ticket-popup");
    const activeTicketPopupId =
      ticketOpenApi?.readTicketPopup()?.taskId ??
      activeTicketPopupEl?.getAttribute("data-ticket-popup") ??
      null;
    originTicketRef.current =
      activeTicketPopupId !== null
        ? {
            version: openedTicketVersion,
            taskId: activeTicketPopupId,
            element: activeTicketPopupEl,
          }
        : null;
    // Register this modal layer BEFORE focusing dialog.current so any
    // underlying modal focus trap (e.g. ActionBoardTicketPopup) yields cleanly.
    const layer = bindModalLayer(closeReferenceOverlay);
    isTopModalRef.current = layer.isTop;
    dialog.current?.focus({ preventScroll: true });
    lastInsideFocusRef.current = dialog.current;

    const onFocusIn = (event: FocusEvent) => {
      if (!isTopModalRef.current()) return;
      const container = dialog.current;
      if (!container) return;
      const target = event.target;
      if (target instanceof Node && (container.contains(target) || insideOwnedPortal(target))) {
        if (target instanceof HTMLElement && container.contains(target)) {
          lastInsideFocusRef.current = target;
        }
        return;
      }
      const fallback =
        lastInsideFocusRef.current &&
        lastInsideFocusRef.current.isConnected &&
        container.contains(lastInsideFocusRef.current)
          ? lastInsideFocusRef.current
          : container;
      fallback.focus({ preventScroll: true });
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopModalRef.current()) return;
      if (event.key !== "Tab" || event.defaultPrevented) return;
      const container = dialog.current;
      if (!container) return;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (active && insideOwnedPortal(active)) return;
      const items = overlayFocusables(container);
      if (items.length === 0) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (event.shiftKey) {
        if (!active || active === container || active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (!active || active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("keydown", onKeyDown);
      const wasTop = layer.isTop();
      isTopModalRef.current = () => false;
      layer.dispose();
      const skipForNav = skipNextOverlayFocusRestore;
      skipNextOverlayFocusRestore = false;
      if (skipForNav || !wasTop) return;
      if (openedWithOverlay && readReferenceOverlay() !== null) return;
      const currentTicketVersion = ticketOpenApi?.readTicketPopupVersion() ?? null;
      if (
        openedTicketVersion !== null &&
        currentTicketVersion !== null &&
        currentTicketVersion !== openedTicketVersion
      ) {
        return;
      }
      const target =
        (returnFocusRef.current?.isConnected ? returnFocusRef.current : null) ??
        (before?.isConnected ? before : null);
      if (!target) return;
      const targetTicketPopupEl = target.closest(".lens-ticket-popup");
      if (targetTicketPopupEl) {
        if (
          targetTicketPopupEl !== openedTicketPopupEl ||
          targetTicketPopupEl.getAttribute("data-ticket-popup") !== openedTicketPopupId
        ) {
          return;
        }
      }
      target.focus({ preventScroll: true });
    };
  }, []);
  const closeStackForNavigation = useCallback(() => {
    const origin = originTicketRef.current;
    if (origin && origin.taskId !== null) {
      const retireIfCurrent = (api: TicketOpenApi) => {
        const activePopup = api.readTicketPopup();
        if (!activePopup || activePopup.taskId !== origin.taskId) return;
        if (origin.version !== null && api.readTicketPopupVersion() !== origin.version) return;
        if (origin.version === null && origin.element && !origin.element.isConnected) return;
        api.closeTicketPopup();
      };
      if (ticketOpenApi) {
        retireIfCurrent(ticketOpenApi);
      } else {
        void loadTicketOpenApi().then(retireIfCurrent);
      }
    }
    closeReferenceOverlayForNavigation();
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
              onClick={() => { closeStackForNavigation(); void goToSource(source, context); }}>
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
        <div className="lens-refoverlay-body">
          <OverlayNavigationCloseContext.Provider value={closeStackForNavigation}>
            <AgentLaneOpened.Provider value={closeStackForNavigation}>{children}</AgentLaneOpened.Provider>
          </OverlayNavigationCloseContext.Provider>
        </div>
      </div>
    </div>
  );
}

// ---- decision --------------------------------------------------------------

const DecisionOverlayCard = lazy(() =>
  import("@/ui/extensions/projects-dashboard/ProjectNeedsYouPanel").then((module) => ({ default: module.DecisionOverlayCard })),
);
const DecisionSummary = lazy(() => import("./peekCards").then((module) => ({ default: module.DecisionSummary })));

function DecisionOverlay({ alias, returnFocusTo }: { alias: string; returnFocusTo?: HTMLElement | null }) {
  const state = useAliasData(alias, "decision");
  const navigation = useNavigationOptional();
  const decision = state?.status === "ready" && state.data.kind === "decision" ? state.data.decision : null;
  const hasBoardDestination = Boolean(decision?.project_id && navigation);
  return (
    <ReferenceOverlayShell
      label={`Decision ${alias}`}
      mark={<DecisionMark state={decision?.state ?? null} />}
      title={decision ? `${alias} · ${decision.title}` : alias}
      source={hasBoardDestination ? { kind: "decision", alias } : null}
      copy={alias}
      returnFocusTo={returnFocusTo}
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

function MessageOverlay({
  reference,
  entry,
  scope,
  returnFocusTo,
}: {
  reference: Reference;
  entry: ScopedReferenceEntry;
  scope: ReferenceScope | null;
  returnFocusTo?: HTMLElement | null;
}) {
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
      returnFocusTo={returnFocusTo}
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
        <MessageGoToConversationButton
          source={source}
          context={{
            ...(layout ? { layout } : {}),
            ...(navigation ? { navigation } : {}),
            ...(runtime ? { runtime } : {}),
          }}
        />
      </div>
    </ReferenceOverlayShell>
  );
}

function MessageGoToConversationButton({
  source,
  context,
}: {
  source: SourceTarget;
  context: {
    layout?: ReturnType<typeof useLayoutPortOptional>;
    navigation?: ReturnType<typeof useNavigationOptional>;
    runtime?: ReturnType<typeof useLensRuntimeOptional>;
  };
}) {
  const closeStackForNavigation = useContext(OverlayNavigationCloseContext);
  return (
    <button
      type="button"
      className="lens-peek-btn"
      onClick={() => {
        closeStackForNavigation();
        void goToSource(source, {
          ...(context.layout ? { layout: context.layout } : {}),
          ...(context.navigation ? { navigation: context.navigation } : {}),
          ...(context.runtime ? { runtime: context.runtime } : {}),
        });
      }}
    >
      <ArrowUpRight aria-hidden="true" strokeWidth={1.75} />Go to conversation
    </button>
  );
}
