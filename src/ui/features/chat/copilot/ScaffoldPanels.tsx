import { useEffect, useState } from "react";
import type { AbstractAgent } from "@ag-ui/client";

// Scaffold state panels (Stage 3). Reads the agent's AG-UI state directly off the
// instance — NOT via useAgent, which does a runtime /info sync that throws for a
// self-managed agent (no runtimeUrl) and crashes the chat. We already hold the
// agent; subscribe to its events and re-read agent.state (the client applies
// STATE_SNAPSHOT/DELTA to it). Generic over the shape so any scaffold surfaces.
export function ScaffoldPanels({ agent }: { agent: AbstractAgent }) {
  const [state, setState] = useState<Record<string, unknown>>(() => readState(agent));

  useEffect(() => {
    setState(readState(agent));
    const subscription = agent.subscribe({
      onEvent() {
        setState(readState(agent));
      },
    });
    return () => subscription.unsubscribe();
  }, [agent]);

  const entries = Object.entries(state);
  if (entries.length === 0) return null;
  return (
    <div className="lens-agui-panels">
      {entries.map(([key, value]) => (
        <section key={key} className="lens-agui-panel" data-scaffold={key}>
          <header className="lens-agui-panel-title">{key}</header>
          <pre className="lens-agui-panel-body">
            {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
          </pre>
        </section>
      ))}
    </div>
  );
}

function readState(agent: AbstractAgent): Record<string, unknown> {
  const state = (agent as { state?: unknown }).state;
  return state && typeof state === "object" ? (state as Record<string, unknown>) : {};
}
