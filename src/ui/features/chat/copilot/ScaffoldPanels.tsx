import { useAgent } from "@copilotkit/react-core/v2";

// Scaffold state panels (Stage 3). Reads the agent's AG-UI state — the
// STATE_SNAPSHOT/DELTA the bus lane emits and the transport forwards — via
// useAgent, and renders each top-level state key as a panel. Generic over the
// state shape so any scaffold's state surfaces. Lives inside the provider.
export function ScaffoldPanels({ sessionId }: { sessionId: string }) {
  const { agent } = useAgent({ agentId: sessionId });
  const state = (agent?.state ?? null) as Record<string, unknown> | null;
  const entries = state && typeof state === "object" ? Object.entries(state) : [];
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
