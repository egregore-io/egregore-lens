import { useEffect, useRef, useState } from "react";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { createWtermGhosttyAdapter } from "./engine/wtermGhosttyAdapter";
import { connectTerminalEndpoint } from "./provider/terminalProviderRegistry";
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

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | null = null;

    async function connect() {
      const binding = pane.terminalBinding;
      if (!binding) {
        setError("Terminal pane is missing terminalBinding.");
        return;
      }
      if (!hostRef.current) return;

      try {
        const connection = await connectTerminalEndpoint(binding.endpoint);
        if (disposed || !hostRef.current) {
          await connection.close();
          return;
        }

        const engine = await createWtermGhosttyAdapter(hostRef.current, {
          cols: 80,
          rows: 24,
          autoResize: true,
          writable: Boolean(binding.endpoint.writable),
          onData: (data) => void connection.write(data),
          ...(binding.endpoint.resizePty === true
            ? {
                onResize: (cols: number, rows: number) =>
                  void connection.resize(cols, rows),
              }
            : {}),
          onTitle: () => undefined,
        });

        // The connection delivers already-decoded terminal bytes (the provider owns any
        // base64/wire decoding); feed them straight into the engine.
        const unsubscribe = connection.onOutput((data) => engine.write(data));
        cleanup = () => {
          unsubscribe();
          engine.dispose();
          void connection.close();
        };
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }

    void connect();
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [pane.terminalBinding]);

  if (error) {
    return (
      <div className="terminal-pane terminal-pane-error" role="alert">
        {error}
      </div>
    );
  }

  return (
    <div className="terminal-pane" data-testid="terminal-pane">
      <div ref={hostRef} className="terminal-pane-host" />
    </div>
  );
}
