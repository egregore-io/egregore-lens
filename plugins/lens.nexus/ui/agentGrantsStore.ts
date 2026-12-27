/**
 * Per-kind store for an agent's skills, tools, and MCP grants, keyed by agent ID.
 *
 * Shared across the Agent Brief and Agent Page so two mounted views for the
 * same agent share ONE read and ONE state snapshot. Filled by a single named
 * adapter (`createLegacyAgentGrantsAdapter`) over today's RoleAgentDriver and
 * MCP Hub grants API, renewed only by invalidation events (`invalidateAgentGrantsCache`,
 * `subscribeMcpHubChanged`, and `NexusStore` sourceEpoch) — never by opening or
 * reopening a pane.
 *
 * Bridge seam: replace `createLegacyAgentGrantsAdapter` once the
 * local Nexus -> Lens bridge streams agent skills, tools, and MCP grants.
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  useRoleAgentDriver,
  type RoleAgentConfigReadResult,
  type RoleAgentConfigSetScopeInput,
  type RoleAgentDriver,
} from "@/stores/roles";
import type { AgentGrantsSummaryFact } from "./agentSessionFacts";
import { selectAgentGrantsSummary } from "./agentSessionSelectors";
import { readAgentLibrary, type AgentLibrary } from "./agentProfileModel";
import {
  createMcpGrantsClient,
  subscribeMcpHubChanged,
  type AgentToolRequirementsResponse,
  type McpGrantEffectiveResponse,
} from "./mcpGrantsApi";
import type { NexusUi } from "./runtime";
import {
  invalidateAgentGrantsCache,
  subscribeAgentGrantsInvalidation,
} from "./warmUiCache";

export type AgentGrantsReadRequest = Readonly<{
  agentId: string;
  harness: string;
  cwd: string | null;
}>;

export type AgentGrantsReadResult = Readonly<{
  library: AgentLibrary | null;
  config: RoleAgentConfigReadResult | null;
  hubEffective: McpGrantEffectiveResponse | null;
  toolRequirements: AgentToolRequirementsResponse | null;
  readOnly: boolean;
  hubReadOnly: boolean;
  /** True when any backend read threw or timed out so reopening may retry once. */
  readFailed?: boolean;
}>;

export type AgentGrantsAdapter = Readonly<{
  readAgentGrants: (request: AgentGrantsReadRequest) => Promise<AgentGrantsReadResult>;
  writeSkillScope?: (patch: RoleAgentConfigSetScopeInput, agentId: string) => Promise<void>;
  writeMcpGrant?: (
    agentId: string,
    target: string,
    next: "allow" | "deny" | "reset",
    expectedRevision?: number,
  ) => Promise<void>;
  subscribeInvalidation: (listener: (agentId?: string) => void) => () => void;
}>;

export type AgentGrantsEntrySnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  summary: AgentGrantsSummaryFact;
  library: AgentLibrary | null;
  config: RoleAgentConfigReadResult | null;
  hubEffective: McpGrantEffectiveResponse | null;
  toolRequirements: AgentToolRequirementsResponse | null;
  hubRevision?: number;
  revision: number;
}>;

const EMPTY_SUMMARY: AgentGrantsSummaryFact = {
  status: "unavailable",
  skillsCount: 0,
  totalSkillsCount: 0,
  toolsCount: 0,
  totalToolsCount: 0,
  mcpsCount: 0,
  totalMcpsCount: 0,
  attentionMcpsCount: 0,
  nextBootRequired: false,
  readOnly: true,
  hubReadOnly: true,
};

const LOADING_SUMMARY: AgentGrantsSummaryFact = {
  ...EMPTY_SUMMARY,
  status: "loading",
};

const IDLE_ENTRY_SNAPSHOT: AgentGrantsEntrySnapshot = {
  status: "idle",
  summary: LOADING_SUMMARY,
  library: null,
  config: null,
  hubEffective: null,
  toolRequirements: null,
  revision: 0,
};

const UNAVAILABLE_ENTRY_SNAPSHOT: AgentGrantsEntrySnapshot = {
  status: "unavailable",
  summary: EMPTY_SUMMARY,
  library: null,
  config: null,
  hubEffective: null,
  toolRequirements: null,
  revision: 0,
};

