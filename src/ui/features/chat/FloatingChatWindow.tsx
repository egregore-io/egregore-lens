import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import {
  ArrowUpRight,
  GripHorizontal,
  Maximize2,
  MessageSquare,
  Minimize2,
  Minus,
  PanelLeft,
  PanelRight,
  Square,
  X,
} from "lucide-react";
import { IconButton, Spinner } from "@/ui/design/primitives";
import { useLensRuntime } from "@/runtime";
import type { SessionMeta } from "@/ports";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { useEgregoreSessionChatPane } from "@/stores/session/chatPanes/useEgregoreSessionChatPane";
import { useConciergeWikiMarkdown } from "./conciergeWikiLinks";
import { ChatPanel } from "./ChatPanel";
import { AuxiliaryChatBar } from "./composer/AuxiliaryChatBar";
import { ComposerInput } from "./composer/ComposerInput";
import type { FleetChatSessionTarget } from "./fleetChatEvents";
import type { FloatingChatSurfaceTarget } from "./lastChatTarget";
import { peekTopModalOverlay } from "@/stores/workbench/overlays/overlayStore";
import {
  hasActiveEscapeCoordinator,
  hasRegisteredModalEscapeDismissal,
  registerFloatingEscapeDismissal,
} from "@/ui/workbench/overlays/escapeCoordinator";
import { setFloatingDragActive } from "@/ui/workbench/routing/panelDragSignals";

type FloatingChatWindowProps =
  | {
      target: FleetChatSessionTarget;
      surfaceTarget?: undefined;
      renderSurface?: undefined;
      compact?: boolean;
      initialPlacement?: "default" | "corner";
      onClose: () => void;
      onDockRight: (target: FleetChatSessionTarget) => void;
      onPromote: (target: FleetChatSessionTarget) => void;
    }
  | {
      target?: undefined;
      surfaceTarget: FloatingChatSurfaceTarget;
      renderSurface: (surface: SurfaceInstance) => ReactNode;
      compact?: boolean;
      initialPlacement?: "default" | "corner";
      onClose: () => void;
      onDockRight: (target: FloatingChatSurfaceTarget) => void;
      onPromote: (target: FloatingChatSurfaceTarget) => void;
    };

type WindowPosition = {
  x: number;
  y: number;
};

const DEFAULT_POSITION: WindowPosition = { x: 28, y: 82 };
const TITLEBAR_OFFSET_PX = 32;
const VIEWPORT_MARGIN_PX = 8;
const CORNER_MARGIN_PX = 16;
const MIN_TOP_PX = 48;
const MINIMIZED_HEIGHT_FALLBACK_PX = 52;

function rootFontSizePx(): number {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return 16;
  }
  const parsed = Number.parseFloat(
    window.getComputedStyle(document.documentElement).fontSize,
  );
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 16;
}

function estimatedCardDimensions(compact: boolean, minimized: boolean): {
  width: number;
  height: number;
} {
  const rem = rootFontSizePx();
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const maxWidth = Math.max(240, vw - 1.5 * rem);
  if (minimized) {
    return {
      width: Math.min(23 * rem, maxWidth),
      height: MINIMIZED_HEIGHT_FALLBACK_PX,
    };
  }
  const maxHeight = Math.max(160, vh - 7 * rem);
  return {
    width: Math.min((compact ? 26 : 31) * rem, maxWidth),
    height: Math.min((compact ? 32 : 40) * rem, maxHeight),
  };
}

function measuredCardDimensions(
  node: HTMLDivElement | null,
  compact: boolean,
  minimized: boolean,
): { width: number; height: number } {
  const estimated = estimatedCardDimensions(compact, minimized);
  if (!node) return estimated;
  const rect = node.getBoundingClientRect();
  return {
    width: rect.width > 0 ? rect.width : estimated.width,
    height: rect.height > 0 ? rect.height : estimated.height,
  };
}

