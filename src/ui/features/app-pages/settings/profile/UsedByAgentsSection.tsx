import type { AgentMeta } from "@/ports";
import { EmptyState } from "@/ui/design/patterns";

export function UsedByAgentsSection({
  agents,
}: {
  agents: AgentMeta[];
}) {
  return (
    <section className="lens-settings-section">
      <div className="lens-profile-agents-grid">
        <div className="u-min-w-0">
          <h2 className="lens-settings-section-title">Used by agents</h2>
          <p className="lens-settings-section-hint">
            Agents reference this profile and inherit changes without copying profile settings.
          </p>
        </div>
        <div className="u-min-w-0">
          {agents.length === 0 ? (
            <EmptyState
              className="lens-profile-agents-empty"
              body="No agents reference this profile."
            />
          ) : (
            <div className="lens-profile-agents-list">
              {agents.map((agent) => (
                <div
                  key={agent.id}
                  className="lens-profile-agent-item"
                >
                  <div className="u-min-w-0">
                    <div className="lens-profile-agent-name">
                      {agent.name}
                    </div>
                    <div className="lens-profile-agent-desc">
                      {agent.description || agent.id}
                    </div>
                  </div>
                  <span className="lens-profile-agent-status">
                    {agent.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