/**
 * Named legacy adapter over today's `RoleAgentDriver` + `createMcpGrantsClient`.
 * One instance per `(NexusUi, RoleAgentDriver)` pair; renewed strictly by
 * grant invalidation, MCP hub change, and sourceEpoch events.
 */
export function createLegacyAgentGrantsAdapter(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
): AgentGrantsAdapter {
  const getMcpClient = () => {
    if (!ui.ctx?.backend) return null;
    const snap = ui.store?.getSnapshot?.();
    return createMcpGrantsClient(ui.ctx.backend, {
      expectedGatewayUrl: snap?.status?.gatewayUrl ?? undefined,
      expectedSourceGeneration: snap?.status?.sourceGeneration ?? undefined,
    });
  };

  return {
    async readAgentGrants(request: AgentGrantsReadRequest): Promise<AgentGrantsReadResult> {
      const snap = ui.store?.getSnapshot?.();
      const offline = Boolean(snap?.gatewayOffline || snap?.status?.connected === false);
      const mcpClient = !offline ? getMcpClient() : null;
      let readFailed = false;

      const configPromise = driver?.readAgentConfig
        ? driver
            .readAgentConfig({ harness: request.harness, agentId: request.agentId })
            .catch(() => {
              readFailed = true;
              return null;
            })
        : Promise.resolve(null);

      const hubPromise = mcpClient
        ? Promise.allSettled([
            mcpClient.effective(request.agentId),
            mcpClient.toolRequirements({
              agentId: request.agentId,
              harness: request.harness,
              cwd: request.cwd,
            }),
          ])
        : Promise.resolve(null);

      const [config, hubResults] = await Promise.all([configPromise, hubPromise]);

      if (hubResults) {
        if (hubResults[0].status === "rejected" || hubResults[1].status === "rejected") {
          readFailed = true;
        }
      }

      const hubEffective =
        hubResults &&
        hubResults[0].status === "fulfilled" &&
        hubResults[0].value &&
        Array.isArray(hubResults[0].value.providers)
          ? hubResults[0].value
          : null;

      const toolRequirements =
        hubResults &&
        hubResults[1].status === "fulfilled" &&
        hubResults[1].value &&
        Array.isArray(hubResults[1].value.requirements)
          ? hubResults[1].value
          : null;

      const args = {
        harness: request.harness,
        cwd: request.cwd,
        agentId: request.agentId,
      };
      const library = await readAgentLibrary(driver, args, config).catch(() => {
        readFailed = true;
        return readAgentLibrary(
          driver?.listSkills ? { listSkills: () => driver.listSkills!() } : null,
          args,
          config,
        ).catch(() => null);
      });

      return {
        library,
        config,
        hubEffective,
        toolRequirements,
        readOnly: !driver?.setAgentConfigScope,
        hubReadOnly: offline || !mcpClient,
        readFailed,
      };
    },

    async writeSkillScope(patch: RoleAgentConfigSetScopeInput, agentId: string) {
      if (!driver?.setAgentConfigScope) {
        throw new Error("Agent skill configuration is read-only");
      }
      await driver.setAgentConfigScope(patch);
      const scopeText = typeof patch.scope === "string" ? patch.scope : "";
      invalidateAgentGrantsCache(ui, scopeText.startsWith("agent:") ? agentId : undefined);
    },

    async writeMcpGrant(
      agentId: string,
      target: string,
      next: "allow" | "deny" | "reset",
      expectedRevision?: number,
    ) {
      const mcpClient = getMcpClient();
      if (!mcpClient) throw new Error("MCP Hub grants client is unavailable");
      if (next === "allow") {
        await mcpClient.grant({ agent: agentId, target, expectedRevision });
      } else if (next === "deny") {
        await mcpClient.revoke({ agent: agentId, target, expectedRevision });
      } else {
        await mcpClient.reset({ agent: agentId, target, expectedRevision });
      }
    },

    subscribeInvalidation(listener: (agentId?: string) => void) {
      const cleanups: Array<() => void> = [];
      cleanups.push(subscribeAgentGrantsInvalidation(ui, () => listener()));
      cleanups.push(
        subscribeMcpHubChanged((detail) => {
          listener(detail.agentId ?? undefined);
        }),
      );
      if (typeof ui.store?.subscribe === "function") {
        let lastEpoch = ui.store.getSnapshot?.().sourceEpoch;
        cleanups.push(
          ui.store.subscribe(() => {
            const nextEpoch = ui.store.getSnapshot?.().sourceEpoch;
            if (nextEpoch !== lastEpoch) {
              lastEpoch = nextEpoch;
              listener();
            }
          }),
        );
      }
      return () => {
        for (const off of cleanups) off();
      };
    },
  };
}