function clampPositionToViewport(
  pos: WindowPosition,
  dims: { width: number; height: number },
): WindowPosition {
  if (typeof window === "undefined") return pos;
  const vw = window.innerWidth;
  const workbenchHeight = Math.max(240, window.innerHeight - TITLEBAR_OFFSET_PX);
  const maxX = Math.max(VIEWPORT_MARGIN_PX, vw - dims.width - VIEWPORT_MARGIN_PX);
  const maxY = Math.max(
    MIN_TOP_PX,
    workbenchHeight - dims.height - VIEWPORT_MARGIN_PX,
  );
  return {
    x: clamp(pos.x, VIEWPORT_MARGIN_PX, maxX),
    y: clamp(pos.y, MIN_TOP_PX, maxY),
  };
}

function cornerPositionFor(dims: { width: number; height: number }): WindowPosition {
  if (typeof window === "undefined") return DEFAULT_POSITION;
  const vw = window.innerWidth;
  const workbenchHeight = Math.max(240, window.innerHeight - TITLEBAR_OFFSET_PX);
  return clampPositionToViewport(
    {
      x: vw - dims.width - CORNER_MARGIN_PX,
      y: workbenchHeight - dims.height - CORNER_MARGIN_PX,
    },
    dims,
  );
}

function initialPositionFor(
  placement: "default" | "corner",
  compact: boolean,
): WindowPosition {
  if (placement !== "corner" || typeof window === "undefined") {
    return DEFAULT_POSITION;
  }
  return cornerPositionFor(estimatedCardDimensions(compact, false));
}

export function FloatingChatWindow(props: FloatingChatWindowProps) {
  if (props.surfaceTarget) {
    return (
      <FloatingSurfaceChatWindow
        surfaceTarget={props.surfaceTarget}
        renderSurface={props.renderSurface}
        compact={props.compact ?? true}
        initialPlacement={props.initialPlacement ?? "corner"}
        onClose={props.onClose}
        onDockRight={props.onDockRight}
        onPromote={props.onPromote}
      />
    );
  }
  return (
    <FloatingSessionChatWindow
      target={props.target}
      compact={props.compact ?? props.target.kind === "last-chat"}
      initialPlacement={
        props.initialPlacement ??
        (props.target.kind === "last-chat" ? "corner" : "default")
      }
      onClose={props.onClose}
      onDockRight={props.onDockRight}
      onPromote={props.onPromote}
    />
  );
}

