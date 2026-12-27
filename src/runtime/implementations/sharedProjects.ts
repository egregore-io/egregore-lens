import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { Project as CoreProject } from "@/projects/core/schema";
import { LensStoreError } from "@/threads/storage/transport";
import type { LensProjectsRuntime } from "../LensRuntimeContract";
import type { Project, ProjectDetail, ProjectListResult, ProjectMeta } from "../types/projects";

export type ProjectsBridge = NonNullable<NonNullable<Window["lensElectron"]>["projects"]>;

const DEFAULT_TRUST_POLICY = {
  default_resource_trust: "read_only" as const,
  allow_cross_resource_file_ops: false,
  allow_shell_in_trusted_repos: false,
  allow_network_connectors: false,
  require_review_for_external_write: true,
};

function coreToMeta(core: CoreProject, existing?: ProjectMeta): ProjectMeta {
  return {
    ...(existing ?? {
      id: core.id,
      name: core.name,
      created_at: core.createdAt,
      updated_at: core.updatedAt,
      description: "",
      status: "active",
      status_revision: 0,
      color: null,
      icon: core.picture,
      session_count: 0,
    }),
    id: core.id,
    name: core.name,
    icon: core.picture ?? existing?.icon ?? null,
    updated_at: Math.max(core.updatedAt, existing?.updated_at ?? 0),
  };
}

function coreToProject(core: CoreProject, existing?: Project): Project {
  return {
    ...(existing ?? {
      id: core.id,
      name: core.name,
      created_at: core.createdAt,
      updated_at: core.updatedAt,
      description: "",
      status: "active",
      status_revision: 0,
      color: null,
      icon: core.picture,
      purpose: "",
      instructions: "",
      default_profile_id: null,
      default_scaffold_profile_id: null,
      trust_policy: { ...DEFAULT_TRUST_POLICY },
      metadata: {},
    }),
    id: core.id,
    name: core.name,
    icon: core.picture ?? existing?.icon ?? null,
    updated_at: Math.max(core.updatedAt, existing?.updated_at ?? 0),
    metadata: {
      ...(existing?.metadata ?? {}),
      ...(core.folder ? { folder: core.folder } : {}),
      enabledPlugins: [...core.enabledPlugins],
    },
  };
}

function emitProjectsRefresh(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT));
  }
}

/**
 * Wraps the runtime's project basic-unit commands (`list`, `get`, `create`, `update`)
 * to read and write through Electron's core projects bridge.
 * Without the bridge (today's Nexus), returns `former` unchanged.
 */
export function sharedProjects(
  former: LensProjectsRuntime,
  bridge: ProjectsBridge | undefined = globalThis.window?.lensElectron?.projects,
): LensProjectsRuntime {
  if (!bridge) return former;

  const call = async <T>(operation: string, ...args: unknown[]): Promise<T> => {
    const answer = await bridge.call(operation, args);
    if (answer.ok) return answer.value as T;
    throw answer.kind === null ? new Error(answer.message) : new LensStoreError(answer.kind, answer.message);
  };

  // Push-only change propagation: every change event refreshes rail, Projects list, and composer chip.
  bridge.watch(null, () => {
    emitProjectsRefresh();
  });

  return {
    ...former,

    async list(): Promise<ProjectListResult> {
      const coreList = await call<CoreProject[]>("listProjects");
      let legacyById = new Map<string, ProjectMeta>();
      try {
        const legacy = await former.list();
        legacyById = new Map(legacy.projects.map(p => [p.id, p]));
      } catch {
        // Core projects stay available even when legacy Python PM is off.
      }
      const projects = coreList.map(core => coreToMeta(core, legacyById.get(core.id)));
      return { projects };
    },

    async get(project_id: string): Promise<ProjectDetail> {
      const core = await call<CoreProject | null>("getProject", project_id);
      if (!core) {
        return former.get(project_id);
      }
      try {
        const detail = await former.get(project_id);
        return {
          ...detail,
          project: coreToProject(core, detail.project),
        };
      } catch {
        return {
          project: coreToProject(core),
          resources: core.folder
            ? [{
                id: `folder:${core.id}`,
                project_id: core.id,
                kind: "folder",
                label: core.name,
                uri: `file://${core.folder}`,
                path: core.folder,
                role: "primary",
                trust_level: "trusted",
                created_at: core.createdAt,
                updated_at: core.updatedAt,
                metadata: {},
              }]
            : [],
          sessions: [],
          runtime_links: [],
          resource_relations: [],
          work_links: [],
        };
      }
    },

    async create(
      name: string,
      options?: { purpose?: string; color?: string; icon?: string; cover?: string },
    ): Promise<ProjectMeta> {
      const created = await call<CoreProject>("createProject", {
        name,
        picture: options?.icon ?? null,
      });
      emitProjectsRefresh();
      return coreToMeta(created);
    },

    async update(project_id, patch): Promise<Project> {
      const current = await call<CoreProject | null>("getProject", project_id);
      if (!current) {
        throw new LensStoreError("not_found", `Project '${project_id}' does not exist.`);
      }
      const hasCorePatch =
        patch.name !== undefined ||
        patch.icon !== undefined;
      let updatedCore = current;
      if (hasCorePatch) {
        updatedCore = await call<CoreProject>("updateProject", project_id, {
          expectedVersion: current.version,
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.icon !== undefined ? { picture: patch.icon } : {}),
        });
        emitProjectsRefresh();
      }
      // Never write back to legacy Python store once core projects are active (rollback safety).
      return coreToProject(updatedCore);
    },
  };
}
