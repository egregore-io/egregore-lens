// The Nexus dashboard — the surface the rail item opens (wire-locked shape:
// label-led nav tiles, registered notification sources, admin rows, wizard).
import { useEffect, useState } from "react";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { useIdentityVersion, useNexusSnapshot } from "../hooks";
import {
  harnessKind,
  shortSession,
  visibleMembers,
  type NexusAgentLaunchArgs,
  type NexusAgentLaunchResult,
} from "../model";
import { HARNESS_DESCRIPTORS, type HarnessDescriptor } from "../harnesses";
import { AgentsGrid } from "./AgentsGrid";
import { openAgentTerminal } from "../agentBrief";
import { StatusBanner } from "./StatusBanner";
import { Wizard } from "./Wizard";
import { HarnessMark, Presence } from "../shared";
import { Identicon } from "../identicon";

export function makeDashboard(ui: NexusUi) {
  return function NexusDashboard({ params, updateParams }: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    useIdentityVersion(ui); // re-render when first-boot completes
    useEffect(() => {
      void ui.store.refresh();
    }, []);

    const view = typeof params.view === "string" ? params.view : "dashboard";
    const members = visibleMembers(snapshot.members);
    const online = members.filter((m) => m.presence === "online").length;
    const sessions = new Set(members.map((m) => m.sessionId)).size;

    if (view === "agents") {
      return (
        <AgentsView
          ui={ui}
          onBack={() => updateParams({ view: "dashboard" })}
        />
      );
    }
    if (view === "harnesses") {
      return (
        <HarnessesView
          ui={ui}
          onBack={() => updateParams({ view: "dashboard" })}
          onOpen={(harness) =>
            updateParams({ view: "harness-status", harness })
          }
        />
      );
    }
    if (view === "harness-status") {
      const harness =
        typeof params.harness === "string" ? params.harness : "codex";
      return (
        <HarnessStatusView
          ui={ui}
          harness={harness}
          onBack={() => updateParams({ view: "harnesses" })}
        />
      );
    }

    return (
      <div className="nx-dash" data-testid="nexus-dashboard">
        {ui.showFirstBootWizard() && (
          <Wizard ui={ui} onDismiss={() => ui.dismissFirstBoot()} />
        )}
        <StatusBanner
          snapshot={snapshot}
          onRetry={() => void ui.store.refresh()}
        />
        {snapshot.loading && !snapshot.status && (
          <div className="nx-skeleton" />
        )}
        <div className="nx-dash-cards">
          <button
            type="button"
            className="nx-card"
            onClick={() =>
              ui.openConversation("thread", snapshot.threads[0]?.name)
            }
          >
            <span className="nx-card-label">Channels</span>
            <span className="nx-card-sub">{snapshot.threads.length}</span>
          </button>
          <button
            type="button"
            className="nx-card"
            onClick={() => updateParams({ view: "agents" })}
          >
            <span className="nx-card-label">Agents</span>
            <span className="nx-card-sub">
              {members.length} on the bus · {online} online
            </span>
          </button>
          <button
            type="button"
            className="nx-card"
            onClick={() => updateParams({ view: "agents" })}
          >
            <span className="nx-card-label">Agent sessions</span>
            <span className="nx-card-sub">{sessions}</span>
          </button>
          <button
            type="button"
            className="nx-card"
            onClick={() => updateParams({ view: "harnesses" })}
          >
            <span className="nx-card-label">Harnesses</span>
            <span className="nx-card-sub">
              Hermes · Claude · Codex · opencode
            </span>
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
          <div className="nx-admin-row">
            Agents &amp; credentials <span className="nx-soon">later</span>
          </div>
          <div className="nx-admin-row">
            Routing rules <span className="nx-soon">later</span>
          </div>
          <div className="nx-admin-row">
            Sources <span className="nx-soon">later</span>
          </div>
        </div>
      </div>
    );
  };
}

