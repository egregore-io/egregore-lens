// Every MCP of this computer in one list: those Nexus gives to all agents, and those an agent
// starts for itself. Read when the page opens, when Nexus says something changed, and after a change here.
import { humanProviderName } from "@/lib/humanLabels";
import { useCallback, useEffect, useMemo } from "react";
import type { RoleAgentConfigLibraryResult, RoleAgentConfigReadResult } from "@/stores/roles";
import { createMcpGrantsClient, formatMcpGrantsError, subscribeMcpHubChanged, type McpGrantGlobalResponse, type McpGrantListResponse } from "../mcpGrantsApi";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import { usePeople, useShelf, type Shelf } from "./useShelf";
import { place, spoken, whoInPlaces, type Exception, type People, type Who } from "./whoHas";

export type Ability = Readonly<{ name: string; says?: string; on: boolean; turn?: (on: boolean) => Promise<unknown> }>;
export type Mcp = Readonly<{
  id: string;
  name: string;
  says: string;
  who: Who;
  can: readonly Ability[];
  /** `unknown` while Nexus, which would know, is not connected. */
  state: "works" | "silent" | "unknown";
  /** What Lens knows about that state. */
  stateSays: string;
  from: Readonly<{ label: string; value: string }>;
  neededBy: readonly string[];
  /** Nexus gives it to the agents, and keeps who changed what. */
  shared: boolean;
  remove?: () => Promise<unknown>;
  /** Asks it now, whatever it said a moment ago. */
  ask?: () => Promise<unknown>;
}>;

/** One line about those that come with Lens and Nexus; an MCP brings none itself. */
const SAYS: Readonly<Record<string, string>> = {
  nexus_bus: "Lets agents write to each other and to you.",
  action_board: "Lets agents work with your tickets.",
  browser: "Opens web pages, clicks and takes pictures.",
  music: "Finds and plays music.",
};
/** Nexus writes "action_board" where a skill writes "action-board". */
export const sameMcp = (a: string, b: string) => plain(a) === plain(b);
const plain = (id: string) => id.trim().toLowerCase().replace(/-/g, "_");
const count = (n: number) => (n === 1 ? "One thing it can do." : n ? `${n} things it can do.` : "It has not said what it can do.");

export type McpSources = Readonly<{ hub: McpGrantGlobalResponse | null; grants: McpGrantListResponse | null; library: RoleAgentConfigLibraryResult; config: RoleAgentConfigReadResult | null }>;
export type McpWrites = Readonly<{
  everyone: (target: string, on: boolean) => Promise<unknown>;
  agent: (agentId: string, target: string, on: boolean | null) => Promise<unknown>;
  ask: (name: string) => Promise<unknown>;
  /** Null takes the entry away. */
  scope: (scope: string, name: string, entry: Readonly<{ enabled: boolean; spec?: unknown }> | null) => Promise<unknown>;
}>;

