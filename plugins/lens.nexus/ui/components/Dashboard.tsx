// The Nexus dashboard — the surface the rail item opens (wire-locked shape:
// label-led nav tiles, registered notification sources, admin rows, wizard).
import { useEffect, useReducer } from "react";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { visibleMembers } from "../model";
import { AgentsGrid } from "./AgentsGrid";
import { StatusBanner } from "./StatusBanner";
import { Wizard } from "./Wizard";

export function makeDashboard(ui: NexusUi) {
  return function NexusDashboard({ params, updateParams }: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    useEffect(() => {
      void ui.store.refresh();
    }, []);
    const [, identityChanged] = useReducer((tick: number) => tick + 1, 0);
    useEffect(() => {
      if (snapshot.members.length > 0 && ui.maybeAdoptBusIdentity()) {
        identityChanged();
      }
    }, [snapshot.members]);

    const view = typeof params.view === "string" ? params.view : "dashboard";
    const members = visibleMembers(snapshot.members);
    const online = members.filter((m) => m.presence === "online").length;
    const sessions = new Set(members.map((m) => m.sessionId)).size;

    if (view === "agents") {
      return <AgentsView ui={ui} onBack={() => updateParams({ view: "dashboard" })} />;
    }

    return (
      <div className="nx-dash" data-testid="nexus-dashboard">
        {ui.needsFirstBoot() && <Wizard ui={ui} />}
        <StatusBanner snapshot={snapshot} onRetry={() => void ui.store.refresh()} />
        {snapshot.loading && !snapshot.status && <div className="nx-skeleton" />}
        <div className="nx-dash-cards">
          <button type="button" className="nx-card"
            onClick={() => ui.openConversation("thread", snapshot.threads[0]?.name)}>
            <span className="nx-card-label">Channels</span>
            <span className="nx-card-sub">{snapshot.threads.length}</span>
          </button>
          <button type="button" className="nx-card"
            onClick={() => updateParams({ view: "agents" })}>
            <span className="nx-card-label">Agents</span>
            <span className="nx-card-sub">
              {members.length} on the bus · {online} online
            </span>
          </button>
          <button type="button" className="nx-card"
            onClick={() => updateParams({ view: "agents" })}>
            <span className="nx-card-label">Agent sessions</span>
            <span className="nx-card-sub">{sessions}</span>
          </button>
        </div>
        <div className="nx-dash-sect">
          <h3>Notification sources</h3>
          {/* Sources land with P5 (routing/admin parity); honest empty state. */}
          <div className="nx-admin-row">
            No notification sources registered yet
            <span className="nx-soon">P5</span>
          </div>
        </div>
        <div className="nx-dash-sect">
          <h3>Admin</h3>
          <div className="nx-admin-row">Agents &amp; credentials <span className="nx-soon">later</span></div>
          <div className="nx-admin-row">Routing rules <span className="nx-soon">later</span></div>
          <div className="nx-admin-row">Sources <span className="nx-soon">later</span></div>
        </div>
      </div>
    );
  };
}

function AgentsView({ ui, onBack }: { ui: NexusUi; onBack: () => void }) {
  const snapshot = useNexusSnapshot(ui.store);
  return (
    <div className="nx-dash" data-testid="nexus-agents">
      <div className="nx-dash-sect">
        <h3>
          <button type="button" className="nx-ghostbtn" onClick={onBack}>
            ← Dashboard
          </button>
          Agents — {visibleMembers(snapshot.members).length} on the bus
        </h3>
        <AgentsGrid ui={ui} />
      </div>
    </div>
  );
}