function useFloatingWindowShellState(args: {
  resetKey: string;
  compact: boolean;
  initialPlacement: "default" | "corner";
  onClose: () => void;
}) {
  const { resetKey, compact, initialPlacement, onClose } = args;
  const [minimized, setMinimized] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [position, setPosition] = useState<WindowPosition>(() =>
    initialPositionFor(initialPlacement, compact),
  );
  const windowRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    origin: WindowPosition;
    pointer: WindowPosition;
    lastPointer: WindowPosition;
    dims: { width: number; height: number };
    moved: boolean;
    rafId: number | null;
  } | null>(null);
  const preMinimizePosRef = useRef<WindowPosition | null>(null);
  const minimizedRef = useRef(minimized);
  minimizedRef.current = minimized;

  useEffect(() => {
    return () => {
      const active = dragRef.current;
      if (!active) return;
      if (active.rafId != null) {
        window.cancelAnimationFrame(active.rafId);
      }
      if (windowRef.current) {
        windowRef.current.style.willChange = "";
      }
      setFloatingDragActive(false);
      dragRef.current = null;
    };
  }, []);

  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    setMinimized(false);
    setMaximized(false);
    preMinimizePosRef.current = null;
  }, [resetKey]);

  const toggleMinimized = useCallback(() => {
    const nextMinimized = !minimizedRef.current;
    setMinimized(nextMinimized);
    if (nextMinimized) {
      setMaximized(false);
    }
    if (initialPlacement === "corner" && typeof window !== "undefined") {
      if (nextMinimized) {
        const minDims = estimatedCardDimensions(compact, true);
        setPosition((current) => {
          preMinimizePosRef.current = current;
          return cornerPositionFor(minDims);
        });
      } else {
        const expandedDims = estimatedCardDimensions(compact, false);
        const restored =
          preMinimizePosRef.current ?? cornerPositionFor(expandedDims);
        preMinimizePosRef.current = null;
        setPosition(clampPositionToViewport(restored, expandedDims));
      }
    }
  }, [compact, initialPlacement]);

  // Keep the full floating card reachable when the window resizes while open.
  useEffect(() => {
    const handleResize = () => {
      const dims = measuredCardDimensions(
        windowRef.current,
        compact,
        minimizedRef.current,
      );
      setPosition((current) => clampPositionToViewport(current, dims));
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [compact]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Escape closes the floating window through the shared Escape coordinator
  // (after DOM/Radix/editor defaultPrevented handlers, OverlayHost modal
  // overlays, and registered portaled modal dialogs, and before
  // takeover/exclusive exits). When mounted standalone without
  // OverlayHost/buildEscapeCoordinator (e.g. isolated tests), a bubble-phase
  // fallback preserves the same defaultPrevented/overlay guards.
  useEffect(() => {
    const unregister = registerFloatingEscapeDismissal(() => onCloseRef.current());
    function handleFallbackKeyDown(event: KeyboardEvent): void {
      if (hasActiveEscapeCoordinator()) return;
      if (event.key !== "Escape") return;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (peekTopModalOverlay() || hasRegisteredModalEscapeDismissal()) return;
      event.stopPropagation();
      event.preventDefault();
      onCloseRef.current();
    }
    window.addEventListener("keydown", handleFallbackKeyDown);
    return () => {
      unregister();
      window.removeEventListener("keydown", handleFallbackKeyDown);
    };
  }, []);

  const beginDrag = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (maximized || dragRef.current) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      // T-648: Measure dimensions once at drag start and drive GPU transform
      // in rAF so pointermove causes zero getComputedStyle / reflow / React renders.
      const dims = measuredCardDimensions(
        windowRef.current,
        compact,
        minimizedRef.current,
      );
      if (windowRef.current) {
        windowRef.current.style.willChange = "transform";
      }
      setFloatingDragActive(true);
      dragRef.current = {
        pointerId: event.pointerId,
        origin: position,
        pointer: { x: event.clientX, y: event.clientY },
        lastPointer: { x: event.clientX, y: event.clientY },
        dims,
        moved: false,
        rafId: null,
      };
    },
    [compact, maximized, position],
  );

  const drag = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    const active = dragRef.current;
    if (!active || event.pointerId !== active.pointerId) return;
    preMinimizePosRef.current = null;
    active.lastPointer = { x: event.clientX, y: event.clientY };
    active.moved = true;
    if (active.rafId != null) return;
    active.rafId = window.requestAnimationFrame(() => {
      const live = dragRef.current;
      if (!live) return;
      live.rafId = null;
      const next = clampPositionToViewport(
        {
          x: live.origin.x + live.lastPointer.x - live.pointer.x,
          y: live.origin.y + live.lastPointer.y - live.pointer.y,
        },
        live.dims,
      );
      if (windowRef.current) {
        windowRef.current.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`;
      }
    });
  }, []);

  const endDrag = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    const active = dragRef.current;
    if (!active || event.pointerId !== active.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (active.rafId != null) {
      window.cancelAnimationFrame(active.rafId);
      active.rafId = null;
    }
    if (windowRef.current) {
      windowRef.current.style.willChange = "";
    }
    setFloatingDragActive(false);
    dragRef.current = null;
    if (active.moved) {
      const next = clampPositionToViewport(
        {
          x: active.origin.x + active.lastPointer.x - active.pointer.x,
          y: active.origin.y + active.lastPointer.y - active.pointer.y,
        },
        active.dims,
      );
      if (windowRef.current) {
        windowRef.current.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`;
      }
      setPosition(next);
    }
  }, []);

  return {
    windowRef,
    minimized,
    setMinimized,
    toggleMinimized,
    maximized,
    setMaximized,
    position,
    beginDrag,
    drag,
    endDrag,
  };
}

