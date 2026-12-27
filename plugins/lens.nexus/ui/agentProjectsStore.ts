/**
 * Per-kind store for an agent's project memberships, per-project configs,
 * per-project tool requirements, and available workspace projects, keyed by
 * agent ID.
 *
 * Shared across the Agent Page and the Attach Skills / Projects sub-pages so
 * multiple mounted views for the same agent share ONE read and ONE state
 * snapshot. Filled by a single named adapter (`createLegacyAgentProjectsAdapter`)
 * over `ProjectsListReader`, `RoleAgentDriver`, and the role store — renewed
 * strictly by project-role events, grant invalidation, local mutations, and
 * `NexusStore` `sourceEpoch`, never by reopening a view. A failed read retries
 * once on a subsequent open.
 *
 * Bridge seam: replace `createLegacyAgentProjectsAdapter` once the local
 * Nexus -> Lens bridge streams agent project memberships and per-project scopes.
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useProjectsListReader } from "@/stores/extensions/extensionRuntime";
import {
  clearProjectMemberRoleEntry,
  hydrateProjectRoles,
  setProjectMemberRole,
  subscribeProjectRoles,
  switchAgentRole,
  useRoleAgentDriver,
  type RoleAgentConfigReadResult,
  type RoleAgentDriver,
} from "@/stores/roles";
import { resolveProjectJobRole } from "@/stores/workbench/appChrome/jobRolesSettings";
import {
  memberships,
  type Membership,
  type ProjectName,
} from "./components/profile/profileModel";
import { projectSkillWrite } from "./components/profile/skillScopes";
import type { AgentToolRequirementsResponse } from "./mcpGrantsApi";
import type { NexusUi } from "./runtime";
import {
  invalidateAgentGrantsCache,
  subscribeAgentGrantsInvalidation,
} from "./warmUiCache";

export const AGENT_PROJECTS_CHANGED = "lens:nexus-agent-projects-changed";

export type ProjectsListFn = () => Promise<{
  projects: readonly Readonly<{ id: string; name: string }>[];
}>;

export type AgentProjectDetailRead = Readonly<{
  config: RoleAgentConfigReadResult;
  requirements: AgentToolRequirementsResponse | null;
}>;

export type AgentProjectsReadRequest = Readonly<{
  agentId: string;
  harness: string;
  cwd: string | null;
  gatewayUrl: string | null;
  currentProjectName: string | null;
  baseConfig: RoleAgentConfigReadResult | null;
}>;

export type AgentProjectsReadResult = Readonly<{
  allProjects: readonly ProjectName[];
  projectReads: Readonly<Record<string, AgentProjectDetailRead | "failed">>;
  readFailed?: boolean;
}>;

export type AgentProjectsAdapter = Readonly<{
  readProjects: (
    request: AgentProjectsReadRequest,
    memberProjectIds: readonly string[],
  ) => Promise<AgentProjectsReadResult>;
  addMember?: (input: {
    agentId: string;
    projectId: string;
    roleId: string | null;
    setDefaultProject?: boolean;
  }) => Promise<void>;
  removeMember?: (input: {
    agentId: string;
    projectId: string;
    expectedRoleId: string | null;
  }) => Promise<void>;
  setRole?: (input: {
    agentId: string;
    agentName: string;
    gatewayUrl: string;
    projectId: string;
    fromRoleId: string | null;
    toRoleId: string | null;
    operatorName: string;
  }) => Promise<string | null>;
  setDefaultProject?: (input: {
    agentId: string;
    projectId: string;
    roleId: string | null;
  }) => Promise<void>;
  setProjectSkill?: (input: {
    agentId: string;
    projectId: string;
    roleId: string | null;
    config: RoleAgentConfigReadResult;
    skillName: string;
    enabled: boolean;
  }) => Promise<void>;
  subscribeInvalidation: (listener: (agentId?: string) => void) => () => void;
}>;

export type AgentProjectsEntrySnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  allProjects: readonly ProjectName[];
  projectReads: Readonly<Record<string, AgentProjectDetailRead | "failed">>;
  revision: number;
}>;

const EMPTY_PROJECTS: readonly ProjectName[] = [];
const EMPTY_READS: Readonly<Record<string, AgentProjectDetailRead | "failed">> = {};

const IDLE_SNAPSHOT: AgentProjectsEntrySnapshot = {
  status: "idle",
  allProjects: EMPTY_PROJECTS,
  projectReads: EMPTY_READS,
  revision: 0,
};

const UNAVAILABLE_SNAPSHOT: AgentProjectsEntrySnapshot = {
  status: "unavailable",
  allProjects: EMPTY_PROJECTS,
  projectReads: EMPTY_READS,
  revision: 0,
};

function notifyProjectsChanged(agentId?: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(AGENT_PROJECTS_CHANGED, { detail: { agentId } }),
    );
  }
}

export function createLegacyAgentProjectsAdapter(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
  listProjects: ProjectsListFn | null,
): AgentProjectsAdapter {
  const hydratedRoleProjects = new Set<string>();
  let hydratingRoleCalls = 0;

  const roleSide = (projectId: string, roleId: string | null) => {
    const role = resolveProjectJobRole(projectId, roleId, {
      includeRetired: true,
    });
    return role ? { id: role.id, label: role.label } : null;
  };

  return {
    async readProjects(request, memberProjectIds) {
      let readFailed = false;
      let allProjects: readonly ProjectName[] = EMPTY_PROJECTS;

      if (listProjects) {
        try {
          const result = await Promise.resolve(listProjects());
          allProjects = result.projects.map((p) => ({ id: p.id, name: p.name }));
        } catch {
          readFailed = true;
        }
      }

      const projectReads: Record<string, AgentProjectDetailRead | "failed"> = {};
      const readConfig = driver?.readAgentConfig;
      if (readConfig && request.agentId && memberProjectIds.length > 0) {
        const baseArgs = {
          harness: request.harness,
          agentId: request.agentId,
          ...(request.gatewayUrl
            ? { expectedGatewayUrl: request.gatewayUrl }
            : {}),
        };
        await Promise.all(
          memberProjectIds.map(async (projectId) => {
            if (!hydratedRoleProjects.has(projectId)) {
              hydratedRoleProjects.add(projectId);
              hydratingRoleCalls += 1;
              void Promise.resolve(hydrateProjectRoles(projectId))
                .catch(() => {
                  hydratedRoleProjects.delete(projectId);
                })
                .finally(() => {
                  hydratingRoleCalls = Math.max(0, hydratingRoleCalls - 1);
                });
            }
            try {
              const [config, requirements] = await Promise.all([
                readConfig({ ...baseArgs, project: projectId }),
                driver.readAgentToolRequirements
                  ?.({ ...baseArgs, projectId, cwd: request.cwd })
                  .catch(() => null) ?? null,
              ]);
              projectReads[projectId] = {
                config,
                requirements: Array.isArray(requirements?.requirements)
                  ? requirements
                  : null,
              };
            } catch {
              projectReads[projectId] = "failed";
              readFailed = true;
            }
          }),
        );
      }

      return { allProjects, projectReads, readFailed };
    },

    async addMember({ agentId, projectId, roleId, setDefaultProject }) {
      if (!driver?.setProjectMember) {
        throw new Error("Project membership is not available here.");
      }
      await driver.setProjectMember({
        projectId,
        agentId,
        roleId,
        expectedMemberPresent: false,
        ...(setDefaultProject ? { setDefaultProject: true } : {}),
      });
      setProjectMemberRole(projectId, agentId, roleId);
      invalidateAgentGrantsCache(ui, agentId);
      notifyProjectsChanged(agentId);
    },

    async removeMember({ agentId, projectId, expectedRoleId }) {
      if (!driver?.setProjectMember) {
        throw new Error("Project membership is not available here.");
      }
      await driver.setProjectMember({
        projectId,
        agentId,
        remove: true,
        expectedMemberPresent: true,
        expectedRoleId,
      });
      clearProjectMemberRoleEntry(projectId, agentId);
      invalidateAgentGrantsCache(ui, agentId);
      notifyProjectsChanged(agentId);
    },

    async setRole({
      agentId,
      agentName,
      gatewayUrl,
      projectId,
      fromRoleId,
      toRoleId,
      operatorName,
    }) {
      if (!driver) {
        throw new Error("Project roles are not available here.");
      }
      const result = await switchAgentRole({
        projectId,
        agent: { agentId, name: agentName, gatewayUrl },
        fromRaw: fromRoleId,
        fromMemberPresent: true,
        from: roleSide(projectId, fromRoleId),
        to: roleSide(projectId, toRoleId),
        by: operatorName || "you",
        driver,
      });
      invalidateAgentGrantsCache(ui, agentId);
      notifyProjectsChanged(agentId);
      return result.warning;
    },

    async setDefaultProject({ agentId, projectId, roleId }) {
      if (!driver?.setProjectMember) {
        throw new Error("Project membership is not available here.");
      }
      await driver.setProjectMember({
        projectId,
        agentId,
        roleId,
        expectedMemberPresent: true,
        setDefaultProject: true,
      });
      invalidateAgentGrantsCache(ui, agentId);
      notifyProjectsChanged(agentId);
    },

    async setProjectSkill({
      agentId,
      projectId,
      roleId,
      config,
      skillName,
      enabled,
    }) {
      if (!driver?.setAgentConfigScope) {
        throw new Error("Skill assignments are not available here.");
      }
      await driver.setAgentConfigScope({
        scope: `project:${projectId}/agent:${agentId}`,
        skills: {
          [skillName]: projectSkillWrite(
            { config, agentId, projectId, roleId },
            skillName,
            enabled,
          ),
        },
      });
      invalidateAgentGrantsCache(ui, agentId);
      notifyProjectsChanged(agentId);
    },

    subscribeInvalidation(listener) {
      const onChanged = (event: Event) => {
        const detail = (event as CustomEvent<{ agentId?: string }>).detail;
        listener(detail?.agentId);
      };
      if (typeof window !== "undefined") {
        window.addEventListener(AGENT_PROJECTS_CHANGED, onChanged);
      }

      const offGrants = subscribeAgentGrantsInvalidation(ui, () => {
        listener(undefined);
      });
      const offRoles = subscribeProjectRoles(() => {
        if (hydratingRoleCalls > 0) return;
        listener(undefined);
      });

      let lastSourceEpoch =
        typeof ui.store?.getSnapshot === "function"
          ? ui.store.getSnapshot().sourceEpoch
          : undefined;
      const offStore =
        typeof ui.store?.subscribe === "function"
          ? ui.store.subscribe(() => {
              const nextEpoch = ui.store.getSnapshot().sourceEpoch;
              if (nextEpoch !== lastSourceEpoch) {
                lastSourceEpoch = nextEpoch;
                listener(undefined);
              }
            })
          : () => {};

      return () => {
        if (typeof window !== "undefined") {
          window.removeEventListener(AGENT_PROJECTS_CHANGED, onChanged);
        }
        offGrants();
        offRoles();
        offStore();
      };
    },
  };
}

function memberProjectIdsFromConfig(
  config: RoleAgentConfigReadResult | null,
  agentId: string,
): readonly string[] {
  if (!config?.projectMembers) return [];
  const rows = memberships(config, agentId, EMPTY_PROJECTS, null);
  return rows.map((r) => r.projectId).sort();
}

type InternalEntry = {
  snapshot: AgentProjectsEntrySnapshot;
  request: AgentProjectsReadRequest | null;
  memberIdsKey: string | null;
  inFlight: Promise<void> | null;
  generation: number;
  failed: boolean;
  listeners: Set<() => void>;
};

export class AgentProjectsStore {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly unsubInvalidation: () => void;

  constructor(private readonly adapter: AgentProjectsAdapter) {
    this.unsubInvalidation = adapter.subscribeInvalidation((agentId) => {
      this.invalidate(agentId);
    });
  }

  dispose(): void {
    this.unsubInvalidation();
    this.entries.clear();
  }

  private ensureEntry(agentId: string): InternalEntry {
    let entry = this.entries.get(agentId);
    if (!entry) {
      entry = {
        snapshot: IDLE_SNAPSHOT,
        request: null,
        memberIdsKey: null,
        inFlight: null,
        generation: 0,
        failed: false,
        listeners: new Set(),
      };
      this.entries.set(agentId, entry);
    }
    return entry;
  }

  private emit(entry: InternalEntry): void {
    for (const listener of [...entry.listeners]) listener();
  }

  subscribe(agentId: string, listener: () => void): () => void {
    const entry = this.ensureEntry(agentId);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  getSnapshot(agentId: string): AgentProjectsEntrySnapshot {
    return this.entries.get(agentId)?.snapshot ?? IDLE_SNAPSHOT;
  }

  ensureLoaded(request: AgentProjectsReadRequest): void {
    const entry = this.ensureEntry(request.agentId);
    const memberIds = memberProjectIdsFromConfig(
      request.baseConfig,
      request.agentId,
    );
    const idsKey = `${request.harness}|${request.cwd ?? ""}|${memberIds.join(",")}`;
    const changed = entry.memberIdsKey !== null && entry.memberIdsKey !== idsKey;
    entry.request = request;
    entry.memberIdsKey = idsKey;

    if (entry.inFlight && !changed) return;
    if (entry.snapshot.status === "ready" && !entry.failed && !changed) return;
    if (entry.snapshot.status === "loading" && !changed) return;
    void this.fetch(request.agentId, request, memberIds);
  }

  invalidate(agentId?: string): void {
    const targets = agentId
      ? [agentId].filter((id) => this.entries.has(id))
      : [...this.entries.keys()];
    for (const id of targets) {
      const entry = this.entries.get(id);
      if (!entry) continue;
      entry.generation += 1;
      entry.inFlight = null;
      if (entry.listeners.size > 0 && entry.request) {
        const ids = memberProjectIdsFromConfig(entry.request.baseConfig, id);
        void this.fetch(id, entry.request, ids);
      } else {
        entry.failed = false;
        entry.snapshot = IDLE_SNAPSHOT;
      }
    }
  }

  async addMember(input: {
    agentId: string;
    projectId: string;
    roleId: string | null;
    setDefaultProject?: boolean;
  }): Promise<void> {
    if (!this.adapter.addMember) {
      throw new Error("Project membership is not available here.");
    }
    await this.adapter.addMember(input);
    this.invalidate(input.agentId);
  }

  async removeMember(input: {
    agentId: string;
    projectId: string;
    expectedRoleId: string | null;
  }): Promise<void> {
    if (!this.adapter.removeMember) {
      throw new Error("Project membership is not available here.");
    }
    await this.adapter.removeMember(input);
    this.invalidate(input.agentId);
  }

  async setRole(input: {
    agentId: string;
    agentName: string;
    gatewayUrl: string;
    projectId: string;
    fromRoleId: string | null;
    toRoleId: string | null;
    operatorName: string;
  }): Promise<string | null> {
    if (!this.adapter.setRole) {
      throw new Error("Project roles are not available here.");
    }
    const warning = await this.adapter.setRole(input);
    this.invalidate(input.agentId);
    return warning;
  }

  async setDefaultProject(input: {
    agentId: string;
    projectId: string;
    roleId: string | null;
  }): Promise<void> {
    if (!this.adapter.setDefaultProject) {
      throw new Error("Project membership is not available here.");
    }
    await this.adapter.setDefaultProject(input);
    this.invalidate(input.agentId);
  }

  async setProjectSkill(input: {
    agentId: string;
    projectId: string;
    roleId: string | null;
    skillName: string;
    enabled: boolean;
  }): Promise<void> {
    if (!this.adapter.setProjectSkill) {
      throw new Error("Skill assignments are not available here.");
    }
    const read = this.entries.get(input.agentId)?.snapshot.projectReads[
      input.projectId
    ];
    if (!read || read === "failed") {
      throw new Error("Skill assignments are not available here.");
    }
    await this.adapter.setProjectSkill({
      ...input,
      config: read.config,
    });
    this.invalidate(input.agentId);
  }

  private fetch(
    agentId: string,
    request: AgentProjectsReadRequest,
    memberIds: readonly string[],
  ): Promise<void> {
    const entry = this.ensureEntry(agentId);
    const gen = ++entry.generation;
    if (entry.snapshot.status === "idle") {
      entry.snapshot = {
        status: "loading",
        allProjects: EMPTY_PROJECTS,
        projectReads: EMPTY_READS,
        revision: entry.snapshot.revision + 1,
      };
      this.emit(entry);
    }
    const task = this.adapter
      .readProjects(request, memberIds)
      .then((result) => {
        if (entry.generation !== gen) return;
        entry.inFlight = null;
        entry.failed = Boolean(result.readFailed);
        entry.snapshot = {
          status:
            result.readFailed &&
            result.allProjects.length === 0 &&
            Object.keys(result.projectReads).length === 0
              ? "unavailable"
              : "ready",
          allProjects: result.allProjects,
          projectReads: result.projectReads,
          revision: entry.snapshot.revision + 1,
        };
        this.emit(entry);
      })
      .catch(() => {
        if (entry.generation !== gen) return;
        entry.inFlight = null;
        entry.failed = true;
        entry.snapshot = {
          status: "unavailable",
          allProjects: entry.snapshot.allProjects,
          projectReads: entry.snapshot.projectReads,
          revision: entry.snapshot.revision + 1,
        };
        this.emit(entry);
      });
    entry.inFlight = task;
    return task;
  }
}

const storesByUi = new WeakMap<NexusUi, WeakMap<object, AgentProjectsStore>>();
const testStoresByUi = new WeakMap<NexusUi, AgentProjectsStore>();
const NULL_DRIVER_KEY = {};

export function setAgentProjectsStoreForTest(
  ui: NexusUi,
  store: AgentProjectsStore | null,
): void {
  const prev = testStoresByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) testStoresByUi.set(ui, store);
  else testStoresByUi.delete(ui);
}

export function getAgentProjectsStore(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
  listProjects: ProjectsListFn | null,
): AgentProjectsStore {
  const override = testStoresByUi.get(ui);
  if (override) return override;
  let byDriver = storesByUi.get(ui);
  if (!byDriver) {
    byDriver = new WeakMap();
    storesByUi.set(ui, byDriver);
  }
  const key = (driver as object | null) ?? NULL_DRIVER_KEY;
  let store = byDriver.get(key);
  if (!store) {
    store = new AgentProjectsStore(
      createLegacyAgentProjectsAdapter(ui, driver, listProjects),
    );
    byDriver.set(key, store);
  }
  return store;
}

const NOOP_SUBSCRIBE = () => () => {};

export type AgentProjectsFact = Readonly<{
  status: AgentProjectsEntrySnapshot["status"];
  allProjects: readonly ProjectName[];
  memberships: readonly Membership[];
  projectReads: AgentProjectsEntrySnapshot["projectReads"];
  revision: number;
}>;

export function useAgentProjectsFact(
  ui: NexusUi,
  request: Readonly<{
    agentId: string | null;
    harness: string;
    cwd: string | null;
    gatewayUrl: string | null;
    currentProjectName: string | null;
    baseConfig: RoleAgentConfigReadResult | null;
    remote?: boolean;
    enabled?: boolean;
  }>,
): AgentProjectsFact {
  const driver = useRoleAgentDriver();
  const listProjects = useProjectsListReader() as ProjectsListFn | null;
  const enabled =
    request.enabled !== false && Boolean(request.agentId) && !request.remote;
  const store = useMemo(
    () => (enabled ? getAgentProjectsStore(ui, driver, listProjects) : null),
    [ui, driver, listProjects, enabled],
  );
  const agentId = request.agentId;

  const subscribe = useCallback(
    (listener: () => void) =>
      store && agentId ? store.subscribe(agentId, listener) : NOOP_SUBSCRIBE(),
    [store, agentId],
  );
  const read = useCallback(
    () => (store && agentId ? store.getSnapshot(agentId) : UNAVAILABLE_SNAPSHOT),
    [store, agentId],
  );

  const snapshot = useSyncExternalStore(subscribe, read, read);

  useEffect(() => {
    if (!store || !agentId) return;
    store.ensureLoaded({
      agentId,
      harness: request.harness,
      cwd: request.cwd,
      gatewayUrl: request.gatewayUrl,
      currentProjectName: request.currentProjectName,
      baseConfig: request.baseConfig,
    });
  }, [
    store,
    agentId,
    request.harness,
    request.cwd,
    request.gatewayUrl,
    request.currentProjectName,
    request.baseConfig,
  ]);

  const memberRows = useMemo(() => {
    if (!agentId || !request.baseConfig?.projectMembers) return [];
    return memberships(
      request.baseConfig,
      agentId,
      snapshot.allProjects,
      request.currentProjectName,
    );
  }, [
    agentId,
    request.baseConfig,
    snapshot.allProjects,
    request.currentProjectName,
  ]);

  return useMemo(
    () => ({
      status: snapshot.status,
      allProjects: snapshot.allProjects,
      memberships: memberRows,
      projectReads: snapshot.projectReads,
      revision: snapshot.revision,
    }),
    [snapshot, memberRows],
  );
}
