import { useReviewedList, type PackageEntry } from "./reviewedList";
import { humanPluginName } from "@/lib/humanLabels";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { getPluginInteropManagement } from "@/plugin/interop";
import { getRegisteredPluginManifest } from "@/plugin/registerManifestPlugins";
import { trackRegistryLoading } from "@/ui/workbench/protocol";
import type { InteropDecision, InteropDecisionState, InteropManagementCatalogEntry, InteropPairDecision } from "@/plugin/interopTypes";
import {
  listRegisteredExtensions,
  registeredExtensionIsDisabled,
  registeredExtensionsRevision,
  setRegisteredExtensionDisabled,
  subscribeRegisteredExtensions,
  syncDisabledExtensions,
} from "@/stores/extensions";

type ElectronPluginRecord = {
  pluginId: string;
  enabled: boolean;
  isCore: boolean;
  status: string;
};
type ElectronPluginEnvelope<T> = { ok: true; value: T } | { ok: false; code?: string; message?: string };
type ElectronPluginsBridge = {
  list(): Promise<ElectronPluginEnvelope<ElectronPluginRecord[]>>;
  enable(pluginId: string, opts?: { enableDependencies?: boolean }): Promise<ElectronPluginEnvelope<{ plugins: ElectronPluginRecord[] }>>;
  disable(pluginId: string, opts?: { cascade?: boolean }): Promise<ElectronPluginEnvelope<{ plugins: ElectronPluginRecord[] }>>;
  onChanged?(listener: (snapshot: { plugins: ElectronPluginRecord[] }) => void): () => void;
};

function getElectronPluginsBridge(): ElectronPluginsBridge | null {
  const api = (globalThis as { lensElectron?: { plugins?: ElectronPluginsBridge } }).lensElectron?.plugins;
  return api && typeof api.list === "function" ? api : null;
}

function applyRegistryEnabledState(records: readonly ElectronPluginRecord[]): void {
  const disabled = records.filter((r) => !r.enabled && !r.isCore).map((r) => r.pluginId);
  syncDisabledExtensions(disabled);
}
import { matchesDependency, readInteropPages } from "./pluginInteropPresentation";
import { inPluginOrder, pluginWords } from "./pluginWords";

/** One thing a plugin asks of another one, or of Lens, and what was decided about it. */
export type Asked = Readonly<{
  key: string;
  name: string;
  says: string;
  state: InteropDecisionState;
  /** False when the other plugin does not have it (any more): then it can not be allowed. */
  offered: boolean;
  decide: (decision: InteropDecision) => Promise<unknown>;
}>;
export type AskedOf = Readonly<{ id: string; name: string; things: readonly Asked[] }>;
export type PluginEntry = Readonly<{
  package?: PackageEntry;
  job?: { progress?: string; error?: string };
  run?: ReturnType<typeof useReviewedList>["run"];
  id: string;
  name: string;
  say: string;
  version: string | null;
  failed: boolean;
  enabled: boolean;
  /** The plugins it asks something of. */
  asks: readonly AskedOf[];
}>;

/** Stands for Lens where a plugin asks something of Lens and not of another plugin. */
export const LENS_ITSELF = "lens";
type Loaded = Readonly<{ catalog: readonly InteropManagementCatalogEntry[]; decisions: ReadonlyMap<string, readonly InteropPairDecision[]> }>;

const providersOf = (plugin: InteropManagementCatalogEntry, catalog: readonly InteropManagementCatalogEntry[]) =>
  [...new Set(plugin.dependencies.flatMap((dependency) => dependency.pluginId !== undefined ? [dependency.pluginId]
    : catalog.filter((entry) => matchesDependency(entry, dependency)).map((entry) => entry.pluginId)))];

type Read = Readonly<{ data: Loaded | null; error: string | null; busy: boolean }>;
const NOTHING: Read = { data: null, error: null, busy: false };
/** One reading for the page and for the list in the rail. */
let state = NOTHING;
let turn = 0;
const listeners = new Set<() => void>();
const set = (next: Partial<Read>) => { state = { ...state, ...next }; for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { turn += 1; state = NOTHING; }
  };
};

let initialBridgeSynced = false;

async function read() {
  const mine = ++turn;
  const management = getPluginInteropManagement();
  const electronPlugins = getElectronPluginsBridge();
  if (electronPlugins) {
    const syncList = async () => {
      try {
        const res = await electronPlugins.list();
        if (res.ok && Array.isArray(res.value)) applyRegistryEnabledState(res.value);
      } catch {
        // Bridge unavailable (today's Nexus without the plugin): continue with local state.
      }
    };
    if (!initialBridgeSynced) {
      initialBridgeSynced = true;
      await trackRegistryLoading(syncList);
    } else {
      await syncList();
    }
  }
  try {
    const catalog = await readInteropPages((options) => management.catalog(options));
    const pairs = catalog.flatMap((plugin) => providersOf(plugin, catalog).map((provider) => [plugin.pluginId, provider] as const));
    const decisions = new Map(await Promise.all(pairs.map(async ([caller, provider]) =>
      [`${caller}>${provider}`, await readInteropPages((options) => management.decisions(caller, provider, options))] as const)));
    if (mine === turn) set({ data: { catalog, decisions }, error: null });
  } catch {
    if (mine === turn) set({ error: "Lens can’t say right now what plugins may do." });
  }
}

