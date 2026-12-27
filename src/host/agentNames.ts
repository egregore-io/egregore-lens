import type { LensRow, LensStoreTransport } from "@/threads/storage/transport";

const NAMED: Record<string, { id: string; label: string }> = {
  comment_entries: { id: "author_id", label: "author_label" },
  comment_entry_recipients: { id: "agent_id", label: "label" },
};

/**
 * The names of agents, each asked for once per connection. An answer can have been kept with the agent's ID where its name
 * belongs, when Nexus could not say the name at that moment. Whoever reads it gets the name; what is stored stays.
 */
export function agentNames(ask: (agentId: string) => Promise<string | null>) {
  const known = new Map<string, Promise<string | null>>();
  function name(agentId: string) {
    let found = known.get(agentId);
    if (!found) {
      known.set(agentId, found = ask(agentId).catch(() => null));
      // Not known is asked again with the next look.
      void found.then(value => { if (value === null) known.delete(agentId); });
    }
    return found;
  }
  return {
    name,
    named(store: LensStoreTransport): LensStoreTransport {
      return {
        ...store,
        async read(request) {
          const page = await store.read(request);
          const { id, label } = NAMED[request.table] ?? {};
          if (!id || !page.rows.some(row => row[label] != null && row[label] === row[id])) return page;
          const rows = await Promise.all(page.rows.map(async (row): Promise<LensRow> =>
            row[label] != null && row[label] === row[id] && typeof row[id] === "string" && !row[id].startsWith("h_") && row.author_type !== "user"
              ? { ...row, [label]: await name(row[id]) ?? "Agent" } : row));
          return { ...page, rows };
        },
      };
    },
  };
}
