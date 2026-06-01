import type { AgentMeta } from "@/ports";

export function UsedByAgentsSection({
  agents,
}: {
  agents: AgentMeta[];
}) {
  return (
    <section className="overflow-hidden rounded-lg border bg-card">
      <div className="grid gap-3 px-4 py-3 lg:grid-cols-[minmax(0,1fr)_minmax(220px,320px)] lg:items-start">
        <div className="min-w-0">
          <h2 className="text-sm font-medium">Used by agents</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Agents reference this profile and inherit changes without copying profile settings.
          </p>
        </div>
        <div className="min-w-0">
          {agents.length === 0 ? (
            <div className="rounded-md border bg-background/40 px-3 py-2 text-sm text-muted-foreground">
              No agents reference this profile.
            </div>
          ) : (
            <div className="space-y-2">
              {agents.map((agent) => (
                <div
                  key={agent.id}
                  className="flex items-center justify-between gap-3 rounded-md border bg-background/40 px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">
                      {agent.name}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {agent.description || agent.id}
                    </div>
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground">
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