/** The plugins of this Lens, with what they ask and what was decided. Read when the page opens and after each decision. */
export function usePlugins(): {
  plugins: readonly PluginEntry[];
  loaded: boolean;
  error: string | null;
  busy: boolean;
  decide: (things: readonly Asked[], decision: InteropDecision) => Promise<void>;
  setEnabled: (pluginId: string, enabled: boolean) => Promise<void>;
  retry: () => void;
} {
  const management = useMemo(() => getPluginInteropManagement(), []);
  const reviewed = useReviewedList();
  const revision = useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const { data, error, busy } = useSyncExternalStore(subscribe, () => state, () => state);
  useEffect(() => { void read(); }, [revision]);
  useEffect(() => {
    const bridge = getElectronPluginsBridge();
    if (!bridge?.onChanged) return;
    return bridge.onChanged((snapshot) => {
      if (Array.isArray(snapshot?.plugins)) applyRegistryEnabledState(snapshot.plugins);
    });
  }, []);

  const plugins = useMemo(() => {
    const catalog = data?.catalog ?? [];
    const nameOf = (id: string) => pluginWords(id)?.displayName ?? humanPluginName(catalog.find((entry) => entry.pluginId === id)?.name ?? listRegisteredExtensions().find((entry) => entry.id === id)?.name, id);
    const known = new Map<string, { id: string; name: string; description: string }>();
    for (const extension of listRegisteredExtensions()) if (extension.id !== "lens.chat") known.set(extension.id, extension);
    for (const entry of catalog) if (!known.has(entry.pluginId)) known.set(entry.pluginId, { id: entry.pluginId, name: entry.name, description: getRegisteredPluginManifest(entry.pluginId)?.description ?? "" });
    known.delete("lens.ext.build-queue");
    for (const pkg of reviewed.packages) known.set(pkg.id, { id: pkg.id, name: pkg.name, description: "" });
    return inPluginOrder([...known.values()]).map(({ id, name, description }): PluginEntry => {
      const entry = catalog.find((item) => item.pluginId === id);
      const pkg = reviewed.packages.find(item => item.id === id);
      const words = pluginWords(id);
      const asks: AskedOf[] = [];
      if (entry) for (const providerId of providersOf(entry, catalog)) {
        const provider = catalog.find((item) => item.pluginId === providerId);
        const decided = data?.decisions.get(`${id}>${providerId}`) ?? [];
        const seen = new Map<string, Asked>();
        for (const dependency of entry.dependencies) {
          if (dependency.pluginId !== undefined ? dependency.pluginId !== providerId : !provider || !matchesDependency(provider, dependency)) continue;
          const { contractId, majorVersion } = dependency;
          const contract = provider?.exports.find((item) => item.contractId === contractId && item.majorVersion === majorVersion);
          for (const operation of dependency.operations) {
            const key = `${contractId}@${majorVersion}/${operation}`;
            const offered = contract?.operations.find((item) => item.id === operation);
            seen.set(key, {
              key,
              name: words?.asks?.things[operation]?.[0] ?? offered?.permission.title ?? operation,
              says: words?.asks?.things[operation]?.[1] ?? offered?.permission.description ?? dependency.reason,
              state: decided.find((item) => item.contract === contractId && item.version === majorVersion && item.operation === operation)?.decision ?? "pending",
              offered: Boolean(offered),
              decide: (decision) => management.decide({ callerPluginId: id, pluginId: providerId, contract: contractId, version: majorVersion, operations: [operation], decision }),
            });
          }
        }
        asks.push({ id: providerId, name: nameOf(providerId), things: [...seen.values()] });
      }
      if (entry && getRegisteredPluginManifest(id)?.capabilities.includes("plugins:discover")) asks.push({
        id: LENS_ITSELF, name: "Lens", things: [{
          key: "discover", name: "See which plugins there are", says: "Their names, and what they offer to each other.", state: entry.discoveryDecision, offered: true,
          decide: (decision) => management.decideDiscovery(id, decision),
        }],
      });
      return {
        id,
        name: words?.displayName ?? name,
        package: pkg,
        job: reviewed.jobs[id],
        run: reviewed.run,
        say: words?.say ?? description,
        version: pkg?.installed?.version ?? entry?.version ?? null,
        failed: entry?.status === "failed",
        enabled: pkg ? !!pkg.installed?.enabled : !registeredExtensionIsDisabled(id),
        asks,
      };
    });
  // The registry is read through its revision.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, management, revision, reviewed.packages, reviewed.jobs]);

  const setEnabled = async (pluginId: string, enabled: boolean) => {
    set({ busy: true, error: null });
    const bridge = getElectronPluginsBridge();
    if (bridge) {
      try {
        const res = enabled
          ? await bridge.enable(pluginId, { enableDependencies: true })
          : await bridge.disable(pluginId, { cascade: true });
        if (res.ok && Array.isArray(res.value?.plugins)) {
          applyRegistryEnabledState(res.value.plugins);
          set({ busy: false });
          return;
        }
        if (!res.ok && res.code === "core_plugin") {
          set({ busy: false, error: res.message ?? "Core plugins stay on." });
          return;
        }
      } catch {
        // Without the bridge, fall back to live in-memory toggle so Lens keeps working.
      }
    }
    setRegisteredExtensionDisabled(pluginId, !enabled);
    set({ busy: false });
  };

  const decide = async (things: readonly Asked[], decision: InteropDecision) => {
    set({ busy: true });
    let failed = false;
    try {
      for (const thing of things) await thing.decide(decision);
    } catch {
      failed = true;
    }
    await read();
    set({ busy: false, ...(failed ? { error: "This could not be saved. Try again." } : {}) });
  };
  return { plugins, loaded: data !== null, error: reviewed.problem || error, busy, decide, setEnabled, retry: () => { reviewed.retry(); void read(); } };
}

/** What nobody has decided yet and can be allowed. */
export const waitingIn = (asked: AskedOf) => asked.things.filter((thing) => thing.state === "pending" && thing.offered);
