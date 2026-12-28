// The reference overlay ("Modal overlay" for some
// entities; "tasks are good"). Clicking a ticket, decision or Nexus message
// reference anywhere (a chat, a channel, a lane, a description, a comment,
// the inbox) opens it over the window, never in a split of the surface it
// was clicked in:
// - a ticket in the Action Board's own ticket pop-up (kind: "ticket-popup" in
//   the centralized OverlayHost);
// - a decision as its board card, answerable there (kind: "reference-overlay");
// - a message with a few messages before and after it and "Go to
//   conversation" (kind: "reference-overlay").
// All modals render through the single centralized OverlayHost + escapeCoordinator
// (Step 6: zero separate createPortal or ReferenceOverlayRoot).
import { loadPeekCardsModule } from "./peekCardsLoader";
import { AgentLaneOpened, ReferenceRailAvailable } from "@/ui/features/references/ReferenceScope";
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowUpRight, Copy, X } from "lucide-react";
import { Button, IconButton, Identicon } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import {
  closeOverlayKind,
  isOverlayHostMounted,
  openOverlay,
  useOverlays,
  type CloseOverlayOptions,
} from "@/stores/workbench/overlays/overlayStore";
import { useLensRuntimeOptional } from "@/runtime";
import type { ProjectCommit, ProjectCommitPreview } from "@/runtime/types/projects";
import { useSeatedSurfaces } from "@/stores/extensions/seatedSurfaces";
import { formatCommitLink, parseCommitUri, shortCommitLabel, type CommitLinkTarget } from "@/ui/features/projects/commitUri";
import {
  bindModalEscapeDismissal,
  isTopModalLayer,
} from "@/ui/workbench/overlays/escapeCoordinator";
import {
  getOverlay,
  registerOverlay,
  type OverlayRenderProps,
} from "@/ui/workbench/overlays/overlayRegistry";
import { toast } from "@/stores/toasts";
import { useOutOf } from "@/ui/design/motion/useOutOf";
import { openTaskTab } from "@/plugin/taskDiscussionSideOpen";
import { ReferenceText } from "../ReferenceLink";
import {
  contextScopedReference,
  type Reference,
  type ReferenceMessageContext,
  type ReferenceScope,
  type ScopedReferenceEntry,
} from "../references";
import { CommitMark, DecisionMark, MessageMark, TicketMark } from "./ReferenceChip";
import { refreshReferenceData } from "./referenceData";
import { aliasKey, commitKey, useAliasData, useCommitData } from "./referenceLoaders";
import { goToSource, openFileInApp, sourceLabel, type SourceTarget } from "./referenceSource";

export type OverlayTarget =
  | { kind: "ticket"; alias: string; threadRef?: string; board?: boolean; from?: Element | null }
  | { kind: "decision"; alias: string; from?: Element | null }
  | { kind: "commit"; target: CommitLinkTarget; projectId?: string | null; commits?: readonly ProjectCommit[]; from?: Element | null }
  | { kind: "message"; reference: Reference; entry: ScopedReferenceEntry; scope: ReferenceScope | null; from?: Element | null };

type TicketErrorState = {
  seq: number;
  alias: string;
  missing: boolean;
  returnFocusTo: HTMLElement | null;
};

type ReferenceOverlaySnapshot = Readonly<{
  target: OverlayTarget | null;
  seq: number;
  ticketError: TicketErrorState | null;
}>;

let current: OverlayTarget | null = null;
let ticketError: TicketErrorState | null = null;
let overlaySeq = 0;
let ticketOpenEpoch = 0;
let snapshot: ReferenceOverlaySnapshot = { target: null, seq: 0, ticketError: null };
const listeners = new Set<() => void>();

function emitSnapshot(): void {
  snapshot = { target: current, seq: overlaySeq, ticketError };
  for (const listener of [...listeners]) listener();
}

function setTarget(next: OverlayTarget | null): void {
  current = next;
  ticketError = null;
  overlaySeq += 1;
  ticketOpenEpoch += 1;
  emitSnapshot();
}

function setTicketError(next: TicketErrorState | null): void {
  ticketError = next;
  emitSnapshot();
}

