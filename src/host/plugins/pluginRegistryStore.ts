import { humanPluginName } from "../../lib/humanLabels";
import { randomUUID } from "node:crypto";
import { loadManifests, type ManifestSource } from "../../plugin/loadManifests";
import { pluginNamespace, type PluginManifest } from "../../plugin/manifest";
import {
  giveWay,
  LensStoreError,
  WRITE_TRIES,
  type LensRow,
  type LensStoreTransport,
  type LensWriteOp,
} from "../../threads/storage/transport";
import { type Subscribe } from "../pluginEvents";
import { pluginStore, type PluginCall } from "../pluginStore";
import {
  emptyProvides,
  emptyRequirements,
  extractPluginProvides,
  extractPluginRequirements,
  isCorePluginId,
  planDisablePlugin,
  planEnablePlugin,
  resolvePluginStates,
  resolveProjectPlugins,
  type PluginProvides,
  type PluginRequirements,
  type ProjectPluginResolution,
  type ResolvedPluginRecord,
  type StoredPluginRecord,
} from "./dependencies";
import {
  PLUGIN_REGISTRY_SUBJECT,
  PLUGIN_SCHEMA_MUTATION_ID,
  PLUGIN_SCHEMA_SUBJECT,
  pluginTables,
} from "./pluginTables";
import { coreTakeoverTables } from "../coreTakeover";

export interface PluginGrantRecord {
  readonly id: string;
  readonly granteePluginId: string;
  readonly ownerPluginId: string;
  readonly exportName: string;
  readonly scope: "read" | "write";
  readonly grantedAt: number;
  readonly revokedAt: number | null;
}

export interface PluginRegistrySnapshot {
  readonly plugins: readonly ResolvedPluginRecord[];
  readonly activationOrder: readonly string[];
  readonly grants: readonly PluginGrantRecord[];
  readonly revision: number;
}

export interface PluginRegistryError extends Error {
  readonly code: string;
  readonly details?: readonly string[];
}