export function readMcps({ hub, grants, library, config }: McpSources, people: People, write: McpWrites): Mcp[] {
  const { agents, names } = people;
  const needing = (id: string) => library.skills.filter((skill) => skill.requiredMcpServers.some((server) => sameMcp(server, id))).map((skill) => skill.name);
  const byDefault = (hub?.defaultPolicy ?? "").startsWith("allow");
  const shared = library.hubProviders.map((known): Mcp => {
    const row = hub?.providers.find((provider) => provider.providerId === known.id);
    const describe = new Map(known.tools.map((tool) => [tool.name, tool.description]));
    const online = row?.online ?? known.connected;
    const word = (agentId: string) => (grants?.grants.find((grant) => grant.agentId === agentId && grant.target === known.id)
      ?? grants?.grants.find((grant) => grant.agentId === agentId && grant.target === "*"))?.effect;
    const all = Boolean(row?.enabled) && byDefault;
    const only = row?.enabled ? (grants?.grants ?? []).filter((grant) => grant.target === known.id && (grant.effect === "allow") !== byDefault).map((grant): Exception => ({
      id: grant.agentId, place: place("agent", grant.agentName || names.agent(grant.agentId)), on: grant.effect === "allow",
      turn: (on) => write.agent(grant.agentId, known.id, on), drop: () => write.agent(grant.agentId, known.id, null),
    })) : [];
    const tools = row ? row.tools.map((tool): Ability => ({
      name: spoken(tool.toolId), says: describe.get(tool.toolId), on: tool.enabled, turn: known.locked ? undefined : (on) => write.everyone(`${known.id}/${tool.toolId}`, on),
    })) : known.tools.map((tool): Ability => ({ name: spoken(tool.name), says: tool.description, on: true }));
    return {
      id: `shared:${known.id}`, name: known.locked ? "Nexus" : humanProviderName(row?.displayName || known.label, known.id), says: SAYS[plain(known.id)] ?? count(tools.length), shared: true,
      can: tools, ...(!hub ? { state: "unknown", stateSays: "Lens is not connected to Nexus." } as const
        : online ? { state: "works", stateSays: "It is connected to Nexus." } as const : { state: "silent", stateSays: "It is not connected to Nexus right now." } as const),
      from: { label: "Comes with", value: row?.pluginDisplayName || (known.locked ? "Nexus" : "This computer") }, neededBy: needing(known.id),
      who: known.locked ? { fixed: "Every agent has this one. Without it they can’t write to you.", all: true, only: [], has: agents, counts: "", others: [] } : {
        all, only, counts: "A change counts at once.",
        turnAll: row && byDefault ? (on) => write.everyone(known.id, on) : undefined,
        why: !row ? "Nexus does not say right now who may use it." : !byDefault ? "Nexus gives nothing to anybody by itself." : !row.enabled ? "Off here counts before anything else." : undefined,
        has: row?.enabled ? agents.filter(({ agentId }) => (word(agentId) ?? (byDefault ? "allow" : "deny")) === "allow") : [],
        others: row?.enabled ? agents.filter(({ agentId }) => !only.some((one) => one.id === agentId)).map((agent) => ({
          id: agent.agentId, place: place("agent", agent.name), add: () => write.agent(agent.agentId, known.id, !byDefault),
        })) : [],
      },
    };
  });

  const own = library.customMcpServers.filter((server) => !server.locked).map((server): Mcp => {
    const { name } = server;
    const kept = Object.fromEntries(Object.entries(config?.scopes ?? {}).flatMap(([scope, layer]) => {
      const entry = layer.mcpServers?.[name];
      return entry ? [[scope, { enabled: entry.enabled, what: entry.spec }]] : [];
    }));
    const elsewhere = server.definedInScopes.filter((scope) => !kept[scope]);
    const tools = server.tools ?? [];
    return {
      id: `own:${name}`, name, says: SAYS[plain(name)] ?? count(tools.length), shared: false,
      can: tools.map((tool) => ({ name: spoken(tool.name), says: tool.description, on: true })),
      state: tools.length ? "works" : "silent", stateSays: tools.length ? "It answered when Lens asked it in the last minutes." : "It gave no answer when Lens asked it.",
      from: server.type === "http" ? { label: "Address", value: server.summary } : { label: "Command", value: server.summary }, neededBy: needing(name),
      ask: () => write.ask(name),
      remove: config && !elsewhere.length ? async () => { for (const scope of Object.keys(kept)) await write.scope(scope, name, null); } : undefined,
      who: whoInPlaces({
        kept, elsewhere, config, people, why: Object.values(kept).some(({ what }) => what) ? undefined : "It is set up in a project’s roles.",
        write: (scope, entry) => write.scope(scope, name, entry && { enabled: entry.enabled !== false, ...(entry.what ? { spec: entry.what } : {}) }),
      }),
    };
  });
  return [...shared, ...own].sort((a, b) => a.name.localeCompare(b.name));
}

export type McpShelf = Omit<Shelf<McpSources>, "sources"> & Readonly<{ mcps: readonly Mcp[] | null }>;

export function useMcpShelf(ui: NexusUi): McpShelf {
  const { status } = useNexusSnapshot(ui.store);
  const gatewayUrl = status?.connected ? status.gatewayUrl ?? null : null;
  const generation = status?.sourceGeneration ?? null;
  const people = usePeople(ui);
  const { backend } = ui.ctx;
  const client = useMemo(() => createMcpGrantsClient(backend, { expectedGatewayUrl: gatewayUrl, expectedSourceGeneration: generation }), [backend, gatewayUrl, generation]);
  const at = useMemo(() => ({ harness: "claude", ...(gatewayUrl ? { expectedGatewayUrl: gatewayUrl } : {}) }), [gatewayUrl]);
  const load = useCallback(async (): Promise<McpSources> => {
    const [library, config, hub, grants] = await Promise.all([
      backend.invoke<RoleAgentConfigLibraryResult>("agent_config_library", at),
      backend.invoke<RoleAgentConfigReadResult>("agent_config_read", at).catch(() => null),
      gatewayUrl ? client.global().catch(() => null) : null,
      gatewayUrl ? client.list().catch(() => null) : null,
    ]);
    return { library, config, hub, grants };
  }, [at, backend, client, gatewayUrl]);
  const { sources, ...shelf } = useShelf(load, "Lens can’t read the MCPs of this computer right now.", formatMcpGrantsError);
  const { again } = shelf;
  useEffect(() => subscribeMcpHubChanged(() => void again()), [again]);
  const mcps = useMemo(() => sources && readMcps(sources, people, {
    everyone: (target, enabled) => client.setGlobal({ target, enabled }),
    agent: (agent, target, on) => on === null ? client.reset({ agent, target }) : on ? client.grant({ agent, target }) : client.revoke({ agent, target }),
    ask: (askAgain) => backend.invoke("agent_config_library", { ...at, askAgain }),
    scope: (scope, name, entry) => backend.invoke("agent_config_set_scope", { scope, mcpServers: { [name]: entry } }),
  }), [at, sources, people, client, backend]);
  return { mcps, ...shelf };
}