function readSnapshot(): ReferenceOverlaySnapshot {
  return snapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function ensureReferenceOverlayRegistered(): void {
  if (getOverlay("reference-overlay") !== null) return;
  registerOverlay(
    "reference-overlay",
    ReferenceOverlayModal,
    { escape: true, backdrop: true },
    { bandClassName: "lens-dialog-frame-overlay lens-refoverlay-layer", bandPlacement: "top" },
  );
}

/** Open a reference in the centralized OverlayHost. False where OverlayHost is not mounted (caller falls back). */
export function openReferenceOverlay(target: OverlayTarget): boolean {
  if (!isOverlayHostMounted()) return false;
  ensureReferenceOverlayRegistered();
  if (target.kind === "ticket") {
    closeOverlayKind("reference-overlay", { skipOnClose: true, restoreFocus: false });
    setTarget(target);
    return true;
  }
  setTarget(target);
  const seq = overlaySeq;
  const fromEl = target.from instanceof HTMLElement ? target.from : undefined;
  openOverlay(
    { kind: "reference-overlay", seq },
    {
      replace: true,
      ...(fromEl !== undefined ? { returnFocusTo: fromEl } : {}),
      onClose: () => {
        if (current === target) setTarget(null);
      },
    },
  );
  return true;
}

export function closeReferenceOverlay(options?: Pick<CloseOverlayOptions, "restoreFocus">): void {
  if (current || ticketError) setTarget(null);
  closeOverlayKind("reference-overlay", {
    skipOnClose: true,
    ...(options?.restoreFocus !== undefined ? { restoreFocus: options.restoreFocus } : {}),
  });
}

function closeReferenceOverlayForNavigation(): void {
  closeReferenceOverlay({ restoreFocus: false });
}

export function readReferenceOverlay(): OverlayTarget | null {
  return current;
}

/** Tests only. */
export function resetReferenceOverlayForTests(): void {
  current = null;
  ticketError = null;
  overlaySeq = 0;
  ticketOpenEpoch = 0;
  snapshot = { target: null, seq: 0, ticketError: null };
  closeOverlayKind("reference-overlay", { skipOnClose: true, restoreFocus: false });
  listeners.clear();
}

type TicketOpenApi = typeof import("@/ui/extensions/action-board/actionBoardTicketOpen");
let ticketOpenApi: TicketOpenApi | null = null;
let ticketPopupReadyPromise: Promise<TicketOpenApi> | null = null;

async function loadTicketOpenApi(): Promise<TicketOpenApi> {
  if (ticketOpenApi) return ticketOpenApi;
  if (!ticketPopupReadyPromise) {
    ticketPopupReadyPromise = Promise.all([
      import("@/ui/extensions/action-board/ActionBoardTicketPopup"),
      import("@/ui/extensions/action-board/actionBoardTicketOpen"),
    ]).then(([popupMod, openMod]) => {
      if (typeof popupMod.registerTicketPopupOverlay === "function") {
        popupMod.registerTicketPopupOverlay();
      }
      ticketOpenApi = openMod;
      return openMod;
    }).catch((error) => {
      ticketPopupReadyPromise = null;
      throw error;
    });
  }
  return ticketPopupReadyPromise;
}

/**
 * Headless lookup bridge mounted inside OverlayHost so clicking a T-### chip
 * anywhere resolves the ticket and opens `ticket-popup` (or a `reference-overlay`
 * retry dialog on failure) through the single OverlayHost with zero extra portals.
 */
export function ReferenceTicketOpener() {
  useEffect(() => {
    void loadTicketOpenApi().catch(() => undefined);
  }, []);
  const { target, seq } = useSyncExternalStore(subscribe, readSnapshot, readSnapshot);
  if (target?.kind !== "ticket") return null;
  return (
    <TicketOpener
      key={`${seq}:${target.alias}`}
      seq={seq}
      alias={target.alias}
      threadRef={target.threadRef}
      board={target.board}
      from={target.from ?? null}
    />
  );
}

/**
 * Centralized OverlayHost modal component for decision, message, and ticket-error
 * reference overlays. Backdrop scrim (.lens-refoverlay-layer), Escape dismissal,
 * and trigger focus restoration are owned by OverlayHost + escapeCoordinator.
 */
export function ReferenceOverlayModal({
  overlayRef,
  overlayId,
  close,
}: OverlayRenderProps<"reference-overlay">) {
  const { target, ticketError: error } = useSyncExternalStore(subscribe, readSnapshot, readSnapshot);
  if (target?.kind === "decision") {
    return (
      <DecisionOverlay
        key={overlayRef.seq}
        alias={target.alias}
        overlayId={overlayId}
        close={close}
      />
    );
  }
  if (target?.kind === "commit") {
    return (
      <CommitOverlay
        key={overlayRef.seq}
        target={target.target}
        projectId={target.projectId ?? target.target.projectId ?? null}
        commits={target.commits}
        overlayId={overlayId}
        close={close}
      />
    );
  }
  if (target?.kind === "message") {
    return (
      <MessageOverlay
        key={overlayRef.seq}
        reference={target.reference}
        entry={target.entry}
        scope={target.scope}
        overlayId={overlayId}
        close={close}
      />
    );
  }
  if (target?.kind === "ticket" && error && error.alias === target.alias) {
    return (
      <ReferenceOverlayShell
        key={overlayRef.seq}
        label={`Ticket ${error.alias}`}
        mark={<TicketMark status={null} scope="" />}
        title={error.alias}
        source={null}
        copy={error.alias}
        overlayId={overlayId}
        close={close}
      >
        <p className="lens-refoverlay-note">
          {error.missing
            ? `No ticket ${error.alias} on this board now.`
            : `Could not load ${error.alias}. Try again.`}
        </p>
        <Button
          variant="quiet"
          size="sm"
          aria-label={`Retry ${error.alias}`}
          onClick={() => refreshReferenceData(aliasKey(error.alias))}
        >
          Retry
        </Button>
      </ReferenceOverlayShell>
    );
  }
  return null;
}

/**
 * Ticket overlay opener state machine:
 *
 * States:
 *   - `opening`    : waiting on lookup for `alias` (either outer chat click
 *                    or nested from an already-open ticket popup).
 *   - `recovering` : lookup failed, this overlay deliberately closed any prior
 *                    ticket popup and now owns retries (`expectedVersion`
 *                    updated to the popup version after close).
 *   - `retired`    : superseded or orphaned — causes zero side effects.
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

function TicketOpener({ seq, alias, threadRef, board, from }: { seq: number; alias: string; threadRef?: string; board?: boolean; from: Element | null }) {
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
  const inheritedReturnFocusRef = useRef<HTMLElement | null>(initialInheritedFocus);

  const isOriginDetached = () =>
    Boolean(originWasConnectedRef.current && from && !from.isConnected);

  const retire = useCallback(() => {
    if (phaseRef.current === "retired") return;
    phaseRef.current = "retired";
    setPhase("retired");
    closeReferenceOverlay({ restoreFocus: false });
  }, []);

  const openErrorModal = useCallback(
    (missing: boolean) => {
      ensureReferenceOverlayRegistered();
      const returnFocusTo = inheritedReturnFocusRef.current ?? triggerElRef.current;
      setTicketError({ seq, alias, missing, returnFocusTo });
      openOverlay(
        { kind: "reference-overlay", seq },
        {
          replace: true,
          returnFocusTo,
          onClose: () => {
            if (current?.kind === "ticket" && current.alias === alias) {
              setTarget(null);
            }
          },
        },
      );
    },
    [alias, seq],
  );

  // While an outer ticket lookup is still in flight (no visible modal yet), allow
  // Escape to cancel it cleanly. Once in `recovering`, OverlayHost owns Escape.
  useEffect(() => {
    if (phase !== "opening" || fromInsidePopup) return;
    return bindModalEscapeDismissal(() => closeReferenceOverlay({ restoreFocus: false }));
  }, [fromInsidePopup, phase]);

  // Subscribe to popup changes immediately so any external open/close
  // retires a stale outer, nested, or recovering ticket opener.
  useEffect(() => {
    if (phaseRef.current === "retired") {
      closeReferenceOverlay({ restoreFocus: false });
      return;
    }
    let active = true;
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
          inheritedReturnFocusRef.current = existingPopup.returnFocusTo;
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
    };

    if (ticketOpenApi) {
      attach(ticketOpenApi);
    } else {
      void loadTicketOpenApi().then(attach).catch(() => undefined);
    }
    return () => {
      active = false;
      unsubscribePopup?.();
    };
  }, [fromInsidePopup, retire]);

  useEffect(() => {
    if (phaseRef.current === "retired") return;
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
        inheritedReturnFocusRef.current = existing.returnFocusTo;
      }
      if (existing) {
        // Deliberately retire the parent/previous popup and claim the resulting
        // popup version so this error overlay owns subsequent retries.
        phaseRef.current = "recovering";
        expectedVersionRef.current = open.readTicketPopupVersion() + 1;
        open.closeTicketPopup({ restoreFocus: false });
        expectedVersionRef.current = open.readTicketPopupVersion();
      } else {
        phaseRef.current = "recovering";
        expectedVersionRef.current = open.readTicketPopupVersion();
      }
      setPhase("recovering");
      openErrorModal(state.status === "missing");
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
            outsideBoard: !board,
            initialTask: task,
            ...(threadRef ? { threadRef } : {}),
            returnFocusTo,
          },
        )
      ) {
        open.publishTicketOpenCue({ taskId: task.id, taskRef: task.ref ?? alias, target: "popup", from, surfaceId: null });
        closeReferenceOverlay({ restoreFocus: false });
      } else if (layout && railAvailable) {
        openTaskTab(layout, alias);
        closeReferenceOverlay({ restoreFocus: false });
      } else {
        phaseRef.current = "recovering";
        if (existing) {
          expectedVersionRef.current = open.readTicketPopupVersion() + 1;
          open.closeTicketPopup({ restoreFocus: false });
        }
        expectedVersionRef.current = open.readTicketPopupVersion();
        setPhase("recovering");
        openErrorModal(false);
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
          openErrorModal(state.status === "missing");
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
          openErrorModal(false);
        }
      });
    return () => {
      live = false;
    };
  }, [alias, board, from, layout, openErrorModal, railAvailable, retire, state, threadRef]);

  return null;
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

const OverlayNavigationCloseContext = createContext<() => void>(closeReferenceOverlayForNavigation);

/** The shared shell: the ticket pop-up's shape, a header with Go to source, Copy and Close. */
export function ReferenceOverlayShell({
  label,
  mark,
  title,
  source,
  copy,
  overlayId,
  close,
  children,
}: {
  label: string;
  mark: ReactNode;
  title: string;
  source: SourceTarget | null;
  copy: string;
  overlayId?: string;
  close?: (options?: CloseOverlayOptions) => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const lastInsideFocusRef = useRef<HTMLElement | null>(null);
  useOutOf(dialog, useOverlays().find((item) => item.id === overlayId)?.returnFocusTo);
  const originTicketRef = useRef<{
    version: number | null;
    taskId: string | null;
    element: Element | null;
  } | null>(null);
  const layout = useLayoutPortOptional();
  const navigation = useNavigationOptional();
  const runtime = useLensRuntimeOptional();

  const isTopModal = useCallback(
    () => (overlayId ? isTopModalLayer(overlayId) : true),
    [overlayId],
  );

  const handleClose = useCallback(() => {
    if (close) close();
    else closeReferenceOverlay();
  }, [close]);

  useEffect(() => {
    const openedTicketVersion = ticketOpenApi?.readTicketPopupVersion() ?? null;
    const activeTicketPopupEl = document.querySelector(".lens-ticket-popup");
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
    dialog.current?.focus({ preventScroll: true });
    lastInsideFocusRef.current = dialog.current;

    const onFocusIn = (event: FocusEvent) => {
      if (!isTopModal()) return;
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
      if (!isTopModal()) return;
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
    };
  }, [isTopModal]);

  const closeStackForNavigation = useCallback(() => {
    if (dialog.current) dialog.current.dataset.goesElsewhere = "";
    const origin = originTicketRef.current;
    if (origin && origin.taskId !== null) {
      const retireIfCurrent = (api: TicketOpenApi) => {
        const activePopup = api.readTicketPopup();
        if (!activePopup || activePopup.taskId !== origin.taskId) return;
        if (origin.version !== null && api.readTicketPopupVersion() !== origin.version) return;
        if (origin.version === null && origin.element && !origin.element.isConnected) return;
        api.closeTicketPopup({ restoreFocus: false });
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
    <div ref={dialog} className="lens-dialog-frame lens-refoverlay" data-size="large" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
      <header className="lens-dialog-frame-head lens-refoverlay-head">
        <h2><span className="lens-refoverlay-mark" aria-hidden="true">{mark}</span>{title}</h2>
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
        <IconButton type="button" className="lens-dialog-frame-close" variant="ghost" size="icon" aria-label="Close" title="Close (Esc)" onClick={handleClose}>
          <X className="lens-refoverlay-glyph" />
        </IconButton>
      </header>
      <div className="lens-dialog-frame-body lens-refoverlay-body">
        <OverlayNavigationCloseContext.Provider value={closeStackForNavigation}>
          <AgentLaneOpened.Provider value={closeStackForNavigation}>{children}</AgentLaneOpened.Provider>
        </OverlayNavigationCloseContext.Provider>
      </div>
    </div>
  );
}

// ---- decision --------------------------------------------------------------

const DecisionOverlayCard = lazy(() =>
  import("@/ui/extensions/projects-dashboard/ProjectNeedsYouPanel").then((module) => ({ default: module.DecisionOverlayCard })),
);
const DecisionSummary = lazy(() => loadPeekCardsModule().then((module) => ({ default: module.DecisionSummary })));

function DecisionOverlay({
  alias,
  overlayId,
  close,
}: {
  alias: string;
  overlayId?: string;
  close: (options?: CloseOverlayOptions) => void;
}) {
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
      overlayId={overlayId}
      close={close}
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
  overlayId,
  close,
}: {
  reference: Reference;
  entry: ScopedReferenceEntry;
  scope: ReferenceScope | null;
  overlayId?: string;
  close: (options?: CloseOverlayOptions) => void;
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
      overlayId={overlayId}
      close={close}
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

function openCommitSeatTarget(target: string, from?: Element | null): boolean {
  const commit = parseCommitUri(target);
  if (commit) {
    return openReferenceOverlay({
      kind: "commit",
      target: commit,
      projectId: commit.projectId ?? null,
      ...(from ? { from } : {}),
    });
  }
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(target)) return false;
  openFileInApp(target);
  return true;
}

function CommitOverlay({
  target,
  projectId,
  commits,
  overlayId,
  close,
}: {
  target: CommitLinkTarget;
  projectId: string | null;
  commits?: readonly ProjectCommit[];
  overlayId?: string;
  close?: (options?: CloseOverlayOptions) => void;
}) {
  const commitSeats = useSeatedSurfaces("commit-window");
  const effectiveProjectId = target.projectId ?? projectId ?? "";
  const seat = commitSeats[0];
  if (seat) {
    const closeFn = close ?? closeReferenceOverlay;
    return (
      <seat.Render
        params={{
          projectId: effectiveProjectId,
          target,
          ...(commits ? { commits } : {}),
          ...(overlayId ? { overlayId } : {}),
          close: closeFn,
          open: openCommitSeatTarget,
        }}
      />
    );
  }
  return (
    <PlainCommitOverlay
      target={target}
      projectId={projectId}
      commits={commits}
      overlayId={overlayId}
      close={close}
    />
  );
}

function PlainCommitOverlay({
  target,
  projectId,
  commits,
  overlayId,
  close,
}: {
  target: CommitLinkTarget;
  projectId: string | null;
  commits?: readonly ProjectCommit[];
  overlayId?: string;
  close?: (options?: CloseOverlayOptions) => void;
}) {
  const runtime = useLensRuntimeOptional();
  const effectiveProjectId = target.projectId ?? projectId ?? "";
  const multi = commits && commits.length > 1 ? commits : null;
  const [picked, setPicked] = useState<ProjectCommit | null>(() => (multi ? null : commits?.[0] ?? null));
  const activeTarget = useMemo<CommitLinkTarget>(
    () => (picked ? { projectId: effectiveProjectId || undefined, repo: picked.repo, sha: picked.oid } : target),
    [picked, effectiveProjectId, target],
  );
  const resolved = useCommitData(activeTarget, effectiveProjectId, { priority: "high" });
  const commit = picked ?? (resolved?.status === "ready" ? resolved.data : null);
  const [preview, setPreview] = useState<ProjectCommitPreview | null>(null);
  const [diffError, setDiffError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    if ((multi && !picked) || !commit || !effectiveProjectId || !runtime?.projects?.readCommit) {
      setPreview(null);
      setDiffError(false);
      return;
    }
    let live = true;
    setPreview(null);
    setDiffError(false);
    void runtime.projects
      .readCommit(effectiveProjectId, commit.resource_id, commit.oid)
      .then((result) => {
        if (live) setPreview(result);
      })
      .catch(() => {
        if (live) setDiffError(true);
      });
    return () => {
      live = false;
    };
  }, [multi, picked, commit, effectiveProjectId, runtime, retryCount]);

  if (multi && !picked) {
    return (
      <ReferenceOverlayShell
        label={`${multi.length} referenced commits`}
        mark={<CommitMark />}
        title={`${multi.length} referenced commits`}
        source={null}
        copy={multi.map((row) => row.oid).join("\n")}
        overlayId={overlayId}
        close={close}
      >
        <div className="lens-refoverlay-commit-files">
          {multi.map((row) => (
            <button
              key={row.oid}
              type="button"
              className="lens-dialog-row"
              onClick={() => setPicked(row)}
            >
              <span className="u-flex-1">{row.subject}</span>
              <code>{row.prefix}</code>
            </button>
          ))}
        </div>
      </ReferenceOverlayShell>
    );
  }

  const title = commit ? `Commit ${shortCommitLabel({ repo: commit.repo, sha: commit.oid })}` : `Commit ${shortCommitLabel(activeTarget)}`;
  const copyValue = commit ? commit.oid : formatCommitLink({ ...activeTarget, ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}) });
  const additions = preview ? preview.files.reduce((sum, file) => sum + (file.additions ?? 0), 0) : 0;
  const deletions = preview ? preview.files.reduce((sum, file) => sum + (file.deletions ?? 0), 0) : 0;

  return (
    <ReferenceOverlayShell
      label={title}
      mark={<CommitMark />}
      title={title}
      source={null}
      copy={copyValue}
      overlayId={overlayId}
      close={close}
    >
      {multi ? (
        <Button variant="quiet" size="sm" onClick={() => setPicked(null)}>
          All {multi.length} commits
        </Button>
      ) : null}
      {!effectiveProjectId ? (
        <p className="lens-refoverlay-note">
          No project context for commit {shortCommitLabel(target)}. Use a project commit link to open it anywhere.
        </p>
      ) : resolved?.status === "loading" ? (
        <div className="lens-peek-loading" aria-hidden="true" />
      ) : resolved?.status === "missing" ? (
        <p className="lens-refoverlay-note">
          Commit {shortCommitLabel(target)} was not found in this project&apos;s linked repositories.
        </p>
      ) : !commit ? (
        <div className="lens-refoverlay-commit">
          <p className="lens-refoverlay-note">Could not resolve commit {shortCommitLabel(target)}.</p>
          <Button
            variant="quiet"
            size="sm"
            onClick={() => refreshReferenceData(commitKey(effectiveProjectId, target.sha, target.repo))}
          >
            Retry
          </Button>
        </div>
      ) : (
        <div className="lens-refoverlay-commit">
          <div className="lens-refoverlay-commit-meta">
            <span>{commit.repo}</span>
            <span>{commit.date}</span>
            <code className="lens-refoverlay-commit-oid">{commit.oid}</code>
          </div>
          <h3 className="lens-refoverlay-commit-subject">{commit.subject}</h3>
          {diffError ? (
            <>
              <p className="lens-refoverlay-note" role="alert">
                Could not load changes from the linked repository.
              </p>
              <Button variant="quiet" size="sm" onClick={() => setRetryCount((n) => n + 1)}>
                Retry
              </Button>
            </>
          ) : !preview ? (
            <p className="lens-refoverlay-note" role="status">Reading changes…</p>
          ) : (
            <>
              <div className="lens-refoverlay-commit-summary">
                <span>
                  {preview.files.length} {preview.files.length === 1 ? "file" : "files"}{" "}
                  {preview.truncated ? "shown" : "changed"}
                </span>
                <span className="lens-refoverlay-commit-counts">
                  <span data-sign="+">+{additions}</span>
                  <span data-sign="-">−{deletions}</span>
                </span>
              </div>
              {preview.files.length > 0 ? (
                <div className="lens-refoverlay-commit-files">
                  {preview.files.map((file) => (
                    <div className="lens-refoverlay-commit-file" key={file.path}>
                      <span className="lens-refoverlay-commit-file-path">{file.path}</span>
                      {file.additions === null || file.deletions === null ? (
                        <small>Binary</small>
                      ) : (
                        <span className="lens-refoverlay-commit-counts">
                          <span data-sign="+">+{file.additions}</span>
                          <span data-sign="-">−{file.deletions}</span>
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              ) : null}
              {preview.diff ? (
                <pre className="lens-refoverlay-commit-diff" aria-label="Commit diff">
                  {preview.diff.split("\n").map((line, index) => (
                    <span
                      key={index}
                      data-sign={
                        line.startsWith("+") && !line.startsWith("+++")
                          ? "+"
                          : line.startsWith("-") && !line.startsWith("---")
                            ? "-"
                            : line.startsWith("@@")
                              ? "@"
                              : undefined
                      }
                    >
                      {line}
                      {"\n"}
                    </span>
                  ))}
                </pre>
              ) : null}
              <p className="lens-refoverlay-commit-foot">
                {preview.truncated ? "Showing a limited excerpt. " : ""}
                Verified in the local Git repository. Read-only preview.
              </p>
            </>
          )}
        </div>
      )}
    </ReferenceOverlayShell>
  );
}