function FloatingSurfaceChatWindow({
  surfaceTarget,
  renderSurface,
  compact,
  initialPlacement,
  onClose,
  onDockRight,
  onPromote,
}: {
  surfaceTarget: FloatingChatSurfaceTarget;
  renderSurface: (surface: SurfaceInstance) => ReactNode;
  compact: boolean;
  initialPlacement: "default" | "corner";
  onClose: () => void;
  onDockRight: (target: FloatingChatSurfaceTarget) => void;
  onPromote: (target: FloatingChatSurfaceTarget) => void;
}) {
  const shell = useFloatingWindowShellState({
    resetKey: surfaceTarget.key,
    compact,
    initialPlacement,
    onClose,
  });

  return (
    <div
      ref={shell.windowRef}
      className="lens-floating-chat-window"
      data-testid="floating-chat-window"
      data-compact={compact ? "true" : "false"}
      data-maximized={shell.maximized ? "true" : "false"}
      data-minimized={shell.minimized ? "true" : "false"}
      style={
        shell.maximized
          ? undefined
          : {
              transform: `translate3d(${shell.position.x}px, ${shell.position.y}px, 0)`,
            }
      }
    >
      <div className="lens-floating-chat-header">
        <button
          type="button"
          className="lens-floating-chat-drag u-center"
          aria-label="Move floating chat"
          onPointerDown={shell.beginDrag}
          onPointerMove={shell.drag}
          onPointerUp={shell.endDrag}
          onPointerCancel={shell.endDrag}
          onLostPointerCapture={shell.endDrag}
        >
          <GripHorizontal className="lens-chat-shell-icon-sm" />
        </button>
        <div className="lens-floating-chat-title u-min-w-0">
          <div className="lens-floating-chat-title-line u-row u-gap-2">
            <span className="u-truncate">{surfaceTarget.title}</span>
          </div>
          {surfaceTarget.subtitle ? (
            <div className="lens-floating-chat-subtitle u-truncate">
              {surfaceTarget.subtitle}
            </div>
          ) : null}
        </div>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          title={shell.minimized ? "Restore" : "Minimize"}
          aria-label={
            shell.minimized ? "Restore floating chat" : "Minimize floating chat"
          }
          onClick={shell.toggleMinimized}
        >
          {shell.minimized ? (
            <Square className="lens-chat-shell-icon-sm" />
          ) : (
            <Minus className="lens-chat-shell-icon-sm" />
          )}
        </IconButton>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          title={shell.maximized ? "Restore floating size" : "Maximize"}
          aria-label={
            shell.maximized
              ? "Restore floating chat size"
              : "Maximize floating chat"
          }
          onClick={() => {
            shell.setMaximized((value) => !value);
            shell.setMinimized(false);
          }}
        >
          {shell.maximized ? (
            <Minimize2 className="lens-chat-shell-icon-sm" />
          ) : (
            <Maximize2 className="lens-chat-shell-icon-sm" />
          )}
        </IconButton>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          title="Dock to right panel"
          aria-label="Dock floating chat to the right panel"
          onClick={() => onDockRight(surfaceTarget)}
        >
          <PanelRight className="lens-chat-shell-icon-sm" />
        </IconButton>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          title="Promote to main chat"
          aria-label="Promote floating chat to main chat"
          onClick={() => onPromote(surfaceTarget)}
        >
          <ArrowUpRight className="lens-chat-shell-icon-sm" />
        </IconButton>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          title="Close"
          aria-label="Close floating chat"
          onClick={onClose}
        >
          <X className="lens-chat-shell-icon-sm" />
        </IconButton>
      </div>
      {!shell.minimized ? (
        <div className="lens-floating-chat-body-row">
          <div className="lens-floating-chat-main">
            <div className="lens-floating-chat-body lens-floating-chat-surface-body">
              {renderSurface(surfaceTarget.surface)}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function FloatingSessionChatWindow({
  target,
  compact,
  initialPlacement,
  onClose,
  onDockRight,
  onPromote,
}: {
  target: FleetChatSessionTarget;
  compact: boolean;
  initialPlacement: "default" | "corner";
  onClose: () => void;
  onDockRight: (target: FleetChatSessionTarget) => void;
  onPromote: (target: FleetChatSessionTarget) => void;
}) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  // Multiplex: the window can swap between the project's sessions without
  // closing. `active` starts at the requested target and follows row clicks.
  const [active, setActive] = useState<FleetChatSessionTarget>(target);
  const shell = useFloatingWindowShellState({
    resetKey: target.id,
    compact,
    initialPlacement,
    onClose,
  });
  const sessions = useProjectChatSessions(target.projectId ?? null);
  const activeSidebarSession = useMemo(
    () => sessions.find((session) => session.id === active.id) ?? null,
    [active.id, sessions],
  );
  const conciergeWikiMarkdown = useConciergeWikiMarkdown(
    active.kind === "concierge" ? active.projectId : null,
  );
  const sessionBinding = useMemo(
    () => ({
      resolverId: "egregore.session" as const,
      target: { sessionId: active.id },
    }),
    [active.id],
  );
  const contract = useEgregoreSessionChatPane({
    binding: sessionBinding,
    paneId: `floating-chat:${active.id}`,
    title: active.title,
    initialRunning:
      activeSidebarSession?.is_running ?? Boolean(active.running),
  });

  useEffect(() => {
    setActive(target);
  }, [target]);

  const switchToSession = useCallback(
    (session: SessionMeta) => {
      setActive({
        id: session.id,
        kind: isConciergeSession(session) ? "concierge" : "fleet",
        profileName: session.profile_name ?? null,
        projectId: session.project_id ?? target.projectId ?? null,
        projectName: target.projectName ?? null,
        provider: session.provider ?? null,
        running: Boolean(session.is_running),
        title: session.title || "Untitled session",
      });
    },
    [target.projectId, target.projectName],
  );

  const status = contract.core.lifecycle.inFlight ? "running" : "ready";
  const isLastChat = active.kind === "last-chat";
  const chip = active.projectName ?? active.profileName ?? active.provider ?? "session";
  const subtitle = isLastChat
    ? active.profileName ?? active.provider ?? null
    : active.kind === "concierge"
      ? `Concierge · ${chip} · sees fleet + nerve center`
      : `Fleet · ${chip}`;
  const showSidebar =
    !shell.minimized &&
    !isLastChat &&
    sidebarOpen &&
    Boolean(target.projectId) &&
    sessions.length > 0;

  return (
    <div
      ref={shell.windowRef}
      className="lens-floating-chat-window"
      data-testid="floating-chat-window"
      data-compact={compact ? "true" : "false"}
      data-maximized={shell.maximized ? "true" : "false"}
      data-minimized={shell.minimized ? "true" : "false"}
      style={
        shell.maximized
          ? undefined
          : {
              transform: `translate3d(${shell.position.x}px, ${shell.position.y}px, 0)`,
            }
      }
    >
      <div className="lens-floating-chat-header">
        <button
          type="button"
          className="lens-floating-chat-drag u-center"
          aria-label="Move floating chat"
          onPointerDown={shell.beginDrag}
          onPointerMove={shell.drag}
          onPointerUp={shell.endDrag}
          onPointerCancel={shell.endDrag}
          onLostPointerCapture={shell.endDrag}
        >
          <GripHorizontal className="lens-chat-shell-icon-sm" />
        </button>
        {!isLastChat && target.projectId ? (
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            title={sidebarOpen ? "Hide session list" : "Show session list"}
            aria-label={sidebarOpen ? "Hide session list" : "Show session list"}
            onClick={() => setSidebarOpen((value) => !value)}
          >
            <PanelLeft className="lens-chat-shell-icon-sm" />
          </IconButton>
        ) : null}
        <span
          className="lens-chat-shell-status-dot u-shrink-0"
          data-tone={status === "running" ? "busy" : "ready"}
        />
        <div className="lens-floating-chat-title u-min-w-0">
          <div className="lens-floating-chat-title-line u-row u-gap-2">
            {active.kind === "concierge" ? (
              <MessageSquare className="lens-chat-shell-icon-sm u-shrink-0" />
            ) : null}
            <span className="u-truncate">{active.title}</span>
          </div>
          {subtitle ? (
            <div className="lens-floating-chat-subtitle u-truncate">
              {subtitle}
            </div>
          ) : null}
        </div>
        {contract.core.lifecycle.inFlight ? (
          <Spinner className="lens-running-indicator lens-chat-shell-icon-sm" />
        ) : null}
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          title={shell.minimized ? "Restore" : "Minimize"}
          aria-label={
            shell.minimized ? "Restore floating chat" : "Minimize floating chat"
          }
          onClick={shell.toggleMinimized}
        >
          {shell.minimized ? (
            <Square className="lens-chat-shell-icon-sm" />
          ) : (
            <Minus className="lens-chat-shell-icon-sm" />
          )}
        </IconButton>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          title={shell.maximized ? "Restore floating size" : "Maximize"}
          aria-label={
            shell.maximized
              ? "Restore floating chat size"
              : "Maximize floating chat"
          }
          onClick={() => {
            shell.setMaximized((value) => !value);
            shell.setMinimized(false);
          }}
        >
          {shell.maximized ? (
            <Minimize2 className="lens-chat-shell-icon-sm" />
          ) : (
            <Maximize2 className="lens-chat-shell-icon-sm" />
          )}
        </IconButton>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          title="Dock to right panel"
          aria-label="Dock floating chat to the right panel"
          onClick={() => onDockRight(active)}
        >
          <PanelRight className="lens-chat-shell-icon-sm" />
        </IconButton>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          title="Promote to main chat"
          aria-label="Promote floating chat to main chat"
          onClick={() => onPromote(active)}
        >
          <ArrowUpRight className="lens-chat-shell-icon-sm" />
        </IconButton>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          title="Close"
          aria-label="Close floating chat"
          onClick={onClose}
        >
          <X className="lens-chat-shell-icon-sm" />
        </IconButton>
      </div>
      {!shell.minimized ? (
        <div className="lens-floating-chat-body-row">
          {showSidebar ? (
            <aside className="lens-floating-chat-sessions">
              {sessions.map((session) => (
                <button
                  key={session.id}
                  type="button"
                  className="lens-floating-chat-session-row"
                  data-active={session.id === active.id ? "true" : "false"}
                  onClick={() => switchToSession(session)}
                >
                  <span
                    className="lens-chat-shell-status-dot u-shrink-0"
                    data-tone={session.is_running ? "busy" : "ready"}
                  />
                  <span className="lens-floating-chat-session-main u-min-w-0">
                    <span className="u-truncate">
                      {session.title || "Untitled session"}
                    </span>
                    <span className="lens-floating-chat-session-sub u-truncate">
                      {session.profile_name || session.provider || ""}
                    </span>
                  </span>
                </button>
              ))}
            </aside>
          ) : null}
          <div className="lens-floating-chat-main">
            <div className="lens-floating-chat-body">
              <ChatPanel
                className="lens-floating-chat-panel"
                contract={contract}
                surfaceId={`floating-window:${active.id}`}
                assistantMarkdownComponents={
                  conciergeWikiMarkdown.assistantMarkdownComponents
                }
                assistantMarkdownTransform={
                  conciergeWikiMarkdown.assistantMarkdownTransform
                }
                composer={
                  <div className="lens-floating-chat-composer-wrap">
                    <AuxiliaryChatBar
                      showWorkingState
                      className="lens-floating-chat-auxbar"
                    >
                      <div className="lens-floating-chat-composer lens-floating-composer u-relative">
                        <ComposerInput placeholder="Send to this session" slim />
                      </div>
                    </AuxiliaryChatBar>
                  </div>
                }
                footerStatus={null}
              />
            </div>
            {active.kind === "fleet" ? (
              <div className="lens-floating-chat-mux-hint">
                multiplex: pick another session on the left to swap · ↗ promotes
                this chat into a main split
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// Project sessions for the multiplex sidebar; tracks sessions_changed so new
// agents show up while the window is open.
function useProjectChatSessions(projectId: string | null): SessionMeta[] {
  const runtime = useLensRuntime();
  const [sessions, setSessions] = useState<SessionMeta[]>([]);

  const refresh = useCallback(async () => {
    if (!projectId) {
      setSessions([]);
      return;
    }
    try {
      const detail = await runtime.projects.get(projectId);
      const next = (detail.sessions ?? [])
        .filter((session) => !session.archived_at)
        .sort((a, b) => b.updated_at - a.updated_at);
      setSessions(next);
    } catch {
      setSessions([]);
    }
  }, [projectId, runtime]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    runtime.events
      .subscribe("sessions_changed", () => {
        if (!disposed) void refresh();
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unsubscribe = dispose;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [refresh, runtime]);

  return sessions;
}

function isConciergeSession(session: SessionMeta): boolean {
  return (
    session.terminal_chat_kind === "concierge" ||
    session.terminal_chat_role === "concierge" ||
    String(session.profile_id ?? "").startsWith("project-concierge:")
  );
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}
