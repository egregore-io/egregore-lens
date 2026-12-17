import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import {
  acquireTerminalSession,
  retryTerminalConnection,
  subscribeTerminalConnectionVersion,
  terminalConnectionVersion,
  terminalEndpointSessionKey,
  type TerminalSessionStatus,
} from "./terminalSessionRegistry";
import type { TerminalExit } from "./provider/terminalProviderRegistry";
import { localOperatorShellSessionId } from "./localShell";
import { isShellTabShowing } from "./shellTabs";
import { useShellTabHeader } from "./shellTabHeader";
import "./terminal.css";

/**
 * Reusable terminal pane. It resolves the pane's opaque `terminalBinding.endpoint` through the
 * terminal provider registry, drives a Ghostty VT engine over the resulting connection, and is
 * independent of where the pane is mounted. A missing binding or unregistered provider renders a
 * loud error rather than a blank pane.
 */
export function TerminalPane({ pane }: { pane: WorkbenchPane }) {
  const binding = pane.terminalBinding;
  const sessionId = localOperatorShellSessionId(binding);
  const endpointKey = binding
    ? terminalEndpointSessionKey(binding.endpoint)
    : "missing-terminal-binding";
  const subscribe = useCallback((notify: () => void) =>
    subscribeTerminalConnectionVersion(endpointKey, notify), [endpointKey]);
  const getVersion = useCallback(() => terminalConnectionVersion(endpointKey), [endpointKey]);
  const version = useSyncExternalStore(subscribe, getVersion, getVersion);
  useShellTabHeader(pane);
  return <TerminalPaneView key={JSON.stringify([endpointKey, version])} pane={pane} sessionId={sessionId} />;
}

function TerminalPaneView({ pane, sessionId }: { pane: WorkbenchPane; sessionId?: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exit, setExit] = useState<TerminalExit | null>(null);
  const [status, setStatus] = useState<TerminalSessionStatus>("attaching");
  const binding = pane.terminalBinding;
  const readLayout = useLayoutPortOptional()?.getState;
  const surfaceId = pane.surfaceId ?? pane.id;
  const endpointKey = binding
    ? terminalEndpointSessionKey(binding.endpoint)
    : "missing-terminal-binding";

  useLayoutEffect(() => {
    if (!binding) {
      setError("Terminal pane is missing terminalBinding.");
      setStatus("error");
      return undefined;
    }
    if (!hostRef.current) return undefined;

    setError(null);
    setExit(null);
    setStatus("attaching");
    const session = acquireTerminalSession(binding, hostRef.current, sessionId ? {
      surfaceId,
      // The operator Shell is current only while its tab is the one shown and focused.
      isActive: () => {
        const state = readLayout?.();
        return state !== undefined && isShellTabShowing(state, surfaceId);
      },
    } : undefined);
    const unsubscribeError = session.onError(setError);
    const unsubscribeExit = session.onExit(setExit);
    const unsubscribeStatus = session.onStatus(setStatus);

    return () => {
      unsubscribeError();
      unsubscribeExit();
      unsubscribeStatus();
      session.release();
    };
  }, [endpointKey, readLayout, sessionId, surfaceId]);

  if (error) {
    return (
      <div className="terminal-pane terminal-pane-error" role="alert" title={sessionId ? `Session ID: ${sessionId}` : undefined}>
        <span className="terminal-pane-error-message">{error}</span>
        {binding ? (
          <button
            type="button"
            className="terminal-pane-retry"
            data-testid="terminal-pane-retry"
            onClick={() => retryTerminalConnection(binding.endpoint)}
          >
            Retry
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={exit ? "terminal-pane terminal-pane--exited" : "terminal-pane"}
      data-testid="terminal-pane"
      data-read-only={binding?.endpoint.writable === false || undefined}
      data-lens-session-id={sessionId}
      title={sessionId ? `Session ID: ${sessionId}` : undefined}
    >
      <div ref={hostRef} className="terminal-pane-host-slot" data-lens-terminal-input />
      {status === "attaching" && !exit ? (
        <div className="terminal-pane-attaching" data-testid="terminal-pane-attaching" role="status">
          Attaching…
        </div>
      ) : null}
      {exit ? (
        <div className="terminal-pane-exit" role="status">
          {exit.signal !== null
            ? `Shell stopped (signal ${exit.signal}).`
            : exit.exitCode === null
              ? "Shell ended."
              : `Shell exited (${exit.exitCode}).`}
        </div>
      ) : null}
    </div>
  );
}
