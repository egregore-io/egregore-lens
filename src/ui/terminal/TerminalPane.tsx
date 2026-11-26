import { useEffect, useRef, useState } from "react";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import {
  acquireTerminalSession,
  terminalEndpointSessionKey,
} from "./terminalSessionRegistry";
import "./terminal.css";

/**
 * Reusable terminal pane. It resolves the pane's opaque `terminalBinding.endpoint` through the
 * terminal provider registry, drives a Ghostty VT engine over the resulting connection, and is
 * independent of where the pane is mounted. A missing binding or unregistered provider renders a
 * loud error rather than a blank pane.
 */
export function TerminalPane({ pane }: { pane: WorkbenchPane }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const binding = pane.terminalBinding;
  const endpointKey = binding
    ? terminalEndpointSessionKey(binding.endpoint)
    : "missing-terminal-binding";

  useEffect(() => {
    if (!binding) {
      setError("Terminal pane is missing terminalBinding.");
      return undefined;
    }
    if (!hostRef.current) return undefined;

    setError(null);
    const session = acquireTerminalSession(binding, hostRef.current);
    const unsubscribeError = session.onError(setError);

    return () => {
      unsubscribeError();
      session.release();
    };
  }, [endpointKey]);

  if (error) {
    return (
      <div className="terminal-pane terminal-pane-error" role="alert">
        {error}
      </div>
    );
  }

  return (
    <div className="terminal-pane" data-testid="terminal-pane">
      <div ref={hostRef} className="terminal-pane-host-slot" data-lens-terminal-input />
    </div>
  );
}