function HarnessesView({
  ui,
  onBack,
  onOpen,
}: {
  ui: NexusUi;
  onBack: () => void;
  onOpen: (harness: string) => void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const members = visibleMembers(snapshot.members);
  return (
    <div className="nx-dash" data-testid="nexus-harnesses">
      <div className="nx-dash-sect">
        <h3>
          <button type="button" className="nx-ghostbtn" onClick={onBack}>
            ← Dashboard
          </button>
          Harnesses
        </h3>
        <div className="nx-harness-grid">
          {HARNESS_DESCRIPTORS.map((descriptor) => {
            const stats = harnessStats(
              members.filter(
                (member) => harnessKind(member.agent) === descriptor.id,
              ),
            );
            return (
              <button
                type="button"
                className="nx-harness-card"
                data-nxh={descriptor.id}
                key={descriptor.id}
                onClick={() => onOpen(descriptor.id)}
              >
                <div className="nx-harness-top">
                  <span className="nx-harness-mark" data-h={descriptor.id}>
                    <HarnessMark kind={descriptor.id} />
                  </span>
                  <div className="nx-harness-copy">
                    <div className="nx-harness-name">{descriptor.name}</div>
                    <div className="nx-harness-model">{descriptor.model}</div>
                  </div>
                  <HarnessStatusLine status={stats.status} />
                </div>
                <div className="nx-harness-foot">
                  <HarnessStat value={stats.agents} label="agents" />
                  <HarnessStat value={stats.sessions} label="sessions" />
                  <HarnessStat value="—" label="reqs today" />
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function HarnessStatusView({
  ui,
  harness,
  onBack,
}: {
  ui: NexusUi;
  harness: string;
  onBack: () => void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const descriptor = descriptorFor(harness);
  const members = visibleMembers(snapshot.members).filter(
    (member) => harnessKind(member.agent) === descriptor.id,
  );
  const stats = harnessStats(members);
  return (
    <div className="nx-dash" data-testid="nexus-harness-status">
      <div className="nx-dash-sect">
        <h3>
          <button type="button" className="nx-ghostbtn" onClick={onBack}>
            ← Harnesses
          </button>
          {descriptor.name} status
        </h3>
        <div className="nx-status-hero">
          <span className="nx-harness-mark" data-h={descriptor.id}>
            <HarnessMark kind={descriptor.id} />
          </span>
          <div className="nx-status-htext">
            <h2>{descriptor.name}</h2>
            <div className="nx-harness-statusline">
              <span className={`nx-hdot nx-hdot-${stats.status}`} />
              {statusLabel(stats.status)} · <code>{descriptor.model}</code>
            </div>
            <div className="nx-status-sub">
              {stats.agents} agents · {stats.sessions} active sessions on the
              bus
            </div>
          </div>
        </div>
        <div className="nx-status-tiles">
          <StatusTile label="Requests today" value="—" />
          <StatusTile label="Tokens today" value="—" />
          <StatusTile label="Active sessions" value={stats.sessions} />
          <StatusTile label="Agents" value={stats.agents} />
        </div>
        <div className="nx-admin-row">
          Gateway usage counters are not available yet
          <span className="nx-soon">pending</span>
        </div>
      </div>
      <div className="nx-dash-sect">
        <h3>Agents on {descriptor.name}</h3>
        {members.length ? (
          members.map((member) => (
            <button
              type="button"
              className="nx-admin-row nx-admin-agent"
              key={member.agentId}
              onClick={() => ui.openAgentSession(member.name)}
            >
              <span className="nx-agent-av">
                <Identicon name={member.name} />
              </span>
              <b>{member.name}</b>
              <code>{shortSession(member.sessionId)}</code>
              <span className="nx-admin-spacer" />
              <Presence on={member.presence === "online"} />
              <span className="nx-state nx-state-active">
                {member.presence === "online" ? "active" : "idle"}
              </span>
            </button>
          ))
        ) : (
          <div className="nx-admin-row">
            No agents currently bound to this harness
            <span className="nx-soon">idle</span>
          </div>
        )}
      </div>
    </div>
  );
}

function HarnessStat({
  value,
  label,
}: {
  value: number | string;
  label: string;
}) {
  return (
    <div className="nx-harness-stat">
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

function StatusTile({
  label,
  value,
}: {
  label: string;
  value: number | string;
}) {
  return (
    <div className="nx-tile">
      <span className="nx-tile-label">{label}</span>
      <span className="nx-tile-val">{value}</span>
    </div>
  );
}

function HarnessStatusLine({ status }: { status: "good" | "idle" }) {
  return (
    <span className="nx-harness-statusline">
      <span className={`nx-hdot nx-hdot-${status}`} />
      {statusLabel(status)}
    </span>
  );
}

function harnessStats(
  members: readonly { sessionId: string; presence: string }[],
) {
  const sessions = new Set(
    members.map((member) => member.sessionId).filter(Boolean),
  ).size;
  return {
    agents: members.length,
    sessions,
    status: members.some((member) => member.presence === "online")
      ? ("good" as const)
      : ("idle" as const),
  };
}

function statusLabel(status: "good" | "idle"): string {
  return status === "good" ? "connected" : "standby";
}

function descriptorFor(harness: string): HarnessDescriptor {
  const fallback = HARNESS_DESCRIPTORS[0] as HarnessDescriptor;
  return (
    HARNESS_DESCRIPTORS.find((item) => item.id === harnessKind(harness)) ??
    fallback
  );
}

function AgentsView({ ui, onBack }: { ui: NexusUi; onBack: () => void }) {
  const snapshot = useNexusSnapshot(ui.store);
  const [kind, setKind] = useState<"claude" | "codex" | "opencode">("claude");
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function launchAgent() {
    setLaunching(true);
    setError(null);
    const body = {
      kind,
      ...(name.trim() ? { name: name.trim() } : {}),
      ...(role.trim() ? { role: role.trim() } : {}),
    } satisfies NexusAgentLaunchArgs;
    try {
      const result = await ui.ctx.backend.invoke<NexusAgentLaunchResult>(
        "agent_launch",
        body,
      );
      await ui.store.refresh();
      openAgentTerminal(ui, result.name);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      ui.ctx.fail("nexus.agent_launch", err);
    } finally {
      setLaunching(false);
    }
  }

  return (
    <div className="nx-dash" data-testid="nexus-agents">
      <div className="nx-dash-sect">
        <h3>
          <button type="button" className="nx-ghostbtn" onClick={onBack}>
            ← Dashboard
          </button>
          Agents — {visibleMembers(snapshot.members).length} on the bus
        </h3>
        <div className="nx-launch-agent">
          <label className="nx-launch-field">
            <span>Harness</span>
            <select
              aria-label="Harness"
              value={kind}
              onChange={(event) =>
                setKind(event.target.value as "claude" | "codex" | "opencode")
              }
            >
              <option value="claude">claude</option>
              <option value="codex">codex</option>
              <option value="opencode">opencode</option>
            </select>
          </label>
          <label className="nx-launch-field">
            <span>Agent name</span>
            <input
              aria-label="Agent name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="optional"
            />
          </label>
          <label className="nx-launch-field">
            <span>Role</span>
            <input
              aria-label="Role"
              value={role}
              onChange={(event) => setRole(event.target.value)}
              placeholder="optional"
            />
          </label>
          <button
            type="button"
            className="nx-ghostbtn"
            disabled={launching}
            onClick={() => void launchAgent()}
          >
            Launch agent
          </button>
        </div>
        {error ? (
          <div className="nx-error" role="alert">
            {error}
          </div>
        ) : null}
        <AgentsGrid ui={ui} />
      </div>
    </div>
  );
}
