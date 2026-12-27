import type { PluginManifest } from "@/plugin/manifest";
import { isCoreModuleId } from "../../stores/extensions/coreModules";

export interface PluginInteropDependencySummary {
  readonly pluginId: string;
  readonly contractId: string;
  readonly majorVersion: number;
  readonly required: boolean;
  readonly operations: readonly string[];
}

export interface PluginRequirements {
  readonly kernel: string | null;
  readonly requiredPlugins: readonly string[];
  readonly optionalPlugins: readonly string[];
  readonly capabilities: readonly string[];
  readonly uses: readonly string[];
  readonly interopDependencies: readonly PluginInteropDependencySummary[];
  readonly laneUses: readonly string[];
  readonly backendKind: string | null;
  readonly hasSidecars: boolean;
}

export interface PluginProvides {
  readonly surfaces: readonly string[];
  readonly commands: readonly string[];
  readonly agentTools: readonly string[];
  readonly interopContracts: readonly string[];
  readonly dataExports: readonly string[];
  readonly lanes: readonly string[];
}

export type PluginEffectiveStatus = "ready" | "disabled" | "blocked" | "error";

export interface UnmetPluginDependency {
  readonly pluginId: string;
  readonly reason: "missing" | "disabled" | "error" | "blocked" | "cycle";
  readonly required: boolean;
}

export interface StoredPluginRecord {
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  readonly description: string | null;
  readonly namespace: string;
  readonly folder: string;
  readonly isCore: boolean;
  readonly enabled: boolean;
  readonly manifest: PluginManifest | null;
  readonly requirements: PluginRequirements;
  readonly provides: PluginProvides;
  readonly error: string | null;
  readonly installedAt: number;
  readonly updatedAt: number;
}

export interface ResolvedPluginRecord extends StoredPluginRecord {
  readonly status: PluginEffectiveStatus;
  readonly unmetDependencies: readonly UnmetPluginDependency[];
  readonly dependents: readonly string[];
}

export interface ProjectPluginResolution {
  readonly enabledPlugins: readonly ResolvedPluginRecord[];
  readonly availablePlugins: readonly ResolvedPluginRecord[];
  readonly unavailableRequested: ReadonlyArray<{
    readonly pluginId: string;
    readonly reason: "missing" | "disabled" | "error" | "blocked";
  }>;
}

export function isCorePluginId(pluginId: string): boolean {
  return isCoreModuleId(pluginId);
}

export function emptyRequirements(): PluginRequirements {
  return {
    kernel: null,
    requiredPlugins: [],
    optionalPlugins: [],
    capabilities: [],
    uses: [],
    interopDependencies: [],
    laneUses: [],
    backendKind: null,
    hasSidecars: false,
  };
}

export function emptyProvides(): PluginProvides {
  return {
    surfaces: [],
    commands: [],
    agentTools: [],
    interopContracts: [],
    dataExports: [],
    lanes: [],
  };
}

export function extractPluginRequirements(manifest: PluginManifest): PluginRequirements {
  const requiredSet = new Set<string>(manifest.requires ?? []);
  const optionalSet = new Set<string>();
  const interopDeps: PluginInteropDependencySummary[] = [];

  for (const dep of manifest.interop?.dependencies ?? []) {
    const depPluginId = dep.pluginId;
    if (!depPluginId) continue;
    const required = dep.required !== false;
    interopDeps.push({
      pluginId: depPluginId,
      contractId: dep.contractId,
      majorVersion: dep.majorVersion,
      required,
      operations: [...(dep.operations ?? [])],
    });
    if (required) {
      requiredSet.add(depPluginId);
      optionalSet.delete(depPluginId);
    } else if (!requiredSet.has(depPluginId)) {
      optionalSet.add(depPluginId);
    }
  }

  return {
    kernel: manifest.kernel ?? null,
    requiredPlugins: [...requiredSet].sort(),
    optionalPlugins: [...optionalSet].sort(),
    capabilities: [...(manifest.capabilities ?? [])].sort(),
    uses: [...(manifest.uses ?? [])].sort(),
    interopDependencies: interopDeps,
    laneUses: (manifest.laneUses ?? []).map((u) => u.lane).sort(),
    backendKind: manifest.backend?.kind ?? null,
    hasSidecars: (manifest.sidecars?.length ?? 0) > 0,
  };
}