type InternalEntry = {
  request: AgentGrantsReadRequest | null;
  requestKey: string;
  snapshot: AgentGrantsEntrySnapshot;
  nextBootRequired: boolean;
  nextBootSessionStamp: string | null;
  lastSessionStamp: string | null;
  failed: boolean;
  inFlight: Promise<void> | null;
  generation: number;
  listeners: Set<() => void>;
};

export function makeAgentSessionStamp(
  sessionId: string | null | undefined,
  startedAt: number | null | undefined,
): string | null {
  const id = sessionId?.trim() ?? "";
  const start = typeof startedAt === "number" && Number.isFinite(startedAt) ? String(startedAt) : "";
  if (!id && !start) return null;
  return `${id}@${start}`;
}

export class AgentGrantsStore {
  private readonly adapter: AgentGrantsAdapter;
  private readonly entries = new Map<string, InternalEntry>();
  private totalSubscribers = 0;
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: AgentGrantsAdapter) {
    this.adapter = adapter;
  }

  private getOrCreate(agentId: string): InternalEntry {
    let entry = this.entries.get(agentId);
    if (!entry) {
      entry = {
        request: null,
        requestKey: "",
        snapshot: IDLE_ENTRY_SNAPSHOT,
        nextBootRequired: false,
        nextBootSessionStamp: null,
        lastSessionStamp: null,
        failed: false,
        inFlight: null,
        generation: 0,
        listeners: new Set(),
      };
      this.entries.set(agentId, entry);
    }
    return entry;
  }

  getSnapshot(agentId: string): AgentGrantsEntrySnapshot {
    return this.entries.get(agentId)?.snapshot ?? IDLE_ENTRY_SNAPSHOT;
  }

  subscribe(agentId: string, listener: () => void): () => void {
    const entry = this.getOrCreate(agentId);
    entry.listeners.add(listener);
    this.totalSubscribers += 1;
    this.attachInvalidation();
    return () => {
      if (entry.listeners.delete(listener)) {
        this.totalSubscribers = Math.max(0, this.totalSubscribers - 1);
      }
    };
  }

  private attachInvalidation(): void {
    if (this.unsubscribeInvalidation) return;
    this.unsubscribeInvalidation = this.adapter.subscribeInvalidation((changedAgentId) => {
      this.handleInvalidation(changedAgentId);
    });
  }

  dispose(): void {
    if (this.unsubscribeInvalidation) {
      this.unsubscribeInvalidation();
      this.unsubscribeInvalidation = null;
    }
    this.totalSubscribers = 0;
    for (const entry of this.entries.values()) {
      entry.listeners.clear();
    }
  }

  /**
   * Ensures grants for `request.agentId` have been loaded once for the current
   * `(harness, cwd)`. Multiple mounted consumers share an in-flight read and
   * clean reads are reused across reopens until an invalidation event arrives;
   * a failed read retries once on a subsequent open.
   */
  ensureLoaded(request: AgentGrantsReadRequest): void {
    this.attachInvalidation();
    const entry = this.getOrCreate(request.agentId);
    const requestKey = `${request.harness}\u0000${request.cwd ?? ""}`;
    if (entry.inFlight && entry.requestKey === requestKey) {
      return;
    }
    if (
      entry.requestKey === requestKey &&
      entry.snapshot.status !== "idle" &&
      !entry.failed
    ) {
      return;
    }
    entry.failed = false;
    entry.request = request;
    entry.requestKey = requestKey;
    this.refreshEntry(request.agentId, entry, request);
  }

  /**
   * Reconciles the observed runtime session stamp so `nextBootRequired`
   * clears automatically once the agent restarts (new session ID or start time).
   */
  reconcileSession(agentId: string, sessionStamp: string | null): void {
    if (!sessionStamp) return;
    const entry = this.getOrCreate(agentId);
    entry.lastSessionStamp = sessionStamp;
    if (!entry.nextBootRequired) return;
    if (!entry.nextBootSessionStamp) {
      entry.nextBootSessionStamp = sessionStamp;
      return;
    }
    if (entry.nextBootSessionStamp !== sessionStamp) {
      entry.nextBootRequired = false;
      entry.nextBootSessionStamp = null;
      this.commitEntry(entry, {
        status: entry.snapshot.status,
        summary: {
          ...entry.snapshot.summary,
          nextBootRequired: false,
        },
        library: entry.snapshot.library,
        config: entry.snapshot.config,
        hubEffective: entry.snapshot.hubEffective,
        toolRequirements: entry.snapshot.toolRequirements,
        hubRevision: entry.snapshot.hubRevision,
      });
    }
  }

  private handleInvalidation(changedAgentId?: string): void {
    const targets: Array<[string, InternalEntry]> = changedAgentId
      ? (() => {
          const entry = this.entries.get(changedAgentId);
          return entry ? [[changedAgentId, entry]] : [];
        })()
      : [...this.entries.entries()];

    for (const [agentId, entry] of targets) {
      entry.failed = false;
      if (entry.listeners.size === 0 || !entry.request) {
        entry.generation += 1;
        entry.inFlight = null;
        entry.snapshot = {
          status: "idle",
          summary: {
            ...LOADING_SUMMARY,
            nextBootRequired: entry.nextBootRequired,
          },
          library: entry.snapshot.library,
          config: entry.snapshot.config,
          hubEffective: entry.snapshot.hubEffective,
          toolRequirements: entry.snapshot.toolRequirements,
          hubRevision: entry.snapshot.hubRevision,
          revision: entry.snapshot.revision + 1,
        };
        continue;
      }
      this.refreshEntry(agentId, entry, entry.request);
    }
  }

  private refreshEntry(
    agentId: string,
    entry: InternalEntry,
    request: AgentGrantsReadRequest,
  ): void {
    const gen = ++entry.generation;
    if (entry.snapshot.status === "idle") {
      this.commitEntry(entry, {
        status: "loading",
        summary: {
          ...LOADING_SUMMARY,
          nextBootRequired: entry.nextBootRequired,
        },
        library: entry.snapshot.library,
        config: entry.snapshot.config,
        hubEffective: entry.snapshot.hubEffective,
        toolRequirements: entry.snapshot.toolRequirements,
        hubRevision: entry.snapshot.hubRevision,
      });
    }
    const run = this.adapter
      .readAgentGrants(request)
      .then((result) => {
        if (gen !== entry.generation) return;
        entry.inFlight = null;
        entry.failed = Boolean(result.readFailed);
        if (!result.library && !result.hubEffective) {
          this.commitEntry(entry, {
            status: "unavailable",
            summary: {
              ...EMPTY_SUMMARY,
              nextBootRequired: entry.nextBootRequired,
              readOnly: result.readOnly,
              hubReadOnly: result.hubReadOnly,
            },
            library: null,
            config: result.config,
            hubEffective: null,
            toolRequirements: result.toolRequirements,
          });
          return;
        }
        const summary = selectAgentGrantsSummary({
          agentId,
          library: result.library,
          config: result.config,
          hubEffective: result.hubEffective,
          toolRequirements: result.toolRequirements,
          nextBootRequired: entry.nextBootRequired,
          readOnly: result.readOnly,
          hubReadOnly: result.hubReadOnly,
        });
        this.commitEntry(entry, {
          status: "ready",
          summary,
          library: result.library,
          config: result.config,
          hubEffective: result.hubEffective,
          toolRequirements: result.toolRequirements,
          hubRevision: result.hubEffective?.revision,
        });
      })
      .catch(() => {
        if (gen !== entry.generation) return;
        entry.inFlight = null;
        entry.failed = true;
        this.commitEntry(entry, {
          status: "unavailable",
          summary: {
            ...EMPTY_SUMMARY,
            nextBootRequired: entry.nextBootRequired,
          },
          library: entry.snapshot.library,
          config: entry.snapshot.config,
          hubEffective: entry.snapshot.hubEffective,
          toolRequirements: entry.snapshot.toolRequirements,
          hubRevision: entry.snapshot.hubRevision,
        });
      });
    entry.inFlight = run;
  }

  async writeSkillScope(
    agentId: string,
    patch: RoleAgentConfigSetScopeInput,
    sessionStamp?: string | null,
  ): Promise<void> {
    if (!this.adapter.writeSkillScope) {
      throw new Error("Agent skill writes are unavailable");
    }
    await this.adapter.writeSkillScope(patch, agentId);
    const entry = this.getOrCreate(agentId);
    entry.nextBootRequired = true;
    entry.nextBootSessionStamp = sessionStamp ?? entry.lastSessionStamp;
    this.commitEntry(entry, {
      status: entry.snapshot.status,
      summary: {
        ...entry.snapshot.summary,
        nextBootRequired: true,
      },
      library: entry.snapshot.library,
      config: entry.snapshot.config,
      hubEffective: entry.snapshot.hubEffective,
      toolRequirements: entry.snapshot.toolRequirements,
      hubRevision: entry.snapshot.hubRevision,
    });
  }

  async writeMcpGrant(
    agentId: string,
    target: string,
    next: "allow" | "deny" | "reset",
  ): Promise<void> {
    if (!this.adapter.writeMcpGrant) {
      throw new Error("MCP Hub writes are unavailable");
    }
    const entry = this.entries.get(agentId);
    await this.adapter.writeMcpGrant(agentId, target, next, entry?.snapshot.hubRevision);
  }

  private commitEntry(
    entry: InternalEntry,
    next: Omit<AgentGrantsEntrySnapshot, "revision">,
  ): void {
    entry.snapshot = {
      ...next,
      revision: entry.snapshot.revision + 1,
    };
    for (const listener of [...entry.listeners]) listener();
  }
}

