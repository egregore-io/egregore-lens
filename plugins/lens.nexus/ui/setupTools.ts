// The skills and tools a new agent can have, per program and project. One copy for the window:
// read when the first one asks, dropped when the tools of Nexus change.
import { humanProviderName } from "@/lib/humanLabels";
import { useCallback, useSyncExternalStore } from "react";
import type { RoleAgentConfigLibraryResult, RoleAgentConfigReadResult } from "@/stores/roles";
import { subscribeMcpHubChanged, type McpGrantGlobalResponse } from "./mcpGrantsApi";
import type { LaunchableHarness } from "./model";
import type { NexusUi } from "./runtime";

/** `hub`: shared by all agents and given by Nexus. `server`: started for this agent alone. */
export type SetupToolKind = "skill" | "server" | "hub";
export type SetupTool = Readonly<{
  /** Unique over the three kinds. */
  id: string;
  kind: SetupToolKind;
  name: string;
  note: string;
  /** What a new agent gets when nobody chooses. */
  given: boolean;
  /** Cannot be switched; the reason is said. */
  fixed?: string;
}>;
/** Undefined while it is read, null when it could not be read. */
export type SetupTools = readonly SetupTool[] | null | undefined;
export type SetupToolsFor = Readonly<{ source: string; kind: LaunchableHarness; project: string; folder: string }>;

export const toolId = (kind: SetupToolKind, name: string) => `${kind}:${name}`;

type Shelf = {
  read: Map<string, SetupTools>;
  /** The last list of each program: another project or folder rarely changes much of it. */
  last: Map<string, SetupTools>;
  listeners: Set<() => void>;
  stop?: () => void;
};
const shelves = new WeakMap<NexusUi, Shelf>();

export function readSetupTools(
  library: RoleAgentConfigLibraryResult,
  config: RoleAgentConfigReadResult | null,
  hub: McpGrantGlobalResponse | null,
): SetupTool[] {
  const launch = config?.effective?.launchConfig as {
    skills?: { name: string }[]; mcpServers?: Record<string, unknown>;
  } | null | undefined;
  const skills = new Set((launch?.skills ?? []).map(skill => skill.name));
  const everyone = "Every agent has this";
  return [
    ...(library.skills ?? []).map((skill): SetupTool => ({
      id: toolId("skill", skill.name), kind: "skill", name: skill.name, note: skill.description,
      given: skill.locked || skills.has(skill.name), ...(skill.locked && { fixed: everyone }),
    })),
    ...(library.customMcpServers ?? []).filter(server => !server.locked).map((server): SetupTool => ({
      id: toolId("server", server.name), kind: "server", name: server.name, note: "A tool of its own",
      given: Object.hasOwn(launch?.mcpServers ?? {}, server.name),
    })),
    // The bus itself is among the skills already, and no one can take it away.
    ...(hub?.providers ?? []).filter(row => !(library.hubProviders ?? []).some(known => known.id === row.providerId && known.locked))
      .map((row): SetupTool => ({
        id: toolId("hub", row.providerId), kind: "hub", name: humanProviderName(row.displayName, row.providerId),
        note: row.online ? "Shared by your agents" : "Shared by your agents, not running now",
        given: row.enabled && hub!.defaultPolicy.startsWith("allow"),
        ...(!row.enabled && { fixed: "Turned off for every agent" }),
      })),
  ];
}

function shelfOf(ui: NexusUi): Shelf {
  let shelf = shelves.get(ui);
  if (!shelf) shelves.set(ui, shelf = { read: new Map(), last: new Map(), listeners: new Set() });
  return shelf;
}

function load(ui: NexusUi, shelf: Shelf, key: string, { source, kind, project, folder }: SetupToolsFor) {
  if (shelf.read.has(key)) return;
  shelf.read.set(key, undefined);
  const where = { harness: kind, ...(project && { project }), ...(folder && { cwd: folder }) };
  const { backend } = ui.ctx;
  const read = shelf.read;
  void Promise.all([
    backend.invoke<RoleAgentConfigLibraryResult>("agent_config_library", where),
    backend.invoke<RoleAgentConfigReadResult>("agent_config_read", where).catch(() => null),
    ui.isLocalBridgeMcpGrantsReadReady?.()
      ? ui.bridgeMcpGrants.global().catch(() => null)
      : ui.shouldBlockGatewayMcpGrantsFallback?.()
        ? Promise.resolve(null)
        : backend.invoke<McpGrantGlobalResponse>("mcp_grants_global", {}).catch(() => null),
  ]).then(([library, config, hub]) => library ? readSetupTools(library, config, hub) : null, () => null).then(tools => {
    if (shelf.read !== read) return;
    read.set(key, tools);
    if (tools) shelf.last.set(source + kind, tools);
    for (const tell of shelf.listeners) tell();
  });
}

/** Read only while somebody looks (`wanted` is not null). */
export function useSetupTools(ui: NexusUi, wanted: SetupToolsFor | null): SetupTools {
  const key = wanted ? JSON.stringify([wanted.source, wanted.kind, wanted.project, wanted.folder]) : "";
  const subscribe = useCallback((tell: () => void) => {
    if (!key) return () => {};
    const [source, kind, project, folder] = JSON.parse(key) as [string, LaunchableHarness, string, string];
    const shelf = shelfOf(ui);
    const read = () => load(ui, shelf, key, { source, kind, project, folder });
    const changed = () => { read(); tell(); };
    shelf.listeners.add(changed);
    shelf.stop ??= subscribeMcpHubChanged(() => {
      shelf.read = new Map();
      for (const listener of shelf.listeners) listener();
    });
    // What could not be read is asked for again when the card is opened again.
    if (shelf.read.get(key) === null) shelf.read.delete(key);
    read();
    return () => {
      shelf.listeners.delete(changed);
      // Another project asks again in the same moment. When nobody does, nobody listens for
      // changes either, and the next one who looks reads anew.
      queueMicrotask(() => {
        if (shelf.listeners.size) return;
        shelf.stop?.();
        shelf.stop = undefined;
        shelf.read = new Map();
        shelf.last = new Map();
      });
    };
  }, [ui, key]);
  const last = wanted ? wanted.source + wanted.kind : "";
  return useSyncExternalStore(subscribe, () => {
    const { read, last: before } = shelfOf(ui);
    return !key ? undefined : read.get(key) !== undefined ? read.get(key) : before.get(last);
  }, () => undefined);
}