export function extractPluginProvides(manifest: PluginManifest): PluginProvides {
  const dataExports = (manifest.data?.stores ?? [])
    .flatMap((store) => (store.exports ?? []).map((exp) => `${store.slug}.${exp.collection}`))
    .sort();
  return {
    surfaces: (manifest.contributes.surfaces ?? []).map((s) => s.id).sort(),
    commands: (manifest.contributes.commands ?? []).map((c) => c.id).sort(),
    agentTools: (manifest.contributes.agentTools ?? []).map((t) => t.id).sort(),
    interopContracts: (manifest.interop?.exports ?? []).map((p) => p.contractId).sort(),
    dataExports,
    lanes: (manifest.lanes ?? []).map((l) => l.name).sort(),
  };
}

/**
 * Resolve effective status, unmet dependencies, dependents, and activation order for all plugins.
 */
export function resolvePluginStates(
  records: readonly StoredPluginRecord[],
): {
  plugins: ResolvedPluginRecord[];
  activationOrder: string[];
} {
  const byId = new Map(records.map((r) => [r.pluginId, r]));
  const dependentsMap = new Map<string, Set<string>>();
  for (const r of records) {
    dependentsMap.set(r.pluginId, new Set());
  }
  for (const r of records) {
    for (const reqId of r.requirements.requiredPlugins) {
      dependentsMap.get(reqId)?.add(r.pluginId);
    }
  }

  // Detect cycles via DFS over requiredPlugins.
  const inCycle = new Set<string>();
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  function dfs(id: string) {
    color.set(id, 1);
    stack.push(id);
    const rec = byId.get(id);
    if (rec) {
      for (const dep of rec.requirements.requiredPlugins) {
        if (!byId.has(dep)) continue;
        const c = color.get(dep) ?? 0;
        if (c === 1) {
          const idx = stack.indexOf(dep);
          for (let i = idx; i < stack.length; i++) inCycle.add(stack[i]!);
        } else if (c === 0) {
          dfs(dep);
        }
      }
    }
    stack.pop();
    color.set(id, 2);
  }
  for (const r of records) {
    if ((color.get(r.pluginId) ?? 0) === 0) dfs(r.pluginId);
  }

  // Memoized status evaluation.
  const statusCache = new Map<string, PluginEffectiveStatus>();
  const visiting = new Set<string>();

  function computeStatus(id: string): PluginEffectiveStatus {
    const cached = statusCache.get(id);
    if (cached) return cached;
    const rec = byId.get(id);
    if (!rec) return "blocked";
    if (rec.error) {
      statusCache.set(id, "error");
      return "error";
    }
    if (!rec.enabled && !rec.isCore) {
      statusCache.set(id, "disabled");
      return "disabled";
    }
    if (inCycle.has(id) || visiting.has(id)) {
      statusCache.set(id, "blocked");
      return "blocked";
    }
    visiting.add(id);
    let blocked = false;
    for (const depId of rec.requirements.requiredPlugins) {
      const dep = byId.get(depId);
      if (!dep) {
        blocked = true;
        break;
      }
      if (computeStatus(depId) !== "ready") {
        blocked = true;
        break;
      }
    }
    visiting.delete(id);
    const result: PluginEffectiveStatus = blocked ? "blocked" : "ready";
    statusCache.set(id, result);
    return result;
  }

  for (const r of records) computeStatus(r.pluginId);

  const resolved: ResolvedPluginRecord[] = records.map((rec) => {
    const status = statusCache.get(rec.pluginId) ?? "error";
    const unmet: UnmetPluginDependency[] = [];
    for (const depId of rec.requirements.requiredPlugins) {
      if (inCycle.has(rec.pluginId) && inCycle.has(depId)) {
        unmet.push({ pluginId: depId, reason: "cycle", required: true });
        continue;
      }
      const dep = byId.get(depId);
      if (!dep) {
        unmet.push({ pluginId: depId, reason: "missing", required: true });
      } else {
        const depStatus = statusCache.get(depId) ?? "error";
        if (depStatus !== "ready") {
          unmet.push({ pluginId: depId, reason: depStatus, required: true });
        }
      }
    }
    for (const depId of rec.requirements.optionalPlugins) {
      const dep = byId.get(depId);
      if (!dep) {
        unmet.push({ pluginId: depId, reason: "missing", required: false });
      } else {
        const depStatus = statusCache.get(depId) ?? "error";
        if (depStatus !== "ready") {
          unmet.push({ pluginId: depId, reason: depStatus, required: false });
        }
      }
    }
    return {
      ...rec,
      status,
      unmetDependencies: unmet,
      dependents: [...(dependentsMap.get(rec.pluginId) ?? [])].sort(),
    };
  });

  // Topological activation order for ready plugins (core modules first, then dependencies).
  const readyIds = new Set(resolved.filter((r) => r.status === "ready").map((r) => r.pluginId));
  const activationOrder: string[] = [];
  const emitted = new Set<string>();
  function emit(id: string) {
    if (emitted.has(id) || !readyIds.has(id)) return;
    emitted.add(id);
    const rec = byId.get(id);
    if (rec) {
      for (const depId of rec.requirements.requiredPlugins) {
        emit(depId);
      }
    }
    activationOrder.push(id);
  }
  const sortedReady = [...readyIds].sort((a, b) => {
    const coreA = byId.get(a)?.isCore ? 0 : 1;
    const coreB = byId.get(b)?.isCore ? 0 : 1;
    return coreA - coreB || a.localeCompare(b);
  });
  for (const id of sortedReady) emit(id);

  return {
    plugins: resolved.sort((a, b) => a.pluginId.localeCompare(b.pluginId)),
    activationOrder,
  };
}