const storesByUiAndDriver = new WeakMap<
  NexusUi,
  { driver: RoleAgentDriver | null; store: AgentGrantsStore }
>();
const testOverrideByUi = new WeakMap<NexusUi, AgentGrantsStore>();

export function getAgentGrantsStore(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
): AgentGrantsStore {
  const override = testOverrideByUi.get(ui);
  if (override) return override;
  const existing = storesByUiAndDriver.get(ui);
  if (existing && existing.driver === driver) return existing.store;
  const store = new AgentGrantsStore(createLegacyAgentGrantsAdapter(ui, driver));
  storesByUiAndDriver.set(ui, { driver, store });
  return store;
}

export function setAgentGrantsStoreForTest(
  ui: NexusUi,
  store: AgentGrantsStore | null,
): void {
  const prev = testOverrideByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) testOverrideByUi.set(ui, store);
  else testOverrideByUi.delete(ui);
}

const NOOP_UNSUB = () => {};

export type AgentGrantsHookRequest = Readonly<{
  agentId: string | null | undefined;
  harness: string;
  cwd: string | null;
  remote?: boolean;
  sessionId?: string | null;
  startedAt?: number | null;
}>;

export function useAgentGrantsEntry(
  ui: NexusUi,
  request: AgentGrantsHookRequest,
): AgentGrantsEntrySnapshot {
  const driver = useRoleAgentDriver();
  const scopedAgentId = !request.remote ? request.agentId?.trim() || null : null;
  const store = useMemo(() => getAgentGrantsStore(ui, driver), [ui, driver]);
  const sessionStamp = makeAgentSessionStamp(request.sessionId, request.startedAt);

  const subscribe = useCallback(
    (listener: () => void) =>
      scopedAgentId ? store.subscribe(scopedAgentId, listener) : NOOP_UNSUB,
    [store, scopedAgentId],
  );
  const readSnapshot = useCallback(
    () =>
      scopedAgentId ? store.getSnapshot(scopedAgentId) : UNAVAILABLE_ENTRY_SNAPSHOT,
    [store, scopedAgentId],
  );

  const entrySnapshot = useSyncExternalStore(
    subscribe,
    readSnapshot,
    () => (scopedAgentId ? IDLE_ENTRY_SNAPSHOT : UNAVAILABLE_ENTRY_SNAPSHOT),
  );

  useEffect(() => {
    if (!scopedAgentId) return;
    store.reconcileSession(scopedAgentId, sessionStamp);
  }, [store, scopedAgentId, sessionStamp]);

  useEffect(() => {
    if (!scopedAgentId) return;
    store.ensureLoaded({
      agentId: scopedAgentId,
      harness: request.harness,
      cwd: request.cwd,
    });
  }, [store, scopedAgentId, request.harness, request.cwd]);

  return entrySnapshot;
}

export function useAgentGrantsFact(
  ui: NexusUi,
  request: AgentGrantsHookRequest,
): AgentGrantsSummaryFact {
  return useAgentGrantsEntry(ui, request).summary;
}
