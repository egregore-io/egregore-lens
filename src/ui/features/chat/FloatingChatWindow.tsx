import {
  useCallback,
  useEffect,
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
import { ComposerInput } from "./composer/ComposerInput";
import type { FleetChatSessionTarget } from "./fleetChatEvents";
import type { FloatingChatSurfaceTarget } from "./lastChatTarget";
import { afterEditorKeyHandled } from "@/ui/workbench/overlays/afterEditorKeyHandled";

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

function initialPositionFor(
  placement: "default" | "corner",
  compact: boolean,
): WindowPosition {
  if (placement !== "corner" || typeof window === "undefined") {
    return DEFAULT_POSITION;
  }
  const cardWidth = compact ? 416 : 496;
  const cardHeight = compact ? 512 : 640;
  const width = window.innerWidth;
  // Account for the 32px desktop titlebar above the workbench container.
  const height = Math.max(240, window.innerHeight - 32);
  return {
    x: clamp(width - cardWidth - 16, 8, Math.max(8, width - 320)),
    y: clamp(height - cardHeight - 24, 48, Math.max(48, height - 96)),
  };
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
  const dragRef = useRef<{
    origin: WindowPosition;
    pointer: WindowPosition;
  } | null>(null);
  const preMinimizeYRef = useRef<number | null>(null);

  useEffect(() => {
    setMinimized(false);
    preMinimizeYRef.current = null;
  }, [resetKey]);

  const toggleMinimized = useCallback(() => {
    setMinimized((currentlyMinimized) => {
      const nextMinimized = !currentlyMinimized;
      if (initialPlacement === "corner" && typeof window !== "undefined") {
        const workbenchHeight = Math.max(240, window.innerHeight - 32);
        if (nextMinimized) {
          setPosition((current) => {
            preMinimizeYRef.current = current.y;
            return {
              x: current.x,
              y: clamp(workbenchHeight - 64, 48, Math.max(48, workbenchHeight - 48)),
            };
          });
        } else {
          const restoredY =
            preMinimizeYRef.current ?? initialPositionFor(initialPlacement, compact).y;
          preMinimizeYRef.current = null;
          setPosition((current) => ({
            x: current.x,
            y: clamp(restoredY, 48, Math.max(48, workbenchHeight - 96)),
          }));
        }
      }
      return nextMinimized;
    });
  }, [compact, initialPlacement]);

  // Keep the floating card reachable if the window resizes while open.
  useEffect(() => {
    const handleResize = () => {
      setPosition((current) => ({
        x: clamp(current.x, 8, Math.max(8, window.innerWidth - 320)),
        y: clamp(current.y, 48, Math.max(48, window.innerHeight - 96)),
      }));
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // Escape closes the floating window. This is a floating overlay (not routed
  // through OverlayHost), so it owns its own listener. Register in the CAPTURE
  // phase so this listener always runs before the coordinator's bubble-phase
  // listener, regardless of registration order. stopImmediatePropagation then
  // prevents any remaining capture AND the subsequent bubble listeners from
  // firing, making the ordering unconditionally safe.
  //
  // Except for an Escape aimed at a Lens editor with the editor preview on
  // (§6c R4): the editor has it first (vim leaving Insert mode, Find closing,
  // a selection collapsing), and the window closes only on an Escape the
  // editor left unconsumed, which is then consumed so the takeover exit does
  // not also act on it.
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      if (afterEditorKeyHandled(event, onClose)) return;
      event.stopImmediatePropagation();
      event.preventDefault();
      onClose();
    }
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose]);

  const beginDrag = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (maximized) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = {
        origin: position,
        pointer: { x: event.clientX, y: event.clientY },
      };
    },
    [maximized, position],
  );

  const drag = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    const active = dragRef.current;
    if (!active) return;
    preMinimizeYRef.current = null;
    const width = window.innerWidth;
    const height = window.innerHeight;
    setPosition({
      x: clamp(active.origin.x + event.clientX - active.pointer.x, 8, width - 320),
      y: clamp(active.origin.y + event.clientY - active.pointer.y, 48, height - 96),
    });
  }, []);

  const endDrag = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragRef.current = null;
  }, []);

  return {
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
        >
          <GripHorizontal className="lens-chat-shell-icon-sm" />
        </button>
        <span className="lens-chat-shell-status-dot" data-tone="ready" />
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
  const conciergeWikiMarkdown = useConciergeWikiMarkdown(
    active.kind === "concierge" ? active.projectId : null,
  );
  const contract = useEgregoreSessionChatPane({
    binding: {
      resolverId: "egregore.session",
      target: { sessionId: active.id },
    },
    paneId: `floating-chat:${active.id}`,
    title: active.title,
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
          className="lens-chat-shell-status-dot"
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
                  <div className="lens-floating-chat-composer lens-floating-composer u-relative">
                    <ComposerInput placeholder="Send to this session" slim />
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