/**
 * Compute which plugin IDs must be enabled together to satisfy required dependencies.
 */
export function planEnablePlugin(
  records: readonly StoredPluginRecord[],
  pluginId: string,
  enableDependencies: boolean,
):
  | { ok: true; toEnable: string[] }
  | { ok: false; code: "not_found" | "plugin_error" | "missing_dependencies" | "disabled_dependencies" | "dependency_cycle"; details: string[] } {
  const byId = new Map(records.map((r) => [r.pluginId, r]));
  const target = byId.get(pluginId);
  if (!target) return { ok: false, code: "not_found", details: [pluginId] };
  if (target.error) return { ok: false, code: "plugin_error", details: [target.error] };

  const toEnable: string[] = [];
  const missing: string[] = [];
  const disabled: string[] = [];
  const errored: string[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  let hasCycle = false;

  function walk(id: string) {
    if (visiting.has(id)) {
      hasCycle = true;
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    const rec = byId.get(id);
    if (!rec) {
      missing.push(id);
      visiting.delete(id);
      return;
    }
    if (rec.error) {
      errored.push(id);
      visiting.delete(id);
      return;
    }
    for (const depId of rec.requirements.requiredPlugins) {
      walk(depId);
    }
    visiting.delete(id);
    visited.add(id);
    if (id !== pluginId && !rec.enabled && !rec.isCore) {
      if (enableDependencies) {
        toEnable.push(id);
      } else {
        disabled.push(id);
      }
    }
  }

  walk(pluginId);
  if (hasCycle) return { ok: false, code: "dependency_cycle", details: [pluginId] };
  if (missing.length) return { ok: false, code: "missing_dependencies", details: [...new Set(missing)].sort() };
  if (errored.length) return { ok: false, code: "plugin_error", details: [...new Set(errored)].sort() };
  if (disabled.length) return { ok: false, code: "disabled_dependencies", details: [...new Set(disabled)].sort() };
  if (!target.enabled && !target.isCore) toEnable.push(pluginId);
  return { ok: true, toEnable: [...new Set(toEnable)] };
}

/**
 * Compute which plugin IDs must be disabled together, refusing core plugins and guarding dependents.
 */
export function planDisablePlugin(
  records: readonly StoredPluginRecord[],
  pluginId: string,
  cascade: boolean,
):
  | { ok: true; toDisable: string[] }
  | { ok: false; code: "not_found" | "core_plugin" | "has_enabled_dependents"; details: string[] } {
  const byId = new Map(records.map((r) => [r.pluginId, r]));
  const target = byId.get(pluginId);
  if (!target) return { ok: false, code: "not_found", details: [pluginId] };
  if (target.isCore) return { ok: false, code: "core_plugin", details: [pluginId] };

  const dependents = new Map<string, string[]>();
  for (const r of records) {
    for (const depId of r.requirements.requiredPlugins) {
      const list = dependents.get(depId) ?? [];
      list.push(r.pluginId);
      dependents.set(depId, list);
    }
  }

  const enabledDependents = new Set<string>();
  const queue = [pluginId];
  while (queue.length) {
    const current = queue.shift()!;
    for (const dep of dependents.get(current) ?? []) {
      const rec = byId.get(dep);
      if (rec && (rec.enabled || rec.isCore) && !enabledDependents.has(dep)) {
        enabledDependents.add(dep);
        queue.push(dep);
      }
    }
  }

  const blockingCore = [...enabledDependents].filter((id) => byId.get(id)?.isCore);
  if (blockingCore.length) {
    return { ok: false, code: "core_plugin", details: blockingCore.sort() };
  }
  if (enabledDependents.size > 0 && !cascade) {
    return { ok: false, code: "has_enabled_dependents", details: [...enabledDependents].sort() };
  }

  const toDisable = [pluginId, ...enabledDependents].filter((id) => byId.get(id)?.enabled);
  return { ok: true, toDisable: [...new Set(toDisable)] };
}

/**
 * Shared boundary with the Projects core module:
 * Given a project's `enabledPlugins: readonly string[]`, compute the effective enabled plugins
 * (always including ready core plugins plus globally-ready plugins enabled on the project).
 */
export function resolveProjectPlugins(
  records: readonly StoredPluginRecord[],
  projectEnabledPlugins: readonly string[],
): ProjectPluginResolution {
  const { plugins } = resolvePluginStates(records);
  const byId = new Map(plugins.map((p) => [p.pluginId, p]));
  const requested = new Set(projectEnabledPlugins);

  const enabledPlugins: ResolvedPluginRecord[] = [];
  const availablePlugins: ResolvedPluginRecord[] = [];
  const unavailableRequested: Array<{
    readonly pluginId: string;
    readonly reason: "missing" | "disabled" | "error" | "blocked";
  }> = [];

  for (const plugin of plugins) {
    if (plugin.isCore && plugin.status === "ready") {
      enabledPlugins.push(plugin);
    } else if (requested.has(plugin.pluginId) && plugin.status === "ready") {
      enabledPlugins.push(plugin);
    } else if (plugin.status === "ready") {
      availablePlugins.push(plugin);
    }
  }

  for (const id of [...requested].sort()) {
    const plugin = byId.get(id);
    if (!plugin) {
      unavailableRequested.push({ pluginId: id, reason: "missing" });
    } else if (plugin.status !== "ready") {
      unavailableRequested.push({ pluginId: id, reason: plugin.status });
    }
  }

  return { enabledPlugins, availablePlugins, unavailableRequested };
}