function registryError(code: string, message: string, details?: readonly string[]): PluginRegistryError {
  const err = new Error(message) as PluginRegistryError;
  Object.defineProperty(err, "name", { value: "PluginRegistryError" });
  Object.defineProperty(err, "code", { value: code });
  if (details) Object.defineProperty(err, "details", { value: details });
  return err;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToPlugin(row: LensRow): StoredPluginRecord {
  const manifest = parseJson<PluginManifest | null>(row.manifest_json, null);
  const requirements = parseJson<PluginRequirements>(row.requires_json, emptyRequirements());
  const provides = parseJson<PluginProvides>(row.provides_json, emptyProvides());
  return {
    pluginId: String(row.plugin_id),
    name: String(row.name),
    version: String(row.version),
    description: typeof row.description === "string" ? row.description : null,
    namespace: String(row.namespace),
    folder: String(row.folder),
    isCore: Number(row.is_core) === 1,
    enabled: Number(row.enabled) === 1,
    manifest,
    requirements,
    provides,
    error: typeof row.error === "string" && row.error.length > 0 ? row.error : null,
    installedAt: Number(row.installed_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToGrant(row: LensRow): PluginGrantRecord {
  return {
    id: String(row.id),
    granteePluginId: String(row.grantee_plugin_id),
    ownerPluginId: String(row.owner_plugin_id),
    exportName: String(row.export_name),
    scope: row.scope === "write" ? "write" : "read",
    grantedAt: Number(row.granted_at),
    revokedAt: typeof row.revoked_at === "number" ? row.revoked_at : null,
  };
}

export async function openPluginRegistryStore(
  call: PluginCall,
  signal = new AbortController().signal,
  subscribe?: Subscribe,
): Promise<LensStoreTransport> {
  return pluginStore(call, signal, subscribe, {
    subject: PLUGIN_SCHEMA_SUBJECT,
    mutationId: PLUGIN_SCHEMA_MUTATION_ID,
    tables: [...pluginTables, ...coreTakeoverTables],
    checkDiscussionRules: false,
  });
}

export interface PluginRegistryService {
  syncCatalog(source: ManifestSource): Promise<PluginRegistrySnapshot>;
  snapshot(): Promise<PluginRegistrySnapshot>;
  list(): Promise<readonly ResolvedPluginRecord[]>;
  get(pluginId: string): Promise<ResolvedPluginRecord | null>;
  enable(pluginId: string, opts?: { enableDependencies?: boolean }): Promise<PluginRegistrySnapshot>;
  disable(pluginId: string, opts?: { cascade?: boolean }): Promise<PluginRegistrySnapshot>;
  listForProject(projectEnabledPlugins: readonly string[]): Promise<ProjectPluginResolution>;
  grantAccess(args: {
    granteePluginId: string;
    ownerPluginId: string;
    exportName: string;
    scope?: "read" | "write";
  }): Promise<PluginGrantRecord>;
  revokeAccess(args: {
    granteePluginId: string;
    ownerPluginId: string;
    exportName: string;
  }): Promise<boolean>;
  canAccess(args: {
    granteePluginId: string;
    ownerPluginId: string;
    exportName: string;
    scope?: "read" | "write";
  }): Promise<boolean>;
  listGrants(pluginId?: string): Promise<readonly PluginGrantRecord[]>;
  subscribe(listener: (snapshot: PluginRegistrySnapshot) => void): () => void;
}

export function createPluginRegistryService(
  store: LensStoreTransport,
  now: () => number = () => Date.now(),
): PluginRegistryService {
  const listeners = new Set<(snapshot: PluginRegistrySnapshot) => void>();

  async function readAll(): Promise<{
    plugins: StoredPluginRecord[];
    grants: PluginGrantRecord[];
    revision: number;
  }> {
    const [pluginPage, grantPage] = await Promise.all([
      store.read({
        subject: PLUGIN_REGISTRY_SUBJECT,
        table: "plugin_registry",
        orderBy: [{ col: "plugin_id", dir: "asc" }],
        limit: 1000,
      }),
      store.read({
        subject: PLUGIN_REGISTRY_SUBJECT,
        table: "plugin_grants",
        orderBy: [{ col: "id", dir: "asc" }],
        limit: 2000,
      }),
    ]);
    return {
      plugins: pluginPage.rows.map(rowToPlugin),
      grants: grantPage.rows.map(rowToGrant),
      revision: Math.max(pluginPage.revision, grantPage.revision),
    };
  }

  function toSnapshot(data: {
    plugins: StoredPluginRecord[];
    grants: PluginGrantRecord[];
    revision: number;
  }): PluginRegistrySnapshot {
    const { plugins, activationOrder } = resolvePluginStates(data.plugins);
    return {
      plugins,
      activationOrder,
      grants: data.grants.filter((g) => g.revokedAt === null),
      revision: data.revision,
    };
  }

  async function notifyListeners(snap: PluginRegistrySnapshot): Promise<void> {
    for (const listener of listeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber failures.
      }
    }
  }

  async function runGuardedWrite<T>(
    operation: string,
    build: (current: {
      plugins: StoredPluginRecord[];
      grants: PluginGrantRecord[];
      revision: number;
    }) => { operations: LensWriteOp[]; result: T } | null,
  ): Promise<{ snapshot: PluginRegistrySnapshot; result: T | null }> {
    const mutationId = `plugins:${operation}:${randomUUID()}`;
    for (let attempt = 0; attempt < WRITE_TRIES; attempt++) {
      const current = await readAll();
      const built = build(current);
      if (!built || built.operations.length === 0) {
        return { snapshot: toSnapshot(current), result: built ? built.result : null };
      }
      try {
        await store.batch({
          subject: PLUGIN_REGISTRY_SUBJECT,
          mutationId,
          expectedRevision: current.revision,
          operation,
          operations: built.operations,
        });
        const fresh = toSnapshot(await readAll());
        await notifyListeners(fresh);
        return { snapshot: fresh, result: built.result };
      } catch (error) {
        if (error instanceof LensStoreError && error.kind === "stale_revision") {
          await giveWay(attempt);
          continue;
        }
        throw error;
      }
    }
    throw new LensStoreError("conflict", "Plugin registry changed repeatedly during write");
  }

  return {
    async syncCatalog(source) {
      const loaded = loadManifests(source);
      const { snapshot } = await runGuardedWrite("sync_catalog", (current) => {
        const existingById = new Map(current.plugins.map((p) => [p.pluginId, p]));
        const claimedNamespaces = new Map<string, string>();
        const ts = now();
        const rows: LensRow[] = [];

        for (const item of loaded) {
          const prev = existingById.get(item.pluginId);
          const isCore = isCorePluginId(item.pluginId);
          // Preserve operator's disabled choice across restarts/syncs; core modules stay on.
          const enabled = isCore ? 1 : prev ? (prev.enabled ? 1 : 0) : 1;

          let error = item.error;
          let ns = item.manifest
            ? pluginNamespace(item.manifest.id)
            : item.folder.replace(/[^a-zA-Z0-9_]/g, "_");

          if (!error && item.manifest) {
            const conflictOwner = claimedNamespaces.get(ns);
            if (conflictOwner && conflictOwner !== item.manifest.id) {
              error = `[plugin-gate] ${item.manifest.id}: namespace '${ns}' collides with '${conflictOwner}'. Rename the plugin id suffix to a unique namespace.`;
              ns = `${ns}__conflict_${item.pluginId.replace(/[^a-zA-Z0-9_]/g, "_")}`;
            } else {
              claimedNamespaces.set(ns, item.manifest.id);
            }
          }

          const requirements = item.manifest
            ? extractPluginRequirements(item.manifest)
            : emptyRequirements();
          const provides = item.manifest
            ? extractPluginProvides(item.manifest)
            : emptyProvides();

          rows.push({
            plugin_id: item.pluginId,
            name: humanPluginName(item.manifest?.name, item.pluginId),
            version: item.manifest?.version ?? "0.0.0",
            description: item.manifest?.description ?? null,
            namespace: ns,
            folder: item.folder,
            is_core: isCore ? 1 : 0,
            enabled,
            manifest_json: JSON.stringify(item.manifest),
            requires_json: JSON.stringify(requirements),
            provides_json: JSON.stringify(provides),
            error: error ?? null,
            installed_at: prev?.installedAt ?? ts,
            updated_at: ts,
          });
        }

        if (rows.length === 0) return null;
        return {
          operations: [
            {
              table: "plugin_registry",
              op: "upsert",
              conflictColumns: ["plugin_id"],
              rows,
            },
          ],
          result: true,
        };
      });
      return snapshot;
    },

    async snapshot() {
      return toSnapshot(await readAll());
    },

    async list() {
      return toSnapshot(await readAll()).plugins;
    },

    async get(pluginId) {
      const snap = toSnapshot(await readAll());
      return snap.plugins.find((p) => p.pluginId === pluginId) ?? null;
    },

    async enable(pluginId, opts) {
      const { snapshot } = await runGuardedWrite("enable", (current) => {
        const plan = planEnablePlugin(current.plugins, pluginId, opts?.enableDependencies === true);
        if (!plan.ok) {
          throw registryError(
            plan.code,
            `Cannot enable plugin '${pluginId}': ${plan.code} (${plan.details.join(", ")})`,
            plan.details,
          );
        }
        if (plan.toEnable.length === 0) return null;
        const ts = now();
        return {
          operations: plan.toEnable.map((id) => ({
            table: "plugin_registry",
            op: "update" as const,
            set: { enabled: 1, updated_at: ts },
            filter: [{ col: "plugin_id", op: "eq" as const, value: id }],
            expectChanges: { min: 1, max: 1 },
          })),
          result: true,
        };
      });
      return snapshot;
    },

    async disable(pluginId, opts) {
      const { snapshot } = await runGuardedWrite("disable", (current) => {
        const plan = planDisablePlugin(current.plugins, pluginId, opts?.cascade === true);
        if (!plan.ok) {
          throw registryError(
            plan.code,
            `Cannot disable plugin '${pluginId}': ${plan.code} (${plan.details.join(", ")})`,
            plan.details,
          );
        }
        if (plan.toDisable.length === 0) return null;
        const ts = now();
        return {
          operations: plan.toDisable.map((id) => ({
            table: "plugin_registry",
            op: "update" as const,
            set: { enabled: 0, updated_at: ts },
            filter: [{ col: "plugin_id", op: "eq" as const, value: id }],
            expectChanges: { min: 1, max: 1 },
          })),
          result: true,
        };
      });
      return snapshot;
    },

    async listForProject(projectEnabledPlugins) {
      const current = await readAll();
      return resolveProjectPlugins(current.plugins, projectEnabledPlugins);
    },

    async grantAccess({ granteePluginId, ownerPluginId, exportName, scope = "read" }) {
      const { result } = await runGuardedWrite("grant_access", (current) => {
        const owner = current.plugins.find((p) => p.pluginId === ownerPluginId);
        if (!owner) {
          throw registryError("not_found", `Owner plugin '${ownerPluginId}' is not registered`);
        }
        const grantee = current.plugins.find((p) => p.pluginId === granteePluginId);
        if (!grantee) {
          throw registryError("not_found", `Grantee plugin '${granteePluginId}' is not registered`);
        }
        const existing = current.grants.find(
          (g) =>
            g.granteePluginId === granteePluginId &&
            g.ownerPluginId === ownerPluginId &&
            g.exportName === exportName,
        );
        const ts = now();
        const record: PluginGrantRecord = {
          id: existing?.id ?? `grant_${randomUUID().replace(/-/g, "")}`,
          granteePluginId,
          ownerPluginId,
          exportName,
          scope,
          grantedAt: ts,
          revokedAt: null,
        };
        return {
          operations: [
            {
              table: "plugin_grants",
              op: "upsert",
              conflictColumns: ["grantee_plugin_id", "owner_plugin_id", "export_name"],
              row: {
                id: record.id,
                grantee_plugin_id: record.granteePluginId,
                owner_plugin_id: record.ownerPluginId,
                export_name: record.exportName,
                scope: record.scope,
                granted_at: record.grantedAt,
                revoked_at: null,
              },
            },
          ],
          result: record,
        };
      });
      return result!;
    },

    async revokeAccess({ granteePluginId, ownerPluginId, exportName }) {
      const { result } = await runGuardedWrite("revoke_access", (current) => {
        const existing = current.grants.find(
          (g) =>
            g.granteePluginId === granteePluginId &&
            g.ownerPluginId === ownerPluginId &&
            g.exportName === exportName &&
            g.revokedAt === null,
        );
        if (!existing) return { operations: [], result: false };
        return {
          operations: [
            {
              table: "plugin_grants",
              op: "update",
              set: { revoked_at: now() },
              filter: [{ col: "id", op: "eq", value: existing.id }],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          result: true,
        };
      });
      return result === true;
    },

    async canAccess({ granteePluginId, ownerPluginId, exportName, scope = "read" }) {
      if (granteePluginId === ownerPluginId) return true;
      const current = await readAll();
      const grant = current.grants.find(
        (g) =>
          g.granteePluginId === granteePluginId &&
          g.ownerPluginId === ownerPluginId &&
          g.exportName === exportName &&
          g.revokedAt === null,
      );
      if (!grant) return false;
      return scope === "read" || grant.scope === "write";
    },

    async listGrants(pluginId) {
      const current = await readAll();
      const active = current.grants.filter((g) => g.revokedAt === null);
      if (!pluginId) return active;
      return active.filter(
        (g) => g.granteePluginId === pluginId || g.ownerPluginId === pluginId,
      );
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
